// 阶段草稿服务端持久化：按工单 + 节点保存，换设备或重新打开都能接着做。
// 每次保存保留上一版快照，撤回令牌绑定修订号，只能撤回最近一次且草稿未被别人改过的那一步。
const prisma = require('../../lib/prisma');
const { badRequest, conflict } = require('../../lib/http-error');

const HISTORY_LIMIT = 8;

function dbOf(services) {
  const source = services || {};
  return source.db || prisma;
}

function payloadOf(row) {
  const raw = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
  return {
    data: raw.data && typeof raw.data === 'object' ? raw.data : {},
    revision: Number(row && row.revision) || Number(raw.revision) || 0,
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

async function saveDraft(services, { orderId, storeId, node, data, label, auth, undoable, expectedRevision }) {
  const db = dbOf(services);
  const current = await readDraft(services, { orderId, storeId, node });
  if (expectedRevision !== undefined && Number(expectedRevision) !== current.revision) {
    throw conflict('草稿刚被其他修改更新，请核对最新草稿后再保存', 'DRAFT_REVISION_CONFLICT');
  }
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
    revision: payload.revision,
    updatedById: auth && auth.employeeId ? String(auth.employeeId) : '',
    updatedByName: auth && (auth.actorName || auth.name) ? String(auth.actorName || auth.name) : ''
  };
  if (typeof db.agentDraft.updateMany === 'function') {
    if (current.revision > 0) {
      const updated = await db.agentDraft.updateMany({
        where: { orderId, node, storeId, revision: current.revision },
        data: record
      });
      if (updated && updated.count === 0) {
        throw conflict('草稿刚被其他修改更新，请刷新后重试', 'DRAFT_REVISION_CONFLICT');
      }
      if (updated && updated.count > 0) return payload;
    } else if (typeof db.agentDraft.create === 'function') {
      try {
        await db.agentDraft.create({
          data: Object.assign({ id: `ad_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, orderId, node }, record)
        });
        return payload;
      } catch (error) {
        if (!error || error.code !== 'P2002') throw error;
        throw conflict('草稿刚被其他修改更新，请刷新后重试', 'DRAFT_REVISION_CONFLICT');
      }
    }
  }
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
  if (!db || !db.agentDraft || (typeof db.agentDraft.update !== 'function' && typeof db.agentDraft.updateMany !== 'function')) {
    return Object.assign({}, payload, { undoneLabel });
  }
  const data = {
    payload,
    revision: payload.revision,
    updatedById: auth && auth.employeeId ? String(auth.employeeId) : '',
    updatedByName: auth && (auth.actorName || auth.name) ? String(auth.actorName || auth.name) : ''
  };
  if (typeof db.agentDraft.updateMany === 'function') {
    const result = await db.agentDraft.updateMany({
      where: { orderId, node, storeId, revision: current.revision },
      data
    });
    if (result && result.count === 0) {
      throw badRequest('草稿已经变化，撤回那一步已失效');
    }
  } else {
    await db.agentDraft.update({
      where: { orderId_node: { orderId, node } },
      data
    });
  }
  return Object.assign({}, payload, { undoneLabel });
}

module.exports = {
  readDraft,
  saveDraft,
  clearDraft,
  undoDraft
};
