const { env } = require('../config/env');
const auth = require('./auth');

function getAppInstance() {
  try {
    return getApp();
  } catch (error) {
    return null;
  }
}

function token() {
  try {
    return wx.getStorageSync(env.tokenKey) || '';
  } catch (error) {
    return '';
  }
}

function apiBase() {
  const app = getAppInstance();
  return (app && app.globalData.apiBase) || env.apiBase;
}

function request(path, options = {}) {
  const header = Object.assign({ 'Content-Type': 'application/json' }, options.header || {});
  if (token()) header.Authorization = `Bearer ${token()}`;
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${apiBase()}${path}`,
      method: options.method || 'GET',
      data: options.data || {},
      header,
      timeout: options.timeout || 30000,
      success(res) {
        const body = res.data || {};
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (body && body.code === 0 && Object.prototype.hasOwnProperty.call(body, 'data')) resolve(body.data);
          else resolve(body);
          return;
        }
        if (res.statusCode === 401) {
          auth.clearSession();
          auth.loginWithWechat()
            .then((result) => {
              wx.reLaunch({ url: result && result.bound ? '/pages/index/index' : '/pages/bind/index' });
            })
            .catch(() => {
              try { wx.reLaunch({ url: '/pages/bind/index' }); } catch (error) { /* ignore */ }
            });
        }
        const error = new Error((body && (body.message || (body.error && body.error.message))) || '请求失败，请稍后重试');
        error.statusCode = res.statusCode;
        error.code = body && (body.code || (body.error && body.error.code));
        error.data = body && body.data;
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

function uploadFile(path, filePath, formData, timeout, failMessage, fileField = 'image') {
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: `${apiBase()}${path}`,
      filePath,
      name: fileField,
      formData: formData || {},
      header: token() ? { Authorization: `Bearer ${token()}` } : {},
      timeout: timeout || 60000,
      success(res) {
        let body = {};
        try {
          body = JSON.parse(res.data || '{}');
        } catch (error) {
          reject(new Error('服务返回异常'));
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const data = body && body.code === 0 && Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body;
          resolve(data);
          return;
        }
        const error = new Error((body && (body.message || (body.error && body.error.message))) || failMessage || '操作失败，请重试');
        error.statusCode = res.statusCode;
        error.code = body && (body.code || (body.error && body.error.code));
        reject(error);
      },
      fail() {
        reject(new Error(failMessage || '操作失败，请检查网络后重试'));
      }
    });
  });
}

function uploadImage(filePath) {
  return uploadFile('/merchant/uploads/images', filePath, { method: 'general' }, 60000, '图片上传失败，请检查网络后重试');
}

function uploadStoreImage(filePath) {
  return uploadFile('/merchant/uploads/images', filePath, { method: 'mvp_store' }, 60000, '图片上传失败，请检查网络后重试');
}

function recognizeVehicleImage(filePath, type, fields) {
  const formData = { type };
  if (Array.isArray(fields) && fields.length) formData.fields = fields.join(',');
  return uploadFile('/merchant/vehicle/ocr', filePath, formData, 60000, '识别失败，请手工填写');
}

function getStore() {
  return request('/merchant/store', {
    method: 'GET',
    timeout: 20000
  });
}

function updateStore(payload) {
  return request('/merchant/store', {
    method: 'PATCH',
    data: payload || {},
    timeout: 20000
  });
}

function updateEnterpriseInfo(payload) {
  return request('/merchant/mvp/enterprise', {
    method: 'PATCH',
    data: payload || {},
    timeout: 20000
  });
}

function decodeVin(vin) {
  return request('/merchant/vehicle/vin-decode', {
    method: 'POST',
    data: { vin },
    timeout: 20000
  });
}

function generateCase(payload) {
  return request('/merchant/mvp/generate', {
    method: 'POST',
    data: payload || {},
    timeout: 160000
  });
}

function publishCase(article, images) {
  return request('/merchant/mvp/publish', {
    method: 'POST',
    data: { article, images: Array.isArray(images) ? images : [] },
    timeout: 60000
  });
}

function listCases() {
  return request('/merchant/mvp/cases', {
    method: 'GET',
    timeout: 20000
  });
}

function getMvpBilling() {
  return request('/merchant/mvp/billing', {
    method: 'GET',
    timeout: 20000
  });
}

function createMvpOrder(payload) {
  return request('/merchant/mvp/orders', {
    method: 'POST',
    data: payload || {},
    timeout: 30000
  });
}

function getMvpOrder(id) {
  return request(`/merchant/mvp/orders/${id}`, {
    method: 'GET',
    timeout: 20000
  });
}

function mockPayMvpOrder(id) {
  return request(`/merchant/mvp/orders/${id}/mock-pay`, {
    method: 'POST',
    data: {},
    timeout: 20000
  });
}

function getAiVisibility() {
  return request('/merchant/ai-visibility', {
    method: 'GET',
    timeout: 20000
  });
}

function generateAiVisibilityQuestions() {
  return request('/merchant/ai-visibility/questions/generate', {
    method: 'POST',
    data: {},
    timeout: 60000
  });
}

function confirmAiVisibilityQuestions(questions) {
  return request('/merchant/ai-visibility/questions/confirm', {
    method: 'POST',
    data: { questions: questions || [] },
    timeout: 30000
  });
}

function startAiVisibilityRun() {
  return request('/merchant/ai-visibility/run', {
    method: 'POST',
    data: {},
    timeout: 30000
  });
}

function pauseAiVisibilityRun(runId) {
  return request(`/merchant/ai-visibility/runs/${encodeURIComponent(runId)}/pause`, {
    method: 'POST',
    data: {},
    timeout: 15000
  });
}

function resumeAiVisibilityRun(runId) {
  return request(`/merchant/ai-visibility/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    data: {},
    timeout: 15000
  });
}

function cancelAiVisibilityRun(runId) {
  return request(`/merchant/ai-visibility/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    data: {},
    timeout: 15000
  });
}

function exportDocx(article) {
  return request('/merchant/mvp/docx', {
    method: 'POST',
    data: { article },
    timeout: 30000
  });
}

function uploadChatImage(filePath) {
  return uploadFile('/merchant/mvp/chat-import/images', filePath, {}, 60000, '聊天截图上传失败，请重试');
}

function transcribeChatAudio(filePath) {
  return uploadFile('/merchant/mvp/chat-import/transcribe', filePath, {}, 90000, '语音识别失败，请直接粘贴文字', 'audio');
}

function analyzeChat(payload) {
  return request('/merchant/mvp/chat-import/analyze', {
    method: 'POST',
    data: payload || {},
    timeout: 150000
  });
}

function applyChat(fields) {
  return request('/merchant/mvp/chat-import/apply', {
    method: 'POST',
    data: { fields: fields || {} },
    timeout: 30000
  });
}

function listCustomers(q) {
  return request(`/merchant/mvp/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`, {
    method: 'GET',
    timeout: 20000
  });
}

function getCustomer(vehicleId) {
  return request(`/merchant/mvp/customers/${encodeURIComponent(vehicleId)}`, {
    method: 'GET',
    timeout: 20000
  });
}

function getWorkOrder(orderId) {
  return request(`/merchant/mvp/workorders/${encodeURIComponent(orderId)}`, {
    method: 'GET',
    timeout: 20000
  });
}

function updateWorkOrder(orderId, payload) {
  return request(`/merchant/mvp/workorders/${encodeURIComponent(orderId)}`, {
    method: 'PATCH',
    data: payload || {},
    timeout: 60000
  });
}

function scanCustomerVehicle(payload) {
  return request('/merchant/mvp/customers/scan', {
    method: 'POST',
    data: payload || {},
    timeout: 20000
  });
}

function createReminder(payload) {
  return request('/merchant/reminders', {
    method: 'POST',
    data: payload || {},
    timeout: 20000
  });
}

function updateReminder(id, payload) {
  return request(`/merchant/reminders/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    data: payload || {},
    timeout: 20000
  });
}

function listReminderRecipients() {
  return request('/merchant/reminders/recipients', {
    method: 'GET',
    timeout: 20000
  });
}

function getReminderDigest() {
  return request('/merchant/reminders/digest', {
    method: 'GET',
    timeout: 20000
  });
}

function subscribeReminderDigest(count) {
  return request('/merchant/reminders/digest/subscribe', {
    method: 'POST',
    data: { count: count || 1 },
    timeout: 20000
  });
}

function listEmployeesManage() {
  return request('/merchant/employees/manage', {
    method: 'GET',
    timeout: 20000
  });
}

function createEmployee(payload) {
  return request('/merchant/employees', {
    method: 'POST',
    data: payload || {},
    timeout: 20000
  });
}

function createEmployeeInvite(id) {
  return request(`/merchant/employees/${encodeURIComponent(id)}/invites`, {
    method: 'POST',
    data: {},
    timeout: 20000
  });
}

module.exports = {
  request,
  uploadImage,
  uploadStoreImage,
  uploadChatImage,
  transcribeChatAudio,
  recognizeVehicleImage,
  getStore,
  updateStore,
  updateEnterpriseInfo,
  decodeVin,
  generateCase,
  publishCase,
  listCases,
  getMvpBilling,
  createMvpOrder,
  getMvpOrder,
  mockPayMvpOrder,
  getAiVisibility,
  generateAiVisibilityQuestions,
  confirmAiVisibilityQuestions,
  startAiVisibilityRun,
  pauseAiVisibilityRun,
  resumeAiVisibilityRun,
  cancelAiVisibilityRun,
  exportDocx,
  analyzeChat,
  applyChat,
  listCustomers,
  getCustomer,
  getWorkOrder,
  updateWorkOrder,
  scanCustomerVehicle,
  createReminder,
  updateReminder,
  listReminderRecipients,
  getReminderDigest,
  subscribeReminderDigest,
  listEmployeesManage,
  createEmployee,
  createEmployeeInvite
};
