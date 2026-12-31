// 门店订阅状态唯一口径（纯函数）：试用 → 使用中 → 宽限期 → 已到期。
// trialEndsAt 为试用截止；paidThroughAt 为付费 / 线下开通的截止。两者取较晚者作为本周期终点。
const {
  DAY_MS,
  SUBSCRIPTION_RULES,
  SUBSCRIPTION_PLANS,
  SUBSCRIPTION_PLAN_ORDER
} = require('../../../constants/subscription-plans');

function toDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function trialEndsAtOf(store) {
  const explicit = toDate(store && store.trialEndsAt);
  if (explicit) return explicit;
  const created = toDate(store && store.createdAt) || new Date(0);
  return new Date(created.getTime() + SUBSCRIPTION_RULES.trialDays * DAY_MS);
}

// 周期终点：付费截止与试用截止取较晚者，避免试用期内付费被试用期吞掉。
function periodEndOf(store) {
  const trialEnd = trialEndsAtOf(store);
  const paidThrough = toDate(store && store.paidThroughAt);
  if (paidThrough && paidThrough.getTime() > trialEnd.getTime()) return paidThrough;
  return trialEnd;
}

function subscriptionView(store, now = new Date()) {
  const at = toDate(now) || new Date();
  const nowMs = at.getTime();
  const trialEnd = trialEndsAtOf(store);
  const paidThrough = toDate(store && store.paidThroughAt);
  const periodEnd = periodEndOf(store);
  const graceEnd = new Date(periodEnd.getTime() + SUBSCRIPTION_RULES.graceDays * DAY_MS);

  let state;
  if (paidThrough && paidThrough.getTime() > nowMs) state = 'active';
  else if (nowMs < trialEnd.getTime()) state = 'trial';
  else if (nowMs < graceEnd.getTime()) state = 'grace';
  else state = 'expired';

  const countdownTo = state === 'grace' ? graceEnd : periodEnd;
  const daysLeft = state === 'expired'
    ? 0
    : Math.max(0, Math.ceil((countdownTo.getTime() - nowMs) / DAY_MS));
  const allowed = state !== 'expired';

  return {
    state,
    allowed,
    trialEndsAt: trialEnd.toISOString(),
    paidThroughAt: paidThrough ? paidThrough.toISOString() : null,
    periodEndsAt: periodEnd.toISOString(),
    graceEndsAt: graceEnd.toISOString(),
    daysLeft,
    rules: { trialDays: SUBSCRIPTION_RULES.trialDays, graceDays: SUBSCRIPTION_RULES.graceDays }
  };
}

// 续期锚点：未到期（含试用期）从原到期日顺延；已进入宽限期/已到期从支付成功时起算。
function extendPaidThrough(store, days, now = new Date()) {
  const at = toDate(now) || new Date();
  const anchor = periodEndOf(store);
  const start = anchor.getTime() > at.getTime() ? anchor : at;
  return new Date(start.getTime() + Number(days) * DAY_MS);
}

function isExpired(store, now = new Date()) {
  return subscriptionView(store, now).state === 'expired';
}

function planList() {
  return SUBSCRIPTION_PLAN_ORDER.map((key) => {
    const plan = SUBSCRIPTION_PLANS[key];
    return {
      key: plan.key,
      name: plan.name,
      amount: plan.amount,
      days: plan.days,
      priceText: plan.priceText,
      periodText: plan.periodText
    };
  });
}

module.exports = {
  SUBSCRIPTION_RULES,
  SUBSCRIPTION_PLANS,
  trialEndsAtOf,
  periodEndOf,
  subscriptionView,
  extendPaidThrough,
  isExpired,
  planList
};
