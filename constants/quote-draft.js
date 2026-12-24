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

// 检测/检查类只能合并在「深度诊断/拆检费」，不能作为正式报价项目。
// 带明确维修动作（更换、修复等）的复合项目仍按维修项目处理。
const INSPECTION_NAME_RE = /(检查|检测|诊断|排查|查验|查|拆检|路试|试车|测试|探伤|复检|核验|读码|解码|故障码|数据流|内窥镜)/;
const INSPECTION_SUFFIX_RE = /(检查|检测|诊断|排查|查验|拆检|路试|试车|测试|探伤|复检|核验|读码|解码|故障码|数据流|内窥镜)(?:费|费用|工时|价格)?$/;
const UNDECIDED_ACTION_RE = /(是否|要不要|需不需要|看看|待定|视情况)/;
const STRONG_REPAIR_RE = /(更换|换|维修|修复|检修|保养|钣金|喷漆|补漆|烤漆|抛光|打磨|打蜡|贴膜|镀晶|焊接|补胎|加注|添加|补充|加氟|疏通|清理|除锈|防腐|改色|翻新|升级|刷新|重写|修补|定位|动平衡|平衡|安装|加装)/;
const WEAK_REPAIR_RE = /(紧固|拧紧|润滑|清洁|清洗|调整|调校|调节|校正|复位|匹配|编程|编码|拆装)/;

function isInspectionQuoteName(value) {
  const name = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!name || !INSPECTION_NAME_RE.test(name)) return false;
  if (UNDECIDED_ACTION_RE.test(name)) return true;
  if (STRONG_REPAIR_RE.test(name)) return false;
  if (WEAK_REPAIR_RE.test(name)) return INSPECTION_SUFFIX_RE.test(name);
  return true;
}

function inspectionQuoteLineError(name, options = {}) {
  const label = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  const quoted = label ? `「${label}」` : '检测/检查类项目';
  if (options && options.supplement) {
    return `${quoted}属于检测/检查项目，不能作为正式报价项目；增项报价不能新增「深度诊断/拆检费」`;
  }
  return `${quoted}属于检测/检查项目，不能作为正式报价项目；如需收费请合并在「深度诊断/拆检费」中`;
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
  quoteSourceLabel,
  isInspectionQuoteName,
  inspectionQuoteLineError
};
