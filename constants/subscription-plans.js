// 门店 SaaS 订阅口径（2026-12-31 确认）：两档套餐、7 天试用、7 天宽限期。
// 金额一律用「分」，时长用「天」；续期按天顺延，不按自然月。
const DAY_MS = 24 * 60 * 60 * 1000;

const SUBSCRIPTION_RULES = Object.freeze({
  trialDays: 7,
  graceDays: 7
});

const SUBSCRIPTION_PLANS = Object.freeze({
  monthly: Object.freeze({
    key: 'monthly',
    name: '月付',
    amount: 9900,
    days: 30,
    priceText: '99元/月',
    periodText: '30天'
  }),
  yearly: Object.freeze({
    key: 'yearly',
    name: '年付',
    amount: 99900,
    days: 365,
    priceText: '999元/年',
    periodText: '365天'
  })
});

const SUBSCRIPTION_PLAN_ORDER = Object.freeze(['monthly', 'yearly']);

module.exports = { DAY_MS, SUBSCRIPTION_RULES, SUBSCRIPTION_PLANS, SUBSCRIPTION_PLAN_ORDER };
