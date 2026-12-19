// 预检清单 AI 编排口径：门店端与后端共用。
// 预检固定项不变；AI 依据车主诉求/症状输出针对性检测项（查什么、为什么查、怎么查），
// 需拆检的项写进同一份清单并带车主授权关口。AI 不预填结果、不定价、不下安全结论。

const { PRECHECK_CHECKLIST } = require('./precheck-checklist');

// AiJudgment 中预检编排用到的判断类型
const PLAN_KIND_CHECK = 'symptom_check';
const PLAN_KIND_ROAD = 'road_test';
const PLAN_KINDS = [PLAN_KIND_CHECK, PLAN_KIND_ROAD];

// 怎么查：目视/听诊、举升检查、路试、需拆检。
const CHECK_METHODS = ['visual', 'lift', 'road', 'teardown'];

const CHECK_METHOD_LABELS = {
  visual: '目视 / 听诊',
  lift: '举升检查',
  road: '路试',
  teardown: '需拆检'
};

// 针对性检测项上限：只补诉求直接指向的项目，不铺开成第二份全车清单。
const MAX_SYMPOM_CHECKS = 8;

const NAME_MAX = 60;
const REASON_MAX = 300;
const RISKS_MAX = 300;
const PART_MAX = 60;

function isPlanKind(kind) {
  return PLAN_KINDS.includes(kind);
}

function isCheckMethod(value) {
  return CHECK_METHODS.includes(value);
}

function checkMethodLabel(value) {
  return CHECK_METHOD_LABELS[value] || '';
}

function checklistItemNames() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items.map((entry) => entry.name));
}

// 固定项清单（带 key 与分组）：AI 判断是否与固定项重复时按 key 引用。
function checklistItems() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items.map((entry) => ({
    key: entry.key,
    name: entry.name,
    groupName: group.groupName
  })));
}

// 名称比对前先去掉空白、标点、括号和「检查/检测/查」这类前缀，避免换个说法就当成新项目。
const NAME_NOISE = /[\s·、，,。.;；:：!！?？()（）【】[\]“”"'‘’/\\\-—_]/g;
const NAME_PREFIX = /^(检查一下|检查|检测|查看|查|确认|观察|排查|评估)+/;

function normalizeCheckName(value) {
  return String(value || '').replace(NAME_NOISE, '').replace(NAME_PREFIX, '').toLowerCase();
}

module.exports = {
  PLAN_KIND_CHECK,
  PLAN_KIND_ROAD,
  PLAN_KINDS,
  CHECK_METHODS,
  CHECK_METHOD_LABELS,
  MAX_SYMPOM_CHECKS,
  NAME_MAX,
  REASON_MAX,
  RISKS_MAX,
  PART_MAX,
  isPlanKind,
  isCheckMethod,
  checkMethodLabel,
  checklistItemNames,
  checklistItems,
  normalizeCheckName
};
