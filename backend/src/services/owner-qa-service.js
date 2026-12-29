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
const { lineAmountCents } = require('../../../utils/quote-line');
const { quoteInspectionAuthorization } = require('../domain/diagnostic-authorization');
const teardownDomain = require('../domain/teardown');
const { NOT_DONE_REASONS, verifiedDoneChecks, builtinInspectionForRepair, isBuiltInCovered } = require('../domain/teardown-basis');
const { uncheckedItemsOfQuote } = require('../domain/unchecked-follow-up');
const { handlingLabel } = require('../../../constants/precheck-report');
const { teardownResultLabel, teardownSourceLabel } = require('../../../constants/teardown');
const { loadOrder } = require('./order-service');
const ownerAccess = require('./owner-access-service');
const { recordAudit } = require('./audit-service');

const QUESTION_MAX = 300;
const ANSWER_MAX = 800;
const HISTORY_LIMIT = 50;
const STATUS_LABELS = {
  answered: 'AI 已答复',
  answered_by_staff: '门店已答复'
};
const QUOTE_STATUS_LABELS = { sent: '待车主确认', confirmed: '已确认', rejected: '车主未接受' };
const AUTHORIZATION_KIND_LABELS = { disassembly: '拆检', deep_diagnosis: '深度诊断' };
const AUTHORIZATION_STATUS_LABELS = { pending: '待车主确认', confirmed: '车主已确认', cancelled: '已作废', rejected: '已拒绝' };
const OLD_PARTS_LABELS = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件 / 不适用' };
const QUALITY_STATUS_LABELS = { passed: '竣工检验通过', pending: '待竣工检验', rework: '返工中' };
const INSPECTION_RESULT_LABELS = { normal: '正常', abnormal: '异常', na: '不适用', unchecked: '未检查' };

const DECISION_LABELS = { agree: '车主已同意', defer: '车主暂缓', reject: '车主不做' };
const QUICK_QUESTIONS = Object.freeze({
  quoteWithTeardown: ['检测结果和报价对得上吗？', '报价里有没有不合理项目？', '这个拆检有必要、能不拆检查清吗？', '拆检范围和费用约定清楚吗？'],
  quote: ['检测结果和报价对得上吗？', '报价项目都有检测依据吗？', '哪些项目可以暂缓或不做？', '报价里有没有疑似重复？'],
  supplementWithTeardown: ['这个增项有必要吗？', '增项和检测结果对得上吗？', '增项里涉及拆检的话，不拆能查清吗？', '不改这项会有什么影响？'],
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

function quoteLineFact(line, quote, options = {}) {
  const kind = line.kind === 'inspection' ? 'inspection' : 'repair';
  const decision = lineDecision(line, quote) || '';
  const snapshot = line.proposedScopeSnapshot && typeof line.proposedScopeSnapshot === 'object'
    ? line.proposedScopeSnapshot : null;
  const builtinItems = line.kind === 'inspection' ? [] : builtinInspectionForRepair(line.name);
  const qty = Number(line.qty) || 1;
  const unitCents = Number(line.priceCents) || 0;
  const hasFeeSplit = [line.partsFeeCents, line.laborFeeCents, line.otherFeeCents]
    .some((value) => value !== null && value !== undefined);
  return {
    name: kind === 'inspection' ? '深度诊断/拆检费' : (line.name || ''),
    kind,
    qty,
    unit: line.unit || '',
    unitAmount: money(unitCents),
    amount: money(lineAmountCents(qty, unitCents)),
    type: line.supplyType === 'parts' ? '配件' : '工时/服务',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: safeText(line.warranty, 120),
    feeTermsText: safeText(line.feeTerms, 200),
    feeSplit: hasFeeSplit ? {
      partsFee: money(line.partsFeeCents),
      laborFee: money(line.laborFeeCents),
      otherFee: money(line.otherFeeCents)
    } : null,
    feeSplitNote: safeText(line.feeSplitNote, 160),
    evidenceNote: safeText(line.evidenceNote, 200),
    decision,
    decisionLabel: options.preauthorized && kind === 'inspection'
      ? '已关联车主事前确认的拆检授权，随报价固定为同意，不重复取得授权'
      : (DECISION_LABELS[decision] || '待车主确认（正常待办状态，尚未勾选，不代表违规或未获授权）'),
    preauthorized: !!(options.preauthorized && kind === 'inspection'),
    proposedScopeParts: kind === 'inspection' && snapshot && Array.isArray(snapshot.items)
      ? snapshot.items.map((item) => ({ part: item.part || '', inspectTarget: item.inspectTarget || '' }))
      : [],
    scopeRisksText: kind === 'inspection' && snapshot ? safeText(snapshot.risks, 300) : '',
    nonTeardownSummaryText: kind === 'inspection' && snapshot ? safeText(snapshot.nonTeardownSummary, 500) : '',
    builtinRoutineInspectionText: builtinItems.length
      ? `该维修自带常规拆装检查（${builtinItems.join('、')}）：车主同意该维修项后已包含在维修工序内，不单独作为收费拆检；车主未同意前不构成拆检授权`
      : '',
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
  // 只看当前有效的报价（待确认/已确认）与有效授权或未绑定清单；已拒绝历史报价里的拆检行不再误导新报价。
  const quoteHasInspection = (order.quotes || []).some((quote) => {
    if (!['sent', 'confirmed'].includes(quote.status)) return false;
    return (quote.lines || []).some((line) => line.kind === 'inspection');
  });
  return quoteHasInspection
    || (order.diagnosticAuthorizations || []).some((item) => item.status !== 'rejected' && item.status !== 'cancelled')
    || teardownDomain.ownerRelevantTeardownItems(order).length > 0;
}

function pendingQuoteInvolvesTeardown(order, pending) {
  if (!pending) return false;
  if ((pending.lines || []).some((line) => line.kind === 'inspection')) return true;
  if (pending.diagnosticAuthorizationId) {
    return (order.diagnosticAuthorizations || []).some((item) => item.id === pending.diagnosticAuthorizationId);
  }
  return pending.kind === 'supplement' && teardownInvolved(order);
}

function quickQuestionsFor(order) {
  const workflow = workflowOf(order);
  const pending = pendingQuoteOf(order);
  if (pending) {
    if (pending.kind === 'supplement') {
      return (pendingQuoteInvolvesTeardown(order, pending) ? QUICK_QUESTIONS.supplementWithTeardown : QUICK_QUESTIONS.supplement).slice();
    }
    return (pendingQuoteInvolvesTeardown(order, pending) ? QUICK_QUESTIONS.quoteWithTeardown : QUICK_QUESTIONS.quote).slice();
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
  const activeScopeQuote = pending || (order.quotes || []).filter((quote) => quote.status === 'confirmed').slice(-1)[0] || null;
  const activeRepairLines = activeScopeQuote ? (activeScopeQuote.lines || []).filter((line) => line.kind !== 'inspection') : [];
  const agreedRepairLines = activeScopeQuote
    ? activeRepairLines.filter((line) => lineDecision(line, activeScopeQuote) === 'agree') : [];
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
      lines: (quote.lines || []).map((line) => {
        const preauth = quoteInspectionAuthorization(order, quote);
        return quoteLineFact(line, quote, { preauthorized: !!(preauth && line.kind === 'inspection') });
      })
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
      statusLabel: authorization.status === 'pending'
        ? '待车主确认（正常待办，未确认前不能拆检）'
        : (AUTHORIZATION_STATUS_LABELS[authorization.status] || authorization.status || ''),
      amount: money(authorization.amountCents),
      feeTermsText: safeText(authorization.feeTerms, 200),
      scopeReason: safeText(authorization.scopeReason, 300),
      risks: safeText(authorization.risks, 300),
      parts: (order.teardownItems || [])
        .filter((item) => item.authorizationId === authorization.id)
        .map((item) => item.part)
        .filter(Boolean),
      confirmedAt: iso(authorization.confirmedAt)
    })),
    teardownItems: teardownDomain.ownerRelevantTeardownItems(order).map((item) => {
      const authorization = item.authorizationId ? authorizationById.get(item.authorizationId) : null;
      const doneChecks = verifiedDoneChecks(item.nonTeardownBasis, order.inspectionItems || []);
      const notDoneLabels = (item.nonTeardownBasis && Array.isArray(item.nonTeardownBasis.checks)
        ? item.nonTeardownBasis.checks : [])
        .filter((entry) => entry && entry.status === 'not_done' && NOT_DONE_REASONS[entry.reasonCode])
        .map((entry) => NOT_DONE_REASONS[entry.reasonCode]);
      return {
        part: item.part || '',
        reason: safeText(item.reason, 200),
        inspectTarget: safeText(item.inspectTarget, 200),
        reasonNatureLabel: '门店陈述的拆检理由与检查目标，属于待验证说明，不等同于已证实的故障结论',
        nonTeardownBasisDoubt: safeText(item.nonTeardownBasis && item.nonTeardownBasis.doubt, 200),
        verifiedNonTeardownChecks: doneChecks.map((entry) => `${entry.name}（已检结果：${entry.resultLabel}）`),
        notDoneReasonLabels: [...new Set(notDoneLabels)],
      builtinRoutineInspectionLabel: isBuiltInCovered(item.part, agreedRepairLines)
        ? '车主已同意对应换件维修，常规拆装查看已包含在该维修工序内，不应再作为收费拆检重复收取'
        : (isBuiltInCovered(item.part, activeRepairLines)
          ? '若车主同意对应换件维修，常规拆装查看由维修自带工序覆盖；车主未同意前不能借维修名义拆检，探索性拆检须独立授权'
          : ''),
        sourceLabel: teardownSourceLabel(item.source || 'manual'),
        sourceItemName: safeText(item.sourceItemName, 100),
        result: item.result || '',
        resultLabel: item.result
          ? teardownResultLabel(item.result)
          : (authorization && authorization.status === 'confirmed' ? '已授权，待拆检记录结果' : '尚未拆检（未授权前不拆检，属正常状态）'),
        finding: safeText(item.finding, 300),
        authorizationStatus: authorization ? authorization.status : (item.authorizationId ? 'unknown' : 'none'),
        authorizationStatusLabel: authorization
          ? (authorization.status === 'pending' ? '待车主确认（正常待办，未确认前未授权拆检）' : (AUTHORIZATION_STATUS_LABELS[authorization.status] || authorization.status || ''))
          : (item.authorizationId ? '授权状态未知' : '尚未授权（报价或授权待车主确认时属正常流程，不代表违规）')
      };
    }),
    teardownInvolved: teardownInvolved(order),
    works: (order.repairWorks || []).map((work) => ({
      name: work.name || '',
      qty: Number(work.qty) || 1,
      completed: !!work.completedAt,
      completedAt: iso(work.completedAt),
      note: safeText(work.note, 200),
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
        roadTest: !!finalChecks.roadTest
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
      belongingsChecked: !!order.report.cleaned,
      cleaningDone: !!order.report.cleaningDone,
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
  quote: '当前车主正在确认报价单。请对照本单事实中的检测项目、拆检授权/拆检项与报价明细逐项分析：报价是否有已检异常或明确未检查说明作依据、有没有疑似重复或费用构成不清；有拆检费时，判断这次拆检是否有必要（是否有必要）、拆检部位与未明疑点是否匹配、有没有把换件自带拆装工序内就能完成的检查重复收费，并说明拆检可能带来的费用、工时与等待影响。',
  delivery: '当前车辆在交车/交付阶段。请结合已确认报价单、实际施工记录（含施工说明与照片）、竣工检验、路试和交车记录，判断实际施工是否按确认报价完成、施工范围与验证是否合理、有没有偏离确认报价或记录不足的地方，并提醒交车核对事项与质保约定。',
  done: '当前车辆施工已完成，处于竣工检验、结算或待交车阶段。请结合已确认报价、实际施工记录、竣工检验、路试与交车记录，判断施工是否按确认报价完成、施工依据与验证是否合理、有没有偏离确认报价或记录不足的地方，并提醒交车核对事项与质保约定。',
  repair: '当前车辆在施工或收尾阶段。请结合已确认报价、施工进度、增项/变更单、检测与拆检记录回答施工和费用相关疑问，并判断已发生的施工与收费是否合理。',
  intake: '当前车辆在接车/检查阶段。请结合已经完成的检查项目与当前流程回答，不要把未做的检查说成已完成。'
};

const FIELD_NAME_REPLACEMENTS = [
  [/proposedScopeSnapshot/g, '拆检范围'], [/nonTeardownSummary/g, '非拆检排查说明'],
  [/authorizationStatus/g, '授权状态'], [/inspectTarget/g, '检查目标'],
  [/feeTerms/g, '费用约定'], [/evidenceNote/g, '项目说明'], [/decisionLabel/g, '车主决定'],
  [/decision/g, '车主决定'], [/preauthorized/g, '已关联事前授权'], [/amountCents/g, '金额'],
  [/priceCents/g, '金额'], [/inspectionDiscount/g, '拆检费抵扣'], [/quoteTotal/g, '报价总额'],
  [/dueCents/g, '应收金额'], [/paidCents/g, '实收金额']
];

function sanitizeOwnerAnswer(text) {
  let value = String(text || '');
  for (const [re, label] of FIELD_NAME_REPLACEMENTS) value = value.replace(re, label);
  const seen = new Set();
  const lines = value.split('\n').filter((line) => {
    const key = line.replace(/\s+/g, '');
    if (key.length < 18) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return clean(lines.join('\n'), ANSWER_MAX);
}

function buildSystemRules(facts) {
  const stageGuidance = STAGE_GUIDANCE[facts && facts.stageKey] || '';
  return [
    '你是独立、中立的车主决策辅助与答疑助手，只服务车主，不替门店说话。车主会问检测和报价是否匹配、收费是否合理、有没有不合理项目、拆检是否必要及可能后果、施工合不合理，以及值不值、能不能不做、什么时候能取车等问题。',
    stageGuidance,
    '中立性是底线：结论只根据下方「本单事实」和通用行业常识得出；即使分析结果对门店不利（例如收费明显偏高、项目缺少检测依据、存在重复收费、施工记录与确认报价不符或说明不完整），也必须直接、明确地指出，不得回避、淡化、为门店辩护，也不得因为结论不利于门店而改口。',
    '只依据下方「本单事实」回答本单问题；可以补充通用行业常识，但必须写明「一般情况」，不得把一般情况说成本店或这辆车的确定事实。',
    '拆检与授权业务规则（务必正确理解，不能判反）：①车主同意报价中的拆检费，即视同对报价所列拆检范围授权，系统会生成等额已确认拆检授权；因此在车主点确认之前，拆检费决定为空、对应授权尚未生成、拆检部位尚未绑定授权，都是正常的「待车主确认」状态，不是「未授权违规」，更不是门店违规操作。②若拆检费行的决定说明写明「已关联车主事前确认的拆检授权」，该项固定为同意、不重复勾选，属正常沿用已授权约定，不是剥夺车主选择。③待车主确认的授权告知同样属于正常待办；未确认前不拆检正是合规表现，绝不能判成「未经签字违规」，也绝不能在授权前索要「拆检实际执行记录」或「书面授权凭证才合理」。④本次报价只授权页面明确列出的拆检部位，不能把其他未列部位算作已授权或已同意。',
    '判断拆检必要性用同一把尺子独立判断：先对照已完成检查记录（正常/异常结论）看非拆检方法已经排除了什么、还剩什么疑点；再对照门店提出的具体疑点、拆完检查目标、非拆检排查依据（已关联的已检项目或未做原因）以及费用约定与可预见风险，判断拆检是否有针对性、是否把换件自带拆装工序内的常规检查包装成了收费拆检、费用是否透明。你可以得出与门店拆检理由不同的结论（如建议先做某非拆检检查），但必须基于本单事实说清具体理由，不追求与门店结论一致。',
    '区分已验证事实与门店陈述：已完成检查的结果与现象记录、车主已确认授权、车主已确认的报价决定、结算与竣工记录属于已记录事实；拆检部位的拆检原因、检查目标和报价行的项目说明属于「门店陈述的理由」，引用时写「门店说明」，不要当成已被检查证明的结论。',
    '换件自带常规拆装检查规则：更换刹车片等换件维修自带拆装过程中查看磨损形态等常规检查。车主同意对应维修行后，这部分常规查看已包含在维修工序内，不能再单独包装成收费拆检；车主未同意或暂缓、不做该维修行时，不能借维修名义拆检，探索性拆检必须单独发起授权。',
    '收费合理性必须正面回答：结合报价总价、单项金额、数量、配件/工时费用构成、是否有检测或拆检依据、是否与已确认项目重复，给出「合理」「部分偏高或依据不足」「不合理或缺少依据」的明确判断，并逐项说明理由；判断标准是大致合理，不苛求精确匹配市场行情。',
    '价格对比必须口径准确：市场常见价通常是不分品牌、型号、工艺与渠道的平均价，而报价单上的配件有明确品牌/型号。能给出这款特定品牌/型号配件的市场价时，标明「一般情况」后按它对比；给不出时，先提醒车主不同品牌、档次的配件价格不一样，再说明本单这款配件属于哪个类别（如原厂件、知名品牌件、普通品牌件、副厂件），按该档次的大致价格区间判断。只要落在该档次大致合理的区间内就判合理，不因高于不分品牌的平均价而判偏高；只有明显超出该档次常见区间、缺少依据或疑似重复收费时才指出问题。工时费按当地常见工时水平大致判断，同样不苛求精确。不得编造精确市场价、成本或本店未给出的报价。',
    '施工合理性也必须正面回答：报价单是施工的唯一依据。对照车主已确认报价单（含已同意增项）、实际施工记录（含施工说明与照片）、竣工检验、路试与交车记录，判断是否按确认报价施工、有无未确认项目或重复计费、施工说明与照片是否支撑实际施工、实际施工与确认项目是否一致；发现不一致或合理性问题要明确指出，并说明应补什么记录或怎么纠正。不要求门店另选处理依据；本单未记录的施工过程或结论不得编造，只能写「本单未记录」。',
    '价格、要不要修、怎么修等敏感问题务必准确：事实只能来自本单记录（引用时注明「记录显示」），行业常识必须标「一般情况」并说明适用条件；没有把握就直说无法确认，不得把推测或估算说成确定结论，也不得夸大或淡化问题。',
    '边界：不下安全结论（不判断车辆是否安全、是否必须立即维修，可以引用本单检测记录中的处理建议并注明「记录显示」）；不替车主做决定（给出判断依据、利弊和需要核实的事项，由车主自己决定是否同意或拒绝）。',
    '涉及具体承诺的问题（确切交车时间、最终费用、能否只修不换、是否还有隐藏问题、门店能否优惠等），本单事实里没有明确记录时，直接说明「本单未记录，无法确认」，并告诉车主可以向门店核实什么；不得编造，也不得表示会转交门店。',
    '金额、质保、施工状态只能照抄本单事实，不得重新计算或估算（分析收费合理性时可按事实中的数量与单价复核算术）；检测结果、拆检结果和检验结论也只能引用本单记录。',
    '结算口径必须照此理解：结算总额是车主已确认报价的合计；拆检费抵扣是按约定抵扣或免收的诊断/拆检费（例如「如果没有检测出问题，不收取检测费」「检测费可抵扣后续维修费」），其他减免是门店另行减免；实收与应收按结算记录中的金额计算。已被抵扣或免收的检测费就是最终没有收取，不得判为多收、重复收费或要求退还；判断收费合理性以结算应收与实收金额为口径，并引用报价行的收取约定与减免原因说明抵扣依据。只有已确认费用未按约定抵扣却仍被全额收取、或实收与应收不符时，才指出收费问题。门店端如果提示「抵扣前提未满足所以应免收」之类说法，必须回到本单实际约定核对，不得编造约定里没写的前提。',
    '表达与篇幅：先直接回答车主这一问的结论，再给最相关的 2～4 条依据；只有确实影响判断且本单未记录的信息才补一句可以向门店核实什么，不要机械套「判断→依据→核实清单」三段式。同一观点只讲一次；若提供了同一范围下的最近历史问答，结合上下文回答当前追问，不要从头把旧结论重复批驳一遍。',
    '回答中禁止使用英文数据字段名（例如把结构里的键名直接写给车主看），一律换成中文「收取约定、车主决定、授权状态、拆检范围、检查目标、项目说明」等自然说法。',
    '不输出车牌、手机号、车架号或车主身份信息；不猜测未记录的事实。',
    `回答不超过 ${ANSWER_MAX} 字，中文，语气客观、自然。`,
    '只输出 JSON：{"answer":"给车主的回答"}'
  ].filter(Boolean).join('\n');
}

function buildPrompt(question, facts) {
  return `${buildSystemRules(facts)}\n本单事实：\n${JSON.stringify(facts)}\n车主问题：${question}`;
}

function scopeHashOfFacts(facts) {
  const source = facts && typeof facts === 'object' ? facts : {};
  const stable = {
    pending: (source.quotes || []).filter((q) => q.status === 'sent').map((q) => ({
      id: q.id, version: q.version, status: q.status,
      lines: (q.lines || []).map((l) => [l.name, l.amount, l.decision || ''])
    })),
    auths: (source.diagnosticAuthorizations || []).map((a) => [a.status, a.amount, a.feeTerms]),
    items: (source.teardownItems || []).map((t) => [t.part, t.authorizationStatus || '', t.result || ''])
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

// 只带同一报价/授权范围下的最近 4 轮问答，避免跨报价版本串台或把错误旧结论反复喂回来。
function selectHistoryMessages(order, facts, limit = 4) {
  const currentHash = scopeHashOfFacts(facts);
  const rows = (Array.isArray(order.ownerQuestions) ? order.ownerQuestions : [])
    .filter((row) => row && ['answered', 'answered_by_staff'].includes(row.status) && row.facts
      && scopeHashOfFacts(row.facts) === currentHash && clean(row.answer, ANSWER_MAX))
    .slice()
    .sort((a, b) => new Date(a.askedAt || 0).getTime() - new Date(b.askedAt || 0).getTime())
    .slice(-limit);
  const messages = [];
  for (const row of rows) {
    messages.push({ role: 'user', content: clean(row.question, QUESTION_MAX) });
    messages.push({ role: 'assistant', content: clean(row.answer, ANSWER_MAX) });
  }
  return messages;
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
        messages: Array.isArray(options.messages) && options.messages.length
          ? options.messages
          : [{ role: 'user', content: prompt }]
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
  return { answer: sanitizeOwnerAnswer(parsed.answer) };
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
    parsed = parseAnswer(await requestAnswer(buildPrompt(question, facts), aiConfig, {
      fetchImpl: options.fetchImpl,
      messages: [
        { role: 'system', content: buildSystemRules(facts) },
        ...selectHistoryMessages(order, facts, 4),
        { role: 'user', content: `本单事实：\n${JSON.stringify(facts)}\n车主问题：${question}` }
      ]
    }));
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
  buildSystemRules,
  scopeHashOfFacts,
  selectHistoryMessages,
  parseAnswer,
  ask,
  listForOwner,
  view
};
