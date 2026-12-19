// 预检清单编排的效力计算：AI 判断只有在店员拍板之后才改变清单。
// 待确认与否决都不改变清单；确认按 AI 判定生效；改判按店员处置生效。
const {
  PLAN_KIND_ITEM,
  PLAN_KIND_EXTRA,
  PLAN_KIND_TEARDOWN,
  isPlanDecision,
  planDecisionLabel,
  planableChecklistItems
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

function overrideDecisionOf(row) {
  const decision = row && row.override && row.override.decision;
  return isPlanDecision(decision) ? decision : '';
}

// 一条清单项判断的实际处置；没有生效处置时返回空串。
function planItemEffect(row) {
  if (!row || row.kind !== PLAN_KIND_ITEM) return '';
  if (row.status === 'accepted') {
    const decision = row.payload && row.payload.decision;
    return isPlanDecision(decision) ? decision : '';
  }
  if (row.status === 'rejected') return overrideDecisionOf(row);
  return '';
}

// 只取最近一次编排的判断：诉求变了就是新的一版草稿，旧版本的判断不再影响清单。
function latestPlanRows(rows) {
  const list = (rows || []).filter((row) => row && row.inputHash);
  if (!list.length) return [];
  const latestHash = list[list.length - 1].inputHash;
  return list.filter((row) => row.inputHash === latestHash);
}

// key → 生效处置（upgrade / keep / hide），只含已生效的项。
function planEffects(rows) {
  const effects = new Map();
  latestPlanRows(rows).forEach((row) => {
    const effect = planItemEffect(row);
    if (effect && row.targetKey) effects.set(row.targetKey, effect);
  });
  return effects;
}

// 清单项在当前模式下的必检与隐藏状态：基础必检不动；升级为必检的项在任何模式下都必检；
// 隐藏只对当前模式下非必检的项有效。
function itemRequirement(entry, mode, effects) {
  const level = mode === 'full' ? entry.full : entry.quick;
  const effect = (effects && effects.get(entry.key)) || '';
  return {
    required: level === 'required' || effect === 'upgrade',
    hidden: level !== 'required' && effect === 'hide'
  };
}

function judgmentFields(row) {
  if (!row) {
    return {
      judgmentId: '',
      aiDecision: '',
      aiDecisionLabel: '',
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
  const payload = row.payload || {};
  return {
    judgmentId: row.id,
    aiDecision: payload.decision || '',
    aiDecisionLabel: planDecisionLabel(payload.decision),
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

function buildPlanView(rows, options = {}) {
  const planRows = latestPlanRows(rows);
  const itemRows = new Map();
  const extraRows = [];
  let teardownRow = null;
  planRows.forEach((row) => {
    if (row.kind === PLAN_KIND_ITEM) itemRows.set(row.targetKey, row);
    else if (row.kind === PLAN_KIND_EXTRA) extraRows.push(row);
    else if (row.kind === PLAN_KIND_TEARDOWN) teardownRow = row;
  });
  const effects = planEffects(planRows);
  const itemNames = options.itemNames || new Set();

  const items = planableChecklistItems().map((entry) => {
    const row = itemRows.get(entry.key) || null;
    const decision = effects.get(entry.key) || '';
    return Object.assign({
      key: entry.key,
      name: entry.name,
      groupName: entry.groupName,
      level: entry.level,
      levelLabel: entry.levelLabel,
      safety: entry.safety,
      decision,
      decisionLabel: decision ? planDecisionLabel(decision) : '按默认'
    }, judgmentFields(row));
  });

  const extras = extraRows.map((row) => {
    const payload = row.payload || {};
    return Object.assign({
      name: payload.name || '',
      inChecklist: itemNames.has(payload.name || ''),
      accepted: row.status === 'accepted'
    }, judgmentFields(row));
  });

  const teardownPayload = teardownRow ? (teardownRow.payload || {}) : null;
  const teardown = teardownRow
    ? Object.assign({
      likely: teardownPayload.likely === true,
      parts: Array.isArray(teardownPayload.parts) ? teardownPayload.parts : []
    }, judgmentFields(teardownRow))
    : null;

  const summary = {
    total: items.length,
    judged: items.filter((item) => item.status !== 'none').length,
    pending: items.filter((item) => item.status === 'pending').length,
    upgrade: items.filter((item) => item.decision === 'upgrade').length,
    keep: items.filter((item) => item.decision === 'keep').length,
    hide: items.filter((item) => item.decision === 'hide').length,
    extrasPending: extras.filter((extra) => extra.status === 'pending').length
  };

  return {
    generated: planRows.length > 0,
    inputHash: planRows.length ? planRows[0].inputHash : '',
    stale: !!(options.currentInputHash && planRows.length && options.currentInputHash !== planRows[0].inputHash),
    items,
    extras,
    teardown,
    summary
  };
}

module.exports = {
  planItemEffect,
  latestPlanRows,
  planEffects,
  itemRequirement,
  buildPlanView
};
