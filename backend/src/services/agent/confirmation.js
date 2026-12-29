// 需确认动作的签名确认单与草稿撤回令牌。
// 两类令牌都由服务端签发并验签，不信任客户端传来的工具名或参数。
const crypto = require('node:crypto');
const config = require('../../config');

const TTL_MS = 10 * 60 * 1000;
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

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function semanticArgsHash(args) {
  return crypto.createHash('sha256').update(canonicalJson(args || {})).digest('hex');
}

// 手工页面二次确认用的短期签名凭证：只绑定规范化 DTO 的哈希，不信任前端原样 JSON 文本。
function signManualSemanticToken({ orderId, storeId, scope, args, expiresAt }, options) {
  return encode({
    v: 1,
    k: 'semantic_manual',
    o: String(orderId || ''),
    s: String(storeId || ''),
    scope: String(scope || ''),
    h: semanticArgsHash(args),
    e: Number(expiresAt) || (Date.now() + TTL_MS)
  }, options);
}

function verifyManualSemanticToken(token, { orderId, storeId, scope, args }, options) {
  const payload = decode(token, Object.assign({}, options || {}, { orderId, storeId }));
  if (!payload || payload.k !== 'semantic_manual') return null;
  if (String(payload.scope || '') !== String(scope || '')) return null;
  if (payload.h !== semanticArgsHash(args)) return null;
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
  UNDO_TTL_MS,
  signConfirmation,
  verifyConfirmation,
  signManualSemanticToken,
  verifyManualSemanticToken,
  semanticArgsHash,
  signUndo,
  verifyUndo
};
