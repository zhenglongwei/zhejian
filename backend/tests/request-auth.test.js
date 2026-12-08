const test = require('node:test');
const assert = require('node:assert/strict');

const requestPath = require.resolve('../../utils/request');
const TOKEN_KEY = 'zj:token:staging';

function loadRequest(statuses) {
  const storage = new Map([[TOKEN_KEY, 'valid-token']]);
  const calls = [];
  let unauthorizedCount = 0;
  let forbiddenCount = 0;
  global.wx = {
    getStorageSync(key) { return storage.get(key) || ''; },
    setStorageSync(key, value) { storage.set(key, value); },
    removeStorageSync(key) { storage.delete(key); },
    request(options) {
      const index = calls.length;
      calls.push(options);
      const status = statuses[Math.min(index, statuses.length - 1)];
      if (status === 'pending') return;
      options.success({
        statusCode: status,
        data: status >= 400
          ? { code: status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED', message: 'request failed' }
          : { code: 0, data: { ok: true } }
      });
    },
    uploadFile(options) {
      const index = calls.length;
      calls.push(options);
      const status = statuses[Math.min(index, statuses.length - 1)];
      options.success({
        statusCode: status,
        data: JSON.stringify(status >= 400
          ? { code: status === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED', message: 'upload failed' }
          : { code: 0, data: { ok: true } })
      });
    }
  };
  delete require.cache[requestPath];
  const request = require(requestPath);
  const app = {
    globalData: {
      env: 'api',
      envName: 'staging',
      apiBase: 'https://example.test/api/v1',
      authMode: 'jwt',
      environmentBlocked: false,
      authGeneration: 0,
      authReady: Promise.resolve()
    }
  };
  request.setAppInstance(app);
  request.setForbiddenHandler(async () => { forbiddenCount += 1; return { refreshed: true }; });
  request.setUnauthorizedHandler(async () => {
    unauthorizedCount += 1;
    storage.set(TOKEN_KEY, 'renewed-token');
    return { bound: true };
  });
  return {
    request: request.request,
    upload: request.upload,
    calls,
    storage,
    app,
    counts: () => ({ unauthorizedCount, forbiddenCount })
  };
}

test('403 只刷新会话权限，不重放请求、不清除 token', async () => {
  const harness = loadRequest([403]);
  await assert.rejects(
    harness.request({ url: '/merchant/orders/o1/settlement', method: 'POST' }),
    (error) => error.statusCode === 403 && error.code === 'FORBIDDEN'
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.counts().forbiddenCount, 1);
  assert.equal(harness.counts().unauthorizedCount, 0);
  assert.equal(harness.storage.get(TOKEN_KEY), 'valid-token');
});

test('内部会话刷新请求的 403 不再触发权限刷新，避免等待自身', async () => {
  const harness = loadRequest([403]);
  await assert.rejects(
    harness.request({ url: '/merchant/auth/session', skipPermissionRefresh: true }),
    (error) => error.statusCode === 403
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.counts().forbiddenCount, 0);
});

test('401 重新登录后仅重试一次，登录请求自身不触发重登', async () => {
  const harness = loadRequest([401, 200]);
  const result = await harness.request({ url: '/merchant/orders' });
  assert.deepEqual(result, { ok: true });
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.counts().unauthorizedCount, 1);
  assert.equal(harness.calls[1].header.Authorization, 'Bearer renewed-token');

  const postHarness = loadRequest([401, 200]);
  await assert.rejects(
    postHarness.request({ url: '/merchant/orders/o1/settlement', method: 'POST' }),
    (error) => error.statusCode === 401
  );
  assert.equal(postHarness.calls.length, 1, '非幂等 POST 不得自动重放');
  assert.equal(postHarness.counts().unauthorizedCount, 1);

  const loginHarness = loadRequest([401]);
  await assert.rejects(
    loginHarness.request({ url: '/merchant/auth/wechat-login', skipAuth: true }),
    (error) => error.statusCode === 401
  );
  assert.equal(loginHarness.calls.length, 1);
  assert.equal(loginHarness.counts().unauthorizedCount, 0);
});

test('切换门店后，旧 token 的迟到 401 不清掉新会话或触发重新登录', async () => {
  const harness = loadRequest([401]);
  const pending = harness.request({ url: '/merchant/orders' });
  harness.storage.set(TOKEN_KEY, 'new-store-token');
  await assert.rejects(pending, (error) => error.statusCode === 401);
  assert.equal(harness.counts().unauthorizedCount, 0);
  assert.equal(harness.storage.get(TOKEN_KEY), 'new-store-token');
});

test('token 尚未轮换时，新登录代际开始后的旧 401 不再触发登录', async () => {
  const harness = loadRequest(['pending']);
  const pending = harness.request({ url: '/merchant/orders' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.calls.length, 1);
  harness.app.globalData.authGeneration += 1;
  harness.calls[0].success({
    statusCode: 401,
    data: { code: 'UNAUTHORIZED', message: 'request failed' }
  });
  await assert.rejects(pending, (error) => error.statusCode === 401);
  assert.equal(harness.counts().unauthorizedCount, 0);
});

test('上传 401/403 恢复会话但不重放 uploadFile', async () => {
  const forbidden = loadRequest([403]);
  await assert.rejects(
    forbidden.upload({ url: '/merchant/uploads/images', filePath: 'test.jpg' }),
    (error) => error.statusCode === 403
  );
  assert.equal(forbidden.calls.length, 1);
  assert.equal(forbidden.counts().forbiddenCount, 1);
  assert.equal(forbidden.storage.get(TOKEN_KEY), 'valid-token');

  const unauthorized = loadRequest([401, 200]);
  await assert.rejects(
    unauthorized.upload({ url: '/merchant/uploads/images', filePath: 'test.jpg' }),
    (error) => error.statusCode === 401
  );
  assert.equal(unauthorized.calls.length, 1, '上传不得自动重放');
  assert.equal(unauthorized.counts().unauthorizedCount, 1);
});
