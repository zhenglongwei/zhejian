// 阶段草稿服务端持久化：按工单 + 节点保存，换设备或重新打开都能接着做。
// 每次保存保留上一版快照，撤回令牌绑定修订号，只能撤回最近一次且草稿未被别人改过的那一步。
const prisma = require('../../lib/prisma');
const { badRequest } = require('../../lib/http-error');

const HISTORY_LIMIT = 8;

function dbOf(services) {
  const source = services || {};
  return source.db || prisma;
}

function payloadOf(row) {
  const raw = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    data: raw.data && typeof raw.data === 'object' ? raw.data : {},
    revision: Number(raw.revision) || 0,
    history: Array.isArray(raw.history) ? raw.history : [],
    label: raw.label || ''
  };
}

async function readDraft(services, { orderId, storeId, node }) {
  const db = dbOf(services);
  if (!db || !db.agentDraft || typeof db.agentDraft.findUnique !== 'function') {
    return { data: {}, revision: 0, history: [], label: '', updatedAt: null };
  }
  const row = await db.agentDraft.findUnique({
    where: { orderId_node: { orderId, node } }
  });
  if (!row || row.storeId !== storeId) return { data: {}, revision: 0, history: [], label: '', updatedAt: null };
  const payload = payloadOf(row);
  return Object.assign(payload, { updatedAt: row.updatedAt || null });
}

async function saveDraft(services, { orderId, storeId, node, data, label, auth, undoable }) {
  const db = dbOf(services);
  const current = await readDraft(services, { orderId, storeId, node });
  const keepHistory = undoable !== false;
  const history = keepHistory
    ? current.history.concat([{ data: current.data, label: current.label || '', at: Date.now() }]).slice(-HISTORY_LIMIT)
    : current.history;
  const payload = {
    data: data && typeof data === 'object' ? data : {},
    revision: current.revision + 1,
    history,
    label: label || ''
  };
  if (!db || !db.agentDraft || typeof db.agentDraft.upsert !== 'function') {
    return payload;
  }
  const record = {
    storeId,
    payload,
    updatedById: auth && auth.employeeId ? String(auth.employeeId) : '',
    updatedByName: auth && (auth.actorName || auth.name) ? String(auth.actorName || auth.name) : ''
  };
  await db.agentDraft.upsert({
    where: { orderId_node: { orderId, node } },
    create: Object.assign({ id: `ad_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, orderId, node }, record),
    update: record
  });
  return payload;
}

async function clearDraft(services, { orderId, storeId, node }) {
  const db = dbOf(services);
  if (!db || !db.agentDraft || typeof db.agentDraft.deleteMany !== 'function') return;
  await db.agentDraft.deleteMany({ where: { orderId, storeId, node } });
}

async function undoDraft(services, { orderId, storeId, node, revision, auth }) {
  const db = dbOf(services);
  const current = await readDraft(services, { orderId, storeId, node });
  if (!current.history.length) throw badRequest('没有可以撤回的修改');
  if (Number(revision) !== current.revision) throw badRequest('草稿已经变化，撤回那一步已失效');
  const last = current.history[current.history.length - 1];
  const payload = {
    data: last.data && typeof last.data === 'object' ? last.data : {},
    revision: current.revision + 1,
    history: current.history.slice(0, -1),
    label: last.label || ''
  };
  const undoneLabel = current.label || last.label || '';
  if (!db || !db.agentDraft || typeof db.agentDraft.update !== 'function') {
    return Object.assign({}, payload, { undoneLabel });
  }
  await db.agentDraft.update({
    where: { orderId_node: { orderId, node } },
    data: {
      payload,
      updatedById: auth && auth.employeeId ? String(auth.employeeId) : '',
      updatedByName: auth && (auth.actorName || auth.name) ? String(auth.actorName || auth.name) : ''
    }
  });
  return Object.assign({}, payload, { undoneLabel });
}

module.exports = {
  readDraft,
  saveDraft,
  clearDraft,
  undoDraft
};
