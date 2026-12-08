const test = require('node:test');
const assert = require('node:assert/strict');

function storageMock() {
  const data = new Map();
  return {
    getStorageSync(key) { return data.get(key) || ''; },
    setStorageSync(key, value) { data.set(key, value); },
    removeStorageSync(key) { data.delete(key); }
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function loadApp() {
  const storage = storageMock();
  const pending = [];
  const relaunches = [];
  global.wx = {
    ...storage,
    getAccountInfoSync() { return { miniProgram: { envVersion: 'develop' } }; },
    getSystemInfoSync() { return { platform: 'devtools' }; },
    getLaunchOptionsSync() { return { query: { env: 'staging' } }; },
    login(options) { options.success({ code: 'valid-test-code' }); },
    request(options) { pending.push(options); },
    showModal() {},
    reLaunch(options) { relaunches.push(options.url); }
  };
  let definition;
  global.App = (config) => { definition = config; };
  global.getApp = () => definition;

  const appPath = require.resolve('../../app');
  const authPath = require.resolve('../../services/auth');
  const requestPath = require.resolve('../../utils/request');
  delete require.cache[appPath];
  delete require.cache[authPath];
  delete require.cache[requestPath];
  const auth = require(authPath);
  require(appPath);
  const app = definition;
  let redirects = 0;
  app.redirectToBinding = () => { redirects += 1; };
  return { storage, pending, app, auth, redirects: () => redirects, relaunches };
}

function respond(options, data, statusCode = 200) {
  options.success({ statusCode, data: { code: statusCode === 200 ? 0 : 'ERROR', data } });
}

test('普通首次启动微信返回 unbound 时仍自动进入绑定页', async () => {
  const harness = loadApp();
  harness.app.onLaunch({ query: { env: 'staging' } });
  await tick();
  await tick();
  assert.equal(harness.pending.length, 1);
  respond(harness.pending[0], { bound: false, bindTicket: 'first-ticket' });
  await harness.app.globalData.authReady;
  assert.equal(harness.app.globalData.authState, 'unbound');
  assert.equal(harness.redirects(), 1);
});

test('启动登录的迟到 unbound 不把新一代 bound 会话改成未绑定或跳绑定页', async () => {
  const harness = loadApp();
  const { storage, pending, app, auth } = harness;
  app.onLaunch({ query: { env: 'staging' } });
  await tick();
  await tick();
  assert.equal(pending.length, 1, '启动登录 A 应已发出');
  const startupReady = app.globalData.authReady;

  const newLogin = auth.loginWithWechat({ force: true });
  await tick();
  await tick();
  assert.equal(pending.length, 2, '强制登录 B 应已发出');
  respond(pending[1], {
    bound: true, token: 'token_b',
    user: { id: 'u_b', name: 'B老板', roles: ['owner'] },
    store: { id: 's_b', name: 'B店' },
    stores: []
  });
  await newLogin;
  assert.equal(app.globalData.authState, 'bound');

  respond(pending[0], { bound: false, bindTicket: 'old-ticket' });
  await startupReady;
  assert.equal(app.globalData.authState, 'bound');
  assert.equal(app.globalData.store.id, 's_b');
  assert.equal(storage.getStorageSync('zj:token:staging'), 'token_b');
  assert.equal(harness.redirects(), 0);
});

test('同代际会话 401 后重登 unbound 仍由当前启动流程处理绑定引导', async () => {
  const harness = loadApp();
  const { pending, app } = harness;
  harness.storage.setStorageSync('zj:token:staging', 'expired-token');
  app.onLaunch({ query: { env: 'staging' } });
  await tick();
  await tick();
  assert.equal(pending.length, 1, '应先请求 session');
  respond(pending[0], { message: 'unauthorized' }, 401);
  await tick();
  await tick();
  assert.equal(pending.length, 2, '401 后应发起微信登录');
  respond(pending[1], { bound: false, bindTicket: 'relogin-ticket' });
  await app.globalData.authReady;
  assert.equal(app.globalData.authState, 'unbound');
  assert.equal(harness.redirects(), 1);
});
