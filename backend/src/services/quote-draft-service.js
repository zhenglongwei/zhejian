// 报价草稿：AI 默认起草，店员否决。
// 草稿只包含项目名称、配件建议、工时建议和依据，不含价格：AI 不定价。
// 价格区间只来自本店历史报价事实（门店知识库），由店员参考后自行填价。
// 草稿以 AI 判断形式留痕：店员逐项确认、否决或改判之后才算拍板，报价仍由店员发出时才写入业务数据。
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const aiJudgments = require('./ai-judgment-service');
const storeKnowledge = require('./store-knowledge-service');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const teardownDomain = require('../domain/teardown');
const { confirmedMainQuote, isPrecheckCompleted } = require('../domain/workflow');
const { precheckGaps } = require('../domain/precheck');
const {
  confidenceLabel,
  riskLabel,
  decisionStatusLabel,
  requiresIndividualReview,
  isOverridden
} = require('../../../constants/ai-judgment');
const {
  QUOTE_STAGE,
  QUOTE_KIND_LINE,
  QUOTE_KINDS,
  MAX_QUOTE_DRAFT_LINES,
  NAME_MAX,
  ADVICE_MAX,
  BASIS_MAX,
  SOURCE_ITEM_MAX,
  quoteSourceLabel,
  isInspectionQuoteName,
  inspectionQuoteLineError
} = require('../../../constants/quote-draft');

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

function disassemblyAuthorizations(order) {
  return (order.diagnosticAuthorizations || []).filter((item) => item.kind === 'disassembly');
}

// 本单检测发现：预检异常项 + 已授权拆检中确认异常的部位。草稿依据与「未带入」提示都以它为准。
function findingsOf(order) {
  const precheck = (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      source: 'precheck',
      name: cleanText(item.name, NAME_MAX),
      bodyPart: cleanText(item.bodyPart, 120),
      note: cleanText(item.note, BASIS_MAX),
      photoId: item.photoId || ''
    }));
  const authorized = teardownDomain.authorizedItems(order.teardownItems || [], disassemblyAuthorizations(order));
  const teardown = authorized
    .filter((item) => item.result === 'abnormal')
    .map((item) => ({
      id: item.id,
      source: 'teardown',
      name: cleanText(item.part, NAME_MAX),
      bodyPart: '',
      note: cleanText(item.finding, BASIS_MAX),
      photoId: item.photoId || ''
    }));
  return precheck.concat(teardown);
}

// 只有已确认说明的真实照片才能作为报价依据；临时 ID 与待配文照片都不算。
function confirmedPhotoIds(order) {
  return new Set((order.photos || [])
    .filter((photo) => photo.captionStatus === 'confirmed' && photo.caption && photo.caption !== '待配文')
    .map((photo) => photo.id));
}

// 检测发现对应的依据照片：优先取发现自己记的照片，其次取挂在这条发现下的照片。
function evidencePhotoIdOf(order, finding, photoIds) {
  if (finding.photoId && photoIds.has(finding.photoId)) return finding.photoId;
  const linked = (order.photos || []).find((photo) => {
    if (!photoIds.has(photo.id)) return false;
    return finding.source === 'teardown'
      ? photo.teardownItemId === finding.id
      : photo.inspectionItemId === finding.id;
  });
  return linked ? linked.id : '';
}

// 草稿依据只取本单事实：检测发现、诉求、车辆与里程。事实变了就是新的一版草稿。
function draftFacts(order) {
  const vehicle = order.vehicle || {};
  return {
    demand: cleanText(order.ownerRequest, 300),
    symptomCondition: cleanText(order.symptomCondition, 300),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    modelYear: cleanText(vehicle.modelYear, 20),
    mileage: Number(order.intakeMileage) || 0,
    findings: findingsOf(order).map((item) => ({
      source: item.source,
      name: item.name,
      bodyPart: item.bodyPart,
      note: item.note
    }))
  };
}

function buildPrompt(facts) {
  const findingText = facts.findings.length
    ? facts.findings.map((item) => {
      const label = item.source === 'teardown' ? '拆检结论' : '预检异常';
      return `- [${label}] ${item.name}${item.bodyPart ? `（${item.bodyPart}）` : ''}${item.note ? `：${item.note}` : ''}`;
    }).join('\n')
    : '- 本单没有记录检测异常';
  return [
    '你是汽车维修门店的报价起草助手。请根据本单检测事实起草报价项目草稿，店员会逐项核对、修改或否决。',
    '规则：',
    '1. 以本单检测发现为主：每个项目都要对应一条检测发现，写清依据；不要编造本单没有记录的故障。',
    '2. 同车型常见项目只作补充：只有检测发现不足以覆盖车主诉求时才补充，并写明车型依据；不得与检测发现重名。',
    '3. 你不定价：不输出任何金额、价格或价格区间；也不下安全结论，不替车主做决定。',
    '4. 配件建议只写方向（如原厂件 / 品牌件、常见规格），不要编造具体型号；工时建议只写工序内容。',
    `5. 最多 ${MAX_QUOTE_DRAFT_LINES} 个项目，项目名称不能重复；没有可报项目就返回空数组。`,
    '6. 检测/检查类项目（如检查、检测、诊断、拆检、排查、路试等）不能作为正式报价项目，不要输出；检测需要收费时只在依据中说明合并到「深度诊断/拆检费」，不要生成该费用行。',
    '只输出 JSON：{"lines":[{"name":"项目名称","partAdvice":"配件建议","laborAdvice":"工时建议",'
      + '"source":"precheck|teardown|vehicle","sourceItemName":"依据的检测发现名称","basis":"判断依据","confidence":"high|medium|low"}]}',
    `车主诉求：${facts.demand || '未填写'}`,
    `故障出现时间与条件：${facts.symptomCondition || '未填写'}`,
    `车辆：${[facts.brand, facts.model, facts.modelYear].filter(Boolean).join(' ') || '未填写'}；进店里程：${facts.mileage} 公里`,
    `本单检测发现：\n${findingText}`
  ].join('\n');
}

function matchesFinding(sourceItemName, findings) {
  const name = cleanText(sourceItemName, SOURCE_ITEM_MAX);
  if (!name) return '';
  const hit = findings.find((item) => item.name === name || item.name.includes(name) || name.includes(item.name));
  return hit ? hit.name : '';
}

// 解析 AI 草稿：缺名称、缺依据、声称依据本单检测发现却对不上号的行一律丢弃；
// 任何金额或价格字段都不读取，AI 不定价。
function parseDraft(content, facts) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, 'AI 报价草稿无法解析，可手工填写', 'AI_INVALID_RESPONSE');
  }
  const lines = [];
  const undecided = [];
  const seen = new Set();
  (Array.isArray(parsed.lines) ? parsed.lines : []).forEach((row) => {
    if (lines.length >= MAX_QUOTE_DRAFT_LINES) return;
    const name = cleanText(row && row.name, NAME_MAX);
    const basis = cleanText(row && row.basis, BASIS_MAX);
    if (name.length < 2 || !basis) {
      if (name) undecided.push(name);
      return;
    }
    if (isInspectionQuoteName(name)) {
      undecided.push(name);
      return;
    }
    if (seen.has(name)) return;
    const requested = cleanText(row && row.source, 20);
    const source = requested === 'vehicle' ? 'vehicle' : (requested === 'teardown' ? 'teardown' : 'precheck');
    let sourceItemName = '';
    if (source === 'vehicle') {
      // 车型补充项不得与本单检测发现重名，否则会把同一问题报两次。
      if (facts.findings.some((item) => item.name === name)) {
        undecided.push(name);
        return;
      }
    } else {
      sourceItemName = matchesFinding(row && row.sourceItemName, facts.findings.filter((item) => item.source === source));
      if (!sourceItemName) {
        undecided.push(name);
        return;
      }
    }
    seen.add(name);
    lines.push({
      name,
      partAdvice: cleanText(row && row.partAdvice, ADVICE_MAX),
      laborAdvice: cleanText(row && row.laborAdvice, ADVICE_MAX),
      source,
      sourceItemName,
      basis,
      confidence: normalizeConfidence(row && row.confidence)
    });
  });
  return { lines, undecided };
}

async function requestDraft(facts, options = {}) {
  const ai = options.aiConfig || config.quoteAi;
  if (!ai || ai.enabled === false || !ai.baseUrl || !ai.apiKey) {
    throw new HttpError(503, 'AI 报价草稿尚未配置，可手工填写或带出检测发现', 'AI_NOT_CONFIGURED');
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
        max_tokens: 1800,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '只输出合法 JSON，不输出 Markdown。' },
          { role: 'user', content: buildPrompt(facts) }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new HttpError(502, 'AI 报价草稿暂时不可用，可手工填写', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 报价草稿超时，可手工填写', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 报价草稿暂时不可用，可手工填写', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

// 历史草稿里可能夹着检测/检查类项目；读取时隐藏，当前输入没有有效行时允许重新起草。
function isValidDraftRow(row) {
  const payload = (row && row.payload) || {};
  const overrideName = row && row.override && row.override.name;
  const effectiveName = overrideName || payload.name;
  return !isInspectionQuoteName(effectiveName);
}

async function loadRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, stage: QUOTE_STAGE, kind: { in: QUOTE_KINDS } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 只取最近一次草稿：检测事实变了就是新的一版。
function latestRows(rows) {
  const list = (rows || []).filter((row) => row && row.inputHash);
  if (!list.length) return [];
  const latestHash = list[list.length - 1].inputHash;
  return list.filter((row) => row.inputHash === latestHash);
}

function canDraft(order) {
  if (order.cancelledAt || order.deliveredAt || order.report) return false;
  if (!isPrecheckCompleted(order)) return false;
  return !confirmedMainQuote(order);
}

function priceHintOf(stats, name) {
  const entry = (stats || []).find((item) => item.name === name);
  if (!entry) return null;
  return {
    minCents: entry.minCents,
    maxCents: entry.maxCents,
    avgCents: entry.avgCents,
    lastCents: entry.lastCents,
    sampleCount: entry.sampleCount
  };
}

function judgmentView(row, context) {
  const payload = row.payload || {};
  const name = cleanText(payload.name, NAME_MAX);
  const finding = payload.source === 'vehicle'
    ? null
    : context.findings.find((item) => item.source === payload.source && item.name === payload.sourceItemName);
  const photoId = finding ? finding.photoId : '';
  return {
    judgmentId: row.id,
    name,
    partAdvice: payload.partAdvice || '',
    laborAdvice: payload.laborAdvice || '',
    source: payload.source || 'precheck',
    sourceLabel: quoteSourceLabel(payload.source || 'precheck'),
    sourceItemName: payload.sourceItemName || '',
    basis: row.reason || '',
    confidence: row.confidence || '',
    confidenceLabel: confidenceLabel(row.confidence),
    // 报价草稿涉及收费，按涉及价格处理：必须逐项过目，不能批量确认。
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk),
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    overridden: isOverridden(row),
    override: row.override || null,
    decidedByName: row.decidedByName || '',
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : '',
    decisionNote: row.decisionNote || '',
    photoId,
    // 价格区间来自本店历史报价，不是 AI 给的；无历史样本时为空，由店员自行判断。
    priceHint: priceHintOf(context.stats, name)
  };
}

async function buildView(order, rows, auth, options = {}) {
  const planRows = latestRows(rows).filter(isValidDraftRow);
  const photoIds = confirmedPhotoIds(order);
  const findings = findingsOf(order).map((item) => Object.assign({}, item, {
    photoId: evidencePhotoIdOf(order, item, photoIds)
  }));
  const names = planRows.map((row) => cleanText(row.payload && row.payload.name, NAME_MAX)).filter(Boolean);
  const stats = names.length
    ? (await storeKnowledge.itemPriceStats(auth.storeId, { names, excludeOrderId: order.id })).items
    : [];
  const context = { findings, photoIds, stats };
  const judgments = planRows.map((row) => judgmentView(row, context));
  return {
    orderId: order.id,
    canDraft: canDraft(order),
    generated: planRows.length > 0,
    stale: !!(planRows.length && aiJudgments.inputHashOf(draftFacts(order)) !== planRows[0].inputHash),
    judgments,
    findings: findings.map((item) => ({
      id: item.id,
      source: item.source,
      sourceLabel: quoteSourceLabel(item.source),
      name: item.name,
      note: item.note,
      photoId: item.photoId
    })),
    counts: {
      total: judgments.length,
      pending: judgments.filter((item) => item.status === 'pending').length,
      accepted: judgments.filter((item) => item.status === 'accepted').length,
      rejected: judgments.filter((item) => item.status === 'rejected').length
    }
  };
}

async function getDraft(orderId, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  return buildView(order, await loadRows(db, orderId), auth, options);
}

async function draftQuote(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  if (order.cancelledAt) throw conflict('工单已结束，不能再起草报价');
  if (order.deliveredAt || order.report) throw conflict('工单已交车，不能再起草报价');
  if (!isPrecheckCompleted(order)) {
    // 预检未完成时默认拦住；店员本人选择「仍然报价」时放行起草，并把当时缺哪些项写进审计。
    if (!(payload && payload.forceWithoutPrecheck)) throw conflict('请先完成预检，再起草报价');
    const detail = precheckGaps(order).map((gap) => gap.text).join('；');
    await recordAudit(db, {
      auth,
      orderId,
      action: 'quote.draft_forced_without_precheck',
      text: `预检未完成强行报价：起草推荐报价单草稿${detail ? `；当时缺：${detail}` : ''}`
    });
  }
  if (confirmedMainQuote(order)) throw conflict('车主已确认的主报价不能修改；新增项目请走补充报价');

  const facts = draftFacts(order);
  const existing = await loadRows(db, orderId);
  const inputHash = aiJudgments.inputHashOf(facts);
  // 同一份检测事实已有有效草稿时直接复用；店员明确要求重来才重新生成。
  const existingPlan = latestRows(existing).filter(isValidDraftRow);
  if (!(payload && payload.force) && existingPlan.some((row) => row.inputHash === inputHash)) {
    return Object.assign(await buildView(order, existing, auth, options), { reused: true, undecided: [] });
  }

  const content = await requestDraft(facts, options);
  const draft = parseDraft(content, facts);
  if (!draft.lines.length) {
    return Object.assign(await buildView(order, existing, auth, options), {
      reused: false,
      empty: true,
      undecided: draft.undecided,
      message: 'AI 没有给出可用的报价草稿；可手工填写或带出检测发现'
    });
  }
  const ai = options.aiConfig || config.quoteAi;
  const entries = draft.lines.map((line) => ({
    stage: QUOTE_STAGE,
    kind: QUOTE_KIND_LINE,
    targetKey: line.name,
    input: facts,
    payload: {
      name: line.name,
      partAdvice: line.partAdvice,
      laborAdvice: line.laborAdvice,
      source: line.source,
      sourceItemName: line.sourceItemName
    },
    reason: line.basis,
    confidence: line.confidence,
    risk: 'price',
    model: ai && ai.model ? ai.model : ''
  }));
  const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
  const view = await buildView(order, await loadRows(db, orderId), auth, options);
  return Object.assign(view, { reused: false, undecided: draft.undecided, skipped: saved.skipped.length });
}

async function decideDraftItem(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (row.stage !== QUOTE_STAGE || !QUOTE_KINDS.includes(row.kind)) {
    throw badRequest('这条判断不属于报价草稿');
  }
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject', 'override'].includes(action)) throw badRequest('请选择确认、否决或改判');
  let override = null;
  if (action === 'override') {
    override = {
      name: cleanText(source.name, NAME_MAX),
      partAdvice: cleanText(source.partAdvice, ADVICE_MAX),
      laborAdvice: cleanText(source.laborAdvice, ADVICE_MAX)
    };
    override.label = override.name;
    if (!override.name) throw badRequest('改判时请写明项目名称');
    if (isInspectionQuoteName(override.name)) throw badRequest(inspectionQuoteLineError(override.name));
  }
  const judgment = await aiJudgments.decideJudgment(orderId, judgmentId, {
    action: action === 'accept' ? 'accept' : 'reject',
    note: cleanText(source.note, 300),
    override
  }, auth, options);
  // 确认与否决都只改判断状态：报价行仍由店员在报价单里填写并发出后才写入业务数据。
  return { judgment, draft: await buildView(order, await loadRows(db, orderId), auth, options) };
}

module.exports = {
  findingsOf,
  draftFacts,
  buildPrompt,
  parseDraft,
  requestDraft,
  loadRows,
  buildView,
  getDraft,
  draftQuote,
  decideDraftItem
};
