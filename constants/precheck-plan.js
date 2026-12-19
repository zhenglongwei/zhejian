// 预检清单 AI 编排口径：门店端与后端共用。
// AI 只决定 16 项可选与按需项的处置（升级为必检 / 保留可选 / 隐藏）和诉求带来的清单外增量项，
// 不预填任何检查结果，不动 13 项基础必检；拆检可能性只作内部提示，不产生任何对外动作。

const { PRECHECK_CHECKLIST } = require('./precheck-checklist');

const PLAN_DECISIONS = ['upgrade', 'keep', 'hide'];

const PLAN_DECISION_LABELS = {
  upgrade: '升级为必检',
  keep: '保留可选',
  hide: '隐藏'
};

const PLAN_LEVEL_LABELS = {
  optional: '可选',
  conditional: '按需'
};

// AiJudgment 中预检编排用到的判断类型
const PLAN_KIND_ITEM = 'checklist_item';
const PLAN_KIND_EXTRA = 'extra_item';
const PLAN_KIND_TEARDOWN = 'teardown_hint';
const PLAN_KINDS = [PLAN_KIND_ITEM, PLAN_KIND_EXTRA, PLAN_KIND_TEARDOWN];

// 清单外增量项上限：预检是常规检查，增量项只补诉求直接指向的项目。
const MAX_EXTRA_ITEMS = 6;
const MAX_TEARDOWN_PARTS = 6;

function isPlanDecision(value) {
  return PLAN_DECISIONS.includes(value);
}

function isPlanKind(kind) {
  return PLAN_KINDS.includes(kind);
}

function planDecisionLabel(value) {
  return PLAN_DECISION_LABELS[value] || '';
}

function planLevelLabel(level) {
  return PLAN_LEVEL_LABELS[level] || '';
}

// 可选与按需项：快速模式下不是必检的 16 项。13 项基础必检不参与编排。
function planableChecklistItems() {
  const items = [];
  PRECHECK_CHECKLIST.forEach((group) => {
    group.items.forEach((entry) => {
      if (entry.quick === 'required') return;
      items.push({
        key: entry.key,
        name: entry.name,
        groupName: group.groupName,
        level: entry.quick,
        levelLabel: planLevelLabel(entry.quick),
        safety: !!entry.safety,
        liftRequired: !!group.liftRequired
      });
    });
  });
  return items;
}

function checklistItemNames() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items.map((entry) => entry.name));
}

module.exports = {
  PLAN_DECISIONS,
  PLAN_DECISION_LABELS,
  PLAN_KIND_ITEM,
  PLAN_KIND_EXTRA,
  PLAN_KIND_TEARDOWN,
  PLAN_KINDS,
  MAX_EXTRA_ITEMS,
  MAX_TEARDOWN_PARTS,
  isPlanDecision,
  isPlanKind,
  planDecisionLabel,
  planLevelLabel,
  planableChecklistItems,
  checklistItemNames
};
