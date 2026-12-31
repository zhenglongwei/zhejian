const { agreedQuoteTotal } = require('./owner-decisions');
const { completionDeclared } = require('./evidence');
const teardownDomain = require('./teardown');

function money(value) {
  return Number(value || 0);
}

function activeQuotes(order) {
  return order.quotes;
}

function isPrecheckCompleted(order) {
  return !!order.precheckCompletedAt;
}

function confirmedMainQuote(order) {
  return teardownDomain.latestConfirmedMainQuote(order);
}

function pendingSupplement(order) {
  return activeQuotes(order).find((quote) => quote.kind === 'supplement' && quote.status === 'sent') || null;
}

function confirmedSupplements(order) {
  return activeQuotes(order).filter((quote) => quote.kind === 'supplement' && quote.status === 'confirmed');
}

// 车主已同意、可以进入施工的项目（拆检费属检查项，不算施工项目）。
function confirmedRepairLines(order) {
  return activeQuotes(order)
    .filter((quote) => quote.status === 'confirmed')
    .reduce((result, quote) => result.concat((quote.lines || []).filter((line) => (
      (line.kind || 'repair') === 'repair' && (line.decision || 'agree') === 'agree'
    ))), []);
}

function quoteTotal(quote) {
  return quote ? quote.totalCents : 0;
}

function settlementAmounts(order) {
  const main = confirmedMainQuote(order);
  const supplements = confirmedSupplements(order);
  const confirmedQuoteTotal = agreedQuoteTotal(main)
    + supplements.reduce((sum, quote) => sum + agreedQuoteTotal(quote), 0);
  const settlement = order.settlement;
  const inspectionDiscount = settlement ? money(settlement.inspectionDiscountCents) : 0;
  const otherDiscount = settlement ? money(settlement.otherDiscountCents) : 0;
  const authorizedFee = (order.diagnosticAuthorizations || [])
    .filter((item) => item.status === 'confirmed')
    .reduce((sum, item) => Math.max(sum, money(item.amountCents)), 0);
  const diagnosisOnly = settlement && settlement.kind === 'diagnosis_only';
  const effectiveQuoteTotal = diagnosisOnly && settlement ? money(settlement.quoteTotalCents) : confirmedQuoteTotal;
  const due = settlement
    ? money(settlement.dueCents)
    : Math.max(0, effectiveQuoteTotal - inspectionDiscount - otherDiscount);
  return {
    quoteTotal: effectiveQuoteTotal,
    supplementTotal: supplements.reduce((sum, quote) => sum + agreedQuoteTotal(quote), 0),
    inspectionDiscount,
    otherDiscount,
    due,
    paid: settlement ? money(settlement.paidCents) : 0,
    settled: !!(settlement && settlement.status === 'settled'),
    diagnosisOnly
  };
}

// 拆检优先于正式维修：已有已确认拆检授权（含报价确认视同授权）但部位未登记、
// 结果未记全时，开工前流程停在待拆检。拆检报告在结果记全时由系统自动生成并随报价单附带，不再单独卡报告发布。
function teardownPending(order) {
  const authorizations = order.diagnosticAuthorizations || [];
  const confirmedDisassembly = authorizations.filter((item) => item.status === 'confirmed' && item.kind === 'disassembly');
  if (!confirmedDisassembly.length) return false;
  const items = order.teardownItems || [];
  const authorized = teardownDomain.authorizedItems(items, authorizations);
  const missing = teardownDomain.missingResultItems(items, authorizations);
  return !authorized.length || missing.length > 0;
}

function workflowOf(order) {
  if (order.deliveredAt) {
    return { status: 'archived', label: '已交车归档', stage: 'delivery' };
  }
  if (order.cancelledAt) {
    return { status: 'ended', label: order.endType === 'diagnosis_only' ? '诊断/拆检结算后结束' : '已结束', stage: 'delivery' };
  }
  const diagnosisSettled = order.settlement && order.settlement.kind === 'diagnosis_only'
    && order.settlement.status === 'settled';
  if (diagnosisSettled) {
    return { status: 'diagnosis_delivery', label: '诊断费已结清，待复原提车', stage: 'delivery' };
  }
  if (!isPrecheckCompleted(order)) {
    return { status: 'prechecking', label: '预检中', stage: 'intake' };
  }

  const quotes = activeQuotes(order);
  const main = confirmedMainQuote(order);
  const latestMain = quotes.filter((quote) => quote.kind !== 'supplement').slice(-1)[0] || null;
  const pending = pendingSupplement(order);
  if (pending) {
    return { status: 'supplement_pending', label: '增项待车主确认', stage: 'repair' };
  }
  if (!main) {
    if (latestMain && latestMain.status === 'sent') {
      return { status: 'quote_pending', label: '报价待车主确认', stage: 'quote' };
    }
    if (latestMain && latestMain.status === 'rejected') {
      return { status: 'quote_rejected', label: '报价未确认', stage: 'quote' };
    }
    return { status: 'quote_ready', label: '待报价', stage: 'quote' };
  }

  if (teardownPending(order) && !order.repairCompletedAt) {
    return { status: 'teardown_pending', label: '待拆检', stage: 'teardown' };
  }

  if (order.repairCompletedAt) {
    if (order.qualityStatus === 'pending') return { status: 'quality_pending', label: '待竣工检验', stage: 'done' };
    if (order.qualityStatus === 'rework') return { status: 'rework', label: '返工中', stage: 'repair' };
    if (order.qualityStatus === 'passed') {
      const amounts = settlementAmounts(order);
      // 已收款的历史单仍进入交车，避免旧单因后加的竣工声明被卡住。
      if (!completionDeclared(order) && !amounts.settled) {
        return { status: 'completion_pending', label: '待竣工检验', stage: 'done' };
      }
      if (!amounts.settled) return { status: 'settlement_pending', label: '待结算收款', stage: 'done' };
      return { status: 'paid', label: '已收款，待交车', stage: 'delivery' };
    }
  }
  if (order.qualityStatus === 'rework') return { status: 'rework', label: '返工中', stage: 'repair' };
  // 主报价已确认但还没有任何可施工项目（例如只确认了拆检费）：
  // 拆检完成后先回到报价节点，把真正的维修项目报价给车主确认，再进入派工/开工。
  if (!confirmedRepairLines(order).length) {
    return { status: 'supplement_ready', label: '待报价', stage: 'quote' };
  }
  if (order.startedAt) return { status: 'repairing', label: '施工中', stage: 'repair' };
  if (!order.assignedToId) return { status: 'assignment_pending', label: '待派工', stage: 'repair' };
  return { status: 'ready_to_start', label: '待开工', stage: 'repair' };
}

module.exports = {
  workflowOf,
  isPrecheckCompleted,
  teardownPending,
  confirmedMainQuote,
  pendingSupplement,
  confirmedSupplements,
  confirmedRepairLines,
  settlementAmounts,
  quoteTotal
};
