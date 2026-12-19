const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { recordAudit } = require('./audit-service');
const {
  isValidStage,
  isValidConfidence,
  requiresIndividualReview,
  isOverridden,
  RISK_KINDS,
  stageLabel,
  confidenceLabel,
  riskLabel,
  decisionStatusLabel
} = require('../../../constants/ai-judgment');

const KIND_MAX = 60;
const TARGET_KEY_MAX = 120;
const REASON_MAX = 500;
const NOTE_MAX = 300;

function client(options) {
  return (options && options.client) || prisma;
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// 键顺序不同但内容相同的输入必须得到同一个指纹，否则「否决后不再重试」会失效。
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

function inputHashOf(input) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(input === undefined ? null : input))).digest('hex');
}

function normalizeEntry(entry) {
  const source = entry || {};
  const stage = cleanText(source.stage, 30);
  if (!isValidStage(stage)) throw badRequest('未知的 AI 判断环节');
  const kind = cleanText(source.kind, KIND_MAX);
  if (!kind) throw badRequest('请填写 AI 判断类型');
  const reason = cleanText(source.reason, REASON_MAX);
  if (!reason) throw badRequest('AI 判断必须写明依据');
  const confidence = cleanText(source.confidence, 10) || 'medium';
  if (!isValidConfidence(confidence)) throw badRequest('未知的把握程度');
  const risk = cleanText(source.risk, 10);
  if (risk && !RISK_KINDS.includes(risk)) throw badRequest('未知的风险类别');
  if (source.payload === undefined || source.payload === null) throw badRequest('AI 判断缺少结论内容');
  return {
    stage,
    kind,
    targetKey: cleanText(source.targetKey, TARGET_KEY_MAX),
    inputHash: inputHashOf(source.input),
    payload: source.payload,
    reason,
    confidence,
    risk,
    model: cleanText(source.model, 120)
  };
}

function judgmentView(row) {
  return {
    id: row.id,
    stage: row.stage,
    stageLabel: stageLabel(row.stage),
    kind: row.kind,
    targetKey: row.targetKey || '',
    payload: row.payload,
    reason: row.reason || '',
    confidence: row.confidence,
    confidenceLabel: confidenceLabel(row.confidence),
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk),
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    override: row.override || null,
    overridden: isOverridden(row),
    decidedByName: row.decidedByName || '',
    decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : '',
    decisionNote: row.decisionNote || '',
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ''
  };
}

async function assertOrder(orderId, storeId, db) {
  const order = await db.repairOrder.findFirst({
    where: { id: orderId, storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  return order;
}

// AI 写入判断：同一输入只保留一条；已被否决或已确认的同一输入不再覆盖。
async function saveJudgments(orderId, entries, auth, options = {}) {
  const db = client(options);
  await assertOrder(orderId, auth.storeId, db);
  if (!Array.isArray(entries) || !entries.length) throw badRequest('没有需要记录的 AI 判断');
  const normalized = entries.map(normalizeEntry);
  const saved = [];
  const skipped = [];
  for (const entry of normalized) {
    const where = {
      orderId_stage_kind_targetKey_inputHash: {
        orderId,
        stage: entry.stage,
        kind: entry.kind,
        targetKey: entry.targetKey,
        inputHash: entry.inputHash
      }
    };
    const existing = await db.aiJudgment.findUnique({ where });
    if (existing && existing.status !== 'pending') {
      // 店员已经拍过板的同一输入不重试，避免反复给出已被否掉的答案。
      skipped.push(judgmentView(existing));
      continue;
    }
    const values = {
      payload: entry.payload,
      reason: entry.reason,
      confidence: entry.confidence,
      risk: entry.risk,
      model: entry.model
    };
    const row = existing
      ? await db.aiJudgment.update({ where: { id: existing.id }, data: values })
      : await db.aiJudgment.create({ data: Object.assign({ id: `aj_${crypto.randomUUID()}`, orderId }, entry) });
    saved.push(judgmentView(row));
  }
  return { judgments: saved, skipped };
}

async function listJudgments(orderId, auth, filters = {}, options = {}) {
  const db = client(options);
  await assertOrder(orderId, auth.storeId, db);
  const where = { orderId };
  if (filters.stage) {
    if (!isValidStage(filters.stage)) throw badRequest('未知的 AI 判断环节');
    where.stage = filters.stage;
  }
  if (filters.status) where.status = filters.status;
  const rows = await db.aiJudgment.findMany({
    where,
    orderBy: { createdAt: 'asc' }
  });
  return { judgments: rows.map(judgmentView) };
}

function normalizeDecision(payload) {
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject'].includes(action)) throw badRequest('请选择确认或否决');
  // 改判 = 不采纳 AI 的判断，同时记下店员自己的处置；AI 原判断保留在 payload。
  const override = source.override && typeof source.override === 'object' && !Array.isArray(source.override)
    ? source.override
    : null;
  if (override && action !== 'reject') throw badRequest('改判只能随否决一起提交');
  return { action, note: cleanText(source.note, NOTE_MAX), override };
}

async function decideJudgment(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  await assertOrder(orderId, auth.storeId, db);
  const decision = normalizeDecision(payload);
  const actorName = auth.actorName || auth.name || '门店员工';
  return db.$transaction(async (tx) => {
    const row = await tx.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
    if (!row) throw notFound('AI 判断不存在或不属于本维修单');
    if (row.status !== 'pending') {
      throw conflict('这条 AI 判断已经确认或否决，不能改判；如需重来请补充新的检查事实');
    }
    const status = decision.action === 'accept' ? 'accepted' : 'rejected';
    const updated = await tx.aiJudgment.update({
      where: { id: judgmentId },
      data: {
        status,
        decidedById: auth.employeeId || '',
        decidedByName: actorName,
        decidedAt: new Date(),
        decisionNote: decision.note,
        ...(decision.override ? { override: decision.override } : {})
      }
    });
    await recordAudit(tx, {
      auth,
      orderId,
      action: status === 'accepted' ? 'ai.judgment_accepted' : 'ai.judgment_rejected',
      text: `店员${actorName}${status === 'accepted' ? '确认' : '否决'}了${stageLabel(row.stage)}环节的 AI 判断「${row.kind}」`
        + `（${confidenceLabel(row.confidence)}${row.risk ? `、${riskLabel(row.risk)}` : ''}）`
        + `；依据：${row.reason}`
        + (decision.override
          ? `；店员改判为「${cleanText(decision.override.label || decision.override.decision, 60)}」`
          : '')
        + (decision.note ? `；店员说明：${decision.note}` : '')
    });
    return judgmentView(updated);
  });
}

// 批量确认只允许用于把握高且不涉及安全与价格的判断，其余必须逐项过目。
async function decideJudgments(orderId, payload, auth, options = {}) {
  const db = client(options);
  await assertOrder(orderId, auth.storeId, db);
  const source = payload || {};
  const ids = Array.isArray(source.judgmentIds) ? source.judgmentIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  if (!ids.length) throw badRequest('请选择需要确认的 AI 判断');
  const decision = normalizeDecision({ action: source.action || 'accept', note: source.note });
  const rows = await db.aiJudgment.findMany({ where: { id: { in: ids }, orderId } });
  if (rows.length !== ids.length) throw notFound('部分 AI 判断不存在或不属于本维修单');
  const pending = rows.filter((row) => row.status === 'pending');
  if (!pending.length) throw conflict('所选 AI 判断都已确认或否决，不能改判');
  if (decision.action === 'accept') {
    const blocked = pending.filter(requiresIndividualReview);
    if (blocked.length) {
      throw badRequest('涉及安全、价格或把握较低的 AI 判断必须逐项确认，不能批量确认', {
        code: 'AI_JUDGMENT_REQUIRES_INDIVIDUAL_REVIEW',
        judgmentIds: blocked.map((row) => row.id)
      });
    }
  }
  const actorName = auth.actorName || auth.name || '门店员工';
  const status = decision.action === 'accept' ? 'accepted' : 'rejected';
  return db.$transaction(async (tx) => {
    const updated = [];
    for (const row of pending) {
      updated.push(await tx.aiJudgment.update({
        where: { id: row.id },
        data: {
          status,
          decidedById: auth.employeeId || '',
          decidedByName: actorName,
          decidedAt: new Date(),
          decisionNote: decision.note
        }
      }));
    }
    await recordAudit(tx, {
      auth,
      orderId,
      action: status === 'accepted' ? 'ai.judgments_accepted' : 'ai.judgments_rejected',
      text: `店员${actorName}批量${status === 'accepted' ? '确认' : '否决'}了 ${pending.length} 条 AI 判断`
        + `（${pending.map((row) => `${stageLabel(row.stage)}「${row.kind}」`).join('、')}）`
        + (decision.note ? `；店员说明：${decision.note}` : '')
    });
    return { judgments: updated.map(judgmentView) };
  });
}

module.exports = {
  inputHashOf,
  normalizeEntry,
  judgmentView,
  saveJudgments,
  listJudgments,
  decideJudgment,
  decideJudgments
};
