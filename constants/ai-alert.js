// AI 主动预警口径：门店端与后端共用。
// AI 全程盯着这一单主动提醒；每条预警都是一条 AI 判断：可见、可否决、可留痕。
// 涉及价格或把握程度低的预警禁止批量确认，必须店员逐项过目。
// AI 不定价、不下安全结论：价格异常只用本店历史均价事实比对，是否处理由店员与车主决定。

const ALERT_KIND_PREFIX = 'alert_';

const ALERT_TYPES = [
  'missing_item',
  'no_basis',
  'missing_evidence',
  'history_conflict',
  'price_outlier',
  'policy_missing',
  'mileage_anomaly'
];

const ALERT_LABELS = {
  missing_item: '漏项',
  no_basis: '无依据',
  missing_evidence: '缺证',
  history_conflict: '历史冲突',
  price_outlier: '价格异常',
  policy_missing: '政策缺失',
  mileage_anomaly: '里程异常'
};

// 预警归属环节：报价与施工相关挂在报价环节，交车里程挂在交车环节。
const ALERT_STAGES = {
  missing_item: 'quote',
  no_basis: 'quote',
  missing_evidence: 'quote',
  history_conflict: 'quote',
  price_outlier: 'quote',
  policy_missing: 'quote',
  mileage_anomaly: 'handover'
};

// 只有价格异常涉及价格；其余预警不下安全结论，也不涉及金额判断。
const ALERT_RISKS = {
  price_outlier: 'price'
};

// 报价低于本店同项目历史均价的这个比例才提醒；样本太少不提醒，避免拿一两次低价当标准。
const PRICE_OUTLIER_RATIO = 0.8;
const PRICE_OUTLIER_MIN_SAMPLES = 2;

const TARGET_MAX = 120;
const TITLE_MAX = 120;
const DETAIL_MAX = 300;
const REASON_MAX = 500;
const HISTORY_LIMIT = 20;
const MAX_ALERTS = 40;

function alertKind(type) {
  return ALERT_KIND_PREFIX + type;
}

function isAlertKind(kind) {
  return typeof kind === 'string'
    && kind.startsWith(ALERT_KIND_PREFIX)
    && ALERT_TYPES.includes(kind.slice(ALERT_KIND_PREFIX.length));
}

function alertTypeOf(kind) {
  return isAlertKind(kind) ? kind.slice(ALERT_KIND_PREFIX.length) : '';
}

function alertLabel(type) {
  return ALERT_LABELS[type] || '预警';
}

function alertStage(type) {
  return ALERT_STAGES[type] || 'quote';
}

function alertRisk(type) {
  return ALERT_RISKS[type] || '';
}

module.exports = {
  ALERT_KIND_PREFIX,
  ALERT_TYPES,
  ALERT_LABELS,
  ALERT_STAGES,
  ALERT_RISKS,
  PRICE_OUTLIER_RATIO,
  PRICE_OUTLIER_MIN_SAMPLES,
  TARGET_MAX,
  TITLE_MAX,
  DETAIL_MAX,
  REASON_MAX,
  HISTORY_LIMIT,
  MAX_ALERTS,
  alertKind,
  isAlertKind,
  alertTypeOf,
  alertLabel,
  alertStage,
  alertRisk
};
