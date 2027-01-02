'use strict';

// 极简案例文案小程序收费：案例套餐（3 次免费体验 → 10 元/月 20 个、20 元/月 50 个）
// 与 AI 可见度（100 元/月，每个自然周最多 1 轮）。
// 在线收款走微信小程序虚拟支付 2.0（wx.requestVirtualPayment）；非生产环境可用 MVP_PAY_MOCK 模拟支付联调。
const crypto = require('node:crypto');
const config = require('../config');
const prisma = require('../lib/prisma');
const wechatPayService = require('./wechatpay-service');
const { HttpError, badRequest, notFound } = require('../lib/http-error');
const {
  DAY_MS,
  MVP_CASE_TRIAL_LIMIT,
  MVP_PLANS,
  MVP_PLAN_ORDER
} = require('../../../constants/mvp-plans');

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

function toDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function iso(value) {
  const date = toDate(value);
  return date ? date.toISOString() : null;
}

function addDays(date, days) {
  return new Date(date.getTime() + Number(days || 0) * DAY_MS);
}

// 北京时间自然月/自然周边界，返回 UTC Date 供数据库比较。
function startOfMonthCst(now) {
  const cst = new Date(now.getTime() + CST_OFFSET_MS);
  return new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), 1) - CST_OFFSET_MS);
}

function nextMonthStartCst(now) {
  const cst = new Date(now.getTime() + CST_OFFSET_MS);
  return new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth() + 1, 1) - CST_OFFSET_MS);
}

function startOfWeekCst(now) {
  const cst = new Date(now.getTime() + CST_OFFSET_MS);
  const day = cst.getUTCDay();
  const diff = (day + 6) % 7; // 周一为一周开始
  return new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() - diff) - CST_OFFSET_MS);
}

function endOfWeekCst(now) {
  return addDays(startOfWeekCst(now), 7);
}

function planViews() {
  return MVP_PLAN_ORDER.map((key) => {
    const plan = MVP_PLANS[key];
    return {
      key: plan.key,
      product: plan.product,
      name: plan.name,
      priceText: plan.priceText,
      amount: plan.amount,
      days: plan.days,
      monthlyQuota: plan.monthlyQuota || 0,
      weeklyQuota: plan.weeklyQuota || 0
    };
  });
}

function mvpWxpayNotifyUrl(cfg) {
  const wp = (cfg && cfg.wechatPay) || {};
  if (cfg && cfg.publicBaseUrl) {
    return `${String(cfg.publicBaseUrl).replace(/\/$/, '')}/api/v1/public/mvp-pay/wxpay-notify`;
  }
  const raw = String(wp.notifyUrl || '');
  if (raw.endsWith('/api/v1/public/wxpay/notify')) {
    return raw.replace(/\/api\/v1\/public\/wxpay\/notify$/, '/api/v1/public/mvp-pay/wxpay-notify');
  }
  return raw;
}

function isWxpayConfigured(cfg) {
  const wp = (cfg && cfg.wechatPay) || {};
  const wx = (cfg && cfg.wechat) || {};
  const hasPrivate = Boolean(wp.privateKey || wp.privateKeyPath);
  const hasPublic = Boolean(wp.platformPublicKey || wp.platformPublicKeyPath);
  return Boolean(wx.appId && wp.mchId && wp.serialNo && wp.apiV3Key && hasPrivate && hasPublic && mvpWxpayNotifyUrl(cfg));
}

let defaultMvpWxpayClient = null;
function getMvpWxpayClient(cfg = config) {
  if (defaultMvpWxpayClient) return defaultMvpWxpayClient;
  defaultMvpWxpayClient = wechatPayService.createWechatPay(Object.assign(
    { appId: cfg.wechat && cfg.wechat.appId },
    cfg.wechatPay,
    { notifyUrl: mvpWxpayNotifyUrl(cfg) }
  ));
  return defaultMvpWxpayClient;
}

function payChannelOf(cfg) {
  const pay = (cfg && cfg.mvpPay) || {};
  const virtual = pay.virtual || {};
  const appKey = virtual.env === 1 ? virtual.sandboxAppKey : virtual.appKey;
  if (virtual.offerId && appKey) return 'virtual';
  // 复用已在服务器验证过的普通微信支付 APIv3 JSAPI 配置（WXPAY_*）。
  if (isWxpayConfigured(cfg)) return 'jsapi';
  // 仅为显式开启 MVP_PAY_MOCK 的环境（预发/本地）启用模拟支付；生产环境不得配置该变量。
  if (pay.mock) return 'mock';
  return '';
}

// 全局收费开关（运营后台可切换）：数据库无记录时默认关闭收费、全部免费。
const BILLING_SETTING_ID = 'default';

async function getMvpBillingSetting(deps = {}) {
  const db = deps.db || prisma;
  let row = null;
  if (db && db.mvpBillingSetting && typeof db.mvpBillingSetting.findUnique === 'function') {
    row = await db.mvpBillingSetting.findUnique({ where: { id: BILLING_SETTING_ID } });
  }
  const billingEnabled = !!(row && row.billingEnabled);
  return {
    billingEnabled,
    freeMode: !billingEnabled,
    updatedAt: iso(row && row.updatedAt),
    updatedByName: (row && row.updatedByName) || ''
  };
}

async function setMvpBillingEnabled(enabled, options = {}) {
  const db = options.db || prisma;
  const operator = String(options.operator || '').trim().slice(0, 40) || '运营';
  const now = toDate(options.now) || new Date();
  const value = enabled === true;
  const row = await db.mvpBillingSetting.upsert({
    where: { id: BILLING_SETTING_ID },
    update: { billingEnabled: value, updatedByName: operator, updatedAt: now },
    create: {
      id: BILLING_SETTING_ID,
      billingEnabled: value,
      updatedByName: operator,
      createdAt: now,
      updatedAt: now
    }
  });
  return {
    billingEnabled: !!row.billingEnabled,
    freeMode: !row.billingEnabled,
    updatedAt: iso(row.updatedAt),
    updatedByName: row.updatedByName || ''
  };
}

async function subscriptionRow(db, storeId) {
  if (!db || !db.mvpSubscription || typeof db.mvpSubscription.findUnique !== 'function') return null;
  return db.mvpSubscription.findUnique({ where: { storeId } });
}

function casePlanOf(sub) {
  if (sub && MVP_PLANS[sub.casePlan] && MVP_PLANS[sub.casePlan].product === 'case') return MVP_PLANS[sub.casePlan];
  return null;
}

async function getBillingOverview(auth, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = toDate(deps.now) || new Date();
  const storeId = String((auth && auth.storeId) || '');
  if (!storeId) throw badRequest('缺少门店信息', 'STORE_REQUIRED');

  const setting = await getMvpBillingSetting({ db });
  const freeMode = !setting.billingEnabled;
  const monthStart = startOfMonthCst(now);
  const weekStart = startOfWeekCst(now);
  const weekEnd = addDays(weekStart, 7);
  const weekRuns = await db.aiVisibilityRun.count({ where: { storeId, createdAt: { gte: weekStart }, status: { in: ['running', 'paused', 'completed'] } } });
  const weekUsed = Number(weekRuns) || 0;
  const weeklyLimit = MVP_PLANS.visibility.weeklyQuota;

  let orders = [];
  if (db.mvpOrder && typeof db.mvpOrder.findMany === 'function') {
    const rows = await db.mvpOrder.findMany({
      where: { storeId },
      orderBy: { createdAt: 'desc' },
      take: 10
    });
    orders = rows.map(orderView);
  }

  if (freeMode) {
    const visRemaining = Math.max(0, weeklyLimit - weekUsed);
    return {
      case: {
        state: 'free',
        active: true,
        free: true,
        planKey: 'free',
        planName: '全部免费',
        priceText: '免费',
        paidThrough: null,
        trialLimit: 0,
        trialUsed: 0,
        monthlyLimit: 0,
        monthlyUsed: 0,
        remaining: null,
        resetAt: null,
        quotaText: '全部免费'
      },
      visibility: {
        state: visRemaining > 0 ? 'active' : 'weekly_used',
        active: true,
        free: true,
        planKey: 'visibility',
        planName: MVP_PLANS.visibility.name,
        priceText: '免费',
        paidThrough: null,
        weeklyLimit,
        weeklyUsed: weekUsed,
        remaining: visRemaining,
        weekStart: iso(weekStart),
        weekEnd: iso(weekEnd),
        quotaText: visRemaining > 0 ? '免费 · 本周可监测' : '免费 · 本周已监测'
      },
      plans: [],
      payChannel: '',
      payable: false,
      freeMode: true,
      billingEnabled: false,
      orders
    };
  }

  const sub = await subscriptionRow(db, storeId);
  const [totalGenerations, monthGenerations] = await Promise.all([
    db.mvpCaseGeneration.count({ where: { storeId } }),
    db.mvpCaseGeneration.count({ where: { storeId, createdAt: { gte: monthStart } } })
  ]);

  const casePaidThrough = toDate(sub && sub.casePaidThrough);
  const caseActive = Boolean(casePaidThrough && casePaidThrough.getTime() > now.getTime());
  const activeCasePlan = caseActive ? casePlanOf(sub) : null;
  const trialUsed = Number(totalGenerations) || 0;
  const monthlyUsed = Number(monthGenerations) || 0;
  let caseView;
  if (caseActive && activeCasePlan) {
    const limit = activeCasePlan.monthlyQuota;
    const remaining = Math.max(0, limit - monthlyUsed);
    caseView = {
      state: remaining > 0 ? 'active' : 'monthly_exhausted',
      active: true,
      free: false,
      planKey: activeCasePlan.key,
      planName: activeCasePlan.name,
      priceText: activeCasePlan.priceText,
      paidThrough: iso(casePaidThrough),
      trialLimit: MVP_CASE_TRIAL_LIMIT,
      trialUsed,
      monthlyLimit: limit,
      monthlyUsed,
      remaining,
      resetAt: iso(nextMonthStartCst(now)),
      quotaText: `本月剩余 ${remaining}/${limit} 个`
    };
  } else {
    const remaining = Math.max(0, MVP_CASE_TRIAL_LIMIT - trialUsed);
    caseView = {
      state: remaining > 0 ? 'trial' : 'trial_exhausted',
      active: false,
      free: false,
      planKey: 'trial',
      planName: '免费体验',
      priceText: '免费',
      paidThrough: iso(casePaidThrough),
      trialLimit: MVP_CASE_TRIAL_LIMIT,
      trialUsed,
      monthlyLimit: 0,
      monthlyUsed,
      remaining,
      resetAt: null,
      quotaText: remaining > 0 ? `免费体验剩余 ${remaining}/${MVP_CASE_TRIAL_LIMIT} 次` : '免费体验已用完'
    };
  }

  const visibilityPaidThrough = toDate(sub && sub.visibilityPaidThrough);
  const visibilityActive = Boolean(visibilityPaidThrough && visibilityPaidThrough.getTime() > now.getTime());
  const visRemaining = visibilityActive ? Math.max(0, weeklyLimit - weekUsed) : 0;
  const visibilityView = {
    state: !visibilityActive ? 'inactive' : (visRemaining > 0 ? 'active' : 'weekly_used'),
    active: visibilityActive,
    free: false,
    planKey: 'visibility',
    planName: MVP_PLANS.visibility.name,
    priceText: MVP_PLANS.visibility.priceText,
    paidThrough: iso(visibilityPaidThrough),
    weeklyLimit,
    weeklyUsed: weekUsed,
    remaining: visRemaining,
    weekStart: iso(weekStart),
    weekEnd: iso(weekEnd),
    quotaText: !visibilityActive
      ? '未开通'
      : (visRemaining > 0 ? '本周可监测' : '本周已监测')
  };

  const channel = payChannelOf(cfg);
  return {
    case: caseView,
    visibility: visibilityView,
    plans: planViews(),
    payChannel: channel,
    payable: Boolean(channel),
    freeMode: false,
    billingEnabled: true,
    orders
  };
}

async function assertCaseGenerate(auth, deps = {}) {
  const overview = await getBillingOverview(auth, deps);
  if (overview.freeMode) return overview.case;
  const info = overview.case;
  if (info.remaining > 0) return info;
  const code = info.active ? 'MVP_CASE_MONTHLY_LIMIT' : 'MVP_CASE_TRIAL_EXHAUSTED';
  const message = info.active
    ? `本月案例额度已用完（${info.monthlyLimit} 个），可升级套餐`
    : '3 次免费体验已用完，开通后继续生成';
  throw new HttpError(402, message, code, { billing: overview });
}

async function recordCaseGeneration(auth, deps = {}) {
  const db = deps.db || prisma;
  const storeId = String((auth && auth.storeId) || '');
  if (!storeId) return null;
  const setting = await getMvpBillingSetting({ db });
  // 免费期不占用体验/月额度，后续开启收费时不会倒扣免费期已生成次数。
  if (!setting.billingEnabled) return null;
  return db.mvpCaseGeneration.create({ data: { storeId, createdAt: toDate(deps.now) || new Date() } });
}

async function assertVisibilityCanRun(auth, deps = {}) {
  const overview = await getBillingOverview(auth, deps);
  const info = overview.visibility;
  if (!overview.freeMode && !info.active) {
    throw new HttpError(402, '开通 AI 可见度后开始监测', 'MVP_VISIBILITY_PAY_REQUIRED', { billing: overview });
  }
  if (info.remaining <= 0) {
    throw new HttpError(429, '本周已监测，下周一自动更新', 'MVP_VISIBILITY_WEEKLY_LIMIT', { billing: overview });
  }
  return info;
}

function orderView(order) {
  const plan = MVP_PLANS[order.plan] || null;
  return {
    id: order.id,
    outTradeNo: order.outTradeNo || '',
    product: order.product || (plan && plan.product) || '',
    plan: order.plan,
    planName: plan ? plan.name : order.plan,
    amount: order.amount,
    days: order.days,
    channel: order.channel,
    status: order.status,
    transactionId: order.transactionId || '',
    paidAt: iso(order.paidAt),
    createdAt: iso(order.createdAt)
  };
}

function hmacHex(key, message) {
  return crypto.createHmac('sha256', String(key)).update(String(message)).digest('hex');
}

function buildVirtualPayParams({ cfg, planKey, outTradeNo, sessionKey }) {
  const pay = cfg.mvpPay || {};
  const virtual = pay.virtual || {};
  const env = virtual.env === 1 ? 1 : 0;
  const appKey = env === 1 ? virtual.sandboxAppKey : virtual.appKey;
  const productId = virtual.productIds && virtual.productIds[planKey];
  const plan = MVP_PLANS[planKey];
  if (!virtual.offerId || !appKey || !productId || !plan) {
    throw new HttpError(503, '微信虚拟支付尚未配置', 'MVP_PAY_NOT_CONFIGURED');
  }
  // 字段顺序必须与下发给 wx.requestVirtualPayment 的 signData 完全一致。
  const signData = JSON.stringify({
    offerId: virtual.offerId,
    buyQuantity: 1,
    env,
    currencyType: 'CNY',
    productId,
    goodsPrice: plan.amount,
    outTradeNo,
    attach: plan.key
  });
  return {
    signData,
    paySig: hmacHex(appKey, `requestVirtualPayment&${signData}`),
    signature: hmacHex(sessionKey, signData),
    mode: 'short_series_goods'
  };
}

async function exchangeWechatCode(code, deps = {}) {
  const cfg = deps.config || config;
  const appId = cfg.wechat && cfg.wechat.appId;
  const appSecret = cfg.wechat && cfg.wechat.appSecret;
  if (!appId || !appSecret) {
    throw new HttpError(503, '微信登录尚未配置，请联系管理员', 'WECHAT_NOT_CONFIGURED');
  }
  if (!code || !/^[a-zA-Z0-9_-]{8,128}$/.test(String(code))) {
    throw new HttpError(400, '微信支付凭证无效，请重试', 'INVALID_WECHAT_CODE');
  }
  const fetchImpl = deps.fetchImpl || fetch;
  const params = new URLSearchParams({
    appid: appId,
    secret: appSecret,
    js_code: String(code),
    grant_type: 'authorization_code'
  });
  let response;
  let data;
  try {
    response = await fetchImpl(`https://api.weixin.qq.com/sns/jscode2session?${params}`);
    data = await response.json();
  } catch (error) {
    throw new HttpError(502, '微信登录服务暂时不可用，请稍后重试', 'WECHAT_UNAVAILABLE');
  }
  if (!response.ok || data.errcode || !data.session_key || !data.openid) {
    throw new HttpError(401, '微信支付登录凭证已失效，请重试', 'WECHAT_PAY_SESSION_FAILED');
  }
  return { openid: String(data.openid), sessionKey: String(data.session_key) };
}

async function exchangeSessionKey(code, deps = {}) {
  const session = await exchangeWechatCode(code, deps);
  return session.sessionKey;
}

async function createOrder(auth, payload, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = toDate(deps.now) || new Date();
  const storeId = String((auth && auth.storeId) || '');
  if (!storeId) throw badRequest('缺少门店信息', 'STORE_REQUIRED');
  const planKey = String((payload && payload.planKey) || '');
  const plan = MVP_PLANS[planKey];
  if (!plan) throw badRequest('套餐不存在', 'MVP_PLAN_INVALID');
  const setting = await getMvpBillingSetting({ db });
  if (!setting.billingEnabled) {
    throw new HttpError(403, '当前全部免费，无需开通', 'MVP_BILLING_DISABLED');
  }
  const channel = payChannelOf(cfg);
  if (!channel) {
    throw new HttpError(503, '在线支付暂未开通，请联系辙见客服', 'MVP_PAY_UNAVAILABLE');
  }
  const outTradeNo = `MVP${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  if (channel === 'virtual') {
    const sessionKey = deps.sessionKey || (await exchangeWechatCode(payload && payload.code, deps)).sessionKey;
    const payParams = buildVirtualPayParams({ cfg, planKey, outTradeNo, sessionKey });
    const order = await db.mvpOrder.create({
      data: {
        outTradeNo,
        storeId,
        product: plan.product,
        plan: plan.key,
        amount: plan.amount,
        days: plan.days,
        channel: 'virtual',
        status: 'pending',
        createdAt: now,
        updatedAt: now
      }
    });
    return { order: orderView(order), payParams, payChannel: 'virtual', mock: false };
  }
  if (channel === 'jsapi') {
    try {
      const openid = deps.openid || (await exchangeWechatCode(payload && payload.code, deps)).openid;
      const pay = deps.wechatPay || getMvpWxpayClient(cfg);
      if (!pay || typeof pay.createJsapiPrepay !== 'function' || !pay.isConfigured()) {
        throw new HttpError(503, '微信支付尚未配置', 'MVP_PAY_NOT_CONFIGURED');
      }
      const prepayId = await pay.createJsapiPrepay({
        outTradeNo,
        amountFen: plan.amount,
        openid,
        attach: plan.key
      });
      const payParams = pay.buildPayParams(prepayId);
      const order = await db.mvpOrder.create({
        data: {
          outTradeNo,
          storeId,
          product: plan.product,
          plan: plan.key,
          amount: plan.amount,
          days: plan.days,
          channel: 'jsapi',
          status: 'pending',
          createdAt: now,
          updatedAt: now
        }
      });
      return { order: orderView(order), payParams, payChannel: 'jsapi', mock: false };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.warn('[mvp-billing] jsapi prepay failed', error && (error.code || error.name));
      throw new HttpError(502, '微信支付下单失败，请稍后重试', error && error.code ? `MVP_${error.code}` : 'MVP_WXPAY_PREPAY_FAILED');
    }
  }
  const order = await db.mvpOrder.create({
    data: {
      outTradeNo,
      storeId,
      product: plan.product,
      plan: plan.key,
      amount: plan.amount,
      days: plan.days,
      channel: 'mock',
      status: 'pending',
      createdAt: now,
      updatedAt: now
    }
  });
  return { order: orderView(order), payParams: null, payChannel: 'mock', mock: true };
}

async function markOrderPaid(outTradeNo, transactionId, deps = {}) {
  const db = deps.db || prisma;
  const now = toDate(deps.now) || new Date();
  const run = async (tx) => {
    const order = await tx.mvpOrder.findUnique({ where: { outTradeNo } });
    if (!order) throw notFound('支付订单不存在');
    if (order.status === 'paid') return { order: orderView(order), alreadyPaid: true };
    const plan = MVP_PLANS[order.plan];
    if (!plan) throw badRequest('支付订单套餐无效', 'MVP_PLAN_INVALID');
    const sub = await subscriptionRow(tx, order.storeId);
    const data = {};
    if (plan.product === 'case') {
      const current = toDate(sub && sub.casePaidThrough);
      const anchor = current && current.getTime() > now.getTime() ? current : now;
      data.casePlan = plan.key;
      data.casePaidThrough = addDays(anchor, order.days || plan.days);
    } else {
      const current = toDate(sub && sub.visibilityPaidThrough);
      const anchor = current && current.getTime() > now.getTime() ? current : now;
      data.visibilityPaidThrough = addDays(anchor, order.days || plan.days);
    }
    if (sub) {
      await tx.mvpSubscription.update({ where: { storeId: order.storeId }, data });
    } else {
      await tx.mvpSubscription.create({
        data: Object.assign({ storeId: order.storeId, casePlan: 'trial' }, data)
      });
    }
    const updated = await tx.mvpOrder.update({
      where: { id: order.id },
      data: { status: 'paid', paidAt: now, transactionId: transactionId || order.transactionId || '', updatedAt: now }
    });
    return { order: orderView(updated), alreadyPaid: false };
  };
  if (db.$transaction) return db.$transaction(run);
  return run(db);
}

async function mockPayOrder(auth, orderId, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const setting = await getMvpBillingSetting({ db });
  if (!setting.billingEnabled) {
    throw new HttpError(403, '当前全部免费，无需开通', 'MVP_BILLING_DISABLED');
  }
  if (payChannelOf(cfg) !== 'mock') {
    throw new HttpError(403, '当前环境不允许模拟支付', 'MVP_MOCK_PAY_FORBIDDEN');
  }
  const order = await db.mvpOrder.findFirst({ where: { id: String(orderId || ''), storeId: auth.storeId } });
  if (!order) throw notFound('支付订单不存在');
  return markOrderPaid(order.outTradeNo, `MOCK${Date.now()}`, { db, now: deps.now });
}

const jsapiQueryAt = new Map();

function resetJsapiQueryThrottleForTests() {
  jsapiQueryAt.clear();
}

async function getOrder(auth, orderId, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = toDate(deps.now) || new Date();
  let order = await db.mvpOrder.findFirst({ where: { id: String(orderId || ''), storeId: auth.storeId } });
  if (!order) throw notFound('支付订单不存在');
  if (order.status !== 'paid' && order.channel === 'jsapi' && deps.queryWxpay !== false) {
    const last = jsapiQueryAt.get(order.outTradeNo) || 0;
    if (now.getTime() - last >= 4000) {
      jsapiQueryAt.set(order.outTradeNo, now.getTime());
      try {
        const pay = deps.wechatPay || getMvpWxpayClient(cfg);
        if (pay && typeof pay.queryByOutTradeNo === 'function' && pay.isConfigured()) {
          const queried = await pay.queryByOutTradeNo(order.outTradeNo);
          const amountOk = !queried.amount || Number(queried.amount.total) === Number(order.amount);
          const mchOk = !queried.mchId || !cfg.wechatPay || queried.mchId === cfg.wechatPay.mchId;
          if (queried.tradeState === 'SUCCESS' && amountOk && mchOk) {
            const paid = await markOrderPaid(order.outTradeNo, queried.transactionId, { db, now });
            return paid.order;
          }
        }
      } catch (error) {
        console.warn('[mvp-billing] jsapi query failed', error && (error.code || error.name));
      }
    }
  }
  return orderView(order);
}

async function handleVirtualNotify(payload, deps = {}) {
  const db = deps.db || prisma;
  const event = payload || {};
  if (String(event.Event || '') !== 'xpay_goods_deliver_notify') {
    return { handled: false };
  }
  const outTradeNo = String(event.OutTradeNo || '');
  if (!outTradeNo) throw badRequest('缺少订单号', 'MVP_NOTIFY_INVALID');
  const order = await db.mvpOrder.findUnique({ where: { outTradeNo } });
  if (!order) throw notFound('支付订单不存在');
  const goods = event.GoodsInfo || {};
  if (goods.ActualPrice != null && Number(goods.ActualPrice) !== Number(order.amount)) {
    throw badRequest('支付金额与订单不一致', 'MVP_PAY_AMOUNT_MISMATCH');
  }
  const transactionId = (event.WeChatPayInfo && event.WeChatPayInfo.TransactionId) || '';
  const result = await markOrderPaid(outTradeNo, transactionId, { db, now: deps.now });
  return Object.assign({ handled: true }, result);
}

async function handleWxpayNotify(params, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const pay = deps.wechatPay || getMvpWxpayClient(cfg);
  if (!pay || !pay.isConfigured()) {
    throw new HttpError(503, '微信支付尚未配置', 'MVP_WXPAY_NOT_CONFIGURED');
  }
  const parsed = pay.parseNotify((params && params.headers) || {}, params && params.rawBody);
  if (parsed.eventType && parsed.eventType !== 'TRANSACTION.SUCCESS') {
    return { handled: false };
  }
  if (parsed.tradeState !== 'SUCCESS') return { handled: false };
  const outTradeNo = String(parsed.outTradeNo || '');
  if (!outTradeNo) throw badRequest('缺少订单号', 'MVP_NOTIFY_INVALID');
  const order = await db.mvpOrder.findUnique({ where: { outTradeNo } });
  if (!order) throw notFound('支付订单不存在');
  if (order.channel !== 'jsapi') {
    throw badRequest('订单支付渠道不匹配', 'MVP_NOTIFY_CHANNEL_MISMATCH');
  }
  if (parsed.mchId && cfg.wechatPay && cfg.wechatPay.mchId && parsed.mchId !== cfg.wechatPay.mchId) {
    throw badRequest('商户号不匹配', 'MVP_NOTIFY_MCH_MISMATCH');
  }
  if (parsed.appId && cfg.wechat && cfg.wechat.appId && parsed.appId !== cfg.wechat.appId) {
    throw badRequest('AppID 不匹配', 'MVP_NOTIFY_APPID_MISMATCH');
  }
  if (parsed.amount && Number(parsed.amount.total) !== Number(order.amount)) {
    throw badRequest('支付金额与订单不一致', 'MVP_PAY_AMOUNT_MISMATCH');
  }
  const result = await markOrderPaid(outTradeNo, parsed.transactionId, { db, now: deps.now });
  return Object.assign({ handled: true }, result);
}

module.exports = {
  startOfMonthCst,
  startOfWeekCst,
  endOfWeekCst,
  mvpWxpayNotifyUrl,
  isWxpayConfigured,
  payChannelOf,
  getMvpBillingSetting,
  setMvpBillingEnabled,
  getBillingOverview,
  assertCaseGenerate,
  recordCaseGeneration,
  assertVisibilityCanRun,
  buildVirtualPayParams,
  exchangeWechatCode,
  exchangeSessionKey,
  createOrder,
  markOrderPaid,
  mockPayOrder,
  getOrder,
  handleVirtualNotify,
  handleWxpayNotify,
  resetJsapiQueryThrottleForTests,
  orderView
};
