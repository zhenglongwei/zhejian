// AI 判断的可见、可否决、可留痕口径：门店端与后端共用。
// 草稿不是事实：只有店员确认过的判断才算写入业务数据。

const JUDGMENT_STAGES = ['precheck', 'teardown', 'quote', 'work', 'quality', 'completion', 'handover', 'case'];

const STAGE_LABELS = {
  precheck: '预检',
  teardown: '拆检',
  quote: '报价',
  work: '施工',
  quality: '质检',
  completion: '竣工',
  handover: '交车',
  case: '案例'
};

const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];

const CONFIDENCE_LABELS = {
  high: '把握高',
  medium: '把握一般',
  low: '把握低'
};

// 涉及安全或价格的判断禁止批量确认，必须店员逐项过目。
const RISK_KINDS = ['safety', 'price'];

const RISK_LABELS = {
  safety: '涉及安全',
  price: '涉及价格'
};

const JUDGMENT_STATUSES = ['pending', 'accepted', 'rejected'];

const STATUS_LABELS = {
  pending: '待确认',
  accepted: '已确认',
  rejected: '已否决'
};

function isValidStage(stage) {
  return JUDGMENT_STAGES.includes(stage);
}

function isValidConfidence(confidence) {
  return CONFIDENCE_LEVELS.includes(confidence);
}

function isValidStatus(status) {
  return JUDGMENT_STATUSES.includes(status);
}

// 低把握、涉及安全、涉及价格的判断必须逐项过目，不允许整单批量确认。
function requiresIndividualReview(judgment) {
  if (!judgment) return true;
  if (RISK_KINDS.includes(judgment.risk)) return true;
  return judgment.confidence === 'low';
}

function stageLabel(stage) {
  return STAGE_LABELS[stage] || '未知环节';
}

function confidenceLabel(confidence) {
  return CONFIDENCE_LABELS[confidence] || '把握未知';
}

function riskLabel(risk) {
  return RISK_LABELS[risk] || '';
}

function statusLabel(status) {
  return STATUS_LABELS[status] || '待确认';
}

// 店员改判：AI 的判断没有被采纳（rejected），同时记录了店员自己的处置（override）。
function isOverridden(judgment) {
  return !!(judgment && judgment.status === 'rejected' && judgment.override);
}

function decisionStatusLabel(judgment) {
  if (!judgment) return 'AI 未判定';
  if (isOverridden(judgment)) return '已改判';
  return statusLabel(judgment.status);
}

module.exports = {
  JUDGMENT_STAGES,
  STAGE_LABELS,
  CONFIDENCE_LEVELS,
  CONFIDENCE_LABELS,
  RISK_KINDS,
  RISK_LABELS,
  JUDGMENT_STATUSES,
  STATUS_LABELS,
  isValidStage,
  isValidConfidence,
  isValidStatus,
  requiresIndividualReview,
  isOverridden,
  stageLabel,
  confidenceLabel,
  riskLabel,
  statusLabel,
  decisionStatusLabel
};
