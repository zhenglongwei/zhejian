// 报价草稿口径：门店端与后端共用。
// AI 默认起草，店员否决：草稿包含项目名称、配件建议、工时建议和依据，不含价格。
// AI 不定价、不下安全结论、不替车主做决定；价格区间只来自本店历史报价事实。

const QUOTE_STAGE = 'quote';

// AiJudgment 中报价草稿用到的判断类型
const QUOTE_KIND_LINE = 'quote_line';
const QUOTE_KINDS = [QUOTE_KIND_LINE];

// 草稿依据来源：本单检测异常（含拆检结论）为主，同车型常见项目为补充。
const QUOTE_SOURCES = ['precheck', 'teardown', 'vehicle'];

const QUOTE_SOURCE_LABELS = {
  precheck: '预检异常项',
  teardown: '拆检结论',
  vehicle: '同车型常见项目'
};

const MAX_QUOTE_DRAFT_LINES = 8;
const NAME_MAX = 120;
const ADVICE_MAX = 300;
const BASIS_MAX = 300;
const SOURCE_ITEM_MAX = 100;

function isQuoteSource(value) {
  return QUOTE_SOURCES.includes(value);
}

function quoteSourceLabel(value) {
  return QUOTE_SOURCE_LABELS[value] || '';
}

module.exports = {
  QUOTE_STAGE,
  QUOTE_KIND_LINE,
  QUOTE_KINDS,
  QUOTE_SOURCES,
  QUOTE_SOURCE_LABELS,
  MAX_QUOTE_DRAFT_LINES,
  NAME_MAX,
  ADVICE_MAX,
  BASIS_MAX,
  SOURCE_ITEM_MAX,
  isQuoteSource,
  quoteSourceLabel
};
