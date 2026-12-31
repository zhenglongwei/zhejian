// 门店订阅收费：状态查询、线下开通、网页 Native 扫码下单、运营后台口令与门店列表。
// 在线开通只允许「小程序虚拟支付」（iOS 由平台路由 Apple IAP）；普通微信支付不得用于小程序内订阅等虚拟商品。
// 网页/电脑端自助下单走普通商户号 Native 支付（小程序外收款），支付成功后自动开通/续期。
// 到期拦截口径：新建工单 402 SUBSCRIPTION_EXPIRED；AI 助手返回 subscriptionExpired；读不到门店订阅时放行。
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const prisma = require('../lib/prisma');
const { HttpError, badRequest, notFound } = require('../lib/http-error');
const { SUBSCRIPTION_PLANS } = require('../../../constants/subscription-plans');
const { subscriptionView, extendPaidThrough, planList } = require('../domain/subscription');
const wechatPay = require('./wechatpay-service');

const OPS_TOKEN_TTL_SECONDS = 12 * 3600;
const NATIVE_QUERY_THROTTLE_MS = 5000;
const nativeQueryAt = new Map();

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function formatYuan(fen) {
  const value = Number(fen || 0) / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function formatCst(date) {
  const shifted = new Date(new Date(date).getTime() + 8 * 3600 * 1000);
  return `${shifted.toISOString().slice(0, 10)} ${shifted.toISOString().slice(11, 16)}`;
}

function orderView(order) {
  const plan = SUBSCRIPTION_PLANS[order.plan] || null;
  return {
    id: order.id,
    outTradeNo: order.outTradeNo || '',
    plan: order.plan,
    planName: plan ? plan.name : order.plan,
    amount: order.amount,
    days: order.days,
    channel: order.channel,
    status: order.status,
    paidAt: iso(order.paidAt),
    createdAt: iso(order.createdAt)
  };
}

function opsOrderView(order) {
  return Object.assign(orderView(order), {
    operatorName: order.operatorName || '',
    note: order.note || ''
  });
}

// 在线开通是否可用：总开关打开 + 收款通道已接入虚拟支付（paymentChannel === 'virtual'）。
// 虚拟支付接入前 paymentChannel 保持空串，因此恒为 false：后端不创建待支付订单，套餐页全端不展示购买入口。
function isOnlinePayAvailable(cfg) {
  return Boolean(cfg && cfg.subscription
    && cfg.subscription.onlinePayEnabled === true
    && cfg.subscription.paymentChannel === 'virtual');
}

async function loadStoreSubscription(db, storeId, now) {
  const client = db || prisma;
  if (!client || !client.store || typeof client.store.findUnique !== 'function') return null;
  try {
    const store = await client.store.findUnique({
      where: { id: storeId },
      select: { id: true, createdAt: true, trialEndsAt: true, paidThroughAt: true }
    });
    if (!store) return null;
    return subscriptionView(store, now || new Date());
  } catch (error) {
    console.warn('[subscription] load failed', error.code || error.name);
    return null;
  }
}

async function assertCanCreateOrder(storeId, db) {
  const subscription = await loadStoreSubscription(db, storeId);
  if (subscription && !subscription.allowed) {
    throw new HttpError(402, '门店服务已到期，续费后可继续开新单', 'SUBSCRIPTION_EXPIRED', { subscription });
  }
}

async function getSubscription(auth, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = deps.now || new Date();
  const store = await db.store.findUnique({ where: { id: auth.storeId } });
  if (!store) throw notFound('门店不存在');
  let orders = [];
  if (db.subscriptionOrder && typeof db.subscriptionOrder.findMany === 'function') {
    try {
      orders = await db.subscriptionOrder.findMany({
        where: { storeId: auth.storeId, status: 'paid' },
        orderBy: { paidAt: 'desc' },
        take: 20
      });
    } catch (error) {
      orders = [];
    }
  }
  return {
    subscription: subscriptionView(store, now),
    plans: planList(),
    payable: isOnlinePayAvailable(cfg),
    orders: orders.map(orderView)
  };
}

async function createRenewalOrder(auth, planKey, deps = {}) {
  const cfg = deps.config || config;
  const plan = SUBSCRIPTION_PLANS[String(planKey || '')];
  if (!plan) throw badRequest('套餐不存在', 'SUBSCRIPTION_PLAN_INVALID');
  if (!isOnlinePayAvailable(cfg)) {
    throw new HttpError(400, '在线开通暂未开放', 'ONLINE_PAY_UNAVAILABLE');
  }
  // 小程序虚拟支付接入后在这里创建虚拟支付订单并返回 wx.requestVirtualPayment 参数；
  // 不得回退到普通微信支付 JSAPI（虚拟商品在 iOS 上会触发平台规则风险）。
  throw new HttpError(503, '在线开通通道尚未接入', 'ONLINE_PAY_UNAVAILABLE');
}

async function markOrderPaid(outTradeNo, transactionId, deps = {}) {
  const db = deps.db || prisma;
  const now = deps.now || new Date();
  const run = async (tx) => {
    const order = await tx.subscriptionOrder.findUnique({ where: { outTradeNo } });
    if (!order) return null;
    const store = await tx.store.findUnique({ where: { id: order.storeId } });
    if (!store) return null;
    if (order.status === 'paid') {
      return { order, alreadyPaid: true, subscription: subscriptionView(store, now) };
    }
    const plan = SUBSCRIPTION_PLANS[order.plan] || { name: order.plan };
    const paidThroughAt = extendPaidThrough(store, order.days, now);
    const updatedOrder = await tx.subscriptionOrder.update({
      where: { id: order.id },
      data: { status: 'paid', paidAt: now, transactionId: transactionId || order.transactionId || '' }
    });
    const updatedStore = await tx.store.update({ where: { id: store.id }, data: { paidThroughAt } });
    await tx.auditTrail.create({
      data: {
        storeId: store.id,
        orderId: null,
        actorId: null,
        actorName: order.channel === 'offline' ? (order.operatorName || '运营') : '微信支付',
        action: order.channel === 'offline' ? 'subscription.offline_grant' : 'subscription.paid',
        text: `门店订阅${order.channel === 'offline' ? '线下开通' : '微信支付'}：${plan.name} ${formatYuan(order.amount)} 元，有效期至 ${formatCst(paidThroughAt)}`,
        channel: order.channel === 'offline' ? 'ops' : 'system'
      }
    });
    return { order: updatedOrder, alreadyPaid: false, subscription: subscriptionView(updatedStore, now) };
  };
  if (typeof db.$transaction === 'function') return db.$transaction(run);
  return run(db);
}

// 兼容历史待支付订单：向微信支付查单兜底并落库；小程序端不再创建普通微信支付订阅订单。
async function syncOrder(auth, orderId, deps = {}) {
  const db = deps.db || prisma;
  const pay = deps.wechatPay || wechatPay.getDefaultClient();
  const order = await db.subscriptionOrder.findFirst({ where: { id: String(orderId || ''), storeId: auth.storeId } });
  if (!order) throw notFound('订单不存在');
  if (order.status !== 'paid' && ['wechat', 'native'].includes(order.channel) && pay.isConfigured()) {
    try {
      const state = await pay.queryByOutTradeNo(order.outTradeNo);
      if (state.tradeState === 'SUCCESS' && amountMatches(order, state)) {
        await markOrderPaid(order.outTradeNo, state.transactionId, { db, now: deps.now || new Date() });
      }
    } catch (error) {
      console.warn('[subscription] query trade failed', error.code || error.name);
    }
  }
  const freshOrder = await db.subscriptionOrder.findUnique({ where: { id: order.id } });
  const store = await db.store.findUnique({ where: { id: auth.storeId } });
  return {
    order: orderView(freshOrder || order),
    subscription: subscriptionView(store, deps.now || new Date())
  };
}

function amountMatches(order, payload) {
  const total = payload && payload.amount ? Number(payload.amount.total) : NaN;
  if (!Number.isFinite(total)) return true;
  return total === Number(order.amount);
}

function assertNotifyMatchesOrder(order, parsed, cfg) {
  const expectedMch = cfg && cfg.wechatPay && cfg.wechatPay.mchId;
  if (parsed.mchId && expectedMch && parsed.mchId !== expectedMch) {
    throw new HttpError(400, '微信支付回调商户号不匹配', 'WXPAY_MCHID_MISMATCH');
  }
  const expectedApp = cfg && cfg.wechat && cfg.wechat.appId;
  if (parsed.appId && expectedApp && parsed.appId !== expectedApp) {
    throw new HttpError(400, '微信支付回调 appid 不匹配', 'WXPAY_APPID_MISMATCH');
  }
  if (!amountMatches(order, parsed)) {
    throw new HttpError(400, '微信支付回调金额与订单不一致', 'WXPAY_AMOUNT_MISMATCH');
  }
}

async function handleWechatNotify(payload, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const pay = deps.wechatPay || wechatPay.getDefaultClient();
  const headers = (payload && payload.headers) || {};
  const rawBody = payload ? payload.rawBody : null;
  const parsed = pay.parseNotify(headers, rawBody);
  if (parsed.eventType === 'TRANSACTION.SUCCESS' && parsed.tradeState === 'SUCCESS' && parsed.outTradeNo) {
    const order = db.subscriptionOrder && typeof db.subscriptionOrder.findUnique === 'function'
      ? await db.subscriptionOrder.findUnique({ where: { outTradeNo: parsed.outTradeNo } })
      : null;
    if (order) {
      assertNotifyMatchesOrder(order, parsed, cfg);
      await markOrderPaid(parsed.outTradeNo, parsed.transactionId, { db, now: deps.now || new Date() });
    }
  }
  return { handled: true, eventType: parsed.eventType, outTradeNo: parsed.outTradeNo };
}

// —— 网页/电脑端自助下单（普通商户号 Native 支付）——
function payLinkSecret(cfg) {
  return String((cfg && cfg.jwtSecret) || 'zhejian-pay-link-dev-secret');
}

function signStoreId(storeId, cfg) {
  return crypto.createHmac('sha256', payLinkSecret(cfg)).update(String(storeId)).digest('hex').slice(0, 32);
}

function verifyStoreLink(storeId, sig, cfg) {
  const id = String(storeId || '');
  const given = String(sig || '').toLowerCase();
  const expected = signStoreId(id, cfg);
  if (!id || !given || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function webPayLink(storeId, cfg) {
  const base = String((cfg && cfg.publicBaseUrl) || 'https://zhejian.simplewin.cn').replace(/\/+$/, '');
  return `${base}/subscribe/?store=${encodeURIComponent(storeId)}&sig=${signStoreId(storeId, cfg)}`;
}

function assertStoreLink(storeId, sig, cfg) {
  if (!verifyStoreLink(storeId, sig, cfg)) {
    throw new HttpError(403, '收款链接无效，请联系辙见客服', 'PAY_LINK_INVALID');
  }
}

async function getWebPayInfo(payload, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = deps.now || new Date();
  const storeId = String((payload && payload.storeId) || '');
  assertStoreLink(storeId, payload && payload.sig, cfg);
  const store = await db.store.findUnique({ where: { id: storeId } });
  if (!store) throw notFound('门店不存在');
  const pay = deps.wechatPay || wechatPay.getDefaultClient();
  const payable = Boolean(pay && typeof pay.isConfigured === 'function' && pay.isConfigured());
  return {
    store: { id: store.id, name: store.name || '' },
    subscription: subscriptionView(store, now),
    plans: planList(),
    payable
  };
}

async function createNativeOrder(payload, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = deps.now || new Date();
  const storeId = String((payload && payload.storeId) || '');
  assertStoreLink(storeId, payload && payload.sig, cfg);
  const plan = SUBSCRIPTION_PLANS[String((payload && payload.plan) || '')];
  if (!plan) throw badRequest('套餐不存在', 'SUBSCRIPTION_PLAN_INVALID');
  const store = await db.store.findUnique({ where: { id: storeId } });
  if (!store) throw notFound('门店不存在');
  const pay = deps.wechatPay || wechatPay.getDefaultClient();
  if (!pay || typeof pay.createNativePrepay !== 'function' || !pay.isConfigured()) {
    throw new HttpError(503, '微信收款暂未配置，请联系辙见客服', 'WXPAY_NOT_CONFIGURED');
  }
  const outTradeNo = `NAT${Date.now()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const order = await db.subscriptionOrder.create({
    data: {
      outTradeNo,
      storeId,
      plan: plan.key,
      amount: plan.amount,
      days: plan.days,
      channel: 'native',
      status: 'pending',
      operatorName: '',
      note: ''
    }
  });
  try {
    const codeUrl = await pay.createNativePrepay({ outTradeNo, amountFen: plan.amount, attach: plan.key });
    return { order: orderView(order), codeUrl };
  } catch (error) {
    console.warn('[subscription] native prepay failed', error.code || error.name);
    try {
      await db.subscriptionOrder.update({ where: { id: order.id }, data: { status: 'failed' } });
    } catch (updateError) {
      // 下单失败不阻断，保留 pending 记录便于排查
    }
    throw new HttpError(502, '微信下单失败，请稍后重试', 'WXPAY_PREPAY_FAILED');
  }
}

async function getNativeOrderStatus(payload, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = deps.now || new Date();
  const storeId = String((payload && payload.storeId) || '');
  assertStoreLink(storeId, payload && payload.sig, cfg);
  const orderId = String((payload && payload.orderId) || '');
  const order = await db.subscriptionOrder.findFirst({ where: { id: orderId, storeId } });
  if (!order) throw notFound('订单不存在');
  let fresh = order;
  const pay = deps.wechatPay || wechatPay.getDefaultClient();
  if (order.status !== 'paid' && order.channel === 'native' && pay && pay.isConfigured()) {
    const last = nativeQueryAt.get(order.outTradeNo) || 0;
    if (now.getTime() - last >= NATIVE_QUERY_THROTTLE_MS) {
      nativeQueryAt.set(order.outTradeNo, now.getTime());
      try {
        const state = await pay.queryByOutTradeNo(order.outTradeNo);
        if (state && state.tradeState === 'SUCCESS') {
          if (state.mchId && cfg.wechatPay && cfg.wechatPay.mchId && state.mchId !== cfg.wechatPay.mchId) {
            console.warn('[subscription] native query mchid mismatch', order.outTradeNo);
          } else if (!amountMatches(order, state)) {
            console.warn('[subscription] native query amount mismatch', order.outTradeNo);
          } else {
            await markOrderPaid(order.outTradeNo, state.transactionId, { db, now });
          }
        }
      } catch (error) {
        console.warn('[subscription] native query failed', error.code || error.name);
      }
      fresh = (await db.subscriptionOrder.findUnique({ where: { id: order.id } })) || order;
    }
  }
  const store = await db.store.findUnique({ where: { id: storeId } });
  return {
    order: orderView(fresh),
    subscription: subscriptionView(store, now)
  };
}

async function grantOffline(payload, operatorName, deps = {}) {
  const db = deps.db || prisma;
  const now = deps.now || new Date();
  const plan = SUBSCRIPTION_PLANS[String((payload && payload.plan) || '')];
  if (!plan) throw badRequest('套餐不存在', 'SUBSCRIPTION_PLAN_INVALID');
  const storeId = String((payload && payload.storeId) || '');
  const store = await db.store.findUnique({ where: { id: storeId } });
  if (!store) throw notFound('门店不存在');
  const rawAmount = Number(payload.amountFen);
  const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.floor(rawAmount) : plan.amount;
  const note = String((payload && payload.note) || '').trim().slice(0, 200);
  const operator = String(operatorName || '运营').trim().slice(0, 40) || '运营';
  const outTradeNo = `OFF${Date.now()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const order = await db.subscriptionOrder.create({
    data: {
      outTradeNo,
      storeId,
      plan: plan.key,
      amount,
      days: plan.days,
      channel: 'offline',
      status: 'pending',
      operatorName: operator,
      note
    }
  });
  const result = await markOrderPaid(outTradeNo, '', { db, now });
  return {
    order: orderView((result && result.order) || order),
    subscription: result ? result.subscription : subscriptionView(store, now)
  };
}

async function listStoreOrders(storeId, deps = {}) {
  const db = deps.db || prisma;
  const orders = await db.subscriptionOrder.findMany({
    where: { storeId },
    orderBy: { createdAt: 'desc' },
    take: 50
  });
  return orders.map(opsOrderView);
}

function opsSecret(cfg) {
  return String((cfg && cfg.jwtSecret) || 'zhejian-ops-dev-secret');
}

function opsLogin(password, deps = {}) {
  const cfg = deps.config || config;
  const expected = String((cfg.ops && cfg.ops.adminPassword) || '').trim();
  if (!expected) throw new HttpError(503, '运营后台未配置口令', 'OPS_NOT_CONFIGURED');
  const given = String(password || '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(a, b)) throw new HttpError(401, '口令不正确', 'OPS_LOGIN_FAILED');
  const token = jwt.sign({ aud: 'ops', role: 'ops' }, opsSecret(cfg), { expiresIn: OPS_TOKEN_TTL_SECONDS, issuer: 'zhejian-ops' });
  return { token, expiresIn: OPS_TOKEN_TTL_SECONDS };
}

function verifyOpsToken(token, deps = {}) {
  const cfg = deps.config || config;
  try {
    const payload = jwt.verify(String(token || ''), opsSecret(cfg), { issuer: 'zhejian-ops' });
    if (payload.aud !== 'ops' || payload.role !== 'ops') throw new Error('invalid ops token');
    return payload;
  } catch (error) {
    throw new HttpError(401, '运营登录已失效，请重新输入口令', 'OPS_UNAUTHORIZED');
  }
}

async function opsListStores(query, deps = {}) {
  const db = deps.db || prisma;
  const cfg = deps.config || config;
  const now = deps.now || new Date();
  const q = String(query || '').trim().slice(0, 40);
  const where = q
    ? { OR: [{ name: { contains: q } }, { phone: { contains: q } }, { id: { contains: q } }] }
    : {};
  const stores = await db.store.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: { id: true, name: true, phone: true, status: true, createdAt: true, trialEndsAt: true, paidThroughAt: true }
  });
  return stores.map((store) => ({
    id: store.id,
    name: store.name,
    phone: store.phone || '',
    status: store.status,
    createdAt: iso(store.createdAt),
    subscription: subscriptionView(store, now),
    payUrl: webPayLink(store.id, cfg)
  }));
}

function resetNativeQueryThrottleForTests() {
  nativeQueryAt.clear();
}

module.exports = {
  loadStoreSubscription,
  assertCanCreateOrder,
  getSubscription,
  createRenewalOrder,
  markOrderPaid,
  syncOrder,
  handleWechatNotify,
  getWebPayInfo,
  createNativeOrder,
  getNativeOrderStatus,
  grantOffline,
  listStoreOrders,
  opsLogin,
  verifyOpsToken,
  opsListStores,
  __testing: {
    orderView,
    opsOrderView,
    signStoreId,
    verifyStoreLink,
    webPayLink,
    resetNativeQueryThrottleForTests
  }
};
