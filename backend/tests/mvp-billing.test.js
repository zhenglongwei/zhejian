'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const billing = require('../src/services/mvp-billing-service');
const payNotify = require('../src/routes/mvp-pay-public').__testing;

const DAY = 24 * 60 * 60 * 1000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createDb(seed = {}) {
  const state = {
    sub: seed.sub || null,
    orders: (seed.orders || []).map(clone),
    gens: (seed.gens || []).map(clone),
    runs: (seed.runs || []).map(clone),
    billingSetting: seed.billingSetting || { id: 'default', billingEnabled: true, updatedByName: '', updatedAt: new Date() }
  };
  let seq = 0;
  const nextId = (prefix) => `${prefix}_${++seq}`;
  const db = {
    state,
    mvpBillingSetting: {
      async findUnique({ where }) {
        return state.billingSetting && state.billingSetting.id === where.id ? state.billingSetting : null;
      },
      async upsert({ where, update, create }) {
        if (state.billingSetting && state.billingSetting.id === where.id) {
          state.billingSetting = Object.assign({}, state.billingSetting, update);
        } else {
          state.billingSetting = Object.assign({}, create);
        }
        return state.billingSetting;
      }
    },
    mvpSubscription: {
      async findUnique({ where }) {
        return state.sub && state.sub.storeId === where.storeId ? state.sub : null;
      },
      async update({ where, data }) {
        state.sub = Object.assign({}, state.sub, data, { storeId: where.storeId });
        return state.sub;
      },
      async create({ data }) {
        state.sub = Object.assign({ id: nextId('sub'), createdAt: new Date(), updatedAt: new Date() }, data);
        return state.sub;
      }
    },
    mvpOrder: {
      async create({ data }) {
        const row = Object.assign({ id: nextId('order'), transactionId: '', paidAt: null, createdAt: new Date() }, data);
        state.orders.push(row);
        return row;
      },
      async findUnique({ where }) {
        return state.orders.find((item) => item.outTradeNo === where.outTradeNo) || null;
      },
      async findFirst({ where }) {
        return state.orders.find((item) => {
          if (where.id && item.id !== where.id) return false;
          if (where.storeId && item.storeId !== where.storeId) return false;
          return true;
        }) || null;
      },
      async findMany({ where }) {
        return state.orders.filter((item) => item.storeId === where.storeId);
      },
      async update({ where, data }) {
        const row = state.orders.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      }
    },
    mvpCaseGeneration: {
      async count({ where }) {
        return state.gens.filter((item) => {
          if (item.storeId !== where.storeId) return false;
          if (where.createdAt && where.createdAt.gte) {
            return new Date(item.createdAt).getTime() >= new Date(where.createdAt.gte).getTime();
          }
          return true;
        }).length;
      },
      async create({ data }) {
        const row = Object.assign({ id: nextId('gen') }, data);
        state.gens.push(row);
        return row;
      }
    },
    aiVisibilityRun: {
      async count({ where }) {
        return state.runs.filter((item) => {
          if (item.storeId !== where.storeId) return false;
          if (where.status && Array.isArray(where.status.in) && !where.status.in.includes(item.status)) return false;
          if (where.createdAt && where.createdAt.gte) {
            return new Date(item.createdAt).getTime() >= new Date(where.createdAt.gte).getTime();
          }
          return true;
        }).length;
      }
    },
    async $transaction(fn) {
      return fn(db);
    }
  };
  return db;
}

const cfgMock = {
  nodeEnv: 'test',
  mvpPay: { mock: true, virtual: { env: 0, offerId: '', appKey: '', sandboxAppKey: '', productIds: {} } },
  wechat: { appId: 'wx_test', appSecret: 'secret' }
};

const cfgVirtual = {
  nodeEnv: 'production',
  mvpPay: {
    mock: false,
    notifyToken: 'notify-token',
    virtual: {
      env: 0,
      offerId: 'offer_1',
      appKey: 'appkey_live',
      sandboxAppKey: 'appkey_sandbox',
      productIds: { case20: 'prod_case20', case50: 'prod_case50', visibility: 'prod_vis' }
    }
  },
  wechat: { appId: 'wx_test', appSecret: 'secret' }
};

const auth = { storeId: 's_001' };

test('北京时间自然月与自然周边界正确', () => {
  const now = new Date('2027-01-04T02:00:00Z'); // 2027-01-04 周一 10:00 CST
  assert.equal(billing.startOfWeekCst(now).toISOString(), '2027-01-03T16:00:00.000Z');
  assert.equal(billing.endOfWeekCst(now).toISOString(), '2027-01-10T16:00:00.000Z');
  const month = new Date('2027-01-15T02:00:00Z');
  assert.equal(billing.startOfMonthCst(month).toISOString(), '2026-12-31T16:00:00.000Z');
});

test('免费体验共 3 次，用完报 402 且不再放行', async () => {
  const now = new Date('2027-01-04T02:00:00Z');
  const db = createDb({
    gens: [
      { storeId: 's_001', createdAt: new Date(now.getTime() - 20 * DAY) },
      { storeId: 's_001', createdAt: new Date(now.getTime() - 2 * DAY) },
      { storeId: 's_001', createdAt: new Date(now.getTime() - DAY) }
    ]
  });
  const overview = await billing.getBillingOverview(auth, { db, config: cfgMock, now });
  assert.equal(overview.case.state, 'trial_exhausted');
  assert.equal(overview.case.remaining, 0);
  await assert.rejects(
    () => billing.assertCaseGenerate(auth, { db, config: cfgMock, now }),
    (error) => error.status === 402 && error.code === 'MVP_CASE_TRIAL_EXHAUSTED'
  );
});

test('付费案例按月限额 20/50 个，跨月只统计本月生成', async () => {
  const now = new Date('2027-01-04T02:00:00Z');
  const db = createDb({
    sub: { storeId: 's_001', casePlan: 'case20', casePaidThrough: new Date('2027-02-03T00:00:00Z') },
    gens: [
      { storeId: 's_001', createdAt: new Date('2026-12-20T00:00:00Z') },
      { storeId: 's_001', createdAt: new Date('2027-01-02T00:00:00Z') }
    ]
  });
  const overview = await billing.getBillingOverview(auth, { db, config: cfgMock, now });
  assert.equal(overview.case.state, 'active');
  assert.equal(overview.case.planKey, 'case20');
  assert.equal(overview.case.monthlyUsed, 1);
  assert.equal(overview.case.remaining, 19);
  assert.equal(overview.case.quotaText, '本月剩余 19/20 个');

  const fullDb = createDb({
    sub: { storeId: 's_001', casePlan: 'case50', casePaidThrough: new Date('2027-02-03T00:00:00Z') },
    gens: Array.from({ length: 50 }, () => ({ storeId: 's_001', createdAt: new Date('2027-01-02T00:00:00Z') }))
  });
  await assert.rejects(
    () => billing.assertCaseGenerate(auth, { db: fullDb, config: cfgMock, now }),
    (error) => error.status === 402 && error.code === 'MVP_CASE_MONTHLY_LIMIT'
  );
});

test('AI 可见度需开通，每周最多 1 轮，失败轮次不占配额', async () => {
  const now = new Date('2027-01-07T02:00:00Z');
  const inactive = createDb({ runs: [] });
  await assert.rejects(
    () => billing.assertVisibilityCanRun(auth, { db: inactive, config: cfgMock, now }),
    (error) => error.status === 402 && error.code === 'MVP_VISIBILITY_PAY_REQUIRED'
  );

  const activeDb = createDb({
    sub: { storeId: 's_001', visibilityPaidThrough: new Date('2027-02-01T00:00:00Z') },
    runs: [{ storeId: 's_001', status: 'completed', createdAt: new Date('2027-01-05T03:00:00Z') }]
  });
  const overview = await billing.getBillingOverview(auth, { db: activeDb, config: cfgMock, now });
  assert.equal(overview.visibility.state, 'weekly_used');
  assert.equal(overview.visibility.weeklyUsed, 1);
  assert.equal(overview.visibility.remaining, 0);
  await assert.rejects(
    () => billing.assertVisibilityCanRun(auth, { db: activeDb, config: cfgMock, now }),
    (error) => error.status === 429 && error.code === 'MVP_VISIBILITY_WEEKLY_LIMIT'
  );

  const failedOnly = createDb({
    sub: { storeId: 's_001', visibilityPaidThrough: new Date('2027-02-01T00:00:00Z') },
    runs: [{ storeId: 's_001', status: 'failed', createdAt: new Date('2027-01-05T03:00:00Z') }]
  });
  const pass = await billing.assertVisibilityCanRun(auth, { db: failedOnly, config: cfgMock, now });
  assert.equal(pass.remaining, 1);
});

test('未配置支付渠道返回未开通，显式开启可启用模拟支付，配置虚拟支付后优先走虚拟支付', async () => {
  assert.equal(billing.payChannelOf({ nodeEnv: 'production', mvpPay: { mock: false, virtual: {} } }), '');
  assert.equal(billing.payChannelOf({ nodeEnv: 'staging', mvpPay: { mock: true, virtual: {} } }), 'mock');
  assert.equal(billing.payChannelOf(cfgVirtual), 'virtual');

  const db = createDb();
  await assert.rejects(
    () => billing.createOrder(auth, { planKey: 'case20' }, { db, config: { nodeEnv: 'production', mvpPay: { mock: false, virtual: {} } } }),
    (error) => error.status === 503 && error.code === 'MVP_PAY_UNAVAILABLE'
  );
});

test('模拟支付下单与开通：案例/可见度各自延长有效期，续费从原到期日顺延', async () => {
  const now = new Date('2027-01-04T02:00:00Z');
  const db = createDb({ sub: { storeId: 's_001', casePlan: 'trial', casePaidThrough: null, visibilityPaidThrough: null } });
  const created = await billing.createOrder(auth, { planKey: 'case20' }, { db, config: cfgMock, now });
  assert.equal(created.mock, true);
  assert.equal(created.payChannel, 'mock');
  assert.equal(created.order.status, 'pending');
  assert.equal(created.order.amount, 1000);

  const paid = await billing.mockPayOrder(auth, created.order.id, { db, config: cfgMock, now });
  assert.equal(paid.order.status, 'paid');
  assert.equal(db.state.sub.casePlan, 'case20');
  assert.equal(new Date(db.state.sub.casePaidThrough).toISOString(), new Date(now.getTime() + 30 * DAY).toISOString());

  const renew = await billing.createOrder(auth, { planKey: 'case20' }, { db, config: cfgMock, now: new Date(now.getTime() + DAY) });
  await billing.mockPayOrder(auth, renew.order.id, { db, config: cfgMock, now: new Date(now.getTime() + DAY) });
  assert.equal(new Date(db.state.sub.casePaidThrough).toISOString(), new Date(now.getTime() + 60 * DAY).toISOString());

  const vis = await billing.createOrder(auth, { planKey: 'visibility' }, { db, config: cfgMock, now });
  await billing.mockPayOrder(auth, vis.order.id, { db, config: cfgMock, now });
  assert.equal(new Date(db.state.sub.visibilityPaidThrough).toISOString(), new Date(now.getTime() + 30 * DAY).toISOString());
  assert.equal(new Date(db.state.sub.casePaidThrough).toISOString(), new Date(now.getTime() + 60 * DAY).toISOString());
});

test('虚拟支付参数按官方规则签名，金额/道具 ID 正确', () => {
  const params = billing.buildVirtualPayParams({
    cfg: cfgVirtual,
    planKey: 'visibility',
    outTradeNo: 'MVP202701040001',
    sessionKey: 'session_key_abc'
  });
  const signDataObj = JSON.parse(params.signData);
  assert.equal(signDataObj.offerId, 'offer_1');
  assert.equal(signDataObj.buyQuantity, 1);
  assert.equal(signDataObj.env, 0);
  assert.equal(signDataObj.currencyType, 'CNY');
  assert.equal(signDataObj.productId, 'prod_vis');
  assert.equal(signDataObj.goodsPrice, 10000);
  assert.equal(signDataObj.outTradeNo, 'MVP202701040001');
  assert.equal(signDataObj.mode, undefined);
  assert.equal(params.mode, 'short_series_goods');
  assert.equal(
    params.paySig,
    crypto.createHmac('sha256', 'appkey_live').update(`requestVirtualPayment&${params.signData}`).digest('hex')
  );
  assert.equal(
    params.signature,
    crypto.createHmac('sha256', 'session_key_abc').update(params.signData).digest('hex')
  );
});

test('虚拟支付下单需微信 code 换 session_key，发货通知校验金额并开通', async () => {
  const now = new Date('2027-01-04T02:00:00Z');
  const db = createDb();
  let fetchedUrl = '';
  const fetchImpl = async (url) => {
    fetchedUrl = String(url);
    return {
      ok: true,
      async json() { return { openid: 'openid_1', session_key: 'sess_key_1' }; }
    };
  };
  const created = await billing.createOrder(auth, { planKey: 'case50', code: 'wx_code_123456' }, {
    db, config: cfgVirtual, now, fetchImpl
  });
  assert.equal(created.payChannel, 'virtual');
  assert.ok(fetchedUrl.includes('jscode2session'));
  assert.equal(created.payParams.signature, crypto.createHmac('sha256', 'sess_key_1').update(created.payParams.signData).digest('hex'));

  await assert.rejects(
    () => billing.handleVirtualNotify({
      Event: 'xpay_goods_deliver_notify',
      OutTradeNo: created.order.outTradeNo,
      GoodsInfo: { ActualPrice: 1 }
    }, { db, now }),
    (error) => error.code === 'MVP_PAY_AMOUNT_MISMATCH'
  );

  const result = await billing.handleVirtualNotify({
    Event: 'xpay_goods_deliver_notify',
    OutTradeNo: created.order.outTradeNo,
    WeChatPayInfo: { TransactionId: 'wx_tx_001' },
    GoodsInfo: { ActualPrice: 2000 }
  }, { db, now });
  assert.equal(result.handled, true);
  assert.equal(result.order.status, 'paid');
  assert.equal(result.order.transactionId, 'wx_tx_001');
  assert.equal(db.state.sub.casePlan, 'case50');
  assert.equal(new Date(db.state.sub.casePaidThrough).toISOString(), new Date(now.getTime() + 30 * DAY).toISOString());
});

test('code2session 失败返回明确错误，不暴露微信密钥', async () => {
  await assert.rejects(
    () => billing.exchangeSessionKey('bad', { config: cfgVirtual }),
    (error) => error.code === 'INVALID_WECHAT_CODE'
  );
  await assert.rejects(
    () => billing.exchangeSessionKey('valid_code_123', {
      config: cfgVirtual,
      fetchImpl: async () => ({ ok: true, async json() { return { errcode: 40029 }; } })
    }),
    (error) => error.code === 'WECHAT_PAY_SESSION_FAILED' && !String(error.message).includes('secret')
  );
});

test('复用已验证的 WXPAY 配置走 JSAPI：下单调起支付参数、回调与主动查单兜底', async () => {
  const cfgJsapi = {
    nodeEnv: 'production',
    publicBaseUrl: 'https://staging.zhejian.simplewin.cn/m0-api',
    wechat: { appId: 'wx54cc6c18cc01b815', appSecret: 'secret' },
    wechatPay: {
      mchId: '1675000001',
      serialNo: 'SERIAL_NO',
      apiV3Key: 'v3key',
      privateKeyPath: '/tmp/apiclient_key.pem',
      platformPublicKeyPath: '/tmp/pub_key.pem',
      platformSerialNo: 'PUB_KEY_ID_1',
      notifyUrl: 'https://zhejian.simplewin.cn/api/v1/public/wxpay/notify'
    },
    mvpPay: { mock: true, virtual: {} }
  };
  assert.equal(billing.payChannelOf(cfgJsapi), 'jsapi');
  assert.equal(billing.mvpWxpayNotifyUrl(cfgJsapi), 'https://staging.zhejian.simplewin.cn/m0-api/api/v1/public/mvp-pay/wxpay-notify');

  const now = new Date('2027-01-04T02:00:00Z');
  const db = createDb();
  let captured = null;
  const fakePay = {
    isConfigured: () => true,
    async createJsapiPrepay(args) {
      captured = args;
      return 'prepay_123';
    },
    buildPayParams(prepayId) {
      return {
        appId: 'wx54cc6c18cc01b815',
        timeStamp: '1700000000',
        nonceStr: 'nonce',
        package: `prepay_id=${prepayId}`,
        signType: 'RSA',
        paySign: 'signature'
      };
    },
    parseNotify() {
      return {
        eventType: 'TRANSACTION.SUCCESS',
        outTradeNo: created.order.outTradeNo,
        transactionId: 'wx_tx_jsapi_1',
        tradeState: 'SUCCESS',
        appId: 'wx54cc6c18cc01b815',
        mchId: '1675000001',
        amount: { total: 1000 }
      };
    }
  };
  const created = await billing.createOrder(auth, { planKey: 'case20' }, {
    db, config: cfgJsapi, now, openid: 'openid_jsapi_1', wechatPay: fakePay
  });
  assert.equal(created.payChannel, 'jsapi');
  assert.equal(created.mock, false);
  assert.equal(created.order.channel, 'jsapi');
  assert.equal(created.payParams.package, 'prepay_id=prepay_123');
  assert.equal(captured.outTradeNo, created.order.outTradeNo);
  assert.equal(captured.amountFen, 1000);
  assert.equal(captured.openid, 'openid_jsapi_1');
  assert.equal(captured.attach, 'case20');

  const mismatchPay = { isConfigured: () => true, parseNotify: () => Object.assign({}, fakePay.parseNotify(), { amount: { total: 1 } }) };
  await assert.rejects(
    () => billing.handleWxpayNotify({ headers: {}, rawBody: '{}' }, { db, config: cfgJsapi, wechatPay: mismatchPay, now }),
    (error) => error.code === 'MVP_PAY_AMOUNT_MISMATCH'
  );
  const result = await billing.handleWxpayNotify({ headers: {}, rawBody: '{}' }, { db, config: cfgJsapi, wechatPay: fakePay, now });
  assert.equal(result.handled, true);
  assert.equal(result.order.status, 'paid');
  assert.equal(result.order.transactionId, 'wx_tx_jsapi_1');
  assert.equal(db.state.sub.casePlan, 'case20');

  // 客户端轮询兜底：未收到回调时主动向微信查单并开通。
  const db2 = createDb();
  const fakePay2 = Object.assign({}, fakePay, {
    async queryByOutTradeNo() {
      return {
        tradeState: 'SUCCESS',
        transactionId: 'wx_tx_query_1',
        appId: 'wx54cc6c18cc01b815',
        mchId: '1675000001',
        amount: { total: 2000 }
      };
    }
  });
  const created2 = await billing.createOrder(auth, { planKey: 'case50' }, {
    db: db2, config: cfgJsapi, now, openid: 'openid_jsapi_1', wechatPay: fakePay2
  });
  billing.resetJsapiQueryThrottleForTests();
  const synced = await billing.getOrder(auth, created2.order.id, { db: db2, config: cfgJsapi, now, wechatPay: fakePay2 });
  assert.equal(synced.status, 'paid');
  assert.equal(synced.transactionId, 'wx_tx_query_1');
  assert.equal(db2.state.sub.casePlan, 'case50');
});

test('发货通知安全模式解密、签名校验与小游戏 PayEventSig 验签', () => {
  const key = crypto.randomBytes(32);
  const aesKeyText = key.toString('base64').slice(0, 43);
  const msg = '<xml><Event>CDATA_EVENT</Event><OutTradeNo>MVP123</OutTradeNo></xml>';
  const appid = 'wx54cc6c18cc01b815';
  const header = crypto.randomBytes(16);
  const msgBuf = Buffer.from(msg, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const raw = Buffer.concat([header, lenBuf, msgBuf, Buffer.from(appid, 'utf8')]);
  const padLen = 16 - (raw.length % 16);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
  const decrypted = payNotify.decryptWechatMessage(encrypted, aesKeyText);
  assert.equal(decrypted.message, msg);
  assert.equal(decrypted.appId, appid);

  const token = 'notify_token';
  const timestamp = '1700000000';
  const nonce = 'nonce1';
  const plainSig = crypto.createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex');
  assert.equal(payNotify.verifyWechatSignature({ timestamp, nonce, signature: plainSig }, token, null), true);
  assert.equal(payNotify.verifyWechatSignature({ timestamp, nonce, signature: 'bad' }, token, null), false);
  const encSig = crypto.createHash('sha1').update([token, timestamp, nonce, 'ENC'].sort().join('')).digest('hex');
  assert.equal(payNotify.verifyWechatSignature({ timestamp, nonce, msg_signature: encSig }, token, 'ENC'), true);

  const payload = JSON.stringify({
    OutTradeNo: 'MVP_PUSH_1',
    GoodsInfo: { ActualPrice: 1000 }
  });
  const paySig = crypto.createHmac('sha256', 'appkey_sandbox').update(`xpay_goods_deliver_notify&${payload}`).digest('hex');
  const verified = payNotify.verifyMiniGamePush({
    Event: 'xpay_goods_deliver_notify',
    MiniGame: { Payload: payload, PayEventSig: paySig, IsMock: true }
  }, cfgVirtual);
  assert.equal(verified.OutTradeNo, 'MVP_PUSH_1');
  assert.equal(verified.Event, 'xpay_goods_deliver_notify');
  assert.equal(payNotify.verifyMiniGamePush({
    Event: 'xpay_goods_deliver_notify',
    MiniGame: { Payload: payload, PayEventSig: 'bad', IsMock: true }
  }, cfgVirtual), null);
});

test('收费开关关闭时全部免费：不挡生成、不扣体验额度、AI 可见度不要求开通，只保每周 1 轮', async () => {
  const now = new Date('2027-01-07T02:00:00Z');
  const freeSetting = { id: 'default', billingEnabled: false, updatedByName: '运营', updatedAt: now };
  const db = createDb({
    billingSetting: freeSetting,
    gens: Array.from({ length: 10 }, () => ({ storeId: 's_001', createdAt: new Date(now.getTime() - DAY) })),
    runs: []
  });
  const overview = await billing.getBillingOverview(auth, { db, config: cfgMock, now });
  assert.equal(overview.freeMode, true);
  assert.equal(overview.billingEnabled, false);
  assert.equal(overview.payable, false);
  assert.equal(overview.payChannel, '');
  assert.deepEqual(overview.plans, []);
  assert.equal(overview.case.state, 'free');
  assert.equal(overview.case.quotaText, '全部免费');
  assert.equal(overview.visibility.active, true);
  assert.equal(overview.visibility.remaining, 1);
  assert.equal(overview.visibility.quotaText, '免费 · 本周可监测');

  const allowed = await billing.assertCaseGenerate(auth, { db, config: cfgMock, now });
  assert.equal(allowed.state, 'free');
  const recorded = await billing.recordCaseGeneration(auth, { db, config: cfgMock, now });
  assert.equal(recorded, null);
  assert.equal(db.state.gens.length, 10);

  const vis = await billing.assertVisibilityCanRun(auth, { db, config: cfgMock, now });
  assert.equal(vis.active, true);
  db.state.runs.push({ storeId: 's_001', status: 'completed', createdAt: now });
  const used = await billing.getBillingOverview(auth, { db, config: cfgMock, now });
  assert.equal(used.visibility.state, 'weekly_used');
  assert.equal(used.visibility.remaining, 0);
  assert.equal(used.visibility.quotaText, '免费 · 本周已监测');
  await assert.rejects(
    () => billing.assertVisibilityCanRun(auth, { db, config: cfgMock, now }),
    (error) => error.status === 429 && error.code === 'MVP_VISIBILITY_WEEKLY_LIMIT'
  );

  await assert.rejects(
    () => billing.createOrder(auth, { planKey: 'case20' }, { db, config: cfgMock, now }),
    (error) => error.status === 403 && error.code === 'MVP_BILLING_DISABLED'
  );
  await assert.rejects(
    () => billing.createOrder(auth, { planKey: 'visibility' }, { db, config: cfgMock, now }),
    (error) => error.status === 403 && error.code === 'MVP_BILLING_DISABLED'
  );
});

test('后台收费开关可开启/关闭并记录操作人，重新开启后恢复付费限额', async () => {
  const now = new Date('2027-01-07T02:00:00Z');
  const db = createDb({
    billingSetting: { id: 'default', billingEnabled: false, updatedByName: '', updatedAt: now },
    gens: Array.from({ length: 3 }, () => ({ storeId: 's_001', createdAt: new Date(now.getTime() - DAY) }))
  });
  let setting = await billing.getMvpBillingSetting({ db });
  assert.equal(setting.freeMode, true);

  setting = await billing.setMvpBillingEnabled(true, { db, operator: '老板', now });
  assert.equal(setting.billingEnabled, true);
  assert.equal(setting.freeMode, false);
  assert.equal(setting.updatedByName, '老板');
  assert.equal(db.state.billingSetting.updatedByName, '老板');

  // 重新开启收费后，免费期未记次数，3 次体验仍可用；已用完 3 次的旧门店会恢复拦阻。
  const overview = await billing.getBillingOverview(auth, { db, config: cfgMock, now });
  assert.equal(overview.freeMode, false);
  assert.equal(overview.case.state, 'trial_exhausted');
  await assert.rejects(
    () => billing.assertCaseGenerate(auth, { db, config: cfgMock, now }),
    (error) => error.status === 402 && error.code === 'MVP_CASE_TRIAL_EXHAUSTED'
  );

  setting = await billing.setMvpBillingEnabled(false, { db, operator: '老板', now });
  assert.equal(setting.billingEnabled, false);
  assert.equal(setting.freeMode, true);

  // 无记录/无开关表时默认全部免费。
  const fallback = await billing.getMvpBillingSetting({ db: {} });
  assert.equal(fallback.freeMode, true);
});
