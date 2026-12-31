// 报价项目口径：门店端与后端共用。
// 正式报价行只放已确诊的确定维修动作；检查类、未确诊条件更换类不单独成行，只能并入「深度诊断/拆检费」范围。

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

// 检查类与“视情况/按需/必要时”等未确诊条件项目都不能单独作为报价行，只能并入「深度诊断/拆检费」范围。
const INSPECTION_NAME_RE = /(检查|检测|诊断|排查|查验|查|拆检|路试|试车|测试|探伤|复检|核验|读码|解码|故障码|数据流|内窥镜)/;
const INSPECTION_SUFFIX_RE = /(检查|检测|诊断|排查|查验|拆检|路试|试车|测试|探伤|复检|核验|读码|解码|故障码|数据流|内窥镜)(?:费|费用|工时|价格)?$/;
const CONDITIONAL_ACTION_RE = /(是否|要不要|需不需要|看看|待定|视情况|按需|必要时|酌情|视情)/;
// 症状复现、听诊定位是检查/诊断动作，不是维修项目；即使名称里带“定位”也不能当四轮定位放行。
const SYMPTOM_OBSERVATION_RE = /(复现|再现|听诊)/;
const COUPLED_CHECK_REPAIR_RE = /(检查|检测|诊断|排查|查验|拆检|探伤|复检|核验)[^，,；;]{0,20}(?:并|与|和|及|再|后)[^，,；;]{0,20}(?:更换|换|维修|修复|保养|清洗|清洁|调整|紧固|拆装)/;
const STRONG_REPAIR_RE = /(更换|换|维修|修复|检修|保养|钣金|喷漆|补漆|烤漆|抛光|打磨|打蜡|贴膜|镀晶|焊接|补胎|加注|添加|补充|加氟|疏通|清理|除锈|防腐|改色|翻新|升级|刷新|重写|修补|定位|动平衡|平衡|安装|加装)/;
const WEAK_REPAIR_RE = /(紧固|拧紧|润滑|清洁|清洗|调整|调校|调节|校正|复位|匹配|编程|编码|拆装)/;

function isInspectionQuoteName(value) {
  const name = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!name) return false;
  if (CONDITIONAL_ACTION_RE.test(name)) return true;
  if (SYMPTOM_OBSERVATION_RE.test(name)) return true;
  if (!INSPECTION_NAME_RE.test(name)) return false;
  if (COUPLED_CHECK_REPAIR_RE.test(name)) return true;
  if (STRONG_REPAIR_RE.test(name)) return false;
  if (WEAK_REPAIR_RE.test(name)) return INSPECTION_SUFFIX_RE.test(name);
  return true;
}

function inspectionQuoteLineError(name, options = {}) {
  const label = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  const quoted = label ? `「${label}」` : '检测/检查类项目';
  if (options && options.supplement) {
    return `${quoted}属于检测/检查项目，不能作为正式报价项目；新增报价不能包含「深度诊断/拆检费」`;
  }
  return `${quoted}属于检测/检查项目，不能作为正式报价项目；如需收费请合并在「深度诊断/拆检费」中（已确诊项目请写纯维修动作名称，未确诊检查或“视情况更换”请写入拆检费范围说明）`;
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
