const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SUBSCRIPTION_PLANS,
  trialEndsAtOf,
  subscriptionView,
  extendPaidThrough,
  isExpired,
  planList
} = require('../src/domain/subscription');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-31T02:00:00.000Z');

test('套餐只有月付 99 元 / 30 天与年付 999 元 / 365 天两档', () => {
  assert.deepEqual(planList().map((plan) => [plan.key, plan.amount, plan.days, plan.priceText]), [
    ['monthly', 9900, 30, '99元/月'],
    ['yearly', 99900, 365, '999元/年']
  ]);
  assert.equal(SUBSCRIPTION_PLANS.monthly.days, 30);
  assert.equal(SUBSCRIPTION_PLANS.yearly.days, 365);
});

test('未写 trialEndsAt 时按 createdAt + 7 天兜底', () => {
  const created = new Date(NOW.getTime() - 3 * DAY);
  const end = trialEndsAtOf({ createdAt: created, trialEndsAt: null });
  assert.equal(end.getTime(), created.getTime() + 7 * DAY);
});

test('试用中：未付费且在试用截止前，剩 N 天且允许使用', () => {
  const view = subscriptionView({ createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 3 * DAY) }, NOW);
  assert.equal(view.state, 'trial');
  assert.equal(view.allowed, true);
  assert.equal(view.daysLeft, 3);
  assert.equal(view.paidThroughAt, null);
});

test('到期后 7 天为宽限期，宽限期满才锁', () => {
  const trialEnd = new Date(NOW.getTime() - 2 * DAY);
  const grace = subscriptionView({ createdAt: new Date(NOW.getTime() - 9 * DAY), trialEndsAt: trialEnd }, NOW);
  assert.equal(grace.state, 'grace');
  assert.equal(grace.allowed, true);
  assert.equal(grace.daysLeft, 5);

  const justBeforeGraceEnd = subscriptionView(
    { createdAt: new Date(NOW.getTime() - 9 * DAY), trialEndsAt: trialEnd },
    new Date(trialEnd.getTime() + 7 * DAY - 1000)
  );
  assert.equal(justBeforeGraceEnd.state, 'grace');

  const expired = subscriptionView(
    { createdAt: new Date(NOW.getTime() - 20 * DAY), trialEndsAt: new Date(NOW.getTime() - 8 * DAY) },
    NOW
  );
  assert.equal(expired.state, 'expired');
  assert.equal(expired.allowed, false);
  assert.equal(expired.daysLeft, 0);
  assert.equal(isExpired({ createdAt: new Date(NOW.getTime() - 20 * DAY), trialEndsAt: new Date(NOW.getTime() - 8 * DAY) }, NOW), true);
});

test('已付费且未过期是使用中，付费截止优先于试用截止', () => {
  const paidThrough = new Date(NOW.getTime() + 30 * DAY);
  const view = subscriptionView({
    createdAt: NOW,
    trialEndsAt: new Date(NOW.getTime() + 3 * DAY),
    paidThroughAt: paidThrough
  }, NOW);
  assert.equal(view.state, 'active');
  assert.equal(view.daysLeft, 30);
  assert.equal(view.periodEndsAt, paidThrough.toISOString());
});

test('已付费过期后同样走 7 天宽限期再锁', () => {
  const paidThrough = new Date(NOW.getTime() - 3 * DAY);
  const view = subscriptionView({
    createdAt: new Date(NOW.getTime() - 40 * DAY),
    trialEndsAt: new Date(NOW.getTime() - 33 * DAY),
    paidThroughAt: paidThrough
  }, NOW);
  assert.equal(view.state, 'grace');
  assert.equal(view.daysLeft, 4);
});

test('续费锚点：试用期内从试用截止顺延，使用中从未到期截止顺延', () => {
  const trialEnd = new Date(NOW.getTime() + 4 * DAY);
  const fromTrial = extendPaidThrough({ createdAt: NOW, trialEndsAt: trialEnd, paidThroughAt: null }, 30, NOW);
  assert.equal(fromTrial.getTime(), trialEnd.getTime() + 30 * DAY);

  const paidThrough = new Date(NOW.getTime() + 10 * DAY);
  const fromActive = extendPaidThrough({
    createdAt: NOW,
    trialEndsAt: trialEnd,
    paidThroughAt: paidThrough
  }, 365, NOW);
  assert.equal(fromActive.getTime(), paidThrough.getTime() + 365 * DAY);
});

test('续费锚点：宽限期与已到期都从支付成功时起算', () => {
  const graceStore = { createdAt: new Date(NOW.getTime() - 10 * DAY), trialEndsAt: new Date(NOW.getTime() - 3 * DAY), paidThroughAt: null };
  const fromGrace = extendPaidThrough(graceStore, 30, NOW);
  assert.equal(fromGrace.getTime(), NOW.getTime() + 30 * DAY);

  const expiredStore = { createdAt: new Date(NOW.getTime() - 40 * DAY), trialEndsAt: new Date(NOW.getTime() - 33 * DAY), paidThroughAt: null };
  const fromExpired = extendPaidThrough(expiredStore, 365, NOW);
  assert.equal(fromExpired.getTime(), NOW.getTime() + 365 * DAY);
});
