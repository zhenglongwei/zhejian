// 报价能力层：不依赖页面。草稿按工单存服务端，页面与对话读写同一份草稿与同一套校验。
const crypto = require('node:crypto');
const prisma = require('../../lib/prisma');
const orderService = require('../order-service');
const quoteService = require('../quote-service');
const precheckReports = require('../precheck-report-service');
const ownerAccess = require('../owner-access-service');
const draftStore = require('./draft-store');
const storage = require('../storage-service');
const { validatePhotoUrl } = require('./stage-helpers');
const { signUndo, UNDO_TTL_MS } = require('./confirmation');
const { badRequest, conflict } = require('../../lib/http-error');
const { lineDecision, agreedQuoteTotal, quoteDecisionSummary } = require('../../domain/owner-decisions');
const { quoteInspectionAuthorization } = require('../../domain/diagnostic-authorization');
const { isSymptomOnlyItem } = require('../../domain/precheck');
const basisRules = require('../../domain/teardown-basis');
const { isInspectionQuoteName, inspectionQuoteLineError } = require('../../../../constants/quote-draft');
const { lineQty, isValidQty, lineAmountCents } = require('../../../../utils/quote-line');

const KINDS = ['main', 'supplement'];
const MAX_LINES = 100;

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function pendingPhotoIdOf(url) {
  return `ap_${crypto.createHash('sha1').update(String(url || '')).digest('hex').slice(0, 24)}`;
}

function storedPhotoCaption(value) {
  const text = cleanText(value, 500);
  return text === '待配文' ? '' : text;
}

function inputPhotoCaption(value) {
  const text = cleanText(value, 500);
  if (text === '待配文') throw badRequest('照片说明不能填「待配文」，请写清照片反映的问题和部位');
  return text;
}

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, '');
}

function centsOf(yuanValue, label) {
  const value = Number(yuanValue);
  if (!Number.isFinite(value) || value < 0) throw badRequest(`${label}必须是大于等于 0 的数字`);
  return Math.round(value * 100);
}

function priceCentsOf(yuanValue, label) {
  const cents = centsOf(yuanValue, label);
  if (cents <= 0) throw badRequest(`${label}必须大于 0`);
  return cents;
}

function servicesOf(services) {
  const source = services || {};
  return {
    orderService: source.orderService || orderService,
    quoteService: source.quoteService || quoteService,
    precheckReports: source.precheckReports || precheckReports,
    ownerAccess: source.ownerAccess || ownerAccess,
    draftStore: source.draftStore || draftStore,
    db: source.db || prisma
  };
}

function emptyPart() {
  return { lines: [], changeReason: '', diagnosticAuthorizationId: '' };
}

function emptyDraftData() {
  return {
    main: emptyPart(),
    supplement: emptyPart()
  };
}

function normalizeStoredLine(line) {
  if (!line || typeof line !== 'object') return null;
  const name = cleanText(line.name, 120);
  if (!name) return null;
  if (line.kind !== 'inspection' && isInspectionQuoteName(name)) return null;
  if (line.kind === 'inspection') {
    return {
      id: String(line.id || 'dl_inspection_fee'),
      kind: 'inspection',
      name: '深度诊断/拆检费',
      qty: 1,
      price: Math.max(0, Math.round(Number(line.price) || 0)),
      feeTerms: cleanText(line.feeTerms, 80),
      itemIds: Array.isArray(line.itemIds) ? line.itemIds.map((id) => cleanText(id, 191)).filter(Boolean).slice(0, 8) : [],
      risks: cleanText(line.risks, 500),
      supplyType: 'service',
      partSource: '',
      partBrand: '',
      partModel: '',
      warranty: '',
      partsFee: null,
      laborFee: null,
      otherFee: null,
      feeSplitNote: '',
      evidence: {
        photoId: '',
        note: cleanText(line.evidence && line.evidence.note, 500)
      }
    };
  }
  const qty = lineQty(line.qty) || 1;
  const price = Math.max(0, Math.round(Number(line.price) || 0));
  const hasSplit = [line.partsFee, line.laborFee, line.otherFee].some((value) => value !== null && value !== undefined);
  const storedEvidence = line.evidence && typeof line.evidence === 'object' ? line.evidence : {};
  const photoUrl = cleanText(storedEvidence.photoUrl, 2000);
  const rawPhotoId = cleanText(storedEvidence.photoId, 80);
  const photoId = photoUrl
    ? (rawPhotoId.startsWith('ap_') ? rawPhotoId : pendingPhotoIdOf(photoUrl))
    : rawPhotoId;
  return {
    id: String(line.id || `dl_${crypto.randomUUID()}`),
    kind: 'repair',
    name,
    qty,
    unit: cleanText(line.unit, 10),
    price,
    feeTerms: '',
    supplyType: line.supplyType === 'parts' ? 'parts' : 'service',
    partSource: ['store', 'customer', 'other'].includes(line.partSource) ? line.partSource : '',
    partBrand: cleanText(line.partBrand, 80),
    partModel: cleanText(line.partModel, 120),
    warranty: cleanText(line.warranty, 120),
    partsFee: hasSplit ? Math.max(0, Math.round(Number(line.partsFee) || 0)) : null,
    laborFee: hasSplit ? Math.max(0, Math.round(Number(line.laborFee) || 0)) : null,
    otherFee: hasSplit ? Math.max(0, Math.round(Number(line.otherFee) || 0)) : null,
    feeSplitNote: cleanText(line.feeSplitNote, 120),
    includedInspectionParts: Array.isArray(line.includedInspectionParts)
      ? line.includedInspectionParts.map((item) => cleanText(item, 60)).filter(Boolean).slice(0, 8) : undefined,
    evidence: {
      photoId,
      note: cleanText(storedEvidence.note, 500),
      photoUrl,
      photoCaption: storedPhotoCaption(storedEvidence.photoCaption)
    }
  };
}

function normalizeDraftData(raw) {
  const data = emptyDraftData();
  if (!raw || typeof raw !== 'object') return data;
  KINDS.forEach((kind) => {
    const part = raw[kind] && typeof raw[kind] === 'object' ? raw[kind] : {};
    data[kind].lines = (Array.isArray(part.lines) ? part.lines : []).map(normalizeStoredLine).filter(Boolean);
    data[kind].changeReason = cleanText(part.changeReason, 500);
    data[kind].diagnosticAuthorizationId = cleanText(part.diagnosticAuthorizationId, 80);
  });
  return data;
}

function pendingPhotoCaptionOf(line, evidence) {
  return storedPhotoCaption(evidence.photoCaption)
    || storedPhotoCaption(evidence.note)
    || cleanText(line && line.name, 120)
    || '施工照片';
}

function collectPendingPhotos(lines, storeId) {
  const byClient = new Map();
  (lines || []).forEach((line) => {
    const evidence = line && line.evidence && typeof line.evidence === 'object' ? line.evidence : null;
    if (!evidence || !evidence.photoUrl) return;
    const url = validatePhotoUrl(evidence.photoUrl, storeId);
    const clientId = cleanText(evidence.photoId, 80) || pendingPhotoIdOf(url);
    if (byClient.has(clientId)) return;
    byClient.set(clientId, {
      clientId,
      url,
      caption: pendingPhotoCaptionOf(line, evidence)
    });
  });
  return [...byClient.values()];
}

function draftForPage(raw, storeId) {
  if (!raw || typeof raw !== 'object' || !Object.keys(raw).length) return {};
  const data = normalizeDraftData(raw);
  KINDS.forEach((kind) => {
    data[kind].lines.forEach((line) => {
      const url = line.evidence && line.evidence.photoUrl;
      if (!url) return;
      line.evidence.photoPreviewUrl = storage.displayUrl(url, storeId) || '';
    });
  });
  return data;
}

function draftPart(data, kind) {
  if (!data[kind] || typeof data[kind] !== 'object') {
    data[kind] = emptyPart();
  }
  if (data[kind].diagnosticAuthorizationId === undefined) data[kind].diagnosticAuthorizationId = '';
  return data[kind];
}

function lineView(line, index) {
  return {
    序号: index + 1,
    id: line.id,
    kind: line.kind || 'repair',
    name: line.name,
    qty: line.qty,
    unit: line.unit || '',
    priceYuan: Number(yuan(line.price)),
    subtotalYuan: Number(yuan(lineAmountCents(line.qty, line.price))),
    feeTerms: line.feeTerms || '',
    supplyType: line.supplyType,
    partSource: line.partSource,
    partBrand: line.partBrand,
    partModel: line.partModel,
    warranty: line.warranty,
    partsFeeYuan: line.partsFee === null ? null : Number(yuan(line.partsFee)),
    laborFeeYuan: line.laborFee === null ? null : Number(yuan(line.laborFee)),
    otherFeeYuan: line.otherFee === null ? null : Number(yuan(line.otherFee)),
    feeSplitNote: line.feeSplitNote,
    note: line.evidence.note,
    itemIds: Array.isArray(line.itemIds) ? line.itemIds : [],
    risks: line.risks || '',
    photoId: line.evidence.photoId,
    photoUrl: line.evidence.photoUrl || '',
    photoCaption: line.evidence.photoCaption || ''
  };
}

function totalCentsOf(lines) {
  return (lines || []).reduce((sum, line) => sum + lineAmountCents(line.qty, line.price), 0);
}

function quoteBrief(quote, order) {
  if (!quote) return null;
  const preauthorized = order ? !!quoteInspectionAuthorization(order, quote) : false;
  return {
    id: quote.id,
    kind: quote.kind,
    status: quote.status,
    version: quote.version,
    totalYuan: Number(yuan(quote.totalCents)),
    agreedTotalYuan: Number(yuan(agreedQuoteTotal(quote))),
    decisionSummary: quoteDecisionSummary(quote),
    changeReason: quote.changeReason || '',
    diagnosticAuthorizationId: quote.diagnosticAuthorizationId || '',
    lineCount: (quote.lines || []).length,
    lines: (quote.lines || []).map((line, index) => ({
      序号: index + 1,
      kind: line.kind || 'repair',
      name: line.name,
      qty: line.qty,
      unit: line.unit || '',
      priceYuan: Number(yuan(line.priceCents)),
      feeTerms: line.feeTerms || '',
      decision: lineDecision(line, quote),
      decisionNote: line.decisionNote || '',
      feeTermsText: line.feeTerms || '',
      note: line.evidenceNote || (line.evidence && line.evidence.note) || '',
      scopeParts: line.proposedScopeSnapshot && Array.isArray(line.proposedScopeSnapshot.items)
        ? line.proposedScopeSnapshot.items.map((item) => ({ part: item.part || '', inspectTarget: item.inspectTarget || '' }))
        : [],
      scopeRisks: (line.proposedScopeSnapshot && line.proposedScopeSnapshot.risks) || '',
      preauthorized: preauthorized && line.kind === 'inspection'
    }))
  };
}

function latestOfKind(order, kind) {
  const list = (order.quotes || []).filter((quote) => (quote.kind || 'main') === kind);
  return list.slice().sort((a, b) => (a.version || 0) - (b.version || 0)).slice(-1)[0] || null;
}

function defaultKindOf(order) {
  const main = latestOfKind(order, 'main');
  if (main && ['confirmed', 'paid'].includes(main.status)) return 'supplement';
  return 'main';
}

function resolveKind(order, requested) {
  if (requested !== undefined && requested !== null && requested !== '') {
    const kind = String(requested);
    if (!KINDS.includes(kind)) throw badRequest('报价类型只能是 main（主报价）或 supplement（补充报价）');
    return kind;
  }
  return defaultKindOf(order);
}

// 已发出待确认（或主报价被车主拒绝）的版本是店员最可能还要改的版本：
// 草稿里没有该项目类型时，先把最新可修改版本逐行载入草稿，AI 才能只改指定行再重发，而不用凭空重抄整张报价。
function editableCurrentQuote(order, kind) {
  const allowed = kind === 'main' ? ['sent', 'rejected'] : ['sent'];
  const list = ((order && order.quotes) || [])
    .filter((quote) => (quote.kind || 'main') === kind && allowed.includes(quote.status))
    .slice()
    .sort((a, b) => (a.version || 0) - (b.version || 0));
  return list[list.length - 1] || null;
}

function lineFromQuoteForDraft(line) {
  if (!line) return null;
  if (line.kind === 'inspection') {
    const snapshot = line.proposedScopeSnapshot && typeof line.proposedScopeSnapshot === 'object'
      ? line.proposedScopeSnapshot
      : {};
    const itemIds = (Array.isArray(snapshot.items) ? snapshot.items : [])
      .map((item) => cleanText(item && item.itemId, 191))
      .filter(Boolean);
    return normalizeStoredLine({
      id: line.id || 'dl_inspection_fee',
      kind: 'inspection',
      price: Math.round(Number(line.priceCents) || 0),
      feeTerms: line.feeTerms || snapshot.feeTerms || '',
      itemIds,
      risks: snapshot.risks || '',
      evidence: { note: line.evidenceNote || '' }
    });
  }
  const hasSplit = [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents].some((value) => value !== null && value !== undefined);
  return normalizeStoredLine({
    id: line.id,
    kind: 'repair',
    name: line.name,
    qty: line.qty,
    unit: line.unit || '',
    price: Math.round(Number(line.priceCents) || 0),
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: line.warranty || '',
    partsFee: hasSplit ? Math.round(Number(line.partsFeeCents) || 0) : null,
    laborFee: hasSplit ? Math.round(Number(line.laborFeeCents) || 0) : null,
    otherFee: hasSplit ? Math.round(Number(line.otherFeeCents) || 0) : null,
    feeSplitNote: line.feeSplitNote || '',
    includedInspectionParts: Array.isArray(line.includedInspectionParts) ? line.includedInspectionParts : undefined,
    evidence: {
      photoId: line.evidencePhotoId || '',
      note: line.evidenceNote || ''
    }
  });
}

// 返回载入的版本号；草稿已有内容或没有可修改的已发版本时返回 0。
function seedDraftFromEditableQuote(order, data, kind) {
  const part = draftPart(data, kind);
  if (part.lines.length) return 0;
  const quote = editableCurrentQuote(order, kind);
  if (!quote || !Array.isArray(quote.lines) || !quote.lines.length) return 0;
  const lines = quote.lines.map(lineFromQuoteForDraft).filter(Boolean);
  if (!lines.length) return 0;
  part.lines = lines;
  part.changeReason = quote.changeReason || '';
  part.diagnosticAuthorizationId = quote.diagnosticAuthorizationId || '';
  return Number(quote.version) || 1;
}

function assertKindWritable(order, kind) {
  if (order.deliveredAt) throw conflict('工单已交车，不能再修改报价');
  if (order.cancelledAt) throw conflict('工单已结束，不能再修改报价');
  if (kind === 'main') {
    const main = latestOfKind(order, 'main');
    if (main && ['confirmed', 'paid'].includes(main.status)) {
      throw conflict('主报价车主已确认，不能修改；新增项目请走补充报价（kind 传 supplement）');
    }
    return;
  }
  const main = latestOfKind(order, 'main');
  if (!main || !['confirmed', 'paid'].includes(main.status)) {
    throw conflict('主报价确认后才能编辑补充报价草稿');
  }
  if (order.qualityStatus === 'passed') {
    throw conflict('竣工检验已通过；如确需新增项目，请由主管记录返工并重新开工后再发起增项');
  }
}

async function loadOrderOrThrow(orderId, auth, resolved) {
  const order = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  if (!order) throw badRequest('维修单不存在');
  return order;
}

async function readDraftData(resolved, orderId, auth) {
  const stored = await resolved.draftStore.readDraft({ db: resolved.db }, {
    orderId,
    storeId: auth.storeId,
    node: 'quote'
  });
  const data = normalizeDraftData(stored.data);
  return { data, revision: stored.revision, updatedAt: stored.updatedAt || null };
}

function draftView(data, kind, activeKind) {
  const part = data[kind] || emptyPart();
  const total = totalCentsOf(part.lines);
  const inspectionLine = (part.lines || []).find((line) => line.kind === 'inspection') || null;
  return {
    kind,
    isDefaultKind: kind === activeKind,
    changeReason: part.changeReason,
    diagnosticAuthorizationId: part.diagnosticAuthorizationId || '',
    inspectionFee: inspectionLine ? {
      name: '深度诊断/拆检费',
      priceYuan: Number(yuan(inspectionLine.price)),
      feeTerms: inspectionLine.feeTerms || '',
      note: inspectionLine.evidence.note || '',
      itemIds: Array.isArray(inspectionLine.itemIds) ? inspectionLine.itemIds : [],
      risks: inspectionLine.risks || '',
      authorizationId: part.diagnosticAuthorizationId || ''
    } : null,
    count: part.lines.length,
    totalYuan: Number(yuan(total)),
    lines: part.lines.map(lineView)
  };
}

const QUOTE_STATUS_LABELS = {
  draft: '报价草稿（未正式发出）',
  sent: '已发给车主，待车主确认',
  confirmed: '车主已确认整单',
  paid: '已结算',
  void: '已作废旧版本',
  rejected: '车主已拒绝'
};

function resolveFormalScope(line, orderItems) {
  const snapshot = line.scopeParts && line.scopeParts.length ? line.scopeParts : null;
  if (snapshot) {
    return {
      label: '报价行范围快照（车主确认页实际展示的列明部位）',
      items: snapshot.map((item) => ({ part: item.part, inspectTarget: item.inspectTarget })),
      text: ''
    };
  }
  const note = line.note || '';
  const matched = (orderItems || []).filter((item) => item && item.part && note.includes(item.part));
  return {
    label: note ? '报价行范围说明文字（旧报价未存快照，按行内检查范围文本识别，不是按候选部位池猜测）' : '该报价行未写明具体拆检范围文字，也未存范围快照',
    items: matched,
    text: note
  };
}

function buildQuoteReview(order, mainQuote, activeKind, draftsView, teardownScopeItems) {
  const allItems = order.teardownItems || [];
  const repairLinesOf = (lines) => (lines || []).filter((line) => line.kind !== 'inspection' && line.decision !== 'reject');

  let formalInspectionFee = { present: false, note: '最新主报价里目前没有深度诊断/拆检费行' };
  if (mainQuote) {
    const feeLine = (mainQuote.lines || []).find((line) => line.kind === 'inspection');
    if (feeLine) {
      const resolved = resolveFormalScope(feeLine, allItems);
      const repairLines = repairLinesOf(mainQuote.lines);
      formalInspectionFee = {
        present: true,
        quoteId: mainQuote.id,
        quoteStatus: mainQuote.status,
        quoteStatusLabel: QUOTE_STATUS_LABELS[mainQuote.status] || mainQuote.status,
        priceYuan: feeLine.priceYuan,
        feeTerms: feeLine.feeTerms || '',
        feeTermsNature: basisRules.classifyFeeTermsNature(feeLine.feeTerms),
        decision: feeLine.decision,
        scopeSourceLabel: resolved.label,
        scopeSourceText: resolved.text,
        linkedScopeParts: resolved.items.map((item) => ({ part: item.part, inspectTarget: item.inspectTarget || '' })),
        sameQuoteRepairLines: repairLines.map((line) => ({ name: line.name, priceYuan: line.priceYuan, decision: line.decision })),
        scopeReview: basisRules.analyzeTeardownScopeOverlap({
          scopeItems: resolved.items,
          scopeText: resolved.text,
          feeTerms: feeLine.feeTerms,
          repairLines
        })
      };
    }
  }

  const draftFee = draftsView.main && draftsView.main.inspectionFee ? draftsView.main.inspectionFee : null;
  let draftInspectionFee = { present: false, note: '对话草稿里没有拆检费行' };
  if (draftFee) {
    const ids = Array.isArray(draftFee.itemIds) ? draftFee.itemIds : [];
    const linkedItems = allItems.filter((item) => ids.includes(item.id));
    draftsView.main.inspectionFee.linkedCount = linkedItems.length;
    draftsView.main.inspectionFee.linkedScopeText = linkedItems.length
      ? `对话草稿明确关联了 ${linkedItems.length} 个部位：${linkedItems.map((item) => item.part).join('、')}`
      : '对话草稿未关联任何部位（关联编号列表为空），不要把下方未绑定候选部位池说成草稿已关联';
    draftInspectionFee = {
      present: true,
      note: '仅为 AI 对话内草稿数据，不等于车主已看到的正式报价单；分析已发出的报价单问题以 mainQuote 和 formalInspectionFee 为准',
      priceYuan: draftFee.priceYuan,
      feeTerms: draftFee.feeTerms || '',
      feeTermsNature: basisRules.classifyFeeTermsNature(draftFee.feeTerms),
      linkedCount: linkedItems.length,
      linkedScopeText: draftsView.main.inspectionFee.linkedScopeText,
      scopeReview: basisRules.analyzeTeardownScopeOverlap({
        scopeItems: linkedItems,
        scopeText: draftFee.note || '',
        feeTerms: draftFee.feeTerms,
        repairLines: repairLinesOf(draftsView.main.lines)
      })
    };
  }

  return {
    basisRule: '评估“报价单/已发报价”问题以 mainQuote（最新主报价行金额、真实 feeTerms、行范围说明或快照）和 formalInspectionFee 为准；drafts 只是对话草稿，草稿与已发报价不一致不等于报价单出错，也不建议门店“补齐金额让草稿与发出的一致”。teardownScopeItems 只是工单里未绑定授权的候选部位池，不等于报价行或草稿已关联这些部位；关联部位只看 linkedScopeParts 或草稿 linkedCount/linkedScopeText。',
    formalInspectionFee,
    draftInspectionFee,
    candidatePoolOverlapNotes: basisRules.analyzeItemPoolOverlap(teardownScopeItems),
    actionRuleNote: '对话里的增删改报价行工具只改 drafts 对话草稿，不会直接改掉已发给车主的 mainQuote；若建议修改已发出的报价单，应让店员在报价页调整后重新生成发出（同类型重发会作废旧报价），不要把对话草稿删除说成直接删掉车主看到的行。'
  };
}

async function readQuoteState(orderId, auth, services) {
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const stored = await readDraftData(resolved, orderId, auth);
  const main = latestOfKind(order, 'main');
  const mainLocked = !!(main && ['confirmed', 'paid'].includes(main.status));
  const activeKind = defaultKindOf(order);
  const supplements = (order.quotes || []).filter((quote) => (quote.kind || 'main') === 'supplement');
  const abnormal = (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal' && !isSymptomOnlyItem(item))
    .map((item) => ({
      name: item.name,
      handling: item.handling || '',
      bodyPart: item.bodyPart || '',
      note: item.note || ''
    }));
  const confirmedAuthorizations = (order.diagnosticAuthorizations || [])
    .filter((authorization) => authorization && authorization.status === 'confirmed')
    .map((authorization) => ({
      id: authorization.id,
      kind: authorization.kind || '',
      amountYuan: Number(yuan(authorization.amountCents)),
      feeTerms: authorization.feeTerms || '',
          scopeReason: authorization.scopeReason || '',
      risks: authorization.risks || '',
      status: authorization.status,
      confirmedAt: authorization.confirmedAt || null
    }));
  const teardownById = new Map((order.teardownItems || []).map((item) => [item.id, item]));
  const teardownAbnormalFindings = ((order.teardownFindings || []).length
    ? order.teardownFindings
    : (order.teardownItems || [])
      .filter((item) => item && item.result === 'abnormal' && item.authorizationId)
      .map((item) => ({ id: item.id, title: item.part || '', note: item.finding || '', photoId: item.photoId || '' })))
    .map((finding) => {
      const item = teardownById.get(finding.id) || {};
      const photos = Array.isArray(item.photos) ? item.photos : [];
      const primary = finding.photoId || (photos[0] && photos[0].id) || '';
      return {
        id: finding.id || '',
        part: finding.title || item.part || '',
        finding: finding.note || item.finding || '',
        photoId: primary,
        photoUrl: (photos[0] && (photos[0].url || photos[0].previewUrl)) || '',
        photoCount: photos.length
      };
    });
  const teardownScopeItems = (order.teardownItems || [])
    .filter((item) => !item.authorizationId)
    .map((item) => ({
      id: item.id,
      part: item.part,
      inspectTarget: item.inspectTarget || '',
      reason: item.reason || '',
      basisChecked: !!(item.nonTeardownBasis && Array.isArray(item.nonTeardownBasis.checks)
        && item.nonTeardownBasis.checks.some((check) => check && check.status === 'done'))
    }));
  const mainQuote = quoteBrief(main, order);
  const drafts = {
    main: draftView(stored.data, 'main', activeKind),
    supplement: draftView(stored.data, 'supplement', activeKind)
  };
  const quoteReview = buildQuoteReview(order, mainQuote, activeKind, drafts, teardownScopeItems);
  return {
    orderId,
    plate: order.plateNumber || '',
    precheckCompleted: !!order.precheckCompletedAt,
    precheckReportPublished: (order.precheckReports || []).length > 0,
    defaultKind: activeKind,
    mainLocked,
    mainQuote,
    supplements: supplements.slice(-4).map((quote) => quoteBrief(quote, order)),
    abnormalItems: abnormal,
    teardownAbnormalFindings,
    teardownScopeItems,
    teardownScopeNote: '这是工单中尚未绑定授权的候选部位池，不是报价行已关联部位清单；报价行实际关联范围看 quoteReview.formalInspectionFee 或 mainQuote 行内 scopeParts/note。',
    teardownFindingNote: 'teardownAbnormalFindings 是拆检已授权且结论为异常的部位：可直接据此生成补充报价草稿，依据照片用对应 photoId（没有 photoId 时用 photoUrl+photoCaption）。',
    confirmedAuthorizations,
    drafts,
    quoteReview,
    draftRevision: stored.revision,
    hint: activeKind === 'supplement'
      ? '主报价已确认：新增项目走补充报价（kind=supplement），生成前至少一项关联已确认照片（工单已有照片传 photoId，本轮对话新上传的照片传 photoUrl + photoCaption；拆检已完成且未见异常时例外，门店可直接新增项目重新报价，不强制照片）；拆检异常直接做增项时看 teardownAbnormalFindings 的部位、发现和依据照片 photoId。草稿里没有该项目类型时会自动载入最新已发出待确认版本，可直接改行后 issue_quote 重发（上一版待确认自动作废，生成新版链接）；但主报价已确认后的新增项必须走 supplement。补充报价不能新增深度诊断/拆检费，增项新待查项建议走拆检授权。生成报价单后还没发给车主，需店员在页面分享；车主逐项决定看 mainQuote.lines[].decision、decisionSummary，已同意金额看 agreedTotalYuan，不能只看 status=confirmed 就当全部同意。判断拆检费是否合理先看 quoteReview.formalInspectionFee 里的行内范围与 scopeReview 重叠证据。'
      : '分析报价单问题先看 mainQuote 与 quoteReview.formalInspectionFee（正式报价行真实金额、条款与范围说明）；drafts 只是对话草稿，teardownScopeItems 只是未绑定候选池。预检已确诊维修项用 add_quote_lines 写纯动作名称；预检做不完的检查只用 set_detection_fee 并传真实 itemIds（见 teardownScopeItems），不单独加检查行或“视情况更换”行。已发出待确认（sent）或车主拒绝的主报价可直接用报价工具修改：草稿为空时会自动载入最新已发版本，改完 issue_quote 重发会作废旧版并生成新版确认链接（发出前需确认）。金额与约定只认店员明确给出的内容；未关联已确认授权的拆检费车主可选择同意、暂缓或不做。生成报价单需店员确认，生成后还没发给车主，需店员在页面分享；读取车主确认结果以 mainQuote.lines[].decision、decisionSummary、agreedTotalYuan 为准，不能只看 status=confirmed 就当作每项都同意。'
  };
}

async function commitDraft(resolved, orderId, auth, data, label, options) {
  const saved = await resolved.draftStore.saveDraft({ db: resolved.db }, {
    orderId,
    storeId: auth.storeId,
    node: 'quote',
    data,
    label,
    auth,
    expectedRevision: options && options.expectedRevision
  });
  const token = signUndo({
    orderId,
    storeId: auth.storeId,
    node: 'quote',
    revision: saved.revision,
    messageId: options && options.messageId,
    expiresAt: Date.now() + UNDO_TTL_MS
  }, { secret: options && options.secret });
  return { revision: saved.revision, undo: { token, title: `撤回：${label}` } };
}

function cleanLineFields(input, base, options = {}) {
  const args = input || {};
  const src = base || {};
  const srcEvidence = src.evidence && typeof src.evidence === 'object' ? src.evidence : {};
  const note = args.note !== undefined ? cleanText(args.note, 500) : cleanText(srcEvidence.note, 500);
  const srcPhotoUrl = cleanText(srcEvidence.photoUrl, 2000);
  const srcPhotoCaption = storedPhotoCaption(srcEvidence.photoCaption);
  let photoId = args.photoId !== undefined ? cleanText(args.photoId, 80) : cleanText(srcEvidence.photoId, 80);
  let photoUrl = srcPhotoUrl;
  let photoCaption = srcPhotoCaption;
  if (args.photoUrl !== undefined && cleanText(args.photoUrl, 2000)) {
    const validated = validatePhotoUrl(args.photoUrl, options.storeId);
    photoId = pendingPhotoIdOf(validated);
    photoUrl = validated;
    photoCaption = inputPhotoCaption(args.photoCaption)
      || (validated === srcPhotoUrl ? srcPhotoCaption : '')
      || cleanText(args.note !== undefined ? args.note : srcEvidence.note, 500)
      || cleanText(args.name !== undefined ? args.name : src.name, 120)
      || '现场施工照片';
  } else if (args.photoId !== undefined) {
    photoUrl = '';
    photoCaption = '';
  } else if (args.photoUrl !== undefined) {
    if (photoId.startsWith('ap_')) photoId = '';
    photoUrl = '';
    photoCaption = '';
  } else if (photoUrl) {
    if (!photoId) photoId = pendingPhotoIdOf(photoUrl);
    if (args.photoCaption !== undefined) photoCaption = inputPhotoCaption(args.photoCaption) || photoCaption;
  }
  const next = {
    id: src.id || `dl_${crypto.randomUUID()}`,
    kind: 'repair',
    name: args.name !== undefined ? cleanText(args.name, 120) : src.name,
    qty: args.qty !== undefined ? lineQty(args.qty) : (src.qty || 1),
    unit: args.unit !== undefined ? cleanText(args.unit, 10) : (src.unit || ''),
    // 免费/赠送项允许 0 元；检测费仍在别处要求大于 0。
    price: args.priceYuan !== undefined ? centsOf(args.priceYuan, '价格') : (src.price || 0),
    feeTerms: '',
    supplyType: args.supplyType !== undefined ? args.supplyType : (src.supplyType || 'service'),
    partSource: args.partSource !== undefined ? args.partSource : (src.partSource || ''),
    partBrand: args.partBrand !== undefined ? cleanText(args.partBrand, 80) : (src.partBrand || ''),
    partModel: args.partModel !== undefined ? cleanText(args.partModel, 120) : (src.partModel || ''),
    warranty: args.warranty !== undefined ? cleanText(args.warranty, 120) : (src.warranty || ''),
    partsFee: args.partsFeeYuan !== undefined ? centsOf(args.partsFeeYuan, '配件费') : (src.partsFee === undefined ? null : src.partsFee),
    laborFee: args.laborFeeYuan !== undefined ? centsOf(args.laborFeeYuan, '工时费') : (src.laborFee === undefined ? null : src.laborFee),
    otherFee: args.otherFeeYuan !== undefined ? centsOf(args.otherFeeYuan, '其他费用') : (src.otherFee === undefined ? null : src.otherFee),
    feeSplitNote: args.feeSplitNote !== undefined ? cleanText(args.feeSplitNote, 120) : (src.feeSplitNote || ''),
    evidence: { photoId, note, photoUrl, photoCaption }
  };
  if (args.clearFeeSplit) {
    next.partsFee = null;
    next.laborFee = null;
    next.otherFee = null;
    next.feeSplitNote = '';
  }
  if (!next.name) throw badRequest('报价项目名称不能为空');
  if (isInspectionQuoteName(next.name)) {
    throw badRequest(inspectionQuoteLineError(next.name, { supplement: options.supplement }));
  }
  if (!isValidQty(next.qty)) {
    throw badRequest(`「${next.name}」的数量必须大于 0，最多两位小数`);
  }
  if (!['service', 'parts'].includes(next.supplyType)) {
    throw badRequest(`「${next.name}」的供应方式只能是 service（服务）或 parts（配件）`);
  }
  if (!['', 'store', 'customer', 'other'].includes(next.partSource)) {
    throw badRequest(`「${next.name}」的配件来源只能是 store/customer/other 或留空`);
  }
  if (!Number.isInteger(next.price) || next.price < 0) throw badRequest(`「${next.name}」的价格不能小于 0`);
  const hasSplit = [next.partsFee, next.laborFee, next.otherFee].some((value) => value !== null && value !== undefined);
  if (hasSplit) {
    const parts = next.partsFee ?? 0;
    const labor = next.laborFee ?? 0;
    const other = next.otherFee ?? 0;
    const lineTotal = lineAmountCents(next.qty, next.price);
    if (parts + labor + other !== lineTotal) {
      throw badRequest(`「${next.name}」的配件、工时和其他费用合计必须等于项目金额 ${yuan(lineTotal)} 元；如不想拆分请传 clearFeeSplit`);
    }
    if (next.partSource === 'customer' && parts > 0) {
      throw badRequest(`「${next.name}」为车主自带件，配件 / 材料费不能大于 0`);
    }
  }
  return next;
}

function findLineIndex(lines, target) {
  const raw = cleanText(target, 120);
  if (!raw) return -1;
  const exactId = lines.findIndex((line) => line.id === raw);
  if (exactId >= 0) return exactId;
  if (/^\d+$/.test(raw)) {
    const index = Number(raw) - 1;
    if (index >= 0 && index < lines.length) return index;
  }
  const exactName = lines.findIndex((line) => line.name === raw);
  if (exactName >= 0) return exactName;
  const normalized = raw.toLowerCase();
  const partial = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.name.toLowerCase().includes(normalized) || normalized.includes(line.name.toLowerCase()));
  if (partial.length === 1) return partial[0].index;
  return -1;
}

function parseLineInputs(inputLines) {
  if (!Array.isArray(inputLines) || !inputLines.length) throw badRequest('请至少给出一个报价项目');
  if (inputLines.length > 20) throw badRequest('一次最多加入 20 个报价项目');
  return inputLines;
}

async function addQuoteLines(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  const seededVersion = seedDraftFromEditableQuote(order, stored.data, kind);
  if (part.lines.length >= MAX_LINES) throw conflict(`报价项目已达上限 ${MAX_LINES} 项`);
  const additions = parseLineInputs(args.lines).map((line) => cleanLineFields(line, null, {
    supplement: kind === 'supplement',
    storeId: auth.storeId
  }));
  if (part.lines.length + additions.length > MAX_LINES) throw conflict(`报价项目不能超过 ${MAX_LINES} 项`);
  part.lines = part.lines.concat(additions);
  const total = totalCentsOf(part.lines);
  const label = additions.length === 1
    ? `加入「${additions[0].name}」`
    : `加入 ${additions.length} 项报价`;
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  return {
    ok: true,
    receipt: `${seededVersion ? `已将已发出的第 ${seededVersion} 版报价载入草稿并` : ''}报价草稿已加入 ${additions.length} 项，草稿共 ${part.lines.length} 项、合计 ${yuan(total)} 元`,
    data: Object.assign({ kind, revision: saved.revision, seededFromQuoteVersion: seededVersion || 0 }, draftView(stored.data, kind, kind)),
    cues: [
      { type: 'fill', stage: 'quote', fields: ['lines'], kind },
      { type: 'refresh', stage: 'quote' }
    ],
    undo: saved.undo
  };
}

async function setDetectionFee(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  if (kind !== 'main') {
    throw badRequest('新增报价不能包含「深度诊断/拆检费」；该费用须随首次报价处理');
  }
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  seedDraftFromEditableQuote(order, stored.data, kind);
  const prior = part.lines.find((line) => line.kind === 'inspection') || null;
  const authorizationId = cleanText(args.authorizationId, 80);
  let price;
  let feeTerms;
  let note;
  let risks = cleanText(args.risks, 500) || cleanText(prior && prior.risks, 500);
  let itemIds = [];
  const teardownItems = order.teardownItems || [];
  if (authorizationId) {
    const authorization = (order.diagnosticAuthorizations || []).find((item) => item.id === authorizationId);
    if (!authorization) {
      throw badRequest('深度诊断/拆检授权不存在或不属于本单');
    }
    if (authorization.status !== 'confirmed') {
      throw badRequest('该拆检授权还没有得到车主确认，确认后才能计入报价');
    }
    price = Math.round(Number(authorization.amountCents) || 0);
    if (!price || price <= 0) {
      throw badRequest(price === 0 ? '0 元免费拆检无需计入报价收费行，直接发起免费拆检授权让车主确认即可' : '拆检授权金额不正确，无法生成深度诊断/拆检费');
    }
    feeTerms = cleanText(authorization.feeTerms, 80);
    if (!feeTerms) {
      throw badRequest('拆检授权缺少费用约定，无法生成深度诊断/拆检费');
    }
    if (!risks) risks = cleanText(authorization.risks, 500);
    note = cleanText(authorization.scopeReason, 300) || '按已确认的拆检授权范围执行';
    const bound = teardownItems.filter((item) => item.authorizationId === authorization.id);
    itemIds = Array.isArray(args.itemIds) && args.itemIds.length
      ? args.itemIds.map((id) => String(id || '').trim())
      : bound.map((item) => item.id);
  } else {
    // 允许先把待查范围写进拆检费草稿；金额与收取约定只认店员明确给出的内容，未给则保留原值或留空待店员在页面补齐。
    price = args.priceYuan !== undefined && args.priceYuan !== '' && args.priceYuan !== null
      ? priceCentsOf(args.priceYuan, '深度诊断/拆检费金额')
      : (prior ? prior.price : 0);
    feeTerms = args.feeTerms !== undefined
      ? cleanText(args.feeTerms, 80)
      : (prior ? prior.feeTerms || '' : '');
    itemIds = Array.isArray(args.itemIds)
      ? [...new Set(args.itemIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : (prior && Array.isArray(prior.itemIds) ? prior.itemIds.slice() : []);
    if (!itemIds.length) {
      throw badRequest('设置深度诊断/拆检费需指定真实拆检部位 itemIds（先调 read_quote_state 看 teardownScopeItems；没有部位时先登记含 nonTeardownBasis 的拆检部位）', 'QUOTE_SCOPE_ITEMS_REQUIRED');
    }
    if (itemIds.length > 8) throw badRequest('单笔拆检费最多关联 8 个拆检部位');
    const seenIds = new Set();
    const scopeItems = itemIds.map((id) => {
      if (seenIds.has(id)) throw badRequest('拆检部位 itemIds 不能重复');
      seenIds.add(id);
      const found = teardownItems.find((item) => item.id === id);
      if (!found) throw badRequest(`拆检部位 ${id} 不存在，请从 teardownScopeItems 中选择真实 id`);
      if (found.authorizationId) throw badRequest(`「${found.part}」已有单独授权，请直接关联授权而非重复计入报价`);
      return found;
    });
    const previewSnapshot = basisRules.buildScopeSnapshot(scopeItems, {
      amountCents: price,
      feeTerms,
      risks: risks || undefined,
      inspectionItems: order.inspectionItems || []
    });
    note = basisRules.scopeEvidenceNote(previewSnapshot);
  }
  const inspectionLine = {
    id: (prior && prior.id) || 'dl_inspection_fee',
    kind: 'inspection',
    name: '深度诊断/拆检费',
    qty: 1,
    price,
    feeTerms,
    itemIds,
    risks,
    supplyType: 'service',
    partSource: '',
    partBrand: '',
    partModel: '',
    warranty: '',
    partsFee: null,
    laborFee: null,
    otherFee: null,
    feeSplitNote: '',
    evidence: { photoId: '', note }
  };
  if (authorizationId && typeof resolved.quoteService.resolveInspectionAuthorization === 'function') {
    resolved.quoteService.resolveInspectionAuthorization(order, [inspectionLine], authorizationId);
  }
  part.lines = [inspectionLine].concat(part.lines.filter((line) => line.kind !== 'inspection'));
  part.diagnosticAuthorizationId = authorizationId;
  const total = totalCentsOf(part.lines);
  const label = '设置深度诊断/拆检费';
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  const missingFeeParts = [
    price > 0 ? '' : '金额',
    feeTerms ? '' : '收取约定'
  ].filter(Boolean);
  const receipt = authorizationId
    ? `已将深度诊断/拆检费加入报价草稿：${yuan(price)} 元（按车主已确认的拆检授权关联：${feeTerms}）；草稿合计 ${yuan(total)} 元`
    : missingFeeParts.length
      ? `已将 ${itemIds.length} 个部位的拆检范围写入「深度诊断/拆检费」：${note}。${missingFeeParts.join('和')}未填（未擅自定价），请在报价页补齐${missingFeeParts.join('和')}后再发给车主`
      : `已将深度诊断/拆检费（${itemIds.length} 个部位）加入报价草稿：${yuan(price)} 元（约定：${feeTerms}）；草稿合计 ${yuan(total)} 元`;
  return {
    ok: true,
    receipt,
    data: Object.assign({ kind, revision: saved.revision }, draftView(stored.data, kind, kind)),
    cues: [
      { type: 'fill', stage: 'quote', fields: ['detectionFee'], kind },
      { type: 'refresh', stage: 'quote' }
    ],
    undo: saved.undo
  };
}

async function updateQuoteLine(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  const seededVersion = seedDraftFromEditableQuote(order, stored.data, kind);
  const index = findLineIndex(part.lines, args.target);
  if (index < 0) throw badRequest(`草稿里没有找到「${cleanText(args.target, 120)}」这一项；请先查看报价草稿的项目名或序号`);
  const before = part.lines[index];
  if (before.kind === 'inspection') {
    throw badRequest('「深度诊断/拆检费」请用 set_detection_fee 修改理由/范围/方法、金额或约定，不能按普通维修项目修改');
  }
  const next = cleanLineFields(args, before, {
    supplement: kind === 'supplement',
    storeId: auth.storeId
  });
  part.lines[index] = next;
  const total = totalCentsOf(part.lines);
  const label = `修改「${next.name}」`;
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  return {
    ok: true,
    receipt: `${seededVersion ? `已载入第 ${seededVersion} 版已发报价并` : ''}已修改「${next.name}」：数量 ${next.qty}、单价 ${yuan(next.price)} 元；草稿合计 ${yuan(total)} 元`,
    data: Object.assign({ kind, revision: saved.revision, seededFromQuoteVersion: seededVersion || 0 }, draftView(stored.data, kind, kind)),
    cues: [
      { type: 'focus', stage: 'quote', item: next.name, field: 'line' },
      { type: 'refresh', stage: 'quote' }
    ],
    undo: saved.undo
  };
}

async function removeQuoteLine(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  seedDraftFromEditableQuote(order, stored.data, kind);
  const index = findLineIndex(part.lines, args.target);
  if (index < 0) throw badRequest(`草稿里没有找到「${cleanText(args.target, 120)}」这一项；请先查看报价草稿的项目名或序号`);
  const [removed] = part.lines.splice(index, 1);
  if (removed.kind === 'inspection') {
    part.diagnosticAuthorizationId = '';
  }
  const total = totalCentsOf(part.lines);
  const label = `删除「${removed.name}」`;
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  return {
    ok: true,
    receipt: `已从报价草稿删除「${removed.name}」，草稿还剩 ${part.lines.length} 项、合计 ${yuan(total)} 元`,
    data: Object.assign({ kind, revision: saved.revision }, draftView(stored.data, kind, kind)),
    cues: [{ type: 'refresh', stage: 'quote' }],
    undo: saved.undo
  };
}

async function setQuoteMeta(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  seedDraftFromEditableQuote(order, stored.data, kind);
  if (args.changeReason !== undefined) part.changeReason = cleanText(args.changeReason, 500);
  const label = kind === 'supplement' ? '更新增项原因' : '更新报价说明';
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  return {
    ok: true,
    receipt: kind === 'supplement'
      ? `增项原因已记为「${part.changeReason || '空'}」`
      : '报价说明已更新',
    data: Object.assign({ kind, revision: saved.revision }, draftView(stored.data, kind, kind)),
    cues: [{ type: 'refresh', stage: 'quote' }],
    undo: saved.undo
  };
}

function toServiceLine(line) {
  if (line.kind === 'inspection') {
    return {
      kind: 'inspection',
      name: '深度诊断/拆检费',
      qty: 1,
      price: line.price,
      feeTerms: line.feeTerms,
      itemIds: Array.isArray(line.itemIds) ? line.itemIds : [],
      risks: line.risks || '',
      supplyType: 'service',
      partSource: '',
      partBrand: '',
      partModel: '',
      warranty: '',
      partsFee: null,
      laborFee: null,
      otherFee: null,
      feeSplitNote: '',
      evidence: {
        photoId: '',
        note: (line.evidence && line.evidence.note) || ''
      }
    };
  }
  return {
    kind: 'repair',
    name: line.name,
    qty: line.qty,
    unit: line.unit || '',
    price: line.price,
    feeTerms: '',
    includedInspectionParts: Array.isArray(line.includedInspectionParts) ? line.includedInspectionParts : undefined,
    supplyType: line.supplyType,
    partSource: line.partSource,
    partBrand: line.partBrand,
    partModel: line.partModel,
    warranty: line.warranty,
    partsFee: line.partsFee,
    laborFee: line.laborFee,
    otherFee: line.otherFee,
    feeSplitNote: line.feeSplitNote,
    evidence: { photoId: line.evidence.photoId, note: line.evidence.note }
  };
}

async function issueQuote(orderId, input, auth, services, options = {}) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  const seededVersion = seedDraftFromEditableQuote(order, stored.data, kind);
  if (!part.lines.length) {
    throw badRequest('报价草稿里还没有项目，请先添加报价项目再发出');
  }
  const changeReason = args.changeReason !== undefined
    ? cleanText(args.changeReason, 500)
    : part.changeReason;
  const inspectionLine = part.lines.find((line) => line.kind === 'inspection') || null;
  if (inspectionLine && kind === 'supplement') {
    throw badRequest('新增报价不能包含「深度诊断/拆检费」；该费用须在主报价施工前单独取得授权');
  }
  if (inspectionLine && !(inspectionLine.price > 0)) {
    throw badRequest('「深度诊断/拆检费」金额还未填写（须大于 0），请在报价页填好金额再发出报价');
  }
  if (inspectionLine && !cleanText(inspectionLine.feeTerms, 80)) {
    throw badRequest('「深度诊断/拆检费」还未勾选或填写收取约定，请在报价页确认约定再发出报价');
  }
  if (kind === 'main' && !order.precheckCompletedAt && !args.forceWithoutPrecheck) {
    throw conflict('请先完成预检再发出报价；如店员坚持先报价，需明确传 forceWithoutPrecheck=true');
  }
  let diagnosticAuthorizationId = '';
  if (inspectionLine) {
    diagnosticAuthorizationId = cleanText(part.diagnosticAuthorizationId, 80);
  }
  const orderedLines = inspectionLine
    ? [inspectionLine].concat(part.lines.filter((line) => line !== inspectionLine))
    : part.lines;
  const lines = orderedLines.map(toServiceLine);
  const pendingPhotos = collectPendingPhotos(orderedLines, auth.storeId);
  if (inspectionLine && typeof resolved.quoteService.resolveInspectionAuthorization === 'function') {
    resolved.quoteService.resolveInspectionAuthorization(order, lines, diagnosticAuthorizationId);
  }
  resolved.quoteService.validateFeeSplits(lines);
  if (resolved.precheckReports && typeof resolved.precheckReports.publish === 'function'
    && !(order.precheckReports || []).length) {
    try {
      await resolved.precheckReports.publish(orderId, auth);
    } catch (error) {
      // 预检未完成就强行报价时还没有可发布的检查报告，由报价服务按 forceWithoutPrecheck 继续校验。
    }
  }
  const issuePayload = {
    kind,
    changeReason,
    forceWithoutPrecheck: !!args.forceWithoutPrecheck,
    lines
  };
  if (pendingPhotos.length) issuePayload.pendingPhotos = pendingPhotos;
  if (inspectionLine) issuePayload.diagnosticAuthorizationId = diagnosticAuthorizationId;
  const updated = await resolved.quoteService.saveAndIssue(orderId, issuePayload, auth, {
    semanticGrant: options.semanticGrant,
    expectedDraftRevision: args.expectedDraftRevision !== undefined ? Number(args.expectedDraftRevision) : stored.revision
  });
  const latestDraft = await readDraftData(resolved, orderId, auth);
  if (latestDraft.revision === stored.revision) {
    await resolved.draftStore.clearDraft({ db: resolved.db }, {
      orderId,
      storeId: auth.storeId,
      node: 'quote'
    });
  }
  const issued = (updated && updated.quotes ? updated.quotes : [])
    .filter((quote) => (quote.kind || 'main') === kind && quote.status === 'sent')
    .slice(-1)[0] || null;
  const totalCents = totalCentsOf(part.lines);
  const title = kind === 'supplement' ? '补充报价' : '检测报价单';
  const replacingQuote = ((order.quotes || [])
    .filter((quote) => (quote.kind || 'main') === kind && quote.status === 'sent')
    .slice()
    .sort((a, b) => (b.version || 0) - (a.version || 0))[0]) || null;
  const reissuedFromVersion = seededVersion || (replacingQuote ? (Number(replacingQuote.version) || 0) : 0);
  let ownerLink = null;
  if (issued && resolved.ownerAccess && typeof resolved.ownerAccess.createOwnerToken === 'function') {
    try {
      const ownerOrder = Object.assign({}, order, updated || {}, { id: order.id, storeId: order.storeId });
      ownerLink = resolved.ownerAccess.createOwnerToken(ownerOrder, 'quote', issued.id);
    } catch (error) {
      ownerLink = null;
    }
  }
  const baseReceipt = `${title}已生成（${part.lines.length} 项，合计 ${yuan(totalCents)} 元）`;
  return {
    ok: true,
    receipt: ownerLink
      ? `${baseReceipt}，还没发给车主；请在报价页或工单详情点「发送给微信车主」或复制路径发给车主本人逐项确认`
      : `${baseReceipt}，但车主确认链接生成失败；还没发给车主，请返回工单详情点「发送车主本人确认」重试`,
    data: {
      kind,
      quoteId: issued ? issued.id : '',
      version: issued ? issued.version : 0,
      totalYuan: Number(yuan(totalCents)),
      ownerConfirmRequired: true,
      ownerLink,
      reissuedFromVersion
    },
    cues: [
      { type: 'newQuote', stage: 'quote', kind },
      { type: 'refresh', stage: 'quote' }
    ]
  };
}

function findTeardownFinding(order, target) {
  const raw = cleanText(target, 120);
  if (!raw) return null;
  const items = order.teardownItems || [];
  const findings = (order.teardownFindings || []).length
    ? order.teardownFindings
    : items
      .filter((item) => item && item.result === 'abnormal' && item.authorizationId)
      .map((item) => ({ id: item.id, source: 'teardown', title: item.part || '', note: item.finding || '', photoId: item.photoId || '' }));
  const matched = findings.find((finding) => finding.id === raw)
    || findings.find((finding) => String(finding.title || '').includes(raw) || raw.includes(String(finding.title || '')));
  if (!matched) return null;
  const item = items.find((row) => row.id === matched.id) || {};
  const photos = Array.isArray(item.photos) ? item.photos : [];
  return {
    id: matched.id || '',
    part: matched.title || item.part || raw,
    finding: matched.note || item.finding || '',
    photoId: matched.photoId || (photos[0] && photos[0].id) || '',
    photoUrl: (photos[0] && (photos[0].url || photos[0].previewUrl)) || ''
  };
}

// 拆检异常一步转补充报价草稿：自动引用异常部位与拆检依据照片，只认店员给出的项目名称和价格。
async function createSupplementFromTeardown(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  assertKindWritable(order, 'supplement');
  const finding = findTeardownFinding(order, args.finding);
  if (!finding) throw badRequest('本单没有找到对应的拆检异常部位；请先查看 read_quote_state.teardownAbnormalFindings 或 read_teardown_state');
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, 'supplement');
  seedDraftFromEditableQuote(order, stored.data, 'supplement');
  const changeReason = cleanText(args.changeReason, 500);
  const photoId = cleanText(args.photoId, 80) || finding.photoId || '';
  const photoUrl = cleanText(args.photoUrl, 2000);
  if (!photoId && !photoUrl) {
    throw badRequest('该拆检异常没有关联拆检照片，补充报价需要至少一张已确认说明的依据照片；请补传依据照片（photoUrl+photoCaption）后再生成');
  }
  const line = cleanLineFields({
    name: args.name,
    priceYuan: args.priceYuan,
    qty: args.qty,
    unit: args.unit,
    note: args.note !== undefined ? args.note : finding.finding,
    photoId: photoUrl ? undefined : photoId,
    photoUrl: photoUrl || undefined,
    photoCaption: args.photoCaption
  }, null, { supplement: true, storeId: auth.storeId });
  if (!line.evidence.photoId) {
    throw badRequest('补充报价必须关联一张已确认说明的照片');
  }
  part.changeReason = changeReason;
  part.lines = part.lines.concat([line]);
  const total = totalCentsOf(part.lines);
  const label = `拆检异常转增项「${line.name}」`;
  const saved = await commitDraft(resolved, orderId, auth, stored.data, label, options);
  return {
    ok: true,
    receipt: `已把拆检异常「${finding.part}」生成补充报价草稿：${line.name} ${yuan(line.price)} 元；草稿合计 ${yuan(total)} 元，发出前还需店员确认`,
    data: Object.assign({ kind: 'supplement', revision: saved.revision, findingId: finding.id }, draftView(stored.data, 'supplement', 'supplement')),
    cues: [
      { type: 'fill', stage: 'quote', fields: ['lines'], kind: 'supplement' },
      { type: 'refresh', stage: 'quote' }
    ],
    undo: saved.undo
  };
}

module.exports = {
  KINDS,
  yuan,
  normalizeDraftData,
  draftForPage,
  readQuoteState,
  resolveKind,
  defaultKindOf,
  addQuoteLines,
  setDetectionFee,
  updateQuoteLine,
  removeQuoteLine,
  setQuoteMeta,
  createSupplementFromTeardown,
  issueQuote,
  findLineIndex
};
