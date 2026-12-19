// 质检 AI 预填口径（门店端与后端共用）。
// AI 按项目类型与施工留证照片预填核验结果，同一核验方法的项目合并为一行。
// 预填只是草稿：可见、可否决、可留痕；核验结果仍由店员在提交质检时写入业务数据。
// 涉及安全部位或把握较低的预填必须店员逐项过目，不能批量确认；AI 不下安全结论。

const QUALITY_ASSIST_STAGE = 'quality';
const PREFILL_KIND = 'quality_prefill';

const RESULTS = ['passed', 'issue', 'not_checked'];

const RESULT_LABELS = {
  passed: '复验正常',
  issue: '存在异常，已返工或待处理',
  not_checked: '未执行 / 无法判断'
};

const REASON_MAX = 500;
const NOTE_MAX = 300;
// 每组最多送内部视觉服务核对的照片数，避免整单留证一次性外发。
const MAX_PHOTOS_PER_GROUP = 6;
const VISION_BATCH_SIZE = 4;

function isQualityAssistKind(kind) {
  return kind === PREFILL_KIND;
}

function resultLabel(result) {
  return RESULT_LABELS[result] || '未预填';
}

module.exports = {
  QUALITY_ASSIST_STAGE,
  PREFILL_KIND,
  RESULTS,
  RESULT_LABELS,
  REASON_MAX,
  NOTE_MAX,
  MAX_PHOTOS_PER_GROUP,
  VISION_BATCH_SIZE,
  isQualityAssistKind,
  resultLabel
};
