const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { buildReportPicker } = require('../../../utils/quote-report');
const orderDraft = require('../../../utils/order-draft');
const { vehicleFieldsOf, nonEmptyFields, sameAgentFields, joinLines, yesNo } = require('../../../utils/agent-scene');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');
const storage = require('../../../utils/storage');
const workPendingQuote = require('../../../utils/work-pending-quote');
const validation = require('../../../utils/form-validation');
const { createApplier, emptyUndo, rememberUndoLine, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../../utils/assistant-draft');
const { uncheckedItemsFor, PRECHECK_CHECKLIST } = require('../../../constants/precheck-checklist');
const { isInspectionQuoteName, inspectionQuoteLineError } = require('../../../constants/quote-draft');
const { lineQty, isValidQty, lineAmountCents, formatQtyText, isValidPartModel } = require('../../../utils/quote-line');
const { PART_TIER_OPTIONS, PART_BASIS_OPTIONS } = require('../../../constants/part-types');

// 报价保存后还要店员手动分享给车主，面板顶部只说明已生成、尚未发给车主。
function ownerLinkSheetCopy() {
  const name = '报价单';
  return {
    title: `${name}已生成，请车主本人确认`,
    tip: `${name}已保存，还没发给车主。请点下方「发送给微信车主」或复制页面路径发给车主本人逐项确认；链接 7 天内有效。车主就在店里时，也可选择下方“门店当面代确认”。`
  };
}

// 报价依据照片必须是已确认说明的真实照片；检查项 photoId 可能是尚未落库的临时 ID。
function confirmedEvidencePhotos(order) {
  return (order && order.photos || []).filter((photo) => {
    return photo.caption && photo.caption !== '待配文' && photo.captionStatus === 'confirmed';
  });
}

function normalizeUncheckedProgress(source) {
  if (!source || !source.total) return null;
  const percent = Math.max(0, Math.min(100, Number(source.percent) || 0));
  return Object.assign({}, source, { percent, style: `width: ${percent}%` });
}

function decodeOption(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch (error) {
    return String(value || '');
  }
}

// 施工页新建项目的现场照片尚未落库，在报价页先作为可选的临时依据照片展示与提交。
function pendingPhotoView(item) {
  if (!item || !item.photo || !item.photo.url) return null;
  return {
    id: item.key,
    url: item.photo.url,
    previewUrl: item.photo.previewUrl || item.photo.url,
    caption: item.photo.caption || item.description || item.name || '施工照片',
    captionSource: 'manual',
    captionStatus: 'confirmed',
    stage: 'repair',
    pending: true
  };
}

function pendingPhotoViews(items) {
  return (items || []).map(pendingPhotoView).filter(Boolean);
}

// 对话框上传、尚未落库的报价依据照片：服务端草稿带 ap_ 编号和已签名的预览地址。
function agentPendingPhotoView(line) {
  const evidence = line && line.evidence && typeof line.evidence === 'object' ? line.evidence : null;
  if (!evidence || !evidence.photoUrl || !evidence.photoId) return null;
  const caption = evidence.photoCaption && evidence.photoCaption !== '待配文'
    ? evidence.photoCaption
    : (evidence.note || line.name || '施工照片');
  return {
    id: evidence.photoId,
    url: evidence.photoUrl,
    previewUrl: evidence.photoPreviewUrl || evidence.photoUrl,
    caption,
    captionSource: 'manual',
    captionStatus: 'confirmed',
    stage: 'repair',
    pending: true,
    agentPending: true
  };
}

function agentPendingPhotoViews(lines) {
  const seen = new Set();
  const views = [];
  (lines || []).forEach((line) => {
    const view = agentPendingPhotoView(line);
    if (!view || seen.has(view.id)) return;
    seen.add(view.id);
    views.push(view);
  });
  return views;
}

// 先摘掉上一轮对话的待落库照片，再按最新服务端草稿重新挂上，避免删除或换图后残留。
function withAgentPendingPhotos(photos, lines) {
  const base = (photos || []).filter((photo) => photo && !photo.agentPending);
  const ids = new Set(base.map((photo) => photo.id));
  const agentPending = agentPendingPhotoViews(lines).filter((photo) => !ids.has(photo.id));
  return agentPending.concat(base);
}

// 本机草稿保留了旧 ap_ 编号但最新对话草稿里已没有这张照片时，清掉失效绑定。
function clearStaleAgentPhotoIds(lines, photos) {
  const pendingIds = new Set((photos || [])
    .filter((photo) => photo && photo.agentPending)
    .map((photo) => photo.id));
  let changed = false;
  const next = (lines || []).map((line) => {
    const photoId = line && line.photoId;
    if (!photoId || !String(photoId).startsWith('ap_') || pendingIds.has(photoId)) return line;
    changed = true;
    return Object.assign({}, line, { photoId: '' });
  });
  return changed ? next : lines;
}

// 已获授权并记录为异常的拆检结论：与预检异常一起作为报价页可带出的检测发现。
function teardownFindingsOf(order) {
  const listed = ((order && order.teardownFindings) || []).map((item) => ({
    id: item.id || '',
    source: 'teardown',
    title: String(item.title || '').trim(),
    note: item.note || '',
    photoId: item.photoId || '',
    disposition: ''
  })).filter((item) => item.title);
  if (listed.length) return listed;
  // 兜底兼容旧接口/旧数据没有 teardownFindings 的情况，仍从拆检结果中带出异常部位。
  const items = (order && order.teardown && Array.isArray(order.teardown.items))
    ? order.teardown.items
    : ((order && order.teardownItems) || []);
  return items
    .filter((item) => item && item.result === 'abnormal')
    .map((item) => ({
      id: item.id || '',
      source: 'teardown',
      title: String(item.part || item.name || '').trim(),
      note: item.finding || item.note || '',
      photoId: item.photoId || '',
      disposition: ''
    }))
    .filter((item) => item.title);
}

function findingForLine(order, line) {
  const title = String((line && (line.findingTitle || line.name)) || '').trim();
  if (!title && !(line && line.findingId)) return null;
  const all = abnormalFindings(order);
  const findingId = String((line && line.findingId) || '').trim();
  const findingSource = String((line && line.findingSource) || '').trim();
  if (findingId) {
    const matched = all.find((finding) => String(finding.id || '') === findingId
      && (!findingSource || finding.source === findingSource));
    if (matched) return matched;
  }
  if (!title) return null;
  const matched = all.find((finding) => String(finding.title || '').trim() === title);
  if (matched) return matched;
  const items = (order && order.inspectionItems) || [];
  const item = items.find((entry) => String(entry.name || '').trim() === title);
  return item ? { id: item.id, source: 'precheck', title: item.name, photoId: item.photoId || '' } : null;
}

// 路试等症状型记录只是复现车主症状，不是维修项目，不参与报价带出与漏项统计。
const ROAD_SYMPTOM_KEYS = new Set();
const ROAD_SYMPTOM_NAMES = new Set();
(PRECHECK_CHECKLIST || []).forEach((group) => {
  if (!group || (group.group !== 'road' && !group.symptomOnly)) return;
  (group.items || []).forEach((entry) => {
    if (entry && entry.key) ROAD_SYMPTOM_KEYS.add(entry.key);
    if (entry && entry.name) ROAD_SYMPTOM_NAMES.add(entry.name);
  });
});

function isSymptomOnlyFinding(item) {
  if (!item) return false;
  if (item.symptomOnly === true || item.planMethod === 'road' || item.method === 'road'
    || item.group === 'road' || item.planGroup === 'road') return true;
  const groupName = String(item.groupName || '').trim();
  if (/^路试/.test(groupName)) return true;
  const key = String(item.checklistKey || item.key || '').trim();
  if (key && ROAD_SYMPTOM_KEYS.has(key)) return true;
  const name = String(item.name || item.title || '').trim();
  return !!name && ROAD_SYMPTOM_NAMES.has(name);
}

// 报价行来源：预检的全部异常项与已授权拆检异常结论，处理结论不影响是否带出，由店员决定是否删除。
function abnormalFindings(order) {
  const items = (order && order.inspectionItems) || [];
  const precheck = items.length
    ? items
      .filter((item) => !isSymptomOnlyFinding(item))
      .filter((item) => item.result === 'abnormal'
        || (!item.result && (item.state === 'fix' || item.state === 'watch')))
      .map((item) => ({
        id: item.id,
        source: 'precheck',
        title: item.name,
        note: item.note || '',
        photoId: item.photoId || '',
        disposition: item.disposition || ''
      }))
    : ((order && order.findings) || [])
      .filter((finding) => !isSymptomOnlyFinding(finding))
      .map((finding) => ({
        id: finding.id,
        source: 'precheck',
        title: finding.title,
        note: finding.note || finding.advice || '',
        photoId: finding.photoId || '',
        disposition: finding.disposition || ''
      }));
  const names = new Set(precheck.map((item) => String(item.title || '').trim()));
  return precheck.concat(teardownFindingsOf(order).filter((item) => !names.has(item.title)));
}

// 保养诉求只带出纯更换动作，金额留空由店员按门店价格填写；有异常项时走检测发现，不带保养模板。
const MAINTENANCE_ACTION_TEMPLATES = {
  minor: ['更换机油', '更换机油滤清器'],
  major: ['更换机油', '更换机油滤清器', '更换空气滤芯', '更换空调滤芯', '更换火花塞']
};
const MAINTENANCE_EXTRA_LINES = [
  { pattern: /空调滤|空调格/, name: '更换空调滤芯' },
  { pattern: /空气滤|空气格|空滤/, name: '更换空气滤芯' },
  { pattern: /火花塞/, name: '更换火花塞' },
  { pattern: /刹车油|制动液/, name: '更换刹车油' },
  { pattern: /防冻液|冷却液/, name: '更换防冻液' },
  { pattern: /雨刮/, name: '更换雨刮片' }
];

function maintenanceTemplateNames(demand) {
  const text = String(demand || '').trim();
  if (!text) return [];
  const major = /大保养/.test(text);
  const minor = major || /小保养|常规保养|例行保养|基础保养|首保|保养|换.*机油|机油.*(更换|换)|换.*机滤|机滤|机油滤/.test(text);
  if (!minor) return [];
  const names = MAINTENANCE_ACTION_TEMPLATES[major ? 'major' : 'minor'].slice();
  if (!major) {
    MAINTENANCE_EXTRA_LINES.forEach((entry) => {
      if (entry.pattern.test(text)) names.push(entry.name);
    });
  }
  return Array.from(new Set(names));
}

// 检测全正常且车主诉求命中保养时，返回还可带出的保养施工行名称（已在报价行里的不重复带）。
function maintenanceCandidateNames(order, lines) {
  const items = (order && order.inspectionItems) || [];
  if (!items.length) return [];
  if (quoteableFindings(abnormalFindings(order)).length) return [];
  const names = maintenanceTemplateNames(order && order.demand);
  if (!names.length) return [];
  const existing = new Set();
  (lines || []).forEach((line) => {
    const name = String((line && line.name) || '').trim();
    if (name) existing.add(name);
  });
  return names.filter((name) => !existing.has(name));
}

function cleanFindingLabel(value, max) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max || 60) : '';
}

// 检测发现转报价项目名：预检异常按检查类规则过滤；拆检异常的部位名可能写成检查描述，
// 这类名称不能直接当报价行（也会被检查类校验拒掉），优先改用拆检现象作项目名，再兜底成维修动作名。
function findingQuoteName(finding) {
  if (!finding) return '';
  const title = cleanFindingLabel(finding.title, 60);
  const note = cleanFindingLabel(finding.note, 60);
  if (!title && !note) return '';
  if (finding.source === 'teardown') {
    if (title && !isInspectionQuoteName(title)) return title;
    if (note && !isInspectionQuoteName(note)) return note;
    if (title) return cleanFindingLabel(`维修${title}`, 60);
    return note;
  }
  if (!title || isInspectionQuoteName(title)) return '';
  return title;
}

// 检测发现平铺成报价行时记下来源标题，AI 草稿采纳后可原地合并而不是多出一条相似项。
function quoteableFindings(findings) {
  return (findings || []).filter((finding) => !!findingQuoteName(finding));
}

function findingLine(finding) {
  return Object.assign(blankLine(findingQuoteName(finding)), {
    findingId: finding.id || '',
    findingSource: finding.source || '',
    findingTitle: String(finding.title || '').trim(),
    note: finding.note || '',
    photoId: finding.photoId || ''
  });
}

function isBlankLine(line) {
  if (!line) return true;
  return !String(line.name || '').trim()
    && !(Number(line.price) > 0)
    && !String(line.note || '').trim()
    && !String(line.partBrand || '').trim()
    && !String(line.partModel || '').trim();
}

function autoPhotoIdForLine(order, line, photos) {
  const currentId = line && line.photoId;
  const allowed = photos || [];
  // 只保留可进报价的依据照片（说明已确认，或施工页/对话框带来的待落库照片）；未确认说明的检测照不能带进提交，否则后端会拒。
  if (currentId && (allowed.some((photo) => photo.id === currentId) || String(currentId).startsWith('ap_'))) return currentId;
  const finding = findingForLine(order, line);
  if (!finding) return currentId || '';
  if (finding.photoId && allowed.some((photo) => photo.id === finding.photoId)) return finding.photoId;
  const linked = allowed.filter((photo) => photo.inspectionItemId === finding.id);
  // 检查项上的 new_photos_* 可能是尚未落库的临时 ID；没有真实关联图时应清空。
  return (linked[0] && linked[0].id) || '';
}

function withAutoEvidencePhotos(order, lines, photos) {
  return (lines || []).map((line) => Object.assign({}, line, {
    photoId: autoPhotoIdForLine(order, line, photos || [])
  }));
}

const DETECTION_STANDARD_TERM = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费';
const LEGACY_WARRANTY_DEFAULT = '按门店质保政策执行';
const RECENT_PARTS_KEY = 'quote_recent_parts';
const RECENT_PARTS_LIMIT = 8;

function normalizeWarranty(value) {
  const text = String(value || '').trim();
  return text === LEGACY_WARRANTY_DEFAULT ? '' : text;
}

// 接口返回的约定列表已按最近在前去重，这里只做字符串规整。
function recentTermsOf(result) {
  const terms = result && Array.isArray(result.terms) ? result.terms : [];
  return terms.map((term) => String(term || '').trim()).filter(Boolean);
}

// 勾选标准约定 + 自定义输入 → 提交用的约定原文；填写自定义后以自定义为准。
function resolveFeeTerms(standardChecked, customTerms) {
  const custom = String(customTerms || '').trim().slice(0, 80);
  if (custom) return custom;
  return standardChecked ? DETECTION_STANDARD_TERM : '';
}

// 门店常用配件接口返回的列表已按最近在前去重，这里只做字段规整。
function commonPartsOf(result) {
  const parts = result && Array.isArray(result.parts) ? result.parts : [];
  return parts
    .map((entry) => ({
      id: String(entry && entry.id || '').trim(),
      name: String(entry && entry.name || '').trim(),
      partBrand: String(entry && entry.partBrand || '').trim(),
      partModel: String(entry && entry.partModel || '').trim()
    }))
    .filter((entry) => entry.id && entry.partBrand && entry.partModel);
}

// 本机最近提交过的配件（品牌 + 型号），门店接口不可用时兜底
function readRecentParts() {
  const stored = storage.get(RECENT_PARTS_KEY, []);
  if (!Array.isArray(stored)) return [];
  return stored
    .map((entry) => ({
      name: String(entry && entry.name || '').trim(),
      partBrand: String(entry && entry.partBrand || '').trim(),
      partModel: String(entry && entry.partModel || '').trim()
    }))
    .filter((entry) => entry.partBrand && entry.partModel)
    .map((entry) => Object.assign(entry, { id: `${entry.partBrand}｜${entry.partModel}` }))
    .slice(0, RECENT_PARTS_LIMIT);
}

function rememberRecentParts(lines) {
  const fresh = (lines || [])
    .filter((line) => line.supplyType === 'parts' && String(line.partBrand || '').trim() && String(line.partModel || '').trim())
    .map((line) => ({
      name: String(line.name || '').trim(),
      partBrand: String(line.partBrand || '').trim(),
      partModel: String(line.partModel || '').trim()
    }));
  if (!fresh.length) return;
  const keyOf = (entry) => `${entry.partBrand}｜${entry.partModel}`;
  const merged = fresh.concat(readRecentParts().filter((entry) => !fresh.some((item) => keyOf(item) === keyOf(entry))));
  storage.set(RECENT_PARTS_KEY, merged.slice(0, RECENT_PARTS_LIMIT));
}

function yuanToCents(value) {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) : NaN;
}

function centsInput(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? (number / 100).toFixed(2) : '';
}

function blankLine(name) {
  return {
    key: 'l_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    name: name || '',
    qty: 1,
    qtyText: '1',
    unit: '',
    price: 0,
    priceText: '',
    amountText: formatMoney(0),
    detailOpen: false,
    note: '',
    photoId: '',
    supplyType: '',
    partSource: '',
    partBrand: '',
    partModel: '',
    partTier: '',
    partBasis: '',
    warranty: ''
  };
}

function lineErrorKey(line, field) {
  return `line_${line.key}_${field}`;
}

function lineErrorTarget(line, field) {
  const targets = {
    supplyType: 'supply'
  };
  return `quote-line-${line.key}-${targets[field] || field}`;
}

// 报价行的名称匹配与金额文本：对话框落地与撤回共用同一口径。
function normalizeQuoteName(name) {
  return String(name == null ? '' : name).trim().toLowerCase().replace(/\s+/g, '');
}

function lineAmountText(line) {
  if (Number(line && line.price) > 0) return centsInput(Number(line.price));
  if (Number(line && line.price) === 0 && String((line && line.priceText) || '').trim() !== '') return '0.00';
  return '';
}

function withLineView(line) {
  const next = Object.assign({}, line);
  next.amountText = formatMoney(lineAmountCents(next.qty, next.price));
  if (next.qtyText === undefined || next.qtyText === '') next.qtyText = formatQtyText(next.qty) || '1';
  return next;
}

// 已保存的约定原文回显：等于标准句则勾选标准约定，否则作为自定义原文。
function detectionTermsState(feeTerms) {
  const value = String(feeTerms || '').trim();
  return {
    detectionStandardChecked: value === DETECTION_STANDARD_TERM,
    detectionCustomTerms: value && value !== DETECTION_STANDARD_TERM ? value : ''
  };
}

// 服务端草稿或已发出报价里的检测费行 -> 页面检测费卡片状态（金额、关联授权与约定）。
function detectionPatchFromPart(source, part, isSupplement) {
  if (isSupplement) return null;
  const order = source || {};
  const authorizations = Array.isArray(order.diagnosticAuthorizations) ? order.diagnosticAuthorizations : [];
  const base = {
    authorizations,
    detectionEnabled: false,
    selectedAuthorizationId: '',
    detectionPrice: 0,
    detectionPriceText: '',
    detectionNote: '',
    detectionPart: '',
    detectionCustomOpen: false,
    detectionStandardChecked: false,
    detectionCustomTerms: '',
    lockedAuthorizationTerms: '',
    selectedScopeItemIds: [],
    detectionRisksText: ''
  };
  const lines = part && Array.isArray(part.lines) ? part.lines : [];
  const inspection = lines.find((line) => line && line.kind === 'inspection');
  if (!inspection) return base;
  const linkedId = String(part.diagnosticAuthorizationId || inspection.authorizationId || '');
  const authorization = authorizations.find((item) => item && item.id === linkedId && item.status === 'confirmed') || null;
  const price = Math.max(0, Math.round(Number(inspection.price) || (authorization ? Number(authorization.amount) || 0 : 0)));
  const feeTerms = String((authorization && authorization.feeTerms) || inspection.feeTerms || '').trim();
  const termsState = detectionTermsState(feeTerms);
  const note = String((inspection.evidence && inspection.evidence.note) || inspection.note || '').trim();
  return {
    authorizations,
    detectionEnabled: true,
    selectedAuthorizationId: authorization ? authorization.id : linkedId,
    detectionPrice: price,
    detectionPriceText: price ? (price / 100).toFixed(2) : '',
    detectionNote: note || (authorization ? String(authorization.scopeReason || '').trim() : ''),
    detectionPart: String(inspection.scopePart
      || (inspection.proposedScopeSnapshot && inspection.proposedScopeSnapshot.scopePart)
      || '').trim(),
    detectionCustomOpen: !!termsState.detectionCustomTerms,
    ...termsState,
    lockedAuthorizationTerms: authorization ? String(authorization.feeTerms || '') : '',
    selectedScopeItemIds: inspection.proposedScopeSnapshot && Array.isArray(inspection.proposedScopeSnapshot.items)
      ? inspection.proposedScopeSnapshot.items.map((item) => item.itemId).filter(Boolean).slice(0, 8) : [],
    detectionRisksText: inspection.proposedScopeSnapshot ? String(inspection.proposedScopeSnapshot.risks || '') : ''
  };
}

function lineFromQuote(line) {
  const price = Number(line.price) || 0;
  return Object.assign(blankLine(line.name), {
    id: line.id,
    qty: line.qty,
    qtyText: formatQtyText(line.qty) || '1',
    unit: '',
    price,
    priceText: price ? (price / 100).toFixed(2) : '0',
    amountText: formatMoney(lineAmountCents(line.qty, price)),
    note: line.evidence ? (line.evidence.note || '') : '',
    photoId: line.evidence ? (line.evidence.photoId || '') : '',
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    partTier: line.partTier || '',
    partBasis: line.partBasis || '',
    warranty: normalizeWarranty(line.warranty)
  });
}

// 服务端报价草稿行 -> 页面行：与 lineFromQuote 同一份字段口径，金额单位为分。
function lineFromAgentDraft(line) {
  const qty = lineQty(line.qty) || 1;
  const price = Math.max(0, Math.round(Number(line.price) || 0));
  const evidence = line.evidence && typeof line.evidence === 'object' ? line.evidence : {};
  return Object.assign(blankLine(line.name), {
    key: 'l_' + (line.id || (Date.now() + '_' + Math.random().toString(36).slice(2, 7))),
    qty,
    qtyText: formatQtyText(qty),
    unit: '',
    price,
    priceText: price ? (price / 100).toFixed(2) : '0',
    amountText: formatMoney(lineAmountCents(qty, price)),
    note: evidence.note || '',
    photoId: evidence.photoId || '',
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    partTier: line.partTier || '',
    partBasis: line.partBasis || '',
    warranty: normalizeWarranty(line.warranty)
  });
}

// 只取对话服务端草稿里的维修行（检查类与拆检费不走普通报价行）。
function rawRepairLinesOf(part) {
  const list = part && Array.isArray(part.lines) ? part.lines : [];
  return list.filter((line) => line && line.kind !== 'inspection' && !isInspectionQuoteName(line.name));
}

function serverLineKeyOf(line) {
  if (line && line.id) return `id:${line.id}`;
  return `name:${normalizeQuoteName(line && line.name)}`;
}

function serverLineSignature(line) {
  if (!line) return '';
  const evidence = line.evidence || {};
  return JSON.stringify([
    line.name, Number(line.qty) || 1, Number(line.price) || 0,
    line.supplyType || '', line.partSource || '', line.partBrand || '', line.partModel || '',
    line.partTier || '', line.partBasis || '',
    line.warranty || '', evidence.note || '', evidence.photoId || ''
  ]);
}

function matchServerLineIndex(lines, serverLine) {
  if (serverLine && serverLine.id) {
    const byKey = lines.findIndex((line) => line && line.key === `l_${serverLine.id}`);
    if (byKey >= 0) return byKey;
  }
  const name = normalizeQuoteName(serverLine && serverLine.name);
  return name ? lines.findIndex((line) => line && normalizeQuoteName(line.name) === name) : -1;
}

// 按对话工具的增量（新增/修改/删除）合并到当前页面行：店员在页面上手工加的行不因助手调用而被整单覆盖。
function mergeServerDraftLines(currentLines, prevPart, nextPart) {
  const prevLines = rawRepairLinesOf(prevPart);
  const nextLines = rawRepairLinesOf(nextPart);
  const prevMap = new Map(prevLines.map((line) => [serverLineKeyOf(line), line]));
  const nextMap = new Map(nextLines.map((line) => [serverLineKeyOf(line), line]));
  const result = (currentLines || []).map((line) => Object.assign({}, line));

  prevLines.forEach((prev) => {
    if (nextMap.has(serverLineKeyOf(prev))) return;
    const index = matchServerLineIndex(result, prev);
    if (index >= 0) result.splice(index, 1);
  });

  nextLines.forEach((next) => {
    const prev = prevMap.get(serverLineKeyOf(next));
    const index = matchServerLineIndex(result, next);
    if (index < 0) {
      result.push(lineFromAgentDraft(next));
      return;
    }
    if (!prev) {
      // 页面已有同名行时只补缺，不覆盖店员已填内容。
      const patch = Object.assign({}, result[index]);
      if (!patch.photoId && next.evidence && next.evidence.photoId) patch.photoId = next.evidence.photoId;
      if (!String(patch.note || '').trim() && next.evidence && next.evidence.note) patch.note = next.evidence.note;
      result[index] = withLineView(patch);
      return;
    }
    if (serverLineSignature(prev) !== serverLineSignature(next)) {
      const view = lineFromAgentDraft(next);
      if (!view.photoId) view.photoId = result[index].photoId || '';
      result[index] = withLineView(Object.assign(view, { key: result[index].key || view.key }));
    }
  });
  return result;
}

function inspectionLineOf(part) {
  const list = part && Array.isArray(part.lines) ? part.lines : [];
  return list.find((line) => line && line.kind === 'inspection') || null;
}

function inspectionPatchNeeded(prevPart, nextPart) {
  const prev = inspectionLineOf(prevPart);
  const next = inspectionLineOf(nextPart);
  if (!prev && !next) return false;
  if (!prev || !next) return true;
  const prevNote = String((prev.evidence && prev.evidence.note) || prev.note || '').trim();
  const nextNote = String((next.evidence && next.evidence.note) || next.note || '').trim();
  return Number(prev.price) !== Number(next.price)
    || String(prev.feeTerms || '').trim() !== String(next.feeTerms || '').trim()
    || prevNote !== nextNote
    || String(prevPart.diagnosticAuthorizationId || '') !== String(nextPart.diagnosticAuthorizationId || '');
}

Page({
  data: {
    orderId: '',
    quoteKind: 'main',
    isSupplement: false,
    // 从施工页「去增项报价」带出的待报价新项目 key。
    workKey: '',
    // 预检未完成时由对话框里的「仍然报价」带进来：发出报价时带上强行标记，服务端放行并留痕。
    forceWithoutPrecheck: false,
    order: null,
    alertPending: 0,
    alertLoading: false,
    alertError: false,
    alertNudge: false,
    authorizations: [],
    selectedAuthorizationId: '',
    lines: [],
    linesEmptyHint: '',
    recentParts: [],
    recentFeeTerms: [],
    photos: [],
    // 本次未检查项目清单（报价前可见，随报价给车主）。
    uncheckedItems: [],
    uncheckedExpanded: false,
    // 车主对未检查项目的回执：已知悉 / 要求补检。
    uncheckedAck: null,
    // 门店补检跟进：车主要求补检 → 门店安排补检 → 预检页补录后进度自动更新。
    uncheckedFollowUp: null,
    uncheckedProgress: null,
    followUpAtText: '',
    followUpSubmitting: false,
    followUpNote: '',
    // 补检安排与报价编辑无关：报价已确认后仍可由有预检权限的店员安排。
    canFollowUp: false,
    detectionEnabled: false,
    detectionNote: '',
    detectionPart: '',
    detectionCustomOpen: false,
    detectionPriceText: '',
    detectionPrice: 0,
    detectionStandardTerm: DETECTION_STANDARD_TERM,
    detectionStandardChecked: false,
    partSourceOptions: [
      { value: 'store', label: '门店提供' },
      { value: 'customer', label: '车主自带' },
      { value: 'other', label: '其他来源' }
    ],
    partTierOptions: PART_TIER_OPTIONS,
    partBasisOptions: PART_BASIS_OPTIONS,
    detectionCustomTerms: '',
    teardownScopeItems: [],
    selectedScopeItemIds: [],
    detectionRisksText: '',
    quoteOwnerLink: null,
    quoteOwnerLinkTitle: '',
    quoteOwnerLinkTip: '',
    availableReports: [],
    selectedReportId: '',
    selectedReportLabel: '',
    selectedReportPublishedAtText: '',
    selectedReportIndex: 0,
    totalText: '¥0',
    readOnly: false,
    quoteLocked: false,
    submitting: false,
    alertChecking: false,
    alertReviewMode: false,
    missingFindingsCount: 0,
    // 检查全正常但车主诉求是保养时，可一键带出的保养施工行名称。
    maintenanceNames: [],
    // 悬浮对话框的上下文与应用结果：报价行的加/改/删只写页面，发报价仍走本页校验。
    assistantContext: null,
    assistantApplied: null,
    canWrite: false,
    canAuthorize: false,
    accessDenied: false,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    supplementNew: false,
    viewQuoteId: '',
    viewQuoteVersion: 0,
    confirmedSupplements: [],
    confirmedSupplementTotalText: '',
    agentScene: { node: 'quote', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onShow() {
    const perm = refreshPermissions(this);
    const readOnly = !perm.quoteWrite || this.data.quoteLocked;
    this.setData({
      canWrite: perm.quoteWrite && !readOnly,
      canAuthorize: perm.diagnosticAuthorize && !readOnly,
      canFollowUp: perm.precheckWrite && !(this.data.order && (this.data.order.deliveredAt || this.data.order.cancelledAt)),
      readOnly,
      accessDenied: !perm.quoteRead
    });
    if (this.data.order) this.applyDeepRevokeFromPrecheck();
    this.applyDeepAdviceFromPrecheck();
    // 从预检页补录结论返回时，补检进度与未检查清单要跟着刷新，不改动正在编辑的报价行。
    if (this.data.orderId && this.data.order && !this.data.submitting) {
      api.getOrder(this.data.orderId).then((order) => this.applyUncheckedFollowUp(order)).catch(() => {});
    }
  },

  // 预检页把已选的「收费做」改成「免费做」时，清掉本页由该建议自动带出的深度诊断费与说明。
  applyDeepRevokeFromPrecheck() {
    if (!this.data.orderId || this.data.isSupplement || this.data.readOnly) return;
    const key = `zj:zhejian_deep_advice_revoke_${this.data.orderId}`;
    let payload = null;
    try { payload = wx.getStorageSync(key); } catch (_) { return; }
    if (!payload) return;
    try { wx.removeStorageSync(key); } catch (_) { /* 忽略 */ }
    const marker = String(payload.name || payload.note || '').slice(0, 18);
    if (!marker) return;
    const prev = String(this.data.detectionNote || '').trim();
    if (prev.indexOf(marker) < 0) return;
    const remaining = prev.split(/\n+/).map((line) => line.trim()).filter(Boolean)
      .filter((line) => line.indexOf(marker) < 0).join('\n');
    this.setData({
      detectionNote: remaining,
      detectionEnabled: false,
      detectionPart: '',
      detectionPrice: '',
      detectionPriceText: '',
      detectionStandardChecked: false,
      detectionCustomTerms: '',
      detectionCustomOpen: false,
      selectedScopeItemIds: [],
      detectionRisksText: ''
    }, () => {
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  // 接收预检第 3 页「收费深度诊断」带过来的范围建议：只预填范围说明并开启深度诊断/拆检费，绝不预填金额。
  // 金额必须由门店填写（>0 元），费用约定与车主报价确认构成收费授权。
  applyDeepAdviceFromPrecheck() {
    if (!this.data.orderId || this.data.isSupplement || this.data.readOnly) return;
    const key = `zj:zhejian_deep_advice_${this.data.orderId}`;
    let payload = null;
    try { payload = wx.getStorageSync(key); } catch (_) { return; }
    if (!payload || !payload.note) return;
    const text = String(payload.note).trim();
    if (!text) return;
    const marker = String(payload.name || text).slice(0, 18);
    if (this.data.detectionEnabled && String(this.data.detectionNote || '').indexOf(marker) >= 0) {
      try { wx.removeStorageSync(key); } catch (_) { /* 忽略 */ }
      return;
    }
    const prev = String(this.data.detectionNote || '').trim();
    const merged = prev.indexOf(marker) >= 0 ? prev : (prev ? `${prev}\n${text}` : text);
    this.setData({
      detectionEnabled: true,
      detectionNote: merged
    }, () => {
      if (String(this.data.detectionNote || '').indexOf(marker) >= 0) {
        try { wx.removeStorageSync(key); } catch (_) { /* 忽略 */ }
      }
    });
    if (this.draft) this.draft.schedule();
    wx.showToast({ title: '已填入深度诊断范围，请填写金额与约定', icon: 'none', duration: 3000 });
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
  },

  // 查看某一版增项（只读）：已确认的那一版保持原样，不能改。
  openSupplementView(event) {
    const quoteId = (event && event.currentTarget && event.currentTarget.dataset.quoteId) || '';
    if (!quoteId || !this.data.orderId) return;
    wx.redirectTo({
      url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId)
        + '&kind=supplement&quoteId=' + encodeURIComponent(quoteId)
    });
  },

  // 从只读查看切回「新建增项」。
  startNewSupplement() {
    if (!this.data.orderId) return;
    wx.redirectTo({
      url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId) + '&kind=supplement'
    });
  },

  noop() {},

  closeQuoteOwnerLink() {
    this.setData({ quoteOwnerLink: null });
    wx.navigateBack();
  },

  copyQuoteOwnerPath() {
    if (!this.data.quoteOwnerLink) return;
    wx.setClipboardData({
      data: this.data.quoteOwnerLink.path,
      success: () => wx.showToast({ title: '车主页面路径已复制', icon: 'none' })
    });
  },

  onReportChange(event) {
    const index = Number(event.detail.value);
    const report = this.data.availableReports[index];
    if (!report) return;
    this.setData({
      selectedReportIndex: index,
      selectedReportId: report.id,
      selectedReportLabel: report.scopeLabel || '',
      selectedReportPublishedAtText: report.publishedAtText || ''
    });
    const quoteId = (this.data.quoteOwnerLink && this.data.quoteOwnerLink.quoteId) || '';
    if (!quoteId) return;
    api.createOwnerLink(this.data.orderId, 'quote', quoteId, '', report.id).then((link) => {
      this.setData({ quoteOwnerLink: Object.assign({}, link, { quoteId }) });
    }).catch(() => {
      wx.showToast({ title: '附带报告切换失败，请重试', icon: 'none' });
    });
  },

  goFaceConfirmAfterIssue() {
    if (!this.data.quoteOwnerLink || !ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    const quoteId = this.data.quoteOwnerLink.quoteId || '';
    const orderId = this.data.orderId;
    this.setData({ quoteOwnerLink: null });
    wx.redirectTo({
      url: '/pages/confirm/index?id=' + encodeURIComponent(orderId) + '&mode=face'
        + (quoteId ? '&quoteId=' + encodeURIComponent(quoteId) : '')
    });
  },

  onShareAppMessage() {
    if (this.data.quoteOwnerLink) {
      return {
        title: this.data.quoteOwnerLinkTitle || '请车主本人确认报价',
        path: this.data.quoteOwnerLink.path
      };
    }
    return {
      title: '辙见报价单',
      path: '/pages/workbench/index'
    };
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  onLoad(options) {
    const isSupplement = options.kind === 'supplement';
    const viewQuoteId = options.quoteId || '';
    const workKey = isSupplement ? decodeOption(options.workKey) : '';
    this.setData({
      orderId: options.id,
      quoteKind: isSupplement ? 'supplement' : 'main',
      isSupplement,
      workKey,
      viewQuoteId,
      forceWithoutPrecheck: options.force === '1',
      recentParts: readRecentParts()
    });
    this.loadRecentFeeTerms();
    this.loadCommonParts();
    const perm = refreshPermissions(this);
    if (!perm.quoteWrite) {
      this.setData({ readOnly: true, canWrite: false, canAuthorize: false });
    }
    api.getOrder(options.id).then((order) => {
      // 请求期间角色可能被老板调整，回填时必须重新读取最新权限。
      const latestPerm = refreshPermissions(this);
      const mainQuote = order.mainQuote;
      const supplements = (order.supplements || [])
        .filter((quote) => quote.status !== 'void')
        .slice()
        .sort((a, b) => (a.version || 0) - (b.version || 0));
      const latestSupplement = supplements.length ? supplements[supplements.length - 1] : null;
      const viewQuote = viewQuoteId ? (supplements.find((quote) => quote.id === viewQuoteId) || null) : null;
      // 允许多次增项：最新一版已被车主确认时，本次是「新建增项」，已确认那版保持只读不动。
      const supplementNew = isSupplement && !viewQuote && !!latestSupplement && latestSupplement.status === 'confirmed';
      const currentSupplement = isSupplement
        ? (viewQuote || (supplementNew ? null : latestSupplement))
        : null;
      // 已确认报价仍需在只读页展示真实明细，不能用空白草稿替代。
      const quoteLines = isSupplement
        ? (currentSupplement && currentSupplement.lines ? currentSupplement.lines : [])
        : (mainQuote && mainQuote.lines ? mainQuote.lines : []);
      const detection = quoteLines.find((line) => line.kind === 'inspection');
      const repairQuoteLines = quoteLines.filter((line) => line.kind !== 'inspection');
      // 查看某一版增项时整页只读；新建增项不再因为「已有已确认增项」而锁死。
      const confirmedSupplements = supplements.filter((quote) => quote.status === 'confirmed');
      const quoteLocked = !!order.deliveredAt || !!order.cancelledAt
        || (!isSupplement && !!mainQuote && mainQuote.status === 'confirmed')
        || (isSupplement && !!viewQuote);
      const readOnly = quoteLocked || !latestPerm.quoteWrite;
      const canWrite = latestPerm.quoteWrite && !readOnly;
      // 施工页新建项目的现场照片：仅在可编辑的增项报价里作为临时依据照片出现，查看旧版或只读时不展示。
      const allowWorkPending = isSupplement && !viewQuote && !readOnly && !quoteLocked;
      const pendingItems = allowWorkPending ? workPendingQuote.list(order.id || options.id) : [];
      const selectedWorkPending = allowWorkPending && workKey
        ? (pendingItems.find((item) => item.key === workKey) || null)
        : null;
      this.selectedWorkPending = selectedWorkPending;
      const pendingPhotos = pendingPhotoViews(pendingItems);
      const photos = pendingPhotos.concat(confirmedEvidencePhotos(order));
      const abnormal = abnormalFindings(order);
      this.localDraftRestored = false;
      // 草稿按「主报价 / 编辑现有增项 / 新建增项」分开存，避免上一版的内容串到新一版里。
      this.draft = orderDraft.create(this, {
        node: isSupplement
          ? (viewQuote ? 'quote-supplement-view' : (supplementNew ? 'quote-supplement-new' : 'quote-supplement'))
          : 'quote',
        keys: ['lines', 'detectionEnabled', 'selectedAuthorizationId', 'detectionNote', 'detectionPart', 'detectionCustomOpen', 'detectionPrice', 'detectionPriceText', 'detectionStandardChecked', 'detectionCustomTerms', 'selectedScopeItemIds', 'detectionRisksText'],
        getOrder: () => this.data.order,
        isLocked: () => this.data.readOnly || this.data.quoteLocked
      });
      const editableMainNew = !isSupplement && !readOnly && !quoteLocked && !repairQuoteLines.length;
      const localDraft = editableMainNew ? this.draft.read() : null;
      this.agentLocalDraftSavedAt = localDraft ? localDraft.savedAt : 0;
      const restoredLocalLines = localDraft && this.draft.shouldUse(localDraft, order)
        && localDraft.payload && Array.isArray(localDraft.payload.lines)
        ? localDraft.payload.lines
          .filter((line) => !isBlankLine(line) && !isInspectionQuoteName(line.name))
          .map((line) => Object.assign({}, line, {
            key: line.key || blankLine().key,
            qtyText: line.qtyText || formatQtyText(line.qty || 1),
            unit: '',
            warranty: normalizeWarranty(line.warranty)
          }))
        : null;
      const localDraftLines = restoredLocalLines && restoredLocalLines.length ? restoredLocalLines : null;
      let lines;

      if (isSupplement && !currentSupplement) {
        // 新增项报价不能回退复制主报价，否则会把已确认旧项目再次收费。
        // 自动带入尚未形成施工/报价处理的检测发现（含已授权拆检异常结论）；没有新发现时保持为空，由店员手工新增。
        const seen = new Set();
        const findings = quoteableFindings(abnormal)
          .filter((finding) => finding.disposition !== 'observe'
            && finding.disposition !== 'quote' && finding.disposition !== 'repair')
          .filter((finding) => {
            const key = String(finding.title || '').trim() || findingQuoteName(finding);
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        lines = findings.map(findingLine);
      } else if (repairQuoteLines.length) {
        lines = repairQuoteLines.map(lineFromQuote);
      } else if (localDraftLines) {
        // 本机草稿直接铺回去，避免先闪占位再恢复。
        lines = localDraftLines;
      } else if (editableMainNew) {
        // 报价页不自动 AI 补项目：新主报价从干净清单开始，由店员手工添加、带出检测发现或点右下角 AI 助手。
        lines = [];
      } else {
        // 只读且无已保存明细时才平铺预检异常项。
        lines = quoteableFindings(abnormal).map(findingLine);
      }

      const hasInspection = !!((order.inspectionItems || []).length || (order.findings || []).length);
      // 本次未检查的项目：报价前先列清，发出后车主也会看到同一份清单。
      const uncheckedItems = uncheckedItemsFor({
        inspectionItems: order.inspectionItems || [],
        precheckMode: order.precheckMode,
        liftDone: order.liftDone
      });
      // 车主对未检查项目的回执展示在当前查看的这一版报价上。
      const ackSource = isSupplement ? currentSupplement : mainQuote;
      const uncheckedAck = ackSource && ackSource.uncheckedAck
        ? {
            ...ackSource.uncheckedAck,
            atText: ackSource.uncheckedAck.at
              ? formatDate(new Date(ackSource.uncheckedAck.at).getTime(), true)
              : ''
          }
        : null;

      lines = withAutoEvidencePhotos(order, lines, photos);
      lines = this.appendWorkPendingLine(lines, selectedWorkPending);

      const savedTermsState = detectionTermsState(detection ? detection.feeTerms : '');
      const savedDetectionNote = detection
        ? String((detection.evidence && detection.evidence.note) || '').trim()
        : '';
      const authorizations = order.diagnosticAuthorizations || [];
      const linkedAuthorizationId = detection && mainQuote ? mainQuote.diagnosticAuthorizationId : '';
      const selectedAuthorization = authorizations.find((item) => item.id === linkedAuthorizationId && item.status === 'confirmed');
      const quoteableCount = quoteableFindings(abnormal).length;
      const maintenanceNames = isSupplement || readOnly ? [] : maintenanceCandidateNames(order, lines);
      this.setData({
        order,
        authorizations,
        selectedAuthorizationId: selectedAuthorization ? selectedAuthorization.id : '',
        detectionEnabled: !isSupplement && !!detection,
        lines,
        maintenanceNames,
        linesEmptyHint: hasInspection
          ? (quoteableCount > 0
              ? '可点上方「带出检测发现」添加，或点下方「+ 添加项目」手工填写'
              : (maintenanceNames.length
                  ? '检查无异常，可点上方「带出保养项目」添加或点下方「+ 添加项目」手工填写'
                  : '暂无可报价的维修项目'))
          : '暂无检测结果，可手动添加项目',
        photos,
        uncheckedItems,
        uncheckedExpanded: false,
        uncheckedAck,
        uncheckedFollowUp: order.uncheckedFollowUp || null,
        uncheckedProgress: normalizeUncheckedProgress(order.uncheckedProgress),
        followUpAtText: order.uncheckedFollowUp && order.uncheckedFollowUp.at
          ? formatDate(new Date(order.uncheckedFollowUp.at).getTime(), true)
          : '',
        quoteLocked,
        readOnly,
        supplementNew,
        viewQuoteId: viewQuote ? viewQuote.id : '',
        viewQuoteVersion: viewQuote ? (viewQuote.version || 0) : 0,
        confirmedSupplements: confirmedSupplements.map((quote) => ({
          id: quote.id,
          version: quote.version || 0,
          totalText: formatMoney(quote.total || 0)
        })),
        confirmedSupplementTotalText: formatMoney(confirmedSupplements.reduce((sum, quote) => sum + (Number(quote.total) || 0), 0)),
        detectionPrice: detection ? detection.price : 0,
        detectionPriceText: detection ? (detection.price / 100).toFixed(2) : '',
        detectionNote: savedDetectionNote || (selectedAuthorization ? String(selectedAuthorization.scopeReason || '').trim() : ''),
        detectionPart: detection
          ? String(detection.scopePart || (detection.proposedScopeSnapshot && detection.proposedScopeSnapshot.scopePart) || '').trim()
          : '',
        detectionCustomOpen: !!savedTermsState.detectionCustomTerms,
        detectionStandardChecked: savedTermsState.detectionStandardChecked,
        detectionCustomTerms: savedTermsState.detectionCustomTerms,
        lockedAuthorizationTerms: selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '',
        selectedScopeItemIds: detection && detection.proposedScopeSnapshot && Array.isArray(detection.proposedScopeSnapshot.items)
          ? detection.proposedScopeSnapshot.items.map((item) => item.itemId).filter(Boolean).slice(0, 8) : [],
        detectionRisksText: detection && detection.proposedScopeSnapshot ? String(detection.proposedScopeSnapshot.risks || '') : '',
        canWrite,
        canAuthorize: latestPerm.diagnosticAuthorize && !readOnly,
        canFollowUp: latestPerm.precheckWrite && !order.deliveredAt && !order.cancelledAt
      }, () => {
        this.recalc();
        if (this.draft.apply()) {
          this.localDraftRestored = true;
          const restoredLines = (this.data.lines || [])
            .filter((line) => !isBlankLine(line) && !isInspectionQuoteName(line.name))
            .map((line) => Object.assign({}, line, {
              key: line.key || blankLine().key,
              qtyText: line.qtyText || formatQtyText(line.qty || 1),
              unit: '',
              warranty: normalizeWarranty(line.warranty)
            }));
          const restoredWithPending = this.appendWorkPendingLine(
            withAutoEvidencePhotos(order, restoredLines, photos),
            selectedWorkPending
          );
          this.setData({
            lines: restoredWithPending,
            detectionCustomOpen: !!(this.data.detectionCustomOpen || String(this.data.detectionCustomTerms || '').trim())
          });
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的报价内容', icon: 'none', duration: 2000 });
        }
        this.syncAgentScene();
        this.restoreAgentDraft(this.agentLocalDraftSavedAt || 0);
        this.applyDeepRevokeFromPrecheck();
        this.applyDeepAdviceFromPrecheck();
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '报价单加载失败', icon: 'none' });
    });
  },

  evidencePhotosWithPending(order) {
    const pending = (this.data.photos || []).filter((photo) => photo && photo.pending);
    return pending.concat(confirmedEvidencePhotos(order));
  },

  // 施工页带来的新项目先作为可编辑的报价行出现；员工改名或删掉都只改本页，不自动改施工页记录。
  appendWorkPendingLine(lines, item) {
    const base = Array.isArray(lines) ? lines : [];
    if (!item || !this.data.isSupplement || this.data.viewQuoteId || this.data.readOnly || this.data.quoteLocked) return base;
    const name = String(item.name || '').trim();
    const photo = pendingPhotoView(item);
    if (!name || isInspectionQuoteName(name) || !photo) return base;
    if (base.some((line) => line && line.photoId === photo.id)) return base;
    const sameIndex = base.findIndex((line) => line && normalizeQuoteName(line.name) === normalizeQuoteName(name));
    if (sameIndex >= 0) {
      if (base[sameIndex].photoId) return base;
      const next = base.slice();
      next[sameIndex] = Object.assign({}, base[sameIndex], {
        photoId: photo.id,
        note: String(base[sameIndex].note || '').trim() || String(item.description || item.photo.caption || '').trim()
      });
      return next;
    }
    return base.concat(withLineView(Object.assign(blankLine(name), {
      note: String(item.description || item.photo.caption || '').trim(),
      photoId: photo.id
    })));
  },

  // 报价保存成功后只清掉确实用进本单的施工页待报价项目；失败或未采用的保留。
  consumeWorkPending(keys) {
    const used = new Set((keys || []).filter(Boolean));
    if (!used.size || !this.data.orderId) return;
    const remaining = workPendingQuote.list(this.data.orderId).filter((item) => !used.has(item.key));
    workPendingQuote.saveAll(this.data.orderId, remaining);
    if (this.selectedWorkPending && used.has(this.selectedWorkPending.key)) this.selectedWorkPending = null;
    const photos = (this.data.photos || []).filter((photo) => !(photo && photo.pending && used.has(photo.id)));
    this.setData({
      photos,
      workKey: used.has(this.data.workKey) ? '' : this.data.workKey
    });
  },

  recalc() {
    const repairTotal = this.data.lines.reduce((sum, line) => {
      return sum + lineAmountCents(line.qty, line.price);
    }, 0);
    const detectionTotal = this.data.detectionEnabled
      ? (Number(this.data.detectionPrice) || 0)
      : 0;
    this.setData({
      totalText: formatMoney(repairTotal + detectionTotal),
      missingFindingsCount: this.missingFindings().length,
      maintenanceNames: this.data.isSupplement || this.data.readOnly
        ? []
        : maintenanceCandidateNames(this.data.order, this.data.lines)
    }, () => this.syncAgentScene());
  },

  // 还没进报价的检测发现：本地按预检异常与已授权拆检异常计算，手动点「带出检测发现」才带入。
  missingFindings() {
    const names = new Set();
    (this.data.lines || []).forEach((line) => {
      const name = String(line.name || '').trim();
      if (name) names.add(name);
      const findingTitle = String(line.findingTitle || '').trim();
      if (findingTitle) names.add(findingTitle);
    });
    return quoteableFindings(abnormalFindings(this.data.order)).filter((finding) => {
      // 增项只补未处理的新发现，避免把已报价或已施工的项目再次收费。
      if (this.data.isSupplement && ['observe', 'quote', 'repair'].includes(finding.disposition)) return false;
      const title = String(finding.title || '').trim();
      const quoteName = findingQuoteName(finding);
      if (!quoteName) return false;
      if (title && names.has(title)) return false;
      return !names.has(quoteName);
    });
  },

  toggleDetection(event) {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.readOnly || this.data.isSupplement) return;
    const enabled = event.detail.value;
    const authorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId && item.status === 'confirmed')
      || this.data.authorizations.find((item) => item.status === 'confirmed');
    if (enabled && authorization) {
      const termsState = detectionTermsState(authorization.feeTerms);
      this.setData({
        selectedAuthorizationId: authorization.id,
        lockedAuthorizationTerms: String(authorization.feeTerms || ''),
        detectionPrice: authorization.amount,
        detectionPriceText: (authorization.amount / 100).toFixed(2),
        detectionNote: String(this.data.detectionNote || '').trim()
          ? this.data.detectionNote
          : String(authorization.scopeReason || '').trim(),
        detectionCustomOpen: !!termsState.detectionCustomTerms,
        ...termsState
      });
      if (this.draft) this.draft.schedule();
    }
    this.setData({ detectionEnabled: enabled }, () => {
      if (!enabled) {
        ['detectionNote', 'detectionPrice', 'detectionFeeTerms'].forEach((key) => {
          validation.clearFieldError(this, key);
        });
      }
      this.recalc();
      if (this.draft) this.draft.schedule();
      if (enabled) this.loadTeardownScopeItems();
    });
  },

  loadTeardownScopeItems() {
    if (this.data.isSupplement || typeof api.getTeardown !== 'function') return;
    return api.getTeardown(this.data.orderId).then((view) => {
      const options = ((view && (view.candidateItems || view.items)) || [])
        .filter((item) => item && item.id && !item.authorizationId && item.editable !== false)
        .slice(0, 50);
      const ids = new Set(options.map((item) => item.id));
      const selected = (this.data.selectedScopeItemIds || []).filter((id) => ids.has(id)).slice(0, 8);
      this.setData({
        selectedScopeItemIds: selected,
        teardownScopeItems: options.map((item) => Object.assign({}, item, { checked: selected.includes(item.id) }))
      });
    }).catch(() => {});
  },

  toggleScopeItem(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    const ids = (this.data.selectedScopeItemIds || []).slice();
    const index = ids.indexOf(id);
    if (index >= 0) ids.splice(index, 1);
    else if (ids.length < 8) ids.push(id);
    else {
      wx.showToast({ title: '单次报价最多选 8 个拆检部位', icon: 'none' });
      return;
    }
    if (index < 0) validation.clearFieldError(this, 'detectionPart');
    this.setData({
      selectedScopeItemIds: ids,
      ...(index < 0 && ids.length ? { detectionPart: '' } : {}),
      teardownScopeItems: this.data.teardownScopeItems.map((item) => Object.assign({}, item, { checked: ids.includes(item.id) }))
    }, () => this.recalc());
    validation.clearFieldError(this, 'detectionNote');
    if (this.draft) this.draft.schedule();
  },

  onDetectionRisksInput(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    this.setData({ detectionRisksText: event.detail.value });
    if (this.draft) this.draft.schedule();
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    if (error.target && error.target.indexOf('quote-line-') === 0) {
      const lineExists = this.data.lines.some((line) => error.target.indexOf(`quote-line-${line.key}-`) === 0);
      if (!lineExists) error.target = 'quote-lines';
    }
    validation.locate(this, error);
  },

  onDetectionNoteInput(event) {
    if (this.data.readOnly) return;
    this.setData({ detectionNote: event.detail.value });
    validation.clearFieldError(this, 'detectionNote');
    if (this.draft) this.draft.schedule();
  },

  onDetectionPartInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    const value = event.detail.value;
    const patch = { detectionPart: value };
    if (String(value || '').trim()) {
      patch.selectedScopeItemIds = [];
      patch.teardownScopeItems = (this.data.teardownScopeItems || []).map((item) => Object.assign({}, item, { checked: false }));
    }
    this.setData(patch);
    validation.clearFieldError(this, 'detectionPart');
    if (this.draft) this.draft.schedule();
  },

  openDetectionCustom() {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomOpen: true });
    if (this.draft) this.draft.schedule();
  },

  onDetectionPriceInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    const price = Math.round((Number(event.detail.value) || 0) * 100);
    this.setData({ detectionPrice: price, detectionPriceText: event.detail.value }, () => {
      validation.clearFieldError(this, 'detectionPrice');
      this.recalc();
    });
    if (this.draft) this.draft.schedule();
  },

  toggleDetectionStandard() {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionStandardChecked: !this.data.detectionStandardChecked });
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  onDetectionCustomInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomTerms: event.detail.value });
    validation.clearOnInput(this, event);
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  // 最近用过的自定义约定：点击即填入输入框。
  applyRecentTerm(event) {
    const term = event.currentTarget.dataset.term;
    if (!term || this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomTerms: term, detectionCustomOpen: true });
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  // 「最近用过」改为门店级服务端存储：读取失败不阻塞页面，列表保持为空。
  loadRecentFeeTerms() {
    Promise.resolve()
      .then(() => api.getRecentFeeTerms())
      .then((result) => {
        this.setData({ recentFeeTerms: recentTermsOf(result) });
      })
      .catch(() => {
        this.setData({ recentFeeTerms: [] });
      });
  },

  // 仅在实际用了自定义约定时保存；保存失败不影响已提交的报价。
  saveRecentFeeTerm(term) {
    const value = String(term || '').trim();
    if (!value) return;
    Promise.resolve()
      .then(() => api.saveRecentFeeTerm(value))
      .then((result) => {
        this.setData({ recentFeeTerms: recentTermsOf(result) });
      })
      .catch(() => {});
  },

  // 常用配件以门店级为准；接口失败时保留本机兜底列表，不阻塞报价。
  loadCommonParts() {
    Promise.resolve()
      .then(() => api.getCommonParts())
      .then((result) => {
        this.setData({ recentParts: commonPartsOf(result) });
      })
      .catch(() => {});
  },

  onLineInput(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    const value = event.detail.value;
    const lines = this.data.lines.slice();
    const line = Object.assign({}, lines[index]);

    if (field === 'name') {
      line.name = value;
      const photos = this.evidencePhotosWithPending(this.data.order);
      const hasValidSelection = line.photoId && photos.some((photo) => photo.id === line.photoId);
      if (!hasValidSelection) line.photoId = autoPhotoIdForLine(this.data.order, line, photos);
    } else if (field === 'qty') {
      line.qtyText = String(value);
      line.qty = lineQty(value);
    } else if (field === 'price') {
      line.price = Math.round((Number(value) || 0) * 100);
      line.priceText = value;
    } else if (field === 'note') {
      line.note = value;
    } else if (['partBrand', 'partModel', 'warranty'].includes(field)) {
      line[field] = value;
    }

    line.amountText = formatMoney(lineAmountCents(line.qty, line.price));
    lines[index] = line;
    if (['name', 'qty', 'price', 'note'].includes(field)) this.agentFocusItem = String(line.name || '').trim();
    this.setData({ lines, alertReviewMode: false }, () => {
      this.alertApprovedKey = '';
      const errorKey = lineErrorKey(line, field);
      validation.clearFieldError(this, errorKey);
      const isCandidate = line.name.trim() || Number(line.price) > 0 || line.note.trim();
      if (['name', 'price', 'note'].includes(field) && isCandidate) {
        validation.clearFieldError(this, 'quoteEmpty');
      }
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  // 免费项快捷入口：把本行金额显式记为 0，不走“没填金额”的空白状态。
  setLineFree(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    const line = Object.assign({}, lines[index], { price: 0, priceText: '0' });
    lines[index] = line;
    this.alertApprovedKey = '';
    this.setData({ lines, alertReviewMode: false });
    validation.clearFieldError(this, lineErrorKey(line, 'price'));
    if (line.name.trim() || line.note.trim()) validation.clearFieldError(this, 'quoteEmpty');
    this.recalc();
    if (this.draft) this.draft.schedule();
  },

  setLineSupply(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const supplyType = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index] || !['service', 'parts'].includes(supplyType)) return;
    lines[index] = Object.assign({}, lines[index], {
      supplyType,
      // 切到纯工时保留已填配件信息，避免误触丢失；含配件来源直接露在行上，不再整块展开明细。
      ...(supplyType === 'service' ? { partSource: 'store' } : {})
    });
    this.setData({ lines });
    validation.clearFieldError(this, lineErrorKey(lines[index], 'supplyType'));
    if (supplyType === 'service') {
      ['partSource', 'partBrand', 'partModel'].forEach((field) => {
        validation.clearFieldError(this, lineErrorKey(lines[index], field));
      });
    }
    if (this.draft) this.draft.schedule();
  },

  setPartSource(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partSource = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    const line = lines[index];
    // 车主自带时类型固定为「车主自带」；改回门店/其他来源时清掉自动带出的 customer，避免残留错误类型。
    const partTier = partSource === 'customer'
      ? 'customer'
      : (line.partTier === 'customer' ? '' : (line.partTier || ''));
    lines[index] = Object.assign({}, line, { partSource, partTier });
    this.setData({ lines });
    validation.clearFieldError(this, lineErrorKey(lines[index], 'partSource'));
    if (this.draft) this.draft.schedule();
  },

  setPartTier(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partTier = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    lines[index] = Object.assign({}, lines[index], { partTier });
    this.setData({ lines });
    if (this.draft) this.draft.schedule();
  },

  setPartBasis(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partBasis = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    lines[index] = Object.assign({}, lines[index], { partBasis });
    this.setData({ lines });
    if (this.draft) this.draft.schedule();
  },

  toggleLineDetail(event) {
    const index = Number(event.currentTarget.dataset.index);
    const line = this.data.lines[index];
    if (!line) return;
    this.setData({ [`lines[${index}].detailOpen`]: !line.detailOpen });
  },

  // 常用配件：一次带出品牌与型号，名称为空时一并带出
  applyRecentPart(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const recentIndex = Number(event.currentTarget.dataset.recentIndex);
    const line = this.data.lines[index];
    const recent = this.data.recentParts[recentIndex];
    if (!line || !recent) return;
    const updated = Object.assign({}, line, {
      partBrand: recent.partBrand,
      partModel: recent.partModel
    });
    if (!String(line.name || '').trim() && recent.name) updated.name = recent.name;
    this.setData({ [`lines[${index}]`]: updated });
    validation.clearFieldError(this, lineErrorKey(line, 'partBrand'));
    validation.clearFieldError(this, lineErrorKey(line, 'partModel'));
    if (this.draft) this.draft.schedule();
  },

  // 预警只在店员手动点「查市场价 / 重新检查」或点提交报价时触发，平时编辑与进页面不自动扫描。
  buildAlertPayload() {
    return {
      quote: {
        kind: this.data.quoteKind,
        lines: (this.data.lines || []).map((line) => ({
          name: String(line.name || '').trim(),
          price: Math.max(0, Math.round(Number(line.price) || 0)),
          supplyType: line.supplyType || '',
          warranty: String(line.warranty || '').trim(),
          photoId: line.photoId || '',
          note: String(line.note || '').trim(),
          partBrand: String(line.partBrand || '').trim(),
          partModel: String(line.partModel || '').trim(),
          partSource: String(line.partSource || '').trim()
        }))
      }
    };
  },

  scanAlerts() {
    if (this.data.readOnly) return;
    if (!this.selectComponent) return;
    const panel = this.selectComponent('#ai-alerts');
    if (!panel) {
      // 预警面板随页面渲染创建，首次数据回调时可能还没挂载；稍后重试一次。
      if (this.alertScanRetried) return;
      this.alertScanRetried = true;
      setTimeout(() => this.scanAlerts(), 200);
      return;
    }
    panel.scan(this.buildAlertPayload());
  },

  onAlertsRescan() {
    this.alertApprovedKey = '';
    this.setData({ alertReviewMode: false });
    this.scanAlerts();
  },

  alertReviewKeyOf(payload) {
    return JSON.stringify((payload && payload.quote) || {});
  },

  onAlertReviewProceed() {
    if (this.data.submitting || this.data.readOnly) return;
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.closePanel === 'function') panel.closePanel();
    this.alertApprovedKey = this.alertReviewKeyOf(this.buildAlertPayload());
    this.setData({ alertReviewMode: false });
    this.submit();
  },

  onMarketScan() {
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.scanMarket === 'function') panel.scanMarket(this.buildAlertPayload());
  },

  onAlertState(event) {
    const detail = (event && event.detail) || {};
    this.setData({
      alertPending: Number(detail.pending) || 0,
      alertLoading: !!detail.loading,
      alertError: !!detail.hasError,
      alertNudge: !!detail.nudge
    });
  },

  openAiAlerts() {
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.openPanel === 'function') panel.openPanel();
  },

  addLine() {
    if (this.data.readOnly) return;
    this.alertApprovedKey = '';
    this.setData({ lines: this.data.lines.concat([blankLine()]), alertReviewMode: false });
    if (this.draft) this.draft.schedule();
  },

  // 未检查项目默认收起，避免挤占报价编辑空间。
  toggleUnchecked() {
    this.setData({ uncheckedExpanded: !this.data.uncheckedExpanded });
  },

  // 车主要求补检后，门店安排补检：只记录安排与说明，是否补检看预检页真实补录的结论。
  onFollowUpNoteInput(event) {
    this.setData({ followUpNote: event.detail.value });
  },

  planFollowUp() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.followUpSubmitting) return;
    this.submitFollowUp(String(this.data.followUpNote || '').trim());
  },

  submitFollowUp(note) {
    this.setData({ followUpSubmitting: true });
    api.planUncheckedFollowUp(this.data.orderId, { note }).then((order) => {
      this.applyUncheckedFollowUp(order);
      this.setData({ followUpSubmitting: false });
      wx.showToast({ title: '已安排补检', icon: 'success' });
    }).catch((error) => {
      this.setData({ followUpSubmitting: false });
      wx.showToast({ title: error.message || '安排补检失败', icon: 'none', duration: 2600 });
    });
  },

  // 补检结论只在预检页真实补录；这里同步进度与未检查清单，不改动正在编辑的报价行。
  applyUncheckedFollowUp(order) {
    const followUp = (order && order.uncheckedFollowUp) || null;
    const progress = normalizeUncheckedProgress(order && order.uncheckedProgress);
    this.setData({
      order: order || this.data.order,
      uncheckedFollowUp: followUp,
      uncheckedProgress: progress,
      followUpAtText: followUp && followUp.at ? formatDate(new Date(followUp.at).getTime(), true) : '',
      uncheckedItems: order
        ? uncheckedItemsFor({
            inspectionItems: order.inspectionItems || [],
            precheckMode: order.precheckMode,
            liftDone: order.liftDone
          })
        : this.data.uncheckedItems,
      maintenanceNames: this.data.isSupplement || this.data.readOnly
        ? []
        : maintenanceCandidateNames(order || this.data.order, this.data.lines)
    });
  },

  goPrecheckForUnchecked() {
    if (!this.data.orderId) return;
    wx.navigateTo({ url: '/pages/inspect/index?id=' + encodeURIComponent(this.data.orderId) });
  },

  // 车主到店做保养且检查全正常：按诉求带出保养施工行，价格留空由店员填写，重复点击不重复添加。
  useMaintenance() {
    if (this.data.readOnly) return;
    const names = maintenanceCandidateNames(this.data.order, this.data.lines);
    if (!names.length) {
      wx.showToast({ title: '没有可带出的保养项目', icon: 'none' });
      return;
    }
    const appended = names.map((name) => blankLine(name));
    this.setData({ lines: this.data.lines.concat(appended), alertReviewMode: false }, () => this.recalc());
    validation.clearFieldError(this, 'quoteEmpty');
    if (this.draft) this.draft.schedule();
  },

  useFindings() {
    if (this.data.readOnly) return;
    const findings = this.missingFindings();
    if (!findings.length) {
      wx.showToast({ title: '没有可带出的检测发现', icon: 'none' });
      return;
    }
    const photos = this.evidencePhotosWithPending(this.data.order);
    const appended = findings.map((finding) => {
      const line = findingLine(finding);
      return Object.assign(line, { photoId: autoPhotoIdForLine(this.data.order, line, photos) });
    });
    this.setData({ lines: this.data.lines.concat(appended), alertReviewMode: false }, () => this.recalc());
    if (this.draft) this.draft.schedule();
  },

  removeLine(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const lines = this.data.lines.slice();
    lines.splice(index, 1);
    this.alertApprovedKey = '';
    this.setData({ lines, alertReviewMode: false }, () => {
      const candidates = this.data.lines.filter((item) => item.name.trim() || Number(item.price) > 0 || item.note.trim());
      if (candidates.length) validation.clearFieldError(this, 'quoteEmpty');
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  // 报价单校验只有一个口径：发送前校验与对话框进度盘点都读这里，避免两处规则各写一遍。
  buildQuoteValidation() {
    const detectionEnabled = this.data.detectionEnabled;
    const selectedAuthorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId && item.status === 'confirmed');
    const lockedAuthorizationTerms = selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '';
    const customTerms = String(this.data.detectionCustomTerms || '').trim();
    // 已关联已确认事前告知时原样提交告知原文；否则自定义优先于标准约定。
    const feeTerms = detectionEnabled
      ? (lockedAuthorizationTerms || resolveFeeTerms(this.data.detectionStandardChecked, customTerms))
      : '';
    const detectionNote = detectionEnabled ? String(this.data.detectionNote || '').trim() : '';
    const detectionPart = detectionEnabled && !(this.data.selectedScopeItemIds || []).length
      ? String(this.data.detectionPart || '').trim()
      : '';

    const repairCandidates = this.data.lines.filter((line) => {
      return line.name.trim() || Number(line.price) > 0 || line.note.trim();
    });
    const rules = [];
    const values = {};

    if (detectionEnabled) {
      values.detectionPart = String(this.data.detectionPart || '');
      rules.push({
        key: 'detectionPart',
        label: '拆检部位',
        target: 'quote-detection-part',
        message: '请填写拆检部位，或勾选已登记的拆检部位',
        validate: () => !!this.data.selectedAuthorizationId
          || (this.data.selectedScopeItemIds || []).length > 0
          || detectionPart.length > 0
      });
      values.detectionNote = detectionNote;
      rules.push({
        key: 'detectionNote',
        label: '诊断/拆检理由、范围与方法',
        target: 'quote-detection-note',
        message: '请填写诊断/拆检的理由、范围与方法',
        validate: (value) => (this.data.selectedScopeItemIds || []).length > 0 || String(value || '').trim().length > 0
      });
      values.detectionPrice = this.data.detectionPrice;
      rules.push({
        key: 'detectionPrice',
        label: '深度诊断/拆检费金额',
        target: 'quote-detection-price',
        message: '请填写深度诊断/拆检费金额',
        validate: (value) => Number(value) > 0
      });
      values.detectionFeeTerms = feeTerms;
      rules.push({
        key: 'detectionFeeTerms',
        label: '诊断/拆检费收取约定',
        target: 'quote-fee-terms',
        message: '请勾选标准约定或填写自定义约定',
        validate: (value) => String(value || '').trim().length > 0 && String(value || '').length <= 80
      });
    }

    if (!repairCandidates.length && !detectionEnabled) {
      const emptyLine = this.data.lines[0];
      values.quoteEmpty = '';
      rules.push({
        key: 'quoteEmpty',
        label: '收费项目',
        target: emptyLine ? lineErrorTarget(emptyLine, 'name') : 'quote-lines',
        message: '请至少填写一个收费项目',
        validate: () => false
      });
    }

    repairCandidates.forEach((line) => {
      const lineIndex = this.data.lines.indexOf(line);
      const itemLabel = `项目 ${lineIndex + 1}`;
      const itemName = line.name.trim() || '当前项目';
      const addRule = (field, label, message, validate) => {
        const key = lineErrorKey(line, field);
        values[key] = line[field];
        rules.push({
          key,
          label: `${itemLabel} · ${label}`,
          target: lineErrorTarget(line, field),
          message,
          validate
        });
      };
      const checkTypeName = isInspectionQuoteName(line.name);
      addRule('name', '名称', checkTypeName
        ? inspectionQuoteLineError(line.name, { supplement: this.data.isSupplement })
        : '请填写项目名称',
      (value) => String(value || '').trim() && !isInspectionQuoteName(value));
      const qtyKey = lineErrorKey(line, 'qty');
      values[qtyKey] = line.qtyText !== undefined && line.qtyText !== null ? line.qtyText : formatQtyText(line.qty);
      rules.push({
        key: qtyKey,
        label: `${itemLabel} · 数量`,
        target: lineErrorTarget(line, 'qty'),
        message: '项目数量需大于 0，最多两位小数',
        validate: (value) => isValidQty(value)
      });
      const priceKey = lineErrorKey(line, 'price');
      // priceText 未定义的历史行（旧测试/旧数据）按原口径（金额大于 0）兼容；页面行 priceText 为空时必须显式填写或点「免费」。
      const hasPriceText = line.priceText !== undefined && line.priceText !== null;
      values[priceKey] = hasPriceText
        ? line.priceText
        : (Number.isInteger(line.price) && Number(line.price) > 0 ? String(line.price) : '');
      rules.push({
        key: priceKey,
        label: `${itemLabel} · 金额`,
        target: lineErrorTarget(line, 'price'),
        message: '请填写项目金额（免费项目请填 0）',
        // 大于 0 直接有效；0 元免费项必须显式填写（priceText 非空，点「免费」或手填 0）。
        validate: (value) => Number.isInteger(line.price) && line.price >= 0
          && (line.price > 0 || String(value === undefined || value === null ? '' : value).trim() !== '')
      });
      addRule('supplyType', '项目类型', `请选择「${itemName}」是否含配件/材料`, (value) => ['service', 'parts'].includes(value));
      if (line.supplyType === 'parts') {
        addRule('partSource', '配件来源', `请选择「${itemName}」的配件来源`);
        addRule('partModel', '配件型号', `「${itemName}」的配件型号看不出具体型号，请填有效型号（如 0W-20）或留空`,
          (value) => isValidPartModel(value));
      }
    });

    return {
      rules,
      values,
      detectionEnabled,
      detectionNote,
      detectionPart,
      feeTerms,
      lockedAuthorizationTerms,
      customTerms,
      repairCandidates
    };
  },

  // ---------- 报价对话：一句话加项、改价、删项、说明依据 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      // 撤回快照随回复存回来：重新进入页面后「撤回这次改动」仍然可用。
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 报价行连同编号、数量、金额与依据给模型：改哪一项按编号点名，页面按同一口径落地。
  buildAssistantContext() {
    const editable = !this.data.readOnly;
    const items = (this.data.lines || [])
      .filter((line) => String(line.name || '').trim() || Number(line.price) > 0 || String(line.note || '').trim())
      .map((line) => ({
        name: String(line.name || '').trim().slice(0, 100),
        checklistKey: line.key,
        qty: formatQtyText(Number(line.qty) || 1),
        unit: '',
        amountText: lineAmountText(line),
        note: String(line.note || '').slice(0, 500),
        supplyType: line.supplyType || '',
        partSource: line.partSource || '',
        partBrand: String(line.partBrand || '').slice(0, 60),
        partModel: String(line.partModel || '').slice(0, 80),
        partTier: line.partTier || '',
        partBasis: line.partBasis || '',
        warranty: String(line.warranty || '').slice(0, 40),
        editable,
        recordable: editable
      }));
    return { plate: (this.data.order || {}).plateNumber || '', items };
  },

  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    const key = messageId || '';
    if (!this.assistantUndo[key]) this.assistantUndo[key] = emptyUndo();
    return this.assistantUndo[key];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  // added=true 表示这一行是这次新建的，撤回时整行删除；否则撤回按快照还原各字段。
  rememberQuoteLine(undo, line, added) {
    rememberUndoLine(undo, {
      key: line.key,
      added: !!added,
      name: String(line.name || '').slice(0, 100),
      qty: formatQtyText(Number(line.qty) || 1),
      unit: '',
      priceText: lineAmountText(line),
      note: String(line.note || '').slice(0, 500),
      supplyType: line.supplyType || '',
      partSource: line.partSource || '',
      partBrand: String(line.partBrand || '').slice(0, 60),
      partModel: String(line.partModel || '').slice(0, 80),
      partTier: line.partTier || '',
      partBasis: line.partBasis || '',
      warranty: String(line.warranty || '').slice(0, 40),
      photoId: line.photoId || '',
      findingTitle: String(line.findingTitle || '').slice(0, 100)
    });
  },

  // 先按项目编号找，找不到再按名称找：同名项目绝不能重复加一项。
  findQuoteLine(lines, source) {
    const key = String((source && (source.lineKey || source.key)) || '');
    if (key) {
      const index = lines.findIndex((line) => line.key === key);
      if (index >= 0) return { index, line: lines[index] };
    }
    const name = normalizeQuoteName(source && source.name);
    if (!name) return null;
    const byName = lines.findIndex((line) => normalizeQuoteName(line.name) === name);
    return byName >= 0 ? { index: byName, line: lines[byName] } : null;
  },

  // 改价/改数量必须由店员在对话里点名，落到本页仍是这一行的输入值，改动前留原值。
  applyAssistantDraftLines(applier, undo, receipts, lines, result) {
    const centsOf = (text) => {
      const cents = yuanToCents(text);
      return Number.isInteger(cents) && cents >= 0 ? cents : null;
    };

    (result.lines || []).forEach((draft) => {
      const name = String(draft.name || '').trim();
      if (!name) return;
      if (isInspectionQuoteName(name)) {
        applier.addSkipped(`${name}（检测/检查类项目不能列入报价单，如需收费请合并在「深度诊断/拆检费」中）`);
        return;
      }
      const cents = centsOf(draft.amountText);
      const target = this.findQuoteLine(lines, draft);
      if (target) {
        const line = target.line;
        const label = String(line.name || name);
        const moneyChanges = [];
        const moneyNext = {};
        if (cents !== null && cents !== Number(line.price)) {
          moneyChanges.push(`金额 ${lineAmountText(line) || '未填'} 元改成 ${centsInput(cents)} 元`);
          moneyNext.amountText = centsInput(cents);
        }
        const qty = Number(draft.qty);
        if (isValidQty(qty) && lineQty(qty) !== Number(line.qty)) {
          moneyChanges.push(`数量 ${formatQtyText(Number(line.qty) || 1)} 改成 ${formatQtyText(qty)}`);
          moneyNext.qty = formatQtyText(qty);
        }
        if (moneyChanges.length) {
          applier.item({
            name: label,
            kind: 'quoteLine',
            state: 'conflict',
            currentText: `这一项现在金额 ${lineAmountText(line) || '未填'} 元、数量 ${Number(line.qty) || 1}`.slice(0, 200),
            nextText: `按照您在对话框里说的，${moneyChanges.join('、')}`.slice(0, 200),
            extra: Object.assign({ lineKey: line.key, name: label }, moneyNext)
          });
        }
        const currentNote = String(line.note || '').trim();
        const nextNote = String(draft.note || '').trim();
        if (nextNote && !currentNote) {
          this.rememberQuoteLine(undo, line, false);
          lines[target.index] = withLineView(Object.assign({}, line, { note: nextNote }));
          applier.item({ name: label, line: `${label}（补上依据）` });
          validation.clearFieldError(this, lineErrorKey(line, 'note'));
        } else if (nextNote && currentNote && currentNote !== nextNote) {
          applier.item({
            name: label,
            kind: 'quoteLine',
            state: 'conflict',
            currentText: `这一项的依据原来写的是「${currentNote}」`.slice(0, 200),
            nextText: `按照您在对话框里说的，依据是「${nextNote}」`.slice(0, 200),
            extra: Object.assign({ lineKey: line.key, name: label, note: nextNote }, moneyNext)
          });
        } else if (!nextNote) {
          applier.addSkipped(`${label}（这一项已在报价单上，没有要补的内容）`);
        }
        return;
      }
      const created = withLineView(Object.assign(blankLine(name), {
        qty: isValidQty(draft.qty) ? lineQty(draft.qty) : 1,
        qtyText: isValidQty(draft.qty) ? formatQtyText(draft.qty) : '1',
        unit: '',
        price: cents === null ? 0 : cents,
        priceText: cents === null ? '' : centsInput(cents),
        note: String(draft.note || '').slice(0, 500),
        supplyType: ['service', 'parts'].includes(draft.supplyType) ? draft.supplyType : ''
      }));
      // 来自对话的补行同样只取确定维修动作名称；检测照片按规则自动关联已确认说明的检查照片。
      created.photoId = created.photoId
        || autoPhotoIdForLine(this.data.order, created, this.evidencePhotosWithPending(this.data.order));
      this.rememberQuoteLine(undo, created, true);
      lines.push(created);
      applier.item({ name, line: cents === null ? `${name}（金额待填）` : `${name} ${centsInput(created.price)} 元` });
      // AI 绝不代填价格：没说过金额就留空，由门店填。
      if (cents === null) {
        applier.addReview(`${name}：您没说过金额，已留空由门店填写`);
      }
      if (!created.supplyType) applier.addReview(`${name}：请选一下是否含配件/材料`);
    });

    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const target = this.findQuoteLine(lines, fix);
      if (!target) {
        applier.addSkipped(`${String(fix.name || '报价项目')}（这张报价单上没有这一项，未改动）`);
        return;
      }
      const line = target.line;
      const label = String(line.name || '').trim() || '报价项目';
      const from = [];
      const to = [];
      const next = Object.assign({}, line);
      const cents = yuanToCents(fix.amountText);
      if (Number.isInteger(cents) && cents >= 0 && cents !== Number(line.price)) {
        from.push(`金额原来是「${lineAmountText(line) || '未填'}」`);
        to.push(`现在是「${centsInput(cents)}」`);
        next.price = cents;
        next.priceText = centsInput(cents);
        validation.clearFieldError(this, lineErrorKey(line, 'price'));
      }
      const qty = Number(fix.qty);
      if (isValidQty(qty) && lineQty(qty) !== Number(line.qty)) {
        from.push(`数量原来是 ${formatQtyText(Number(line.qty) || 1)}`);
        to.push(`现在是 ${formatQtyText(qty)}`);
        next.qty = lineQty(qty);
        next.qtyText = formatQtyText(qty);
        validation.clearFieldError(this, lineErrorKey(line, 'qty'));
      }
      const nextName = String(fix.nextName || '').trim();
      if (nextName && isInspectionQuoteName(nextName)) {
        applier.addSkipped(`${nextName}（检测/检查类项目不能列入报价单，未改名）`);
      } else if (nextName && normalizeQuoteName(nextName) !== normalizeQuoteName(line.name)) {
        from.push(`名称原来是「${line.name}」`);
        to.push(`现在是「${nextName}」`);
        next.name = nextName;
        validation.clearFieldError(this, lineErrorKey(line, 'name'));
      }
      const nextNote = String(fix.note || '').trim();
      if (nextNote && nextNote !== String(line.note || '').trim()) {
        from.push(`依据原来是「${String(line.note || '').trim() || '未填'}」`);
        to.push(`现在是「${nextNote}」`);
        next.note = nextNote;
      }
      if (!to.length) {
        applier.addSkipped(`${label}（与报价单上记录一致，未改动）`);
        return;
      }
      this.rememberQuoteLine(undo, line, false);
      lines[target.index] = withLineView(next);
      receipts.push(correctionReceipt('correct', label, from.join('，') || '原来未填', to.join('，'), fix.reason));
    });

    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const target = this.findQuoteLine(lines, entry);
      if (!target) {
        applier.addSkipped(`${String(entry.name || '报价项目')}（这张报价单上没有这一项）`);
        return;
      }
      const label = String(target.line.name || '').trim() || '报价项目';
      // 报价单至少要留一个收费项目：删到空由页面拦下，不改状态。
      if (lines.length <= 1) {
        applier.addSkipped(`${label}（报价单至少要留一个收费项目，未删除）`);
        return;
      }
      const removed = lines.splice(target.index, 1)[0];
      this.rememberQuoteLine(undo, removed, false);
      validation.clearFieldError(this, lineErrorKey(removed, 'name'));
      receipts.push(correctionReceipt('remove', label,
        `原来是「${label}」${lineAmountText(removed) ? ` ${lineAmountText(removed)} 元` : ''}`,
        '已从这张报价单删除', entry.reason));
    });
  },

  async onAssistantApply(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    // 店员要求撤回上一次的改动：按那次的快照恢复，本次回复只说明撤回结果。
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '报价单已恢复原样'}`
          : outcome.reason
      }, outcome.done ? 'undo' : undefined);
      return;
    }
    const applied = await this.applyAssistantDraft(result, Array.isArray(detail.photos) ? detail.photos : [], messageId);

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({ seq: this.assistantSeq, messageId }, applied.summary);
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    this.assistantSummaries[messageId] = summary;
    this.assistantConflicts[messageId] = applied.conflicts;
    if (summary.undo) this.assistantUndo[messageId] = summary.undo;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  async onAssistantResolve(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const list = (this.assistantConflicts || {})[messageId] || [];
    const conflict = list.find((entry) => entry.id === detail.conflictId);
    if (!conflict || conflict.status !== 'pending') return;

    if (detail.decision === 'accept') {
      const blocked = this.applyAssistantConflict(conflict, messageId);
      if (blocked) {
        wx.showToast({ title: blocked, icon: 'none' });
        return;
      }
      conflict.status = 'accepted';
    } else {
      conflict.status = 'kept';
    }

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({}, (this.assistantSummaries || {})[messageId] || {}, {
      seq: this.assistantSeq,
      messageId,
      conflicts: list
    });
    if (detail.decision === 'accept') {
      const undo = this.assistantUndoOf(messageId || '');
      if (undoHasChanges(undo)) {
        summary.undoable = true;
        summary.undo = undo;
        this.assistantUndo = this.assistantUndo || {};
        this.assistantUndo[messageId] = undo;
      }
    }
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
  },

  // 采用新内容：按项目编号写回这一行的金额、数量与依据；行已不在单上时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const target = this.findQuoteLine(lines, { lineKey: conflict.lineKey, name: conflict.name || conflict.label });
    if (!target) return '这一项报价已不在单上';
    const line = target.line;
    const cents = yuanToCents(conflict.amountText);
    const qty = Number(conflict.qty);
    const note = String(conflict.note || '').trim();
    const patch = {};
    if (Number.isInteger(cents) && cents >= 0) {
      patch.price = cents;
      patch.priceText = centsInput(cents);
      validation.clearFieldError(this, lineErrorKey(line, 'price'));
    }
    if (isValidQty(qty)) {
      patch.qty = lineQty(qty);
      patch.qtyText = formatQtyText(qty);
      validation.clearFieldError(this, lineErrorKey(line, 'qty'));
    }
    if (note) {
      patch.note = note;
      validation.clearFieldError(this, lineErrorKey(line, 'note'));
    }
    if (!Object.keys(patch).length) return '这条内容已失效';
    this.rememberQuoteLine(this.assistantUndoOf(messageId || ''), line, false);
    lines[target.index] = withLineView(Object.assign({}, line, patch));
    this.setData({ lines, alertReviewMode: false }, () => {
      this.alertApprovedKey = '';
      validation.clearFieldError(this, 'quoteEmpty');
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
    return '';
  },

  // 撤回最近一次应用：这次新建的行删掉，改过的行按快照还原，删掉的行加回末尾。
  async undoAssistantApply(messageId) {
    if (this.data.readOnly || this.data.quoteLocked) {
      return { done: false, reason: '这张报价单已经不能改，不能撤回' };
    }
    const summary = (this.assistantSummaries || {})[messageId] || {};
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了' };
    }
    const undo = (this.assistantUndo || {})[messageId] || summary.undo || {};
    if (!undoHasChanges(undo)) {
      return { done: false, reason: '这次改动没有可撤回的内容' };
    }
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const names = [];
    (undo.lines || []).forEach((snapshot) => {
      const key = String((snapshot && snapshot.key) || '');
      if (!key) return;
      const index = lines.findIndex((line) => line.key === key);
      if (snapshot.added) {
        if (index >= 0) {
          lines.splice(index, 1);
          names.push(String(snapshot.name || '新建的报价项目'));
        }
        return;
      }
      const price = yuanToCents(snapshot.priceText);
      const restoredQty = lineQty(snapshot.qty) || 1;
      const restored = {
        name: String(snapshot.name || ''),
        qty: restoredQty,
        qtyText: formatQtyText(restoredQty),
        unit: '',
        price: Number.isInteger(price) && price >= 0 ? price : 0,
        priceText: String(snapshot.priceText || ''),
        note: String(snapshot.note || ''),
        supplyType: String(snapshot.supplyType || ''),
        partSource: String(snapshot.partSource || ''),
        partBrand: String(snapshot.partBrand || ''),
        partModel: String(snapshot.partModel || ''),
        partTier: String(snapshot.partTier || ''),
        partBasis: String(snapshot.partBasis || ''),
        warranty: normalizeWarranty(snapshot.warranty),
        photoId: String(snapshot.photoId || ''),
        findingTitle: String(snapshot.findingTitle || '')
      };
      if (index < 0) {
        lines.push(withLineView(Object.assign(blankLine(restored.name), restored, { key })));
        names.push(`已删除的 ${restored.name || '报价项目'}`);
        return;
      }
      lines[index] = withLineView(Object.assign({}, lines[index], restored));
      names.push(`${restored.name || '报价项目'}恢复原样`);
    });
    if (!names.length) return { done: false, reason: '这次改动已经不在报价单上了' };

    await new Promise((resolve) => this.setData({ lines, alertReviewMode: false }, () => {
      this.alertApprovedKey = '';
      this.recalc();
      if (this.draft) this.draft.schedule();
      resolve();
    }));
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.join('、')}`.slice(0, 400)
    }, 'undo');
    return { done: true, names };
  },

  onAssistantUndo(event) {
    if (this.data.readOnly || this.data.quoteLocked) {
      wx.showToast({ title: '这张报价单已经不能改', icon: 'none' });
      return;
    }
    const messageId = (event && event.detail && event.detail.messageId) || '';
    this.undoAssistantApply(messageId).then((outcome) => {
      if (outcome && outcome.done) {
        wx.showToast({ title: '已撤回这次改动', icon: 'none' });
      } else if (outcome && outcome.reason) {
        wx.showToast({ title: outcome.reason, icon: 'none' });
      }
    });
  },

  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const receipts = [];
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const before = this.data.lines || [];

    this.applyAssistantDraftLines(applier, undo, receipts, lines, result);

    // 对话框里的照片只作参考：报价依据必须绑到已确认说明的检查照片，页面自己选。
    if ((photos || []).length) {
      applier.addEvidence(`${photos.length} 张对话照片仅作参考，未当作报价依据`);
    }
    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);

    const changed = lines.length !== before.length
      || lines.some((line, index) => {
        const previous = before[index];
        return !previous || previous.key !== line.key
          || String(previous.name) !== String(line.name)
          || Number(previous.price) !== Number(line.price)
          || Number(previous.qty) !== Number(line.qty)
          || String(previous.note || '') !== String(line.note || '')
          || String(previous.supplyType || '') !== String(line.supplyType || '')
          || String(previous.photoId || '') !== String(line.photoId || '');
      });
    if (changed) {
      await new Promise((resolve) => this.setData({ lines, alertReviewMode: false }, () => {
        this.alertApprovedKey = '';
        validation.clearFieldError(this, 'quoteEmpty');
        this.recalc();
        if (this.draft) this.draft.schedule();
        resolve();
      }));
    }

    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    // 「车主可能问的问题」只在门店对话里出现，不写进报价单。
    outcome.summary.questions = (Array.isArray(result.questions) ? result.questions : []).slice(0, 4);
    const counts = { lines: outcome.items.length, conflicts: outcome.conflicts.length, photos: (photos || []).length };
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次改了什么、这张单还缺什么才能发。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：缺口口径与发报价前的校验完全一致 ----------
  assistantGaps() {
    if (this.data.readOnly || this.data.quoteLocked) return [];
    const { rules, values } = this.buildQuoteValidation();
    return validation.collectErrors(rules, values).errors
      .map((error) => ({ blocking: true, text: `${error.label}：${error.message}` }));
  },

  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const sendLabel = '发送给车主确认';
    const parts = [];
    if (counts) {
      const doneParts = [];
      if (done.lines) doneParts.push(`动了 ${done.lines} 项报价内容`);
      if (done.conflicts) doneParts.push(`留了 ${done.conflicts} 项待您选择`);
      if (done.photos) doneParts.push(`带来 ${done.photos} 张照片`);
      parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入报价单的内容');
    }
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    parts.push(gaps.length
      ? `还不能发报价：${gaps.map((gap) => gap.text).join('；')}`
      : `报价单已齐全，可以${sendLabel}`);
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking: gaps,
      advance: {
        status: gaps.length ? 'blocked' : 'ready',
        choices: gaps.length ? ['continue'] : ['next'],
        nextLabel: sendLabel,
        hint: gaps.length
          ? '报价单还没填完：补齐上面列出的缺口后再发送'
          : `报价单已齐全，可以${sendLabel}`
      }
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求发报价：仍走本页 submit，校验、发版与报告链路一个都不少。
  async onAssistantAdvance(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      wx.showToast({ title: '继续补齐报价单：按上面列出的缺口补完再发送', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'blocked',
            choices: ['continue'],
            hint: '报价单还没填完：补齐上面列出的缺口后再发送'
          }
        });
        return;
      }
      this.submit();
      // 校验没过时不会进入提交中状态，据此如实回报是否真的发出去了。
      const started = this.data.submitting === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? {
            status: 'done',
            choices: [],
            hint: '报价单已生成，请把页面发给车主确认'
          }
          : { status: 'blocked', choices: ['continue'], hint: '发送没成功：请按页面提示处理后重试' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
  pushAssistantApplied(messageId, patch, event) {
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: event || 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
    return summary;
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    const lines = [];
    const {
      rules,
      values,
      detectionEnabled,
      detectionNote,
      detectionPart,
      feeTerms,
      lockedAuthorizationTerms,
      customTerms,
      repairCandidates
    } = this.buildQuoteValidation();

    const result = validation.collectErrors(rules, values);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, {
        title: '报价单待完善'
      });
    }

    if (detectionEnabled) {
      const scopeIds = (this.data.selectedScopeItemIds || []).slice(0, 8);
      lines.push({
        kind: 'inspection',
        name: '深度诊断/拆检费',
        qty: 1,
        price: this.data.detectionPrice,
        feeTerms,
        evidence: { photoId: '', note: detectionNote },
        ...(scopeIds.length ? {
          itemIds: scopeIds,
          risks: String(this.data.detectionRisksText || '').trim() || undefined
        } : { scopePart: detectionPart })
      });
    }

    for (const line of repairCandidates) {
      lines.push({
        kind: 'repair',
        name: line.name.trim(),
        qty: lineQty(line.qty),
        unit: '',
        price: Number(line.price),
        feeTerms: '',
        supplyType: line.supplyType || '',
        partSource: line.supplyType === 'parts' ? line.partSource : '',
        partBrand: line.supplyType === 'parts' ? String(line.partBrand || '').trim() : '',
        partModel: line.supplyType === 'parts' ? String(line.partModel || '').trim() : '',
        partTier: line.supplyType === 'parts' ? String(line.partTier || '') : '',
        partBasis: line.supplyType === 'parts' ? String(line.partBasis || '') : '',
        warranty: normalizeWarranty(line.warranty),
        partsFee: null,
        laborFee: null,
        otherFee: null,
        feeSplitNote: '',
        evidence: {
          note: (line.note || '').trim(),
          photoId: line.photoId || ''
        }
      });
    }

    const pendingById = new Map((this.data.photos || [])
      .filter((photo) => photo && photo.pending)
      .map((photo) => [photo.id, photo]));
    const usedPending = [];
    lines.forEach((line) => {
      const photoId = line.evidence && line.evidence.photoId;
      const photo = photoId ? pendingById.get(photoId) : null;
      if (photo && !usedPending.some((entry) => entry.clientId === photo.id)) {
        usedPending.push({ clientId: photo.id, url: photo.url, caption: photo.caption });
      }
    });
    const usedPendingKeys = usedPending.map((entry) => entry.clientId);
    const prepared = {
      lines, usedPending, usedPendingKeys, repairCandidates,
      feeTerms, lockedAuthorizationTerms, customTerms
    };
    const payload = this.buildAlertPayload();
    const reviewKey = this.alertReviewKeyOf(payload);
    if (this.alertApprovedKey && this.alertApprovedKey === reviewKey) {
      this.alertApprovedKey = '';
      this.performQuoteSubmit(prepared);
      return;
    }
    this.runQuoteAlertPreflight(prepared, payload, reviewKey);
  },

  // 点提交报价：基本信息校验通过后自动跑 AI 预警与市场价核查；无待处理预警直接发，有问题交给店员决定。
  runQuoteAlertPreflight(prepared, payload) {
    this.setData({ submitting: true, alertChecking: true, alertReviewMode: false });
    if (wx.showLoading) wx.showLoading({ title: 'AI 检查中…', mask: true });
    Promise.resolve().then(() => api.scanOrderAlerts(this.data.orderId, Object.assign({}, payload, { includeMarket: true })))
      .then((view) => {
        if (wx.hideLoading) wx.hideLoading();
        const pending = Number(view && view.counts && view.counts.pending) || 0;
        const panel = this.selectComponent && this.selectComponent('#ai-alerts');
        if (pending > 0) {
          this.setData({ submitting: false, alertChecking: false, alertReviewMode: true }, () => {
            if (panel && typeof panel.presentReview === 'function') {
              panel.presentReview(view);
            } else if (panel) {
              panel.applyView(view);
              panel.openPanel();
            }
          });
          return;
        }
        if (panel && typeof panel.applyView === 'function') {
          panel.applyView(view);
          if (typeof panel.notifyState === 'function') panel.notifyState();
        }
        this.performQuoteSubmit(prepared);
      })
      .catch((error) => {
        if (wx.hideLoading) wx.hideLoading();
        this.setData({ submitting: false, alertChecking: false, alertReviewMode: false });
        wx.showModal({
          title: 'AI 检查未完成',
          content: ((error && error.message) || '网络异常') + '，报价还没发给车主。',
          confirmText: '直接发送',
          cancelText: '返回修改',
          success: (res) => {
            if (res && res.confirm) this.performQuoteSubmit(prepared);
          }
        });
      });
  },

  performQuoteSubmit(prepared) {
    const {
      lines, usedPending, usedPendingKeys, repairCandidates,
      feeTerms, lockedAuthorizationTerms, customTerms
    } = prepared;
    this.alertApprovedKey = '';
    this.setData({ submitting: true, alertChecking: false, alertReviewMode: false });
    let quoteIssued = false;
    let reportMissing = false;
    api.saveQuote(this.data.orderId, lines, {
      kind: this.data.quoteKind,
      forceWithoutPrecheck: !!this.data.forceWithoutPrecheck,
      diagnosticAuthorizationId: this.data.detectionEnabled && this.data.selectedAuthorizationId ? this.data.selectedAuthorizationId : '',
      ...(prepared.semanticToken ? { semanticToken: prepared.semanticToken } : {}),
      ...(usedPending.length ? { pendingPhotos: usedPending } : {})
    }).then((order) => {
      quoteIssued = true;
      this.consumeWorkPending(usedPendingKeys);
      if (!lockedAuthorizationTerms) this.saveRecentFeeTerm(customTerms);
      rememberRecentParts(repairCandidates);
      if (this.draft) this.draft.clear();
      const issuedQuote = (order && order.quotes || []).find((quote) => quote.kind === this.data.quoteKind && quote.status === 'sent')
        || (this.data.isSupplement
          ? (order && order.supplements || []).slice().sort((a, b) => (a.version || 0) - (b.version || 0)).slice(-1)[0]
          : (order && order.mainQuote));
      const quoteId = issuedQuote && issuedQuote.id ? issuedQuote.id : '';
      // 报价和检测报告一起发：还没有报告就先自动发布一份，发布不了才明确拦下并给出下一步。
      return this.ensureLatestReport(order).catch((error) => {
        reportMissing = true;
        throw error;
      }).then((freshOrder) => {
        const picker = buildReportPicker(freshOrder, issuedQuote);
        // 默认带最新的检测报告（availableReports 已按发布时间倒序）；店员仍可在面板里改选。
        const latest = picker.availableReports[0] || null;
        const selection = latest ? {
          selectedReportIndex: 0,
          selectedReportId: latest.id,
          selectedReportLabel: latest.scopeLabel || '',
          selectedReportPublishedAtText: latest.publishedAtText || ''
        } : {};
        this.setData(Object.assign({}, picker, selection));
        const defaultReportId = selection.selectedReportId || picker.selectedReportId || '';
        return api.createOwnerLink(this.data.orderId, 'quote', quoteId, '', defaultReportId).then((link) => {
          const ownerCopy = ownerLinkSheetCopy(this.data.isSupplement);
          this.setData({
            quoteOwnerLink: Object.assign({}, link, { quoteId }),
            quoteOwnerLinkTitle: ownerCopy.title,
            quoteOwnerLinkTip: ownerCopy.tip,
            submitting: false
          });
        });
      });
    }).catch((error) => {
      if (quoteIssued && !reportMissing) {
        // 报价已保存、只是分享入口生成失败：页面锁成只读，绝不允许再点一次（会重复发版、重复报价）。
        this.setData({ quoteLocked: true, readOnly: true });
      } else {
        // 保存失败，或报价已落库但报告还没发出去：补发报告后可以在本页重新发送（上一版会作废，不会重复报价）。
        this.setData({ submitting: false });
      }
      if (reportMissing) {
        wx.showModal({
          title: '报价已保存，报告还没发出',
          content: ((error && error.message) ? error.message + '。' : '')
            + '车主现在看不到这份报价。请先补齐并发布检查报告，再回工单详情点「发车主确认」重新发送。',
          confirmText: '发布报告',
          cancelText: '稍后',
          success: (res) => {
            if (res.confirm) {
              wx.redirectTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(this.data.orderId) });
            }
          }
        });
        return;
      }
      if (!quoteIssued && error && error.code === 'SOFT_BASIS_CONFIRM_REQUIRED' && error.data && error.data.token) {
        const tips = (error.data.warnings || [error.message]).filter(Boolean).join('\n');
        wx.showModal({
          title: '确认拆检必要性',
          content: `${tips}\n\n确认仍按上述拆检范围发出报价吗？`,
          confirmText: '确认发出',
          cancelText: '返回修改',
          success: (res) => {
            if (res && res.confirm) this.performQuoteSubmit(Object.assign({}, prepared, { semanticToken: error.data.token }));
          }
        });
      } else if (quoteIssued) {
        wx.showModal({
          title: '报价已保存，分享入口未生成',
          content: '报价已保存，但车主分享入口暂时生成失败。车主还没收到这份报价，请返回工单详情，在“报价”区域点“发送车主本人确认”重试。',
          showCancel: false,
          confirmText: '返回工单',
          success: () => wx.navigateBack()
        });
      } else {
        wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      }
    });
  },

  buildAgentScene() {
    const order = this.data.order;
    const lines = (this.data.lines || []).filter((line) => !isBlankLine(line));
    const lineBriefs = lines.slice(0, 15).map((line) => {
      const name = String(line.name || '').trim() || '未命名项目';
      return line.priceText ? `${name}（单价${line.priceText}元，数量${Number(line.qty) || 1}）` : `${name}（金额待填）`;
    });
    const detectionBrief = this.data.detectionEnabled
      ? `已开启深度诊断/拆检费（金额：${this.data.detectionPriceText || '未填'}元；拆检部位：${this.data.detectionPart || (this.data.selectedScopeItemIds || []).map((id) => { const found = (this.data.teardownScopeItems || []).find((item) => item.id === id); return found ? found.part : ''; }).filter(Boolean).join('、') || '未填'}；范围：${this.data.detectionNote || '未填'}）`
      : '未开启深度诊断/拆检费';
    const summary = [
      `报价类型：${this.data.isSupplement ? '补充报价' : '主报价'}`,
      `当前页面报价行 ${lines.length} 项，页面合计 ${this.data.totalText || '¥0'}：${lineBriefs.length ? lineBriefs.join('；') : '（暂无）'}${lines.length > 15 ? '等' : ''}`,
      detectionBrief,
      order ? `检查报告${(order.precheckReports || []).length ? '已发布' : '未发布'}` : '',
      this.data.readOnly || this.data.quoteLocked ? '当前报价只读' : ''
    ].filter(Boolean).join('；');
    const allDetailText = joinLines(lines.map((line, index) => {
      const name = String(line.name || '').trim() || '未命名项目';
      return `${index + 1}. ${name}：数量 ${Number(line.qty) || 1}，单价 ${line.priceText || '未填'} 元，金额 ${line.amountText || ''}${line.supplyType === 'parts' ? '（配件）' : ''}${line.partBrand ? `，品牌 ${line.partBrand}` : ''}${line.partModel ? `，型号 ${line.partModel}` : ''}${line.warranty ? `，质保 ${line.warranty}` : ''}${line.note ? `，说明：${line.note}` : ''}`;
    }));
    return {
      node: 'quote',
      focusItem: this.agentFocusItem || '',
      focusField: '',
      summary,
      fields: Object.assign(vehicleFieldsOf(order || {}), nonEmptyFields({
        '报价合计': this.data.totalText,
        '关联检查报告标签': this.data.selectedReportLabel
      }), {
        '报价类型': this.data.isSupplement ? '补充报价' : '主报价',
        '深度诊断拆检费是否开启': yesNo(this.data.detectionEnabled, '已开启', '未开启'),
        '深度诊断/拆检费金额（元）': this.data.detectionEnabled ? (this.data.detectionPriceText || '未填') : '',
        '深度诊断/拆检部位': this.data.detectionEnabled ? (this.data.detectionPart || '') : '',
        '深度诊断/拆检费范围说明': this.data.detectionNote || '未填写',
        '页面报价行全部明细（非仅前 15 项）': allDetailText || '（暂无报价行）',
        '报价页面是否只读': yesNo(this.data.readOnly || this.data.quoteLocked, '只读', '可编辑')
      }),
      ready: !!order && !this.data.readOnly
    };
  },

  syncAgentScene() {
    if (!this.data.orderId) return;
    const scene = this.buildAgentScene();
    const last = this.data.agentScene || {};
    if (last.summary === scene.summary && last.ready === scene.ready && last.focusItem === scene.focusItem
      && sameAgentFields(last.fields, scene.fields)) return;
    this.setData({ agentScene: scene });
  },

  // 打开页面时恢复服务端草稿：本机没有更新草稿、或服务端草稿更新时采用。
  restoreAgentDraft(localSavedAt) {
    if (!this.data.orderId || this.data.readOnly || this.data.quoteLocked || this.data.viewQuoteId) return Promise.resolve();
    const kind = this.data.quoteKind;
    return api.agentDraft(this.data.orderId, 'quote').then((draft) => {
      const data = draft && draft.data && typeof draft.data === 'object' ? draft.data : {};
      const part = data[kind];
      const rawLines = part && Array.isArray(part.lines) ? part.lines : [];
      const updatedAt = draft.updatedAt ? new Date(draft.updatedAt).getTime() : 0;
      if (localSavedAt && updatedAt && updatedAt <= localSavedAt) {
        const hasAgentPending = rawLines.some((line) => line && line.evidence && line.evidence.photoUrl);
        const hasCurrent = (this.data.photos || []).some((photo) => photo && photo.agentPending);
        const hasAgentRef = (this.data.lines || []).some((line) => line && String(line.photoId || '').startsWith('ap_'));
        this.agentServerPart = part || { lines: rawLines };
        if (!hasAgentPending && !hasCurrent && !hasAgentRef) return;
        const photos = withAgentPendingPhotos(this.data.photos, rawLines);
        const lines = clearStaleAgentPhotoIds(this.data.lines, photos);
        this.setData({ lines, photos }, () => {
          this.recalc();
          if (this.draft) this.draft.markApplied();
        });
        return;
      }
      if (!part) {
        this.agentServerPart = null;
        return;
      }
      const hasVisibleLine = rawLines.some((line) => line && line.kind === 'inspection')
        || rawLines.some((line) => line && line.kind !== 'inspection' && !isInspectionQuoteName(line.name));
      if (!hasVisibleLine) return;
      this.applyAgentDraftPart(part, null);
    }).catch(() => {});
  },

  applyAgentDraftPart(part, order) {
    const source = order || this.data.order;
    const prevPart = this.agentServerPart || { lines: [] };
    const allLines = part && Array.isArray(part.lines) ? part.lines : [];
    this.agentServerPart = part || { lines: allLines };
    const photos = withAgentPendingPhotos(this.evidencePhotosWithPending(source), allLines);
    const lines = mergeServerDraftLines(this.data.lines, prevPart, part || { lines: allLines });
    const nextLines = this.appendWorkPendingLine(
      withAutoEvidencePhotos(source, lines, photos),
      this.selectedWorkPending
    );
    const detectionPatch = inspectionPatchNeeded(prevPart, part || { lines: allLines })
      ? detectionPatchFromPart(source, part, this.data.isSupplement)
      : null;
    const patch = Object.assign({
      lines: nextLines,
      photos
    }, detectionPatch || {});
    this.setData(patch, () => {
      this.recalc();
      if (this.draft) this.draft.markApplied();
    });
  },

  // 对话里执行的动作/确认/撤回完成后：重新取回工单与服务端草稿，静默刷新页面。
  onAgentActions(event) {
    const results = (event && event.detail && event.detail.results) || [];
    const okResults = results.filter((result) => result && result.ok);
    if (!okResults.length) {
      const failed = results.find((result) => result && result.error);
      if (failed) wx.showToast({ title: failed.error, icon: 'none' });
      return;
    }
    const orderId = this.data.orderId;
    if (!orderId) return;
    const kind = this.data.quoteKind;
    Promise.all([
      api.getOrder(orderId).catch(() => null),
      api.agentDraft(orderId, 'quote').catch(() => null)
    ]).then(([order, draft]) => {
      const freshOrder = order || this.data.order;
      const data = draft && draft.data && typeof draft.data === 'object' ? draft.data : {};
      const part = data[kind];
      const prevPart = this.agentServerPart || { lines: [] };
      const issuedResult = okResults.find((result) => result.tool === 'issue_quote' && result.ok && result.data);
      const issuedData = issuedResult && issuedResult.data ? issuedResult.data : null;
      let lines = null;
      let detectionPart = null;
      if (part && !issuedData) {
        lines = mergeServerDraftLines(this.data.lines, prevPart, part);
        this.agentServerPart = part;
        detectionPart = part;
      } else if (freshOrder) {
        this.agentServerPart = null;
        // 草稿已清空（如刚生成报价单）：展示已落库的那一版明细；若未找到已存版本则保留当前页面行。
        const supplements = (freshOrder.supplements || [])
          .filter((quote) => quote.status !== 'void')
          .slice()
          .sort((a, b) => (a.version || 0) - (b.version || 0));
        const latest = kind === 'supplement' ? supplements[supplements.length - 1] : freshOrder.mainQuote;
        if (latest && latest.lines && latest.lines.length && latest.status !== 'void') {
          lines = latest.lines
            .filter((line) => line.kind !== 'inspection' && !isInspectionQuoteName(line.name))
            .map(lineFromQuote);
          detectionPart = {
            lines: latest.lines,
            diagnosticAuthorizationId: latest.diagnosticAuthorizationId || ''
          };
        } else {
          lines = this.data.lines.slice();
        }
      }
      const photos = withAgentPendingPhotos(
        this.evidencePhotosWithPending(freshOrder),
        part && Array.isArray(part.lines) ? part.lines : []
      );
      const nextLines = issuedData
        ? withAutoEvidencePhotos(freshOrder, lines || [], photos)
        : this.appendWorkPendingLine(
          withAutoEvidencePhotos(freshOrder, lines || [], photos),
          this.selectedWorkPending
        );
      const ownerPatch = issuedData ? {
        quoteLocked: true,
        readOnly: true,
        canWrite: false,
        canAuthorize: false
      } : {};
      if (issuedData && issuedData.ownerLink) {
        const ownerCopy = ownerLinkSheetCopy(issuedData.kind === 'supplement');
        ownerPatch.quoteOwnerLink = Object.assign({}, issuedData.ownerLink, { quoteId: issuedData.quoteId || '' });
        ownerPatch.quoteOwnerLinkTitle = ownerCopy.title;
        ownerPatch.quoteOwnerLinkTip = ownerCopy.tip;
      }
      const detectionPatch = detectionPart
        ? (issuedData || !part || inspectionPatchNeeded(prevPart, part)
          ? detectionPatchFromPart(freshOrder, detectionPart, this.data.isSupplement)
          : null)
        : null;
      const patch = Object.assign({
        order: freshOrder,
        lines: nextLines,
        photos
      }, detectionPatch || {}, ownerPatch);
      this.setData(patch, () => {
        this.recalc();
        if (this.draft) this.draft.markApplied();
        if (issuedData) {
          const issuedKind = issuedData.kind === 'supplement' ? 'supplement' : 'main';
          const issuedLines = issuedKind === 'supplement'
            ? ((freshOrder.supplements || []).filter((quote) => quote.status !== 'void')
              .slice().sort((a, b) => (a.version || 0) - (b.version || 0)).slice(-1)[0] || {}).lines || []
            : (freshOrder.mainQuote && freshOrder.mainQuote.lines) || [];
          const issuedNames = new Set(issuedLines.map((line) => normalizeQuoteName(line && line.name)).filter(Boolean));
          const matchedKeys = workPendingQuote.list(orderId)
            .filter((item) => issuedNames.has(normalizeQuoteName(item.name)))
            .map((item) => item.key);
          this.consumeWorkPending(matchedKeys);
        }
        if (issuedData && !issuedData.ownerLink) {
          const name = '报价单';
          wx.showModal({
            title: `${name}已生成，分享入口未生成`,
            content: `${name}已保存，但车主分享入口暂时生成失败。车主还没收到这份报价，请返回工单详情，在“报价”区域点“发送车主本人确认”重试。`,
            showCancel: false,
            confirmText: '返回工单',
            success: () => wx.navigateBack()
          });
        }
      });
    }).catch(() => {});
  },

  // 发报价必须带检查报告：已有报告直接沿用；没有就先按后端默认范围发布一份，再取回最新工单。
  ensureLatestReport(order) {
    const reports = (order && order.precheckReports) || [];
    if (reports.length) return Promise.resolve(order);
    return api.publishPrecheckReport(this.data.orderId).then(() => api.getOrder(this.data.orderId));
  }
});
