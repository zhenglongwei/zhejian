const test = require('node:test');
const assert = require('node:assert/strict');

function createStorage() {
  const data = new Map();
  return {
    getStorageSync(key) { return data.get(key) || ''; },
    setStorageSync(key, value) { data.set(key, value); },
    removeStorageSync(key) { data.delete(key); }
  };
}

test('onLaunch 期间 getApp 不可用时，显式 App 实例仍可完成微信登录', async () => {
  const storage = createStorage();
  let requestUrl = '';
  global.getApp = () => undefined;
  global.wx = {
    ...storage,
    login(options) {
      options.success({ code: 'valid-test-code' });
    },
    request(options) {
      requestUrl = options.url;
      options.success({
        statusCode: 200,
        data: {
          code: 0,
          data: {
            bound: true,
            token: 'test-token',
            user: { id: 'u_001', name: '陈师傅' },
            store: { id: 's_001', name: '测试门店' }
          }
        }
      });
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
      env: 'api',
      envName: 'staging',
      apiBase: 'https://example.test/api/v1',
      authMode: 'jwt',
      authState: 'logging-in'
    },
    setUser(user) { this.globalData.user = user; },
    setStore(store) { this.globalData.store = store; }
  };
  request.setAppInstance(app);
  auth.setAppInstance(app);

  const session = await auth.restoreSession();
  assert.match(requestUrl, /\/merchant\/auth\/wechat-login$/);
  assert.equal(session.bound, true);
  assert.equal(storage.getStorageSync('zj:token:staging'), 'test-token');
  assert.equal(app.globalData.authState, 'bound');
});
