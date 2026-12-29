const STAGES = [
  { key: 'inspect', label: '预检' },
  { key: 'quote', label: '报价' },
  { key: 'repair', label: '施工' },
  { key: 'done', label: '竣工检验' },
  { key: 'delivery', label: '交车' }
];

// intake/inspect 是后端内部动作阶段，对门店统一呈现为同一个预检阶段。
const STAGE_LABELS = {
  intake: '预检',
  inspect: '预检',
  teardown: '拆检'
};
STAGES.forEach((item) => {
  STAGE_LABELS[item.key] = item.label;
});

// 预检状态：none 未开始 / doing 预检中 / done 已记录异常 / normal 无异常 / skipped 快速跳过环检
const INSPECT_STATES = [
  { key: 'none', label: '未检测' },
  { key: 'doing', label: '检测中' },
  { key: 'done', label: '已检测' },
  { key: 'normal', label: '无异常' },
  { key: 'skipped', label: '未检测直接报价' }
];

const INSPECT_STATE_LABELS = {};
INSPECT_STATES.forEach((item) => {
  INSPECT_STATE_LABELS[item.key] = item.label;
});

const ROLES = {
  owner: '老板',
  advisor: '服务顾问',
  technician: '师傅'
};

const ORDER_TABS = [
  { key: 'all', label: '全部' },
  { key: 'quote', label: '待报价' },
  { key: 'confirm', label: '待确认' },
  { key: 'progress', label: '进行中' },
  { key: 'done', label: '已交车' }
];

const CASE_TABS = [
  { key: 'draft', label: '草稿' },
  { key: 'published', label: '已公开' },
  { key: 'all', label: '全部' }
];

module.exports = {
  STAGES,
  STAGE_LABELS,
  INSPECT_STATES,
  INSPECT_STATE_LABELS,
  ROLES,
  ORDER_TABS,
  CASE_TABS
};
