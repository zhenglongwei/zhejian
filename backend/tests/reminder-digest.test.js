// 每日售后提醒汇总（微信订阅消息）：纯函数、access_token 缓存、员工订阅配额、每日批量发送与静态接线。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const subscribe = require('../src/services/wechat-subscribe-service');
const digest = require('../src/services/reminder-digest-service');

const NOW = new Date('2027-01-01T02:30:00.000Z'); // 北京时间 10:30
const AUTH = { storeId: 's1', employeeId: 'e1' };

const CFG = {
  wechat: { appId: 'wx_app', appSecret: 'wx_secret' },
  reminderDigest: {
    templateId: 'TPL_DIGEST',
    page: 'pages/reminders/index',
    miniprogramState: 'formal',
    apiBase: 'https://api.weixin.qq.com',
    timeoutMs: 5000
  }
};

function makeFetch(responses = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (url.includes('/cgi-bin/token')) {
      return { json: async () => responses.token || { access_token: 'TOKEN_1', expires_in: 7200 } };
    }
    if (url.includes('/message/subscribe/send')) {
      const next = responses.sends && responses.sends.length ? responses.sends.shift() : { errcode: 0, errmsg: 'ok' };
      if (next instanceof Error) throw next;
      return { json: async () => next };
    }
    return { json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

function makeDb(seed = {}) {
  const state = {
    reminders: seed.reminders || [],
    stores: seed.stores || [],
    employees: (seed.employees || []).map((row) => ({ ...row }))
  };
  return {
    state,
    db: {
      reminder: {
        findMany: async ({ where }) => {
          const statuses = (where && where.status && where.status.in) || [];
          return state.reminders.filter((row) => !statuses.length || statuses.includes(row.status));
        }
      },
      store: {
        findMany: async ({ where }) => state.stores.filter((row) => where.id.in.includes(row.id))
      },
      employee: {
        findFirst: async ({ where }) => {
          const found = state.employees.find((row) => row.id === where.id && row.storeId === where.storeId);
          return found ? { ...found } : null;
        },
        findMany: async ({ where }) => state.employees.filter((row) => {
          const storeIds = where.storeId && Array.isArray(where.storeId.in) ? where.storeId.in : [where.storeId];
          if (!storeIds.includes(row.storeId)) return false;
          if (where.status && row.status !== where.status) return false;
          if (where.reminderDigestEnabled !== undefined && !!row.reminderDigestEnabled !== where.reminderDigestEnabled) return false;
          if (where.reminderDigestQuota && where.reminderDigestQuota.gt !== undefined) {
            return (Number(row.reminderDigestQuota) || 0) > where.reminderDigestQuota.gt;
          }
          return true;
        }),
        update: async ({ where, data }) => {
          const found = state.employees.find((row) => row.id === where.id);
          if (!found) throw new Error('missing employee');
          Object.assign(found, data);
          return { ...found };
        }
      }
    }
  };
}

function reminder(overrides = {}) {
  const due = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000); // 2 天前到期 → overdue
  return {
    id: 'rem1',
    storeId: 's1',
    type: 'insurance',
    title: '浙A12345 保险到期',
    plateNumber: '浙A12345',
    status: 'pending',
    dueAt: due,
    dueMileage: null,
    notifyBefore: [30, 15, 7],
    ...overrides
  };
}

test('buildDigestMessage: 按「增项待确认通知」模板出 car_number1/thing2/thing4，取最紧急一条，长文本按 20 字截断', () => {
  const message = digest.buildDigestMessage({
    items: [
      { typeLabel: '年检提醒', plate: '浙C00001', stage: 'due', daysLeft: 5 },
      { typeLabel: '保险提醒', plate: '浙A12345', stage: 'overdue', daysLeft: -12 },
      { typeLabel: '保养提醒', plate: '浙B88888', stage: 'due', daysLeft: 0 }
    ]
  });
  assert.deepEqual(Object.keys(message.data).sort(), ['car_number1', 'thing2', 'thing4']);
  assert.equal(message.data.car_number1.value, '浙A12345');
  assert.equal(message.data.thing2.value, '售后提醒 3 条待跟进');
  assert.equal(message.data.thing4.value, '保险提醒 浙A12345 过期12天');
  assert.ok(message.data.thing2.value.length <= 20);
  assert.ok(message.data.thing4.value.length <= 20);
  assert.equal(message.plate, '浙A12345');
});

test('buildDigestMessage: 总条数超过 20 字截断；没有车牌写「未登记」；没有明细时备注兜底', () => {
  const many = Array.from({ length: 120 }, (_, index) => ({
    typeLabel: '保养提醒', plate: `浙A${10000 + index}`, stage: 'due', daysLeft: 1
  }));
  const big = digest.buildDigestMessage({ items: many });
  assert.equal(big.data.thing2.value, '售后提醒 120 条待跟进');
  assert.ok(big.data.thing2.value.length <= 20);
  const longRemark = digest.buildDigestMessage({
    items: [{ typeLabel: '变速箱总成大修提醒', plate: '浙A12345', stage: 'overdue', daysLeft: -12 }]
  });
  assert.ok(longRemark.data.thing4.value.length <= 20);
  assert.ok(longRemark.data.thing4.value.endsWith('…'));

  const noPlate = digest.buildDigestMessage({ items: [{ typeLabel: '回访', plate: '', stage: 'due', daysLeft: 0 }] });
  assert.equal(noPlate.data.car_number1.value, '未登记');
  assert.equal(noPlate.data.thing4.value, '回访 今天到期');

  const message = digest.buildDigestMessage({ storeName: '门店', items: [] });
  assert.equal(message.data.car_number1.value, '未登记');
  assert.equal(message.data.thing2.value, '售后提醒 0 条待跟进');
  assert.equal(message.data.thing4.value, '打开小程序查看');
});

test('getAccessToken: 进程内缓存，同有效期不重复请求；force 才重取；缺凭据抛 503', async () => {
  subscribe.resetTokenCache();
  const { fetchImpl, calls } = makeFetch();
  const first = await subscribe.getAccessToken({ config: CFG, fetch: fetchImpl, now: 1_000_000 });
  const second = await subscribe.getAccessToken({ config: CFG, fetch: fetchImpl, now: 1_000_000 + 60_000 });
  assert.equal(first, 'TOKEN_1');
  assert.equal(second, 'TOKEN_1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /grant_type=client_credential/);

  await subscribe.getAccessToken({ config: CFG, fetch: fetchImpl, now: 1_000_000 + 60_000, force: true });
  assert.equal(calls.length, 2);

  await assert.rejects(
    () => subscribe.getAccessToken({ config: { wechat: {} }, fetch: fetchImpl, now: 1, force: true }),
    (error) => error.status === 503 && error.code === 'WX_SUBSCRIBE_NOT_CONFIGURED'
  );
  subscribe.resetTokenCache();
});

test('sendSubscribeMessage: 成功 ok=true；业务错误保留 errcode；缺 openid 不发请求', async () => {
  const { fetchImpl, calls } = makeFetch({ sends: [{ errcode: 0, errmsg: 'ok' }, { errcode: 43101, errmsg: 'user refuse to accept the msg' }] });
  const ok = await subscribe.sendSubscribeMessage({
    openid: 'openid-1', templateId: 'TPL', data: { thing1: { value: 'x' } }
  }, { config: CFG, fetch: fetchImpl, accessToken: 'TOKEN_1' });
  assert.deepEqual(ok, { ok: true, errcode: 0, errmsg: 'ok' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.touser, 'openid-1');
  assert.equal(calls[0].body.template_id, 'TPL');
  assert.equal(calls[0].body.page, 'pages/reminders/index');
  assert.equal(calls[0].body.miniprogram_state, 'formal');
  assert.equal(calls[0].body.lang, 'zh_CN');
  assert.match(calls[0].url, /access_token=TOKEN_1/);

  const refused = await subscribe.sendSubscribeMessage({ openid: 'openid-1', templateId: 'TPL' }, { config: CFG, fetch: fetchImpl, accessToken: 'TOKEN_1' });
  assert.equal(refused.ok, false);
  assert.equal(refused.errcode, 43101);

  const missing = await subscribe.sendSubscribeMessage({ openid: '', templateId: 'TPL' }, { config: CFG, fetch: fetchImpl, accessToken: 'TOKEN_1' });
  assert.equal(missing.ok, false);
  assert.equal(calls.length, 2);
});

test('getDigestStatus: 模板未配 → configured=false；未绑微信 → bound=false', async () => {
  const { db } = makeDb({ employees: [{ id: 'e1', storeId: 's1', wechatOpenId: '', reminderDigestEnabled: false, reminderDigestQuota: 0, reminderDigestLastAt: null }] });
  const unconfigured = await digest.getDigestStatus(AUTH, { db, config: { reminderDigest: { templateId: '' } } });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.bound, false);
  assert.equal(unconfigured.enabled, false);
  assert.equal(unconfigured.quota, 0);
  assert.equal(unconfigured.lastDigestAt, 0);

  const { db: db2 } = makeDb({ employees: [{ id: 'e1', storeId: 's1', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 3, reminderDigestLastAt: new Date('2027-01-01T01:00:00.000Z') }] });
  const configured = await digest.getDigestStatus(AUTH, { db: db2, config: CFG });
  assert.equal(configured.configured, true);
  assert.equal(configured.templateId, 'TPL_DIGEST');
  assert.equal(configured.bound, true);
  assert.equal(configured.enabled, true);
  assert.equal(configured.quota, 3);
  assert.equal(configured.lastDigestAt, new Date('2027-01-01T01:00:00.000Z').getTime());
});

test('recordDigestSubscribe: 未绑微信报错；配额累加并封顶 30；开关打开', async () => {
  const { db, state } = makeDb({ employees: [{ id: 'e1', storeId: 's1', wechatOpenId: '', reminderDigestEnabled: false, reminderDigestQuota: 0 }] });
  await assert.rejects(() => digest.recordDigestSubscribe(AUTH, { count: 1 }, { db, config: CFG }), (error) => error.status === 400);

  state.employees[0].wechatOpenId = 'openid-1';
  const first = await digest.recordDigestSubscribe(AUTH, { count: 1 }, { db, config: CFG });
  assert.deepEqual(first, { configured: true, enabled: true, quota: 1 });
  assert.equal(state.employees[0].reminderDigestEnabled, true);

  state.employees[0].reminderDigestQuota = 29;
  const capped = await digest.recordDigestSubscribe(AUTH, { count: 5 }, { db, config: CFG });
  assert.equal(capped.quota, 30);

  // count 非法时按 1 计
  state.employees[0].reminderDigestQuota = 2;
  const fallback = await digest.recordDigestSubscribe(AUTH, { count: 'abc' }, { db, config: CFG });
  assert.equal(fallback.quota, 3);
});

test('runDailyDigest: 没有到期提醒 → no_due_reminders，不请求微信', async () => {
  const future = new Date(NOW.getTime() + 60 * 24 * 60 * 60 * 1000);
  const { db } = makeDb({
    reminders: [reminder({ dueAt: future, notifyBefore: [7] })],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [{ id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 }]
  });
  const { fetchImpl, calls } = makeFetch();
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'no_due_reminders');
  assert.equal(result.sent, 0);
  assert.equal(calls.length, 0);
  subscribe.resetTokenCache();
});

test('runDailyDigest: 模板未配 → template_not_configured，跳过全部门店', async () => {
  const { db } = makeDb({
    reminders: [reminder()],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [{ id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 }]
  });
  const result = await digest.runDailyDigest({ db, config: { ...CFG, reminderDigest: { ...CFG.reminderDigest, templateId: '' } }, now: NOW });
  assert.equal(result.reason, 'template_not_configured');
  assert.equal(result.skipped, 1);
  assert.equal(result.sent, 0);
});

test('runDailyDigest: 两个员工各发一条并扣配额；只统计到期待跟进，未到期不推', async () => {
  subscribe.resetTokenCache();
  const future = new Date(NOW.getTime() + 40 * 24 * 60 * 60 * 1000);
  const { db, state } = makeDb({
    reminders: [
      reminder(),
      reminder({ id: 'rem2', storeId: 's1', type: 'maintenance', plateNumber: '浙B88888', title: '下次保养', dueAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000) }),
      reminder({ id: 'rem3', storeId: 's1', dueAt: future, notifyBefore: [7] })
    ],
    stores: [{ id: 's1', name: '辙见汽修' }],
    employees: [
      { id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 },
      { id: 'e2', storeId: 's1', status: 'active', wechatOpenId: 'openid-2', reminderDigestEnabled: true, reminderDigestQuota: 1 },
      { id: 'e3', storeId: 's1', status: 'active', wechatOpenId: 'openid-3', reminderDigestEnabled: false, reminderDigestQuota: 5 },
      { id: 'e4', storeId: 's1', status: 'active', wechatOpenId: '', reminderDigestEnabled: true, reminderDigestQuota: 5 }
    ]
  });
  const { fetchImpl, calls } = makeFetch();
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.stores, 1);
  assert.equal(result.sent, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.skipped, 1); // e4 未绑微信
  // 1 次 token + 2 次发送
  assert.equal(calls.length, 3);
  const sendCalls = calls.filter((call) => call.url.includes('/message/subscribe/send'));
  assert.equal(sendCalls.length, 2);
  sendCalls.forEach((call) => {
    assert.equal(call.body.template_id, 'TPL_DIGEST');
    assert.equal(call.body.data.car_number1.value, '浙A12345');
    assert.equal(call.body.data.thing2.value, '售后提醒 2 条待跟进');
    assert.match(call.body.data.thing4.value, /过期2天/);
    assert.equal(call.body.data.thing1, undefined);
    assert.equal(call.body.data.time3, undefined);
    assert.match(call.url, /access_token=TOKEN_1/);
  });
  const e1 = state.employees.find((row) => row.id === 'e1');
  const e2 = state.employees.find((row) => row.id === 'e2');
  assert.equal(e1.reminderDigestQuota, 1);
  assert.equal(e2.reminderDigestQuota, 0);
  assert.equal(e1.reminderDigestLastAt.getTime(), NOW.getTime());
  assert.equal(state.employees.find((row) => row.id === 'e3').reminderDigestQuota, 5);
  subscribe.resetTokenCache();
});

test('runDailyDigest: 微信返回 43101 时关掉该员工开关，不影响另一个员工', async () => {
  subscribe.resetTokenCache();
  const { db, state } = makeDb({
    reminders: [reminder()],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [
      { id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 },
      { id: 'e2', storeId: 's1', status: 'active', wechatOpenId: 'openid-2', reminderDigestEnabled: true, reminderDigestQuota: 2 }
    ]
  });
  const { fetchImpl } = makeFetch({
    sends: [
      { errcode: 43101, errmsg: 'user refuse to accept the msg' },
      { errcode: 0, errmsg: 'ok' }
    ]
  });
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: fetchImpl });
  assert.equal(result.failed, 1);
  assert.equal(result.sent, 1);
  const e1 = state.employees.find((row) => row.id === 'e1');
  const e2 = state.employees.find((row) => row.id === 'e2');
  assert.equal(e1.reminderDigestEnabled, false);
  assert.equal(e1.reminderDigestQuota, 2); // 失败不扣配额
  assert.equal(e2.reminderDigestQuota, 1);
  subscribe.resetTokenCache();
});

test('runDailyDigest: 取凭据失败 → ok=false, reason=token_failed，一条都不发', async () => {
  subscribe.resetTokenCache();
  const { db, state } = makeDb({
    reminders: [reminder()],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [{ id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 }]
  });
  const failingFetch = async () => ({ json: async () => ({ errcode: 40013, errmsg: 'invalid appid' }) });
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: failingFetch });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'token_failed');
  assert.equal(result.sent, 0);
  assert.equal(state.employees[0].reminderDigestQuota, 2);
  subscribe.resetTokenCache();
});

test('listReminderRecipients: 同店在职员工，标明自己/老板/绑定/开启/可用状态', async () => {
  const { db } = makeDb({
    employees: [
      { id: 'e1', storeId: 's1', name: '郑龙炜', roles: ['owner'], status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 },
      { id: 'e2', storeId: 's1', name: '老三', roles: ['staff'], status: 'active', wechatOpenId: '', reminderDigestEnabled: false, reminderDigestQuota: 0 },
      { id: 'e3', storeId: 's1', name: '未开启', roles: 'staff', status: 'active', wechatOpenId: 'openid-3', reminderDigestEnabled: false, reminderDigestQuota: 3 },
      { id: 'e4', storeId: 's1', name: '已离职', roles: ['staff'], status: 'disabled', wechatOpenId: 'openid-4', reminderDigestEnabled: true, reminderDigestQuota: 3 },
      { id: 'e9', storeId: 's2', name: '别家', roles: ['owner'], status: 'active', wechatOpenId: 'openid-9', reminderDigestEnabled: true, reminderDigestQuota: 3 }
    ]
  });
  const result = await digest.listReminderRecipients(AUTH, { db });
  assert.deepEqual(result.recipients.map((row) => row.id), ['e1', 'e2', 'e3']);
  assert.equal(result.recipients[0].isSelf, true);
  assert.equal(result.recipients[0].owner, true);
  assert.equal(result.recipients[0].ready, true);
  assert.equal(result.recipients[1].isSelf, false);
  assert.equal(result.recipients[1].wechatBound, false);
  assert.equal(result.recipients[1].ready, false);
  assert.equal(result.recipients[2].wechatBound, true);
  assert.equal(result.recipients[2].digestEnabled, false);
  assert.equal(result.recipients[2].ready, false);
});

test('runDailyDigest: 指定接收人时各收各的，不把别人的提醒推给我', async () => {
  subscribe.resetTokenCache();
  const { db, state } = makeDb({
    reminders: [
      reminder({ id: 'remA', plateNumber: '浙A11111', recipientEmployeeId: 'e1', recipientName: '郑龙炜' }),
      reminder({ id: 'remB', plateNumber: '浙B22222', recipientEmployeeId: 'e2', recipientName: '老三' })
    ],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [
      { id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 },
      { id: 'e2', storeId: 's1', status: 'active', wechatOpenId: 'openid-2', reminderDigestEnabled: true, reminderDigestQuota: 2 }
    ]
  });
  const { fetchImpl, calls } = makeFetch();
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: fetchImpl });
  assert.equal(result.sent, 2);
  const sendCalls = calls.filter((call) => call.url.includes('/message/subscribe/send'));
  assert.equal(sendCalls.length, 2);
  const byOpenid = new Map(sendCalls.map((call) => [call.body.touser, call.body]));
  assert.equal(byOpenid.get('openid-1').data.car_number1.value, '浙A11111');
  assert.equal(byOpenid.get('openid-2').data.car_number1.value, '浙B22222');
  assert.equal(byOpenid.get('openid-1').data.thing2.value, '售后提醒 1 条待跟进');
  assert.equal(byOpenid.get('openid-2').data.thing2.value, '售后提醒 1 条待跟进');
  assert.equal(state.employees.find((row) => row.id === 'e1').reminderDigestQuota, 1);
  assert.equal(state.employees.find((row) => row.id === 'e2').reminderDigestQuota, 1);
  subscribe.resetTokenCache();
});

test('runDailyDigest: 指定接收人未开启提醒/未绑定时不发，也不扩散给其他员工', async () => {
  subscribe.resetTokenCache();
  const { db } = makeDb({
    reminders: [reminder({ recipientEmployeeId: 'e2', recipientName: '老三' })],
    stores: [{ id: 's1', name: '辙见' }],
    employees: [
      { id: 'e1', storeId: 's1', status: 'active', wechatOpenId: 'openid-1', reminderDigestEnabled: true, reminderDigestQuota: 2 },
      { id: 'e2', storeId: 's1', status: 'active', wechatOpenId: '', reminderDigestEnabled: false, reminderDigestQuota: 0 }
    ]
  });
  const { fetchImpl, calls } = makeFetch();
  const result = await digest.runDailyDigest({ db, config: CFG, now: NOW, fetch: fetchImpl });
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  assert.equal(calls.length, 0);
  subscribe.resetTokenCache();
});

test('静态接线：路由、迁移与配置样例均已登记', () => {
  const backend = path.resolve(__dirname, '..');
  const merchant = fs.readFileSync(path.join(backend, 'src/routes/merchant.js'), 'utf8');
  assert.match(merchant, /router\.get\('\/reminders\/digest'/);
  assert.match(merchant, /router\.get\('\/reminders\/recipients'/);
  assert.match(merchant, /router\.post\('\/reminders\/digest\/subscribe'/);
  const ops = fs.readFileSync(path.join(backend, 'src/routes/ops.js'), 'utf8');
  assert.match(ops, /router\.post\('\/reminders\/digest\/run', requireOps/);
  const config = fs.readFileSync(path.join(backend, 'src/config.js'), 'utf8');
  assert.match(config, /reminderDigest/);
  assert.match(config, /WX_REMINDER_TEMPLATE_ID/);
  assert.ok(fs.existsSync(path.join(backend, 'prisma/migrations/20270101130000_reminder_digest_subscription/migration.sql')));
  assert.ok(fs.existsSync(path.join(backend, 'prisma/migrations/20270102230000_reminder_recipient/migration.sql')));
  const schema = fs.readFileSync(path.join(backend, 'prisma/schema.prisma'), 'utf8');
  assert.match(schema, /recipientEmployeeId/);
  assert.match(schema, /recipientName/);
  assert.match(schema, /reminderDigestEnabled/);
  assert.match(schema, /reminderDigestQuota/);
  assert.match(schema, /reminderDigestLastAt/);
  const envExample = fs.readFileSync(path.join(backend, '.env.example'), 'utf8');
  assert.match(envExample, /WX_REMINDER_PAGE/);
});
