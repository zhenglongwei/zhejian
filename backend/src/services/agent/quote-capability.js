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
const { isInspectionQuoteName, inspectionQuoteLineError } = require('../../../../constants/quote-draft');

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
  const qty = Math.max(1, Math.round(Number(line.qty) || 1));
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
    priceYuan: Number(yuan(line.price)),
    subtotalYuan: Number(yuan(line.price * line.qty)),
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
    photoId: line.evidence.photoId,
    photoUrl: line.evidence.photoUrl || '',
    photoCaption: line.evidence.photoCaption || ''
  };
}

function totalCentsOf(lines) {
  return (lines || []).reduce((sum, line) => sum + line.qty * line.price, 0);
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
      priceYuan: Number(yuan(line.priceCents)),
      feeTerms: line.feeTerms || '',
      decision: lineDecision(line, quote),
      decisionNote: line.decisionNote || '',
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
      authorizationId: part.diagnosticAuthorizationId || ''
    } : null,
    count: part.lines.length,
    totalYuan: Number(yuan(total)),
    lines: part.lines.map(lineView)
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
    .filter((item) => item.result === 'abnormal')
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
  return {
    orderId,
    plate: order.plateNumber || '',
    precheckCompleted: !!order.precheckCompletedAt,
    precheckReportPublished: (order.precheckReports || []).length > 0,
    defaultKind: activeKind,
    mainLocked,
    mainQuote: quoteBrief(main, order),
    supplements: supplements.slice(-4).map((quote) => quoteBrief(quote, order)),
    abnormalItems: abnormal,
    confirmedAuthorizations,
    drafts: {
      main: draftView(stored.data, 'main', activeKind),
      supplement: draftView(stored.data, 'supplement', activeKind)
    },
    draftRevision: stored.revision,
    hint: activeKind === 'supplement'
      ? '主报价已确认：新增项目走补充报价（kind=supplement），生成前必须有增项原因并至少一项关联已确认照片（工单已有照片传 photoId，本轮对话新上传的照片传 photoUrl + photoCaption）；补充报价不能新增深度诊断/拆检费。生成报价单后还没发给车主，需店员在页面分享；车主逐项决定看 mainQuote.lines[].decision、decisionSummary，已同意金额看 agreedTotalYuan，不能只看 status=confirmed 就当全部同意。'
      : '主报价未确认：编辑主报价草稿；主报价为检测报价单，需要深度诊断/拆检费时用 set_detection_fee 填写理由/范围/方法、金额与约定（已有车主已确认的拆检授权时可传 authorizationId 关联），排在第一行；生成报价单需店员确认，生成后还没发给车主，需店员在页面分享。未关联已确认授权的拆检费车主可选择同意、暂缓或不做；读取车主确认结果以 mainQuote.lines[].decision、decisionSummary、agreedTotalYuan 为准，不能只看 status=confirmed 就当作每项都同意。'
  };
}

async function commitDraft(resolved, orderId, auth, data, label, options) {
  const saved = await resolved.draftStore.saveDraft({ db: resolved.db }, {
    orderId,
    storeId: auth.storeId,
    node: 'quote',
    data,
    label,
    auth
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
    qty: args.qty !== undefined ? Math.round(Number(args.qty)) : (src.qty || 1),
    price: args.priceYuan !== undefined ? priceCentsOf(args.priceYuan, '价格') : (src.price || 0),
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
  if (!Number.isFinite(next.qty) || next.qty <= 0 || !Number.isInteger(next.qty)) {
    throw badRequest(`「${next.name}」的数量必须是正整数`);
  }
  if (!['service', 'parts'].includes(next.supplyType)) {
    throw badRequest(`「${next.name}」的供应方式只能是 service（服务）或 parts（配件）`);
  }
  if (!['', 'store', 'customer', 'other'].includes(next.partSource)) {
    throw badRequest(`「${next.name}」的配件来源只能是 store/customer/other 或留空`);
  }
  if (!next.price || next.price <= 0) throw badRequest(`「${next.name}」需要大于 0 的价格`);
  const hasSplit = [next.partsFee, next.laborFee, next.otherFee].some((value) => value !== null && value !== undefined);
  if (hasSplit) {
    const parts = next.partsFee ?? 0;
    const labor = next.laborFee ?? 0;
    const other = next.otherFee ?? 0;
    const lineTotal = next.qty * next.price;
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
    receipt: `报价草稿已加入 ${additions.length} 项，草稿共 ${part.lines.length} 项、合计 ${yuan(total)} 元`,
    data: Object.assign({ kind, revision: saved.revision }, draftView(stored.data, kind, kind)),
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
    throw badRequest('增项报价不能新增深度诊断/拆检费；该费用只能列入主报价');
  }
  const authorizationId = cleanText(args.authorizationId, 80);
  let price;
  let feeTerms;
  let note;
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
      throw badRequest('拆检授权金额不正确，无法生成深度诊断/拆检费');
    }
    feeTerms = cleanText(authorization.feeTerms, 80);
    if (!feeTerms) {
      throw badRequest('拆检授权缺少费用约定，无法生成深度诊断/拆检费');
    }
    note = cleanText(args.note, 500) || cleanText(authorization.scopeReason, 500);
  } else {
    price = priceCentsOf(args.priceYuan, '深度诊断/拆检费金额');
    feeTerms = cleanText(args.feeTerms, 80);
    if (!feeTerms) {
      throw badRequest('请填写深度诊断/拆检费的收取约定（feeTerms，不超过 80 字）');
    }
    note = cleanText(args.note, 500);
    if (!note) {
      throw badRequest('请填写深度诊断/拆检的理由、范围与方法（note）');
    }
  }
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  const prior = part.lines.find((line) => line.kind === 'inspection') || null;
  const inspectionLine = {
    id: (prior && prior.id) || 'dl_inspection_fee',
    kind: 'inspection',
    name: '深度诊断/拆检费',
    qty: 1,
    price,
    feeTerms,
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
  return {
    ok: true,
    receipt: authorizationId
      ? `已将深度诊断/拆检费加入报价草稿：${yuan(price)} 元（按车主已确认的拆检授权关联：${feeTerms}）；草稿合计 ${yuan(total)} 元`
      : `已将深度诊断/拆检费加入报价草稿：${yuan(price)} 元（约定：${feeTerms}）；草稿合计 ${yuan(total)} 元`,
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
    receipt: `已修改「${next.name}」：数量 ${next.qty}、单价 ${yuan(next.price)} 元；草稿合计 ${yuan(total)} 元`,
    data: Object.assign({ kind, revision: saved.revision }, draftView(stored.data, kind, kind)),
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
    price: line.price,
    feeTerms: '',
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

async function issueQuote(orderId, input, auth, services) {
  const args = input || {};
  const resolved = servicesOf(services);
  const order = await loadOrderOrThrow(orderId, auth, resolved);
  const kind = resolveKind(order, args.kind);
  assertKindWritable(order, kind);
  const stored = await readDraftData(resolved, orderId, auth);
  const part = draftPart(stored.data, kind);
  if (!part.lines.length) {
    throw badRequest('报价草稿里还没有项目，请先添加报价项目再发出');
  }
  const changeReason = args.changeReason !== undefined
    ? cleanText(args.changeReason, 500)
    : part.changeReason;
  const inspectionLine = part.lines.find((line) => line.kind === 'inspection') || null;
  if (inspectionLine && kind === 'supplement') {
    throw badRequest('增项报价不能新增深度诊断/拆检费；该费用须在主报价施工前单独取得授权');
  }
  if (kind === 'supplement' && changeReason.length < 2) {
    throw badRequest('补充报价需要填写增项原因（至少 2 个字），便于车主核对');
  }
  if (kind === 'supplement' && !part.lines.some((line) => line.evidence.photoId)) {
    throw badRequest('补充报价请至少关联一张已确认说明的检测或施工照片（工单已有照片传 photoId，本轮对话上传的照片传 photoUrl 和 photoCaption）');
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
  const updated = await resolved.quoteService.saveAndIssue(orderId, issuePayload, auth);
  await resolved.draftStore.clearDraft({ db: resolved.db }, {
    orderId,
    storeId: auth.storeId,
    node: 'quote'
  });
  const issued = (updated && updated.quotes ? updated.quotes : [])
    .filter((quote) => (quote.kind || 'main') === kind && quote.status === 'sent')
    .slice(-1)[0] || null;
  const totalCents = totalCentsOf(part.lines);
  const title = kind === 'supplement' ? '补充报价' : '检测报价单';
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
      ownerLink
    },
    cues: [
      { type: 'newQuote', stage: 'quote', kind },
      { type: 'refresh', stage: 'quote' }
    ]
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
  issueQuote,
  findLineIndex
};
