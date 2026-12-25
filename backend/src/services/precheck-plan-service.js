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
  PLAN_KIND_HINT,
  PLAN_KIND_DIAGNOSIS,
  PLAN_KINDS,
  MAX_SYMPOM_CHECKS,
  NAME_MAX,
  REASON_MAX,
  RISKS_MAX,
  PART_MAX,
  HINT_MAX,
  isPlanKind,
  isCheckMethod,
  checklistItems,
  hintTextOf,
  normalizeCheckName,
  normalizePartKey,
  fixedItemByPart
} = require('../../../constants/precheck-plan');
const { PART_MAX: TEARDOWN_PART_MAX, REASON_MAX: TEARDOWN_REASON_MAX, INSPECT_TARGET_MAX } = require('../../../constants/teardown');
const { buildPlanView, effectiveCheck, latestPlanRows, roadTestOf } = require('../domain/precheck-plan');
const teardownDomain = require('../domain/teardown');

const SYMPTOM_GROUP_NAME = '症状检测';
const ROAD_TARGET_KEY = 'road_test';
const DIAGNOSIS_TARGET_KEY = 'diagnosis';
// 诊断建议的下一步动作类型：上仪器（不拆件）与拆检严格区分，避免绕过拆检授权。
const DIAGNOSIS_ACTIONS = ['road_test', 'instrument', 'disassembly', 'repair', 'recheck'];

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

// 编排依据取接车事实与本次已记录的异常发现：诉求变了、或检查中发现了新症状，都是新的一版。
// suppliedFindings 为页面当前本地记录的异常发现（尚未落库时也能让本轮编排基于最新症状）；缺省回落到工单已存记录。
function planFacts(order, suppliedFindings) {
  const vehicle = order.vehicle || {};
  const supplied = (Array.isArray(suppliedFindings) ? suppliedFindings : [])
    .map((item) => ({ ...item, result: 'abnormal' }));
  const sourceItems = supplied.length ? supplied : (order.inspectionItems || []);
  const findings = sourceItems
    .filter((item) => item && item.result === 'abnormal')
    .map((item) => ({
      name: cleanText(item.name, 60),
      bodyPart: cleanText(item.bodyPart, 120),
      note: cleanText(item.note, 500)
    }))
    .filter((f) => f.name);
  // 拆检发现同样是诊断依据（含仪器/拆后确认到的现象），一并给模型做下一轮分析。
  (order.teardownItems || []).forEach((item) => {
    if (item && item.result && String(item.finding || '').trim()) {
      findings.push({
        name: cleanText(`拆检·${item.part || item.name || ''}`, 60),
        bodyPart: cleanText(item.part, 120),
        note: cleanText(item.finding, 500)
      });
    }
  });
  findings.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  return {
    demand: cleanText(order.ownerRequest, 300),
    symptomCondition: cleanText(order.symptomCondition, 300),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    modelYear: cleanText(vehicle.modelYear, 20),
    mileage: Number(order.intakeMileage) || 0,
    findings
  };
}

// 清单编排规则（预检卡片与对话框共用）；诊断规则只给预检卡片用，避免对话框输出结构混入 diagnosis。
function checkListRules() {
  return [
    '只写与诉求/症状直接相关的检测内容，每项写清查什么、为什么查（依据症状推测的故障点位）、怎么查。',
    '怎么查用 method 表示：visual=目视/听诊，lift=举升检查，road=路试，teardown=需拆检。',
    '只有不拆就看不到、也无法确诊时才用 teardown；teardown 项必须写明 part（拆哪些部位）、teardownWhy（为什么必须拆）、lookFor（拆完看什么），并给出 risks（可预见风险）。',
    '你不判断检查结果，不预填正常或异常，不定价，不下安全结论，也不替车主做决定。',
    '一个检测项目最多出现一次，按部位分：一个部位最多一项；固定项已有的部位（包括路试固定项：异响、跑偏、抖动、制动效果）以及本次已预检并记录过结果的固定部位，不再输出成新的 checks 项；AI 推荐的各项之间同一部位也只能保留一项。',
    '固定项已有的部位，如果认为有必要强调在某些特定情况下加强检测，写进 hints：fixedItemKey 填对应固定项的 key，text 写具体检测方法（在什么工况下、怎么操作、重点看/听什么），供店员照着做；页面会在对应固定项旁显示「AI 说明」，不另开检测项。',
    '只有固定项真正覆盖不了的新部位才写进 checks：每项必须写明 part（部位）和 beyondFixed（固定项为什么覆盖不了），写不出 beyondFixed 的不要输出；不要用 relatedFixedItemKey 表达同部位补充，同部位加强建议统一写 hints。',
    `checks 最多 ${MAX_SYMPOM_CHECKS} 项，名称不能重复；固定项同部位的建议不要写进 checks，统一写进 hints。`,
    '同时判断本次是否需要路试：诉求或症状与行驶中的表现有关（异响、跑偏、抖动、制动、加速、换挡等）或路试有助于区分排查方向时 roadTest.required 为 true，否则为 false；必须写明理由。路试对店员是可选项。',
    '已记录的检查发现是本次已知症状：围绕其尚未覆盖的部位补充检测点，不要把已记录项重复写成新的 checks 或 hints。'
  ];
}

function diagnosisRules() {
  return [
    '先诊断、后清单：先根据车主诉求与已记录的检查发现，给出症状归纳和待排查方向（diagnosis），再决定是否需要补充针对性检测清单。',
    '诊断措辞是待验证的排查方向，不是故障定论：写清「依据哪些已知现象、往哪个方向查」，不要断言「就是某件坏了」，不判断安全结论、不定价。',
    '如果车辆信息、诉求和已记录检查项里没有任何异常信号（例如常规保养、各项正常），输出 diagnosis 为 null、checks 和 hints 为空数组、roadTest 为 null，不要硬找问题。',
    '当症状描述笼统或现有检查信息不足以精确排查时，照常给出可能原因方向和诊断方法，并把 needMoreInfo.needed 设为 true，askText 用一句直白的话告诉店员建议补什么（例如做路试确认出现工况、举升检查底盘、上仪器读故障码，或向车主补充故障出现条件）；此时 needMoreInfo.needed 为 true 不要硬凑 checks，checks 和 hints 留空数组。',
    '下一步动作 action 只能是 road_test（路试确认）、instrument（不拆件的上仪器检测，如读故障码/油压/电压测试）、disassembly（拆件检查）、repair（已基本定位，建议修复方案）、recheck（补充工况或复测）之一；上仪器检测与拆检严格区分，不要混写。',
    '已基本定位（located=true）时给出 repairAdvice（修复方向），不要再堆无目的加查项。'
  ];
}

function planRules(options = {}) {
  return options.onlyChecks ? checkListRules() : [...diagnosisRules(), ...checkListRules()];
}

function buildPrompt(facts) {
  return [
    '你是汽车维修门店的预检诊断与检测清单编排助手。门店预检固定项已由店员逐项检查，你的任务是：先诊断症状与检测方向，再给出固定项之外真正需要的针对性检测清单。',
    '规则：',
    ...planRules().map((rule, index) => `${index + 1}. ${rule}`),
    '只输出 JSON：{"diagnosis":{"symptomSummary":"一句话归纳已知症状与现象","directions":[{"title":"排查方向名称","rationale":"依据哪些现象指向这里","action":"road_test|instrument|disassembly|repair|recheck","actionText":"具体怎么查或怎么做","confidence":"high|medium|low","located":false}],"roadTestAdvice":{"suggested":true,"reason":"为什么建议路试"},"needMoreInfo":{"needed":false,"askText":""},"repairAdvice":""}|null,'
      + '"checks":[{"name":"查什么（含工况）","part":"部位","purpose":"诊断目的：要确认什么","beyondFixed":"固定项为什么覆盖不了","method":"visual|lift|road|teardown","teardownWhy":"","lookFor":"","risks":"","confidence":"high|medium|low"}],'
      + '"hints":[{"fixedItemKey":"固定项 key","text":"什么工况下怎么操作、重点看/听什么","confidence":"high|medium|low"}],'
      + '"roadTest":{"required":true,"reason":"理由","confidence":"high|medium|low"}}',
    `车主诉求：${facts.demand || '未填写（如常规保养）'}`,
    `故障出现时间与条件：${facts.symptomCondition || '未填写'}`,
    ...(facts.focusNote ? [`店员本次特别想确认的问题：${facts.focusNote}`] : []),
    `本次已记录的检查发现与拆检发现（已知症状，不要重复列为新检测项）：${facts.findings.length ? facts.findings.map((f) => `${f.name}${f.bodyPart ? `（${f.bodyPart}）` : ''}${f.note ? `：${f.note}` : ''}`).join('；') : '暂无'}`,
    `车辆：${[facts.brand, facts.model, facts.modelYear].filter(Boolean).join(' ') || '未填写'}；进店里程：${facts.mileage} 公里`,
    `预检固定项（hints.fixedItemKey 只能填这里的 key）：\n${checklistItems().map((entry) => `- ${entry.groupName}｜${entry.key}｜${entry.name}`).join('\n')}`
  ].join('\n');
}

// 解析 AI 编排：一个部位最多一项；固定项已有同一部位的不再另开检测项，改为写在该固定项下的加强提示。
// 缺名称、缺诊断目的、方式不明或写不清「固定项为什么覆盖不了」的 checks 行不记为判断。
function parsePlan(content) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, 'AI 检测清单无法解析，可按默认清单检查', 'AI_INVALID_RESPONSE');
  }
  const fixedItems = checklistItems();
  const fixedByName = new Map(fixedItems.map((entry) => [normalizeCheckName(entry.name), entry]));
  const fixedByKey = new Map(fixedItems.map((entry) => [entry.key, entry]));
  const checks = [];
  const hintByKey = new Map();
  const addHint = (fixedItemKey, text, confidence) => {
    const entry = fixedByKey.get(fixedItemKey);
    const hintText = cleanText(text, HINT_MAX);
    if (!entry || hintText.length < 2) return;
    const existing = hintByKey.get(entry.key);
    if (existing) {
      if (!existing.text.includes(hintText)) {
        existing.text = cleanText(`${existing.text}；${hintText}`, HINT_MAX);
      }
      return;
    }
    hintByKey.set(entry.key, {
      fixedItemKey: entry.key,
      fixedItemName: entry.name,
      text: hintText,
      confidence: normalizeConfidence(confidence)
    });
  };
  (Array.isArray(parsed.hints) ? parsed.hints : []).slice(0, 20).forEach((row) => {
    if (!row || typeof row !== 'object') return;
    const rawKey = cleanText(row.fixedItemKey || row.key, 80);
    const text = cleanText(row.text || row.hint || row.advice || row.suggestion, HINT_MAX);
    const entry = fixedByKey.get(rawKey)
      || fixedByName.get(normalizeCheckName(rawKey))
      || fixedByName.get(normalizeCheckName(row.fixedItemName || ''));
    if (!entry) return;
    addHint(entry.key, text, row.confidence);
  });
  const undecided = [];
  const deduped = [];
  const landedNames = new Set();
  const landedParts = new Set();
  (Array.isArray(parsed.checks) ? parsed.checks : []).forEach((row) => {
    if (checks.length >= MAX_SYMPOM_CHECKS) return;
    if (!row || typeof row !== 'object') return;
    const name = cleanText(row.name, NAME_MAX);
    const purpose = cleanText(row.purpose, REASON_MAX);
    const beyondFixed = cleanText(row.beyondFixed, REASON_MAX);
    const method = cleanText(row.method, 20);
    if (name.length < 2 || !purpose || !isCheckMethod(method)) {
      if (name) undecided.push(name);
      return;
    }
    const normalized = normalizeCheckName(name);
    // AI 照抄了固定项：名称完全相同，去重。
    const fixedHit = fixedByName.get(normalized);
    if (fixedHit) {
      deduped.push({ name, fixedItem: fixedHit.name });
      return;
    }
    // AI 项之间名称完全相同：只保留第一条。
    if (landedNames.has(normalized)) {
      deduped.push({ name, fixedItem: '' });
      return;
    }
    if (!beyondFixed) {
      undecided.push(name);
      return;
    }
    const relatedKey = cleanText(row.relatedFixedItemKey, 80);
    const relatedFixed = fixedByKey.get(relatedKey) || null;
    const part = cleanText(row.part, PART_MAX);
    const confidence = normalizeConfidence(row && row.confidence);
    // 非拆检项与固定项同部位（或标注了固定项）：不另开项目，写成该固定项标题下的加强提示。
    if (method !== 'teardown') {
      const fixedTarget = relatedFixed
        || fixedItemByPart(name, { method })
        || fixedItemByPart(part, { method });
      if (fixedTarget) {
        addHint(fixedTarget.key, hintTextOf(name), row.confidence);
        deduped.push({ name, fixedItem: fixedTarget.name, hint: true });
        return;
      }
    }
    if (method === 'teardown') {
      const teardownReason = cleanText(row.teardownWhy, REASON_MAX);
      const lookFor = cleanText(row.lookFor, REASON_MAX);
      if (!part || !teardownReason || !lookFor) {
        undecided.push(name);
        return;
      }
      const partKey = normalizePartKey(part);
      if (landedParts.has(partKey)) {
        deduped.push({ name, fixedItem: '', samePart: true });
        return;
      }
      landedNames.add(normalized);
      landedParts.add(partKey);
      checks.push({
        name,
        purpose,
        beyondFixed,
        method,
        part,
        teardownReason,
        lookFor,
        risks: cleanText(row.risks, RISKS_MAX),
        relatedFixedItemKey: relatedFixed ? relatedFixed.key : '',
        confidence
      });
      return;
    }
    // AI 推荐项之间同一部位只留一项。
    const partKey = normalizePartKey(part || name);
    if (partKey && landedParts.has(partKey)) {
      deduped.push({ name, fixedItem: '', samePart: true });
      return;
    }
    landedNames.add(normalized);
    if (partKey) landedParts.add(partKey);
    checks.push({
      name,
      purpose,
      beyondFixed,
      method,
      part,
      relatedFixedItemKey: relatedFixed ? relatedFixed.key : '',
      confidence
    });
  });

  const rawRoad = parsed.roadTest && typeof parsed.roadTest === 'object' ? parsed.roadTest : null;
  const roadReason = cleanText(rawRoad && rawRoad.reason, REASON_MAX);
  const roadTest = rawRoad && typeof rawRoad.required === 'boolean' && roadReason
    ? { required: rawRoad.required, reason: roadReason, confidence: normalizeConfidence(rawRoad.confidence) }
    : null;

  const diagnosis = parseDiagnosis(parsed.diagnosis);
  // 症状笼统、需补描述/路试时：只给方向与方法，不硬凑清单。
  const holdChecks = !!(diagnosis && diagnosis.needMoreInfo.needed);
  return {
    diagnosis,
    checks: holdChecks ? [] : checks,
    hints: holdChecks ? [] : [...hintByKey.values()],
    undecided,
    deduped,
    roadTest
  };
}

function parseDiagnosis(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const directions = (Array.isArray(raw.directions) ? raw.directions : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = cleanText(item.title, 60);
      const rationale = cleanText(item.rationale, 300);
      const actionText = cleanText(item.actionText, 300);
      if (!title && !rationale && !actionText) return null;
      const rawAction = cleanText(item.action, 20);
      return {
        title: title || '待排查方向',
        rationale,
        action: DIAGNOSIS_ACTIONS.includes(rawAction) ? rawAction : 'instrument',
        actionText,
        confidence: normalizeConfidence(item.confidence),
        located: item.located === true
      };
    })
    .filter(Boolean)
    .slice(0, 5);
  const roadRaw = raw.roadTestAdvice && typeof raw.roadTestAdvice === 'object' ? raw.roadTestAdvice : null;
  const infoRaw = raw.needMoreInfo && typeof raw.needMoreInfo === 'object' ? raw.needMoreInfo : null;
  const needMoreInfo = {
    needed: !!(infoRaw && infoRaw.needed),
    askText: cleanText(infoRaw && infoRaw.askText, 300)
  };
  const roadTestAdvice = {
    suggested: !!(roadRaw && roadRaw.suggested),
    reason: cleanText(roadRaw && roadRaw.reason, 300),
    optional: true
  };
  const diagnosis = {
    symptomSummary: cleanText(raw.symptomSummary, 200),
    directions,
    roadTestAdvice,
    needMoreInfo,
    repairAdvice: cleanText(raw.repairAdvice, 300)
  };
  if (!diagnosis.symptomSummary && !directions.length && !needMoreInfo.askText && !diagnosis.repairAdvice
    && !roadTestAdvice.suggested) {
    return null;
  }
  return diagnosis;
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
        max_tokens: 2600,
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
      inspectionItems: { select: { id: true, name: true, result: true, bodyPart: true, note: true } },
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

// 诊断段单独落库：同一输入 hash 下强制重试也要覆盖旧诊断（含空结论占位），不能因已拍板状态被跳过。
async function persistDiagnosisRow(db, orderId, order, diagnosisRow, options = {}) {
  const inputHash = aiJudgments.inputHashOf(diagnosisRow.input);
  const existing = (await loadPlanRows(db, orderId)).find((row) =>
    row.kind === PLAN_KIND_DIAGNOSIS && row.targetKey === DIAGNOSIS_TARGET_KEY && row.inputHash === inputHash);
  const values = {
    payload: diagnosisRow.payload,
    reason: diagnosisRow.reason,
    confidence: diagnosisRow.confidence,
    model: diagnosisRow.model
  };
  if (existing) {
    return db.aiJudgment.update({
      where: { id: existing.id },
      // 同步刷新 createdAt，保证 latestPlanRows 按最新批次识别本行。
      data: Object.assign({}, values, { status: 'accepted', decisionNote: diagnosisRow.decisionNote, createdAt: new Date() })
    });
  }
  return db.aiJudgment.create({
    data: Object.assign({
      id: `aj_${crypto.randomUUID()}`,
      orderId,
      stage: 'precheck',
      kind: PLAN_KIND_DIAGNOSIS,
      targetKey: DIAGNOSIS_TARGET_KEY,
      inputHash,
      status: 'accepted',
      decidedById: '',
      decidedByName: '',
      decidedAt: new Date(),
      decisionNote: diagnosisRow.decisionNote,
      risk: ''
    }, values)
  });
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
      source: item.source || '',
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
  const fixedNameByKey = new Map(checklistItems().map((entry) => [entry.key, entry.name]));
  const view = buildPlanView(rows, {
    currentInputHash: aiJudgments.inputHashOf(facts),
    itemNames: new Set((order.inspectionItems || []).map((item) => item.name)),
    teardownParts: new Map((order.teardownItems || []).map((item) => [item.part, item.id]))
  });
  return Object.assign(view, {
    // 补充的是哪一项固定项：同部位项在解析时已归入固定项提示，这里保留给兼容展示。
    checks: view.checks.map((check) => Object.assign({}, check, {
      relatedFixedItemName: fixedNameByKey.get(check.relatedFixedItemKey) || ''
    })),
    fixedHints: (view.fixedHints || []).map((hint) => Object.assign({}, hint, {
      fixedItemName: hint.fixedItemName || fixedNameByKey.get(hint.fixedItemKey) || ''
    })),
    canGenerate: canGeneratePlan(order) && order.aiAssistEnabled !== false,
    aiAssistEnabled: order.aiAssistEnabled !== false,
    teardownItems: teardownItemViews(order)
  });
}

async function getPlan(orderId, auth, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  return planViewOf(order, await loadPlanRows(db, orderId));
}

// 非拆检项写入检查项，店员照常逐项记录结果（拆前结论）。
async function ensureCheckItem(db, orderId, name, bodyPart = '') {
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
      bodyPart: cleanText(bodyPart, 120),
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
  if (order.aiAssistEnabled === false && !options.ignoreSwitch) {
    throw conflict('本单已关闭 AI 参与预检，可在「AI 检测建议」卡片重新开启', 'AI_ASSIST_DISABLED');
  }
  if (!canGeneratePlan(order)) throw conflict('工单已结束、预检已完成或报价已发出，检测清单不能再编排');
  const facts = planFacts(order, payload.findings);
  const focusNote = cleanText(payload.focus, 200);
  if (focusNote) facts.focusNote = focusNote;

  const existing = await loadPlanRows(db, orderId);
  const inputHash = aiJudgments.inputHashOf(facts);
  // 同一份接车事实已有编排时直接复用，不重复消耗；店员明确要求重来时才重新生成。
  if (!payload.force && existing.some((row) => row.inputHash === inputHash)) {
    const reused = planViewOf(order, existing);
    return Object.assign(reused, {
      empty: !reused.diagnosis && !reused.checks.length && !reused.fixedHints.length && !reused.roadTest
    });
  }

  // 对话框这一次调用已经给出编排草稿时直接采用，不再另调模型；否则按诉求与检查发现调模型诊断与编排。
  const supplied = payload && payload.plan ? payload.plan : null;
  const content = supplied
    ? JSON.stringify({
      diagnosis: supplied.diagnosis || null,
      checks: supplied.checks || [],
      hints: supplied.hints || [],
      roadTest: supplied.roadTest || null
    })
    : await requestPlan(facts, options);
  const plan = parsePlan(content);
  const hasRoadDecision = !!plan.roadTest;
  if (!plan.diagnosis && !plan.checks.length && !plan.hints.length && !hasRoadDecision) {
    // 无异常时不输出分析（前端卡片保持原样），但写入一条空诊断行用于同输入防重复消耗。
    await persistDiagnosisRow(db, orderId, order, {
      input: facts,
      payload: { diagnosis: null },
      reason: '暂无异常信号，不输出诊断分析',
      confidence: 'high',
      model: '',
      decisionNote: '暂无异常信号，不输出诊断分析'
    }, options);
    const latestOrder = await loadPlanOrder(orderId, auth.storeId, db);
    return Object.assign(planViewOf(latestOrder, await loadPlanRows(db, orderId)), {
      empty: true,
      undecided: plan.undecided,
      deduped: plan.deduped.length,
      message: plan.deduped.length
        ? 'AI 给出的检测项与预检固定项重复，已自动去重'
        : 'AI 没有给出需要补充的检测项，可按默认清单检查'
    });
  }
  const ai = options.aiConfig || config.precheckAi;
  const model = supplied ? cleanText(payload.model, 40) : (ai && ai.model ? ai.model : '');
  const entries = [];
  plan.checks.forEach((check) => {
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_CHECK,
      targetKey: check.name,
      input: facts,
      payload: {
        name: check.name,
        part: check.part || '',
        purpose: check.purpose,
        beyondFixed: check.beyondFixed,
        relatedFixedItemKey: check.relatedFixedItemKey || '',
        method: check.method,
        teardownReason: check.teardownReason || '',
        lookFor: check.lookFor || '',
        risks: check.risks || ''
      },
      reason: check.purpose,
      confidence: check.confidence,
      // 拆检范围直接决定车主被授权的内容，按涉及价格留痕。
      risk: check.method === 'teardown' ? 'price' : '',
      model
    });
  });
  plan.hints.forEach((hint) => {
    entries.push({
      stage: 'precheck',
      kind: PLAN_KIND_HINT,
      targetKey: hint.fixedItemKey,
      input: facts,
      payload: {
        fixedItemKey: hint.fixedItemKey,
        fixedItemName: hint.fixedItemName || '',
        text: hint.text
      },
      reason: hint.text,
      confidence: hint.confidence,
      risk: '',
      model
    });
  });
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
  if (plan.diagnosis) {
    await persistDiagnosisRow(db, orderId, order, {
      input: facts,
      payload: { diagnosis: plan.diagnosis },
      reason: plan.diagnosis.symptomSummary || 'AI 诊断与检测方向',
      confidence: plan.diagnosis.directions[0] ? plan.diagnosis.directions[0].confidence : 'medium',
      model,
      decisionNote: 'AI 诊断结论与检测方向'
    }, options);
  }

  const saved = entries.length
    ? await aiJudgments.saveJudgments(orderId, entries, auth, options)
    : { judgments: [], skipped: [] };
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
        decisionNote: skipped
          ? '店员此前已删除，不再自动加回'
          : (row.kind === PLAN_KIND_HINT ? 'AI 加强检测提示写在固定项下' : 'AI 推荐项自动加入清单')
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
  const addedChecks = plan.checks.length - [...removed].filter((name) => plan.checks.some((check) => check.name === name)).length;
  await recordAudit(db, {
    auth,
    orderId,
    action: 'ai.precheck_plan_generated',
    text: `${plan.diagnosis ? 'AI 给出诊断与检测方向并编排检测清单' : 'AI 依据车主诉求编排检测清单'}：新增 ${addedChecks} 项`
      + (plan.hints.length ? `；在 ${plan.hints.length} 项固定项下补充加强检测提示` : '')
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

// 对话框「加查建议」纯落库（不调模型，毫秒级返回，避免内部大模型超时）：
// 只加不拆件的检查项，绝不预填检查结果；需拆检的方向走拆检授权，不进普通待检项。
async function addSuggestedChecks(orderId, auth, input = {}, options = {}) {
  const db = client(options);
  const order = await loadPlanOrder(orderId, auth.storeId, db);
  if (!canGeneratePlan(order)) {
    throw conflict('当前工单已完成预检、报价已发出或已结束，不能再往预检清单加新项目；可以直接基于已有结果分析', 'PLAN_LOCKED');
  }
  const rawChecks = Array.isArray(input.checks) ? input.checks.slice(0, 6) : [];
  const fixedNames = new Set(checklistItems().map((entry) => normalizeCheckName(entry.name)));
  const existingItems = order.inspectionItems || [];
  const existingNames = new Set(existingItems.map((item) => normalizeCheckName(item.name)));
  // 已记录过结果的部位视为已查部位，不重复加查。
  const checkedParts = new Set(
    existingItems
      .filter((item) => item.result && item.result !== 'unchecked' && item.bodyPart)
      .map((item) => normalizePartKey(item.bodyPart))
      .filter(Boolean)
  );
  const removed = await removedCheckNames(db, orderId);

  const seen = new Set();
  const landed = [];
  const skipped = [];
  for (const raw of rawChecks) {
    const name = cleanText(raw && raw.name, NAME_MAX);
    const part = cleanText(raw && raw.part, PART_MAX);
    const purpose = cleanText((raw && (raw.purpose || raw.why)) || name, 300);
    const method = ['visual', 'lift', 'road'].includes(raw && raw.method) ? raw.method : 'visual';
    if (!name || !purpose) continue;
    const norm = normalizeCheckName(name);
    if (!norm || seen.has(norm) || fixedNames.has(norm) || existingNames.has(norm) || removed.has(name)) {
      skipped.push(name);
      continue;
    }
    if (part && checkedParts.size && checkedParts.has(normalizePartKey(part))) {
      skipped.push(name);
      continue;
    }
    seen.add(norm);
    landed.push({ name, part, purpose, method });
  }

  if (landed.length) {
    const methodLabels = { visual: '目视检查', lift: '举升检查', road: '路试观察' };
    const inputPayload = { source: 'agent_dialog', names: landed.map((item) => item.name) };
    const entries = landed.map((item) => ({
      stage: 'precheck',
      kind: PLAN_KIND_CHECK,
      targetKey: item.name,
      input: inputPayload,
      payload: {
        name: item.name,
        part: item.part,
        purpose: item.purpose,
        beyondFixed: item.purpose,
        method: item.method,
        methodLabel: methodLabels[item.method] || '目视检查',
        requiresTeardown: false,
        inChecklist: true
      },
      reason: item.purpose,
      confidence: 'medium',
      risk: '',
      model: 'agent_dialog'
    }));
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    const actorName = auth.actorName || auth.name || '门店员工';
    for (const row of saved.judgments || []) {
      await db.aiJudgment.update({
        where: { id: row.id },
        data: {
          status: removed.has(row.targetKey) ? 'rejected' : 'accepted',
          decidedByName: actorName,
          decidedAt: new Date(),
          decisionNote: 'AI 助手对话框建议加查，已加入预检清单'
        }
      });
    }
    for (const item of landed) {
      await ensureCheckItem(db, orderId, item.name, item.part);
    }
    await recordAudit(db, {
      auth,
      orderId,
      action: 'ai.precheck_plan_generated',
      text: `AI 助手对话框补充 ${landed.length} 项建议检查项：${landed.map((item) => item.name).join('、')}`
    });
  }

  return {
    added: landed.map((item) => ({ name: item.name, part: item.part, purpose: item.purpose })),
    skipped: [...new Set(skipped)].slice(0, 10)
  };
}

module.exports = {
  SYMPTOM_GROUP_NAME,
  planFacts,
  planRules,
  buildPrompt,
  parseDiagnosis,
  parsePlan,
  requestPlan,
  loadPlanRows,
  roadTestRequired,
  getPlan,
  generatePlan,
  removePlanItem,
  addSuggestedChecks
};
