const DECISIONS = Object.freeze(['agree', 'defer', 'reject']);
const { lineAmountCents } = require('../../../utils/quote-line');

// 历史已确认报价没有逐项决定，保留原先“确认即全部施工”的业务含义。
function lineDecision(line, quote) {
  const value = String(line && line.decision || '');
  if (DECISIONS.includes(value)) return value;
  // 未随查询带出 status 的历史/内存报价，只要没有明确拒绝或作废，也按已确认兼容。
  if (!quote || quote.status === undefined || quote.status === null || quote.status === '') return 'agree';
  return quote.status === 'confirmed' ? 'agree' : '';
}

function lineAmount(line) {
  return lineAmountCents(line && line.qty, line && line.priceCents);
}

function agreedLines(quote) {
  if (!quote || quote.status !== 'confirmed') return [];
  return (quote.lines || []).filter((line) => lineDecision(line, quote) === 'agree');
}

function agreedQuoteTotal(quote) {
  if (!quote) return 0;
  const agreed = agreedLines(quote);
  const total = agreed.reduce((sum, line) => sum + lineAmount(line), 0);
  // 极旧的内存/历史数据可能只有单据总额；仅在全部项目同意且行价格缺失时兜底。
  const missingLinePrices = (quote.lines || []).every((line) => line.priceCents === undefined || line.priceCents === null);
  const allAgreed = agreed.length === (quote.lines || []).length;
  if (!total && allAgreed && missingLinePrices) return Number(quote.totalCents) || 0;
  return total;
}

function quoteDecisionSummary(quote) {
  const lines = quote && quote.lines || [];
  return lines.reduce((summary, line) => {
    const decision = lineDecision(line, quote);
    if (decision === 'agree') summary.agree += 1;
    else if (decision === 'defer') summary.defer += 1;
    else if (decision === 'reject') summary.reject += 1;
    else summary.pending += 1;
    return summary;
  }, { agree: 0, defer: 0, reject: 0, pending: 0 });
}

module.exports = {
  DECISIONS,
  lineDecision,
  lineAmount,
  agreedLines,
  agreedQuoteTotal,
  quoteDecisionSummary
};
