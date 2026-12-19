// 预检清单 AI 编排：接车记完诉求后，AI 依据诉求/症状给出针对性检测项，并判断本次是否需要路试。
// 预检固定项不变；AI 推荐项直接进入同一份清单（标注 AI 推荐），不预填任何检查结果，店员可删除。
// 需拆检的项进入拆检清单并带车主授权关口：未获授权前不能拆、不能记录结果。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, notFound, HttpError } = require('../lib/http-error');
const aiJudgments = require('./ai-judgment-service');
const { recordAudit } = require('./audit-service');
const {
  PLAN_KIND_CHECK,
  PLAN_KIND_ROAD,
  PLAN_KINDS,
  MAX_SYMPOM_CHECKS,
  NAME_MAX,
  REASON_MAX,
  RISKS_MAX,
  PART_MAX,
  isPlanKind,
  isCheckMethod,
  checklistItems,
  normalizeCheckName
} = require('../../../constants/precheck-plan');
const { PART_MAX: TEARDOWN_PART_MAX, REASON_MAX: TEARDOWN_REASON_MAX, INSPECT_TARGET_MAX } = require('../../../constants/teardown');
const { buildPlanView, effectiveCheck, latestPlanRows, roadTestOf } = require('../domain/precheck-plan');
const teardownDomain = require('../domain/teardown');

const SYMPTOM_GROUP_NAME = '症状检测';
const ROAD_TARGET_KEY = 'road_test';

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

// 编排依据只取接车事实：诉求变了就是新的一版。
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

function buildPrompt(facts) {
  return [
    '你是汽车维修门店的预检编排助手。门店的预检固定项已经确定，店员会照常逐项检查；你只负责依据车主诉求/症状，给出固定项之外还需要针对性检查的项目。',
    '规则：',
    '1. 只写与诉求/症状直接相关的检测项，每项写清查什么、为什么查（依据症状推测的故障点位）、怎么查。',
    '2. 怎么查用 method 表示：visual=目视/听诊，lift=举升检查，road=路试，teardown=需拆检。',
    '3. 只有不拆就看不到、也无法确诊时才用 teardown；teardown 项必须写明 part（拆哪些部位）、teardownWhy（为什么必须拆）、lookFor（拆完看什么），并给出 risks（可预见风险）。',
    '4. 你不判断检查结果，不预填正常或异常，不定价，不下安全结论，也不替车主做决定。',
    '5. 不要写预检固定项里已有的项目；没有需要补充的检测项就返回空数组。',
    `6. 最多 ${MAX_SYMPOM_CHECKS} 项，名称不能重复。`,
    '7. 同时判断本次是否需要路试：诉求或症状与行驶中的表现有关（异响、跑偏、抖动、制动、加速、换挡等）时 roadTest.required 为 true，否则为 false；必须写明理由。',
    '8. 预检固定项已经覆盖的内容不要再写：如果某个检测项与任一固定项检查的是同一个对象（换了说法、只是更细的同一部件都算重复），不要输出它；确实与某个固定项重复但仍写了出来时，把该固定项的 key 填进 fixedItemKey，系统会自动去重；不确定是否重复就留空。',
    '只输出 JSON：{"checks":[{"name":"查什么","why":"为什么查","method":"visual|lift|road|teardown","part":"","teardownWhy":"","lookFor":"","risks":"","fixedItemKey":"","confidence":"high|medium|low"}],'
      + '"roadTest":{"required":true,"reason":"理由","confidence":"high|medium|low"}}',
    `车主诉求：${facts.demand || '未填写'}`,
    `故障出现时间与条件：${facts.symptomCondition || '未填写'}`,
    `车辆：${[facts.brand, facts.model, facts.modelYear].filter(Boolean).join(' ') || '未填写'}；进店里程：${facts.mileage} 公里`,
    `预检固定项（不得重复；fixedItemKey 只能填这里的 key）：\n${checklistItems().map((entry) => `- ${entry.groupName}｜${entry.key}｜${entry.name}`).join('\n')}`
  ].join('\n');
}

// 解析 AI 检测项：缺名称、缺理由或方式不明的行不记为判断；与预检固定项重复的、或彼此重复的行直接去重；
// 需拆检却没写清拆哪里、为什么必须拆、拆完看什么的行不记为判断。
function parsePlan(content) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, 'AI 检测清单无法解析，可按默认清单检查', 'AI_INVALID_RESPONSE');
  }
  const fixedItems = checklistItems();
  const fixedByName = new Map(fixedItems.map((entry) => [normalizeCheckName(entry.name), entry]));
  const fixedByKey = new Map(fixedItems.map((entry) => [entry.key, entry]));
  const checks = [];
  const undecided = [];
  const deduped = [];
  const landedNames = [];
  (Array.isArray(parsed.checks) ? parsed.checks : []).forEach((row) => {
    if (checks.length >= MAX_SYMPOM_CHECKS) return;
    const name = cleanText(row && row.name, NAME_MAX);
    const why = cleanText(row && row.why, REASON_MAX);
    const method = cleanText(row && row.method, 20);
    if (name.length < 2 || !why || !isCheckMethod(method)) {
      if (name) undecided.push(name);
      return;
    }
    const normalized = normalizeCheckName(name);
    // 与预检固定项重复：换个说法也算重复；AI 自己标了对应固定项的同样去重，展示前就不进清单。
    const overlapKey = cleanText(row && row.fixedItemKey, 80);
    const fixedHit = fixedByName.get(normalized) || (overlapKey ? fixedByKey.get(overlapKey) : null);
    if (fixedHit) {
      deduped.push({ name, fixedItem: fixedHit.name });
      return;
    }
    // AI 项之间重复：只保留第一条。
    if (landedNames.some((existing) => existing === normalized
      || existing.includes(normalized) || normalized.includes(existing))) {
      deduped.push({ name, fixedItem: '' });
      return;
    }
    const check = { name, why, method, confidence: normalizeConfidence(row && row.confidence) };
    if (method === 'teardown') {
      const part = cleanText(row && row.part, PART_MAX);
      const teardownReason = cleanText(row && row.teardownWhy, REASON_MAX);
      const lookFor = cleanText(row && row.lookFor, REASON_MAX);
      if (!part || !teardownReason || !lookFor) {
        undecided.push(name);
        return;
      }
      check.part = part;
      check.teardownReason = teardownReason;
      check.lookFor = lookFor;
      check.risks = cleanText(row && row.risks, RISKS_MAX);
    }
    landedNames.push(normalized);
    checks.push(check);
  });

  const rawRoad = parsed.roadTest && typeof parsed.roadTest === 'object' ? parsed.roadTest : null;
  const roadReason = cleanText(rawRoad && rawRoad.reason, REASON_MAX);
  const roadTest = rawRoad && typeof rawRoad.required === 'boolean' && roadReason
    ? { required: rawRoad.required, reason: roadReason, confidence: normalizeConfidence(rawRoad.confidence) }
    : null;

  return { checks, undecided, deduped, roadTest };
}

async function requestPlan(facts, options = {}) {
  const ai = options.aiConfig || config.precheckAi;
  if (!ai || ai.enabled === false || !ai.baseUrl || !ai.apiKey) {
    throw new HttpError(503, 'AI 检测清单尚未配置，可按默认清单检查', 'AI_NOT_CONFIGURED');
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
    if (!response.ok) throw new HttpError(502, 'AI 检测清单暂时不可用，可按默认清单检查', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 检测清单超时，可按默认清单检查', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 检测清单暂时不可用，可按默认清单检查', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function loadPlanOrder(orderId, storeId, db) {
  const order = await db.repairOrder.findFirst({
    where: { id: orderId, storeId },
    include: {
      vehicle: { select: { brand: true, model: true, modelYear: true } },
      inspectionItems: { select: { id: true, name: true, result: true } },
      teardownItems: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
      diagnosticAuthorizations: { orderBy: { createdAt: 'desc' } },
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

// 完成预检时的校验依据：本次是否需要路试。未判断时本次不安排路试。
async function roadTestRequired(db, orderId) {
  return roadTestOf(latestPlanRows(await loadPlanRows(db, orderId))).required;
}

function canGeneratePlan(order) {
  if (order.deliveredAt || order.cancelledAt || order.precheckCompletedAt) return false;
  return !(order.quotes || []).some((quote) => ['sent', 'confirmed', 'paid'].includes(quote.status));
}

function authorizationStatusLabel(status) {
  if (status === 'confirmed') return '车主已授权';
  if (status === 'pending') return '待车主确认';
  return '未发起授权';
}

// 同一份清单里的拆检项：部位、为什么必须拆、拆完看什么、授权状态与拆后结论。
function teardownItemViews(order) {
  const authorizations = (order.diagnosticAuthorizations || []).filter((item) => item.kind === 'disassembly');
  return (order.teardownItems || []).map((item) => {
    const view = teardownDomain.itemView(item, authorizations, { signedPhotos: false });
    return {
      id: view.id,
      part: view.part,
      reason: view.reason,
      inspectTarget: view.inspectTarget,
      sourceLabel: view.sourceLabel,
      sourceItemName: view.sourceItemName,
      result: view.result,
      resultLabel: view.resultLabel,
      finding: view.finding,
      authorizationId: view.authorizationId,
      authorizationStatus: view.authorizationStatus,
      authorizationStatusLabel: authorizationStatusLabel(view.authorizationStatus),
      recordable: view.recordable
    };
  });
}

function planViewOf(order, rows) {
  const facts = planFacts(order);
  return Object.assign(buildPlanView(rows, {
    currentInputHash: aiJudgments.inputHashOf(facts),
    itemNames: new Set((order.inspectionItems || []).map((item) => item.name)),
    teardownParts: new Map((order.teardownItems || []).map((item) => [item.part, item.id]))
  }), {
    canGenerate: canGeneratePlan(order) && !!facts.demand,
    teardownItems: teardownItemViews(order)
  });
}

async function getPlan(orderId, auth, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return planViewOf(order, await loadPlanRows(db, orderId));
}

// 非拆检项写入检查项，店员照常逐项记录结果（拆前结论）。
async function ensureCheckItem(db, orderId, name) {
  const itemName = cleanText(name, NAME_MAX);
  if (!itemName) return;
  const existing = await db.inspectionItem.findFirst({ where: { orderId, name: itemName }, select: { id: true } });
  if (existing) return;
  const maxSort = await db.inspectionItem.aggregate({ _max: { sortOrder: true }, where: { orderId } });
  await db.inspectionItem.create({
    data: {
      id: `i_${crypto.randomUUID()}`,
      orderId,
      name: itemName,
      groupName: SYMPTOM_GROUP_NAME,
      sortOrder: (maxSort._max.sortOrder === null || maxSort._max.sortOrder === undefined
        ? -1
        : maxSort._max.sortOrder) + 1
    }
  });
}

// 需拆检项写入拆检清单：未获车主授权前不能拆、不能记录结果。
async function ensureTeardownItem(db, orderId, check) {
  const part = cleanText(check.part, TEARDOWN_PART_MAX);
  if (!part) return;
  const existing = await db.teardownItem.findFirst({ where: { orderId, part }, select: { id: true } });
  if (existing) return;
  const maxSort = await db.teardownItem.aggregate({ _max: { sortOrder: true }, where: { orderId } });
  await db.teardownItem.create({
    data: {
      id: `ti_${crypto.randomUUID()}`,
      orderId,
      part,
      reason: cleanText(check.teardownReason, TEARDOWN_REASON_MAX),
      inspectTarget: cleanText(check.lookFor, INSPECT_TARGET_MAX),
      source: 'symptom',
      sourceItemName: cleanText(check.name, 100),
      sortOrder: (maxSort._max.sortOrder === null || maxSort._max.sortOrder === undefined
        ? -1
        : maxSort._max.sortOrder) + 1
    }
  });
}

async function landCheck(db, orderId, check) {
  if (!check.name) return;
  if (check.requiresTeardown) await ensureTeardownItem(db, orderId, check);
  else await ensureCheckItem(db, orderId, check.name);
}

// 店员删除过的项目不再自动加回。
async function removedCheckNames(db, orderId) {
  const rows = await db.aiJudgment.findMany({
    where: { orderId, stage: 'precheck', kind: PLAN_KIND_CHECK, status: 'rejected' }
  });
  return new Set(rows.map((row) => row.targetKey));
}

async function generatePlan(orderId, auth, payload = {}, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  if (!canGeneratePlan(order)) throw conflict('工单已结束、预检已完成或报价已发出，检测清单不能再编排');
  const facts = planFacts(order);
  if (!facts.demand) throw badRequest('请先登记车主诉求，再让 AI 编排检测清单');

  const existing = await loadPlanRows(db, orderId);
  const inputHash = aiJudgments.inputHashOf(facts);
  // 同一份接车事实已有编排时直接复用，不重复消耗；店员明确要求重来时才重新生成。
  if (!payload.force && existing.some((row) => row.inputHash === inputHash)) {
    return planViewOf(order, existing);
  }

  const content = await requestPlan(facts, options);
  const plan = parsePlan(content);
  if (!plan.checks.length && !plan.roadTest) {
    return Object.assign(planViewOf(order, existing), {
      empty: true,
      undecided: plan.undecided,
      deduped: plan.deduped.length,
      message: plan.deduped.length
        ? 'AI 给出的检测项与预检固定项重复，已自动去重'
        : 'AI 没有给出需要补充的检测项，可按默认清单检查'
    });
  }
  const ai = options.aiConfig || config.precheckAi;
  const model = ai && ai.model ? ai.model : '';
  const entries = plan.checks.map((check) => ({
    stage: 'precheck',
    kind: PLAN_KIND_CHECK,
    targetKey: check.name,
    input: facts,
    payload: {
      name: check.name,
      why: check.why,
      method: check.method,
      part: check.part || '',
      teardownReason: check.teardownReason || '',
      lookFor: check.lookFor || '',
      risks: check.risks || ''
    },
    reason: check.why,
    confidence: check.confidence,
    // 拆检范围直接决定车主被授权的内容，按涉及价格留痕。
    risk: check.method === 'teardown' ? 'price' : '',
    model
  }));
  if (plan.roadTest) {
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_ROAD,
      targetKey: ROAD_TARGET_KEY,
      input: facts,
      payload: { required: plan.roadTest.required },
      reason: plan.roadTest.reason,
      confidence: plan.roadTest.confidence,
      risk: '',
      model
    });
  }

  const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
  const removed = await removedCheckNames(db, orderId);
  const actorName = auth.actorName || auth.name || '门店员工';
  for (const row of saved.judgments) {
    const skipped = row.kind === PLAN_KIND_CHECK && removed.has(row.targetKey);
    // AI 推荐项直接进入清单，判断记为已采纳；店员删除过的项记为已否决，不再加回。
    await db.aiJudgment.update({
      where: { id: row.id },
      data: {
        status: skipped ? 'rejected' : 'accepted',
        decidedByName: actorName,
        decidedAt: new Date(),
        decisionNote: skipped ? '店员此前已删除，不再自动加回' : 'AI 推荐项自动加入清单'
      }
    });
  }
  for (const check of plan.checks) {
    if (removed.has(check.name)) continue;
    await landCheck(db, orderId, {
      name: check.name,
      requiresTeardown: check.method === 'teardown',
      part: check.part,
      teardownReason: check.teardownReason,
      lookFor: check.lookFor
    });
  }
  await recordAudit(db, {
    auth,
    orderId,
    action: 'ai.precheck_plan_generated',
    text: `AI 依据车主诉求编排检测清单：新增 ${plan.checks.length - [...removed].filter((name) => plan.checks.some((check) => check.name === name)).length} 项`
      + (plan.roadTest ? `；本次${plan.roadTest.required ? '需要' : '不需要'}路试` : '')
  });

  // 落库后重新读取工单：清单视图必须反映刚写入的检查项与拆检项，页面据此把它们显示出来。
  const latestOrder = await loadPlanOrder(orderId, auth.storeId, db);
  const view = planViewOf(latestOrder, await loadPlanRows(db, orderId));
  return Object.assign(view, {
    undecided: plan.undecided,
    deduped: plan.deduped.length,
    skipped: saved.skipped.length
  });
}

async function assertPlanJudgment(db, orderId, judgmentId) {
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (row.stage !== 'precheck' || !isPlanKind(row.kind)) throw badRequest('这条判断不属于预检检测清单编排');
  return row;
}

// 店员删除 AI 推荐项：清单里去掉，AI 判断记为否决留痕。
async function removePlanItem(orderId, judgmentId, auth, options = {}) {
  const db = client(options);
  const row = await assertPlanJudgment(db, orderId, judgmentId);
  if (row.kind !== PLAN_KIND_CHECK) throw badRequest('路试是否要做由车主诉求决定，不能单独删除');
  if (row.status === 'rejected') throw conflict('这个项目已经删除');
  const check = effectiveCheck(row);
  if (check.requiresTeardown) {
    const item = await db.teardownItem.findFirst({ where: { orderId, part: check.part } });
    if (item) {
      if (item.authorizationId) {
        throw conflict(`「${check.part}」已随拆检授权发给车主，不能删除；范围有变请重新发起授权`);
      }
      await db.teardownItem.delete({ where: { id: item.id } });
    }
  } else {
    const item = await db.inspectionItem.findFirst({ where: { orderId, name: check.name } });
    if (item) {
      if (item.result) throw conflict(`「${check.name}」已记录检查结果，请先清空结果再删除`);
      await db.inspectionItem.delete({ where: { id: item.id } });
    }
  }
  const actorName = auth.actorName || auth.name || '门店员工';
  await db.aiJudgment.update({
    where: { id: row.id },
    data: {
      status: 'rejected',
      decidedById: auth.employeeId || '',
      decidedByName: actorName,
      decidedAt: new Date(),
      decisionNote: '店员删除'
    }
  });
  await recordAudit(db, {
    auth,
    orderId,
    action: 'ai.judgment_rejected',
    text: `店员${actorName}删除了 AI 推荐的检测项「${check.name}」`
  });
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return planViewOf(order, await loadPlanRows(db, orderId));
}

module.exports = {
  SYMPTOM_GROUP_NAME,
  planFacts,
  buildPrompt,
  parsePlan,
  requestPlan,
  loadPlanRows,
  roadTestRequired,
  getPlan,
  generatePlan,
  removePlanItem
};
