// 门店报价页、交车页、结算页共用：把后端「未检查项 + 补检进度」口径转成页面展示结构。
// 进度只按预检页真实补录的结论计算，页面不能自己标完成。
function uncheckedNoticeOf(order) {
  const progress = order && order.uncheckedProgress;
  const ackStatus = (order && order.uncheckedAckStatus) || '';
  if (!progress || !progress.total || !ackStatus) return null;
  const acknowledged = ackStatus === 'acknowledged';
  return {
    acknowledged,
    followUp: !!(order && order.uncheckedFollowUp),
    total: progress.total,
    done: progress.done,
    pending: progress.pending,
    summary: acknowledged
      ? `车主已知悉 ${progress.total} 项本次未检查（未检查不代表正常）`
      : `车主要求补检：已补检 ${progress.done}/${progress.total} 项${progress.pending ? `，还有 ${progress.pending} 项未补检` : '，已全部补检'}`,
    items: progress.items.map((item) => ({
      name: item.name,
      // 已补检的展示真实结论；没补检的，车主已知悉就写「未检查」，要求补检就写「待补检」。
      statusText: item.status === 'done' ? item.statusLabel : (acknowledged ? '未检查' : item.statusLabel),
      reason: item.status === 'done'
        ? `${item.resultLabel} · ${item.conclusion}`
        : item.reason
    }))
  };
}

module.exports = { uncheckedNoticeOf };
