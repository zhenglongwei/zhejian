'use strict';

// 车主端 AI 问答：只依据本单结构化事实回答，答不了的转店员；每一问每一答都沉淀为证据。
// 红线：AI 不定价、不下安全结论、不替车主做决定；不发送任何照片，只发送本单结构化事实与车主问题。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { toOrderView } = require('../domain/view');
const { confirmedMainQuote, confirmedSupplements } = require('../domain/workflow');
const { loadOrder } = require('./order-service');
const ownerAccess = require('./owner-access-service');
const { recordAudit } = require('./audit-service');

const QUESTION_MAX = 300;
const ANSWER_MAX = 600;
const HISTORY_LIMIT = 50;
const HANDOFF_TEXT = '这个问题需要门店店员确认，已转交门店；店员答复后会在这里显示。';
const AI_UNAVAILABLE_TEXT = 'AI 问答暂时不可用，已转交门店店员；店员答复后会在这里显示。';
const STATUS_LABELS = {
  answered: 'AI 已答复',
  pending_staff: '已转交门店',
  answered_by_staff: '门店已答复'
};

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function maskDigits(value) {
  return String(value || '').replace(/\d{7,}/g, (digits) => `${digits.slice(0, 3)}****${digits.slice(-2)}`);
}

function clean(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function lineFact(line) {
  return {
    name: line.name,
    qty: Number(line.qty) || 1,
    amount: money(line.priceCents),
    type: line.supplyType === 'parts' ? '配件' : '工时/服务',
    warranty: line.warranty || '',
    decision: line.decision || 'agree'
  };
}

function buildFacts(order) {
  const main = confirmedMainQuote(order);
  const supplements = confirmedSupplements(order);
  const others = (order.quotes || []).filter((quote) => quote.kind === 'supplement'
    && (quote.status === 'sent' || quote.status === 'rejected'));
  const settled = order.settlement && order.settlement.status === 'settled' ? order.settlement : null;
  const view = toOrderView(order);
  return {
    vehicle: `${(order.vehicle && order.vehicle.brand) || ''} ${(order.vehicle && order.vehicle.model) || ''}`.trim(),
    mileageKm: Number(order.intakeMileage) || 0,
    ownerRequest: maskDigits(order.ownerRequest).slice(0, 300),
    stage: view.workflowLabel || '',
    expectedDeliveryAt: order.expectedDeliveryAt ? new Date(order.expectedDeliveryAt).toISOString() : '',
    startedAt: order.startedAt ? new Date(order.startedAt).toISOString() : '',
    repairCompletedAt: order.repairCompletedAt ? new Date(order.repairCompletedAt).toISOString() : '',
    qualityStatus: order.qualityStatus || '',
    deliveredAt: order.deliveredAt ? new Date(order.deliveredAt).toISOString() : '',
    confirmedItems: [...(main ? main.lines || [] : []), ...supplements.flatMap((quote) => quote.lines || [])]
      .filter((line) => line.kind !== 'inspection' && (line.decision || 'agree') === 'agree')
      .map(lineFact),
    pendingSupplements: others.filter((quote) => quote.status === 'sent').map((quote) => ({
      reason: quote.changeReason || '',
      items: (quote.lines || []).map(lineFact)
    })),
    rejectedSupplements: others.filter((quote) => quote.status === 'rejected').map((quote) => ({
      reason: quote.rejectionReason || '',
      items: (quote.lines || []).map(lineFact)
    })),
    findings: (order.inspectionItems || [])
      .filter((item) => item.result === 'abnormal')
      .map((item) => ({
        name: item.name,
        handling: item.handling || '',
        note: maskDigits(item.note || '').slice(0, 120)
      })),
    works: (order.repairWorks || []).map((work) => ({ name: work.name, completed: !!work.completedAt })),
    settlement: settled ? {
      due: money(settled.dueCents),
      paid: money(settled.paidCents),
      method: settled.paymentMethod || ''
    } : null,
    storeName: (order.store && order.store.name) || ''
  };
}

function buildPrompt(question, facts) {
  return [
    '你是维修门店的车主答疑助手。车主会问这钱值不值、这个项目能不能不做、能不能只修不换、什么时候能取车之类的问题。',
    '只依据下方「本单事实」回答；可以补充通用行业常识，但必须写明「一般情况」，不得说成这家门店或这辆车的结论。',
    '红线：不给价格结论（不说值不值、贵不贵、是否划算，不给建议价）；不下安全结论（不判断车辆是否安全、是否必须立即维修）；不替车主做决定（不代替车主同意或拒绝任何项目）。',
    '涉及具体承诺的问题（确切交车时间、最终费用、能否只修不换、是否还有隐藏问题），本单事实里没有明确记录时必须转交门店店员：handoff 填 true。',
    '金额、质保、施工状态只能照抄本单事实，不得重新计算或估算。',
    '不输出车牌、手机号、车架号或车主身份信息；不猜测未记录的事实。',
    `回答不超过 ${ANSWER_MAX} 字，中文，语气客观。`,
    '只输出 JSON：{"answer":"给车主的回答","handoff":false,"reason":"转交原因或核对提示"}。',
    `本单事实：\n${JSON.stringify(facts)}`,
    `车主问题：${question}`
  ].join('\n');
}

async function requestAnswer(prompt, aiConfig, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), aiConfig.timeoutMs || 30000);
  try {
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${aiConfig.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aiConfig.apiKey}` },
      body: JSON.stringify({
        model: aiConfig.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error('AI_UPSTREAM');
    const body = await response.json();
    return String((body && body.choices && body.choices[0] && body.choices[0].message
      && body.choices[0].message.content) || '');
  } finally {
    clearTimeout(timer);
  }
}

function parseAnswer(content) {
  const text = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      try { parsed = JSON.parse(match[0]); } catch (parseError) { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    answer: clean(parsed.answer, ANSWER_MAX),
    handoff: parsed.handoff === true,
    reason: clean(parsed.reason, 200)
  };
}

function view(row) {
  return {
    id: row.id,
    question: row.question,
    answer: row.answer,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] || row.status,
    handoff: !!row.handoff,
    handoffReason: row.handoffReason || '',
    askedAt: row.askedAt || null,
    answeredAt: row.answeredAt || null,
    answeredByName: row.answeredByName || ''
  };
}

async function ask(token, body, options = {}) {
  const payload = ownerAccess.verifyOwnerToken(token);
  const order = await loadOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  if (order.cancelledAt) throw conflict('工单已结束，无法继续提问');
  const question = clean(body && body.question, QUESTION_MAX + 1);
  if (!question) throw badRequest('请输入要问的问题');
  if (question.length > QUESTION_MAX) throw badRequest(`问题不能超过 ${QUESTION_MAX} 字`);

  const facts = buildFacts(order);
  const factsHash = crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  const aiConfig = options.config || config.ownerQa;
  const configured = !!(aiConfig && aiConfig.baseUrl && aiConfig.apiKey);

  let answer = '';
  let status = 'pending_staff';
  let handoff = true;
  let handoffReason = configured ? '' : 'AI 问答尚未配置';
  let model = '';

  if (configured) {
    try {
      const parsed = parseAnswer(await requestAnswer(buildPrompt(question, facts), aiConfig, options));
      if (parsed && parsed.answer && !parsed.handoff) {
        answer = parsed.answer;
        status = 'answered';
        handoff = false;
        handoffReason = parsed.reason;
        model = aiConfig.model || '';
      } else {
        handoffReason = (parsed && parsed.reason) || '需要门店店员确认';
      }
    } catch (error) {
      handoffReason = 'AI 暂时不可用';
    }
  }
  if (handoff) answer = configured ? HANDOFF_TEXT : AI_UNAVAILABLE_TEXT;

  const created = await prisma.ownerQuestion.create({
    data: {
      orderId: order.id,
      storeId: order.storeId,
      question,
      answer,
      status,
      handoff,
      handoffReason,
      factsHash,
      facts,
      model
    }
  });
  await recordAudit(prisma, {
    auth: { storeId: order.storeId, employeeId: null, actorName: '车主', name: '车主' },
    orderId: order.id,
    action: 'owner.question_asked',
    text: `车主提问：${question.slice(0, 60)}${handoff ? '（已转交门店）' : ''}`
  });
  return view(created);
}

async function listForOwner(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  const order = await loadOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const rows = await prisma.ownerQuestion.findMany({
    where: { orderId: order.id, storeId: order.storeId },
    orderBy: { askedAt: 'desc' },
    take: HISTORY_LIMIT
  });
  return { orderId: order.id, items: rows.map(view) };
}

async function listForOrder(orderId, storeId) {
  const rows = await prisma.ownerQuestion.findMany({
    where: { orderId, storeId },
    orderBy: { askedAt: 'desc' },
    take: HISTORY_LIMIT
  });
  return {
    orderId,
    pendingCount: rows.filter((row) => row.status === 'pending_staff').length,
    items: rows.map(view)
  };
}

async function answerByStaff(orderId, questionId, auth, body) {
  const answer = clean(body && body.answer, ANSWER_MAX + 1);
  if (!answer) throw badRequest('请输入答复内容');
  if (answer.length > ANSWER_MAX) throw badRequest(`答复不能超过 ${ANSWER_MAX} 字`);
  const row = await prisma.ownerQuestion.findFirst({
    where: { id: String(questionId || ''), orderId, storeId: auth.storeId }
  });
  if (!row) throw notFound('车主问题不存在');
  const updated = await prisma.ownerQuestion.update({
    where: { id: row.id },
    data: {
      answer,
      status: 'answered_by_staff',
      answeredAt: new Date(),
      answeredByName: auth.actorName || auth.name || ''
    }
  });
  await recordAudit(prisma, {
    auth,
    orderId,
    action: 'owner.question_answered',
    text: `店员答复车主问题：${String(row.question || '').slice(0, 60)}`
  });
  return view(updated);
}

module.exports = {
  QUESTION_MAX,
  ANSWER_MAX,
  HISTORY_LIMIT,
  HANDOFF_TEXT,
  AI_UNAVAILABLE_TEXT,
  buildFacts,
  buildPrompt,
  parseAnswer,
  ask,
  listForOwner,
  listForOrder,
  answerByStaff,
  view
};
