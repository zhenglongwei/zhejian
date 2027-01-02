// 极简案例文案小程序收费口径（2027-01-02 确认）：
// - 案例文案：门店主体 3 次免费体验；付费 10 元/月每月 20 个、20 元/月每月 50 个，历史案例不删。
// - AI 可见度：100 元/月，每个自然周（北京时间周一 00:00 起）最多监测 1 轮。
const DAY_MS = 24 * 60 * 60 * 1000;

const MVP_CASE_TRIAL_LIMIT = 3;

const MVP_PLANS = Object.freeze({
  case20: Object.freeze({
    key: 'case20',
    product: 'case',
    name: '案例基础版',
    priceText: '10元/月',
    amount: 1000,
    days: 30,
    monthlyQuota: 20
  }),
  case50: Object.freeze({
    key: 'case50',
    product: 'case',
    name: '案例进阶版',
    priceText: '20元/月',
    amount: 2000,
    days: 30,
    monthlyQuota: 50
  }),
  visibility: Object.freeze({
    key: 'visibility',
    product: 'visibility',
    name: 'AI 可见度',
    priceText: '100元/月',
    amount: 10000,
    days: 30,
    weeklyQuota: 1
  })
});

const MVP_PLAN_ORDER = Object.freeze(['case20', 'case50', 'visibility']);

module.exports = {
  DAY_MS,
  MVP_CASE_TRIAL_LIMIT,
  MVP_PLANS,
  MVP_PLAN_ORDER
};
