// 对话驱动的入口：加载工单与当前页面上下文，跑统一内核，把模型回复、动作回执与确认单一起返回。
const crypto = require('node:crypto');
const config = require('../../config');
const prisma = require('../../lib/prisma');
const storage = require('../storage-service');
const orderService = require('../order-service');
const { badRequest, notFound } = require('../../lib/http-error');
const precheckCapability = require('./precheck-capability');
const { createWorkflowTools, orderSummary } = require('./workflow-tools');
const { buildSystemPrompt, NODE_LABELS } = require('./prompt');
const { runToolLoop, publicActions } = require('./runtime');
const { createModelCaller } = require('./model');
const { findTool, validateArguments } = require('./registry');
const { can } = require('../../domain/permissions');
const { signConfirmation, verifyConfirmation, signAction, verifyAction, verifyUndo, TTL_MS: CONFIRM_TTL_MS, ACTION_TTL_MS } = require('./confirmation');
const draftStore = require('./draft-store');

const NOTICE_UNAVAILABLE = 'AI 暂不可用，请手工填写';
const HISTORY_TURNS = 8;
const REPLY_FALLBACK = '没太听明白，能再说具体一点吗？';

function versionOf(order) {
  const value = order && order.updatedAt;
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString();
}

async function settleAgentEntry(db, orderId, messageId, token, key, patch) {
  if (!db || !db.assistantMessage || typeof db.assistantMessage.findUnique !== 'function' || typeof db.assistantMessage.update !== 'function') return;
  if (!messageId) return;
  try {
    const row = await db.assistantMessage.findUnique({ where: { id: messageId } });
    if (!row || row.orderId !== orderId) return;
    const payload = row.payload && typeof row.payload === 'object' ? JSON.parse(JSON.stringify(row.payload)) : {};
    const list = Array.isArray(payload[key]) ? payload[key] : [];
    let changed = false;
    const next = list.map((entry) => {
      if (!entry || entry.token !== token) return entry;
      changed = true;
      const merged = Object.assign({}, entry, patch || {});
      delete merged.token;
      return merged;
    });
    if (!changed) return;
    payload[key] = next;
    await db.assistantMessage.update({ where: { id: messageId }, data: { payload } });
  } catch (error) {
    console.warn('[agent] message entry not updated', error.code || error.name);
  }
}

// 同一轮里有多条待执行动作时，前一条执行会推进工单版本；把同一条回复里其余未执行动作的令牌重新签成新版本，避免被误判陈旧。
async function refreshPendingEntries(db, auth, orderId, messageId, currentToken, newVersion, secret) {
  if (!db || !db.assistantMessage || typeof db.assistantMessage.findUnique !== 'function' || typeof db.assistantMessage.update !== 'function') return [];
  if (!messageId) return [];
  try {
    const row = await db.assistantMessage.findUnique({ where: { id: messageId } });
    if (!row || row.orderId !== orderId) return [];
    const payload = row.payload && typeof row.payload === 'object' ? JSON.parse(JSON.stringify(row.payload)) : {};
    const list = Array.isArray(payload.pendingActions) ? payload.pendingActions : [];
    const refreshed = [];
    let changed = false;
    const next = list.map((entry) => {
      if (!entry || !entry.token || entry.token === currentToken) return entry;
      if (entry.status && entry.status !== 'waiting') return entry;
      if (entry.expiresAt && Number(entry.expiresAt) <= Date.now()) return entry;
      const expiresAt = Date.now() + ACTION_TTL_MS;
      const token = signAction({
        orderId,
        storeId: auth.storeId,
        tool: entry.tool,
        args: entry.args || {},
        node: entry.node,
        version: newVersion,
        messageId,
        expiresAt
      }, { secret });
      changed = true;
      refreshed.push({ tool: entry.tool, node: entry.node, token, expiresAt, previousToken: entry.token });
      return Object.assign({}, entry, { token, expiresAt });
    });
    if (changed) {
      payload.pendingActions = next;
      await db.assistantMessage.update({ where: { id: messageId }, data: { payload } });
    }
    return refreshed;
  } catch (error) {
    console.warn('[agent] pending tokens not refreshed', error.code || error.name);
    return [];
  }
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 500);
}

function keepText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max || 2000);
}

function toolDenied(auth, tool) {
  if (!tool || !tool.permission) return '';
  return can(auth && auth.roles, tool.permission) ? '' : `当前账号没有「${tool.title}」的操作权限`;
}

function newMessageId() {
  return `m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function resolveImages(payload, storeId) {
  const seen = new Set();
  return ((payload && payload.images) || []).map((entry) => {
    const url = String(entry && entry.url || '').trim();
    if (!storage.isManagedKey(url)) throw badRequest('请先上传照片，再让 AI 识别');
    const key = storage.keyFromUrl(url);
    storage.signDownloadUrl(key, storeId);
    if (seen.has(key)) throw badRequest('同一张照片不能重复提交');
    seen.add(key);
    return { key, url };
  });
}

// 对话历史按整张工单连续读取，切到别的节点时仍能理解前面节点说过的话和做过的决定。
async function loadHistory(db, orderId) {
  try {
    const rows = await db.assistantMessage.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_TURNS * 2
    });
    return (rows || []).reverse();
  } catch (error) {
    console.warn('[agent] history unavailable', error.code || error.name);
    return [];
  }
}

async function saveMessage(db, record) {
  try {
    await db.assistantMessage.create({ data: record });
  } catch (error) {
    console.warn('[agent] message not saved', error.code || error.name);
  }
}

async function auditEvent(db, auth, orderId, text) {
  if (!db || !db.auditTrail || typeof db.auditTrail.create !== 'function') return;
  try {
    await db.auditTrail.create({
      data: {
        storeId: auth.storeId,
        orderId,
        actorId: auth.employeeId || '',
        actorName: auth.actorName || auth.name || '门店员工',
        action: 'agent.tool',
        text: `AI 助手：${cleanText(text, 300)}`,
        channel: 'merchant'
      }
    });
  } catch (error) {
    console.warn('[agent] audit failed', error.code || error.name);
  }
}

function unavailableResult(node, extra) {
  return Object.assign({
    node,
    nodeLabel: NODE_LABELS[node] || '',
    aiUsed: false,
    applicable: false,
    notice: NOTICE_UNAVAILABLE,
    reply: '',
    actions: [],
    confirmations: [],
    changed: false,
    steps: 0
  }, extra || {});
}

async function runAgent(auth, payload, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const node = (payload.page && payload.page.node) || payload.node || 'precheck';
  const orderId = payload.orderId;
  const text = cleanText(payload.text, 500);
  const images = resolveImages(payload, auth.storeId);
  if (!images.length && !text) throw badRequest('请先选择照片或输入文字');

  const aiConfig = options.config || config.assistant;
  const useDefaultModel = typeof options.callModel !== 'function';
  if (useDefaultModel && (!aiConfig || !aiConfig.enabled || !aiConfig.apiKey)) {
    return unavailableResult(node);
  }

  const order = await (services.orderService || orderService).loadOrder(orderId, auth.storeId, db);
  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loadedImages = [];
  for (const image of images) {
    try {
      const file = await reader(image.key, { process: storage.AI_INPUT_PROCESS });
      loadedImages.push({ buffer: file.buffer, contentType: file.contentType });
    } catch (error) {
      console.warn('[agent] image read failed');
    }
  }
  if (images.length && !loadedImages.length) return unavailableResult(node);

  const pageInput = payload.page || {};
  const page = {
    node,
    focusItem: cleanText(pageInput.focusItem, 100),
    focusField: cleanText(pageInput.focusField, 40),
    summary: keepText(pageInput.summary, 2000)
  };
  let precheckState = null;
  try {
    precheckState = await precheckCapability.readPrecheckState(orderId, auth, services);
  } catch (error) {
    precheckState = null;
  }

  const historyRows = await loadHistory(db, orderId);
  const messages = [{
    role: 'system',
    content: buildSystemPrompt({
      node,
      page,
      summary: orderSummary(order),
      precheck: precheckState,
      photos: images.map((image, index) => ({ index: index + 1, url: image.url }))
    })
  }];
  historyRows.forEach((row) => {
    const content = cleanText(row.text, 200) || (Array.isArray(row.photos) && row.photos.length ? '（发送了照片）' : '');
    if (!content) return;
    const speaker = row.node && row.node !== node ? `【${NODE_LABELS[row.node] || row.node}】` : '';
    messages.push({ role: row.role === 'ai' ? 'assistant' : 'user', content: `${speaker}${content}` });
  });
  if (loadedImages.length) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: text || '请看照片' },
        ...loadedImages.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.contentType || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
        }))
      ]
    });
  } else {
    messages.push({ role: 'user', content: text });
  }

  const userMessageId = payload.userMessageId || newMessageId();
  const replyMessageId = payload.replyMessageId || newMessageId();
  await saveMessage(db, {
    id: userMessageId,
    orderId,
    storeId: auth.storeId,
    node,
    role: 'user',
    text,
    photos: images.map((image) => ({ url: image.url })),
    payload: null,
    applied: null
  });

  const tools = createWorkflowTools({ orderId, auth, services, messageId: replyMessageId, confirmSecret: options.confirmSecret });
  const callModel = useDefaultModel
    ? createModelCaller({ config: options.config, fetchImpl: options.fetchImpl, maxTokens: options.maxTokens })
    : options.callModel;

  let outcome;
  try {
    outcome = await runToolLoop({
      messages,
      tools,
      callModel,
      maxSteps: options.maxSteps || 8,
      ctx: {
        orderId,
        auth,
        services,
        node,
        page,
        nodeLabel: (target) => NODE_LABELS[target] || target || '',
        authorizeTool: (tool) => toolDenied(auth, tool),
        // 归属其他节点的写操作不在后台静默改数据：先挂起，由页面跳转到归属页面后再执行。
        shouldDeferAction: (tool) => !tool.readOnly
          && !tool.requiresConfirmation
          && !!tool.node
          && tool.node !== 'any'
          && !!node
          && tool.node !== node,
        createDeferredAction: (tool, args) => ({
          preview: tool.preview ? tool.preview(args) : tool.title
        }),
        createConfirmation: (tool, args) => {
          const expiresAt = Date.now() + CONFIRM_TTL_MS;
          return {
            token: signConfirmation({
              orderId,
              storeId: auth.storeId,
              tool: tool.name,
              args,
              messageId: replyMessageId,
              expiresAt
            }, { secret: options.confirmSecret }),
            tool: tool.name,
            node: tool.node,
            expiresAt,
            preview: tool.preview ? tool.preview(args) : tool.title
          };
        }
      }
    });
  } catch (error) {
    if (error && (error.code === 'AI_UNAVAILABLE' || error.code === 'AI_FAILED')) {
      return unavailableResult(node, { userMessageId });
    }
    throw error;
  }

  const pendingSource = Array.isArray(outcome.deferredActions) ? outcome.deferredActions : [];
  let pendingActions = [];
  if (pendingSource.length) {
    let latestOrder = order;
    try {
      latestOrder = await (services.orderService || orderService).loadOrder(orderId, auth.storeId, db);
    } catch (error) {
      latestOrder = order;
    }
    const version = versionOf(latestOrder || order);
    pendingActions = pendingSource.map((entry) => {
      const expiresAt = Date.now() + ACTION_TTL_MS;
      return {
        token: signAction({
          orderId,
          storeId: auth.storeId,
          tool: entry.tool,
          args: entry.args,
          node: entry.node,
          version,
          messageId: replyMessageId,
          expiresAt
        }, { secret: options.confirmSecret }),
        tool: entry.tool,
        title: entry.title,
        node: entry.node,
        preview: entry.preview,
        args: entry.args,
        messageId: replyMessageId,
        expiresAt
      };
    });
  }

  const actions = publicActions(outcome.events);
  let reply = keepText(outcome.reply, 2000);
  if (!reply) {
    const receipts = actions.filter((action) => action.ok && action.receipt).map((action) => action.receipt);
    const pendingText = pendingActions.length
      ? `已安排到「${NODE_LABELS[pendingActions[0].node] || pendingActions[0].node}」页面执行`
      : '';
    reply = receipts.length ? receipts.slice(0, 4).join('；') : (pendingText || REPLY_FALLBACK);
  }
  const changed = outcome.events.some((event) => event.ok && !event.readOnly);
  await saveMessage(db, {
    id: replyMessageId,
    orderId,
    storeId: auth.storeId,
    node,
    role: 'ai',
    text: reply,
    photos: null,
    payload: {
      agent: true,
      actions,
      confirmations: outcome.confirmations,
      pendingActions
    },
    applied: null
  });
  for (const event of outcome.events) {
    if (!event.ok || event.readOnly) continue;
    await auditEvent(db, auth, orderId, `${event.title}${event.receipt ? `：${event.receipt}` : ''}`);
  }

  return {
    node,
    nodeLabel: NODE_LABELS[node] || '',
    aiUsed: true,
    applicable: true,
    model: aiConfig ? aiConfig.model || '' : '',
    reply,
    actions,
    confirmations: outcome.confirmations,
    pendingActions,
    changed,
    steps: outcome.steps,
    stopped: outcome.stopped,
    userMessageId,
    replyMessageId
  };
}

// 店员点确认后执行被拦截的动作：重新验签，按令牌里的工具名与参数走同一份注册表和能力层。
async function confirmAgentTool(auth, payload, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const verified = verifyConfirmation(payload.token, {
    orderId: payload.orderId,
    storeId: auth.storeId,
    secret: options.confirmSecret
  });
  if (!verified) throw badRequest('确认已过期或无效，请重新发起');
  const tools = createWorkflowTools({ orderId: verified.o, auth, services, messageId: verified.m, confirmSecret: options.confirmSecret });
  const tool = findTool(tools, verified.t);
  if (!tool || !tool.requiresConfirmation) throw badRequest('这个操作不需要确认或已失效');
  const denied = toolDenied(auth, tool);
  if (denied) {
    return { ok: false, tool: tool.name, receipt: '', error: denied, cues: [], data: {} };
  }
  const validationError = validateArguments(tool, verified.a || {});
  if (validationError) throw badRequest(validationError);
  let result;
  try {
    result = await tool.execute(verified.a || {}, {
      orderId: verified.o,
      auth,
      services,
      source: 'confirm'
    });
  } catch (error) {
    result = { ok: false, error: (error && error.message) || '操作失败' };
  }
  if (result && result.ok) {
    await auditEvent(db, auth, verified.o, `店员确认后执行：${result.receipt || tool.title}`);
  }
  const resultData = result && result.data && typeof result.data === 'object' ? result.data : {};
  const confirmPatch = {
    status: result && result.ok ? 'done' : 'error',
    ok: !!(result && result.ok),
    receipt: result && result.receipt ? result.receipt : '',
    error: result && result.ok ? '' : ((result && result.error) || '操作失败')
  };
  if (resultData.ownerLink && resultData.ownerLink.path) confirmPatch.ownerLink = resultData.ownerLink;
  await settleAgentEntry(db, verified.o, verified.m, payload.token, 'confirmations', confirmPatch);
  let refreshedPending = [];
  if (result && result.ok) {
    try {
      const latest = await (services.orderService || orderService).loadOrder(verified.o, auth.storeId, db);
      const nextVersion = versionOf(latest);
      if (nextVersion) {
        refreshedPending = await refreshPendingEntries(db, auth, verified.o, verified.m, '', nextVersion, options.confirmSecret);
      }
    } catch (error) {
      refreshedPending = [];
    }
  }
  return {
    ok: !!(result && result.ok),
    tool: tool.name,
    receipt: result && result.receipt ? result.receipt : '',
    error: result && result.error ? result.error : '',
    cues: result && Array.isArray(result.cues) ? result.cues : [],
    data: resultData,
    missing: result && Array.isArray(result.missing) ? result.missing : [],
    refreshedPending
  };
}

// 页面加载后执行跨页面挂起动作：验签、比对数据版本，再走同一份注册表与能力层。
async function executeAgentAction(auth, payload, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const verified = verifyAction(payload.token, {
    orderId: payload.orderId,
    storeId: auth.storeId,
    secret: options.confirmSecret
  });
  if (!verified) throw badRequest('动作已过期或无效，请重新发起');
  if (payload.node && verified.n && payload.node !== verified.n) {
    return { ok: false, nodeMismatch: true, tool: verified.t, error: '当前不在对应页面，无法执行' };
  }
  const tools = createWorkflowTools({ orderId: verified.o, auth, services, messageId: verified.m, confirmSecret: options.confirmSecret });
  const tool = findTool(tools, verified.t);
  if (!tool || tool.readOnly || tool.requiresConfirmation) throw badRequest('这个动作不需要自动执行或已失效');
  const denied = toolDenied(auth, tool);
  if (denied) {
    return { ok: false, tool: tool.name, node: tool.node, error: denied, receipt: '', cues: [], data: {} };
  }
  const validationError = validateArguments(tool, verified.a || {});
  if (validationError) throw badRequest(validationError);

  const order = await (services.orderService || orderService).loadOrder(verified.o, auth.storeId, db);
  const currentVersion = versionOf(order);
  if (verified.u && currentVersion && verified.u !== currentVersion) {
    const error = '页面内容已经变化，请重新告诉我你要做什么';
    await settleAgentEntry(db, verified.o, verified.m, payload.token, 'pendingActions', { status: 'stale', ok: false, stale: true, error });
    return { ok: false, stale: true, tool: tool.name, node: tool.node, error, receipt: '', cues: [], data: {} };
  }

  let result;
  try {
    result = await tool.execute(verified.a || {}, {
      orderId: verified.o,
      auth,
      services,
      source: 'execute'
    });
  } catch (error) {
    result = { ok: false, error: (error && error.message) || '操作失败' };
  }
  const ok = !!(result && result.ok);
  const receipt = result && result.receipt ? result.receipt : '';
  const errorText = result && result.error ? result.error : '';
  const cues = result && Array.isArray(result.cues) ? result.cues : [];
  if (ok) {
    await auditEvent(db, auth, verified.o, `${tool.title}${receipt ? `：${receipt}` : ''}`);
  }
  const resultData = result && result.data && typeof result.data === 'object' ? result.data : {};
  const pendingPatch = {
    status: ok ? 'done' : 'error',
    ok,
    receipt,
    error: errorText,
    cues
  };
  if (resultData.ownerLink && resultData.ownerLink.path) pendingPatch.ownerLink = resultData.ownerLink;
  await settleAgentEntry(db, verified.o, verified.m, payload.token, 'pendingActions', pendingPatch);
  let refreshedPending = [];
  if (ok) {
    try {
      const latest = await (services.orderService || orderService).loadOrder(verified.o, auth.storeId, db);
      const nextVersion = versionOf(latest);
      if (nextVersion && nextVersion !== currentVersion) {
        refreshedPending = await refreshPendingEntries(db, auth, verified.o, verified.m, payload.token, nextVersion, options.confirmSecret);
      }
    } catch (error) {
      refreshedPending = [];
    }
  }
  return {
    ok,
    tool: tool.name,
    node: tool.node,
    receipt,
    error: errorText,
    cues,
    data: resultData,
    missing: result && Array.isArray(result.missing) ? result.missing : [],
    undo: result && result.undo ? result.undo : null,
    refreshedPending
  };
}

async function settleUndoEntry(db, orderId, messageId, token) {
  if (!db || !db.assistantMessage || typeof db.assistantMessage.findUnique !== 'function' || typeof db.assistantMessage.update !== 'function') return;
  if (!messageId) return;
  try {
    const row = await db.assistantMessage.findUnique({ where: { id: messageId } });
    if (!row || row.orderId !== orderId) return;
    const payload = row.payload && typeof row.payload === 'object' ? JSON.parse(JSON.stringify(row.payload)) : {};
    const list = Array.isArray(payload.actions) ? payload.actions : [];
    let changed = false;
    const next = list.map((action) => {
      if (!action || !action.undo || action.undo.token !== token) return action;
      changed = true;
      return Object.assign({}, action, { undoDone: true, undo: Object.assign({}, action.undo, { token: '' }) });
    });
    if (!changed) return;
    payload.actions = next;
    await db.assistantMessage.update({ where: { id: messageId }, data: { payload } });
  } catch (error) {
    console.warn('[agent] undo entry not updated', error.code || error.name);
  }
}

// 撤回草稿修改：令牌绑定节点与修订号，草稿没再被别人改过才允许撤回最近一步。
async function undoAgentAction(auth, payload, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const verified = verifyUndo(payload.token, {
    orderId: payload.orderId,
    storeId: auth.storeId,
    secret: options.confirmSecret
  });
  if (!verified) throw badRequest('撤回已过期或无效，请重新操作');
  let saved;
  try {
    if (verified.n === 'precheck' && verified.p && typeof verified.p === 'object') {
      saved = await precheckCapability.undoPrecheck(verified.o, verified.p, auth, services);
    } else {
      saved = await draftStore.undoDraft(services, {
        orderId: verified.o,
        storeId: auth.storeId,
        node: verified.n,
        revision: verified.r,
        auth
      });
    }
  } catch (error) {
    throw badRequest((error && error.message) || '撤回失败');
  }
  const label = saved.undoneLabel || saved.label || '刚才的修改';
  const receipt = `已撤回：${label}`;
  await auditEvent(db, auth, verified.o, receipt);
  await settleUndoEntry(db, verified.o, verified.m, payload.token);
  const isPrecheck = !!(verified.n === 'precheck' && verified.p && typeof verified.p === 'object');
  return {
    ok: true,
    node: verified.n,
    receipt,
    data: isPrecheck
      ? (saved.data || { node: verified.n })
      : { node: verified.n, revision: saved.revision, draft: saved.data || {} },
    cues: Array.isArray(saved.cues) && saved.cues.length ? saved.cues : [{ type: 'refresh', stage: verified.n }]
  };
}

// 读取阶段服务端草稿：页面打开或动作执行后据此恢复到最新状态。
async function getAgentDraft(auth, query, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const order = await db.repairOrder.findFirst({
    where: { id: query.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  const node = query.node || 'quote';
  const stored = await draftStore.readDraft(services, { orderId: query.orderId, storeId: auth.storeId, node });
  return {
    node,
    data: stored.data || {},
    revision: stored.revision || 0,
    updatedAt: stored.updatedAt || null
  };
}

// 跨页面动作与确认单不绑定发起时的页面实例：新页面打开后按归属节点从已存对话里取回仍有效的条目。
async function listPending(auth, query, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: query.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  const node = query.node || 'precheck';
  let rows = [];
  try {
    rows = await db.assistantMessage.findMany({
      where: { orderId: query.orderId, storeId: auth.storeId, role: 'ai' },
      orderBy: { createdAt: 'desc' },
      take: 30
    });
  } catch (error) {
    console.warn('[agent] pending list unavailable', error.code || error.name);
    return { pendingActions: [], confirmations: [] };
  }
  const now = Date.now();
  const pendingActions = [];
  const confirmations = [];
  (rows || []).forEach((row) => {
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    (Array.isArray(payload.pendingActions) ? payload.pendingActions : []).forEach((entry) => {
      if (!entry || !entry.token || entry.node !== node) return;
      if (entry.status && entry.status !== 'waiting') return;
      if (entry.expiresAt && Number(entry.expiresAt) <= now) return;
      pendingActions.push(Object.assign({}, entry, { messageId: row.id, originNode: row.node, createdAt: row.createdAt }));
    });
    (Array.isArray(payload.confirmations) ? payload.confirmations : []).forEach((entry) => {
      if (!entry || !entry.token || entry.node !== node) return;
      if (entry.status && entry.status !== 'waiting') return;
      if (entry.expiresAt && Number(entry.expiresAt) <= now) return;
      confirmations.push(Object.assign({}, entry, { messageId: row.id, originNode: row.node, createdAt: row.createdAt }));
    });
  });
  return { pendingActions, confirmations };
}

module.exports = {
  runAgent,
  confirmAgentTool,
  executeAgentAction,
  undoAgentAction,
  getAgentDraft,
  listPending,
  NOTICE_UNAVAILABLE
};
