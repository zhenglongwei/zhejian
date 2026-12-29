const { uncheckedItemsFor } = require('../../../constants/precheck-checklist');

const RESULT_LABELS = { normal: '正常', abnormal: '异常', na: '不适用' };

// 门店安排的补检：只记录安排，不记录「已完成」；进度按预检页真实补录的结论实时计算。
function uncheckedFollowUpView(followUp) {
  if (!followUp || typeof followUp !== 'object') return null;
  if (followUp.status !== 'planned') return null;
  return {
    status: 'planned',
    statusLabel: '门店已安排补检',
    note: String(followUp.note || ''),
    quoteId: String(followUp.quoteId || ''),
    byName: String(followUp.byName || ''),
    at: followUp.at || null
  };
}

// 这一版报价给车主看的未检查清单：发出时固化在报价里，早期报价退回按当前预检情况实时计算。
function uncheckedItemsOfQuote(quote, order) {
  const snapshot = quote && quote.uncheckedSnapshot;
  if (!Array.isArray(snapshot)) {
    return uncheckedItemsFor({
      inspectionItems: (order && order.inspectionItems) || [],
      precheckMode: order && order.precheckMode,
      precheckSchemaVersion: order && order.precheckSchemaVersion,
      liftDone: order && order.liftDone
    }).map((item) => ({
      name: item.name,
      groupName: item.groupName || '',
      reason: item.reason || '本次未检查'
    }));
  }
  return snapshot
    .map((item) => ({
      name: String((item && item.name) || '').trim(),
      groupName: String((item && item.groupName) || ''),
      reason: String((item && item.reason) || '本次未检查')
    }))
    .filter((item) => item.name);
}

function conclusionOf(result, item) {
  if (result === 'normal') return '已检查，未发现异常';
  if (result === 'na') return '本次检查不适用';
  const parts = [item && item.bodyPart, item && item.note].map((value) => String(value || '').trim()).filter(Boolean);
  return parts.length ? parts.join('：') : '发现异常，详见检查报告';
}

// 补检进度：清单项按名称与当前预检记录对齐，只有预检页真实补录了结论（且不是「未检查」）才算已补检。
function uncheckedProgressOf(items, inspectionItems) {
  const savedByName = new Map((inspectionItems || []).map((item) => [String(item.name || '').trim(), item]));
  const rows = (items || [])
    .map((entry) => {
      const name = String((entry && entry.name) || '').trim();
      const current = savedByName.get(name);
      const result = current && current.result ? current.result : '';
      const done = !!result && result !== 'unchecked';
      return {
        name,
        groupName: String((entry && entry.groupName) || ''),
        reason: String((entry && entry.reason) || '本次未检查'),
        status: done ? 'done' : 'pending',
        statusLabel: done ? '已补检' : '待补检',
        result,
        resultLabel: done ? (RESULT_LABELS[result] || '已检查') : '',
        conclusion: done ? conclusionOf(result, current) : ''
      };
    })
    .filter((row) => row.name);
  const done = rows.filter((row) => row.status === 'done').length;
  return {
    total: rows.length,
    done,
    pending: rows.length - done,
    percent: rows.length ? Math.round((done * 100) / rows.length) : 0,
    items: rows
  };
}

function quotesByRecency(order) {
  return ((order && order.quotes) || [])
    .filter((quote) => quote.status !== 'void')
    .slice()
    .sort((a, b) => new Date(b.issuedAt || b.createdAt || 0) - new Date(a.issuedAt || a.createdAt || 0));
}

// 补检跟进对应的那一版报价：优先门店安排时指向的报价，其次车主要求补检的，再其次最新发出且带清单的。
function followUpQuoteOf(order) {
  const quotes = quotesByRecency(order);
  const followUp = order && order.uncheckedFollowUp;
  if (followUp && followUp.quoteId) {
    const matched = quotes.find((quote) => quote.id === followUp.quoteId);
    if (matched) return matched;
  }
  return quotes.find((quote) => quote.uncheckedAck && quote.uncheckedAck.status === 'requested')
    || quotes.find((quote) => quote.uncheckedAck)
    || quotes.find((quote) => Array.isArray(quote.uncheckedSnapshot))
    || quotes[0]
    || null;
}

// 门店报价页、交车页、结算页共用：同一份清单 + 同一套进度口径。
function quoteUncheckedFollowUpView(quote, order) {
  const items = quote ? uncheckedItemsOfQuote(quote, order) : [];
  const ack = quote && quote.uncheckedAck && typeof quote.uncheckedAck === 'object' ? quote.uncheckedAck : null;
  return {
    quoteId: quote ? quote.id : '',
    ackStatus: ack && ack.status ? ack.status : '',
    followUp: uncheckedFollowUpView(order && order.uncheckedFollowUp),
    progress: uncheckedProgressOf(items, order && order.inspectionItems)
  };
}

module.exports = {
  uncheckedFollowUpView,
  uncheckedItemsOfQuote,
  uncheckedProgressOf,
  followUpQuoteOf,
  quoteUncheckedFollowUpView
};
