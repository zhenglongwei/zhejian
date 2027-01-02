// 微信订阅消息基础能力：取接口调用凭据（access_token，进程内缓存）+ 发送一次性订阅消息。
// 仅用于门店员工主动授权后的「每日售后提醒汇总」，不向车主推送，不发营销内容。
const config = require('../config');
const { HttpError } = require('../lib/http-error');

let tokenCache = { token: '', expiresAt: 0 };

function resetTokenCache() {
  tokenCache = { token: '', expiresAt: 0 };
}

async function getAccessToken(options = {}) {
  const cfg = options.config || config;
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  if (!options.force && tokenCache.token && tokenCache.expiresAt > now) return tokenCache.token;
  const appId = String(cfg.wechat && cfg.wechat.appId || '');
  const appSecret = String(cfg.wechat && cfg.wechat.appSecret || '');
  if (!appId || !appSecret) throw new HttpError(503, '微信订阅消息未配置', 'WX_SUBSCRIBE_NOT_CONFIGURED');
  const apiBase = String(cfg.reminderDigest && cfg.reminderDigest.apiBase || 'https://api.weixin.qq.com').replace(/\/$/, '');
  const fetchImpl = options.fetch || global.fetch;
  const url = `${apiBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
  const response = await fetchImpl(url, { method: 'GET' });
  const data = await response.json().catch(() => ({}));
  if (!data || !data.access_token) {
    throw new HttpError(502, `微信接口凭据获取失败：${(data && data.errmsg) || '未知错误'}`, 'WX_TOKEN_FAILED');
  }
  const ttl = Math.max(60, Number(data.expires_in) || 7200) - 300;
  tokenCache = { token: data.access_token, expiresAt: now + ttl * 1000 };
  return tokenCache.token;
}

// 发送一条订阅消息。成功返回 { ok: true }；业务失败返回 { ok: false, errcode, errmsg }，不抛错（由调用方统计）。
async function sendSubscribeMessage(payload = {}, options = {}) {
  const cfg = options.config || config;
  const apiBase = String(cfg.reminderDigest && cfg.reminderDigest.apiBase || 'https://api.weixin.qq.com').replace(/\/$/, '');
  const fetchImpl = options.fetch || global.fetch;
  const token = options.accessToken || await getAccessToken({ config: cfg, fetch: fetchImpl });
  const body = {
    touser: String(payload.openid || ''),
    template_id: String(payload.templateId || ''),
    page: payload.page || (cfg.reminderDigest && cfg.reminderDigest.page) || 'pages/reminders/index',
    miniprogram_state: payload.miniprogramState || (cfg.reminderDigest && cfg.reminderDigest.miniprogramState) || 'formal',
    lang: 'zh_CN',
    data: payload.data || {}
  };
  if (!body.touser || !body.template_id) return { ok: false, errcode: -1, errmsg: '缺少 openid 或模板 ID' };
  const url = `${apiBase}/cgi-bin/message/subscribe/send?access_token=${encodeURIComponent(token)}`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  const errcode = Number(data && data.errcode || 0);
  if (errcode === 0) return { ok: true, errcode: 0, errmsg: 'ok' };
  return { ok: false, errcode, errmsg: String(data && data.errmsg || '发送失败') };
}

module.exports = {
  getAccessToken,
  sendSubscribeMessage,
  resetTokenCache
};
