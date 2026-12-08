const test = require('node:test');
const assert = require('node:assert/strict');

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getStorageSync(key) { return data.get(key) || ''; },
    setStorageSync(key, value) { data.set(key, value); },
    removeStorageSync(key) { data.delete(key); },
    has(key) { return data.has(key); }
  };
}

function loadAuth(storage, responseData) {
  global.wx = {
    ...storage,
    login(options) { options.success({ code: 'valid-test-code' }); },
    request(options) {
      options.success({ statusCode: 200, data: { code: 0, data: responseData } });
    }
  };
  const requestPath = require.resolve('../../utils/request');
  const authPath = require.resolve('../../services/auth');
  delete require.cache[requestPath];
  delete require.cache[authPath];
  const request = require(requestPath);
  const auth = require(authPath);
  const app = {
    globalData: {
      env: 'api', envName: 'staging', apiBase: 'https://example.test/api/v1',
      authMode: 'jwt', authState: 'bound', environmentBlocked: false
    },
    setUser(user) { this.globalData.user = user; },
    setStore(store) { this.globalData.store = store; }
  };
  request.setAppInstance(app);
  auth.setAppInstance(app);
  return { auth, app };
}

test('微信返回未绑定时清除旧 token、员工、门店和门店列表缓存', async () => {
  const storage = createStorage({
    'zj:token:staging': 'old-token',
    'zj:user:staging': { id: 'u_old' },
    'zj:store:staging': { id: 's_old' }
  });
  const { auth, app } = loadAuth(storage, { bound: false, bindTicket: 'bind-ticket' });
  app.globalData.user = { id: 'u_old' };
  app.globalData.store = { id: 's_old' };
  app.globalData.stores = [{ employeeId: 'u_old', store: { id: 's_old' } }];

  const result = await auth.loginWithWechat({ force: true });
  assert.equal(result.bound, false);
  assert.equal(storage.has('zj:token:staging'), false);
  assert.equal(storage.has('zj:user:staging'), false);
  assert.equal(storage.has('zj:store:staging'), false);
  assert.deepEqual(app.globalData.user, {});
  assert.deepEqual(app.globalData.store, {});
  assert.deepEqual(app.globalData.stores, []);
  assert.equal(app.globalData.authState, 'unbound');
});

function deferredLoginHarness(storage) {
  const pending = [];
  global.wx = {
    ...storage,
    login(options) { options.success({ code: 'valid-test-code' }); },
    request(options) {
      pending.push(options);
    }
  };
  const requestPath = require.resolve('../../utils/request');
  const authPath = require.resolve('../../services/auth');
  delete require.cache[requestPath];
  delete require.cache[authPath];
  const request = require(requestPath);
  const auth = require(authPath);
  const app = {
    globalData: {
      env: 'api', envName: 'staging', apiBase: 'https://example.test/api/v1',
      authMode: 'jwt', authState: 'logging-in', environmentBlocked: false
    },
    setUser(user) {
      this.globalData.user = user;
      wx.setStorageSync('zj:user:staging', user);
    },
    setStore(store) {
      this.globalData.store = store;
      wx.setStorageSync('zj:store:staging', store);
    }
  };
  request.setAppInstance(app);
  auth.setAppInstance(app);
  const respond = (index, data) => {
    pending[index].success({ statusCode: 200, data: { code: 0, data } });
  };
  return { auth, app, respond, pending };
}

function boundSession(employeeId, storeId, token) {
  return {
    bound: true, token,
    user: { id: employeeId, name: employeeId, roles: ['owner'] },
    store: { id: storeId, name: storeId },
    stores: [{ employeeId, roles: ['owner'], store: { id: storeId, name: storeId } }]
  };
}

test('旧 unbound 登录晚于新门店响应返回时，不得清除新会话', async () => {
  const storage = createStorage();
  const { auth, app, respond } = deferredLoginHarness(storage);
  const oldLogin = auth.loginWithWechat({ force: true });
  const newLogin = auth.loginWithWechat({ force: true });
  await Promise.resolve();
  await Promise.resolve();
  respond(1, boundSession('u_b', 's_b', 'token_b'));
  await newLogin;
  respond(0, { bound: false, bindTicket: 'old-ticket' });
  await oldLogin;

  assert.equal(app.globalData.user.id, 'u_b');
  assert.equal(app.globalData.store.id, 's_b');
  assert.equal(app.globalData.stores.length, 1);
  assert.equal(storage.getStorageSync('zj:token:staging'), 'token_b');
  assert.equal(storage.has('zj:store:staging'), true);
});

test('旧 bound 登录晚于新登录返回时，不得覆盖新身份', async () => {
  const storage = createStorage();
  const { auth, app, respond } = deferredLoginHarness(storage);
  const oldLogin = auth.loginWithWechat({ force: true });
  const newLogin = auth.loginWithWechat({ force: true });
  await Promise.resolve();
  await Promise.resolve();
  respond(1, boundSession('u_b', 's_b', 'token_b'));
  await newLogin;
  respond(0, boundSession('u_a', 's_a', 'token_a'));
  await oldLogin;

  assert.equal(app.globalData.user.id, 'u_b');
  assert.equal(app.globalData.store.id, 's_b');
  assert.equal(storage.getStorageSync('zj:token:staging'), 'token_b');
});

test('A 店认证延迟响应在切换 B 店后返回，不更新页面或 B 店认证摘要', async () => {
  const storage = createStorage();
  global.wx = { ...storage, showToast() {}, showModal() {}, showLoading() {}, hideLoading() {} };
  global.getApp = () => app;
  let page;
  global.Page = (config) => { page = config; };
  const pagePath = require.resolve('../../pages/certification/index');
  const apiPath = require('../../services/api');
  delete require.cache[pagePath];
  require(pagePath);

  const app = {
    globalData: {
      user: { id: 'u_a' }, store: { id: 's_a', certificationStatus: 'none' }, stores: [],
      setStore(store) { this.globalData.store = store; }
    }
  };
  page.data = JSON.parse(JSON.stringify(page.data));
  page.setData = function setData(patch) {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) target = target[parts[i]];
      target[parts[parts.length - 1]] = value;
    }
  };

  let resolveRequest;
  apiPath.getCertification = () => new Promise((resolve) => { resolveRequest = resolve; });
  const pending = page.load();
  app.globalData.user = { id: 'u_b' };
  app.globalData.store = { id: 's_b', certificationStatus: 'none' };
  resolveRequest({
    certification: {
      status: 'approved', rejectReason: '', images: {}, licenseName: '', legalPerson: '',
      idName: '', creditCode: '', ocrConfidence: 0.99
    }
  });
  await pending;
  assert.equal(app.globalData.store.id, 's_b');
  assert.equal(app.globalData.store.certificationStatus, 'none');
  assert.equal(page.data.certification, null);
});
