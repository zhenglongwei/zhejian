// 拆检：与预检同一份检测清单里的拆检项，独立授权、独立结果、独立报告段。
// AI 只出清单草稿（以预检异常项为主、车型常见故障为补充），店员逐项拍板；
// 车主确认授权之前不能拆、不能记录任何拆检结果；拆检中扩大范围必须重新发起授权。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const aiJudgments = require('./ai-judgment-service');
const storage = require('./storage-service');
const { recordAudit } = require('./audit-service');
const { loadOrder } = require('./order-service');
const teardown = require('../domain/teardown');
const basisRules = require('../domain/teardown-basis');
const { assertSoftBasisGate } = require('./soft-basis-gate');
const { committedPhotos, pendingPhotos, isPendingPhoto } = require('../domain/photo-pending');
const { authorizationView } = require('../domain/diagnostic-authorization');
const { lineDecision } = require('../domain/owner-decisions');
const { confirmedRepairLines } = require('../domain/evidence');
const {
  confidenceLabel,
  riskLabel,
  decisionStatusLabel,
  requiresIndividualReview,
  isOverridden
} = require('../../../constants/ai-judgment');
const {
  TEARDOWN_STAGE,
  TEARDOWN_KIND_PART,
  TEARDOWN_KINDS,
  MAX_TEARDOWN_PARTS,
  PART_MAX,
  REASON_MAX,
  INSPECT_TARGET_MAX,
  FINDING_MAX,
  SOURCE_ITEM_MAX,
  isTeardownSource,
  teardownSourceLabel
} = require('../../../constants/teardown');

function client(options) {
  return (options && options.client) || prisma;
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeConfidence(value) {
  const confidence = cleanText(value, 10);
  return ['high', 'medium', 'low'].includes(confidence) ? confidence : 'medium';
}

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (parseError) {
      return null;
    }
  }
}

function ensureActive(order) {
  if (order.cancelledAt) throw conflict('工单已结束，不能继续拆检');
  if (order.deliveredAt) throw conflict('工单已交车，不能继续拆检');
}

function actorNameOf(auth) {
  return auth.actorName || auth.name || '门店员工';
}

function disassemblyAuthorizations(order) {
  return (order.diagnosticAuthorizations || []).filter((item) => item.kind === 'disassembly');
}

function displayPhotos(order) {
  return committedPhotos(order.photos).map((photo) => Object.assign({}, photo, {
    displayUrl: storage.displayUrl(photo.url, order.storeId)
  }));
}

function abnormalItemsOf(order) {
  return (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      name: item.name,
      bodyPart: item.bodyPart || '',
      note: item.note || '',
      handling: item.handling || ''
    }));
}

// 拆检清单推导依据：预检异常项为主，车型常见故障为补充。
function planFacts(order) {
  const vehicle = order.vehicle || {};
  return {
    demand: cleanText(order.ownerRequest, 300),
    symptomCondition: cleanText(order.symptomCondition, 300),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    modelYear: cleanText(vehicle.modelYear, 20),
    mileage: Number(order.intakeMileage) || 0,
    abnormal: abnormalItemsOf(order).map((item) => ({
      name: cleanText(item.name, 100),
      bodyPart: cleanText(item.bodyPart, 120),
      note: cleanText(item.note, 300)
    }))
  };
}

function buildPrompt(facts) {
  const abnormalText = facts.abnormal.length
    ? facts.abnormal.map((item) => `- ${item.name}${item.bodyPart ? `（${item.bodyPart}）` : ''}${item.note ? `：${item.note}` : ''}`).join('\n')
    : '- 预检未记录异常项';
  return [
    '你是汽车维修门店的拆检方案助手。预检已经完成，请推导本次需要拆检的部位清单。',
    '规则：',
    '1. 先排除合理的不拆检选项：优先写清已有检查能说明什么、还有什么具体疑点看不到；不能把换件自带拆装工序内能看的东西包装成独立拆检。',
    '2. 以预检异常项为主：每个部位写清未明疑点（为什么查）、拆完看什么，并给出非拆检依据 doubt。',
    '3. 车型常见故障只作补充：只有预检疑点不足以解释车主诉求时才补充，并写明依据。',
    '4. 你不判断拆检结果，不预填正常或异常，不定价，不下安全结论，也不替车主做决定。',
    `5. 最多 ${MAX_TEARDOWN_PARTS} 个部位，部位不能同义重复；没有需要拆检的部位就返回空数组。`,
    '只输出 JSON：{"parts":[{"part":"部位","why":"具体未明疑点","lookFor":"拆完看什么","doubt":"不拆检无法确认的具体疑点",'
      + '"source":"precheck|vehicle","sourceItemName":"依据的预检异常项名称","basis":"判断依据","confidence":"high|medium|low"}]}',
    `车主诉求：${facts.demand || '未填写'}`,
    `故障出现时间与条件：${facts.symptomCondition || '未填写'}`,
    `车辆：${[facts.brand, facts.model, facts.modelYear].filter(Boolean).join(' ') || '未填写'}；进店里程：${facts.mileage} 公里`,
    `预检异常项：\n${abnormalText}`
  ].filter(Boolean).join('\n');
}

function matchesAbnormalName(sourceItemName, abnormal) {
  const name = cleanText(sourceItemName, SOURCE_ITEM_MAX);
  if (!name) return '';
  const hit = abnormal.find((item) => item.name === name || item.name.includes(name) || name.includes(item.name));
  return hit ? hit.name : '';
}

// 解析 AI 草稿：缺部位、缺为什么必须拆、缺拆完看什么或缺依据的行直接丢弃；
// 声称依据预检异常项却对不上号的行同样丢弃，不把编造的依据写进清单。
function parsePlan(content, facts) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, 'AI 拆检清单无法解析，可手工登记拆检部位', 'AI_INVALID_RESPONSE');
  }
  const parts = [];
  const undecided = [];
  const seen = new Set();
  (Array.isArray(parsed.parts) ? parsed.parts : []).forEach((row) => {
    if (parts.length >= MAX_TEARDOWN_PARTS) return;
    const part = cleanText(row && row.part, PART_MAX);
    const reason = cleanText(row && row.why, REASON_MAX);
    const inspectTarget = cleanText(row && row.lookFor, INSPECT_TARGET_MAX);
    const basis = cleanText(row && row.basis, REASON_MAX);
    if (part.length < 2 || !reason || !inspectTarget || !basis) {
      if (part) undecided.push(part);
      return;
    }
    const key = `${basisRules.canonicalPartKey(part)}|${basisRules.normalizeSide(part)}`;
    if (seen.has(part) || seen.has(key)) return;
    const sourceItemName = matchesAbnormalName(row && row.sourceItemName, facts.abnormal);
    const requestedSource = cleanText(row && row.source, 20);
    let source = requestedSource === 'vehicle' ? 'vehicle' : 'precheck';
    if (source === 'precheck' && !sourceItemName) {
      // 没有预检依据就不能算预检异常项推导；按补充项处理时必须写明车型依据。
      if (requestedSource === 'precheck') {
        undecided.push(part);
        return;
      }
      source = 'vehicle';
    }
    seen.add(part);
    seen.add(key);
    parts.push({
      part,
      reason,
      inspectTarget,
      source,
      sourceItemName: source === 'precheck' ? sourceItemName : '',
      basis,
      confidence: normalizeConfidence(row && row.confidence)
    });
  });
  return { parts, undecided };
}

async function requestPlan(facts, options = {}) {
  const ai = options.aiConfig || config.precheckAi;
  if (!ai || ai.enabled === false || !ai.baseUrl || !ai.apiKey) {
    throw new HttpError(503, 'AI 拆检清单尚未配置，可手工登记拆检部位', 'AI_NOT_CONFIGURED');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ai.timeoutMs || 30000);
  try {
    const response = await fetchImpl(`${ai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`
      },
      body: JSON.stringify({
        model: ai.model,
        temperature: 0,
        enable_thinking: false,
        max_tokens: 1600,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '只输出合法 JSON，不输出 Markdown。' },
          { role: 'user', content: buildPrompt(facts) }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new HttpError(502, 'AI 拆检清单暂时不可用，可手工登记拆检部位', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 拆检清单超时，可手工登记拆检部位', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 拆检清单暂时不可用，可手工登记拆检部位', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function loadRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, stage: TEARDOWN_STAGE, kind: { in: TEARDOWN_KINDS } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 只取最近一次草稿：预检事实变了就是新的一版。
function latestRows(rows) {
  const list = (rows || []).filter((row) => row && row.inputHash);
  if (!list.length) return [];
  const latestHash = list[list.length - 1].inputHash;
  return list.filter((row) => row.inputHash === latestHash);
}

function judgmentView(row) {
  const payload = row.payload || {};
  return {
    judgmentId: row.id,
    part: payload.part || '',
    reason: payload.reason || '',
    inspectTarget: payload.inspectTarget || '',
    source: payload.source || 'precheck',
    sourceLabel: teardownSourceLabel(payload.source || 'precheck'),
    sourceItemName: payload.sourceItemName || '',
    basis: row.reason || '',
    confidence: row.confidence || '',
    confidenceLabel: confidenceLabel(row.confidence),
    // 拆检范围直接决定车主被授权的内容，按涉及价格处理：必须逐项过目，不能批量确认。
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk),
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    overridden: isOverridden(row),
    override: row.override || null,
    decidedByName: row.decidedByName || '',
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : '',
    decisionNote: row.decisionNote || ''
  };
}

const STEP_LABELS = ['预检', '授权', '拆检', '报告'];

function teardownResultLabelSafe(result) {
  if (result === 'normal') return '正常';
  if (result === 'abnormal') return '异常';
  return result || '未检查';
}

function buildView(order, rows, options = {}) {
  const items = order.teardownItems || [];
  const authorizations = disassemblyAuthorizations(order);
  const photos = options.signedPhotos === false ? committedPhotos(order.photos) : displayPhotos(order);
  const lockedItemIds = teardown.lockedBySentQuoteIds(order);
  const rawById = new Map(items.map((item) => [item.id, item]));
  const itemViews = items.map((item) => {
    const view = teardown.itemView(item, authorizations, {
      photos,
      signedPhotos: options.signedPhotos !== false,
      lockedItemIds
    });
    const raw = rawById.get(item.id) || item;
    return Object.assign(view, {
      partKey: raw.partKey || basisRules.canonicalPartKey(item.part),
      side: raw.side !== undefined ? raw.side : basisRules.normalizeSide(item.part),
      nonTeardownBasis: raw.nonTeardownBasis || null,
      basisNeedsConfirm: !item.authorizationId && basisRules.unconfirmedBasisWarnings([raw], order.inspectionItems || []).length > 0
    });
  });
  // 拆检页执行视图专用：车主明确同意的拆检项（多份已确认报价同意拆检范围并集 + 已确认授权部位 + 已留证部位）
  // 与未绑定授权的候选池分开下发，候选池供“发起授权/选进报价”使用，不与已同意拆检项混排。
  const confirmedQuoteItemIds = teardown.confirmedQuoteAgreedItemIds(order);
  const agreedIdSet = new Set(teardown.ownerAgreedTeardownItems(order).map((item) => item.id));
  const agreedItems = itemViews
    .filter((view) => agreedIdSet.has(view.id))
    .map((view) => {
      const inConfirmedQuote = confirmedQuoteItemIds.has(String(view.id));
      const authorizationStatusLabel = view.authorizationStatus === 'confirmed'
        ? '车主已同意'
        : (view.authorizationStatus === 'pending' ? '待车主确认' : (inConfirmedQuote ? '车主已同意（报价）' : '未授权'));
      return Object.assign({}, view, { inConfirmedQuote, authorizationStatusLabel });
    });
  const staleCandidateIds = new Set(teardown.staleUnboundTeardownItemIds(order));
  const candidateItems = itemViews.filter((view) => !view.authorizationId && !staleCandidateIds.has(view.id));
  const unbound = teardown.unboundItems(items);
  const authorized = teardown.authorizedItems(items, authorizations);
  const pending = teardown.pendingItems(items, authorizations);
  const missing = teardown.missingResultItems(items, authorizations);
  const reports = order.teardownReports || [];
  const latest = reports[0] || null;
  // 工单交车归档或取消后才只读；竣工核验通过、结算等中间阶段仍可补登记拆检部位并发起授权。
  const finished = !!(order.deliveredAt || order.cancelledAt);
  const precheckCompleted = !!order.precheckCompletedAt;
  const quoteAuthorized = authorizations.some((authorization) => authorization.status === 'confirmed'
    && items.some((item) => item.authorizationId === authorization.id));
  // 拆检项已并入同一份检测清单：清单里有部位或预检已完成即可进入授权；车主确认授权之后才能拆、才能记录结果。
  // 报价确认视同授权时授权一步已完成，登记部位后直接记录结果。
  const step = authorized.length ? (missing.length ? 2 : 3)
    : (quoteAuthorized ? (precheckCompleted ? 2 : 0) : (items.length || precheckCompleted ? 1 : 0));

  return {
    orderId: order.id,
    plate: order.plateNumber || '',
    vehicle: `${order.vehicle?.brand || ''} ${order.vehicle?.model || ''}`.trim(),
    finished,
    precheckCompleted,
    step,
    stepLabel: STEP_LABELS[step],
    steps: STEP_LABELS.map((label, index) => ({ label, done: index < step, current: index === step })),
    canDraft: !finished && precheckCompleted,
    canEditItems: !finished,
    canAuthorize: !finished && candidateItems.length > 0,
    quoteAuthorized,
    canRecord: !finished && authorized.length > 0,
    canPublish: !finished && authorized.length > 0 && missing.length === 0,
    // 拆检全部记完后的下一步分流：有异常去补充报价；未见异常且已有施工项目直接去施工，否则去报价页新增项目重新报价。
    allResultsRecorded: authorized.length > 0 && missing.length === 0,
    hasAbnormalResult: items.some((item) => item.result === 'abnormal'),
    hasConfirmedRepairItems: confirmedRepairLines(order).length > 0,
    abnormalItems: abnormalItemsOf(order),
    items: itemViews,
    agreedItems,
    candidateItems,
    inspectionChecks: (order.inspectionItems || []).map((item) => ({
      id: item.id,
      name: item.name || '',
      result: item.result || '',
      resultLabel: teardownResultLabelSafe(item.result),
      note: String(item.note || '').slice(0, 120)
    })),
    pendingPhotos: pendingPhotos(order.photos)
      .filter((photo) => (photo.stage || 'teardown') === 'teardown')
      .map((photo) => ({
        id: photo.id,
        url: photo.url,
        previewUrl: storage.displayUrl(photo.url, order.storeId),
        caption: photo.caption || '',
        bodyPart: photo.bodyPart || '',
        pendingRef: photo.pendingRef || ''
      })),
    counts: {
      total: items.length,
      unbound: unbound.length,
      authorized: authorized.length,
      pending: pending.length,
      missingResult: missing.length
    },
    missingResultParts: missing.map((item) => item.part),
    authorizations: authorizations.map((authorization) => Object.assign(authorizationView(authorization), {
      parts: teardown.itemsOfAuthorization(items, authorization.id).map((item) => item.part)
    })),
    judgments: latestRows(rows).map(judgmentView),
    reports: reports.map((report) => ({
      id: report.id,
      version: report.version,
      publishedAt: report.publishedAt,
      publishedByName: report.publishedByName || '',
      summary: report.summary || null
    })),
    latestReport: latest
      ? { id: latest.id, version: latest.version, publishedAt: latest.publishedAt, summary: latest.summary || null }
      : null
  };
}

function linkedQuoteInspectionLine(order, authorizationId) {
  for (const quote of (order && order.quotes) || []) {
    if (!quote) continue;
    const line = (quote.lines || []).find((entry) => entry && entry.kind === 'inspection');
    if (!line) continue;
    const linked = quote.diagnosticAuthorizationId === authorizationId
      || (line.authorizationSnapshot && line.authorizationSnapshot.id === authorizationId);
    if (linked) return { quote, line };
  }
  return null;
}

// 已确认的拆检授权如果没有任何绑定部位（报价里没勾选具体部位，或旧版本丢了范围说明），
// 读取拆检页时按报价说明幂等补建拆检项，避免“车主已同意却没有任何可记录部位”。
async function ensureConfirmedScopeItems(db, order) {
  if (!db || !db.teardownItem || typeof db.teardownItem.create !== 'function') return order;
  const authorizations = disassemblyAuthorizations(order).filter((auth) => auth.status === 'confirmed');
  if (!authorizations.length) return order;
  const bound = new Set((order.teardownItems || []).map((item) => item && item.authorizationId).filter(Boolean));
  const missing = authorizations.filter((auth) => !bound.has(auth.id));
  if (!missing.length) return order;
  const taken = new Set((order.teardownItems || []).map((item) => item && item.part));
  let maxSort = Math.max(-1, ...(order.teardownItems || []).map((item) => Number(item.sortOrder) || 0));
  const createdItems = [];
  for (const auth of missing) {
    const linked = linkedQuoteInspectionLine(order, auth.id);
    // 关联报价还没确认或车主没同意拆检费：不算已授权范围，不补建。
    if (linked && (linked.quote.status !== 'confirmed' || lineDecision(linked.line, linked.quote) !== 'agree')) continue;
    const draft = linked ? teardown.scopeItemDraftFromQuote(linked.line) : teardown.scopeItemDraftFromAuthorization(auth);
    let part = draft.part;
    let seq = 2;
    while (taken.has(part)) {
      part = `${draft.part}（${seq}）`.slice(0, 60);
      seq += 1;
    }
    taken.add(part);
    const data = {
      id: `ti_${crypto.randomUUID()}`,
      orderId: order.id,
      authorizationId: auth.id,
      part,
      partKey: basisRules.canonicalPartKey(part),
      side: basisRules.normalizeSide(part),
      reason: draft.reason,
      inspectTarget: draft.inspectTarget,
      source: draft.source,
      sourceItemName: draft.sourceItemName,
      result: '',
      finding: '',
      photoId: '',
      sortOrder: ++maxSort
    };
    const saved = await db.teardownItem.create({ data });
    createdItems.push(Object.assign({}, data, saved || {}));
  }
  if (createdItems.length) {
    const existing = order.teardownItems || [];
    const existingIds = new Set(existing.map((item) => item && item.id));
    order.teardownItems = existing.concat(createdItems.filter((item) => !existingIds.has(item.id)));
  }
  return order;
}

async function getTeardown(orderId, auth, options = {}) {
  const db = client(options);
  let order = await loadOrder(orderId, auth.storeId, db);
  order = await ensureConfirmedScopeItems(db, order);
  return buildView(order, await loadRows(db, orderId));
}

async function draftPlan(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  ensureActive(order);
  if (!order.precheckCompletedAt) {
    throw conflict('AI 拆检草稿以预检异常项为依据，请先完成预检', 'TEARDOWN_PRECHECK_REQUIRED');
  }
  const facts = planFacts(order);
  const existing = await loadRows(db, orderId);
  const inputHash = aiJudgments.inputHashOf(facts);
  // 同一份预检事实已有草稿时直接复用；店员明确要求重来才重新生成。
  if (!(payload && payload.force) && existing.some((row) => row.inputHash === inputHash)) {
    return Object.assign(buildView(order, existing), { reused: true, undecided: [] });
  }

  const content = await requestPlan(facts, options);
  const plan = parsePlan(content, facts);
  if (!plan.parts.length) {
    return Object.assign(buildView(order, existing), {
      reused: false,
      empty: true,
      undecided: plan.undecided,
      message: 'AI 没有给出需要拆检的部位；如需拆检请手工登记'
    });
  }
  const ai = options.aiConfig || config.precheckAi;
  const entries = plan.parts.map((part) => ({
    stage: TEARDOWN_STAGE,
    kind: TEARDOWN_KIND_PART,
    targetKey: part.part,
    input: facts,
    payload: {
      part: part.part,
      reason: part.reason,
      inspectTarget: part.inspectTarget,
      source: part.source,
      sourceItemName: part.sourceItemName
    },
    reason: part.basis,
    confidence: part.confidence,
    risk: 'price',
    model: ai && ai.model ? ai.model : ''
  }));
  const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
  const view = buildView(order, await loadRows(db, orderId));
  return Object.assign(view, { reused: false, undecided: plan.undecided, skipped: saved.skipped.length });
}

async function ensureItem(db, orderId, draft) {
  const part = cleanText(draft.part, PART_MAX);
  if (!part) return null;
  const existing = await db.teardownItem.findFirst({ where: { orderId, part }, select: { id: true } });
  if (existing) return existing;
  const maxSort = await db.teardownItem.aggregate({ _max: { sortOrder: true }, where: { orderId } });
  return db.teardownItem.create({
    data: {
      id: `ti_${crypto.randomUUID()}`,
      orderId,
      part,
      partKey: basisRules.canonicalPartKey(part),
      side: basisRules.normalizeSide(part),
      reason: cleanText(draft.reason, REASON_MAX),
      inspectTarget: cleanText(draft.inspectTarget, INSPECT_TARGET_MAX),
      nonTeardownBasis: draft.nonTeardownBasis || undefined,
      source: isTeardownSource(draft.source) ? draft.source : 'manual',
      sourceItemName: cleanText(draft.sourceItemName, SOURCE_ITEM_MAX),
      sortOrder: (maxSort._max.sortOrder === null || maxSort._max.sortOrder === undefined ? -1 : maxSort._max.sortOrder) + 1
    }
  });
}

async function decidePlanItem(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  ensureActive(order);
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (row.stage !== TEARDOWN_STAGE || !TEARDOWN_KINDS.includes(row.kind)) {
    throw badRequest('这条判断不属于拆检清单草稿');
  }
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject', 'override'].includes(action)) throw badRequest('请选择确认、否决或改判');
  let override = null;
  if (action === 'override') {
    override = {
      part: cleanText(source.part, PART_MAX),
      reason: cleanText(source.reason, REASON_MAX),
      inspectTarget: cleanText(source.inspectTarget, INSPECT_TARGET_MAX),
      source: 'manual'
    };
    override.label = override.part;
    if (!override.part || !override.reason || !override.inspectTarget) {
      throw badRequest('改判时请写明部位、为什么必须拆和拆完看什么');
    }
  }
  const judgment = await aiJudgments.decideJudgment(orderId, judgmentId, {
    action: action === 'accept' ? 'accept' : 'reject',
    note: cleanText(source.note, 300),
    override
  }, auth, options);
  if (action !== 'reject') {
    const draft = action === 'override' ? override : (row.payload || {});
    await ensureItem(db, orderId, {
      part: draft.part,
      reason: draft.reason,
      inspectTarget: draft.inspectTarget,
      source: action === 'override' ? 'manual' : (draft.source || 'precheck'),
      sourceItemName: action === 'override' ? '' : draft.sourceItemName,
      nonTeardownBasis: draft.nonTeardownBasis || (draft.reason ? { doubt: draft.reason, checks: [] } : undefined)
    });
  }
  return { judgment, teardown: await getTeardown(orderId, auth, options) };
}

async function saveItems(orderId, payload, auth, options = {}) {
  const db = client(options);
  await db.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    const source = payload || {};
    const items = order.teardownItems || [];
    const byId = new Map(items.map((item) => [item.id, item]));
    const inspectionItems = order.inspectionItems || [];
    const incoming = Array.isArray(source.items) ? source.items : [];
    const removeIds = Array.isArray(source.removeIds) ? source.removeIds.map((id) => cleanText(id, 191)).filter(Boolean) : [];
    const lockedItemIds = teardown.lockedBySentQuoteIds(order);
    const removed = new Set();

    for (const id of removeIds) {
      const item = byId.get(id);
      if (!item) throw notFound('拆检清单项不存在');
      if (item.authorizationId) {
        throw conflict(`「${item.part}」已随拆检授权发给车主，不能删除；范围有变请重新发起授权`);
      }
      if (lockedItemIds.has(item.id)) {
        throw conflict(`「${item.part}」已列入待车主确认的报价范围，请先撤回或作废该报价再修改`, 'SNAPSHOT_ITEM_LOCKED');
      }
      await tx.teardownItem.delete({ where: { id: item.id } });
      removed.add(item.id);
    }

    // 报价历史残留候选（未绑授权、无结果、无照片且未被有效报价引用、早于最近报价发出）不再展示为候选，
    // 其存量行保留不删，也不参与下方同名/重叠查重，避免隐藏残留阻挡重新登记同名部位。
    const staleIds = new Set(teardown.staleUnboundTeardownItemIds(order));
    const remaining = items.filter((item) => !removed.has(item.id) && !staleIds.has(item.id));
    const takenParts = new Set(remaining.map((item) => item.part));
    const canonicalKeys = new Set(remaining.map((item) => `${item.partKey || basisRules.canonicalPartKey(item.part)}|${item.side !== undefined ? item.side : basisRules.normalizeSide(item.part)}`));
    for (const entry of incoming) {
      const data = {
        part: cleanText(entry.part, PART_MAX),
        reason: cleanText(entry.reason, REASON_MAX),
        inspectTarget: cleanText(entry.inspectTarget, INSPECT_TARGET_MAX),
        source: isTeardownSource(entry.source) ? entry.source : 'manual',
        sourceItemName: cleanText(entry.sourceItemName, SOURCE_ITEM_MAX),
        partKey: basisRules.canonicalPartKey(entry.part),
        side: basisRules.normalizeSide(entry.part, entry.side)
      };
      teardown.assertItemComplete(data);
      const key = `${data.partKey}|${data.side}`;
      let basis = entry.nonTeardownBasis
        ? basisRules.validateBasisHard(entry.nonTeardownBasis, inspectionItems, data.reason)
        : null;

      if (entry.id) {
        const item = byId.get(entry.id);
        if (!item || removed.has(item.id)) throw notFound('拆检清单项不存在');
        if (item.authorizationId) {
          throw conflict(`「${item.part}」已随拆检授权发给车主，不能修改；范围有变请重新发起授权`);
        }
        const textChanged = item.part !== data.part || item.reason !== data.reason || item.inspectTarget !== data.inspectTarget;
        if (lockedItemIds.has(item.id) && textChanged) {
          throw conflict(`「${item.part}」已列入待车主确认的报价范围，请先撤回或作废该报价再修改`, 'SNAPSHOT_ITEM_LOCKED');
        }
        const oldKey = `${item.partKey || basisRules.canonicalPartKey(item.part)}|${item.side !== undefined ? item.side : basisRules.normalizeSide(item.part)}`;
        takenParts.delete(item.part);
        canonicalKeys.delete(oldKey);
        if (takenParts.has(data.part) || (data.side && canonicalKeys.has(key))) {
          throw badRequest(`「${data.part}」已在拆检清单里或与已有部位重叠`);
        }
        takenParts.add(data.part);
        canonicalKeys.add(key);
        if (!basis && item.nonTeardownBasis) {
          basis = basisRules.validateBasisHard(item.nonTeardownBasis, inspectionItems, data.reason);
        }
        await tx.teardownItem.update({
          where: { id: item.id },
          data: Object.assign({}, data, {
            nonTeardownBasis: basis || undefined,
            basisConfirmedHash: textChanged ? '' : (item.basisConfirmedHash || '')
          })
        });
      } else {
        if (takenParts.has(data.part) || (data.side && canonicalKeys.has(key))) {
          throw badRequest(`「${data.part}」已在拆检清单里或与已有部位重叠`);
        }
        takenParts.add(data.part);
        canonicalKeys.add(key);
        const maxSort = await tx.teardownItem.aggregate({ _max: { sortOrder: true }, where: { orderId } });
        await tx.teardownItem.create({
          data: Object.assign({
            id: `ti_${crypto.randomUUID()}`,
            orderId,
            sortOrder: (maxSort._max.sortOrder === null || maxSort._max.sortOrder === undefined ? -1 : maxSort._max.sortOrder) + 1
          }, data, { nonTeardownBasis: basis || undefined })
        });
      }
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: 'teardown.items_saved',
      text: `更新拆检清单：提交 ${incoming.length} 项，移除 ${removeIds.length} 项（部位授权仅在车主确认授权或确认报价后建立）`
    });
  });
  return getTeardown(orderId, auth, options);
}

async function createAuthorization(orderId, payload, auth, options = {}) {
  const db = client(options);
  await db.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    const source = payload || {};
    const items = order.teardownItems || [];
    const requestedIds = Array.isArray(source.itemIds) ? source.itemIds.map((id) => cleanText(id, 191)).filter(Boolean) : [];
    let candidates = teardown.unboundItems(items);
    if (requestedIds.length) {
      candidates = requestedIds.map((id) => {
        const item = items.find((entry) => entry.id === id);
        if (!item) throw notFound('拆检清单项不存在');
        if (item.authorizationId) throw conflict(`「${item.part}」已经在拆检授权里，不能重复授权`);
        return item;
      });
    }
    if (!candidates.length) throw badRequest('请先登记要拆检的部位');
    candidates.forEach(teardown.assertItemComplete);
    const lockedItemIds = teardown.lockedBySentQuoteIds(order);
    const lockedCandidate = candidates.find((item) => lockedItemIds.has(item.id));
    if (lockedCandidate) {
      throw conflict(`「${lockedCandidate.part}」已列入待车主确认的报价范围，请先撤回或作废该报价再另行授权`, 'SNAPSHOT_ITEM_LOCKED');
    }

    teardown.assertAuthorizationTerms(source);
    if (source.confirmChannel === 'owner_link') {
      throw badRequest('车主链接确认只能由车主本人提交，门店不能代填该渠道');
    }
    const softWarnings = basisRules.unconfirmedBasisWarnings(candidates, order.inspectionItems || []);
    const softDto = {
      itemIds: candidates.map((item) => item.id).slice().sort(),
      amount: Number(source.amount) || 0,
      feeTerms: cleanText(source.feeTerms, 80),
      risks: cleanText(source.risks, 500)
    };
    if (softWarnings.length && !options.manualBasisConfirmed) {
      // AI 工具确认卡路径传入服务端内部 grant；手工页面直接发起授权不再弹“拆检必要性”确认框。
      await assertSoftBasisGate(tx, {
        orderId,
        storeId: auth.storeId,
        scope: 'teardown_authorization',
        warnings: softWarnings,
        dto: softDto,
        semanticToken: options.semanticToken || source.semanticToken,
        semanticGrant: options.semanticGrant,
        secret: options.secret
      });
    }

    const staffRecorded = ['staff_recorded', 'face', 'proxy'].includes(source.confirmChannel);
    const status = staffRecorded ? 'confirmed' : 'pending';
    const actorName = actorNameOf(auth);
    const amount = Number(source.amount);
    const feeTerms = cleanText(source.feeTerms, 80);
    const risks = cleanText(source.risks, 500);
    const authorization = await tx.diagnosticAuthorization.create({
      data: {
        id: `da_${crypto.randomUUID()}`,
        orderId,
        kind: 'disassembly',
        amountCents: amount,
        feeTerms,
        scopeReason: teardown.scopeReasonOf(candidates),
        risks,
        status,
        confirmedAt: status === 'confirmed' ? new Date() : null,
        confirmedByName: staffRecorded ? actorName : '',
        confirmChannel: staffRecorded ? 'staff_recorded' : 'pending',
        createdById: auth.employeeId || '',
        createdByName: actorName
      }
    });
    await tx.teardownItem.updateMany({
      where: { id: { in: candidates.map((item) => item.id) }, orderId },
      data: { authorizationId: authorization.id }
    });
    for (const item of candidates) {
      if (softWarnings.length) {
        await tx.teardownItem.update({
          where: { id: item.id },
          data: { basisConfirmedHash: basisRules.basisHash(basisRules.effectiveBasisOf(item)) }
        });
      }
    }
    const amountText = (amount / 100).toFixed(2);
    await recordAudit(tx, {
      auth,
      orderId,
      action: status === 'pending' ? 'teardown.authorization_created' : 'teardown.authorization_recorded',
      text: status === 'pending'
        ? `发起拆检授权：部位「${candidates.map((item) => item.part).join('、')}」，费用 ${amountText} 元；${feeTerms}；可预见风险：${risks}。等待车主本人确认，尚未授权`
        : `店员${actorName}已核对线下确认并代录拆检授权：部位「${candidates.map((item) => item.part).join('、')}」，费用 ${amountText} 元；${feeTerms}。记录渠道：店员核对线下确认（staff_recorded），非车主小程序操作`,
      channel: status === 'pending' ? 'merchant' : 'merchant_proxy'
    });
  });
  return getTeardown(orderId, auth, options);
}

async function saveResults(orderId, payload, auth, options = {}) {
  const db = client(options);
  await db.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    const authorizations = disassemblyAuthorizations(order);
    const items = order.teardownItems || [];
    const incoming = Array.isArray((payload || {}).items) ? payload.items : [];
    if (!incoming.length) throw badRequest('请选择要记录结果的部位');
    let maxPhotoSort = Math.max(-1, ...(order.photos || []).map((photo) => photo.sortOrder || 0));
    const recorded = [];

    for (const entry of incoming) {
      const item = items.find((candidate) => candidate.id === cleanText(entry.id, 191));
      if (!item) throw notFound('拆检清单项不存在');
      teardown.assertRecordable(item, authorizations);
      const result = cleanText(entry.result, 20);
      const finding = result === 'normal' ? '' : cleanText(entry.finding, FINDING_MAX);
      const photos = Array.isArray(entry.photos) ? entry.photos : [];
      let photoCount = teardown.itemPhotos(order.photos, item).length;
      const createdIds = [];
      for (const photo of photos) {
        const url = String(photo && photo.url || '').trim();
        if (!url) continue;
        const rawCaption = cleanText(photo && photo.caption, 500);
        // 拆检页不强制店员给每张照片写说明：没写时按部位和拆检发现自动生成已确认说明，
        // 这样这张现场照才能作为后续增项报价的依据照片（未确认说明的照片不能进报价）。
        const caption = rawCaption || (finding
          ? `${item.part}拆检发现：${finding}`.slice(0, 120)
          : `${item.part}拆检现场`);
        const captionSource = rawCaption ? 'manual' : 'auto';
        const requestedId = cleanText(photo && photo.id, 80);
        let target = requestedId ? order.photos.find((candidate) => candidate.id === requestedId) : null;
        if (requestedId && !target) {
          const otherOrderPhoto = await tx.photo.findUnique({ where: { id: requestedId } });
          if (otherOrderPhoto) throw badRequest('照片不存在或不属于本维修单');
        }
        if (!target) {
          const candidates = order.photos.filter((candidate) => isPendingPhoto(candidate)
            && (candidate.stage || 'teardown') === 'teardown' && candidate.url === url);
          if (candidates.length === 1) target = candidates[0];
        }
        if (target && isPendingPhoto(target)) {
          if ((target.stage || 'teardown') !== 'teardown') throw badRequest('不能把其他节点的未保存照片归到拆检');
          const updated = await tx.photo.update({
            where: { id: target.id },
            data: {
              stage: 'teardown',
              teardownItemId: item.id,
              bodyPart: item.part,
              caption,
              captionStatus: 'confirmed',
              captionSource,
              pendingRef: null
            }
          });
          Object.assign(target, updated);
          createdIds.push(target.id);
          photoCount += 1;
          continue;
        }
        if (target && target.stage === 'teardown' && target.teardownItemId === item.id) {
          createdIds.push(target.id);
          continue;
        }
        const created = await tx.photo.create({
          data: {
            id: `p_${crypto.randomUUID()}`,
            orderId,
            url,
            caption,
            captionStatus: 'confirmed',
            captionSource,
            stage: 'teardown',
            teardownItemId: item.id,
            bodyPart: item.part,
            sortOrder: ++maxPhotoSort
          }
        });
        if (!order.photos.some((entry) => entry.id === created.id)) order.photos.push(created);
        createdIds.push(created.id);
        photoCount += 1;
      }
      teardown.assertResult(result, finding, photoCount);
      const nextPhotoId = item.photoId || createdIds[0] || '';
      await tx.teardownItem.update({
        where: { id: item.id },
        data: { result, finding, photoId: nextPhotoId }
      });
      Object.assign(item, { result, finding, photoId: nextPhotoId });
      recorded.push(`${item.part}：${result === 'abnormal' ? '发现异常' : (result === 'normal' ? '未见异常' : '本次未拆检')}`);
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: 'teardown.results_saved',
      text: `记录拆检结果：${recorded.join('；')}`
    });
    // 已授权部位全部记完即自动生成/更新拆检报告快照，随报价单一起发车主确认，不再单独要求店员发布报告。
    await createReportSnapshotIfChanged(tx, order, auth, { auto: true });
  });
  return getTeardown(orderId, auth, options);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = canonical(value[key]);
      return result;
    }, {});
  }
  return value;
}

function comparable(snapshot) {
  const content = JSON.parse(JSON.stringify(snapshot || {}));
  delete content.reportId;
  delete content.version;
  delete content.publishedAt;
  return JSON.stringify(canonical(content));
}

// 按当前拆检结果生成或更新报告快照：仅在已授权部位全部有结果时生效；内容与最新一版一致时不重复建版。
// 保存拆检结果后自动调用（随报价单一起发车主），publishReport / AI 补发也复用同一口径。
async function createReportSnapshotIfChanged(tx, order, auth, options = {}) {
  const authorizations = disassemblyAuthorizations(order);
  const items = order.teardownItems || [];
  const authorized = teardown.authorizedItems(items, authorizations);
  if (!authorized.length) return null;
  if (teardown.missingResultItems(items, authorizations).length) return null;
  const latest = (order.teardownReports || [])[0] || null;
  const snapshotOptions = { photos: committedPhotos(order.photos), signedPhotos: false };
  const current = teardown.buildReportSnapshot(order, items, authorizations, {}, snapshotOptions);
  if (latest && comparable(latest.snapshot) === comparable(current)) {
    return { id: latest.id, version: latest.version, created: false };
  }
  const version = (latest?.version || 0) + 1;
  const reportId = `tr_${crypto.randomUUID()}`;
  const publishedAt = new Date();
  const snapshot = teardown.buildReportSnapshot(order, items, authorizations, { id: reportId, version, publishedAt }, snapshotOptions);
  const publishedByName = actorNameOf(auth);
  const created = await tx.teardownReport.create({
    data: {
      id: reportId,
      orderId: order.id,
      storeId: auth.storeId,
      version,
      snapshot,
      summary: snapshot.summary,
      publishedById: auth.employeeId || '',
      publishedByName
    }
  });
  const reportRow = created && created.id ? created : {
    id: reportId,
    orderId: order.id,
    storeId: auth.storeId,
    version,
    snapshot,
    summary: snapshot.summary,
    publishedById: auth.employeeId || '',
    publishedByName,
    publishedAt
  };
  await recordAudit(tx, {
    auth,
    orderId: order.id,
    action: 'teardown.report_published',
    text: `${options.auto ? '拆检报告已自动生成' : '拆检报告已发布'}：共 ${snapshot.summary.total} 个部位（发现异常 ${snapshot.summary.abnormal}、未见异常 ${snapshot.summary.normal}、未拆检 ${snapshot.summary.unchecked}）`
  });
  if (!Array.isArray(order.teardownReports)) order.teardownReports = [];
  if (!order.teardownReports.some((report) => report && report.id === reportId)) {
    order.teardownReports.unshift(reportRow);
  }
  return { id: reportId, version, created: true };
}

async function publishReport(orderId, auth, options = {}) {
  const db = client(options);
  let reportId = '';
  let version = 0;
  await db.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    const authorizations = disassemblyAuthorizations(order);
    const items = order.teardownItems || [];
    const authorized = teardown.authorizedItems(items, authorizations);
    if (!authorized.length) throw conflict('还没有车主确认的拆检授权，不能发布拆检报告');
    const missing = teardown.missingResultItems(items, authorizations);
    if (missing.length) {
      const names = missing.slice(0, 3).map((item) => item.part).join('、');
      throw badRequest(`还有部位没有记录拆检结果：${names}${missing.length > 3 ? ` 等 ${missing.length} 项` : ''}`, 'TEARDOWN_RESULT_REQUIRED');
    }
    const result = await createReportSnapshotIfChanged(tx, order, auth, { auto: false });
    reportId = result.id;
    version = result.version;
  });
  return Object.assign({ id: reportId, version }, await getTeardown(orderId, auth, options));
}

function presentSnapshot(rawSnapshot, order) {
  const snapshot = JSON.parse(JSON.stringify(rawSnapshot || {}));
  const photoById = new Map((order.photos || []).map((photo) => [photo.id, photo]));
  (snapshot.findings || []).forEach((item) => {
    item.photos = (item.photos || []).map((evidence) => {
      const current = photoById.get(evidence.id);
      const stableKey = evidence.stableKey || (current && current.url) || '';
      const url = stableKey ? storage.displayUrl(stableKey, order.storeId) : '';
      const { stableKey: ignoredKey, ...publicEvidence } = evidence;
      return { ...publicEvidence, url };
    }).filter((photo) => photo.url);
  });
  return snapshot;
}

function getReportForOwner(order, reportId = '') {
  const reports = order.teardownReports || [];
  const report = reportId ? reports.find((item) => item.id === reportId) : reports[0];
  if (!report) return null;
  const snapshot = presentSnapshot(report.snapshot, order);
  delete snapshot.version;
  return Object.assign(snapshot, {
    id: report.id,
    reportId: report.id,
    publishedAt: report.publishedAt
  });
}

// 车主授权页要看到拆哪些部位、为什么必须拆、拆完看什么。
function authorizationItemViews(order, authorizationId) {
  const authorizations = disassemblyAuthorizations(order);
  return teardown.itemsOfAuthorization(order.teardownItems || [], authorizationId)
    .map((item) => teardown.itemView(item, authorizations, { signedPhotos: false }))
    .map((item) => ({
      part: item.part,
      reason: item.reason,
      inspectTarget: item.inspectTarget,
      nonTeardownSummary: basisRules.nonTeardownSummaryText(item, order.inspectionItems || []),
      sourceLabel: item.sourceLabel,
      sourceItemName: item.sourceItemName
    }));
}

module.exports = {
  planFacts,
  buildPrompt,
  parsePlan,
  requestPlan,
  loadRows,
  buildView,
  getTeardown,
  draftPlan,
  decidePlanItem,
  saveItems,
  createAuthorization,
  saveResults,
  publishReport,
  ensureReportSnapshot: createReportSnapshotIfChanged,
  getReportForOwner,
  authorizationItemViews
};
