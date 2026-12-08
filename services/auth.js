const { request } = require('../utils/request');
const { tokenKeyFor, bindTicketKeyFor, userKeyFor, storeKeyFor } = require('../config/env');
const { normalizeRoles, rolesOf, roleLabel } = require('../constants/permissions');

let loginPromise = null;
let sessionPromise = null;
let appInstance = null;
let sessionGeneration = 0;

function nextSessionGeneration() {
  sessionGeneration += 1;
  const app = currentApp();
  if (app && app.globalData) app.globalData.authGeneration = sessionGeneration;
  return sessionGeneration;
}

function isCurrentGeneration(generation) {
  return generation === sessionGeneration;
}

function currentSessionGeneration() {
  return sessionGeneration;
}

function setAppInstance(app) {
  appInstance = app;
}

function currentApp() {
  if (appInstance) return appInstance;
  try {
    return getApp();
  } catch (error) {
    return null;
  }
}

function tokenKey() {
  const app = currentApp();
  return tokenKeyFor(app.globalData.envName || 'local');
}

function bindTicketKey() {
  const app = currentApp();
  return bindTicketKeyFor(app.globalData.envName || 'local');
}

function isApiMode() {
  const app = currentApp();
  return !!app && app.globalData.env === 'api';
}

function normalizeSessionUser(user) {
  if (!user) return user;
  const roles = rolesOf(user);
  return Object.assign({}, user, {
    role: roles[0] || '',
    roles,
    roleLabel: roleLabel(roles)
  });
}

function saveSession(data, generation) {
  if (generation !== undefined && !isCurrentGeneration(generation)) return data;
  const app = currentApp();
  const user = normalizeSessionUser(data.user);
  wx.setStorageSync(tokenKey(), data.token);
  wx.removeStorageSync(bindTicketKey());
  app.globalData.authMode = 'jwt';
  if (typeof app.setUser === 'function') app.setUser(user);
  else app.globalData.user = user;
  app.setStore(data.store);
  app.globalData.stores = Array.isArray(data.stores) ? data.stores : [];
  app.globalData.authState = 'bound';
  data.user = user;
  return data;
}

function clearSession(generation) {
  if (generation !== undefined && !isCurrentGeneration(generation)) return;
  nextSessionGeneration();
  const app = currentApp();
  wx.removeStorageSync(tokenKey());
  wx.removeStorageSync(bindTicketKey());
  if (app) {
    wx.removeStorageSync(userKeyFor(app.globalData.envName || 'local'));
    wx.removeStorageSync(storeKeyFor(app.globalData.envName || 'local'));
    app.globalData.user = {};
    app.globalData.store = {};
    app.globalData.stores = [];
    app.globalData.authState = 'unauthenticated';
  }
}

function wxLoginCode() {
  return new Promise((resolve, reject) => {
    wx.login({
      success: (result) => result.code
        ? resolve(result.code)
        : reject(new Error('微信未返回登录凭证')),
      fail: () => reject(new Error('微信登录失败，请稍后重试'))
    });
  });
}

async function loginWithWechat(options = {}) {
  if (!isApiMode()) return null;
  if (loginPromise && !options.force) return loginPromise;

  const generation = nextSessionGeneration();
  let promise;
  promise = (async () => {
    const app = currentApp();
    const code = await wxLoginCode();
    const data = await request({
      url: '/merchant/auth/wechat-login',
      method: 'POST',
      data: { code },
      skipAuth: true
    });
    if (!isCurrentGeneration(generation)) return data;
    if (data.bound) {
      saveSession(data, generation);
      return data;
    }
    // unbound 是当前登录代际的有效结果，不再推进编号；
    // 否则启动回调会把正常首登误判为陈旧响应而跳过绑定引导。
    wx.removeStorageSync(tokenKey());
    wx.removeStorageSync(userKeyFor(app.globalData.envName || 'local'));
    wx.removeStorageSync(storeKeyFor(app.globalData.envName || 'local'));
    app.globalData.user = {};
    app.globalData.store = {};
    app.globalData.stores = [];
    app.globalData.authState = 'unbound';
    wx.setStorageSync(bindTicketKey(), data.bindTicket);
    return data;
  })().finally(() => {
    if (loginPromise === promise) loginPromise = null;
  });
  loginPromise = promise;

  return promise;
}

async function restoreSession(options = {}) {
  if (!isApiMode()) return null;
  const token = wx.getStorageSync(tokenKey());
  if (!token || options.force) {
    if (options.force) wx.removeStorageSync(tokenKey());
    return loginWithWechat(options);
  }
  if (sessionPromise && !options.forceRefresh) return sessionPromise;

  const generation = nextSessionGeneration();
  let promise;
  promise = (async () => {
    try {
      const data = await request({ url: '/merchant/auth/session', skipPermissionRefresh: true });
      return saveSession(data, generation);
    } catch (error) {
      if (error.statusCode === 401 && isCurrentGeneration(generation)) return loginWithWechat({ force: true });
      throw error;
    }
  })().finally(() => {
    if (sessionPromise === promise) sessionPromise = null;
  });
  sessionPromise = promise;
  return promise;
}

async function registerStore(payload) {
  if (!isApiMode()) throw new Error('当前不是 API 登录模式');
  const generation = nextSessionGeneration();
  const bindTicket = wx.getStorageSync(bindTicketKey());
  if (!bindTicket) throw new Error('微信登录状态已失效，请重新登录');
  const data = await request({
    url: '/merchant/auth/register-store',
    method: 'POST',
    data: Object.assign({}, payload, { bindTicket }),
    skipAuth: true
  });
  return saveSession(data, generation);
}

async function createStore(payload) {
  if (!isApiMode()) throw new Error('当前不是 API 登录模式');
  const generation = nextSessionGeneration();
  const data = await request({
    url: '/merchant/stores',
    method: 'POST',
    data: payload
  });
  return saveSession(data, generation);
}

async function switchStore(employeeId) {
  if (!isApiMode()) throw new Error('当前不是 API 登录模式');
  const generation = nextSessionGeneration();
  const data = await request({
    url: '/merchant/auth/switch-store',
    method: 'POST',
    data: { employeeId }
  });
  return saveSession(data, generation);
}

async function bindWechat(employeeId, bindCode, options = {}) {
  if (!isApiMode()) throw new Error('当前不是 API 登录模式');
  const app = currentApp();
  const loggedIn = options.loggedIn !== undefined
    ? options.loggedIn
    : app.globalData.authState === 'bound' && !!wx.getStorageSync(tokenKey());
  const bindTicket = wx.getStorageSync(bindTicketKey());
  if (!loggedIn && !bindTicket) throw new Error('微信登录状态已失效，请重新登录');
  const generation = nextSessionGeneration();
  const data = loggedIn
    ? await request({
        url: '/merchant/employees/bind-invite',
        method: 'POST',
        data: { employeeId, bindCode }
      })
    : await request({
        url: '/merchant/auth/bind-wechat',
        method: 'POST',
        data: { bindTicket, employeeId, bindCode },
        skipAuth: true
      });
  return saveSession(data, generation);
}

function handleAuthRequired() {
  const app = currentApp();
  if (!isApiMode()) return;
  clearSession();
  if (app && typeof app.redirectToBinding === 'function') app.redirectToBinding();
}

module.exports = {
  setAppInstance,
  tokenKey,
  bindTicketKey,
  restoreSession,
  loginWithWechat,
  registerStore,
  createStore,
  switchStore,
  bindWechat,
  clearSession,
  handleAuthRequired,
  saveSession,
  currentSessionGeneration,
  isCurrentGeneration
};
