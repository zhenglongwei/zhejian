// 报价发送时的报告配对纯函数，门店端与后端共用。
// 报告按发布时间/内部版本倒序传入；不同范围的报告并列有效，不按“新版本替换旧版本”处理。
const { scopeLabel } = require('../constants/precheck-report');
const { formatReportDateTime } = require('./precheck-report');

function reportsDesc(list) {
  return (list || []).slice().sort((a, b) => {
    const timeDiff = new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime();
    if (timeDiff) return timeDiff;
    return (b.version || 0) - (a.version || 0);
  });
}

function pickReportForQuote(quote, order) {
  const reports = reportsDesc(order && order.precheckReports);
  if (!reports.length) return '';
  const quotes = (order && order.quotes) || [];
  const currentQuote = quote && quote.id
    ? quotes.find((item) => item.id === quote.id) || quote
    : quote;

  // 已随该报价发出的报告优先，避免重复发送时被静默换成另一份。
  if (currentQuote && currentQuote.precheckReportId
    && reports.some((r) => r.id === currentQuote.precheckReportId)) {
    return currentQuote.precheckReportId;
  }

  const byScope = (scope) => reports.find((r) => (r.scope || 'precheck') === scope);
  if (currentQuote && currentQuote.kind === 'supplement') {
    const supplement = byScope('supplement');
    if (supplement) return supplement.id;
    const mainQuote = quotes.find((q) => (q.kind || 'main') === 'main' && q.status !== 'void');
    if (mainQuote && mainQuote.precheckReportId) {
      const mainReport = reports.find((r) => r.id === mainQuote.precheckReportId);
      if (mainReport) return mainReport.id;
    }
  }
  return (byScope('diagnosis') || byScope('precheck') || reports[0]).id;
}

function reportOptions(order) {
  return reportsDesc(order && order.precheckReports).map((report) => ({
    id: report.id,
    scope: report.scope || 'precheck',
    scopeLabel: report.scopeLabel || scopeLabel(report.scope),
    publishedAt: report.publishedAt || null,
    publishedAtText: report.publishedAtText || formatReportDateTime(report.publishedAt)
  }));
}

// 返回发送面板所需的选项与默认选中项；无报告时 options 为空。
function buildReportPicker(order, quote) {
  const options = reportOptions(order);
  if (!options.length) {
    return {
      availableReports: [],
      selectedReportIndex: 0,
      selectedReportId: '',
      selectedReportLabel: '',
      selectedReportPublishedAtText: ''
    };
  }
  const defaultId = pickReportForQuote(quote, order) || options[0].id;
  const index = Math.max(0, options.findIndex((r) => r.id === defaultId));
  const selected = options[index];
  return {
    availableReports: options,
    selectedReportIndex: index,
    selectedReportId: selected.id,
    selectedReportLabel: selected.scopeLabel,
    selectedReportPublishedAtText: selected.publishedAtText
  };
}

module.exports = { reportsDesc, pickReportForQuote, reportOptions, buildReportPicker };
