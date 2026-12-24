// 对话会话的本地壳状态：按工单记住是否打开、未发送文字，页面切换后仍接着用。
const storage = require('./storage');

const cache = {};
const MAX_TEXT = 500;

function keyOf(orderId) {
  return 'agent_session_' + orderId;
}

function emptySession() {
  return { open: false, text: '' };
}

function read(orderId) {
  if (!orderId) return emptySession();
  if (cache[orderId]) return cache[orderId];
  const saved = storage.get(keyOf(orderId), null);
  const session = Object.assign(emptySession(), saved && typeof saved === 'object' ? saved : {});
  cache[orderId] = session;
  return session;
}

function write(orderId, session) {
  if (!orderId) return session;
  const next = Object.assign(emptySession(), session || {});
  cache[orderId] = next;
  storage.set(keyOf(orderId), next);
  return next;
}

function patch(orderId, changes) {
  return write(orderId, Object.assign({}, read(orderId), changes || {}));
}

function setText(orderId, text) {
  return patch(orderId, { text: String(text == null ? '' : text).slice(0, MAX_TEXT) });
}

function clear(orderId) {
  if (!orderId) return;
  delete cache[orderId];
  storage.remove(keyOf(orderId));
}

module.exports = {
  read,
  write,
  patch,
  setText,
  clear
};
