// 施工留证 AI 辅助：照片自动归属、施工说明默认起草、留证缺口检测。
// 三类结论都写成 AI 判断：可见、可否决、可留痕；确认与否决只改判断状态，
// 照片与说明仍由店员在施工记录里保存后才写入业务数据。
// 照片自动归属需要识别画面内容：优先内部专用视觉服务（workVision），未启用时复用已启用的助手视觉通道（assistant）；
// 两者都未配置时不发送图片，由店员手工归入已有项目或新建项目。
const prisma = require('../lib/prisma');
const config = require('../config');
const aiJudgments = require('./ai-judgment-service');
const workAi = require('./work-ai-service');
const storage = require('./storage-service');
const { loadOrder } = require('./order-service');
const { confirmedRepairLines, linePartInfo } = require('../domain/evidence');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const {
  confidenceLabel,
  riskLabel,
  decisionStatusLabel,
  requiresIndividualReview,
  isOverridden,
  stageLabel
} = require('../../../constants/ai-judgment');
const {
  WORK_ASSIST_STAGE,
  NOTE_KIND,
  PHOTO_KIND,
  ASSIST_KINDS,
  PHOTO_KINDS,
  NOTE_MAX,
  REASON_MAX,
  TITLE_MAX,
  DETAIL_MAX,
  HISTORY_LIMIT,
  MAX_GAPS,
  MAX_PHOTOS,
  MAX_PHOTO_JUDGMENTS,
  VISION_BATCH_SIZE,
  gapKind,
  gapTypeOf,
  gapLabel,
  gapReason,
  isAssistKind,
  photoKindLabel,
  allowedPhotoKinds,
  requiredPhotoKinds
} = require('../../../constants/work-assist');
const { workRequiresFinishPhoto } = require('../../../constants/completion-checks');
const { cleanStation, sharedWorks, effectiveFinishPhoto, shareableFinishPhoto } = require('../../../constants/work-evidence');

const OLD_PART_STATUSES = ['take', 'keep', 'not_applicable'];

function client(options) {
  return (options && options.client) || prisma;
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isoDate(value) {
  return value ? new Date(value).toISOString() : '';
}

function reworkAllowed(order) {
  return order.qualityStatus === 'rework' && !order.repairCompletedAt;
}

function assertAssistMutable(order) {
  if (order.deliveredAt || order.report || order.cancelledAt) {
    throw conflict('工单已结束，施工记录为只读');
  }
  if (!order.startedAt) throw conflict('请先开始施工，再使用施工留证助手');
  if (order.qualityStatus === 'passed' || (order.settlement && order.settlement.status === 'settled')) {
    throw conflict('竣工检验已通过或已结算，施工证据已锁定');
  }
}

function canAssist(order) {
  try {
    assertAssistMutable(order);
    return true;
  } catch (error) {
    return false;
  }
}

// 页面正在编辑、尚未保存的内容也参与判断：未保存照片与已选旧件去向都算已留证。
function pageState(payload) {
  const map = new Map();
  const items = payload && Array.isArray(payload.items) ? payload.items : [];
  items.forEach((item) => {
    if (!item || !item.quoteLineId) return;
    map.set(String(item.quoteLineId), {
      note: cleanText(item.note, 1000),
      oldPartsStatus: OLD_PART_STATUSES.includes(item.oldPartsStatus) ? item.oldPartsStatus : '',
      station: cleanStation(item.station),
      photos: (Array.isArray(item.photos) ? item.photos : [])
        .filter((photo) => photo && photo.url && (PHOTO_KINDS.includes(photo.evidenceKind) || photo.evidenceKind === 'work_result'))
        .map((photo) => ({ url: String(photo.url), evidenceKind: photo.evidenceKind }))
    });
  });
  return map;
}

function savedWorkPhotos(order, work) {
  if (!work) return [];
  return (order.photos || []).filter((photo) => {
    return photo.workId === work.id && !!photo.url && photo.captionStatus !== 'rejected';
  });
}

function oldPartSettled(order, work, status) {
  if (status === 'not_applicable') return true;
  const ids = Array.isArray(work && work.oldPartPhotoIds) ? work.oldPartPhotoIds : [];
  if (!ids.length) return false;
  return (order.photos || []).some((photo) => {
    return ids.includes(photo.id) && ['intake', 'inspect'].includes(photo.stage)
      && !!photo.url && photo.captionStatus !== 'rejected';
  });
}

function buildCandidates(order, page) {
  const works = order.repairWorks || [];
  const shared = sharedWorks(works);
  return confirmedRepairLines(order).map(({ line }) => {
    const work = works.find((item) => item.quoteLineId === line.id) || null;
    const part = linePartInfo(line) || {};
    const supplyType = part.supplyType === 'parts' ? 'parts' : 'service';
    const state = page.get(line.id) || { note: '', oldPartsStatus: '', photos: [] };
    const saved = savedWorkPhotos(order, work);
    const pending = state.photos;
    const has = (kind) => saved.some((photo) => {
      const actual = photo.evidenceKind || 'finish';
      return actual === kind || (actual === 'work_result' && (kind === 'finish' || kind === 'new_part'));
    }) || pending.some((photo) => {
      const actual = photo.evidenceKind || 'finish';
      return actual === kind || (actual === 'work_result' && (kind === 'finish' || kind === 'new_part'));
    });
    const oldPartsStatus = state.oldPartsStatus || (work && work.oldPartsStatus) || '';
    const settled = oldPartSettled(order, work, oldPartsStatus);
    // 留证门槛放宽：纯工时项目可免完工照；同工位连续施工的项目可沿用上一项的完工照。
    const station = state.station || (work && work.station) || '';
    const requiresFinish = workRequiresFinishPhoto(line);
    const ownFinish = has('finish');
    const storedShared = work ? effectiveFinishPhoto(order.photos || [], shared, work) : null;
    const shareable = ownFinish || storedShared
      ? null
      : shareableFinishPhoto(order.photos || [], shared, { workId: work ? work.id : '', station });
    const finishSatisfied = !requiresFinish || ownFinish || !!storedShared || !!shareable;
    const missing = requiredPhotoKinds(supplyType).filter((kind) => {
      if (kind === 'finish') return !finishSatisfied;
      if (has(kind)) return false;
      return !(kind === 'old_part' && settled);
    });
    return {
      quoteLineId: line.id,
      lineName: cleanText(line.name, TITLE_MAX),
      supplyType,
      work,
      kinds: allowedPhotoKinds(supplyType, line),
      missing,
      oldPartsStatus,
      hasFinish: finishSatisfied,
      hasNewPart: has('new_part'),
      mutable: !(work && work.completedAt && !reworkAllowed(order))
    };
  });
}

function detectGaps(order, page) {
  const gaps = [];
  for (const candidate of buildCandidates(order, page)) {
    if (!candidate.mutable) continue;
    const add = (type) => {
      gaps.push({
        type,
        quoteLineId: candidate.quoteLineId,
        lineName: candidate.lineName,
        supplyType: candidate.supplyType,
        title: `「${candidate.lineName}」${gapLabel(type)}`,
        detail: candidate.supplyType === 'parts' ? '含配件项目' : '工时项目',
        reason: gapReason(type),
        confidence: 'high'
      });
    };
    if (!candidate.hasFinish) add('missing_finish');
    if (candidate.supplyType === 'parts') {
      if (!candidate.hasNewPart) add('missing_new_part');
      if (!OLD_PART_STATUSES.includes(candidate.oldPartsStatus)) add('missing_old_parts');
    }
  }
  return gaps.slice(0, MAX_GAPS);
}

function gapEntry(gap) {
  return {
    stage: WORK_ASSIST_STAGE,
    kind: gapKind(gap.type),
    targetKey: gap.quoteLineId,
    // 输入只放稳定事实：同一缺口被否决后不再重试，补齐后自然不再触发。
    input: {
      type: gap.type,
      quoteLineId: gap.quoteLineId,
      lineName: gap.lineName,
      supplyType: gap.supplyType
    },
    payload: {
      type: gap.type,
      typeLabel: gapLabel(gap.type),
      quoteLineId: gap.quoteLineId,
      lineName: gap.lineName,
      title: cleanText(gap.title, TITLE_MAX),
      detail: cleanText(gap.detail, DETAIL_MAX)
    },
    reason: cleanText(gap.reason, REASON_MAX),
    confidence: gap.confidence,
    risk: ''
  };
}

function noteFacts(order, line, work) {
  const part = linePartInfo(line) || {};
  return {
    quoteLineId: line.id,
    name: cleanText(line.name, TITLE_MAX),
    qty: Number(line.qty) || 1,
    supplyType: part.supplyType === 'parts' ? 'parts' : 'service',
    partSource: cleanText(part.partSource || part.source, 30),
    brand: cleanText(part.brand, 80),
    model: cleanText(part.model, 120),
    warranty: cleanText(part.warranty, 120),
    basis: cleanText(line.evidenceNote, 500),
    ownerRequest: cleanText(order.ownerRequest, 300),
    note: cleanText(work && work.note, 1000),
    oldPartsStatus: cleanText(work && work.oldPartsStatus, 30)
  };
}

function noteEntry(line, facts, note, model) {
  const hasClerkNote = !!facts.note;
  return {
    stage: WORK_ASSIST_STAGE,
    kind: NOTE_KIND,
    targetKey: line.id,
    input: facts,
    payload: {
      quoteLineId: line.id,
      lineName: facts.name,
      note: cleanText(note, NOTE_MAX)
    },
    reason: hasClerkNote
      ? '依据店员已填写的施工记录与本单报价、检测事实整理；请店员核对后保存'
      : '依据本单报价项目、配件信息与检测依据起草；店员尚未提供施工事实，草稿里的待补内容必须由店员核对改写',
    confidence: hasClerkNote ? 'medium' : 'low',
    risk: '',
    model: model || ''
  };
}

function photoEntry(item, candidates, model) {
  const proposal = item.proposal;
  return {
    stage: WORK_ASSIST_STAGE,
    kind: PHOTO_KIND,
    targetKey: item.clientId,
    input: {
      url: item.url,
      clientId: item.clientId,
      candidates: candidates.filter((candidate) => candidate.mutable).map((candidate) => ({
        quoteLineId: candidate.quoteLineId,
        name: candidate.lineName,
        kinds: candidate.kinds
      }))
    },
    payload: {
      clientId: item.clientId,
      url: item.url,
      quoteLineId: proposal.quoteLineId,
      lineName: proposal.lineName,
      evidenceKind: proposal.evidenceKind,
      kindLabel: photoKindLabel(proposal.evidenceKind)
    },
    reason: cleanText(proposal.reason, REASON_MAX),
    confidence: proposal.confidence,
    risk: '',
    model: model || ''
  };
}

function keyOf(row) {
  return `${row.stage}|${row.kind}|${row.targetKey || ''}|${row.inputHash || ''}`;
}

function entryKey(entry) {
  return `${entry.stage}|${entry.kind}|${entry.targetKey || ''}|${aiJudgments.inputHashOf(entry.input)}`;
}

function decisionFields(row) {
  return {
    judgmentId: row.id || '',
    status: row.status || 'pending',
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    overridden: isOverridden(row),
    override: row.override || null,
    reason: row.reason || '',
    confidence: row.confidence || '',
    confidenceLabel: confidenceLabel(row.confidence),
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk || ''),
    decidedByName: row.decidedByName || '',
    decidedAt: isoDate(row.decidedAt),
    decisionNote: row.decisionNote || '',
    createdAt: isoDate(row.createdAt)
  };
}

function pendingRow(entry) {
  return {
    id: '',
    status: 'pending',
    reason: entry.reason,
    confidence: entry.confidence,
    risk: entry.risk || '',
    override: null
  };
}

function gapView(entry, row) {
  const payload = entry.payload;
  return Object.assign({
    persisted: !!row,
    stage: WORK_ASSIST_STAGE,
    stageLabel: stageLabel(WORK_ASSIST_STAGE),
    type: payload.type,
    typeLabel: payload.typeLabel,
    quoteLineId: payload.quoteLineId,
    lineName: payload.lineName,
    title: payload.title,
    detail: payload.detail
  }, decisionFields(row || pendingRow(entry)));
}

function noteView(row) {
  const payload = row.payload || {};
  return Object.assign({
    quoteLineId: row.targetKey || payload.quoteLineId || '',
    lineName: payload.lineName || '',
    note: payload.note || ''
  }, decisionFields(row));
}

function photoView(row) {
  const payload = row.payload || {};
  return Object.assign({
    clientId: payload.clientId || row.targetKey || '',
    url: payload.url || '',
    quoteLineId: payload.quoteLineId || '',
    lineName: payload.lineName || '',
    evidenceKind: payload.evidenceKind || '',
    kindLabel: payload.kindLabel || photoKindLabel(payload.evidenceKind || '')
  }, decisionFields(row));
}

function historyView(row) {
  const payload = row.payload || {};
  const isNote = row.kind === NOTE_KIND;
  const isPhoto = row.kind === PHOTO_KIND;
  return {
    judgmentId: row.id,
    kind: row.kind,
    kindLabel: isNote ? '施工说明初稿' : (isPhoto ? '照片归属' : gapLabel(gapTypeOf(row.kind))),
    targetName: payload.lineName || row.targetKey || '',
    title: isNote
      ? `「${payload.lineName || ''}」施工说明初稿`
      : (isPhoto ? `「${payload.lineName || ''}」${payload.kindLabel || ''}` : (payload.title || '')),
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    decidedByName: row.decidedByName || '',
    decidedAt: isoDate(row.decidedAt),
    decisionNote: row.decisionNote || ''
  };
}

function countOf(list) {
  return {
    total: list.length,
    pending: list.filter((item) => item.status === 'pending').length,
    accepted: list.filter((item) => item.status === 'accepted').length,
    rejected: list.filter((item) => item.status === 'rejected').length
  };
}

function latestByTarget(rows) {
  const map = new Map();
  rows.forEach((row) => {
    map.set(row.targetKey || '', row);
  });
  return [...map.values()];
}

function buildView(order, rows, page, extra = {}) {
  const list = rows || [];
  const assist = canAssist(order);
  const gapEntries = assist ? detectGaps(order, page).map(gapEntry) : [];
  const rowByKey = new Map(list.map((row) => [keyOf(row), row]));
  const currentKeys = new Set(gapEntries.map(entryKey));
  const gaps = gapEntries.map((entry) => gapView(entry, rowByKey.get(entryKey(entry))));
  const noteRows = latestByTarget(list.filter((row) => row.kind === NOTE_KIND));
  const photoRows = list.filter((row) => row.kind === PHOTO_KIND).slice(-MAX_PHOTO_JUDGMENTS).reverse();
  const visibleIds = new Set(noteRows.concat(photoRows).map((row) => row.id));
  const history = list
    .filter((row) => row.status !== 'pending' && !currentKeys.has(keyOf(row)) && !visibleIds.has(row.id))
    .sort((a, b) => new Date(b.decidedAt || b.createdAt) - new Date(a.decidedAt || a.createdAt))
    .slice(0, HISTORY_LIMIT)
    .map(historyView);
  return Object.assign({
    orderId: order.id,
    canAssist: assist,
    stage: WORK_ASSIST_STAGE,
    stageLabel: stageLabel(WORK_ASSIST_STAGE),
    gaps,
    notes: noteRows.map(noteView),
    photos: photoRows.map(photoView),
    history,
    counts: {
      gaps: countOf(gaps),
      notes: countOf(noteRows.map(noteView)),
      photos: countOf(photoRows.map(photoView))
    }
  }, extra);
}

async function loadRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, kind: { in: ASSIST_KINDS } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 只读查看：按已保存的单据状态给出缺口与历史判断，不写任何判断。
async function getAssist(orderId, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  return buildView(order, await loadRows(db, orderId), new Map(), {});
}

// 主动扫描：按当前单据状态（含页面尚未保存的照片与旧件去向）给出缺口提醒并留痕。
async function scanAssist(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const page = pageState(payload);
  const entries = detectGaps(order, page).map(gapEntry);
  let skipped = 0;
  if (entries.length) {
    // 已被店员确认或否决的同一缺口不再重试，只把新出现的缺口写进去。
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    skipped = saved.skipped.length;
  }
  return buildView(order, await loadRows(db, orderId), page, { skipped });
}

// 施工说明默认起草：打开留证页就写好，店员只做核对。
// 同一份事实已有草稿（含已否决）时不再重试；自动起草不覆盖店员已写的说明。
async function draftNotes(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const requestedId = cleanText(payload && payload.quoteLineId, 80);
  const lines = confirmedRepairLines(order);
  const targets = requestedId ? lines.filter(({ line }) => line.id === requestedId) : lines;
  if (requestedId && !targets.length) throw badRequest('该项目不在已确认报价或已同意增项中');

  const rows = await loadRows(db, orderId);
  const byKey = new Map(rows.filter((row) => row.kind === NOTE_KIND).map((row) => [keyOf(row), row]));
  const ai = options.noteConfig || (config.workAi.enabled ? config.workAi : config.quoteAi);
  const entries = [];
  const failures = [];
  for (const { line } of targets) {
    const work = (order.repairWorks || []).find((item) => item.quoteLineId === line.id) || null;
    if (work && work.completedAt && !reworkAllowed(order)) continue;
    const facts = noteFacts(order, line, work);
    const existing = byKey.get(`${WORK_ASSIST_STAGE}|${NOTE_KIND}|${line.id}|${aiJudgments.inputHashOf(facts)}`);
    // 自动起草遇到同一份事实已有草稿就不再调用 AI；单项重新起草只跳过已拍板的判断。
    if (existing && (!requestedId || existing.status !== 'pending')) continue;
    if (!requestedId && facts.note) continue;
    try {
      const result = await workAi.analyzeNote({
        order,
        line,
        work,
        payload: { note: work ? work.note : '', oldPartsStatus: work ? work.oldPartsStatus : '' }
      }, options);
      entries.push(noteEntry(line, facts, result.note, ai && ai.model));
    } catch (error) {
      // 单项起草失败不影响其他项目；自动起草整体失败时静默降级，手工填写不受影响。
      if (requestedId) throw error;
      failures.push({
        quoteLineId: line.id,
        lineName: facts.name,
        message: (error && error.message) || 'AI 起草失败，可继续手工填写'
      });
    }
  }
  let skipped = 0;
  if (entries.length) {
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    skipped = saved.skipped.length;
  }
  const view = buildView(order, await loadRows(db, orderId), new Map(), {
    drafted: entries.length,
    skipped,
    failures,
    message: failures.length && !entries.length ? failures[0].message : ''
  });
  return view;
}

function normalizeAttributionPhotos(order, input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) throw badRequest('请先上传需要归属的照片');
  if (list.length > MAX_PHOTOS) throw badRequest(`一次最多归属 ${MAX_PHOTOS} 张照片`);
  const seen = new Set();
  return list.map((entry) => {
    const url = String((entry && entry.url) || '');
    if (!storage.isManagedKey(url)) throw badRequest('有图片尚未上传成功，请等待上传后再归属');
    const clientId = cleanText(entry.clientId, 100);
    if (!clientId) throw badRequest('照片标识缺失，请重新上传');
    if (seen.has(clientId)) throw badRequest('照片标识重复，请刷新后重试');
    seen.add(clientId);
    const key = storage.keyFromUrl(url);
    storage.signDownloadUrl(key, order.storeId);
    return { clientId, url, key };
  });
}

async function assertAttributionUrls(photos, order, options = {}) {
  const findByUrl = options.findPhotoByUrl || prisma.photo.findFirst.bind(prisma);
  for (const photo of photos) {
    if ((order.photos || []).some((entry) => entry.url === photo.url)) {
      throw badRequest('该照片已保存到施工记录，不能重新归属');
    }
    const existing = await findByUrl({
      where: { url: photo.url, order: { storeId: order.storeId } },
      select: { id: true, orderId: true }
    });
    if (existing && existing.orderId !== order.id) {
      throw badRequest('不能使用其他维修单的图片，请重新上传');
    }
  }
}

const UNMATCHED_PHOTO_REASON = '画面不属于本单施工项目：可能是识别有误，也可能是超出施工范围的项目';
const UNCERTAIN_PHOTO_REASON = 'AI 未能确定这张照片对应的项目：可加入已有项目，或新建项目后按需增项报价';
const UNAVAILABLE_PHOTO_REASON = 'AI 暂时无法识别图片内容：可加入已有项目，或新建项目后按需增项报价';

function visionReady(vision) {
  return !!(vision && vision.enabled && vision.baseUrl);
}

// 调用方显式指定 visionConfig 时（含关闭）严格按指定配置；否则优先内部专用视觉服务，再复用已启用的助手视觉通道。
function attributionVision(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'visionConfig')) {
    return visionReady(options.visionConfig) ? options.visionConfig : null;
  }
  if (visionReady(config.workVision)) return config.workVision;
  if (visionReady(config.assistant)) return config.assistant;
  return null;
}

function buildAttributionPrompt(candidates, photos = []) {
  const lines = candidates.filter((candidate) => candidate.mutable).map((candidate) => {
    return `- quoteLineId=${candidate.quoteLineId}；项目=${candidate.lineName}；可用用途=${candidate.kinds.join(' / ')}`;
  }).join('\n');
  const roster = photos.map((photo, index) => `${index + 1}. photoId=${photo.clientId}`).join('\n');
  return [
    '你是维修门店内部施工留证归属助手。先看每张照片画面，用一句中文写清画面内容，再判断它是否属于本单已列出的施工项目。',
    '匹配已有项目时，只能使用下方列出的 quoteLineId 与用途，不得编造项目或改写项目名称，matched 填 true。',
    '画面内容不属于本单列出的任何项目时（可能是识别错误，也可能是超出本单施工范围的项目），matched 填 false，quoteLineId 与 evidenceKind 留空，并在 suggestedName 里用简短中文给出它对应的施工项目名称。',
    '用途含义：finish 完工效果；new_part 新件或配件身份；old_part 旧件；assembly 装配或修复过程；torque 螺栓复紧后的扭矩或标记（仅可用用途列出的项目）。施工前画面不单独归类，检查原图沿用预检记录。',
    '只评价可见画面，不判断维修质量、故障原因或安全性能，不猜测看不清的品牌、型号与数值；看不清或无法确认时把 confidence 填 low。',
    '必须覆盖输入中的每一张照片。每张图片前都标了 photoId，按顺序对应如下；photoId 必须原样返回，不要自行编号：',
    roster || '- 本批没有照片',
    '只输出 JSON：{"photos":[{"photoId":"原ID","description":"画面内容","matched":true,"quoteLineId":"项目ID","evidenceKind":"用途","suggestedName":"","confidence":"high|medium|low","reason":"依据"}]}',
    `本单已列出的项目与用途：\n${lines || '- 本单没有可施工的项目'}`
  ].join('\n');
}

function attributionResult(row, matched, extra) {
  return Object.assign({
    matched,
    description: row.description,
    suggestedName: row.suggestedName,
    quoteLineId: matched ? row.quoteLineId : '',
    lineName: matched ? row.lineName : '',
    evidenceKind: matched ? row.evidenceKind : '',
    kindLabel: matched ? row.kindLabel : '',
    confidence: row.confidence,
    reason: row.reason
  }, extra || {});
}

// 解析结果里的项目与用途必须来自本单可施工清单；范围外内容只接受模型明确标记的结果，编造或越界的一律丢弃。
function parseAttribution(content, batch, candidates) {
  const parsed = workAi.parseJson(content);
  const rows = parsed && Array.isArray(parsed.photos) ? parsed.photos : [];
  const byId = new Map(rows.map((row) => [String((row && row.photoId) || ''), row]));
  const byLine = new Map(candidates.map((candidate) => [candidate.quoteLineId, candidate]));
  const result = new Map();
  batch.forEach((photo, index) => {
    const raw = byId.get(photo.clientId)
      || byId.get(String(index + 1))
      || byId.get(`photo_${index + 1}`);
    if (!raw) return;
    const reason = cleanText(raw.reason, REASON_MAX);
    const description = cleanText(raw.description, DETAIL_MAX) || reason;
    if (!reason || !description) return;
    const confidence = ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'medium';
    const base = { description, reason, confidence, suggestedName: cleanText(raw.suggestedName, TITLE_MAX) };
    if (raw.matched === false || String(raw.matched).trim().toLowerCase() === 'false') {
      result.set(photo.clientId, attributionResult(base, false));
      return;
    }
    const candidate = byLine.get(cleanText(raw.quoteLineId, 80));
    const kind = cleanText(raw.evidenceKind, 30);
    if (candidate && candidate.mutable && candidate.kinds.includes(kind)) {
      result.set(photo.clientId, attributionResult(Object.assign({}, base, {
        suggestedName: '',
        quoteLineId: candidate.quoteLineId,
        lineName: candidate.lineName,
        evidenceKind: kind,
        kindLabel: photoKindLabel(kind)
      }), true));
      return;
    }
    if (raw.matched === undefined && base.suggestedName && !candidate) {
      result.set(photo.clientId, attributionResult(base, false));
    }
  });
  return result;
}

async function requestAttribution(photos, candidates, options = {}) {
  const vision = attributionVision(options);
  if (!vision) return { used: false, model: '', rows: new Map() };
  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const photo of photos) {
    try {
      const file = await reader(photo.key, { process: storage.AI_INPUT_PROCESS });
      loaded.push(Object.assign({}, photo, { buffer: file.buffer }));
    } catch (error) {
      // 读取失败的照片不发送给模型，由店员手工归入或新建项目。
    }
  }
  const rows = new Map();
  let answered = false;
  for (let index = 0; index < loaded.length; index += VISION_BATCH_SIZE) {
    const batch = loaded.slice(index, index + VISION_BATCH_SIZE);
    try {
      const content = await workAi.requestJson([
        { type: 'text', text: buildAttributionPrompt(candidates, batch) },
        ...batch.flatMap((photo) => [
          { type: 'text', text: `photoId=${photo.clientId}` },
          {
            type: 'image_url',
            image_url: {
              url: `data:${storage.contentTypeFor(photo.key)};base64,${photo.buffer.toString('base64')}`
            }
          }
        ])
      ], {
        ...options,
        config: vision,
        requireApiKey: false,
        maxTokens: 400 + batch.length * 260
      });
      answered = true;
      parseAttribution(content, batch, candidates).forEach((value, key) => rows.set(key, value));
    } catch (error) {
      // 单批失败不影响其他照片，失败的照片由店员手工归入或新建项目。
    }
  }
  return { used: answered, model: vision.model || '', rows };
}

// 照片自动归属：识别画面内容后给出「哪个项目、哪种用途」的建议；范围外内容提示店员新建项目，确认与报价仍由店员决定。
async function attributePhotos(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const photos = normalizeAttributionPhotos(order, payload && payload.photos);
  await assertAttributionUrls(photos, order, options);
  const page = pageState(payload);
  const candidates = buildCandidates(order, page);
  const refined = await requestAttribution(photos, candidates, options);
  const merged = photos.map((photo) => {
    const row = refined.rows.get(photo.clientId) || null;
    if (row && row.matched) {
      const proposal = {
        quoteLineId: row.quoteLineId,
        lineName: row.lineName,
        evidenceKind: row.evidenceKind,
        kindLabel: row.kindLabel,
        confidence: row.confidence,
        reason: row.reason
      };
      return {
        clientId: photo.clientId,
        url: photo.url,
        proposal,
        description: row.description,
        outOfScope: false,
        suggestedName: '',
        unassignedReason: '',
        reason: row.reason,
        confidence: row.confidence
      };
    }
    if (row) {
      return {
        clientId: photo.clientId,
        url: photo.url,
        proposal: null,
        description: row.description,
        outOfScope: true,
        suggestedName: row.suggestedName,
        unassignedReason: UNMATCHED_PHOTO_REASON,
        reason: row.reason,
        confidence: row.confidence
      };
    }
    return {
      clientId: photo.clientId,
      url: photo.url,
      proposal: null,
      description: '',
      outOfScope: false,
      suggestedName: '',
      unassignedReason: refined.used ? UNCERTAIN_PHOTO_REASON : UNAVAILABLE_PHOTO_REASON,
      reason: '',
      confidence: ''
    };
  });
  const entries = merged
    .filter((item) => item.proposal)
    .map((item) => photoEntry(item, candidates, refined.model));
  let skipped = 0;
  if (entries.length) {
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    skipped = saved.skipped.length;
  }
  const rows = await loadRows(db, orderId);
  const view = buildView(order, rows, page, { visionUsed: refined.used, skipped });
  const byClient = new Map(rows
    .filter((row) => row.kind === PHOTO_KIND)
    .map((row) => [row.targetKey, photoView(row)]));
  return Object.assign(view, {
    attributions: merged.map((item) => {
      const judgment = byClient.get(item.clientId) || null;
      return {
        clientId: item.clientId,
        url: item.url,
        proposal: item.proposal,
        description: item.description,
        outOfScope: item.outOfScope,
        suggestedName: item.suggestedName,
        unassignedReason: item.unassignedReason,
        judgmentId: judgment ? judgment.judgmentId : '',
        status: judgment ? judgment.status : '',
        statusLabel: judgment ? judgment.statusLabel : '',
        reason: judgment ? judgment.reason : item.reason,
        confidenceLabel: judgment ? judgment.confidenceLabel : (item.confidence ? confidenceLabel(item.confidence) : ''),
        requiresIndividualReview: judgment ? judgment.requiresIndividualReview : true,
        override: judgment ? judgment.override : null,
        decidedByName: judgment ? judgment.decidedByName : '',
        decisionNote: judgment ? judgment.decisionNote : ''
      };
    })
  });
}

function buildOverride(order, row, source) {
  if (row.kind === NOTE_KIND) {
    const note = cleanText(source.draftNote, NOTE_MAX);
    if (!note) throw badRequest('改判时请写明施工说明');
    return { note, label: cleanText(note, 60) };
  }
  if (row.kind === PHOTO_KIND) {
    const candidates = buildCandidates(order, new Map());
    const candidate = candidates.find((entry) => entry.quoteLineId === cleanText(source.quoteLineId, 80));
    if (!candidate || !candidate.mutable) throw badRequest('请选择本单可施工的项目');
    const kind = cleanText(source.evidenceKind, 30);
    if (!candidate.kinds.includes(kind)) throw badRequest('该项目不支持这种照片用途');
    return {
      quoteLineId: candidate.quoteLineId,
      lineName: candidate.lineName,
      evidenceKind: kind,
      kindLabel: photoKindLabel(kind),
      label: `${candidate.lineName} · ${photoKindLabel(kind)}`
    };
  }
  throw badRequest('留证缺口提醒只能确认或否决');
}

// 确认、否决、改判：只改判断状态并留痕；照片与说明仍由店员保存后才写入业务数据。
async function decideAssist(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (!isAssistKind(row.kind)) throw badRequest('这条判断不属于施工留证');
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject', 'override'].includes(action)) throw badRequest('请选择确认、否决或改判');
  const override = action === 'override' ? buildOverride(order, row, source) : null;
  const judgment = await aiJudgments.decideJudgment(orderId, judgmentId, {
    action: action === 'accept' ? 'accept' : 'reject',
    note: cleanText(source.note, 300),
    override
  }, auth, options);
  return {
    judgment,
    assist: buildView(order, await loadRows(db, orderId), new Map(), {})
  };
}

module.exports = {
  pageState,
  buildCandidates,
  detectGaps,
  gapEntry,
  noteFacts,
  noteEntry,
  photoEntry,
  attributionVision,
  buildAttributionPrompt,
  parseAttribution,
  buildView,
  getAssist,
  scanAssist,
  draftNotes,
  attributePhotos,
  decideAssist
};
