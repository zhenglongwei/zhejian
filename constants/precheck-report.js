// 车主报告与门店录入共用的处理结论文案；存储值仍为 now/suggest/observe。
const HANDLING_META = {
  now: {
    label: '现在必须做',
    shortLabel: '必须做',
    tone: 'danger',
    desc: '涉及安全、正常行驶，或继续使用可能扩大损坏，建议本次处理。'
  },
  suggest: {
    label: '可以再等等',
    shortLabel: '可等等',
    tone: 'warning',
    desc: '目前可以继续使用，可结合里程、预算和后续检查安排处理。'
  },
  observe: {
    label: '暂时不用管',
    shortLabel: '先观察',
    tone: 'neutral',
    desc: '目前不影响正常使用，先留意变化；出现异响、报警或渗漏加重时及时复查。'
  }
};

const HANDLING_ORDER = ['now', 'suggest', 'observe'];

// 日本点检整备记录簿的处置记号，平移为 6 个建议动作（车主的「换 / 修 / 调 / 紧 / 清 / 加」）。
const ACTION_META = {
  replace: { label: '更换', short: '换' },
  repair: { label: '维修', short: '修' },
  adjust: { label: '调整', short: '调' },
  tighten: { label: '紧固', short: '紧' },
  clean: { label: '清洁', short: '清' },
  refill: { label: '补充', short: '加' }
};

const ACTION_ORDER = ['replace', 'repair', 'adjust', 'tighten', 'clean', 'refill'];

function actionLabel(key) {
  return ACTION_META[key] ? ACTION_META[key].label : '';
}

function actionOptions() {
  return ACTION_ORDER.map((key) => ({
    key,
    label: ACTION_META[key].label,
    short: ACTION_META[key].short
  }));
}

// 报告范围：不同检查范围的报告并列存在、同时有效，不使用版本号暗示替换。
const SCOPE_META = {
  precheck: {
    label: '预检报告',
    desc: '到店后的首次检查结果，作为首份报价的依据。'
  },
  diagnosis: {
    label: '深度诊断报告（拆检报告）',
    desc: '借助仪器或拆检获得的进一步检查结果，作为正式报价的依据。'
  },
  supplement: {
    label: '增项检查报告',
    desc: '施工中新增发现的检查结果，作为增项报价的依据。'
  }
};

const SCOPE_ORDER = ['precheck', 'diagnosis', 'supplement'];

function handlingLabel(key) {
  return HANDLING_META[key] ? HANDLING_META[key].label : '待确认';
}

function handlingOptions() {
  return HANDLING_ORDER.map((key) => ({
    key,
    label: HANDLING_META[key].label,
    desc: HANDLING_META[key].desc
  }));
}

function scopeLabel(key) {
  return SCOPE_META[key] ? SCOPE_META[key].label : '检查报告';
}

function scopeOptions() {
  return SCOPE_ORDER.map((key) => ({
    key,
    label: SCOPE_META[key].label,
    desc: SCOPE_META[key].desc
  }));
}

function isValidScope(key) {
  return Object.prototype.hasOwnProperty.call(SCOPE_META, key);
}

module.exports = {
  HANDLING_META,
  HANDLING_ORDER,
  handlingLabel,
  handlingOptions,
  ACTION_META,
  ACTION_ORDER,
  actionLabel,
  actionOptions,
  SCOPE_META,
  SCOPE_ORDER,
  scopeLabel,
  scopeOptions,
  isValidScope
};
