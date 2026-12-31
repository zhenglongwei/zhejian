const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createWechatPay } = require('../src/services/wechatpay-service');
const subscriptionService = require('../src/services/subscription-service');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-31T02:00:00.000Z');
const API_V3_KEY = '0123456789abcdef0123456789abcdef';

function makeDb(seed = {}) {
  const state = {
    stores: new Map((seed.stores || []).map((store) => [store.id, Object.assign({ status: 'active' }, store)])),
    orders: new Map((seed.orders || []).map((order) => [order.outTradeNo, Object.assign({
      id: `so_${order.outTradeNo}`,
      transactionId: '',
      operatorName: '',
      note: '',
      paidAt: null,
      createdAt: NOW
    }, order)])),
    audits: []
  };
  let seq = 0;
  const db = {
    store: {
      findUnique: async ({ where }) => (state.stores.get(where.id) ? Object.assign({}, state.stores.get(where.id)) : null),
      findMany: async ({ where } = {}) => {
        let list = Array.from(state.stores.values());
        const term = where && where.OR && where.OR[0] && where.OR[0].name && where.OR[0].name.contains;
        if (term) {
          list = list.filter((store) => String(store.name || '').includes(term)
            || String(store.phone || '').includes(term)
            || String(store.id || '').includes(term));
        }
        return list.map((store) => Object.assign({}, store));
      },
      update: async ({ where, data }) => {
        const next = Object.assign({}, state.stores.get(where.id), data);
        state.stores.set(where.id, next);
        return Object.assign({}, next);
      }
    },
    subscriptionOrder: {
      create: async ({ data }) => {
        seq += 1;
        const record = Object.assign({
          id: `so_${seq}`,
          transactionId: '',
          operatorName: '',
          note: '',
          paidAt: null,
          createdAt: NOW
        }, data);
        state.orders.set(record.outTradeNo, record);
        return Object.assign({}, record);
      },
      findUnique: async ({ where }) => {
        if (where.outTradeNo) return state.orders.get(where.outTradeNo) ? Object.assign({}, state.orders.get(where.outTradeNo)) : null;
        const found = Array.from(state.orders.values()).find((order) => order.id === where.id);
        return found ? Object.assign({}, found) : null;
      },
      findFirst: async ({ where }) => {
        const found = Array.from(state.orders.values()).find((order) => order.id === where.id && order.storeId === where.storeId);
        return found ? Object.assign({}, found) : null;
      },
      findMany: async ({ where }) => Array.from(state.orders.values())
        .filter((order) => order.storeId === where.storeId && (!where.status || order.status === where.status))
        .map((order) => Object.assign({}, order)),
      update: async ({ where, data }) => {
        const found = Array.from(state.orders.values()).find((order) => order.id === where.id);
        const next = Object.assign({}, found, data);
        state.orders.set(next.outTradeNo, next);
        return Object.assign({}, next);
      }
    },
    auditTrail: {
      create: async ({ data }) => {
        state.audits.push(data);
        return data;
      }
    },
    employee: {
      findUnique: async () => null
    },
    $transaction: async (fn) => fn(db)
  };
  return { db, state };
}

function fakePay(overrides = {}) {
  return Object.assign({
    isConfigured: () => true,
    createJsapiPrepay: async () => 'wx_prepay_123',
    createNativePrepay: async () => 'weixin://wxpay/bizpayurl?pr=test',
    buildPayParams: () => ({ timeStamp: '1', nonceStr: 'n', package: 'prepay_id=wx_prepay_123', signType: 'RSA', paySign: 'sig' }),
    queryByOutTradeNo: async () => ({ tradeState: 'NOTPAY', transactionId: '' }),
    parseNotify: () => ({ eventType: 'TRANSACTION.SUCCESS', outTradeNo: 'x', transactionId: 't', tradeState: 'SUCCESS' })
  }, overrides);
}

const unconfiguredPay = {
  isConfigured: () => false,
  createJsapiPrepay: async () => { throw new Error('should not be called'); },
  createNativePrepay: async () => { throw new Error('should not be called'); },
  buildPayParams: () => ({}),
  queryByOutTradeNo: async () => ({ tradeState: '', transactionId: '' })
};

const baseConfig = {
  wechat: { appId: 'wxapp123' },
  subscription: { onlinePayEnabled: false, paymentChannel: '' },
  ops: { adminPassword: 'ops-pass-2026' },
  jwtSecret: 's'.repeat(48)
};

const bossAuth = { storeId: 's1', employeeId: 'u_owner', actorName: '王老板', wechatOpenId: 'openid_owner' };

test('微信支付客户端：JSAPI 下单签名、支付参数与查单', async () => {
  const merchant = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/v3/pay/transactions/jsapi')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ prepay_id: 'wx201410272009395522657a690389285100' }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ trade_state: 'SUCCESS', transaction_id: '4200001234' }) };
  };
  const client = createWechatPay({
    appId: 'wxapp123',
    mchId: '1900000109',
    serialNo: 'MERCHANT_SERIAL',
    apiV3Key: API_V3_KEY,
    privateKey: merchant.privateKey,
    platformPublicKey: merchant.publicKey,
    notifyUrl: 'https://api.example.com/api/v1/public/wxpay/notify',
    fetchImpl,
    now: () => NOW
  });
  assert.equal(client.isConfigured(), true);

  const prepayId = await client.createJsapiPrepay({ outTradeNo: 'SUB123', amountFen: 9900, openid: 'oUser', attach: 'monthly' });
  assert.equal(prepayId, 'wx201410272009395522657a690389285100');
  const call = requests[0];
  assert.match(call.url, /\/v3\/pay\/transactions\/jsapi$/);
  assert.match(call.init.headers.Authorization, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000109"/);
  assert.equal(call.body.mchid, '1900000109');
  assert.equal(call.body.appid, 'wxapp123');
  assert.equal(call.body.amount.total, 9900);
  assert.equal(call.body.payer.openid, 'oUser');
  assert.equal(call.body.notify_url, 'https://api.example.com/api/v1/public/wxpay/notify');
  // 请求头签名可用商户公钥验回。
  const authParts = Object.fromEntries(Array.from(call.init.headers.Authorization.matchAll(/(\w+)="([^"]*)"/g)).map((m) => [m[1], m[2]]));
  const message = `POST\n/v3/pay/transactions/jsapi\n${authParts.timestamp}\n${authParts.nonce_str}\n${call.init.body}\n`;
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(message), merchant.publicKey, Buffer.from(authParts.signature, 'base64')), true);

  const params = client.buildPayParams(prepayId);
  const payMessage = `${params.appId}\n${params.timeStamp}\n${params.nonceStr}\n${params.package}\n`;
  assert.equal(params.package, 'prepay_id=wx201410272009395522657a690389285100');
  assert.equal(params.signType, 'RSA');
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(payMessage), merchant.publicKey, Buffer.from(params.paySign, 'base64')), true);

  const state = await client.queryByOutTradeNo('SUB123');
  assert.equal(state.tradeState, 'SUCCESS');
  assert.equal(state.transactionId, '4200001234');
  assert.match(requests[1].url, /\/v3\/pay\/transactions\/out-trade-no\/SUB123\?mchid=1900000109$/);
});

function encryptNotifyResource(plainObject, apiV3Key, nonce, aad) {
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(plainObject), 'utf8'), cipher.final()]);
  return Buffer.concat([encrypted, cipher.getAuthTag()]).toString('base64');
}

test('微信支付客户端：Native 扫码下单返回 code_url 并带齐商户参数', async () => {
  const merchant = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code_url: 'weixin://wxpay/bizpayurl?pr=abc123' })
    };
  };
  const client = createWechatPay({
    appId: 'wxapp123',
    mchId: '1900000109',
    serialNo: 'MERCHANT_SERIAL',
    apiV3Key: API_V3_KEY,
    privateKey: merchant.privateKey,
    platformPublicKey: merchant.publicKey,
    notifyUrl: 'https://api.example.com/api/v1/public/wxpay/notify',
    description: '辙见门店订阅',
    fetchImpl,
    now: () => NOW
  });
  const codeUrl = await client.createNativePrepay({ outTradeNo: 'NAT123', amountFen: 99900, attach: 'yearly' });
  assert.equal(codeUrl, 'weixin://wxpay/bizpayurl?pr=abc123');
  const call = requests[0];
  assert.match(call.url, /\/v3\/pay\/transactions\/native$/);
  assert.equal(call.body.appid, 'wxapp123');
  assert.equal(call.body.mchid, '1900000109');
  assert.equal(call.body.out_trade_no, 'NAT123');
  assert.equal(call.body.amount.total, 99900);
  assert.equal(call.body.amount.currency, 'CNY');
  assert.equal(call.body.attach, 'yearly');
  assert.equal(call.body.notify_url, 'https://api.example.com/api/v1/public/wxpay/notify');
  assert.match(call.init.headers.Authorization, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000109"/);
});

test('微信支付回调：验签 + 解密成功，篡改报文验签失败', () => {
  const platform = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const client = createWechatPay({
    appId: 'wxapp123',
    mchId: '1900000109',
    serialNo: 'MERCHANT_SERIAL',
    apiV3Key: API_V3_KEY,
    privateKey: platform.privateKey,
    platformPublicKey: platform.publicKey,
    platformSerialNo: 'PLATFORM_SERIAL',
    notifyUrl: 'https://api.example.com/api/v1/public/wxpay/notify'
  });
  const nonce = 'abcdefghijkl';
  const aad = 'transaction';
  const ciphertext = encryptNotifyResource({
    out_trade_no: 'SUB20261231',
    transaction_id: '4200009999',
    trade_state: 'SUCCESS'
  }, API_V3_KEY, nonce, aad);
  const body = JSON.stringify({
    event_type: 'TRANSACTION.SUCCESS',
    resource: { algorithm: 'AEAD_AES_256_GCM', ciphertext, nonce, associated_data: aad }
  });
  const timestamp = '1798675200';
  const headerNonce = 'header-nonce';
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${timestamp}\n${headerNonce}\n${body}\n`, 'utf8'), platform.privateKey).toString('base64');
  const headers = {
    'wechatpay-timestamp': timestamp,
    'wechatpay-nonce': headerNonce,
    'wechatpay-signature': signature,
    'wechatpay-serial': 'PLATFORM_SERIAL'
  };
  const parsed = client.parseNotify(headers, Buffer.from(body, 'utf8'));
  assert.equal(parsed.eventType, 'TRANSACTION.SUCCESS');
  assert.equal(parsed.outTradeNo, 'SUB20261231');
  assert.equal(parsed.transactionId, '4200009999');
  assert.equal(parsed.tradeState, 'SUCCESS');

  assert.throws(
    () => client.parseNotify(headers, Buffer.from(`${body} `, 'utf8')),
    (error) => error.code === 'WXPAY_SIGNATURE_INVALID'
  );
  assert.throws(
    () => client.parseNotify(Object.assign({}, headers, { 'wechatpay-serial': 'OTHER' }), Buffer.from(body, 'utf8')),
    (error) => error.code === 'WXPAY_SERIAL_MISMATCH'
  );
});

test('在线开通未接入虚拟支付：下单直接拒绝，不产生待支付订单', async () => {
  const { db, state } = makeDb({ stores: [{ id: 's1', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() - DAY) }] });
  await assert.rejects(
    () => subscriptionService.createRenewalOrder(bossAuth, 'monthly', { db, config: baseConfig, wechatPay: unconfiguredPay, now: NOW }),
    (error) => error.code === 'ONLINE_PAY_UNAVAILABLE' && error.status === 400
  );
  // 配了普通微信支付商户号也不得出单（订阅属于虚拟商品，不得使用 JSAPI）
  let prepayCalls = 0;
  const pay = fakePay({ createJsapiPrepay: async () => { prepayCalls += 1; return 'wx_prepay_123'; } });
  await assert.rejects(
    () => subscriptionService.createRenewalOrder(bossAuth, 'monthly', { db, config: baseConfig, wechatPay: pay, now: NOW }),
    (error) => error.code === 'ONLINE_PAY_UNAVAILABLE' && error.status === 400
  );
  assert.equal(prepayCalls, 0, '不得调用普通微信支付 JSAPI 预下单');
  assert.equal(state.orders.size, 0);
});

test('在线开通未接入虚拟支付：打开总开关也不可用；套餐非法仍按套餐错误拒绝', async () => {
  const { db, state } = makeDb({ stores: [{ id: 's1', createdAt: NOW, trialEndsAt: NOW }] });
  await assert.rejects(
    () => subscriptionService.createRenewalOrder(bossAuth, 'quarterly', { db, config: baseConfig, wechatPay: fakePay(), now: NOW }),
    (error) => error.code === 'SUBSCRIPTION_PLAN_INVALID'
  );
  const enabledConfig = Object.assign({}, baseConfig, {
    subscription: { onlinePayEnabled: true, paymentChannel: '' }
  });
  await assert.rejects(
    () => subscriptionService.createRenewalOrder(Object.assign({}, bossAuth, { wechatOpenId: '' }), 'yearly', { db, config: enabledConfig, wechatPay: fakePay(), now: NOW }),
    (error) => error.code === 'ONLINE_PAY_UNAVAILABLE' && error.status === 400
  );
  assert.equal(state.orders.size, 0);
});

test('微信回调成功：订单置已支付并延长门店，重复回调幂等', async () => {
  const store = { id: 's1', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 3 * DAY), paidThroughAt: null };
  const { db, state } = makeDb({
    stores: [store],
    orders: [{ outTradeNo: 'SUBNOTIFY1', storeId: 's1', plan: 'monthly', amount: 9900, days: 30, channel: 'wechat', status: 'pending' }]
  });
  const pay = fakePay({
    parseNotify: () => ({ eventType: 'TRANSACTION.SUCCESS', outTradeNo: 'SUBNOTIFY1', transactionId: '4200001', tradeState: 'SUCCESS' })
  });
  const first = await subscriptionService.handleWechatNotify({ headers: {}, rawBody: Buffer.from('{}') }, { db, wechatPay: pay, now: NOW });
  assert.equal(first.handled, true);
  const paid = state.orders.get('SUBNOTIFY1');
  assert.equal(paid.status, 'paid');
  assert.equal(paid.transactionId, '4200001');
  // 试用期内续费：从试用截止顺延 30 天
  const expected = new Date(store.trialEndsAt.getTime() + 30 * DAY);
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), expected.getTime());
  const view = subscriptionService.__testing;
  assert.ok(view.orderView(paid).paidAt);
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, 'subscription.paid');

  await subscriptionService.handleWechatNotify({ headers: {}, rawBody: Buffer.from('{}') }, { db, wechatPay: pay, now: NOW });
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), expected.getTime(), '重复回调不重复顺延');
  assert.equal(state.audits.length, 1, '重复回调不重复留痕');
});

test('宽限期续费从支付成功时起算', async () => {
  const { db, state } = makeDb({
    stores: [{ id: 's1', createdAt: new Date(NOW.getTime() - 12 * DAY), trialEndsAt: new Date(NOW.getTime() - 5 * DAY), paidThroughAt: null }],
    orders: [{ outTradeNo: 'SUBGRACE', storeId: 's1', plan: 'monthly', amount: 9900, days: 30, channel: 'wechat', status: 'pending' }]
  });
  await subscriptionService.markOrderPaid('SUBGRACE', '4200002', { db, now: NOW });
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), NOW.getTime() + 30 * DAY);
});

test('支付返回后查单兜底：微信已成功则落库，返回最新订阅', async () => {
  const { db, state } = makeDb({
    stores: [{ id: 's1', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 2 * DAY), paidThroughAt: null }],
    orders: [{ id: 'so_a', outTradeNo: 'SUBQUERY', storeId: 's1', plan: 'monthly', amount: 9900, days: 30, channel: 'wechat', status: 'pending' }]
  });
  const pay = fakePay({ queryByOutTradeNo: async () => ({ tradeState: 'SUCCESS', transactionId: '4200003' }) });
  const result = await subscriptionService.syncOrder(bossAuth, 'so_a', { db, wechatPay: pay, now: NOW });
  assert.equal(result.order.status, 'paid');
  assert.equal(result.subscription.state, 'active');
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), NOW.getTime() + 2 * DAY + 30 * DAY);

  const other = await subscriptionService.syncOrder({ storeId: 's2' }, 'so_a', { db, wechatPay: pay, now: NOW }).catch((error) => error);
  assert.equal(other.status, 404);
});

test('线下收款开通：直接记已支付订单、留痕并延长订阅', async () => {
  const { db, state } = makeDb({
    stores: [{ id: 's1', createdAt: new Date(NOW.getTime() - 30 * DAY), trialEndsAt: new Date(NOW.getTime() - 23 * DAY), paidThroughAt: null }]
  });
  const result = await subscriptionService.grantOffline({ storeId: 's1', plan: 'yearly', note: '对公转账' }, '运营小李', { db, now: NOW });
  assert.equal(result.order.status, 'paid');
  assert.equal(result.order.channel, 'offline');
  assert.equal(result.order.amount, 99900);
  assert.equal(result.subscription.state, 'active');
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), NOW.getTime() + 365 * DAY);
  const order = Array.from(state.orders.values())[0];
  assert.equal(order.operatorName, '运营小李');
  assert.equal(order.note, '对公转账');
  assert.equal(state.audits[0].action, 'subscription.offline_grant');
  assert.equal(state.audits[0].channel, 'ops');
});

test('线下收款开通：记录经办人与备注，空白经办人回落「运营」', async () => {
  const { db, state } = makeDb({
    stores: [{ id: 's1', createdAt: new Date(NOW.getTime() - 30 * DAY), trialEndsAt: new Date(NOW.getTime() - 23 * DAY), paidThroughAt: null }]
  });
  await subscriptionService.grantOffline({ storeId: 's1', plan: 'monthly', note: ' 微信尾号1234 ' }, ' 小王 ', { db, now: NOW });
  await subscriptionService.grantOffline({ storeId: 's1', plan: 'monthly', note: '' }, '   ', { db, now: NOW });
  const orders = Array.from(state.orders.values());
  assert.equal(orders[0].operatorName, '小王');
  assert.equal(orders[0].note, '微信尾号1234');
  assert.equal(orders[1].operatorName, '运营');
  assert.equal(orders[1].note, '');
  assert.equal(state.audits[0].actorName, '小王');
  assert.equal(state.audits[1].actorName, '运营');
});

test('订阅状态接口：返回套餐、购买开关与已支付记录；不返回线下联系方式', async () => {
  const { db } = makeDb({
    stores: [{ id: 's1', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 5 * DAY), paidThroughAt: null }],
    orders: [
      { outTradeNo: 'OFF1', storeId: 's1', plan: 'monthly', amount: 9900, days: 30, channel: 'offline', status: 'paid', paidAt: new Date(NOW.getTime() - DAY) },
      { outTradeNo: 'PEND1', storeId: 's1', plan: 'yearly', amount: 99900, days: 365, channel: 'wechat', status: 'pending' }
    ]
  });
  const result = await subscriptionService.getSubscription(bossAuth, { db, config: baseConfig, wechatPay: fakePay(), now: NOW });
  assert.equal(result.subscription.state, 'trial');
  assert.equal(result.payable, false, '虚拟支付未接入：即使配了普通微信支付商户号也不开放购买');
  assert.equal('offlineContact' in result, false, '不再下发线下开通联系文案');
  assert.deepEqual(result.plans.map((plan) => plan.key), ['monthly', 'yearly']);
  assert.deepEqual(result.orders.map((order) => order.outTradeNo), ['OFF1']);

  const enabledConfig = Object.assign({}, baseConfig, {
    subscription: { onlinePayEnabled: true, paymentChannel: '' }
  });
  const stillOff = await subscriptionService.getSubscription(bossAuth, { db, config: enabledConfig, wechatPay: fakePay(), now: NOW });
  assert.equal(stillOff.payable, false, '虚拟支付通道未接入前，总开关打开也不可购买');
});

test('到期拦截开新单：已到期 402 SUBSCRIPTION_EXPIRED；试用/使用中/宽限期放行；无门店模型时放行', async () => {
  const expired = makeDb({ stores: [{ id: 's_exp', createdAt: new Date(NOW.getTime() - 20 * DAY), trialEndsAt: new Date(NOW.getTime() - 13 * DAY) }] }).db;
  await assert.rejects(
    () => subscriptionService.assertCanCreateOrder('s_exp', expired),
    (error) => error.status === 402 && error.code === 'SUBSCRIPTION_EXPIRED'
  );
  for (const store of [
    { id: 's_trial', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + DAY) },
    { id: 's_grace', createdAt: new Date(NOW.getTime() - 10 * DAY), trialEndsAt: new Date(NOW.getTime() - 2 * DAY) },
    { id: 's_active', createdAt: new Date(NOW.getTime() - 60 * DAY), trialEndsAt: new Date(NOW.getTime() - 53 * DAY), paidThroughAt: new Date(NOW.getTime() + 20 * DAY) }
  ]) {
    const { db } = makeDb({ stores: [store] });
    await subscriptionService.assertCanCreateOrder(store.id, db);
  }
  // 假库没有 store 模型时放行，不因计费查询故障卡住开单
  await subscriptionService.assertCanCreateOrder('s_any', {});
});

test('运营口令登录与令牌校验', () => {
  const login = subscriptionService.opsLogin('ops-pass-2026', { config: baseConfig });
  const payload = subscriptionService.verifyOpsToken(login.token, { config: baseConfig });
  assert.equal(payload.aud, 'ops');
  assert.throws(() => subscriptionService.opsLogin('wrong', { config: baseConfig }), (error) => error.status === 401);
  assert.throws(() => subscriptionService.opsLogin('any', { config: { ops: { adminPassword: '' } } }), (error) => error.status === 503 && error.code === 'OPS_NOT_CONFIGURED');
  assert.throws(() => subscriptionService.verifyOpsToken('bad', { config: baseConfig }), (error) => error.code === 'OPS_UNAUTHORIZED');
});

test('网页自助下单：签名链接校验、门店状态与套餐，payable 取决于商户配置', async () => {
  const { db } = makeDb({
    stores: [{ id: 's1', name: '临平示范店', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 3 * DAY), paidThroughAt: null }]
  });
  const sig = subscriptionService.__testing.signStoreId('s1', baseConfig);
  const link = subscriptionService.__testing.webPayLink('s1', baseConfig);
  assert.match(link, /^https:\/\/zhejian\.simplewin\.cn\/subscribe\/\?store=s1&sig=[a-f0-9]{32}$/);
  assert.equal(subscriptionService.__testing.verifyStoreLink('s1', sig, baseConfig), true);
  assert.equal(subscriptionService.__testing.verifyStoreLink('s1', 'bad', baseConfig), false);

  const info = await subscriptionService.getWebPayInfo({ storeId: 's1', sig }, { db, config: baseConfig, wechatPay: fakePay(), now: NOW });
  assert.equal(info.store.name, '临平示范店');
  assert.equal(info.subscription.state, 'trial');
  assert.equal(info.payable, true);
  assert.deepEqual(info.plans.map((plan) => plan.key), ['monthly', 'yearly']);

  const off = await subscriptionService.getWebPayInfo({ storeId: 's1', sig }, { db, config: baseConfig, wechatPay: unconfiguredPay, now: NOW });
  assert.equal(off.payable, false);
  await assert.rejects(
    () => subscriptionService.getWebPayInfo({ storeId: 's1', sig: '0'.repeat(32) }, { db, config: baseConfig, wechatPay: fakePay(), now: NOW }),
    (error) => error.status === 403 && error.code === 'PAY_LINK_INVALID'
  );
});

test('网页 Native 下单：生成待支付订单与 code_url，回调金额校验通过后自动开通', async () => {
  const store = { id: 's1', name: '临平示范店', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 3 * DAY), paidThroughAt: null };
  const { db, state } = makeDb({ stores: [store] });
  const sig = subscriptionService.__testing.signStoreId('s1', baseConfig);
  let nativeArgs = null;
  let notifyPayload = null;
  const pay = fakePay({
    createNativePrepay: async (args) => { nativeArgs = args; return 'weixin://wxpay/bizpayurl?pr=test'; },
    parseNotify: () => notifyPayload
  });
  const created = await subscriptionService.createNativeOrder({ storeId: 's1', sig, plan: 'yearly' }, { db, config: baseConfig, wechatPay: pay, now: NOW });
  assert.equal(nativeArgs.amountFen, 99900);
  assert.equal(nativeArgs.attach, 'yearly');
  assert.equal(created.codeUrl, 'weixin://wxpay/bizpayurl?pr=test');
  assert.equal(created.order.channel, 'native');
  assert.equal(created.order.status, 'pending');
  const order = state.orders.get(created.order.outTradeNo);
  assert.equal(order.channel, 'native');
  assert.equal(order.amount, 99900);
  assert.ok(created.order.outTradeNo.startsWith('NAT'));

  const cfg = { wechat: { appId: 'wxapp123' }, wechatPay: { mchId: '1900000109' } };
  notifyPayload = {
    eventType: 'TRANSACTION.SUCCESS', outTradeNo: created.order.outTradeNo, transactionId: '4209',
    tradeState: 'SUCCESS', appId: 'wxapp123', mchId: '1900000109', amount: { total: 9900, currency: 'CNY' }
  };
  await assert.rejects(
    () => subscriptionService.handleWechatNotify({ headers: {}, rawBody: Buffer.from('{}') }, { db, config: cfg, wechatPay: pay, now: NOW }),
    (error) => error.code === 'WXPAY_AMOUNT_MISMATCH'
  );
  assert.equal(state.orders.get(created.order.outTradeNo).status, 'pending', '金额不一致不得落库');

  notifyPayload = Object.assign({}, notifyPayload, { amount: { total: 99900, currency: 'CNY' } });
  const handled = await subscriptionService.handleWechatNotify({ headers: {}, rawBody: Buffer.from('{}') }, { db, config: cfg, wechatPay: pay, now: NOW });
  assert.equal(handled.handled, true);
  assert.equal(state.orders.get(created.order.outTradeNo).status, 'paid');
  assert.equal(state.orders.get(created.order.outTradeNo).transactionId, '4209');
  assert.equal(state.stores.get('s1').paidThroughAt.getTime(), store.trialEndsAt.getTime() + 365 * DAY);
  assert.equal(state.audits[0].action, 'subscription.paid');
});

test('网页 Native 下单：签名错误拒绝；商户未配置返回 503；微信下单失败标记 failed', async () => {
  const { db, state } = makeDb({
    stores: [{ id: 's1', name: '临平示范店', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() - DAY), paidThroughAt: null }]
  });
  const sig = subscriptionService.__testing.signStoreId('s1', baseConfig);
  await assert.rejects(
    () => subscriptionService.createNativeOrder({ storeId: 's1', sig: 'bad', plan: 'monthly' }, { db, config: baseConfig, wechatPay: fakePay(), now: NOW }),
    (error) => error.status === 403 && error.code === 'PAY_LINK_INVALID'
  );
  await assert.rejects(
    () => subscriptionService.createNativeOrder({ storeId: 's1', sig, plan: 'monthly' }, { db, config: baseConfig, wechatPay: unconfiguredPay, now: NOW }),
    (error) => error.status === 503 && error.code === 'WXPAY_NOT_CONFIGURED'
  );
  await assert.rejects(
    () => subscriptionService.createNativeOrder({ storeId: 's1', sig, plan: 'monthly' }, {
      db, config: baseConfig, now: NOW,
      wechatPay: fakePay({ createNativePrepay: async () => { const error = new Error('bad'); error.code = 'PARAM_ERROR'; throw error; } })
    }),
    (error) => error.status === 502 && error.code === 'WXPAY_PREPAY_FAILED'
  );
  assert.equal(Array.from(state.orders.values())[0].status, 'failed');
});

test('网页 Native 订单轮询：微信已支付时兜底落库并返回最新订阅', async () => {
  subscriptionService.__testing.resetNativeQueryThrottleForTests();
  const store = { id: 's1', name: '临平示范店', createdAt: new Date(NOW.getTime() - 40 * DAY), trialEndsAt: new Date(NOW.getTime() - 33 * DAY), paidThroughAt: null };
  const { db, state } = makeDb({
    stores: [store],
    orders: [{ id: 'so_nat', outTradeNo: 'NATQUERY', storeId: 's1', plan: 'monthly', amount: 9900, days: 30, channel: 'native', status: 'pending' }]
  });
  const sig = subscriptionService.__testing.signStoreId('s1', baseConfig);
  const pay = fakePay({
    queryByOutTradeNo: async () => ({ tradeState: 'SUCCESS', transactionId: '4210', mchId: '1900000109', amount: { total: 9900, currency: 'CNY' } })
  });
  const result = await subscriptionService.getNativeOrderStatus(
    { storeId: 's1', sig, orderId: 'so_nat' },
    { db, config: Object.assign({}, baseConfig, { wechat: { appId: 'wxapp123' }, wechatPay: { mchId: '1900000109' } }), wechatPay: pay, now: NOW }
  );
  assert.equal(result.order.status, 'paid');
  assert.equal(result.subscription.state, 'active');
  assert.equal(result.subscription.paidThroughAt, new Date(NOW.getTime() + 30 * DAY).toISOString());
  assert.equal(state.orders.get('NATQUERY').transactionId, '4210');
});

test('运营后台门店列表带订阅状态', async () => {
  const { db } = makeDb({
    stores: [
      { id: 's1', name: '临平示范店', phone: '13800000000', createdAt: NOW, trialEndsAt: new Date(NOW.getTime() + 2 * DAY) },
      { id: 's2', name: '老店', phone: '', createdAt: new Date(NOW.getTime() - 40 * DAY), trialEndsAt: new Date(NOW.getTime() - 33 * DAY), paidThroughAt: null }
    ]
  });
  const stores = await subscriptionService.opsListStores('', { db, now: NOW, config: baseConfig });
  const byId = Object.fromEntries(stores.map((store) => [store.id, store]));
  assert.equal(byId.s1.subscription.state, 'trial');
  assert.equal(byId.s2.subscription.state, 'expired');
  assert.match(byId.s1.payUrl, /\/subscribe\/\?store=s1&sig=[a-f0-9]{32}$/);
  const searched = await subscriptionService.opsListStores('示范', { db, now: NOW });
  assert.equal(searched.length, 1);
});
