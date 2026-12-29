// 拆检口径：门店端与后端共用。
// 拆检项写进同一份检测清单：独立授权、独立结果、独立报告段。
// 授权必须写明拆哪些部位、为什么必须拆、拆完看什么、费用和可预见风险，车主同意之后才能拆、才能记录结果。
// AI 只出清单草稿，不判断拆检结果、不定价、不下安全结论。

const TEARDOWN_STAGE = 'teardown';

// AiJudgment 中拆检清单草稿用到的判断类型
const TEARDOWN_KIND_PART = 'teardown_part';
const TEARDOWN_KINDS = [TEARDOWN_KIND_PART];

// 清单推导依据：症状推导、预检异常项、车型常见故障、店员补充，以及车主确认的报价拆检范围。
const TEARDOWN_SOURCES = ['symptom', 'precheck', 'vehicle', 'manual', 'quote'];

const TEARDOWN_SOURCE_LABELS = {
  symptom: '症状推导',
  precheck: '预检异常项',
  vehicle: '车型常见故障',
  manual: '店员补充',
  quote: '报价单'
};

// 拆检结果三态；空串只表示尚未拆检。
const TEARDOWN_RESULTS = ['normal', 'abnormal', 'unchecked'];

const TEARDOWN_RESULT_LABELS = {
  '': '待拆检',
  normal: '拆检未见异常',
  abnormal: '拆检发现异常',
  unchecked: '本次未拆检'
};

const MAX_TEARDOWN_PARTS = 8;
const PART_MAX = 60;
const REASON_MAX = 300;
const INSPECT_TARGET_MAX = 300;
const FINDING_MAX = 500;
const SOURCE_ITEM_MAX = 100;

// 拆检授权不做上限授权、不做按实结算：授权金额就是明确费用。
const OPEN_ENDED_FEE_PATTERN = /上限|封顶|按实|实报实销|实际为准|最高不超|不超过|另计|待定/;

function isTeardownSource(value) {
  return TEARDOWN_SOURCES.includes(value);
}

function isTeardownResult(value) {
  return TEARDOWN_RESULTS.includes(value);
}

function teardownSourceLabel(value) {
  return TEARDOWN_SOURCE_LABELS[value] || '';
}

function teardownResultLabel(value) {
  return TEARDOWN_RESULT_LABELS[value] || TEARDOWN_RESULT_LABELS[''];
}

function hasOpenEndedFeeTerms(value) {
  return OPEN_ENDED_FEE_PATTERN.test(String(value || ''));
}

module.exports = {
  TEARDOWN_STAGE,
  TEARDOWN_KIND_PART,
  TEARDOWN_KINDS,
  TEARDOWN_SOURCES,
  TEARDOWN_SOURCE_LABELS,
  TEARDOWN_RESULTS,
  TEARDOWN_RESULT_LABELS,
  MAX_TEARDOWN_PARTS,
  PART_MAX,
  REASON_MAX,
  INSPECT_TARGET_MAX,
  FINDING_MAX,
  SOURCE_ITEM_MAX,
  OPEN_ENDED_FEE_PATTERN,
  isTeardownSource,
  isTeardownResult,
  teardownSourceLabel,
  teardownResultLabel,
  hasOpenEndedFeeTerms
};
