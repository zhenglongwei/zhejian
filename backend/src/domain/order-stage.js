function currentQuote(order) {
  const quotes = (order.quotes || [])
    .filter((quote) => quote.status !== 'void' && quote.kind !== 'supplement')
    .slice()
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return quotes[0] || null;
}

const { isPrecheckCompleted, workflowOf } = require('./workflow');

function deriveStage(order) {
  if (order.deliveredAt || order.report || order.cancelledAt) return 'delivery';
  if (order.settlement && order.settlement.kind === 'diagnosis_only' && order.settlement.status === 'settled') return 'delivery';
  if (order.repairCompletedAt || order.qualityStatus === 'passed') return 'done';

  const workflow = workflowOf(order);
  if (workflow.status === 'supplement_ready') return 'quote';
  const quote = currentQuote(order);
  const mainConfirmed = quote && quote.status === 'confirmed';
  if (mainConfirmed || order.startedAt || order.assignedToId || order.qualityStatus === 'rework') return 'repair';
  if (isPrecheckCompleted(order)) return 'quote';

  if (['doing', 'done'].includes(order.inspectState)) return 'inspect';
  return 'intake';
}

function matchesFilter(order, filter) {
  const stage = deriveStage(order);
  const quote = currentQuote(order);

  if (!filter || filter === 'all') return true;
  if (filter === 'quote') {
    return !order.cancelledAt && (!quote || quote.status === 'draft' || workflowOf(order).status === 'supplement_ready');
  }
  if (filter === 'confirm') {
    return !order.cancelledAt && ((!!quote && quote.status === 'sent')
      || (order.quotes || []).some((item) => item.kind === 'supplement' && item.status === 'sent'));
  }
  if (filter === 'progress') return !order.cancelledAt && (stage === 'repair' || stage === 'done');
  if (filter === 'done') return !!order.deliveredAt || !!order.cancelledAt;
  return true;
}

module.exports = { currentQuote, deriveStage, matchesFilter };
