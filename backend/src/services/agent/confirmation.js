// 需确认动作的签名确认单与跨页面待执行动作令牌。
// 两类令牌都由服务端签发并验签，不信任客户端传来的工具名、参数或版本。
const crypto = require('node:crypto');
const config = require('../../config');

const TTL_MS = 10 * 60 * 1000;
const ACTION_TTL_MS = 5 * 60 * 1000;
const UNDO_TTL_MS = 5 * 60 * 1000;

function secretOf(options) {
  const opts = options || {};
  return opts.secret || config.jwtSecret || (config.assistant && config.assistant.apiKey) || 'zhejian-agent-confirm-local';
}

function encode(payload, options) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secretOf(options)).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function decode(token, options) {
  const text = String(token || '');
  const parts = text.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', secretOf(options)).update(parts[0]).digest('base64url');
  const left = Buffer.from(parts[1]);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (error) {
    return null;
  }
  if (!payload || payload.v !== 1) return null;
  if (!payload.e || Number(payload.e) < Date.now()) return null;
  const opts = options || {};
  if (String(payload.o) !== String(opts.orderId || '')) return null;
  if (String(payload.s) !== String(opts.storeId || '')) return null;
  return payload;
}

function signConfirmation(data, options) {
  const payload = {
    v: 1,
    o: String(data.orderId || ''),
    s: String(data.storeId || ''),
    t: String(data.tool || ''),
    a: data.args && typeof data.args === 'object' ? data.args : {},
    m: String(data.messageId || ''),
    e: Number(data.expiresAt) || (Date.now() + TTL_MS)
  };
  return encode(payload, options);
}

function verifyConfirmation(token, options) {
  const payload = decode(token, options);
  if (!payload || payload.k) return null;
  return payload;
}

// 跨页面动作令牌：绑定归属节点、签发时的数据版本与对应 AI 回复消息，页面加载后再执行。
function signAction(data, options) {
  const payload = {
    v: 1,
    k: 'a',
    o: String(data.orderId || ''),
    s: String(data.storeId || ''),
    t: String(data.tool || ''),
    a: data.args && typeof data.args === 'object' ? data.args : {},
    n: String(data.node || ''),
    u: String(data.version || ''),
    m: String(data.messageId || ''),
    e: Number(data.expiresAt) || (Date.now() + ACTION_TTL_MS)
  };
  return encode(payload, options);
}

function verifyAction(token, options) {
  const payload = decode(token, options);
  if (!payload || payload.k !== 'a') return null;
  return payload;
}

// 草稿撤回令牌：绑定节点与保存后的修订号，只允许撤回对应那一步。
function signUndo(data, options) {
  const payload = {
    v: 1,
    k: 'u',
    o: String(data.orderId || ''),
    s: String(data.storeId || ''),
    n: String(data.node || ''),
    r: Number(data.revision) || 0,
    m: String(data.messageId || ''),
    e: Number(data.expiresAt) || (Date.now() + UNDO_TTL_MS)
  };
  if (data.data && typeof data.data === 'object') payload.p = data.data;
  return encode(payload, options);
}

function verifyUndo(token, options) {
  const payload = decode(token, options);
  if (!payload || payload.k !== 'u') return null;
  return payload;
}

module.exports = {
  TTL_MS,
  ACTION_TTL_MS,
  UNDO_TTL_MS,
  signConfirmation,
  verifyConfirmation,
  signAction,
  verifyAction,
  signUndo,
  verifyUndo
};
