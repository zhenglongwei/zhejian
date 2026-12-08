const test = require('node:test');
const assert = require('node:assert/strict');
const env = require('../../config/env');

const devtools = { envVersion: 'develop', platform: 'devtools' };
const android = { envVersion: 'develop', platform: 'android' };

test('local 指向本机 API 和 mock 身份', () => {
  const result = env.resolveEnvironment(devtools, 'local');
  assert.equal(result.name, 'local');
  assert.equal(result.apiBase, 'http://127.0.0.1:3000/api/v1');
  assert.equal(result.authMode, 'mock');
  assert.equal(result.blocked, false);
});

test('staging 指向 M0 HTTPS API 和微信 JWT', () => {
  const result = env.resolveEnvironment(devtools, 'staging');
  assert.equal(result.name, 'staging');
  assert.equal(result.apiBase, 'https://staging.zhejian.simplewin.cn/m0-api/api/v1');
  assert.equal(result.authMode, 'jwt');
  assert.equal(result.blocked, false);
});

test('真机选择 local 时自动改用 staging，避免访问手机自身 localhost', () => {
  const result = env.resolveEnvironment(android, 'local');
  assert.equal(result.name, 'staging');
  assert.equal(result.requestedEnv, 'local');
  assert.equal(result.authMode, 'jwt');
  assert.match(result.notice, /自动切换到预发/);
});

test('正式版选择非生产环境会被阻断，不会写入预发库', () => {
  const result = env.resolveEnvironment({ envVersion: 'release', platform: 'android' }, 'staging');
  assert.equal(result.blocked, true);
  assert.equal(result.authMode, 'unconfigured');
  assert.match(result.blockedReason, /ACTIVE_ENV/);
});

test('生产环境保留正式域名，但后端未发布前阻止请求', () => {
  const result = env.resolveEnvironment(devtools, 'production');
  assert.equal(result.apiBase, 'https://zhejian.simplewin.cn/api/v1');
  assert.equal(result.blocked, true);
  assert.match(result.blockedReason, /尚未发布/);
});

test('非法环境名直接报错，不静默回退到其他数据库', () => {
  assert.throws(() => env.resolveEnvironment(devtools, 'prod'), /未知环境/);
});

test('不同环境的登录态和员工缓存键相互隔离', () => {
  assert.notEqual(env.tokenKeyFor('local'), env.tokenKeyFor('staging'));
  assert.notEqual(env.bindTicketKeyFor('staging'), env.bindTicketKeyFor('production'));
  assert.match(env.userKeyFor('production'), /production/);
});
