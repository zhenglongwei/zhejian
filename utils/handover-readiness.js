function mainQuoteOf(order) {
  if (!order) return null;
  return order.mainQuote
    || (order.quotes || []).filter((quote) => quote.kind !== 'supplement').slice(-1)[0]
    || null;
}

function handoverReadiness(order) {
  const current = order || {};
  const delivered = !!current.deliveredAt || !!current.report;
  const diagnosisOnly = !!(current.settlement && current.settlement.kind === 'diagnosis_only');
  const settlementSettled = !!(current.settlement && current.settlement.status === 'settled');

  if (delivered) {
    return { delivered: true, diagnosisOnly, ready: true, items: [], pendingCount: 0, firstPending: null };
  }

  let items;
  if (diagnosisOnly) {
    items = [
      {
        key: 'settlement',
        label: '诊断/拆检费用已结清',
        done: settlementSettled,
        permission: 'settlementWrite',
        action: 'settlement',
        actionLabel: '去结算'
      }
    ];
  } else {
    const quote = mainQuoteOf(current);
    const quoteConfirmed = !!quote && quote.status === 'confirmed';
    const repairDone = !!current.repairCompletedAt || current.qualityStatus === 'passed';
    const qualityPassed = current.qualityStatus === 'passed';
    const completionDeclared = !!(current.finalInspection && current.finalInspection.declared);
    const inspectionDone = qualityPassed && completionDeclared;
    items = [
      {
        key: 'quote',
        label: '车主已确认主报价',
        done: quoteConfirmed,
        permission: quote && quote.status === 'sent' ? 'quoteRead' : 'quoteWrite',
        action: quote && quote.status === 'sent' ? 'ownerQuote' : 'quote',
        actionLabel: quote && quote.status === 'sent' ? '发送车主确认' : '去报价'
      },
      {
        key: 'repair',
        label: '施工完成并已送检',
        done: repairDone,
        permission: 'repairWrite',
        action: 'repair',
        actionLabel: current.startedAt ? '去施工留证' : '去派工 / 开工'
      },
      {
        key: 'completion',
        label: '竣工检验完成并已声明合格证',
        done: inspectionDone,
        permission: 'qualityWrite',
        action: 'completion',
        actionLabel: qualityPassed && !completionDeclared ? '去补录' : '去竣工检验'
      },
      {
        key: 'settlement',
        label: '维修结算已结清',
        done: settlementSettled,
        permission: 'settlementWrite',
        action: 'settlement',
        actionLabel: '去结算'
      }
    ];
  }

  let previousDone = true;
  items.forEach((item) => {
    item.unlocked = previousDone;
    if (!item.done && !previousDone) {
      item.action = '';
      item.actionLabel = '待前序完成';
    }
    if (!item.done) previousDone = false;
  });

  const pending = items.filter((item) => !item.done);
  return {
    delivered: false,
    diagnosisOnly,
    ready: pending.length === 0,
    items,
    pendingCount: pending.length,
    firstPending: pending[0] || null
  };
}

module.exports = { handoverReadiness, mainQuoteOf };
