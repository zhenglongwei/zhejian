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
const { resolveNode } = require('./node-profiles');
const { detectCrossNodeTargets } = require('./cross-node-router');
const { runToolLoop, publicActions, MISSING_CONFIRM_BUTTON_RE, explicitPrecheckWriteIntent } = require('./runtime');
const { createModelCaller } = require('./model');
const { findTool, validateArguments, selectToolsForNode } = require('./registry');
const { can } = require('../../domain/permissions');
const { signConfirmation, verifyConfirmation, verifyUndo, TTL_MS: CONFIRM_TTL_MS } = require('./confirmation');
const { consumeConfirmation } = require('../confirmation-ledger-service');
const { createSemanticGrant } = require('../semantic-grant');
const draftStore = require('./draft-store');
const quoteCapability = require('./quote-capability');
const pendingPhotoContext = require('./pending-photo-context');
const subscription = require('../subscription-service');

const NOTICE_UNAVAILABLE = 'AI 暂不可用，请手工填写';
const NOTICE_QUOTA_EXHAUSTED = '本月 AI 助手次数已用完，下月 1 日恢复';
const NOTICE_SUBSCRIPTION_EXPIRED = '门店服务已到期，续费后可继续使用 AI 助手';
const DEFAULT_MONTHLY_TURN_LIMIT = 500;
const HISTORY_TURNS = 8;
const REPLY_FALLBACK = '没太听明白，能再说具体一点吗？';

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

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 500);
}

function keepText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max || 2000);
}

// 页面当前各项字段（含未保存的表单/草稿值）：整份传给模型参考，但不让它冒充已落库数据。
const PAGE_FIELDS_BUDGET = 16000;

function pageFieldValueText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function normalizePageFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const omitted = [];
  let used = 2;
  Object.keys(raw).forEach((rawKey) => {
    const key = cleanText(rawKey, 40);
    if (!key || key in out) return;
    const text = pageFieldValueText(raw[key]).slice(0, 8000);
    if (!text) return;
    const room = PAGE_FIELDS_BUDGET - used - key.length - 4;
    if (room < 30) {
      omitted.push(key);
      return;
    }
    const fitted = text.length > room ? `${text.slice(0, room)}…` : text;
    out[key] = fitted;
    used += key.length + fitted.length + 4;
  });
  if (omitted.length) out['未完整放入的页面字段'] = omitted.join('、');
  return out;
}

const REPLY_FIELD_LABELS = {
  itemIds: '关联部位',
  feeTerms: '费用约定',
  nonTeardownBasis: '非拆检评估依据',
  inspectTarget: '检查目标',
  proposedScopeSnapshot: '拆检范围说明',
  preauthorized: '已随报价授权',
  quoteLineId: '报价项目编号',
  lineId: '报价项目编号',
  amountYuan: '金额（元）',
  priceYuan: '金额（元）'
};

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 小程序聊天气泡只渲染纯文本：去掉模型残留的 Markdown 符号、英文工具标识与内部字段名。
function sanitizeAssistantReply(value, tools) {
  let text = String(value == null ? '' : value).replace(/\r\n?/g, '\n').replace(/```[\w]*\n?/g, '');
  text = text.replace(/^[ \t]*\*[ \t]+/gm, '- ').replace(/\*\*/g, '').replace(/`/g, '');
  text = text.replace(/^[ \t]*#{1,6}[ \t]*/gm, '');
  // “调用 `remove_quote_line` 删除”这类表达直接还原成动作本身
  text = text.replace(/调用\s*[a-zA-Z_][a-zA-Z0-9_]{3,}\s*(?=(删除|修改|添加|设置|生成|查看|读取|执行|把|将))/g, '');
  const toolNames = (Array.isArray(tools) ? tools : []).map((tool) => tool && tool.name).filter(Boolean).sort((a, b) => b.length - a.length);
  if (toolNames.length) {
    const toolMap = Object.fromEntries((tools || []).filter((tool) => tool && tool.name).map((tool) => [tool.name, tool.title || tool.name]));
    text = text.replace(new RegExp(`\\b(${toolNames.map(escapeRegExp).join('|')})\\b`, 'g'), (token) => toolMap[token] || token);
  }
  text = text.replace(/\b(itemIds|feeTerms|nonTeardownBasis|inspectTarget|proposedScopeSnapshot|preauthorized|quoteLineId|lineId|amountYuan|priceYuan)\b/g,
    (token) => REPLY_FIELD_LABELS[token] || token);
  return keepText(text.replace(/\n{3,}/g, '\n\n'), 2000);
}

function cleanHistoryAssistantText(value) {
  return String(value || '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

function toolDenied(auth, tool) {
  if (!tool || !tool.permission) return '';
  return can(auth && auth.roles, tool.permission) ? '' : `当前账号没有「${tool.title}」的操作权限`;
}

// 诊断分析随本轮工具输出带回：取最后一次成功的结构化诊断，供对话框渲染诊断卡并随对话记录保存。
function diagnosisOf(events) {
  let found = null;
  (events || []).forEach((event) => {
    const diagnosis = event && event.ok && event.data && event.data.diagnosis;
    if (diagnosis && typeof diagnosis === 'object') found = diagnosis;
  });
  return found;
}

// 模型漏调 add_precheck_suggestions 时的兜底：从诊断卡可能原因提炼不拆件检查项，生成真正的待确认卡。
// 只生成「待店员确认」卡片，绝不直接落库；拆检（teardown）和补问车主不转成普通加查项。
function fallbackSuggestionChecks(diagnosis) {
  const causes = (diagnosis && Array.isArray(diagnosis.causes) ? diagnosis.causes : []).slice(0, 3);
  const steps = (diagnosis && Array.isArray(diagnosis.steps) ? diagnosis.steps : [])
    .filter((step) => step && !['teardown', 'ask_owner'].includes(step.type) && step.text);
  const stripSuffix = (raw) => {
    const base = String(raw || '').replace(/[（(][^)）]*[)）]/g, '').split('或')[0].trim();
    let s = base;
    for (let i = 0; i < 3; i += 1) {
      const next = s.replace(/(老化|损坏|失效|故障|脱落|松动|松旷|磨损|漏油|渗油|异常|卡滞|破损|间隙过大|干涉|接触|异响|问题)$/g, '').trim();
      if (!next || next === s) break;
      s = next;
    }
    return (s.length >= 2 ? s : base).slice(0, 20);
  };
  const checks = [];
  const seen = new Set();
  for (const cause of causes) {
    const part = stripSuffix(cause && cause.title);
    if (!part || seen.has(part)) continue;
    // 只能拆检确认的原因不转成普通加查项，拆检必须单独走授权。
    if (/(拆检|拆下|拆解|解体)/.test(String(cause && cause.confirm || '')) && !/(不拆|无需拆)/.test(String(cause && cause.confirm || ''))) continue;
    seen.add(part);
    const matchedStep = steps.find((step) => step.text.includes(part.slice(0, Math.min(4, part.length))));
    const haystack = `${(matchedStep && stepText(matchedStep)) || ''} ${cause.confirm || ''}`;
    const method = haystack.includes('举升') || (matchedStep && matchedStep.type === 'lift')
      ? 'lift'
      : ((matchedStep && matchedStep.type === 'road_test') ? 'road' : 'visual');
    const name = /(检查|测试|定位)$/.test(part) ? part : `${part}检查`;
    const purpose = String(cause.confirm || `排查：${cause.title}`).replace(/\s+/g, ' ').trim().slice(0, 120);
    checks.push({ name: name.slice(0, 40), part: part.slice(0, 40), purpose: purpose || `排查：${cause.title}`.slice(0, 120), method });
  }
  return checks;
}

function stepText(step) {
  return step ? String(step.text || '') : '';
}

// 当前轮没出诊断卡时，从最近一条 AI 消息里取上次诊断，兜底生成加查建议卡。
function latestDiagnosisFromHistory(rows) {
  for (let i = (rows || []).length - 1; i >= 0; i -= 1) {
    const payload = rows[i] && rows[i].payload;
    if (!payload) continue;
    let obj = payload;
    if (typeof payload === 'string') {
      try { obj = JSON.parse(payload); } catch (error) { obj = null; }
    }
    if (obj && obj.diagnosis && typeof obj.diagnosis === 'object') return obj.diagnosis;
  }
  return null;
}

function cleanFalseButtonGuide(text) {
  const sentences = String(text || '').split(/(?<=[。！？\n])/).map((s) => s.trim()).filter(Boolean);
  const kept = sentences.filter((s) => !MISSING_CONFIRM_BUTTON_RE.test(s) && !/采用并加入清单/.test(s));
  const base = kept.join('');
  return `${base || '以上是根据当前信息给出的诊断分析与排查建议。'}如果需要把其中的检查项目加入预检清单，请直接回复「生成加查确认卡」，我会列出确认卡给你勾选确认。`;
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

// 自然月按北京时间划界：每月 1 日 00:00（UTC+8）恢复额度。
function shanghaiMonthRange(now) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const at = now instanceof Date ? now.getTime() : Date.now();
  const local = new Date(at + offsetMs);
  const startMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - offsetMs;
  const endMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - offsetMs;
  return { gte: new Date(startMs), lt: new Date(endMs) };
}

// 轮次按助手对话表里店员发出的消息计数：一次发送算一轮，工具调用与确认卡不另计。
// 统计能力缺失或查询失败时放行，不因计数故障卡住门店正常使用。
async function monthlyTurnCount(db, storeId, now) {
  if (!db || !db.assistantMessage || typeof db.assistantMessage.count !== 'function') return null;
  try {
    return await db.assistantMessage.count({
      where: {
        storeId,
        role: 'user',
        createdAt: shanghaiMonthRange(now)
      }
    });
  } catch (error) {
    console.warn('[agent] quota count unavailable', error.code || error.name);
    return null;
  }
}

async function runAgent(auth, payload, options = {}) {
  const db = options.db || prisma;
  const services = Object.assign({}, options.services || {}, { db });
  const node = resolveNode((payload.page && payload.page.node) || payload.node || 'precheck');
  const orderId = payload.orderId;
  const text = cleanText(payload.text, 500);
  const images = resolveImages(payload, auth.storeId);
  if (!images.length && !text) throw badRequest('请先选择照片或输入文字');

  // 门店订阅到期（宽限期满）：先于 AI 轮次判断拦截，提示续费而不是「次数用完」。
  const subscriptionState = await subscription.loadStoreSubscription(db, auth.storeId, options.now || new Date());
  if (subscriptionState && !subscriptionState.allowed) {
    return unavailableResult(node, { subscriptionExpired: true, notice: NOTICE_SUBSCRIPTION_EXPIRED });
  }

  const aiConfig = options.config || config.assistant;
  const useDefaultModel = typeof options.callModel !== 'function';
  if (useDefaultModel && (!aiConfig || !aiConfig.enabled || !aiConfig.apiKey)) {
    return unavailableResult(node);
  }
  const limitRaw = options.monthlyTurnLimit !== undefined
    ? Number(options.monthlyTurnLimit)
    : Number(aiConfig && aiConfig.monthlyTurnLimit);
  const monthlyTurnLimit = Number.isFinite(limitRaw) && limitRaw >= 1
    ? Math.floor(limitRaw)
    : DEFAULT_MONTHLY_TURN_LIMIT;
  const usedTurns = await monthlyTurnCount(db, auth.storeId, options.now || new Date());
  if (usedTurns !== null && usedTurns >= monthlyTurnLimit) {
    return unavailableResult(node, { quotaExceeded: true, notice: NOTICE_QUOTA_EXHAUSTED });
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
  const pendingVision = await pendingPhotoContext.loadVisionPhotos(order, node, reader);

  const pageInput = payload.page || {};
  const pageFields = pageInput.fields && typeof pageInput.fields === 'object' ? pageInput.fields : {};
  const page = {
    node,
    focusItem: cleanText(pageInput.focusItem, 100),
    focusField: cleanText(pageInput.focusField, 40),
    summary: keepText(pageInput.summary, 8000),
    fields: normalizePageFields(pageFields)
  };
  // 页面文字只作为本轮上下文交给模型；是否写入服务端必须由模型调用写工具并成功返回，不能在这里抢跑落库。
  const contextOrder = order;
  const crossNode = detectCrossNodeTargets(text, node);
  let precheckState = null;
  try {
    precheckState = await precheckCapability.readPrecheckState(orderId, auth, services, page);
  } catch (error) {
    precheckState = null;
  }

  const historyRows = await loadHistory(db, orderId);
  const messages = [{
    role: 'system',
    content: buildSystemPrompt({
      node,
      page,
      summary: orderSummary(contextOrder),
      precheck: precheckState,
      inspectionRefs: (Array.isArray(contextOrder.inspectionItems) ? contextOrder.inspectionItems : [])
        .filter((item) => item && item.id && ['normal', 'abnormal'].includes(String(item.result || '')))
        .sort((a, b) => (a.result === 'abnormal' ? 0 : 1) - (b.result === 'abnormal' ? 0 : 1))
        .slice(0, 20)
        .map((item) => ({ id: item.id, name: item.name || '', result: item.result })),
      photos: images.map((image, index) => ({ index: index + 1, url: image.url })),
      pendingVision: { total: pendingVision.total, loadedCount: pendingVision.loaded.length },
      expandedNodes: crossNode.nodes,
      expandedLabels: crossNode.labels
    })
  }];
  historyRows.forEach((row) => {
    const rawText = row.role === 'ai' ? cleanHistoryAssistantText(row.text) : row.text;
    const content = cleanText(rawText, 200) || (Array.isArray(row.photos) && row.photos.length ? '（发送了照片）' : '');
    if (!content) return;
    const speaker = row.node && row.node !== node ? `【${NODE_LABELS[row.node] || row.node}】` : '';
    messages.push({ role: row.role === 'ai' ? 'assistant' : 'user', content: `${speaker}${content}` });
  });
  // 历史里的 AI 旧回答（如“还有5项没做/未举升”）容易压过系统提示；把本轮最新页面摘要和清单紧贴当前问题再喂一次，
  // 让模型优先按当前页面事实回答，而不是复述过期历史。
  const latestPageLines = [];
  if (page.summary) latestPageLines.push(`页面摘要：${keepText(page.summary, 800)}`);
  const latestChecklist = String((page.fields && page.fields['页面检查清单全部项目当前值']) || '').trim();
  if (latestChecklist) latestPageLines.push(`页面检查清单全部项目当前值：\n${keepText(latestChecklist, 2000)}`);
  const pageTruthPrefix = latestPageLines.length
    ? `【本轮最新页面状态（最高优先级；与历史对话冲突时一律以这里为准，不得复述历史旧缺项/旧状态）】\n${latestPageLines.join('\n')}\n【店员本轮问题】\n`
    : '';
  if (loadedImages.length) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: `${pageTruthPrefix}${text || '请看照片'}` },
        ...loadedImages.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.contentType || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
        }))
      ]
    });
  } else {
    messages.push({ role: 'user', content: `${pageTruthPrefix}${text}` });
  }
  // 工具回执只有 JSON 文本，模型看不到 URL 背后的像素；这里把当前节点最近未保存压缩图真正塞进用户消息。
  messages[messages.length - 1] = pendingPhotoContext.appendToUserMessage(messages[messages.length - 1], pendingVision);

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

  const createConfirmation = async (tool, args, ctxArg) => {
    const runtimeCtx = { orderId, auth, services, db, confirmSecret: options.confirmSecret };
    const finalArgs = typeof tool.prepareArgs === 'function' ? await tool.prepareArgs(args, runtimeCtx) : args;
    const expiresAt = Date.now() + CONFIRM_TTL_MS;
    let preview = tool.preview ? tool.preview(finalArgs) : tool.title;
    if (typeof tool.confirmPreview === 'function') {
      preview = await tool.confirmPreview(finalArgs, runtimeCtx);
    }
    return {
      token: signConfirmation({
        orderId,
        storeId: auth.storeId,
        tool: tool.name,
        args: finalArgs,
        messageId: replyMessageId,
        expiresAt
      }, { secret: options.confirmSecret }),
      tool: tool.name,
      node: tool.node,
      expiresAt,
      preview,
      args: finalArgs
    };
  };

  let outcome;
  try {
    outcome = await runToolLoop({
      messages,
      tools,
      advertisedTools: selectToolsForNode(tools, node, { expandNodes: crossNode.nodes }),
      callModel,
      maxSteps: options.maxSteps || 8,
      ctx: {
        orderId,
        auth,
        services,
        node,
        page,
        userText: text,
        confirmSecret: options.confirmSecret,
        authorizeTool: (tool) => toolDenied(auth, tool),
        createConfirmation
      }
    });
  } catch (error) {
    if (error && (error.code === 'AI_UNAVAILABLE' || error.code === 'AI_FAILED')) {
      return unavailableResult(node, { userMessageId });
    }
    throw error;
  }

  const actions = publicActions(outcome.events);
  const diagnosis = diagnosisOf(outcome.events);
  let reply = sanitizeAssistantReply(outcome.reply, tools);
  if (!reply) {
    const receipts = actions.filter((action) => action.ok && action.receipt).map((action) => action.receipt);
    reply = receipts.length ? receipts.slice(0, 4).join('；') : REPLY_FALLBACK;
  }
  // 终极兜底：正文引导了「采用并加入清单」或店员明确要求写入页面，但界面没有确认卡时，自动补一张待确认卡（不直接落库）；无诊断可提炼时改写掉假按钮指引。
  const wantsPrecheckWrite = node === 'precheck' && explicitPrecheckWriteIntent(text);
  if (node === 'precheck' && (MISSING_CONFIRM_BUTTON_RE.test(reply) || wantsPrecheckWrite)) {
    const hasSuggestionCard = outcome.confirmations.some((item) => item && item.tool === 'add_precheck_suggestions');
    if (!hasSuggestionCard) {
      const suggestionTool = findTool(tools, 'add_precheck_suggestions');
      const checks = fallbackSuggestionChecks(diagnosis || latestDiagnosisFromHistory(historyRows));
      if (suggestionTool && checks.length && !toolDenied(auth, suggestionTool)) {
        const args = { checks };
        const created = await createConfirmation(suggestionTool, args);
        outcome.confirmations.push(Object.assign({ title: suggestionTool.title, args: created.args || args }, created));
        reply = wantsPrecheckWrite
          ? '已整理成加查建议卡，点下方「采用并加入清单」后才会加入预检清单，不用就点「不用」。'
          : '结合上面的诊断分析，建议补充以下检查项。点下方「采用并加入清单」后才会加入预检清单，不用就点「不用」。';
      } else if (MISSING_CONFIRM_BUTTON_RE.test(reply)) {
        reply = cleanFalseButtonGuide(reply);
      }
    }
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
      ...(diagnosis ? { diagnosis } : {})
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
    diagnosis,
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
  if (!tool || (!tool.requiresConfirmation && !tool.confirmWhen)) throw badRequest('这个操作不需要确认或已失效');
  const denied = toolDenied(auth, tool);
  if (denied) {
    return { ok: false, tool: tool.name, receipt: '', error: denied, cues: [], data: {} };
  }
  const validationError = validateArguments(tool, verified.a || {});
  if (validationError) throw badRequest(validationError);
  await consumeConfirmation(db, payload.token, 'agent_tool', verified.o);
  const semanticGrant = createSemanticGrant({ orderId: verified.o, storeId: auth.storeId });
  let result;
  try {
    result = await tool.execute(verified.a || {}, {
      orderId: verified.o,
      auth,
      services,
      source: 'confirm',
      semanticGrant,
      confirmToken: payload.token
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
  return {
    ok: !!(result && result.ok),
    tool: tool.name,
    receipt: result && result.receipt ? result.receipt : '',
    error: result && result.error ? result.error : '',
    cues: result && Array.isArray(result.cues) ? result.cues : [],
    data: resultData,
    missing: result && Array.isArray(result.missing) ? result.missing : []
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
    data: node === 'quote' ? quoteCapability.draftForPage(stored.data, auth.storeId) : (stored.data || {}),
    revision: stored.revision || 0,
    updatedAt: stored.updatedAt || null
  };
}

module.exports = {
  runAgent,
  confirmAgentTool,
  undoAgentAction,
  getAgentDraft,
  sanitizeAssistantReply,
  NOTICE_UNAVAILABLE,
  NOTICE_QUOTA_EXHAUSTED
};
