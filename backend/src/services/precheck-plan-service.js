// 预检清单 AI 编排：接车记完诉求后，AI 给出 16 项可选与按需项各自的处置和清单外增量项。
// AI 只出草稿：待确认与否决都不改变清单，店员确认或改判之后才生效；不预填任何检查结果。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const aiJudgments = require('./ai-judgment-service');
const {
  PLAN_KIND_ITEM,
  PLAN_KIND_EXTRA,
  PLAN_KIND_TEARDOWN,
  PLAN_KINDS,
  MAX_EXTRA_ITEMS,
  MAX_TEARDOWN_PARTS,
  isPlanDecision,
  isPlanKind,
  planDecisionLabel,
  planableChecklistItems,
  checklistItemNames
} = require('../../../constants/precheck-plan');
const { buildPlanView, latestPlanRows } = require('../domain/precheck-plan');

const NAME_MAX = 60;
const REASON_MAX = 300;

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

// 编排依据只取接车事实：诉求变了就是新的一版草稿。
function planFacts(order) {
  const vehicle = order.vehicle || {};
  return {
    demand: cleanText(order.ownerRequest, 300),
    symptomCondition: cleanText(order.symptomCondition, 300),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    modelYear: cleanText(vehicle.modelYear, 20),
    mileage: Number(order.intakeMileage) || 0
  };
}

function buildPrompt(facts, planable) {
  return [
    '你是汽车维修门店的预检编排助手。门店的 13 项基础必检固定不变，你只负责下面列出的可选与按需项，以及车主诉求带来的清单外增量项。',
    '判定规则：',
    '1. 判定倾向偏向升级为必检；只有与车主诉求完全不相关的项目才隐藏。',
    '2. 每一项都必须给出处置和一句理由，理由写清依据（诉求、故障条件或车型常识）。',
    '3. 你不判断检查结果，不预填正常或异常，不下安全结论，不定价。',
    '4. 增量项只写清单里没有、且按诉求应当检查的项目；没有就返回空数组。',
    '5. 拆检可能性只是门店内部提示，不产生任何对外动作；没有把握时 likely 为 false。',
    '只输出 JSON：{"items":[{"key":"项目key","decision":"upgrade|keep|hide","reason":"理由","confidence":"high|medium|low"}],'
      + '"extras":[{"name":"增量项名称","reason":"理由","confidence":"high|medium|low"}],'
      + '"teardown":{"likely":false,"parts":["可能需要拆检的部位"],"reason":"理由","confidence":"high|medium|low"}}',
    `车主诉求：${facts.demand || '未填写'}`,
    `故障出现时间与条件：${facts.symptomCondition || '未填写'}`,
    `车辆：${[facts.brand, facts.model, facts.modelYear].filter(Boolean).join(' ') || '未填写'}；进店里程：${facts.mileage} 公里`,
    `可选与按需项：\n${planable.map((entry) => `- key=${entry.key}；名称=${entry.name}；分组=${entry.groupName}；级别=${entry.levelLabel}；安全项=${entry.safety ? '是' : '否'}`).join('\n')}`,
    `清单全部项目（增量项不得与之重复）：${checklistItemNames().join('、')}`
  ].join('\n');
}

// 解析 AI 编排：缺处置或缺理由的项不记为判断，保持默认；重复或与清单重名的增量项丢弃。
function parsePlan(content, planable) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, 'AI 编排结果无法解析，可按默认清单检查', 'AI_INVALID_RESPONSE');
  }
  const byKey = new Map((Array.isArray(parsed.items) ? parsed.items : [])
    .map((row) => [cleanText(row && row.key, 80), row]));
  const items = [];
  const undecided = [];
  planable.forEach((entry) => {
    const row = byKey.get(entry.key);
    const decision = cleanText(row && row.decision, 20);
    const reason = cleanText(row && row.reason, REASON_MAX);
    if (!isPlanDecision(decision) || !reason) {
      undecided.push(entry.key);
      return;
    }
    items.push({ key: entry.key, decision, reason, confidence: normalizeConfidence(row.confidence) });
  });

  const extras = [];
  const names = new Set(checklistItemNames());
  (Array.isArray(parsed.extras) ? parsed.extras : []).forEach((row) => {
    if (extras.length >= MAX_EXTRA_ITEMS) return;
    const name = cleanText(row && row.name, NAME_MAX);
    const reason = cleanText(row && row.reason, REASON_MAX);
    if (name.length < 2 || !reason || names.has(name)) return;
    names.add(name);
    extras.push({ name, reason, confidence: normalizeConfidence(row.confidence) });
  });

  const rawTeardown = parsed.teardown && typeof parsed.teardown === 'object' ? parsed.teardown : null;
  const teardownReason = cleanText(rawTeardown && rawTeardown.reason, REASON_MAX);
  const teardown = rawTeardown && teardownReason
    ? {
      likely: rawTeardown.likely === true,
      parts: (Array.isArray(rawTeardown.parts) ? rawTeardown.parts : [])
        .map((part) => cleanText(part, 40)).filter(Boolean).slice(0, MAX_TEARDOWN_PARTS),
      reason: teardownReason,
      confidence: normalizeConfidence(rawTeardown.confidence)
    }
    : null;

  if (!items.length && !extras.length && !teardown) {
    throw new HttpError(502, 'AI 没有给出可用的编排，可按默认清单检查', 'AI_INVALID_RESPONSE');
  }
  return { items, extras, teardown, undecided };
}

async function requestPlan(facts, planable, options = {}) {
  const ai = options.aiConfig || config.precheckAi;
  if (!ai || ai.enabled === false || !ai.baseUrl || !ai.apiKey) {
    throw new HttpError(503, 'AI 编排尚未配置，可按默认清单检查', 'AI_NOT_CONFIGURED');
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
          { role: 'user', content: buildPrompt(facts, planable) }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new HttpError(502, 'AI 编排暂时不可用，可按默认清单检查', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 编排超时，可按默认清单检查', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 编排暂时不可用，可按默认清单检查', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function loadPlanOrder(orderId, storeId, db) {
  const order = await db.repairOrder.findFirst({
    where: { id: orderId, storeId },
    include: {
      vehicle: { select: { brand: true, model: true, modelYear: true } },
      inspectionItems: { select: { name: true } },
      quotes: { select: { status: true } }
    }
  });
  if (!order) throw notFound('维修单不存在');
  return order;
}

async function loadPlanRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, stage: 'precheck', kind: { in: PLAN_KINDS } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 完成预检时的校验依据：只认最近一次编排里已拍板的判断。
async function planRowsForValidation(db, orderId) {
  return latestPlanRows(await loadPlanRows(db, orderId));
}

function canGeneratePlan(order) {
  if (order.deliveredAt || order.cancelledAt || order.precheckCompletedAt) return false;
  return !(order.quotes || []).some((quote) => ['sent', 'confirmed', 'paid'].includes(quote.status));
}

function planViewOf(order, rows) {
  const facts = planFacts(order);
  return Object.assign(buildPlanView(rows, {
    currentInputHash: aiJudgments.inputHashOf(facts),
    itemNames: new Set((order.inspectionItems || []).map((item) => item.name))
  }), {
    canGenerate: canGeneratePlan(order) && !!facts.demand
  });
}

async function getPlan(orderId, auth, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return planViewOf(order, await loadPlanRows(db, orderId));
}

async function generatePlan(orderId, auth, payload = {}, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  if (!canGeneratePlan(order)) throw conflict('工单已结束、预检已完成或报价已发出，预检清单不能再编排');
  const facts = planFacts(order);
  if (!facts.demand) throw badRequest('请先登记车主诉求，再让 AI 编排清单');

  const existing = await loadPlanRows(db, orderId);
  const inputHash = aiJudgments.inputHashOf(facts);
  // 同一份接车事实已有编排时直接复用，不重复消耗；店员明确要求重来时才重新生成。
  if (!payload.force && existing.some((row) => row.inputHash === inputHash)) {
    return planViewOf(order, existing);
  }

  const planable = planableChecklistItems();
  const content = await requestPlan(facts, planable, options);
  const plan = parsePlan(content, planable);
  const ai = options.aiConfig || config.precheckAi;
  const planableByKey = new Map(planable.map((entry) => [entry.key, entry]));
  const entries = [];
  plan.items.forEach((item) => {
    const entry = planableByKey.get(item.key);
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_ITEM,
      targetKey: item.key,
      input: facts,
      payload: {
        decision: item.decision,
        itemKey: item.key,
        itemName: entry.name,
        groupName: entry.groupName,
        safety: entry.safety
      },
      reason: item.reason,
      confidence: item.confidence,
      // 安全项的处置必须逐项过目，不能批量确认。
      risk: entry.safety ? 'safety' : '',
      model: ai && ai.model ? ai.model : ''
    });
  });
  plan.extras.forEach((extra) => {
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_EXTRA,
      targetKey: extra.name,
      input: facts,
      payload: { name: extra.name },
      reason: extra.reason,
      confidence: extra.confidence,
      risk: '',
      model: ai && ai.model ? ai.model : ''
    });
  });
  if (plan.teardown) {
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_TEARDOWN,
      targetKey: '',
      input: facts,
      payload: { likely: plan.teardown.likely, parts: plan.teardown.parts },
      reason: plan.teardown.reason,
      confidence: plan.teardown.confidence,
      risk: '',
      model: ai && ai.model ? ai.model : ''
    });
  }

  const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
  const view = planViewOf(order, await loadPlanRows(db, orderId));
  return Object.assign(view, {
    undecided: plan.undecided,
    skipped: saved.skipped.length
  });
}

async function assertPlanJudgment(db, orderId, judgmentId) {
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (row.stage !== 'precheck' || !isPlanKind(row.kind)) throw badRequest('这条判断不属于预检清单编排');
  return row;
}

// 增量项被采纳后写入检查项，店员照常逐项点选结果。
async function ensureExtraItem(db, orderId, row) {
  const name = cleanText(row.payload && row.payload.name, NAME_MAX);
  if (!name) return;
  const existing = await db.inspectionItem.findFirst({ where: { orderId, name }, select: { id: true } });
  if (existing) return;
  const maxSort = await db.inspectionItem.aggregate({ _max: { sortOrder: true }, where: { orderId } });
  await db.inspectionItem.create({
    data: {
      id: `i_${crypto.randomUUID()}`,
      orderId,
      name,
      groupName: '其他发现',
      sortOrder: (maxSort._max.sortOrder === null || maxSort._max.sortOrder === undefined
        ? -1
        : maxSort._max.sortOrder) + 1
    }
  });
}

async function decidePlanItem(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  const row = await assertPlanJudgment(db, orderId, judgmentId);
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject', 'override'].includes(action)) throw badRequest('请选择确认、否决或改判');
  const decision = cleanText(source.decision, 20);
  if (action === 'override') {
    if (row.kind !== PLAN_KIND_ITEM) throw badRequest('只有清单项可以改判');
    if (!isPlanDecision(decision)) throw badRequest('请选择改判后的处置');
    if (decision === (row.payload && row.payload.decision)) throw badRequest('改判后的处置与 AI 判定相同，直接确认即可');
  }
  const judgment = await aiJudgments.decideJudgment(orderId, judgmentId, {
    action: action === 'accept' ? 'accept' : 'reject',
    note: cleanText(source.note, 300),
    override: action === 'override' ? { decision, label: planDecisionLabel(decision) } : null
  }, auth, options);
  if (action === 'accept' && row.kind === PLAN_KIND_EXTRA) await ensureExtraItem(db, orderId, row);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return { judgment, plan: planViewOf(order, await loadPlanRows(db, orderId)) };
}

async function decidePlanBatch(orderId, payload, auth, options = {}) {
  const db = client(options);
  const source = payload || {};
  const ids = Array.isArray(source.judgmentIds)
    ? source.judgmentIds.map((id) => cleanText(id, 191)).filter(Boolean)
    : [];
  if (!ids.length) throw badRequest('请选择需要处理的 AI 判断');
  const rows = await db.aiJudgment.findMany({ where: { id: { in: ids }, orderId } });
  if (rows.some((row) => row.stage !== 'precheck' || !isPlanKind(row.kind))) {
    throw badRequest('只能批量处理预检清单编排的判断');
  }
  const action = source.action === 'reject' ? 'reject' : 'accept';
  const result = await aiJudgments.decideJudgments(orderId, {
    judgmentIds: ids,
    action,
    note: cleanText(source.note, 300)
  }, auth, options);
  if (action === 'accept') {
    const acceptedIds = new Set(result.judgments.map((item) => item.id));
    for (const row of rows.filter((item) => item.kind === PLAN_KIND_EXTRA && acceptedIds.has(item.id))) {
      await ensureExtraItem(db, orderId, row);
    }
  }
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return { judgments: result.judgments, plan: planViewOf(order, await loadPlanRows(db, orderId)) };
}

module.exports = {
  planFacts,
  buildPrompt,
  parsePlan,
  requestPlan,
  loadPlanRows,
  planRowsForValidation,
  getPlan,
  generatePlan,
  decidePlanItem,
  decidePlanBatch
};
