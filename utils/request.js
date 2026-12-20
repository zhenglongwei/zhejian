const { tokenKeyFor } = require('../config/env');
const { removeTempFile } = require('./temp-files');

let appInstance = null;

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

function httpError(body, statusCode, fallbackMessage) {
  const status = Number(statusCode) || 0;
  let message = body.message || fallbackMessage || '网络请求失败';
  if (status === 403) message = '当前角色无此操作权限';
  const error = new Error(message);
  error.statusCode = status;
  error.code = body.code || (status === 403 ? 'FORBIDDEN' : undefined);
  error.data = body.data;
  error.requestId = body.request_id;
  return error;
}

function rawRequest(options) {
  const app = currentApp();
  const config = options || {};
  if (!app) {
    const error = new Error('小程序尚未初始化，请稍后重试');
    error.statusCode = 0;
    error.code = 'APP_NOT_READY';
    return Promise.reject(error);
  }
  if (app.globalData.environmentBlocked) {
    const error = new Error(app.globalData.authError || '当前环境暂不可用');
    error.statusCode = 0;
    error.code = 'ENVIRONMENT_BLOCKED';
    return Promise.reject(error);
  }
  const tokenKey = tokenKeyFor(app.globalData.envName || 'local');
  config._authToken = app.globalData.authMode === 'jwt' ? wx.getStorageSync(tokenKey) : '';
  config._authGeneration = app.globalData.authGeneration || 0;
  return new Promise((resolve, reject) => {
    wx.request({
      url: app.globalData.apiBase + config.url,
      method: config.method || 'GET',
      data: config.data || {},
      timeout: config.timeout || 15000,
      header: Object.assign(
        {
          'Content-Type': 'application/json'
        },
        (() => {
          if (app.globalData.env !== 'api' || config.skipAuth) return {};
          const token = app.globalData.authMode === 'mock' ? '' : wx.getStorageSync(tokenKey);
          if (token) return { Authorization: 'Bearer ' + token };
          if (app.globalData.authMode === 'mock') {
            return {
              'x-store-id': app.globalData.store.id,
              'x-employee-id': app.globalData.user.id
            };
          }
          return {};
        })(),
        config.header || {}
      ),
      success(res) {
        const body = res.data || {};
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body.code === 0 && Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body);
        } else {
          reject(httpError(body, res.statusCode, '网络请求失败'));
        }
      },
      fail(error) {
        const networkError = new Error('网络连接异常，请检查网络后重试');
        networkError.cause = error;
        networkError.statusCode = 0;
        reject(networkError);
      }
    });
  });
}

let unauthorizedHandler = null;
let reloginPromise = null;
let forbiddenHandler = null;
let permissionRefreshPromise = null;

function setUnauthorizedHandler(handler) {
  unauthorizedHandler = handler;
}

function setForbiddenHandler(handler) {
  forbiddenHandler = handler;
}

function notifyForbidden(error) {
  const app = currentApp();
  if (!app || app.globalData.authMode !== 'jwt' || !forbiddenHandler) return null;
  if (!permissionRefreshPromise) {
    permissionRefreshPromise = Promise.resolve(forbiddenHandler(error))
      .finally(() => { permissionRefreshPromise = null; });
  }
  return permissionRefreshPromise;
}

function notifyUnauthorized(error) {
  const app = currentApp();
  if (!app || app.globalData.authMode !== 'jwt') return null;
  if (!unauthorizedHandler) return null;
  if (!reloginPromise) {
    reloginPromise = Promise.resolve(unauthorizedHandler(error))
      .finally(() => { reloginPromise = null; });
  }
  return reloginPromise;
}

function isStaleAuthRequest(config) {
  const app = currentApp();
  if (!app || app.globalData.authMode !== 'jwt') return false;
  if (config._authGeneration !== undefined
    && (app.globalData.authGeneration || 0) !== config._authGeneration) return true;
  if (!config._authToken) return false;
  const currentToken = wx.getStorageSync(tokenKeyFor(app.globalData.envName || 'local'));
  return currentToken !== config._authToken;
}

async function recoverRequestError(error, config) {
  if (isStaleAuthRequest(config)) throw error;
  if (error.statusCode === 403 && !config.skipAuth && !config.skipPermissionRefresh) {
    const refreshed = notifyForbidden(error);
    if (refreshed) await refreshed.catch(() => null);
  }
  if (error.statusCode === 401 && !config.skipAuth && !config._retried) {
    const session = notifyUnauthorized(error);
    if (session) {
      await session;
      const method = String(config.method || 'GET').toUpperCase();
      const safeToReplay = !config._isUpload
        && (method === 'GET' || method === 'HEAD' || config.allowAuthRetry === true);
      // 写请求与上传不自动重放，由用户确认后主动重试，避免重复写入。
      if (safeToReplay) return true;
    }
  }
  throw error;
}

async function request(options) {
  const config = options || {};
  const app = currentApp();
  if (app && app.globalData.environmentBlocked) {
    const error = new Error(app.globalData.authError || '当前环境暂不可用');
    error.statusCode = 0;
    error.code = 'ENVIRONMENT_BLOCKED';
    throw error;
  }
  if (!config.skipAuth && app && app.globalData.authMode === 'jwt'
    && !wx.getStorageSync(tokenKeyFor(app.globalData.envName || 'local')) && app.globalData.authReady) {
    await app.globalData.authReady;
    if (!wx.getStorageSync(tokenKeyFor(app.globalData.envName || 'local'))) {
      const error = new Error(app.globalData.authError || '请先完成门店员工绑定');
      error.statusCode = 401;
      error.code = app.globalData.authState === 'unbound' ? 'MERCHANT_UNBOUND' : 'MERCHANT_LOGIN_REQUIRED';
      throw error;
    }
  }
  try {
    return await rawRequest(config);
  } catch (error) {
    const shouldRetry = await recoverRequestError(error, config);
    if (shouldRetry) return rawRequest(Object.assign({}, config, { _retried: true }));
    throw error;
  }
}

function upload(options) {
  const app = currentApp();
  const config = options || {};
  if (!app) return Promise.reject(new Error('小程序尚未初始化，请稍后重试'));
  if (app.globalData.environmentBlocked) {
    return Promise.reject(new Error(app.globalData.authError || '当前环境暂不可用'));
  }
  const tokenKey = tokenKeyFor(app.globalData.envName || 'local');
  config._authToken = app.globalData.authMode === 'jwt' ? wx.getStorageSync(tokenKey) : '';
  config._authGeneration = app.globalData.authGeneration || 0;
  return new Promise((resolve, reject) => {
    const failWith = (error) => {
      // 上传只做会话恢复，不自动重放，避免重复照片/识别写入。
      recoverRequestError(error, Object.assign({}, config, { _isUpload: true }))
        .then(() => reject(error))
        .catch((recoveryError) => reject(recoveryError));
    };
    const token = app.globalData.authMode === 'mock' ? '' : wx.getStorageSync(tokenKey);
    const header = app.globalData.env === 'api'
      ? (token
          ? { Authorization: 'Bearer ' + token }
          : (app.globalData.authMode === 'mock'
              ? {
                  'x-store-id': app.globalData.store.id,
                  'x-employee-id': app.globalData.user.id
                }
              : {}))
      : {};

    wx.uploadFile({
      url: app.globalData.apiBase + config.url,
      filePath: config.filePath,
      name: 'image',
      formData: config.formData || {},
      timeout: config.timeout || 30000,
      header,
      success(res) {
        let body = {};
        try {
          body = JSON.parse(res.data || '{}');
        } catch (error) {
          failWith(new Error('识别服务返回异常'));
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const data = body.code === 0 && Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body;
          // 上传成功后页面与草稿只保留服务端地址，本地临时文件不再被引用：顺手删掉，避免存储被撑爆。
          // 失败 / 中断时文件要留着，页面还要重试上传，所以只在成功分支清理。
          removeTempFile(config.filePath);
          resolve(data);
          return;
        }
        failWith(httpError(body, res.statusCode, '识别失败，请手工填写'));
      },
      fail() {
        failWith(new Error('网络连接异常，请稍后重试或手工填写'));
      }
    });
  });
}

module.exports = {
  request,
  upload,
  rawRequest,
  setAppInstance,
  setUnauthorizedHandler,
  setForbiddenHandler
};
