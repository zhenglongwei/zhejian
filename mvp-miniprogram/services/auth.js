const { env } = require('../config/env');

function getAppInstance() {
  try {
    return getApp();
  } catch (error) {
    return null;
  }
}

function storageGet(key) {
  try {
    return wx.getStorageSync(key);
  } catch (error) {
    return '';
  }
}

function storageSet(key, value) {
  try {
    wx.setStorageSync(key, value);
  } catch (error) {
    // ignore storage failure
  }
}

function storageRemove(key) {
  try {
    wx.removeStorageSync(key);
  } catch (error) {
    // ignore storage failure
  }
}

function rawRequest(path, options = {}) {
  const app = getAppInstance();
  const apiBase = (app && app.globalData.apiBase) || env.apiBase;
  const token = storageGet(env.tokenKey);
  const header = Object.assign({ 'Content-Type': 'application/json' }, options.header || {});
  if (!options.skipAuth && token) header.Authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${apiBase}${path}`,
      method: options.method || 'GET',
      data: options.data || {},
      header,
      timeout: options.timeout || 30000,
      success(res) {
        const body = res.data || {};
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (body && body.code === 0 && Object.prototype.hasOwnProperty.call(body, 'data')) {
            resolve(body.data);
          } else {
            resolve(body);
          }
          return;
        }
        const data = body && body.data;
        const error = new Error((body && (body.message || (body.error && body.error.message))) || '请求失败，请稍后重试');
        error.statusCode = res.statusCode;
        error.code = body && (body.code || (body.error && body.error.code));
        error.data = data;
        reject(error);
      },
      fail() {
        const error = new Error('网络连接异常，请稍后重试');
        error.statusCode = 0;
        reject(error);
      }
    });
  });
}

function saveSession(data) {
  if (!data || !data.token) return data;
  storageSet(env.tokenKey, data.token);
  if (data.user) storageSet(env.userKey, data.user);
  if (data.store) storageSet(env.storeKey, data.store);
  const app = getAppInstance();
  if (app) {
    app.globalData.token = data.token;
    app.globalData.user = data.user || null;
    app.globalData.store = data.store || null;
    app.globalData.bound = true;
  }
  return data;
}

function updateCachedStore(store) {
  if (!store || typeof store !== 'object') return;
  storageSet(env.storeKey, store);
  const app = getAppInstance();
  if (app) {
    app.globalData.store = Object.assign({}, app.globalData.store || {}, store);
  }
}

function clearSession() {
  storageRemove(env.tokenKey);
  storageRemove(env.userKey);
  storageRemove(env.storeKey);
  const app = getAppInstance();
  if (app) {
    app.globalData.token = '';
    app.globalData.user = null;
    app.globalData.store = null;
    app.globalData.bound = false;
  }
}

function wechatCode() {
  return new Promise((resolve, reject) => {
    wx.login({
      success(res) {
        if (res.code) resolve(res.code);
        else reject(new Error('微信登录失败，请重试'));
      },
      fail() {
        reject(new Error('微信登录失败，请重试'));
      }
    });
  });
}

async function loginWithWechat() {
  const code = await wechatCode();
  const data = await rawRequest('/merchant/auth/wechat-login', {
    method: 'POST',
    data: { code },
    skipAuth: true
  });
  if (data && data.bindTicket) storageSet(env.bindTicketKey, data.bindTicket);
  if (data && data.bound) return saveSession(data);
  const app = getAppInstance();
  if (app) app.globalData.bound = false;
  return data || { bound: false };
}

async function restoreSession() {
  const app = getAppInstance();
  const token = storageGet(env.tokenKey);
  if (!token) return false;
  try {
    const data = await rawRequest('/merchant/auth/session');
    if (data && data.token) saveSession(data);
    else {
      if (app) {
        app.globalData.token = token;
        app.globalData.user = storageGet(env.userKey) || null;
        app.globalData.store = storageGet(env.storeKey) || null;
        app.globalData.bound = true;
      }
    }
    return true;
  } catch (error) {
    if (error.statusCode === 401 || error.statusCode === 403) clearSession();
    else throw error;
    return false;
  }
}

async function bootstrap(app) {
  app.globalData.apiBase = env.apiBase;
  app.globalData.token = storageGet(env.tokenKey) || '';
  app.globalData.user = storageGet(env.userKey) || null;
  app.globalData.store = storageGet(env.storeKey) || null;
  app.globalData.bound = false;
  const restored = await restoreSession();
  if (!restored) {
    const result = await loginWithWechat();
    if (result && result.bound) return { bound: true };
  }
  return { bound: !!app.globalData.bound };
}

async function registerStore(payload) {
  const bindTicket = storageGet(env.bindTicketKey) || '';
  const data = await rawRequest('/merchant/auth/register-store', {
    method: 'POST',
    data: Object.assign({}, payload, { bindTicket }),
    skipAuth: true
  });
  return saveSession(data);
}

async function bindEmployee(employeeId, bindCode) {
  const token = storageGet(env.tokenKey);
  const bindTicket = storageGet(env.bindTicketKey) || '';
  const data = token
    ? await rawRequest('/merchant/employees/bind-invite', {
      method: 'POST',
      data: { employeeId, bindCode }
    })
    : await rawRequest('/merchant/auth/bind-wechat', {
      method: 'POST',
      data: { bindTicket, employeeId, bindCode },
      skipAuth: true
    });
  return saveSession(data);
}

module.exports = {
  rawRequest,
  bootstrap,
  loginWithWechat,
  restoreSession,
  clearSession,
  registerStore,
  bindEmployee,
  saveSession,
  updateCachedStore
};
