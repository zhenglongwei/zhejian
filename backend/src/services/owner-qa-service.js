'use strict';

// 车主端 AI 问答：按流程阶段给出实质性、中立的分析，只依据本单结构化事实回答；
// 不转交门店，不替门店说话。每一问每一答都沉淀为证据，只发送本单结构化事实与车主问题。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { badRequest, conflict, HttpError } = require('../lib/http-error');
const { toOrderView } = require('../domain/view');
const { confirmedMainQuote, confirmedSupplements, workflowOf, settlementAmounts } = require('../domain/workflow');
const { lineDecision } = require('../domain/owner-decisions');
const { uncheckedItemsOfQuote } = require('../domain/unchecked-follow-up');
const { handlingLabel } = require('../../../constants/precheck-report');
const { teardownResultLabel, teardownSourceLabel } = require('../../../constants/teardown');
const { loadOrder } = require('./order-service');
const ownerAccess = require('./owner-access-service');
const { recordAudit } = require('./audit-service');

const QUESTION_MAX = 300;
const ANSWER_MAX = 600;
const HISTORY_LIMIT = 50;
const STATUS_LABELS = {
  answered: 'AI 已答复',
  answered_by_staff: '门店已答复'
};
const QUOTE_STATUS_LABELS = { sent: '待车主确认', confirmed: '已确认', rejected: '车主未接受' };
const AUTHORIZATION_KIND_LABELS = { disassembly: '拆检', deep_diagnosis: '深度诊断' };
const AUTHORIZATION_STATUS_LABELS = { pending: '待车主确认', confirmed: '车主已确认' };
const WORK_ACTION_BASIS_LABELS = {
  confirmed_fault: '检测确认故障',
  replaced_recovered: '处理后恢复，未单独鉴定故障件',
  owner_request: '车主要求更换或升级',
  other: '其他处理依据'
};
const OLD_PARTS_LABELS = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件 / 不适用' };
const QUALITY_STATUS_LABELS = { passed: '竣工检验通过', pending: '待竣工检验', rework: '返工中' };
const INSPECTION_RESULT_LABELS = { normal: '正常', abnormal: '异常', na: '不适用', unchecked: '未检查' };

const QUICK_QUESTIONS = Object.freeze({
  quoteWithTeardown: ['检测结果和报价对得上吗？', '报价里有没有不合理项目？', '这个拆检有必要吗？', '拆检可能有什么后果？'],
  quote: ['检测结果和报价对得上吗？', '报价里有没有不合理项目？', '报价项目都有检测依据吗？', '哪些项目可以暂缓或不做？'],
  supplementWithTeardown: ['这个增项有必要吗？', '增项和检测结果对得上吗？', '这个拆检有必要吗？', '拆检可能有什么后果？'],
  supplement: ['这个增项有必要吗？', '增项和检测结果对得上吗？', '增项和已同意项目重复吗？', '不改这项会有什么影响？'],
  delivery: ['施工合不合理？', '实际施工和确认报价一致吗？', '交车时要核对什么？', '项目质保怎么约定？'],
  repair: ['这钱值不值？', '这个项目能不能不做？', '能不能只修不换？', '什么时候能取车？'],
  intake: ['现在已经检查了哪些项目？', '什么时候能出报价？']
});

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function iso(value) {
  return value ? new Date(value).toISOString() : '';
}

function maskDigits(value) {
  return String(value || '').replace(/\d{7,}/g, (digits) => `${digits.slice(0, 3)}****${digits.slice(-2)}`);
}

function clean(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function safeText(value, max) {
  return clean(maskDigits(value), max);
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

function quoteLineFact(line, quote) {
  const kind = line.kind === 'inspection' ? 'inspection' : 'repair';
  const qty = Number(line.qty) || 1;
  const unitCents = Number(line.priceCents) || 0;
  const hasFeeSplit = [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents]
    .some((value) => value !== null && value !== undefined);
  return {
    name: kind === 'inspection' ? '深度诊断/拆检费' : (line.name || ''),
    kind,
    qty,
    unitAmount: money(unitCents),
    amount: money(unitCents * qty),
    type: line.supplyType === 'parts' ? '配件' : '工时/服务',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: safeText(line.warranty, 120),
    feeTerms: safeText(line.feeTerms, 200),
    feeSplit: hasFeeSplit ? {
      partsFee: money(line.partsFeeCents),
      laborFee: money(line.laborFeeCents),
      otherFee: money(line.otherFeeCents)
    } : null,
    feeSplitNote: safeText(line.feeSplitNote, 160),
    evidenceNote: safeText(line.evidenceNote, 200),
    decision: lineDecision(line, quote) || '',
    decisionNote: safeText(line.decisionNote, 160)
  };
}

function pendingQuoteOf(order) {
  const pending = (order.quotes || [])
    .filter((quote) => quote.status === 'sent')
    .slice()
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  return pending[pending.length - 1] || null;
}

function teardownInvolved(order) {
  const quoteHasInspection = (order.quotes || []).some((quote) => {
    if (!['sent', 'confirmed', 'rejected'].includes(quote.status)) return false;
    return (quote.lines || []).some((line) => line.kind === 'inspection');
  });
  return quoteHasInspection
    || (order.diagnosticAuthorizations || []).length > 0
    || (order.teardownItems || []).length > 0;
}

function quickQuestionsFor(order) {
  const workflow = workflowOf(order);
  const pending = pendingQuoteOf(order);
  const hasTeardown = teardownInvolved(order);
  if (pending) {
    if (pending.kind === 'supplement') {
      return (hasTeardown ? QUICK_QUESTIONS.supplementWithTeardown : QUICK_QUESTIONS.supplement).slice();
    }
    return (hasTeardown ? QUICK_QUESTIONS.quoteWithTeardown : QUICK_QUESTIONS.quote).slice();
  }
  if (workflow.stage === 'delivery' || workflow.stage === 'done') return QUICK_QUESTIONS.delivery.slice();
  if (workflow.stage === 'intake') return QUICK_QUESTIONS.intake.slice();
  if (workflow.stage === 'quote') return ['现在检查到哪一步了？', '什么时候能出报价？'];
  return QUICK_QUESTIONS.repair.slice();
}

function buildFacts(order) {
  const main = confirmedMainQuote(order);
  const supplements = confirmedSupplements(order);
  const others = (order.quotes || []).filter((quote) => quote.kind === 'supplement'
    && (quote.status === 'sent' || quote.status === 'rejected'));
  const settled = order.settlement && order.settlement.status === 'settled' ? order.settlement : null;
  const view = toOrderView(order);
  const workflow = workflowOf(order);
  const visibleQuotes = (order.quotes || [])
    .filter((quote) => ['sent', 'confirmed', 'rejected'].includes(quote.status))
    .slice()
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  const authorizationById = new Map((order.diagnosticAuthorizations || []).map((item) => [item.id, item]));
  const pending = pendingQuoteOf(order);
  const uncheckedSource = pending || visibleQuotes[visibleQuotes.length - 1] || null;
  const qualityChecks = order.qualityChecks && typeof order.qualityChecks === 'object' ? order.qualityChecks : {};
  const qualityProjectResults = Array.isArray(qualityChecks.projectResults) ? qualityChecks.projectResults : [];
  const finalChecks = order.finalChecks && typeof order.finalChecks === 'object' ? order.finalChecks : null;
  return {
    vehicle: `${(order.vehicle && order.vehicle.brand) || ''} ${(order.vehicle && order.vehicle.model) || ''}`.trim(),
    mileageKm: Number(order.intakeMileage) || 0,
    ownerRequest: maskDigits(order.ownerRequest).slice(0, 300),
    stage: view.workflowLabel || '',
    stageKey: workflow.stage,
    precheckCompleted: !!order.precheckCompletedAt,
    expectedDeliveryAt: iso(order.expectedDeliveryAt),
    startedAt: iso(order.startedAt),
    repairCompletedAt: iso(order.repairCompletedAt),
    qualityStatus: order.qualityStatus || '',
    deliveredAt: iso(order.deliveredAt),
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
    quotes: visibleQuotes.map((quote) => ({
      id: quote.id,
      kind: quote.kind === 'supplement' ? 'supplement' : 'main',
      kindLabel: quote.kind === 'supplement' ? '增项报价' : '主报价',
      version: Number(quote.version) || 1,
      status: quote.status,
      statusLabel: QUOTE_STATUS_LABELS[quote.status] || quote.status,
      quotedTotal: money(quote.totalCents),
      changeReason: safeText(quote.changeReason, 200),
      rejectionReason: safeText(quote.rejectionReason, 200),
      issuedAt: iso(quote.issuedAt || quote.createdAt),
      confirmedAt: iso(quote.confirmedAt),
      rejectedAt: iso(quote.rejectedAt),
      lines: (quote.lines || []).map((line) => quoteLineFact(line, quote))
    })),
    inspectionItems: (order.inspectionItems || []).map((item) => ({
      name: item.name || '',
      bodyPart: item.bodyPart || '',
      groupName: item.groupName || '',
      result: item.result || '',
      resultLabel: INSPECTION_RESULT_LABELS[item.result || ''] || '未检查',
      handling: item.handling || '',
      handlingLabel: item.handling ? handlingLabel(item.handling) : '',
      note: safeText(item.note, 160)
    })),
    uncheckedItems: uncheckedSource
      ? uncheckedItemsOfQuote(uncheckedSource, order).map((item) => ({
          name: item.name,
          reason: safeText(item.reason, 120)
        }))
      : [],
    findings: (order.inspectionItems || [])
      .filter((item) => item.result === 'abnormal')
      .map((item) => ({
        name: item.name,
        handling: item.handling || '',
        note: maskDigits(item.note || '').slice(0, 120)
      })),
    diagnosticAuthorizations: (order.diagnosticAuthorizations || []).map((authorization) => ({
      kind: authorization.kind || 'deep_diagnosis',
      kindLabel: AUTHORIZATION_KIND_LABELS[authorization.kind] || '深度诊断',
      status: authorization.status || '',
      statusLabel: AUTHORIZATION_STATUS_LABELS[authorization.status] || authorization.status || '',
      amount: money(authorization.amountCents),
      feeTerms: safeText(authorization.feeTerms, 200),
      scopeReason: safeText(authorization.scopeReason, 300),
      risks: safeText(authorization.risks, 300),
      parts: (order.teardownItems || [])
        .filter((item) => item.authorizationId === authorization.id)
        .map((item) => item.part)
        .filter(Boolean),
      confirmedAt: iso(authorization.confirmedAt)
    })),
    teardownItems: (order.teardownItems || []).map((item) => {
      const authorization = item.authorizationId ? authorizationById.get(item.authorizationId) : null;
      return {
        part: item.part || '',
        reason: safeText(item.reason, 200),
        inspectTarget: safeText(item.inspectTarget, 200),
        sourceLabel: teardownSourceLabel(item.source || 'manual'),
        sourceItemName: safeText(item.sourceItemName, 100),
        result: item.result || '',
        resultLabel: teardownResultLabel(item.result || ''),
        finding: safeText(item.finding, 300),
        authorizationStatus: authorization ? authorization.status : (item.authorizationId ? 'unknown' : 'none'),
        authorizationStatusLabel: authorization
          ? (AUTHORIZATION_STATUS_LABELS[authorization.status] || authorization.status || '')
          : (item.authorizationId ? '授权状态未知' : '未发起授权')
      };
    }),
    teardownInvolved: teardownInvolved(order),
    works: (order.repairWorks || []).map((work) => ({
      name: work.name || '',
      qty: Number(work.qty) || 1,
      completed: !!work.completedAt,
      completedAt: iso(work.completedAt),
      note: safeText(work.note, 200),
      actionBasis: work.actionBasis || '',
      actionBasisLabel: WORK_ACTION_BASIS_LABELS[work.actionBasis] || '',
      actionBasisNote: safeText(work.actionBasisNote, 160),
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsLabel: OLD_PARTS_LABELS[work.oldPartsStatus] || '',
      oldPartsNote: safeText(work.oldPartsNote, 120)
    })),
    quality: {
      status: order.qualityStatus || '',
      statusLabel: QUALITY_STATUS_LABELS[order.qualityStatus || ''] || (order.qualityStatus ? order.qualityStatus : '未记录'),
      note: safeText(order.qualityNote, 300),
      projectResults: qualityProjectResults.map((project) => ({
        name: project.name || '',
        result: project.result || '',
        resultLabel: project.result === 'passed'
          ? '检验正常'
          : (project.result === 'issue' ? '检验存在异常' : '未执行或无法判断'),
        note: safeText(project.note, 200)
      })),
      checks: ['function', 'safety', 'leak'].map((key) => {
        const saved = qualityChecks[key];
        return {
          key,
          label: { function: '功能与路试验证', safety: '安全部位复紧', leak: '油液与渗漏检查' }[key],
          result: saved ? (saved.result === 'na' ? 'na' : 'passed') : '',
          resultLabel: saved ? (saved.result === 'na' ? '不适用' : '检验正常') : '未记录',
          note: saved ? safeText(saved.note, 160) : ''
        };
      }),
      finalChecks: finalChecks ? {
        projects: Array.isArray(finalChecks.projects)
          ? finalChecks.projects.map((project) => ({ name: project.name || '', checked: !!project.checked }))
          : [],
        torque: !!finalChecks.torque,
        roadTest: !!finalChecks.roadTest,
        cleaning: !!finalChecks.cleaning
      } : null,
      roadTestResult: safeText(order.roadTestResult, 300),
      roadTestDistanceKm: order.roadTestDistanceKm === null || order.roadTestDistanceKm === undefined
        ? null : Number(order.roadTestDistanceKm)
    },
    deliveryReport: order.report ? {
      completedItems: safeText(order.report.completedItems, 400),
      reworkQuality: safeText(order.report.reworkQuality, 300),
      unprocessed: safeText(order.report.unprocessed, 400),
      warrantyNote: safeText(order.report.warrantyNote, 300),
      note: safeText(order.report.note, 300),
      oldParts: safeText(order.report.oldParts, 100),
      finalMileage: Number(order.report.finalMileage) || 0,
      fuelLevel: safeText(order.report.fuelLevel, 30)
    } : null,
    settlement: settled ? {
      // 只给 due/paid 会让 AI 把「按约定抵扣的检测费」误判成多收；总额与抵扣明细必须同屏给出。
      quoteTotal: money(settlementAmounts(order).quoteTotal),
      inspectionDiscount: money(settled.inspectionDiscountCents),
      otherDiscount: money(settled.otherDiscountCents),
      discountReason: safeText(settled.discountReason, 200),
      due: money(settled.dueCents),
      paid: money(settled.paidCents),
      method: settled.paymentMethod || ''
    } : null,
    storeName: (order.store && order.store.name) || ''
  };
}

const STAGE_GUIDANCE = {
  quote: '当前车主正在确认报价单。请对照本单事实中的检测项目、拆检授权/拆检项与报价明细：逐项看报价是否有检测异常、拆检结果或未检查项目作依据；指出疑似重复、缺少检测依据或费用构成记录不清的项目；判断总价与分项收费是否合理；有拆检/深度诊断费时，结合拆检原因、范围、费用约定与可预见风险，判断这次拆检是否与预检疑点匹配、是否有必要，并说明拆检可能带来的费用、工时、发现新增维修项目及等待等后果。',
  delivery: '当前车辆在交车/交付阶段。请结合已确认报价、实际施工记录（含处理依据与完工说明）、竣工检验、路试和交车记录，判断实际施工是否按确认报价完成、施工依据与验证是否合理、有没有偏离确认报价或记录不足的地方，并提醒交车核对事项与质保约定。',
  done: '当前车辆施工已完成，处于竣工检验、结算或待交车阶段。请结合已确认报价、实际施工记录、竣工检验、路试与交车记录，判断施工是否按确认报价完成、施工依据与验证是否合理、有没有偏离确认报价或记录不足的地方，并提醒交车核对事项与质保约定。',
  repair: '当前车辆在施工或收尾阶段。请结合已确认报价、施工进度、增项/变更单、检测与拆检记录回答施工和费用相关疑问，并判断已发生的施工与收费是否合理。',
  intake: '当前车辆在接车/检查阶段。请结合已经完成的检查项目与当前流程回答，不要把未做的检查说成已完成。'
};

function buildPrompt(question, facts) {
  const stageGuidance = STAGE_GUIDANCE[facts && facts.stageKey] || '';
  return [
    '你是独立、中立的车主决策辅助与答疑助手，只服务车主，不替门店说话。车主会问检测和报价是否匹配、收费是否合理、有没有不合理项目、拆检是否必要及可能后果、施工合不合理，以及值不值、能不能不做、什么时候能取车等问题。',
    stageGuidance,
    '中立性是底线：结论只根据下方「本单事实」和通用行业常识得出；即使分析结果对门店不利（例如收费明显偏高、项目缺少检测依据、存在重复收费、施工记录与确认报价不符或说明不完整），也必须直接、明确地指出，不得回避、淡化、为门店辩护，也不得因为结论不利于门店而改口。',
    '只依据下方「本单事实」回答本单问题；可以补充通用行业常识，但必须写明「一般情况」，不得把一般情况说成本店或这辆车的确定事实。',
    '要做实质分析：把报价项目与检测异常项、拆检记录（拆检部位、原因、拆完看什么、结果）、未检查项目逐项对照，明确指出有依据的项目、缺少检测依据或记录未说明的项目、疑似重复或费用构成不清楚的项目。',
    '收费合理性必须正面回答：结合报价总价、单项金额、数量、配件/工时费用构成、是否有检测或拆检依据、是否与已确认项目重复、是否说明未检查原因，给出「合理」「部分偏高或依据不足」「不合理或缺少依据」的明确判断，并逐项说明理由；判断标准是大致合理，不苛求精确匹配市场行情。',
    '价格对比必须口径准确：市场常见价通常是不分品牌、型号、工艺与渠道的平均价，而报价单上的配件有明确品牌/型号。能给出这款特定品牌/型号配件的市场价时，标明「一般情况」后按它对比；给不出时，先提醒车主不同品牌、档次的配件价格不一样，再说明本单这款配件属于哪个类别（如原厂件、知名品牌件、普通品牌件、副厂件），按该档次的大致价格区间判断。只要落在该档次大致合理的区间内就判合理，不因高于不分品牌的平均价而判偏高；只有明显超出该档次常见区间、缺少依据或疑似重复收费时才指出问题。工时费按当地常见工时水平大致判断，同样不苛求精确。不得编造精确市场价、成本或本店未给出的报价。',
    '涉及拆检或深度诊断时：结合授权记录中的拆检原因、范围、费用约定与可预见风险，判断拆检与预检疑点是否匹配、是否有必要，并说明拆检可能的后果。',
    '施工合理性也必须正面回答：对照已确认报价、实际施工记录（含处理依据、完工说明）、增项/变更单、竣工检验、路试与交车记录，判断是否按确认报价施工、有无未确认项目或重复计费、施工说明与依据是否充分、实际施工与确认项目是否一致；发现不一致或合理性问题要明确指出，并说明应补什么记录或怎么纠正。本单未记录的施工过程或结论不得编造，只能写「本单未记录」。',
    '价格、要不要修、怎么修等敏感问题务必准确：事实只能来自本单记录（引用时注明「记录显示」），行业常识必须标「一般情况」并说明适用条件；没有把握就直说无法确认，不得把推测或估算说成确定结论，也不得夸大或淡化问题。',
    '边界：不下安全结论（不判断车辆是否安全、是否必须立即维修，可以引用本单检测记录中的处理建议并注明「记录显示」）；不替车主做决定（给出判断依据、利弊和需要核实的事项，由车主自己决定是否同意或拒绝）。',
    '涉及具体承诺的问题（确切交车时间、最终费用、能否只修不换、是否还有隐藏问题、门店能否优惠等），本单事实里没有明确记录时，直接说明「本单未记录，无法确认」，并告诉车主可以向门店核实什么；不得编造，也不得表示会转交门店。',
    '金额、质保、施工状态只能照抄本单事实，不得重新计算或估算（分析收费合理性时可按事实中的数量与单价复核算术）；检测结果、拆检结果和检验结论也只能引用本单记录。',
    '结算口径必须照此理解：settlement.quoteTotal 是车主已确认报价的合计；inspectionDiscount 是按约定抵扣或免收的诊断/拆检费（例如「如果没有检测出问题，不收取检测费」「检测费可抵扣后续维修费」），otherDiscount 是其他减免；due=quoteTotal-两项减免，paid 是门店登记实收。已被抵扣或免收的检测费就是最终没有收取，不得判为多收、重复收费或要求退还；判断收费合理性以 due/paid 为实收口径，并引用报价行的 feeTerms 与 discountReason 说明抵扣依据。只有已确认费用未按约定抵扣却仍被全额收取、或实收与 due 不符时，才指出收费问题。',
    '不输出车牌、手机号、车架号或车主身份信息；不猜测未记录的事实。',
    `回答不超过 ${ANSWER_MAX} 字，中文，语气客观；先给判断，再列依据，最后列需要向门店核实的问题（如适用）。`,
    '只输出 JSON：{"answer":"给车主的回答"}。',
    `本单事实：\n${JSON.stringify(facts)}`,
    `车主问题：${question}`
  ].filter(Boolean).join('\n');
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
  return { answer: clean(parsed.answer, ANSWER_MAX) };
}

function view(row) {
  return {
    id: row.id,
    question: row.question,
    answer: row.answer,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status] || row.status,
    handoff: false,
    handoffReason: '',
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

  const aiConfig = options.config || config.ownerQa;
  if (!aiConfig || !aiConfig.baseUrl || !aiConfig.apiKey) {
    throw new HttpError(503, 'AI 问答暂时不可用，请稍后再试', 'AI_NOT_CONFIGURED');
  }

  const facts = buildFacts(order);
  const factsHash = crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  let parsed = null;
  try {
    parsed = parseAnswer(await requestAnswer(buildPrompt(question, facts), aiConfig, options));
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new HttpError(504, 'AI 回答超时，请稍后再试', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 暂时无法回答，请稍后再试', 'AI_UPSTREAM_ERROR');
  }
  if (!parsed || !parsed.answer) {
    throw new HttpError(502, 'AI 暂时无法回答，请稍后再试', 'AI_INVALID_RESPONSE');
  }

  const created = await prisma.ownerQuestion.create({
    data: {
      orderId: order.id,
      storeId: order.storeId,
      question,
      answer: parsed.answer,
      status: 'answered',
      handoff: false,
      handoffReason: '',
      factsHash,
      facts,
      model: aiConfig.model || ''
    }
  });
  await recordAudit(prisma, {
    auth: { storeId: order.storeId, employeeId: null, actorName: '车主', name: '车主' },
    orderId: order.id,
    action: 'owner.question_asked',
    text: `车主提问：${question.slice(0, 60)}`
  });
  return view(created);
}

async function listForOwner(token) {
  const payload = ownerAccess.verifyOwnerToken(token);
  const order = await loadOrder(payload.orderId, payload.storeId);
  ownerAccess.assertOwnerOrder(payload, order);
  const rows = await prisma.ownerQuestion.findMany({
    where: {
      orderId: order.id,
      storeId: order.storeId,
      status: { in: ['answered', 'answered_by_staff'] }
    },
    orderBy: { askedAt: 'desc' },
    take: HISTORY_LIMIT
  });
  const workflow = workflowOf(order);
  return {
    orderId: order.id,
    stage: workflow.stage,
    workflowLabel: workflow.label,
    quickQuestions: quickQuestionsFor(order),
    items: rows.map(view)
  };
}

module.exports = {
  QUESTION_MAX,
  ANSWER_MAX,
  HISTORY_LIMIT,
  QUICK_QUESTIONS,
  quickQuestionsFor,
  buildFacts,
  buildPrompt,
  parseAnswer,
  ask,
  listForOwner,
  view
};
