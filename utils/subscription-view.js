// 门店订阅状态的小程序展示换算：状态徽标、到期文案、金额文案统一在这里，不在各页面各写一套。
const STATE_LABELS = {
  trial: '试用中',
  active: '使用中',
  grace: '宽限期',
  expired: '已到期'
};

function pad2(value) {
  return value < 10 ? '0' + value : '' + value;
}

function formatDay(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return formatDay(value) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

function formatYuan(fen) {
  const value = Number(fen || 0) / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

// tone：工作台 / 「我的」徽标配色；badge 为空表示不展示徽标（使用中不打扰）。
function subscriptionSummary(subscription) {
  if (!subscription || !subscription.state) {
    return {
      present: false,
      state: '',
      tone: 'none',
      badge: '',
      stateLabel: '',
      title: '门店套餐',
      detail: '',
      allowed: true,
      expired: false
    };
  }
  const state = subscription.state;
  const daysLeft = Math.max(0, Number(subscription.daysLeft) || 0);
  const stateLabel = STATE_LABELS[state] || '';
  const expired = state === 'expired';
  let badge = '';
  let detail = '';
  if (state === 'trial') {
    badge = '试用 ' + daysLeft + '天';
    detail = '试用至 ' + formatDay(subscription.periodEndsAt) + '，剩 ' + daysLeft + ' 天';
  } else if (state === 'active') {
    detail = '有效期至 ' + formatDay(subscription.paidThroughAt || subscription.periodEndsAt);
  } else if (state === 'grace') {
    badge = '宽限期 ' + daysLeft + '天';
    detail = '已到期，宽限期剩 ' + daysLeft + ' 天';
  } else {
    badge = '已到期';
    detail = 'AI 助手与新开单已暂停';
  }
  return {
    present: true,
    state,
    tone: state,
    badge,
    stateLabel,
    title: '门店套餐',
    detail,
    allowed: !expired,
    expired
  };
}

module.exports = {
  STATE_LABELS,
  formatDay,
  formatTime,
  formatYuan,
  subscriptionSummary,
  subscriptionBadge: (subscription) => subscriptionSummary(subscription).badge
};
