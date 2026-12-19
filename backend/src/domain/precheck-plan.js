// 预检编排的效力计算：AI 只出草稿，店员确认、改判或否决之后检测项才进入清单。
const {
  PLAN_KIND_CHECK,
  PLAN_KIND_ROAD,
  checkMethodLabel,
  isCheckMethod
} = require('../../../constants/precheck-plan');
const {
  requiresIndividualReview,
  isOverridden,
  confidenceLabel,
  riskLabel,
  decisionStatusLabel
} = require('../../../constants/ai-judgment');

function isoDate(value) {
  if (!value) return '';
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

// 只取最近一次编排的判断：诉求变了就是新的一版草稿，旧版本的判断不再影响清单。
function latestPlanRows(rows) {
  const list = (rows || []).filter((row) => row && row.inputHash);
  if (!list.length) return [];
  const latestHash = list[list.length - 1].inputHash;
  return list.filter((row) => row.inputHash === latestHash);
}

function normalizeCheck(source) {
  const method = isCheckMethod(source.method) ? source.method : 'visual';
  const requiresTeardown = method === 'teardown';
  return {
    name: source.name || '',
    purpose: source.purpose || source.why || '',
    beyondFixed: source.beyondFixed || '',
    relatedFixedItemKey: source.relatedFixedItemKey || '',
    method,
    methodLabel: checkMethodLabel(method),
    requiresTeardown,
    part: requiresTeardown ? (source.part || '') : '',
    teardownReason: requiresTeardown ? (source.teardownReason || '') : '',
    lookFor: requiresTeardown ? (source.lookFor || '') : '',
    risks: requiresTeardown ? (source.risks || '') : ''
  };
}

// AI 原判断（改判后仍保留，供门店核对）。
function aiCheckOf(row) {
  return normalizeCheck((row && row.payload) || {});
}

// 实际生效的内容：改判以店员版本为准，否则用 AI 版本。
function effectiveCheck(row) {
  const override = row && row.status === 'rejected' && row.override && typeof row.override === 'object'
    ? row.override
    : null;
  return normalizeCheck(override || (row && row.payload) || {});
}

function judgmentFields(row) {
  if (!row) {
    return {
      judgmentId: '',
      reason: '',
      confidence: '',
      confidenceLabel: '',
      risk: '',
      riskLabel: '',
      status: 'none',
      statusLabel: decisionStatusLabel(null),
      requiresIndividualReview: false,
      overridden: false,
      decidedByName: '',
      decidedAt: '',
      decisionNote: ''
    };
  }
  return {
    judgmentId: row.id,
    reason: row.reason || '',
    confidence: row.confidence || '',
    confidenceLabel: confidenceLabel(row.confidence),
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk),
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    overridden: isOverridden(row),
    decidedByName: row.decidedByName || '',
    decidedAt: isoDate(row.decidedAt),
    decisionNote: row.decisionNote || ''
  };
}

// 路试是否要做：由诉求决定；需要就升级为必做，不需要就整组移除，尚未判断时本次不安排。
function roadTestOf(rows) {
  const row = (rows || []).find((item) => item && item.kind === PLAN_KIND_ROAD) || null;
  if (!row) return { decided: false, required: false, reason: '', confidenceLabel: '' };
  return {
    decided: true,
    required: (row.payload || {}).required === true,
    reason: row.reason || '',
    confidenceLabel: confidenceLabel(row.confidence)
  };
}

function buildPlanView(rows, options = {}) {
  const planRows = latestPlanRows(rows);
  const checkRows = planRows.filter((row) => row.kind === PLAN_KIND_CHECK);
  const itemNames = options.itemNames || new Set();
  const teardownParts = options.teardownParts || new Map();

  const checks = checkRows.map((row) => {
    const check = effectiveCheck(row);
    return Object.assign({}, check, judgmentFields(row), {
      ai: aiCheckOf(row),
      deleted: row.status === 'rejected',
      inChecklist: !check.requiresTeardown && itemNames.has(check.name),
      teardownItemId: check.requiresTeardown ? (teardownParts.get(check.part) || '') : ''
    });
  });

  const summary = {
    total: checks.length,
    pending: checks.filter((check) => check.status === 'pending').length,
    landed: checks.filter((check) => !check.deleted).length,
    rejected: checks.filter((check) => check.deleted).length,
    teardown: checks.filter((check) => check.requiresTeardown).length
  };

  return {
    generated: planRows.length > 0,
    inputHash: planRows.length ? planRows[planRows.length - 1].inputHash : '',
    stale: !!(options.currentInputHash && planRows.length && options.currentInputHash !== planRows[planRows.length - 1].inputHash),
    checks,
    roadTest: roadTestOf(planRows),
    summary
  };
}

module.exports = {
  latestPlanRows,
  effectiveCheck,
  roadTestOf,
  buildPlanView
};
