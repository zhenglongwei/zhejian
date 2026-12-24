/* 2026-12-23 端到端验收（AI 对话驱动）：通过统一 agent-chat 对话框驱动整张维修工单，
 * 覆盖接车 → 预检 → 拆检清单/授权 → 车主 package 确认 → 拆检结果/报告 → 报价 → 车主报价确认
 * → 派工/开工/施工留证/完工/送检 → 质检 → 竣工 → 结算 → 交车。车主确认走真实车主专属页。
 * 只进专属测试店，不写数据库；AI 工具做不到的部分如实记录为产品缺口并保留证据。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'ai-teardown-context.json');
const PLATE = process.env.TEST_PLATE || '浙A·AI231';
const LIB = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库';
const PRECHECK_IMAGE = `${LIB}/刹车片检测.png`;
const WORK_IMAGE = `${LIB}/施工场景.png`;
const QUALITY_IMAGE = `${LIB}/车辆前方.jpg`;
const DELIVERY_IMAGE = `${LIB}/车辆右45度.jpg`;
const OWNER_NAME = 'AI测试车主';
const OWNER_PHONE = '13800000016';
const INTAKE_MILEAGE = '32680';
const FINAL_MILEAGE = '32696';
const FUEL_LEVEL = '半箱油';
const BELONGINGS = '无贵重物品';
const DEMAND = '踩刹车时左前轮有金属摩擦异响，怀疑刹车片磨损，要求深度检查并拆检确认';
const SYMPTOM = '低速轻踩刹车时出现金属摩擦声，冷车更明显';
const CERT_NOTE = 'E2E测试店未取得相应维修资质，未签发纸质合格证';
const NO_ROAD_TEST_NOTE = 'E2E测试未做路试：完工后仅做静态制动与紧固复验，未上路行驶';

const TEARDOWN_PART = '左前刹车分泵';
const TEARDOWN_REASON = '预检发现左前刹车片剩余约2mm且踩刹车有金属异响，需拆开确认卡钳导向销与刹车盘';
const TEARDOWN_TARGET = '检查卡钳导向销是否锈蚀卡滞、刹车片与刹车盘磨损情况、分泵是否渗漏';
const AUTH_AMOUNT_CENTS = 20000;
const FEE_TERMS = '拆检费200元，在本店维修时全额抵扣维修费';
const RISKS = '左前卡钳导向销锈蚀或滑丝可能需更换；拆装可能损伤防尘套。';
const TEARDOWN_FINDING = '拆下左前轮检查：刹车片剩余约2mm，卡钳导向销锈蚀卡滞，刹车盘内侧沟槽明显';
const REPAIR_NAME = '左前刹车分泵拆装检修';
const REPAIR_PRICE_CENTS = 15000;
const REPAIR_NOTE = '拆装检修左前刹车分泵，清理并润滑卡钳导向销，复装后路试制动正常';
const FLOW_VERSION = 'teardown-quote-20261223';
const EXPECTED_TOTAL_CENTS = AUTH_AMOUNT_CENTS + REPAIR_PRICE_CENTS;

let gaps = [];

function loadContext() {
  try { return JSON.parse(fs.readFileSync(CONTEXT_FILE, 'utf8')); } catch { return {}; }
}
function saveContext(patch) {
  const next = { ...loadContext(), ...patch, updatedAt: new Date().toISOString() };
  if (patch.gaps) next.gaps = patch.gaps;
  fs.writeFileSync(CONTEXT_FILE, JSON.stringify(next, null, 2));
  return next;
}
async function data(flow) { return (await flow.state()).pageData; }

async function recordGap(flow, stage, code, detail = {}) {
  const gap = { stage, code, detail, at: new Date().toISOString() };
  gaps.push(gap);
  saveContext({ gaps });
  flow.log('product-gap', gap);
  return gap;
}

async function reload(flow, route, id, ready, suffix = '') {
  const url = `/${route}?id=${encodeURIComponent(id)}${suffix}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await flow.mp.reLaunch(url);
    await sleep(500);
    let state = null;
    try { state = await flow.state(); } catch (error) { state = null; }
    if (state && state.route === route) break;
    await sleep(900);
  }
  await flow.waitRoute(route);
  return flow.waitFor(async () => {
    const current = await data(flow);
    return ready(current) ? current : null;
  }, { timeout: 45000, interval: 700, label: `${route} 加载` });
}

async function tapDirect(flow, selector) {
  const element = await (await flow.page()).$(selector);
  if (!element) throw new Error(`找不到可点击元素 ${selector}`);
  await element.tap();
  await sleep(450);
}

async function tapReliable(flow, selector, options = {}) {
  const timeout = options.timeout || 10000;
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const page = await flow.page();
    const element = await page.$(selector);
    if (!element) { await sleep(250); continue; }
    let offset = null;
    try { offset = await element.offset(); } catch (error) { offset = null; }
    if (offset) {
      const scrollTop = await flow.mp.evaluate(() => new Promise((resolve) => {
        wx.createSelectorQuery().selectViewport().scrollOffset((rect) => {
          resolve((rect && Number(rect.scrollTop)) || 0);
        }).exec();
      })).catch(() => 0);
      const viewportTop = offset.top - (Number(scrollTop) || 0);
      if (viewportTop < 100 || viewportTop > 620) {
        const target = Math.max(0, Math.round((Number(scrollTop) || 0) + viewportTop - 280));
        await flow.mp.pageScrollTo(target);
        await sleep(950);
        continue;
      }
    }
    await element.tap();
    flow.log('tap-reliable', { selector, route: await flow.route() });
    await sleep(options.after || 650);
    return;
  }
  throw new Error(`找不到可点击元素 ${selector}`);
}

async function modalConfirm(flow, confirm = true) {
  await flow.mp.evaluate((shouldConfirm) => {
    wx.__e2eModals = wx.__e2eModals || [];
    wx.__e2eOriginalShowModal = wx.__e2eOriginalShowModal || wx.showModal;
    wx.showModal = function capture(options) {
      wx.__e2eModals.push({ title: options.title || '', content: options.content || '' });
      if (options.success) options.success({ confirm: shouldConfirm, cancel: !shouldConfirm });
    };
  }, confirm);
}
async function finishModals(flow) {
  const modals = await flow.mp.evaluate(() => wx.__e2eModals || []);
  await flow.mp.evaluate(() => {
    if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal;
    delete wx.__e2eOriginalShowModal;
  }).catch(() => {});
  return modals;
}

function sanitizeAction(action) {
  const raw = action || {};
  return {
    tool: raw.tool || '',
    title: raw.title || '',
    node: raw.node || '',
    ok: !!raw.ok,
    receipt: raw.receipt || '',
    error: raw.error || '',
    cues: Array.isArray(raw.cues) ? raw.cues : [],
    missingText: raw.missingText || raw.missing || '',
    ownerLink: raw.ownerLink && raw.ownerLink.path ? { scope: raw.ownerLink.scope || '', path: raw.ownerLink.path } : null,
    hasUndo: !!(raw.undo && raw.undo.token)
  };
}
function sanitizeConfirmation(confirmation) {
  const raw = confirmation || {};
  return {
    tool: raw.tool || '',
    title: raw.title || '',
    node: raw.node || '',
    status: raw.status || '',
    statusText: raw.statusText || '',
    receipt: raw.receipt || '',
    error: raw.error || '',
    ownerLink: raw.ownerLink && raw.ownerLink.path ? { scope: raw.ownerLink.scope || '', path: raw.ownerLink.path } : null
  };
}

async function agentHost(flow) {
  const page = await flow.page();
  const host = await page.$('agent-chat');
  if (!host) throw new Error('当前页面没有统一 AI 对话框');
  return host;
}
async function agentData(flow) {
  const host = await agentHost(flow);
  return host.data();
}
async function agentOpen(flow) {
  let host = await agentHost(flow);
  const current = await host.data();
  if (!current.open) {
    if (!(await host.$('.agent-panel'))) {
      const fab = await host.$('.agent-fab');
      if (!fab) throw new Error('找不到 AI 对话入口');
      await fab.tap();
      await sleep(500);
    }
  }
  await flow.waitFor(async () => {
    const h = await agentHost(flow);
    const d = await h.data();
    return d.open ? d : null;
  }, { timeout: 12000, interval: 300, label: 'AI 对话框打开' });
  await flow.waitFor(async () => {
    const d = await agentData(flow);
    return !d.loading ? d : null;
  }, { timeout: 15000, interval: 300, label: 'AI 对话消息加载' }).catch(() => {});
  return agentHost(flow);
}
async function agentClose(flow) {
  const host = await agentHost(flow);
  const close = await host.$('.agent-head__close');
  if (close) { await close.tap(); await sleep(400); }
}
async function clearAttachmentTray(flow) {
  for (let guard = 0; guard < 12; guard += 1) {
    const d = await agentData(flow);
    if (!(d.attachments || []).length) return;
    const host = await agentHost(flow);
    const del = await host.$('.agent-tray__del');
    if (!del) break;
    await del.tap();
    await sleep(300);
  }
}

async function findWaitingConfirmation(flow, matchTool = '') {
  const d = await agentData(flow);
  const messages = d.messages || [];
  for (let mi = messages.length - 1; mi >= 0; mi -= 1) {
    const message = messages[mi];
    const confirmations = (message.agent && message.agent.confirmations) || [];
    for (let ci = confirmations.length - 1; ci >= 0; ci -= 1) {
      const confirmation = confirmations[ci];
      if (confirmation.status === 'waiting' && (!matchTool || confirmation.tool === matchTool)) {
        return { messageId: message.id, index: ci, confirmation };
      }
    }
  }
  return null;
}
async function waitConfirmation(flow, matchTool = '', waitMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    const found = await findWaitingConfirmation(flow, matchTool);
    if (found) return found;
    await sleep(400);
  }
  return null;
}
async function agentConfirmOnce(flow, options = {}) {
  const matchTool = options.matchTool || '';
  const label = options.label || '确认';
  const timeout = options.timeout || 150000;
  const waitMs = options.waitMs === undefined ? 8000 : options.waitMs;
  await agentOpen(flow);
  let target = options.target || null;
  if (!target) {
    const found = await waitConfirmation(flow, matchTool, waitMs);
    if (!found) {
      const d = await agentData(flow);
      const all = (d.messages || []).flatMap((message) =>
        ((message.agent && message.agent.confirmations) || []).map((confirmation, index) => ({
          messageId: message.id, index, ...sanitizeConfirmation(confirmation)
        })));
      throw new Error(`未找到待确认卡片${matchTool ? `（${matchTool}）` : ''}：${JSON.stringify(all)}`);
    }
    target = found;
  }
  // 发送回复后页面会并行刷新数据，等对话区和滚动位置稳定再点，避免点击落在刷新瞬间被吞掉。
  await flow.waitFor(async () => {
    let d = null;
    try { d = await agentData(flow); } catch (error) { return null; }
    return !d.loading && !d.sending ? d : null;
  }, { timeout: 8000, interval: 300, label: `${label} 对话框稳定` }).catch(() => {});
  await sleep(options.target ? 400 : 900);
  const selector = `.agent-confirm--waiting .agent-confirm__btn--primary[data-message-id="${target.messageId}"][data-index="${target.index}"]`;
  const host = await agentHost(flow);
  let btn = await host.$(selector);
  if (!btn) {
    btn = await host.$(`.agent-confirm__btn--primary[data-message-id="${target.messageId}"][data-index="${target.index}"]`);
  }
  if (!btn) throw new Error(`找不到确认按钮 ${selector}`);
  await btn.tap();
  let final = null;
  try {
    final = await flow.waitFor(async () => {
      let d;
      try {
        d = await agentData(flow);
      } catch (error) {
        if (/没有统一 AI 对话框/.test(String(error && error.message))) return { hostGone: true };
        throw error;
      }
      const message = (d.messages || []).find((item) => item.id === target.messageId);
      const confirmation = message && message.agent && message.agent.confirmations
        && message.agent.confirmations[target.index];
      if (!confirmation) return null;
      return confirmation.status !== 'waiting' && !confirmation.busy
        ? { messageId: target.messageId, index: target.index, confirmation }
        : null;
    }, { timeout: Math.min(timeout, 30000), interval: 700, label: `${label} 确认执行` });
  } catch (error) {
    let d = null;
    try { d = await agentData(flow); } catch (inner) { d = null; }
    const message = d && (d.messages || []).find((item) => item.id === target.messageId);
    const confirmation = message && message.agent && message.agent.confirmations
      && message.agent.confirmations[target.index];
    if (confirmation && confirmation.status !== 'waiting' && !confirmation.busy) {
      final = { messageId: target.messageId, index: target.index, confirmation };
    } else {
      const messageAbsent = !message;
      const staleInfo = {
        tool: target.confirmation.tool || '',
        title: target.confirmation.title || '',
        status: 'unknown',
        statusText: messageAbsent ? '对话已切换节点，待回读确认' : '确认后页面已变化，待回读状态',
        receipt: '',
        error: '',
        ownerLink: null,
        messageId: target.messageId,
        index: target.index,
        hostGone: messageAbsent,
        uiStale: true
      };
      flow.log('agent-confirm-stale', { label, ...staleInfo });
      return staleInfo;
    }
  }
  if (final.hostGone) {
    const goneInfo = {
      tool: target.confirmation.tool || '',
      title: target.confirmation.title || '',
      status: 'unknown',
      statusText: '页面已刷新，待回读确认',
      receipt: '',
      error: '',
      ownerLink: null,
      messageId: target.messageId,
      index: target.index,
      hostGone: true
    };
    flow.log('agent-confirm-host-gone', { label, ...goneInfo });
    return goneInfo;
  }
  const info = {
    ...sanitizeConfirmation(final.confirmation),
    messageId: final.messageId,
    index: final.index
  };
  flow.log('agent-confirm', { label, ...info });
  return info;
}

// 确认卡首次点击可能因页面刷新被吞：回读仍为待确认就重新点击，已生效就直接采用回读结果。
async function agentConfirmLatest(flow, options = {}) {
  const maxAttempts = options.attempts || 3;
  let result = null;
  let nextOptions = { ...options };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    result = await agentConfirmOnce(flow, nextOptions);
    if (result && result.status !== 'unknown' && !result.hostGone && !result.uiStale) {
      return attempt > 1 ? { ...result, attempts: attempt } : result;
    }
    if (attempt >= maxAttempts) break;
    await sleep(1000);
    let d = null;
    try { d = await agentData(flow); } catch (error) { d = null; }
    if (!d) {
      try { await agentOpen(flow); d = await agentData(flow); } catch (error) { d = null; }
    }
    if (!d) return result;
    const wanted = options.matchTool || result.tool || '';
    const messages = d.messages || [];
    // 先看刚点的那张确认卡是否已在服务端生效
    if (result.messageId) {
      const original = messages.find((item) => item.id === result.messageId);
      const confirmation = original && original.agent && original.agent.confirmations
        && original.agent.confirmations[result.index];
      if (confirmation && confirmation.status !== 'waiting' && !confirmation.busy) {
        const info = { ...sanitizeConfirmation(confirmation), messageId: result.messageId, index: result.index, attempts: attempt };
        flow.log('agent-confirm', { label: `${options.label || '确认'}（回读已生效）`, ...info });
        return info;
      }
    }
    // 仍未生效：重新找同一工具最新一张待确认卡再点
    let again = null;
    for (let mi = messages.length - 1; mi >= 0 && !again; mi -= 1) {
      const confirmations = (messages[mi].agent && messages[mi].agent.confirmations) || [];
      for (let ci = confirmations.length - 1; ci >= 0; ci -= 1) {
        const confirmation = confirmations[ci];
        if (confirmation.status === 'waiting' && (!wanted || confirmation.tool === wanted)) {
          again = { messageId: messages[mi].id, index: ci, confirmation };
          break;
        }
      }
    }
    if (!again) return result;
    nextOptions = { ...options, target: again, waitMs: 0 };
  }
  return result;
}

async function agentSend(flow, options = {}) {
  const text = options.text || '';
  const image = options.image || '';
  const label = options.label || '发送';
  const timeout = options.timeout || 150000;
  if (text && text.length > 500) throw new Error(`${label} 消息超过 500 字：${text.length}`);
  await agentOpen(flow);
  await flow.waitFor(async () => {
    const d = await agentData(flow);
    return !d.loading && !d.sending ? d : null;
  }, { timeout: 15000, interval: 300, label: `${label} 对话框空闲` });
  await clearAttachmentTray(flow);
  const before = await agentData(flow);
  const beforeIds = new Set((before.messages || []).map((message) => message.id));
  const note = { label, route: await flow.route(), text, image: image ? path.basename(image) : '' };
  try {
    if (image) {
      await flow.useTestImage(image);
      const host = await agentHost(flow);
      const add = await host.$('.agent-bar__add');
      if (!add) throw new Error('找不到对话框照片按钮');
      await add.tap();
      const uploaded = await flow.waitFor(async () => {
        const d = await agentData(flow);
        const attachments = d.attachments || [];
        if (!attachments.length) return null;
        return attachments.every((item) => !item.uploading) ? d : null;
      }, { timeout: 60000, interval: 600, label: `${label} 照片上传` });
      const failed = (uploaded.attachments || []).find((item) => item.uploadError);
      if (failed) throw new Error(`对话框照片上传失败：${JSON.stringify(failed)}`);
      note.attachment = (uploaded.attachments || []).map((item) => ({ url: item.url, previewUrl: item.previewUrl }));
    }
    if (text) {
      const host = await agentHost(flow);
      const input = await host.$('.agent-bar__input');
      if (!input) throw new Error('找不到对话框输入框');
      await input.input(text);
      await flow.waitFor(async () => {
        const d = await agentData(flow);
        return String(d.text || '') === text ? d : null;
      }, { timeout: 8000, interval: 250, label: `${label} 输入同步` }).catch(async () => {
        const d = await agentData(flow);
        if (String(d.text || '').trim() !== text.trim()) {
          throw new Error(`输入框内容未同步：${JSON.stringify(d.text)}`);
        }
      });
    }
    const host = await agentHost(flow);
    const sendBtn = await host.$('.agent-bar__send');
    if (!sendBtn) throw new Error('找不到对话框发送按钮');
    await sendBtn.tap();
    const after = await flow.waitFor(async () => {
      const d = await agentData(flow);
      const messages = d.messages || [];
      const freshAi = messages.filter((message) => message.role === 'ai' && !beforeIds.has(message.id));
      if (!freshAi.length) return null;
      const lastAi = freshAi[freshAi.length - 1];
      if (['done', 'error'].includes(lastAi.status) && !d.sending) return d;
      return null;
    }, { timeout, interval: 700, label: `${label} AI 回复` });
    const newMessages = (after.messages || []).filter((message) => !beforeIds.has(message.id));
    const aiMessage = [...newMessages].reverse().find((message) => message.role === 'ai');
    const userMessage = [...newMessages].find((message) => message.role === 'user');
    const result = {
      label,
      route: note.route,
      text,
      image: note.image,
      attachment: note.attachment || null,
      userText: (userMessage && userMessage.text) || '',
      reply: (aiMessage && aiMessage.text) || '',
      status: (aiMessage && aiMessage.status) || '',
      notice: (aiMessage && aiMessage.notice) || '',
      actions: (((aiMessage && aiMessage.agent && aiMessage.agent.actions) || []).map(sanitizeAction)),
      confirmations: (((aiMessage && aiMessage.agent && aiMessage.agent.confirmations) || []).map(sanitizeConfirmation)),
      messageId: (aiMessage && aiMessage.id) || ''
    };
    flow.log('agent-send', {
      ...note,
      status: result.status,
      notice: result.notice,
      reply: result.reply,
      actions: result.actions,
      confirmations: result.confirmations
    });
    if (result.status === 'error') flow.log('agent-reply-error', { label, reply: result.reply, notice: result.notice });
    return result;
  } finally {
    if (image) await flow.restoreChooseMedia().catch(() => {});
  }
}

async function confirmTool(flow, tool, label, options = {}) {
  const target = await waitConfirmation(flow, tool, options.waitMs === undefined ? 8000 : options.waitMs);
  if (!target) return null;
  return agentConfirmLatest(flow, {
    target,
    label,
    waitMs: 0,
    timeout: options.timeout || 150000
  });
}

async function explicitConfirmRetry(flow, options = {}) {
  const res = await agentSend(flow, {
    label: options.label,
    text: options.text,
    image: options.image
  });
  flow.log('agent-explicit-attempt', {
    label: options.label,
    reply: res.reply,
    actions: res.actions,
    confirmations: res.confirmations
  });
  const confirm = await confirmTool(flow, options.tool, options.confirmLabel || `确认${options.label}`, {
    waitMs: options.waitMs || 8000,
    timeout: options.timeout
  });
  return { res, confirm };
}

function allChecklistItems(state) {
  return (state.checklist || []).flatMap((group) => group.items || []);
}
function precheckDone(state) {
  return !!(state.precheckCompleted || (state.order && state.order.precheckCompletedAt));
}
async function inspectReload(flow, context) {
  return reload(flow, 'pages/inspect/index', context.orderId,
    (state) => state.checklist && state.checklist.length && state.intake && state.order);
}

async function createOrder(flow, context) {
  if (context.orderId && context.flowVersion === FLOW_VERSION) return context;
  if (context.orderId) {
    const archived = path.join(EVIDENCE_DIR, `ai-teardown-context.prev-${Date.now()}.json`);
    fs.copyFileSync(CONTEXT_FILE, archived);
    fs.rmSync(CONTEXT_FILE, { force: true });
    gaps = [];
    flow.log('context-archived', { previousOrderId: context.orderId, archived, reason: '旧流程工单不含正式检测费，需要新流程工单' });
    context = {};
  }
  await flow.ensureTestStore();
  await flow.mp.reLaunch('/pages/workbench/index');
  await flow.waitRoute('pages/workbench/index');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.perm && current.perm.orderCreate ? current : null;
  }, { timeout: 30000, label: '工作台权限加载' });
  await flow.mp.pageScrollTo(10000);
  await sleep(900);
  await tapDirect(flow, '.wb-intake');
  await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
  const orderId = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.orderId || (current.order && current.order.id) || null;
  }, { timeout: 30000, label: '新建工单' });
  saveContext({ orderId, plate: PLATE, stage: 'created', flowVersion: FLOW_VERSION });
  return loadContext();
}

async function aiIntake(flow, context) {
  let s = await inspectReload(flow, context);
  const done = (state) => {
    const order = state.order || {};
    return order.plate === PLATE && order.ownerName === OWNER_NAME && order.ownerPhone === OWNER_PHONE
      && String(order.mileage || '').replace(/[^0-9]/g, '') === INTAKE_MILEAGE
      && String(order.demand || '').includes('金属摩擦')
      && String(order.fuelLevel || '').includes('半箱')
      && String(order.symptomCondition || '').includes('金属摩擦')
      && String(state.intake.brand || '').includes('大众')
      && String(state.intake.model || '').includes('朗逸')
      && String(state.intake.modelYear || '').includes('2024')
      && String(state.intake.vin || '') === 'LSVAA123456789012';
  };
  if (done(s)) {
    flow.log('ai-intake-already-done', { plate: s.order.plate, ownerPhone: s.order.ownerPhone, intake: s.intake });
    saveContext({ stage: 'intake' });
    return s;
  }
  const text = `接车登记。车主诉求是${DEMAND}。车牌${PLATE}，车主${OWNER_NAME}，电话${OWNER_PHONE}，进店里程${INTAKE_MILEAGE}公里，油量${FUEL_LEVEL}，随车物品${BELONGINGS}，故障条件${SYMPTOM}。车型是大众朗逸2024款，VIN码LSVAA123456789012。请把接车信息写入本工单。`;
  let res = await agentSend(flow, { text, label: 'AI 接车登记' });
  s = await inspectReload(flow, context);
  if (!done(s)) {
    flow.log('ai-intake-incomplete', { reply: res.reply, actions: res.actions, order: {
      plate: s.order.plate, ownerName: s.order.ownerName, ownerPhone: s.order.ownerPhone,
      mileage: s.order.mileage, demand: s.order.demand
    } });
    res = await agentSend(flow, {
      label: 'AI 接车登记补充',
      text: `请补全接车信息：车牌${PLATE}，车主${OWNER_NAME}，电话${OWNER_PHONE}，进店里程${INTAKE_MILEAGE}公里，油量${FUEL_LEVEL}，随车物品${BELONGINGS}，车主诉求是${DEMAND}，故障条件${SYMPTOM}。车型是大众朗逸2024款，VIN码LSVAA123456789012。`
    });
    s = await inspectReload(flow, context);
  }
  const order = s.order || {};
  await flow.assert(order.plate === PLATE && order.ownerName === OWNER_NAME && order.ownerPhone === OWNER_PHONE,
    'AI 接车：车牌、车主与电话已写入并回读', {
      plate: order.plate, ownerName: order.ownerName, ownerPhone: order.ownerPhone
    });
  await flow.assert(String(order.mileage || '').replace(/[^0-9]/g, '') === INTAKE_MILEAGE,
    'AI 接车：进店里程已写入并回读', { mileage: order.mileage });
  await flow.assert(String(order.demand || '').includes('金属摩擦')
    && String(order.fuelLevel || '').includes('半箱')
    && String(order.symptomCondition || '').includes('金属摩擦'),
    'AI 接车：诉求、油量与故障条件已写入', {
    demand: order.demand, fuelLevel: order.fuelLevel, symptomCondition: order.symptomCondition
  });
  const intakeVehicle = {
    brand: s.intake.brand || '', model: s.intake.model || '',
    modelYear: s.intake.modelYear || '', vin: s.intake.vin || ''
  };
  await flow.assert(intakeVehicle.brand.includes('大众') && intakeVehicle.model.includes('朗逸')
    && intakeVehicle.modelYear.includes('2024') && intakeVehicle.vin === 'LSVAA123456789012',
    'AI 接车：车型/年款/VIN 已写入并回读', intakeVehicle);
  await flow.screenshot('300-ai-intake');
  saveContext({ stage: 'intake' });
  return s;
}

async function aiPrecheck(flow, context) {
  let s = await inspectReload(flow, context);
  if (precheckDone(s)) {
    flow.log('ai-precheck-already-done', { orderId: context.orderId });
    saveContext({ stage: 'precheck-completed' });
    return s;
  }
  const key = 'c_brake_thickness';
  const itemOf = (state, itemKey) => allChecklistItems(state).find((item) => item.key === itemKey) || {};
  const hasBoundPhoto = (state) => {
    const current = itemOf(state, key);
    return (state.photos || []).some((photo) => photo.url && photo.itemKey === key)
      || (current.boundPhotos || []).some((photo) => photo.url);
  };
  let row = itemOf(s, key);
  let abnormalRes = null;
  if (row.result !== 'abnormal' || !hasBoundPhoto(s)) {
    abnormalRes = await agentSend(flow, {
      label: 'AI 预检异常与现场照片',
      image: PRECHECK_IMAGE,
      text: `预检发现：左前刹车片剩余约2mm，踩刹车有金属摩擦声，必须尽快处理。请把预检项「刹车片/刹车盘厚度」记为异常（abnormal），处理结论选现在必须处理（now），具体部位写「左前刹车片」，现象说明写「左前刹车片剩余约2mm，磨损接近极限，踩刹车有金属摩擦声」。把刚上传的附件照片绑定为这个异常项的现场照片：bodyPart 写「左前刹车片」，caption 写「左前刹车片剩余约2mm」。另外请打开举升。`
    });
    s = await inspectReload(flow, context);
    row = itemOf(s, key);
    if (row.result !== 'abnormal' || !hasBoundPhoto(s)) {
      flow.log('ai-precheck-abnormal-incomplete', { reply: abnormalRes.reply, actions: abnormalRes.actions });
      abnormalRes = await agentSend(flow, {
        label: 'AI 预检异常补充',
        image: PRECHECK_IMAGE,
        text: '请把预检项「刹车片/刹车盘厚度」记为异常（abnormal），处理结论现在必须处理（now），具体部位左前刹车片，现象说明写左前刹车片剩余约2mm且踩刹车有金属摩擦声；并用 update_precheck_item 的 photos 参数把刚上传的这张附件照片绑定到该项（bodyPart 写左前刹车片，caption 写左前刹车片剩余约2mm）；如果需要先举升也请打开举升。'
      });
      s = await inspectReload(flow, context);
      row = itemOf(s, key);
    }
  }
  await flow.assert(row.result === 'abnormal' && row.handling === 'now'
    && String(row.bodyPart || '').includes('左前') && String(row.note || '').includes('2mm'),
    'AI 预检：刹车片项已记为异常且带处理结论/部位/说明', {
    result: row.result, handling: row.handling, bodyPart: row.bodyPart, note: row.note
  });
  await flow.assert(s.liftDone === true, 'AI 预检：举升已打开', { liftDone: s.liftDone });
  s = await inspectReload(flow, context);
  row = itemOf(s, key);
  const boundPhotos = (s.photos || []).filter((photo) => photo.url && photo.itemKey === key);
  flow.log('precheck-abnormal-binding-check', {
    itemResult: row.result, boundPhotos: boundPhotos.length,
    photosOnOrder: (s.photos || []).map((photo) => ({
      itemKey: photo.itemKey, hasUrl: !!photo.url, bodyPart: photo.bodyPart || '', caption: photo.caption || ''
    }))
  });
  await flow.assert(boundPhotos.length > 0 && boundPhotos.every((photo) => !!photo.url)
    && boundPhotos.every((photo) => !!photo.bodyPart),
    'AI 预检：异常项已绑定现场照片（含地址与部位）', {
    boundPhotos: boundPhotos.map((photo) => ({
      id: photo.id, itemKey: photo.itemKey, url: photo.url, bodyPart: photo.bodyPart, caption: photo.caption
    }))
  });
  await flow.screenshot('301-ai-precheck-abnormal');

  let remainingNames = [];
  let beforeFillCount = allChecklistItems(await inspectReload(flow, context))
    .filter((item) => item.requiredNow && item.result).length;
  let hallucinationGapRecorded = false;
  let needsCorrection = false;
  for (let round = 0; round < 24; round += 1) {
    s = await inspectReload(flow, context);
    remainingNames = allChecklistItems(s)
      .filter((item) => item.requiredNow && !item.result && item.key !== key)
      .map((item) => item.name);
    if (!remainingNames.length) break;
    const batch = remainingNames.slice(0, 3);
    const text = needsCorrection
      ? `系统显示这些项当前仍是未检查状态（刚才没有写入成功）：${batch.join('、')}。请真正调用 update_precheck_item，逐项把 ${batch.map((name) => `name=${name}、result=normal`).join('；')} 写入，完成后再回复，不要只回复文字。`
      : `其余必检项都正常。请把以下必检项分别记为正常（举升已打开）：${batch.join('、')}。刹车片/刹车盘厚度保持异常不动，先不要完成预检。`;
    const fillRes = await agentSend(flow, {
      label: `AI 预检补齐必检项-${round + 1}`,
      text
    });
    flow.log('precheck-fill-round', {
      round: round + 1, names: batch, text, reply: fillRes.reply, actions: fillRes.actions
    });
    s = await inspectReload(flow, context);
    const recordedNow = allChecklistItems(s).filter((item) => item.requiredNow && item.result).length;
    flow.log('precheck-fill-progress', { round: round + 1, recordedBefore: beforeFillCount, recordedAfter: recordedNow });
    if (recordedNow === beforeFillCount) {
      if (fillRes.actions.length === 0 && !hallucinationGapRecorded) {
        hallucinationGapRecorded = true;
        await recordGap(flow, 'precheck', 'ai_claims_normal_items_written_without_tool_call', {
          requested: batch,
          reply: fillRes.reply,
          actions: fillRes.actions,
          recordedBefore: beforeFillCount,
          recordedAfter: recordedNow,
          note: 'AI 回复已完成但仍无任何工具动作、页面未变化；系统显示仍未记录后再次明确要求工具写入才成功'
        });
      }
      needsCorrection = true;
    } else {
      needsCorrection = false;
    }
    beforeFillCount = recordedNow;
  }
  s = await inspectReload(flow, context);
  const stillLeft = allChecklistItems(s)
    .filter((item) => item.requiredNow && !item.result).map((item) => item.name);
  if (stillLeft.length) throw new Error(`AI 未能补齐必检项：${stillLeft.join('、')}`);
  flow.log('precheck-required-filled', { recorded: allChecklistItems(s).filter((item) => item.result).length });

  let completeRes = await agentSend(flow, {
    label: 'AI 发起完成预检',
    text: '其余必检项已补齐，刹车片异常项已绑定现场照片。请现在调用 complete_precheck 发起完成预检，并生成给我确认的确认卡。'
  });
  let completeConfirm = await confirmTool(flow, 'complete_precheck', '确认完成预检', { waitMs: 5000 });
  if (!completeConfirm) {
    flow.log('ai-precheck-complete-no-confirm', {
      reply: completeRes.reply, actions: completeRes.actions, confirmations: completeRes.confirmations
    });
    completeRes = await agentSend(flow, {
      label: 'AI 发起完成预检补充',
      text: '请调用 complete_precheck 发起完成预检（所有必检项已记录，刹车片异常项已绑定现场照片），生成确认卡。'
    });
    completeConfirm = await confirmTool(flow, 'complete_precheck', '确认完成预检（补充）', { waitMs: 8000 });
  }
  if (!completeConfirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'complete_precheck',
      label: 'AI 发起完成预检纠正',
      confirmLabel: '确认完成预检（纠正）',
      text: '系统显示预检尚未完成。请真正调用 complete_precheck 工具发起完成预检并生成确认卡，不要只回复文字。'
    });
    completeRes = retry.res;
    completeConfirm = retry.confirm;
  }
  if (!completeConfirm) {
    throw new Error(`AI 未能发起完成预检确认卡：${JSON.stringify({
      reply: completeRes.reply, actions: completeRes.actions, confirmations: completeRes.confirmations
    })}`);
  }
  if (completeConfirm.status !== 'done' && !completeConfirm.hostGone) {
    throw new Error(`完成预检失败：${completeConfirm.error || completeConfirm.status}`);
  }
  s = await inspectReload(flow, context);
  if (!precheckDone(s)) {
    const extra = await agentSend(flow, { label: 'AI 预检完成复核', text: '请检查预检状态；如仍未完成，请调用 complete_precheck。' });
    const extraTarget = await waitConfirmation(flow, 'complete_precheck', 6000);
    if (extraTarget) {
      const extraConfirm = await agentConfirmLatest(flow, { target: extraTarget, label: '确认完成预检（复核）', waitMs: 0 });
      if (extraConfirm.status !== 'done') throw new Error(`预检完成失败：${extraConfirm.error || extraConfirm.status}`);
    } else {
      throw new Error(`AI 未完成预检：${JSON.stringify({ reply: extra.reply, actions: extra.actions, confirmations: extra.confirmations })}`);
    }
    s = await inspectReload(flow, context);
  }
  if (!precheckDone(s)) throw new Error('AI 预检仍显示未完成');
  const completedRow = itemOf(s, key);
  await flow.assert(completedRow.result === 'abnormal' && completedRow.handling === 'now'
    && String(completedRow.note || '').includes('2mm'),
    'AI 预检完成后异常项仍保持异常', {
    result: completedRow.result, handling: completedRow.handling, bodyPart: completedRow.bodyPart, note: completedRow.note
  });
  const completedPhotos = (s.photos || []).filter((photo) => photo.url && photo.itemKey === key);
  await flow.assert(completedPhotos.length > 0, 'AI 预检完成后异常项仍绑定现场照片', {
    boundPhotos: completedPhotos.map((photo) => ({ id: photo.id, itemKey: photo.itemKey, url: photo.url }))
  });
  await flow.assert(precheckDone(s), 'AI 预检已完成', {
    precheckCompleted: s.precheckCompleted,
    precheckCompletedAt: s.order && s.order.precheckCompletedAt
  });
  await flow.screenshot('303-ai-precheck-completed');
  saveContext({ stage: 'precheck-completed' });
  return s;
}

async function aiTeardownAuth(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (!s.order.precheckCompletedAt) throw new Error('预检未完成，无法进入拆检');
  const state = await flow.state();
  if (state.route !== 'pages/teardown/index') {
    await flow.tapText('进入拆检', { exact: false });
    await flow.waitRoute('pages/teardown/index', { timeout: 30000 });
  }
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.view && !current.loading ? current : null;
  }, { timeout: 45000, interval: 700, label: '拆检页加载' });
  await flow.assert(s.orderId === context.orderId, '拆检页归属本工单');
  const itemOf = (stateData) => {
    const fromView = ((stateData.view && stateData.view.items) || []).find((row) => row.part === TEARDOWN_PART);
    return fromView || (stateData.items || []).find((row) => row.part === TEARDOWN_PART) || null;
  };
  let item = itemOf(s);
  if (!item) {
    const res = await agentSend(flow, {
      label: 'AI 登记拆检清单',
      text: `请登记一条拆检清单：部位「${TEARDOWN_PART}」；为什么必须拆：${TEARDOWN_REASON}；拆完检查什么：${TEARDOWN_TARGET}；来源按手工登记。`
    });
    s = await flow.waitFor(async () => {
      const d = await data(flow);
      return itemOf(d) ? d : null;
    }, { timeout: 8000, interval: 500, label: '拆检清单页面刷新' }).catch(async () =>
      reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading));
    item = itemOf(s);
    if (!item) {
      flow.log('ai-teardown-item-incomplete', { reply: res.reply, actions: res.actions });
      await agentSend(flow, {
        label: 'AI 登记拆检清单补充',
        text: `请在拆检清单新增一个手工登记部位：「${TEARDOWN_PART}」，原因写「${TEARDOWN_REASON}」，检查目标写「${TEARDOWN_TARGET}」。`
      });
      s = await reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading);
      item = itemOf(s);
    }
    if (!item) throw new Error('AI 未能登记拆检部位');
    await flow.assert(String(item.reason || '').includes('刹车') && String(item.inspectTarget || '').includes('导向销'),
      'AI 拆检：清单部位/原因/检查目标已写入', {
      part: item.part, source: item.source, reason: item.reason, inspectTarget: item.inspectTarget
    });
    saveContext({ teardownItemId: item.id });
    await flow.screenshot('304-ai-teardown-item');
  } else {
    flow.log('ai-teardown-item-already-exists', { part: item.part });
  }

  s = await reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading);
  let auth = (s.authorizations || []).find((row) => row.status === 'pending' || row.status === 'confirmed');
  let authLink = context.packageOwnerPath || '';
  if (!auth) {
    let res = await agentSend(flow, {
      label: 'AI 发起拆检授权',
      text: `请针对拆检部位「${TEARDOWN_PART}」发起拆检授权：拆检费200元；费用约定「${FEE_TERMS}」；可预见风险「${RISKS}」；确认方式走车主小程序确认，不要代录。`
    });
    let confirm = await confirmTool(flow, 'create_teardown_authorization', '确认发起拆检授权', { waitMs: 5000 });
    if (!confirm) {
      flow.log('ai-teardown-auth-no-confirm', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
      res = await agentSend(flow, {
        label: 'AI 发起拆检授权补充',
        text: `请调用 create_teardown_authorization 工具：amountYuan=200，feeTerms「${FEE_TERMS}」，risks「${RISKS}」，parts=["${TEARDOWN_PART}"]，confirmChannel 用 pending（车主小程序确认）；只使用这些参数，生成等待我确认的确认卡，不要只回复文字。`
      });
      confirm = await confirmTool(flow, 'create_teardown_authorization', '确认发起拆检授权（补充）', { waitMs: 6000 });
    }
    if (!confirm) throw new Error('AI 未能创建拆检授权确认卡');
    if (confirm.status !== 'done' && !confirm.hostGone && !confirm.uiStale) throw new Error(`AI 发起拆检授权失败：${confirm.error || confirm.status}`);
    if (confirm.ownerLink && confirm.ownerLink.path) authLink = confirm.ownerLink.path;
    s = await flow.waitFor(async () => {
      const d = await data(flow);
      return (d.authorizations || []).some((row) => row.status === 'pending' || row.status === 'confirmed') ? d : null;
    }, { timeout: 15000, interval: 600, label: '拆检授权页面刷新' }).catch(async () =>
      reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading && (x.authorizations || []).length > 0));
    auth = (s.authorizations || []).find((row) => row.status === 'pending' || row.status === 'confirmed');
    if (!authLink && s.sharePath) authLink = s.sharePath;
  }
  if (!auth) throw new Error('AI 未能发起拆检授权记录');
  const amountCents = Number(auth.amount !== undefined ? auth.amount : auth.amountCents);
  const authParts = (auth.parts || []).map((row) => (typeof row === 'string' ? row : (row && row.part) || ''));
  await flow.assert(amountCents === AUTH_AMOUNT_CENTS && String(auth.feeTerms || '').includes('200')
    && String(auth.feeTerms || '').includes('抵扣') && authParts.includes(TEARDOWN_PART),
    'AI 拆检授权：金额/费用约定/部位正确', {
    amount: amountCents, feeTerms: auth.feeTerms, parts: authParts, status: auth.status
  });
  const currentItem = itemOf(s) || {};
  if (auth.status !== 'confirmed') {
    await flow.assert(currentItem.recordable !== true, '车主未确认前拆检结果不可录入', {
      recordable: currentItem.recordable, status: auth.status
    });
  }
  if (!authLink && auth.status === 'pending') {
    await flow.waitFor(async () => {
      const d = await data(flow);
      return d.sharePath && d.sharePath.startsWith('/pages/owner/package/index?token=') ? d : null;
    }, { timeout: 8000, interval: 600, label: '车主 package 链接' }).then((d) => { authLink = d.sharePath; }).catch(() => {});
  }
  if (!authLink && auth.status === 'pending') {
    await recordGap(flow, 'teardown', 'package_owner_link_missing_after_ai_auth', {
      authId: auth.id, confirmations: 'create_teardown_authorization 已完成但未返回车主链接'
    });
    throw new Error('拆检授权已发起但缺少车主 package 确认链接');
  }
  saveContext({
    authorizationId: auth.id,
    authAmountCents: amountCents,
    authFeeTerms: auth.feeTerms || '',
    packageOwnerPath: authLink || context.packageOwnerPath || '',
    stage: 'teardown-auth'
  });
  await flow.screenshot('305-ai-teardown-auth');
}

async function ownerConfirmPackage(flow, context) {
  if (!context.packageOwnerPath) throw new Error('缺少车主 package 确认路径');
  await flow.mp.reLaunch(context.packageOwnerPath);
  await flow.waitRoute('pages/owner/package/index', { timeout: 30000 });
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && !current.loading ? current : null;
  }, { timeout: 45000, interval: 700, label: '车主 package 页加载' });
  const auth = s.detail.authorization || {};
  await flow.assert(Number(auth.amount) === AUTH_AMOUNT_CENTS, '车主端看到拆检授权金额 200 元', { amount: auth.amount });
  if (context.authFeeTerms) {
    await flow.assert(auth.feeTerms === context.authFeeTerms, '车主端看到与工单一致的拆检费用约定', {
      feeTerms: auth.feeTerms
    });
  }
  await flow.assert((s.detail.items || []).some((row) => row.part === TEARDOWN_PART),
    '车主端看到拆检部位', { parts: (s.detail.items || []).map((row) => row.part) });
  if (auth.status === 'confirmed') {
    flow.log('owner-package-already-confirmed', { confirmedAt: auth.confirmedAt });
    saveContext({ stage: 'package-confirmed', packageConfirmedAt: auth.confirmedAt || '' });
    return;
  }
  await flow.assert(s.detail.canConfirm === true, '车主端可确认拆检');
  await flow.tapSelector('#owner-package-agree', { timeout: 10000 });
  await flow.waitFor(async () => (await data(flow)).agreed === true, { timeout: 10000, label: '勾选同意拆检' });
  await flow.screenshot('306-owner-package-agree');
  await modalConfirm(flow, true);
  await flow.tapSelector('.package-btn', { timeout: 10000 });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.authorization
      && current.detail.authorization.status === 'confirmed' && !current.loading ? current : null;
  }, { timeout: 60000, interval: 800, label: '车主确认拆检' });
  const modals = await finishModals(flow);
  flow.log('owner-package-modal', { modals });
  await flow.assert(s.detail.authorization.status === 'confirmed', '拆检授权已由车主确认', {
    confirmedAt: s.detail.authorization.confirmedAt
  });
  await flow.screenshot('307-owner-package-confirmed');
  saveContext({ stage: 'package-confirmed', packageConfirmedAt: s.detail.authorization.confirmedAt || '' });
}

async function aiTeardownResults(flow, context) {
  let s = await reload(flow, 'pages/teardown/index', context.orderId,
    (x) => x.view && !x.loading && (x.recordRows || []).length > 0);
  const itemOf = (state) => ((state.view && state.view.items) || []).find((row) => row.part === TEARDOWN_PART) || {};
  let saved = itemOf(s);
  if (saved.result !== 'abnormal' || !(saved.photos || []).some((photo) => photo.url)) {
    let res = await agentSend(flow, {
      label: 'AI 记录拆检异常结果与报告',
      image: PRECHECK_IMAGE,
      text: `拆检结果：${TEARDOWN_PART}发现异常。现象是${TEARDOWN_FINDING}。请把「${TEARDOWN_PART}」的拆检结果记为异常（abnormal），finding 写上述现象，现场照片使用我刚上传的附件照片；保存后请发起发布拆检报告。`
    });
    flow.log('ai-teardown-result-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
    s = await flow.waitFor(async () => {
      const d = await data(flow);
      const current = itemOf(d);
      return current.result === 'abnormal' && (current.photos || []).some((photo) => photo.url) ? d : null;
    }, { timeout: 12000, interval: 600, label: '拆检结果页面刷新' }).catch(async () =>
      reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading));
    saved = itemOf(s);
    if (saved.result !== 'abnormal' || !(saved.photos || []).some((photo) => photo.url)) {
      res = await agentSend(flow, {
        label: 'AI 记录拆检异常补充',
        image: PRECHECK_IMAGE,
        text: `请记录拆检结果：部位「${TEARDOWN_PART}」异常（abnormal），finding 写「${TEARDOWN_FINDING}」，照片使用刚上传的这张附件照片。`
      });
      s = await reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading);
      saved = itemOf(s);
    }
  }
  await flow.assert(saved.result === 'abnormal' && String(saved.finding || '').includes('刹车片')
    && (saved.photos || []).some((photo) => photo.url), 'AI 拆检：异常结果/现象/照片已写入', {
    result: saved.result, finding: saved.finding, photos: (saved.photos || []).length
  });
  await flow.screenshot('308-ai-teardown-result');

  const sNow = await reload(flow, 'pages/teardown/index', context.orderId, (x) => x.view && !x.loading);
  const openSymptomItems = ((sNow.view && sNow.view.items) || [])
    .filter((row) => row.part !== TEARDOWN_PART && !row.result)
    .map((row) => ({ part: row.part, source: row.source, recordable: row.recordable }));
  flow.log('teardown-open-symptom-items', {
    items: openSymptomItems,
    note: '未授权的症状项不阻塞拆检报告发布，无需删除'
  });

  let target = null;
  if (!sNow.latestReport || sNow.latestReport.version < 1) {
    target = await waitConfirmation(flow, 'publish_teardown_report', 2000).catch(() => null);
  }
  let publishConfirm = null;
  if (target) {
    publishConfirm = await agentConfirmLatest(flow, { target, label: '确认发布拆检报告', waitMs: 0 });
  } else if (!sNow.latestReport || sNow.latestReport.version < 1) {
    let res = await agentSend(flow, { label: 'AI 发布拆检报告', text: '请发布拆检报告。' });
    publishConfirm = await confirmTool(flow, 'publish_teardown_report', '确认发布拆检报告', { waitMs: 6000 });
    if (!publishConfirm) {
      res = await agentSend(flow, {
        label: 'AI 发布拆检报告纠正',
        text: '请调用 publish_teardown_report 发布拆检报告，并生成给我确认的确认卡（拆检部位结果已全部记录）。'
      });
      publishConfirm = await confirmTool(flow, 'publish_teardown_report', '确认发布拆检报告（纠正）', { waitMs: 6000 });
      if (!publishConfirm) {
        throw new Error(`AI 未发起发布拆检报告：${JSON.stringify({ reply: res.reply, actions: res.actions, confirmations: res.confirmations })}`);
      }
    }
  }
  if (publishConfirm && publishConfirm.status !== 'done' && !publishConfirm.hostGone && !publishConfirm.uiStale) {
    throw new Error(`发布拆检报告失败：${publishConfirm.error || publishConfirm.status}`);
  }
  s = await reload(flow, 'pages/teardown/index', context.orderId,
    (x) => x.view && !x.loading && x.latestReport && x.latestReport.version >= 1);
  await flow.assert(s.latestReport.summary && s.latestReport.summary.abnormal >= 1,
    'AI 拆检报告：已发布且汇总包含异常项', { version: s.latestReport.version, summary: s.latestReport.summary });
  let reportPath = (publishConfirm && publishConfirm.ownerLink && publishConfirm.ownerLink.path)
    || context.teardownReportPath || '';
  if (!reportPath) {
    reportPath = await flow.waitFor(async () => {
      const d = await data(flow);
      return d.sharePath && d.sharePath.startsWith('/pages/owner/teardown/index?token=') ? d.sharePath : null;
    }, { timeout: 6000, interval: 500, label: '拆检报告车主路径' }).catch(() => '');
  }
  if (!reportPath && publishConfirm) {
    await recordGap(flow, 'teardown', 'teardown_report_owner_link_missing', {
      version: s.latestReport.version, note: '拆检报告已发布但对话确认结果未返回车主查看路径'
    });
  }
  await flow.screenshot('309-ai-teardown-report');
  saveContext({
    teardownReportPath: reportPath,
    teardownReportVersion: s.latestReport.version,
    stage: 'teardown-report-published'
  });
}

async function assertIssuedMainQuote(flow, context, mainQuote, label) {
  const lines = (mainQuote.lines || []).map((line) => ({
    id: line.id, kind: line.kind || 'repair', name: line.name, price: line.price,
    qty: line.qty, supplyType: line.supplyType, feeTerms: line.feeTerms || ''
  }));
  await flow.assert(['sent', 'confirmed'].includes(mainQuote.status), `${label}：主报价已发出待车主确认`, {
    quoteId: mainQuote.id, status: mainQuote.status, total: mainQuote.total
  });
  await flow.assert(mainQuote.diagnosticAuthorizationId === context.authorizationId,
    `${label}：主报价关联车主已确认的拆检授权`, {
    diagnosticAuthorizationId: mainQuote.diagnosticAuthorizationId, expected: context.authorizationId
  });
  await flow.assert(Number(mainQuote.total) === EXPECTED_TOTAL_CENTS,
    `${label}：主报价合计为 350 元（检测费200+维修150）`, { total: mainQuote.total });
  await flow.assert(lines.length === 2, `${label}：主报价恰好两行（检测费首行+维修行）`, { lines });
  const inspection = lines[0] || {};
  await flow.assert(inspection.kind === 'inspection' && inspection.name === '深度诊断/拆检费'
    && Number(inspection.price) === AUTH_AMOUNT_CENTS && Number(inspection.qty) === 1
    && String(inspection.feeTerms || '').trim() === String(context.authFeeTerms || FEE_TERMS).trim(),
    `${label}：主报价首行为正式深度诊断/拆检费并锁定授权条款`, inspection);
  const inspections = lines.filter((line) => line.kind === 'inspection');
  await flow.assert(inspections.length === 1, `${label}：主报价没有重复检测费行`, {
    inspectionCount: inspections.length
  });
  const repairs = lines.filter((line) => line.kind === 'repair');
  await flow.assert(repairs.length === 1 && repairs[0].name === REPAIR_NAME
    && Number(repairs[0].price) === REPAIR_PRICE_CENTS && Number(repairs[0].qty) === 1
    && repairs[0].supplyType === 'service',
    `${label}：主报价维修行名称/数量/单价/供应方式正确`, repairs);
  return lines;
}

async function aiQuote(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.mainQuote && ['sent', 'confirmed'].includes(s.order.mainQuote.status)) {
    if (!context.quoteOwnerPath) throw new Error('报价已发出但缺少车主报价路径');
    const sentLines = await assertIssuedMainQuote(flow, context, s.order.mainQuote, 'AI 报价（已发出回读）');
    flow.log('quote-issued-summary', {
      quoteId: s.order.mainQuote.id, status: s.order.mainQuote.status,
      total: s.order.mainQuote.total, lines: sentLines, quoteOwnerPath: context.quoteOwnerPath
    });
    await flow.screenshot('312-ai-quote-issued');
    flow.log('ai-quote-already-sent', { status: s.order.mainQuote.status });
    saveContext({
      stage: 'quote-sent',
      quoteId: s.order.mainQuote.id,
      quoteTotalCents: s.order.mainQuote.total,
      quoteOwnerPath: context.quoteOwnerPath
    });
    return;
  }
  const state = await flow.state();
  if (state.route !== 'pages/quote/edit/index') {
    await flow.tapText('新建报价', { exact: true });
    await flow.waitRoute('pages/quote/edit/index', { timeout: 30000 });
  }
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && Array.isArray(current.lines) && !current.linesPreparing
      && !current.draftLoading && current.canWrite !== false ? current : null;
  }, { timeout: 90000, interval: 700, label: '报价页加载' });

  const quoteReady = (current) => current.order && Array.isArray(current.lines)
    && !current.linesPreparing && !current.draftLoading && current.canWrite !== false;
  const draftLines = (d) => (d.lines || []).map((line) => ({
    name: line.name, price: Number(line.price), qty: Number(line.qty),
    supplyType: line.supplyType, note: line.note || '', amountText: line.amountText || ''
  }));
  const readyState = (x) => x.order && Array.isArray(x.lines) && !x.linesPreparing && !x.draftLoading;
  const reloadQuote = () => reload(flow, 'pages/quote/edit/index', context.orderId, quoteReady);
  const waitQuote = (predicate, label, timeout = 45000) => flow.waitFor(async () => {
    const current = await data(flow);
    return readyState(current) && predicate(current) ? current : null;
  }, { timeout, interval: 700, label });
  const detectionCorrect = (d) => d.detectionEnabled === true
    && d.selectedAuthorizationId === context.authorizationId
    && Number(d.detectionPrice) === AUTH_AMOUNT_CENTS
    && String(d.detectionPriceText || '') === '200.00'
    && String(d.lockedAuthorizationTerms || '').trim() === String(context.authFeeTerms || FEE_TERMS).trim();
  const repairCorrect = (d) => {
    const lines = draftLines(d);
    return lines.length === 1 && lines[0].name === REPAIR_NAME
      && lines[0].price === REPAIR_PRICE_CENTS && lines[0].qty === 1
      && lines[0].supplyType === 'service' && String(lines[0].note || '').includes('卡钳导向销');
  };
  if (!context.authorizationId) throw new Error('缺少已确认拆检授权编号，无法设置正式检测费');
  flow.log('quote-draft-initial', {
    lines: draftLines(s), detectionEnabled: s.detectionEnabled,
    selectedAuthorizationId: s.selectedAuthorizationId, detectionPrice: s.detectionPrice,
    detectionPriceText: s.detectionPriceText, totalText: s.totalText
  });

  if (!detectionCorrect(s)) {
    let feeRes = await agentSend(flow, {
      label: 'AI 设置正式深度诊断/拆检费',
      text: `请先调用 read_quote_state 查看报价状态。车主已确认编号 ${context.authorizationId} 的拆检授权（金额200元，费用约定「${FEE_TERMS}」）。请调用 set_detection_fee 把这份已确认授权设为主报价（kind=main）的正式深度诊断/拆检费：kind 填 main，authorizationId 必须填 ${context.authorizationId}；金额和费用约定照抄授权，不要用 add_quote_lines，不要自己改价改条款，不要重复添加。`
    });
    s = await waitQuote(detectionCorrect, '报价页检测费生效', 30000).catch(() => null);
    if (!s) {
      s = await reloadQuote();
      if (!detectionCorrect(s)) {
        flow.log('ai-quote-detection-incomplete', {
          reply: feeRes.reply, actions: feeRes.actions,
          detection: {
            detectionEnabled: s.detectionEnabled, selectedAuthorizationId: s.selectedAuthorizationId,
            detectionPrice: s.detectionPrice, detectionPriceText: s.detectionPriceText,
            lockedAuthorizationTerms: s.lockedAuthorizationTerms
          }
        });
        feeRes = await agentSend(flow, {
          label: 'AI 设置检测费纠正',
          text: `系统显示主报价的正式检测费仍未设置。请真正调用 set_detection_fee 工具：kind="main"，authorizationId="${context.authorizationId}"。该授权已由车主确认，金额200元，费用约定「${FEE_TERMS}」。不要只回复文字，也不要用 add_quote_lines 添加检测费。`
        });
        s = await reloadQuote();
        s = await waitQuote(detectionCorrect, '报价页检测费生效（纠正后）', 30000).catch(() => s);
      }
    }
  }
  await flow.assert(detectionCorrect(s), 'AI 报价：检测费卡片按已确认授权启用并锁定条款', {
    detectionEnabled: s.detectionEnabled, selectedAuthorizationId: s.selectedAuthorizationId,
    detectionPrice: s.detectionPrice, detectionPriceText: s.detectionPriceText,
    lockedAuthorizationTerms: s.lockedAuthorizationTerms,
    authorizations: (s.authorizations || []).map((item) => ({ id: item.id, status: item.status, amount: item.amount }))
  });
  await flow.assert(!draftLines(s).some((line) => /深度诊断|拆检费/.test(line.name)),
    'AI 报价：检测费没有作为普通维修行重复加入', { lines: draftLines(s) });
  flow.log('quote-draft-detection-fee', {
    detect: {
      detectionEnabled: s.detectionEnabled, selectedAuthorizationId: s.selectedAuthorizationId,
      detectionPrice: s.detectionPrice, detectionPriceText: s.detectionPriceText,
      lockedAuthorizationTerms: s.lockedAuthorizationTerms
    },
    lines: draftLines(s), totalText: s.totalText
  });
  await flow.screenshot('310-ai-quote-detection-fee');

  if (!repairCorrect(s)) {
    let addRes = await agentSend(flow, {
      label: 'AI 加入维修报价行',
      text: `检测费已正确设置，请保持不动。在主报价草稿中只加入一条维修项目：项目名「${REPAIR_NAME}」，纯工时（supplyType=service），数量1，单价150元（priceYuan=150），说明写「${REPAIR_NOTE}」。不要加其他项目，也不要用普通项目添加检测费。`
    });
    for (let round = 0; round < 2; round += 1) {
      s = await waitQuote((d) => detectionCorrect(d) && repairCorrect(d), `报价页维修行生效-${round + 1}`, 25000).catch(() => null);
      if (s) break;
      s = await reloadQuote();
      if (detectionCorrect(s) && repairCorrect(s)) break;
      flow.log('ai-quote-repair-incomplete', {
        round: round + 1, reply: addRes.reply, actions: addRes.actions,
        lines: draftLines(s), detectionEnabled: s.detectionEnabled
      });
      addRes = await agentSend(flow, {
        label: `AI 报价草稿修正-${round + 1}`,
        text: `系统显示主报价草稿的维修项目不符合要求：${JSON.stringify(draftLines(s))}。请保持正式检测费不动，让维修项目恰好只有一条「${REPAIR_NAME}」：纯工时（supplyType=service），数量1，单价150元（priceYuan=150），说明「${REPAIR_NOTE}」。多余项目请调用 remove_quote_line 删除；缺少或字段不对请调用 add_quote_lines 或 update_quote_line 修正。不要用 add_quote_lines 添加检测费。`
      });
    }
  }
  s = await reloadQuote();
  try {
    s = await waitQuote((d) => detectionCorrect(d) && repairCorrect(d), '报价页最终草稿', 30000);
  } catch (error) {
    s = await reloadQuote();
    flow.log('quote-final-draft-invalid', {
      lines: draftLines(s), detectionEnabled: s.detectionEnabled,
      selectedAuthorizationId: s.selectedAuthorizationId, totalText: s.totalText
    });
    throw new Error(`AI 报价草稿不符合要求：${JSON.stringify({ lines: draftLines(s), detectionEnabled: s.detectionEnabled })}`);
  }
  await flow.assert(detectionCorrect(s), 'AI 报价：加入维修行后检测费仍启用并锁定授权条款', {
    detectionEnabled: s.detectionEnabled, selectedAuthorizationId: s.selectedAuthorizationId,
    detectionPrice: s.detectionPrice, detectionPriceText: s.detectionPriceText,
    lockedAuthorizationTerms: s.lockedAuthorizationTerms
  });
  const lines = draftLines(s);
  await flow.assert(repairCorrect(s), 'AI 报价：纯工时维修行名称/数量/单价/说明正确', lines[0] || null);
  await flow.assert(String(s.totalText || '') === '¥350', 'AI 报价：页面合计为 350 元（检测费200+维修150）', {
    totalText: s.totalText, lines
  });
  flow.log('quote-draft-final', {
    detection: {
      detectionEnabled: s.detectionEnabled, selectedAuthorizationId: s.selectedAuthorizationId,
      detectionPrice: s.detectionPrice, detectionPriceText: s.detectionPriceText,
      lockedAuthorizationTerms: s.lockedAuthorizationTerms
    },
    lines, totalText: s.totalText
  });
  await flow.screenshot('311-ai-quote-detection-and-repair');

  let issueRes = await agentSend(flow, {
    label: 'AI 发出主报价',
    text: '请检查报价草稿无误后，把当前主报价发给车主确认（发出报价）。'
  });
  let issueConfirm = await confirmTool(flow, 'issue_quote', '确认发出主报价', { waitMs: 5000 });
  if (!issueConfirm) {
    flow.log('ai-quote-issue-no-confirm', { reply: issueRes.reply, actions: issueRes.actions, confirmations: issueRes.confirmations });
    issueRes = await agentSend(flow, { label: 'AI 发出主报价补充', text: '请现在把当前主报价发给车主确认。' });
    issueConfirm = await confirmTool(flow, 'issue_quote', '确认发出主报价（补充）', { waitMs: 6000 });
  }
  if (!issueConfirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'issue_quote',
      label: 'AI 发出主报价纠正',
      confirmLabel: '确认发出主报价（纠正）',
      text: '系统显示主报价仍是草稿、还没有发出。请真正调用 issue_quote 工具（参数 kind 填 main），生成等待我确认的确认卡，不要只回复文字。'
    });
    issueRes = retry.res;
    issueConfirm = retry.confirm;
  }
  if (!issueConfirm) {
    const retry2 = await explicitConfirmRetry(flow, {
      tool: 'issue_quote',
      label: 'AI 发出主报价纠正2',
      confirmLabel: '确认发出主报价（纠正2）',
      text: '请调用 issue_quote(kind="main") 把当前主报价发给车主确认。必须实际调用工具生成确认卡。'
    });
    issueRes = retry2.res;
    issueConfirm = retry2.confirm;
  }
  if (!issueConfirm) {
    throw new Error(`AI 未能发起发出报价确认卡：${JSON.stringify({ reply: issueRes.reply, actions: issueRes.actions, confirmations: issueRes.confirmations })}`);
  }
  if (issueConfirm.status !== 'done' && !issueConfirm.hostGone) throw new Error(`发出报价失败：${issueConfirm.error || issueConfirm.status}`);
  const quoteOwnerPath = (issueConfirm.ownerLink && issueConfirm.ownerLink.path)
    || (await flow.waitFor(async () => {
      const d = await data(flow);
      return (d.quoteOwnerLink && d.quoteOwnerLink.path) || d.sharePath || null;
    }, { timeout: 15000, interval: 600, label: '车主报价路径' }).catch(() => ''));
  if (!quoteOwnerPath) {
    await recordGap(flow, 'quote', 'quote_owner_link_missing', { note: '报价已发出但未拿到车主报价路径' });
    throw new Error('报价已发出但缺少车主报价确认路径');
  }
  const detail = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  const mainQuote = detail.order.mainQuote || {};
  const issuedLines = await assertIssuedMainQuote(flow, context, mainQuote, 'AI 报价');
  flow.log('quote-issued-summary', {
    quoteId: mainQuote.id, status: mainQuote.status, total: mainQuote.total,
    diagnosticAuthorizationId: mainQuote.diagnosticAuthorizationId,
    lines: issuedLines, quoteOwnerPath
  });
  await flow.screenshot('312-ai-quote-issued');
  saveContext({
    quoteOwnerPath,
    quoteId: mainQuote.id || (issueConfirm.data && issueConfirm.data.quoteId) || '',
    quoteTotalCents: EXPECTED_TOTAL_CENTS,
    stage: 'quote-sent'
  });
}

async function ownerConfirmQuote(flow, context) {
  if (!context.quoteOwnerPath) throw new Error('缺少车主报价确认路径');
  await flow.mp.reLaunch(context.quoteOwnerPath);
  await flow.waitRoute('pages/owner/quote/index', { timeout: 30000 });
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && Array.isArray(current.lines) && current.lines.length ? current : null;
  }, { timeout: 45000, interval: 700, label: '车主报价页加载' });
  const lines = s.lines || [];
  const inspections = lines.filter((line) => line.kind === 'inspection');
  await flow.assert(inspections.length === 1, '车主端报价：包含唯一一行深度诊断/拆检费', {
    inspectionCount: inspections.length, lineNames: lines.map((line) => line.name)
  });
  const inspection = inspections[0] || {};
  await flow.assert(inspection.name === '深度诊断/拆检费'
    && Number(inspection.price) === AUTH_AMOUNT_CENTS && Number(inspection.amount) === AUTH_AMOUNT_CENTS
    && Number(inspection.qty) === 1 && inspection.preauthorized === true
    && String(inspection.feeTerms || '').trim() === String(context.authFeeTerms || FEE_TERMS).trim(),
    '车主端检测费行：金额/条款与已确认拆检授权一致且已预授权', {
    name: inspection.name, price: inspection.price, amount: inspection.amount, qty: inspection.qty,
    preauthorized: inspection.preauthorized, feeTerms: inspection.feeTerms
  });
  const repairs = lines.filter((line) => line.kind !== 'inspection');
  await flow.assert(repairs.length === 1 && repairs[0].name === REPAIR_NAME
    && Number(repairs[0].price) === REPAIR_PRICE_CENTS && Number(repairs[0].amount) === REPAIR_PRICE_CENTS
    && Number(repairs[0].qty) === 1 && repairs[0].supplyType === 'service',
    '车主端维修行名称与金额正确', repairs[0] || null);
  await flow.assert(lines.length === 2, '车主端报价恰好两行（检测费+维修行）', {
    lineNames: lines.map((line) => line.name)
  });
  await flow.assert(Number(s.detail.quote.total) === EXPECTED_TOTAL_CENTS,
    '车主端报价合计为 350 元（检测费200+维修150）', {
    total: s.detail.quote.total, lines: lines.map((line) => ({ name: line.name, amount: line.amount }))
  });
  const teardownReport = s.teardownReport;
  await flow.assert(!!teardownReport && (teardownReport.findings || []).some((finding) =>
    finding.part === TEARDOWN_PART && String(finding.finding || '').includes('刹车片')
    && (finding.photos || []).some((photo) => photo.url)), '车主端报价页带出拆检报告异常与照片', {
    findings: ((teardownReport && teardownReport.findings) || []).map((finding) => ({
      part: finding.part, finding: finding.finding, photos: (finding.photos || []).length
    }))
  });
  if (s.detail.quote.status === 'confirmed') {
    flow.log('owner-quote-already-confirmed', { confirmedAt: s.detail.quote.confirmedAt });
    await flow.screenshot('314-owner-quote-confirmed');
    saveContext({
      stage: 'quote-confirmed',
      quoteConfirmedAt: s.detail.quote.confirmedAt || '',
      quoteTotalCents: EXPECTED_TOTAL_CENTS
    });
    return;
  }
  for (let index = 0; index < s.lines.length; index += 1) {
    const line = (await data(flow)).lines[index];
    if (!line || line.preauthorized || line.decision) continue;
    await tapReliable(flow, `.decision-btn[data-index="${index}"][data-decision="agree"]`, { timeout: 10000 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[index] && current.lines[index].decision === 'agree' ? current : null;
    }, { timeout: 10000, label: `车主同意第 ${index + 1} 项` });
  }
  await flow.screenshot('313-owner-quote-agreed');
  await modalConfirm(flow, true);
  await flow.mp.pageScrollTo(10000);
  await sleep(1000);
  const confirmBtn = await (await flow.page()).$('#owner-quote-actions .owner-btn--primary');
  if (confirmBtn) await confirmBtn.tap();
  else await flow.tapText('确认报价', { exact: false });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote && current.detail.quote.status === 'confirmed'
      && !current.submitting ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认报价' });
  const modals = await finishModals(flow);
  flow.log('owner-quote-modal', { modals });
  await flow.assert(s.detail.quote.status === 'confirmed', '车主已确认报价');
  const totalCents = s.lines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  await flow.assert(totalCents === EXPECTED_TOTAL_CENTS && Number(s.detail.quote.total) === EXPECTED_TOTAL_CENTS,
    '车主确认报价合计为 350 元（检测费200+维修150）', {
    totalCents, quoteTotal: s.detail.quote.total,
    lines: s.lines.map((line) => ({ name: line.name, amount: line.amount }))
  });
  await flow.screenshot('314-owner-quote-confirmed');
  saveContext({
    stage: 'quote-confirmed',
    quoteConfirmedAt: s.detail.quote.confirmedAt || '',
    quoteTotalCents: totalCents
  });
}

async function aiWork(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (['pending', 'passed'].includes(s.order.qualityStatus)) {
    flow.log('ai-work-already-submitted', { qualityStatus: s.order.qualityStatus });
    saveContext({ stage: 'quality-pending' });
    return;
  }
  const needsAssign = !s.order.assignedToId;
  const needsStart = !s.order.startedAt;
  if (needsAssign || needsStart) {
    const text = needsAssign && needsStart
      ? '请把本单施工派给当前门店可选的施工人员（如果只有一位就派给这位），然后开始施工。'
      : (needsAssign ? '请把本单施工派给当前门店可选的施工人员（如果只有一位就派给这位）。' : '请开始施工。');
    const res = await agentSend(flow, { label: 'AI 派工并开工', text });
    flow.log('ai-assign-start-reply', { reply: res.reply, actions: res.actions });
    s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
    if (needsAssign && !s.order.assignedToId) {
      await agentSend(flow, { label: 'AI 派工补充', text: '请把本单施工派给当前门店可选的施工人员。' });
      s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
    }
    if (!s.order.startedAt) {
      await agentSend(flow, { label: 'AI 开工补充', text: '请开始施工。' });
      s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
    }
  }
  await flow.assert(!!s.order.assignedToId, 'AI 施工：已派工', {
    assignedToId: s.order.assignedToId, assignedToName: s.order.assignedToName
  });
  await flow.assert(!!s.order.startedAt, 'AI 施工：已开工', { startedAt: s.order.startedAt });
  await flow.screenshot('315-ai-work-started');

  let w = await reload(flow, 'pages/work-evidence/index', context.orderId,
    (x) => x.items && x.items.length && x.order);
  let item = w.items.find((row) => row.name === REPAIR_NAME) || w.items[0];
  if (!item) throw new Error('施工页没有可施工项目');
  if (!item.completedAt) {
    let res = await agentSend(flow, {
      label: 'AI 施工留证并单项完工',
      image: WORK_IMAGE,
      text: `施工记录：项目「${REPAIR_NAME}」已施工完成，备注「${REPAIR_NOTE}」。附件是完工现场照片（finish）。请保存该项目施工留证并使用附件照片作为完工照（evidenceKind 用 finish），然后把该项目标记完工。`
    });
    flow.log('ai-work-complete-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
    let confirm = await confirmTool(flow, 'complete_work_item', '确认单项完工', { waitMs: 4000 });
    if (!confirm) {
      w = await reload(flow, 'pages/work-evidence/index', context.orderId, (x) => x.items && x.items.length);
      item = w.items.find((row) => row.name === REPAIR_NAME) || w.items[0];
      if (!item.completedAt) {
        flow.log('ai-work-complete-missing-confirm', { reply: res.reply, actions: res.actions });
        res = await agentSend(flow, {
          label: 'AI 单项完工补充',
          image: WORK_IMAGE,
          text: `请把施工项目「${REPAIR_NAME}」标记完工：备注「${REPAIR_NOTE}」，完工照使用刚上传的附件照片（finish）。`
        });
        confirm = await confirmTool(flow, 'complete_work_item', '确认单项完工（补充）', { waitMs: 6000 });
        if (!confirm) {
          const retry = await explicitConfirmRetry(flow, {
            tool: 'complete_work_item',
            label: 'AI 单项完工纠正',
            confirmLabel: '确认单项完工（纠正）',
            image: WORK_IMAGE,
            text: `系统显示项目「${REPAIR_NAME}」仍未完工。请真正调用 complete_work_item 工具把该项目标记完工，备注「${REPAIR_NOTE}」，完工照使用刚上传的附件照片（evidenceKind=finish），生成确认卡，不要只回复文字。`
          });
          res = retry.res;
          confirm = retry.confirm;
        }
      }
    }
    if (confirm && confirm.status !== 'done' && !confirm.hostGone) {
      await recordGap(flow, 'work', 'complete_work_item_rejected', { error: confirm.error, receipt: confirm.receipt });
      throw new Error(`AI 单项完工失败：${confirm.error || confirm.status}`);
    }
    w = await reload(flow, 'pages/work-evidence/index', context.orderId, (x) => x.items && x.items.length);
    item = w.items.find((row) => row.name === REPAIR_NAME) || w.items[0];
  }
  await flow.assert(!!item.completedAt, 'AI 施工：项目已完工留档', {
    name: item.name, completedAt: item.completedAt
  });
  const photoCount = (w.items || []).reduce((sum, row) =>
    sum + (row.groups || []).reduce((inner, group) => inner + ((group.photos || []).length), 0), 0);
  flow.log('ai-work-state', {
    items: (w.items || []).map((row) => ({
      name: row.name, completedAt: row.completedAt,
      photos: (row.groups || []).map((group) => `${group.kind}:${(group.photos || []).length}`)
    })), photoCount
  });
  await flow.screenshot('316-ai-work-completed');

  let detail = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (!['pending', 'passed'].includes(detail.order.qualityStatus)) {
    let submitRes = await agentSend(flow, { label: 'AI 提交质检', text: '所有施工项目已完工，请提交质检。' });
    let submitConfirm = await confirmTool(flow, 'complete_repair', '确认提交质检', { waitMs: 5000 });
    if (!submitConfirm) {
      flow.log('ai-submit-quality-no-confirm', { reply: submitRes.reply, actions: submitRes.actions, confirmations: submitRes.confirmations });
      submitRes = await agentSend(flow, { label: 'AI 提交质检补充', text: '请把所有已完工项目提交质检（complete_repair）。' });
      submitConfirm = await confirmTool(flow, 'complete_repair', '确认提交质检（补充）', { waitMs: 6000 });
    }
    if (!submitConfirm) {
      const retry = await explicitConfirmRetry(flow, {
        tool: 'complete_repair',
        label: 'AI 提交质检纠正',
        confirmLabel: '确认提交质检（纠正）',
        text: '系统显示本单施工仍在进行中、还没有提交质检。请真正调用 complete_repair 工具提交质检，生成确认卡，不要只回复文字。'
      });
      submitRes = retry.res;
      submitConfirm = retry.confirm;
    }
    if (!submitConfirm) throw new Error(`AI 未能发起提交质检确认卡：${JSON.stringify({ reply: submitRes.reply, actions: submitRes.actions, confirmations: submitRes.confirmations })}`);
    if (submitConfirm.status !== 'done' && !submitConfirm.hostGone) throw new Error(`提交质检失败：${submitConfirm.error || submitConfirm.status}`);
    detail = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  }
  await flow.assert(detail.order.qualityStatus === 'pending', 'AI 施工：已提交质检', {
    qualityStatus: detail.order.qualityStatus, repairCompletedAt: detail.order.repairCompletedAt
  });
  await flow.screenshot('317-ai-repair-submitted');
  saveContext({ stage: 'quality-pending' });
}

async function aiQuality(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus === 'passed') {
    flow.log('ai-quality-already-passed', {});
    saveContext({ stage: 'quality-passed' });
    return;
  }
  await flow.assert(s.order.qualityStatus === 'pending', 'AI 质检前状态为待质检', { qualityStatus: s.order.qualityStatus });
  let res = await agentSend(flow, {
    label: 'AI 质检通过',
    image: QUALITY_IMAGE,
    text: '请进行质检：全部施工项目按对应质检方法检查合格（所有项目结果 passed）。质检备注「制动功能与紧固已复验，施工部位无松动、无渗漏，完工照片齐全」。附件是质检照片，请作为 quality 质检照片使用。'
  });
  flow.log('ai-quality-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
  let confirm = await confirmTool(flow, 'quality_check', '确认质检通过', { waitMs: 5000 });
  if (!confirm) {
    s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
    if (s.order.qualityStatus !== 'passed') {
      res = await agentSend(flow, {
        label: 'AI 质检通过补充',
        image: QUALITY_IMAGE,
        text: `请提交质检合格：每个施工项目结果都填 passed，备注「制动功能与紧固已复验，施工部位无松动、无渗漏，完工照片齐全」，照片使用刚上传的附件（quality）。`
      });
      confirm = await confirmTool(flow, 'quality_check', '确认质检通过（补充）', { waitMs: 6000 });
    }
  }
  if (!confirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'quality_check',
      label: 'AI 质检通过纠正',
      confirmLabel: '确认质检通过（纠正）',
      image: QUALITY_IMAGE,
      text: '系统显示本单仍是待质检状态。请真正调用 quality_check 工具提交质检合格（所有施工项目 result=passed，照片用刚上传的附件 evidenceKind=quality），生成确认卡，不要只回复文字。'
    });
    res = retry.res;
    confirm = retry.confirm;
  }
  if (confirm && confirm.status !== 'done' && !confirm.hostGone) throw new Error(`质检通过失败：${confirm.error || confirm.status}`);
  s = await flow.waitFor(async () => {
    const d = await data(flow);
    return d.order && d.order.qualityStatus === 'passed' ? d : null;
  }, { timeout: 15000, interval: 600, label: '质检状态刷新' }).catch(async () =>
    reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions));
  await flow.assert(s.order.qualityStatus === 'passed', 'AI 质检：质检已通过', {
    qualityStatus: s.order.qualityStatus, qualityCheckedAt: s.order.qualityCheckedAt
  });
  await flow.screenshot('318-ai-quality-passed');
  saveContext({ stage: 'quality-passed' });
}

async function aiCompletion(flow, context) {
  let s = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
  if (s.declared) {
    flow.log('ai-completion-already-declared', {});
    saveContext({ stage: 'completion-declared' });
    return;
  }
  await flow.assert(s.checkMode === 'projects' && (s.projectChecks || []).length >= 1,
    '竣工页按施工项目带出核验项', {
    mode: s.checkMode, projects: (s.projectChecks || []).map((project) => project.name)
  });
  const projects = (s.projectChecks || []).map((project) => project.name);
  let res = await agentSend(flow, {
    label: 'AI 竣工自检留档',
    text: `请完成竣工核验并留档：${projects.map((name) => `项目「${name}」`).join('、')}核验合格（所有项目都勾选 true）；车容清洁已完成（cleaning 为 true）；扭矩检查已做（torque 为 true）；本次未做路试：路试里程 roadTestDistanceKm 填 0，路试项 checks.roadTest 不要勾选（false），路试结论写「${NO_ROAD_TEST_NOTE}」；未签发纸质合格证：certificateIssued 为 false，证书说明 certificateNote 写「${CERT_NOTE}」。请保存竣工自检。`
  });
  flow.log('ai-completion-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
  let confirm = await confirmTool(flow, 'save_completion', '确认保存竣工自检', { waitMs: 5000 });
  if (!confirm) {
    const check = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
    if (!check.declared) {
      res = await agentSend(flow, {
        label: 'AI 竣工自检补充',
        text: `请保存竣工自检：checks 中 torque=true、cleaning=true、checks.roadTest=false、projects 每个施工项目都设为 true；roadTestDistanceKm=0；roadTestResult「${NO_ROAD_TEST_NOTE}」；certificateIssued=false；certificateNote「${CERT_NOTE}」。`
      });
      confirm = await confirmTool(flow, 'save_completion', '确认保存竣工自检（补充）', { waitMs: 6000 });
    }
  }
  if (!confirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'save_completion',
      label: 'AI 竣工自检纠正',
      confirmLabel: '确认保存竣工自检（纠正）',
      text: `系统显示竣工自检尚未留档。请真正调用 save_completion 工具保存：checks 中 torque=true、cleaning=true、checks.roadTest=false、projects 每个施工项目都设为 true；roadTestDistanceKm=0；roadTestResult「${NO_ROAD_TEST_NOTE}」；certificateIssued=false；certificateNote「${CERT_NOTE}」。生成确认卡，不要只回复文字。`
    });
    res = retry.res;
    confirm = retry.confirm;
  }
  if (!confirm) {
    throw new Error(`AI 未发起竣工自检确认：${JSON.stringify({ reply: res.reply, actions: res.actions, confirmations: res.confirmations })}`);
  }
  if (confirm.status !== 'done' && !confirm.hostGone) {
    await recordGap(flow, 'completion', 'save_completion_rejected', {
      error: confirm.error, receipt: confirm.receipt, reply: res.reply, actions: res.actions
    });
    throw new Error(`AI 竣工自检失败：${confirm.error || confirm.status}`);
  }
  s = await flow.waitFor(async () => {
    const d = await data(flow);
    return d.declared ? d : null;
  }, { timeout: 15000, interval: 600, label: '竣工留档状态刷新' }).catch(async () =>
    reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading));
  await flow.assert(s.declared === true, 'AI 竣工：竣工自检已留档', {
    declared: s.declared, checks: s.checks, projectChecks: (s.projectChecks || []).map((project) => ({
      name: project.name, checked: project.checked, result: project.result
    })), roadTestDistance: s.roadTestDistance, roadTestResult: s.roadTestResult,
    certificateMode: s.certificateMode, certificateNote: s.certificateNote
  });
  await flow.screenshot('319-ai-completion-declared');
  saveContext({ stage: 'completion-declared' });
}

async function aiSettlement(flow, context) {
  let s = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
  if (s.order.settlement && s.order.settlement.status === 'settled') {
    await flow.assert(Number(s.order.settlement.paid) === EXPECTED_TOTAL_CENTS
      && s.order.settlement.paymentMethod === 'cash',
      'AI 结算（已结算回读）：按全额 350 元现金收款', {
      paid: s.order.settlement.paid, method: s.order.settlement.paymentMethod
    });
    flow.log('ai-settlement-already-settled', { settlement: s.order.settlement });
    saveContext({ stage: 'settled' });
    return;
  }
  await flow.assert(!s.settlementBlocked, '结算未被竣工状态阻断');
  const expectedTotal = EXPECTED_TOTAL_CENTS;
  const dueYuan = Math.round(Number(s.due) || 0) / 100;
  await flow.assert(Number(s.quoteTotal) === expectedTotal && Number(s.due) === expectedTotal,
    '结算应收等于已确认报价合计 350 元（检测费200+维修150）', { quoteTotal: s.quoteTotal, due: s.due, expectedTotal });
  const res = await agentSend(flow, {
    label: 'AI 收款结算（模拟现金）',
    text: `请办理结算：本单应收${dueYuan}元，按应收全额收款，实收${dueYuan}元，收款方式现金（cash），确认已收款（confirmSettled 为 true），不减免。结算备注写「E2E：模拟现金收款，未发生真实资金交易」。`
  });
  flow.log('ai-settlement-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
  let confirm = await confirmTool(flow, 'settle_order', '确认收款结算', { waitMs: 5000 });
  if (!confirm) {
    const check = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
    if (!(check.order.settlement && check.order.settlement.status === 'settled')) {
      await agentSend(flow, {
        label: 'AI 收款结算补充',
        text: `请提交收款结算：应收${dueYuan}元，实收${dueYuan}元，现金 cash，confirmSettled=true，不减免，备注「E2E：模拟现金收款，未发生真实资金交易」。`
      });
      confirm = await confirmTool(flow, 'settle_order', '确认收款结算（补充）', { waitMs: 6000 });
    }
  }
  if (!confirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'settle_order',
      label: 'AI 收款结算纠正',
      confirmLabel: '确认收款结算（纠正）',
      text: `系统显示本单尚未结算。请真正调用 settle_order 工具提交收款结算：应收${dueYuan}元，实收${dueYuan}元，现金 cash，confirmSettled=true，不减免，备注「E2E：模拟现金收款，未发生真实资金交易」。生成确认卡，不要只回复文字。`
    });
    confirm = retry.confirm;
  }
  if (!confirm) {
    throw new Error(`AI 未发起结算确认：${JSON.stringify({ reply: res.reply, actions: res.actions, confirmations: res.confirmations })}`);
  }
  if (confirm.status !== 'done' && !confirm.hostGone) {
    await recordGap(flow, 'settlement', 'settle_order_rejected', {
      error: confirm.error, receipt: confirm.receipt, reply: res.reply, actions: res.actions
    });
    throw new Error(`AI 收款结算失败：${confirm.error || confirm.status}`);
  }
  s = await flow.waitFor(async () => {
    const d = await data(flow);
    return d.order && d.order.settlement && d.order.settlement.status === 'settled' ? d : null;
  }, { timeout: 15000, interval: 600, label: '结算状态刷新' }).catch(async () =>
    reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order));
  const settlement = s.order.settlement || {};
  await flow.assert(settlement.status === 'settled', 'AI 结算：已收款结清', {
    status: settlement.status, paid: settlement.paid, paymentMethod: settlement.paymentMethod, note: settlement.note
  });
  await flow.assert(Number(settlement.paid) === expectedTotal && settlement.paymentMethod === 'cash',
    'AI 结算：按全额 350 元现金模拟收款', { paid: settlement.paid, method: settlement.paymentMethod });
  if (confirm.ownerLink && confirm.ownerLink.path) {
    saveContext({ settlementOwnerPath: confirm.ownerLink.path });
  }
  await flow.screenshot('320-ai-settlement-settled');
  saveContext({ stage: 'settled' });
}

async function aiHandover(flow, context) {
  let s = await reload(flow, 'pages/handover/index', context.orderId,
    (x) => x.order && x.formUnlocked && x.orderId === context.orderId);
  if (s.delivered) {
    saveContext({ stage: 'delivered', caseId: s.caseId || (s.order && s.order.caseDraftId) || context.caseId || '' });
    flow.log('ai-handover-already-delivered', { caseId: s.caseId });
    return;
  }
  let res = await agentSend(flow, {
    label: 'AI 交车归档',
    image: DELIVERY_IMAGE,
    text: `请办理交车：车主已现场核对车辆并确认接车（ownerConfirmed 为 true）；未处理项已向车主确认（pendingConfirmed 为 true）；质保条款已向车主说明并确认（warrantyConfirmed 为 true），质保说明写「本次维修项目按门店质保条款执行，具体以交车单与门店质保说明为准」；最终里程${FINAL_MILEAGE}公里，油量${FUEL_LEVEL}；车容清洁已确认（cleaned 为 true）；已结算（settled 为 true）；本单无配件更换，旧件去向按不涉及旧件（not_applicable）；附件是交车照片，请作为 delivery 交车照使用。`
  });
  flow.log('ai-handover-reply', { reply: res.reply, actions: res.actions, confirmations: res.confirmations });
  let confirm = await confirmTool(flow, 'handover_order', '确认交车归档', { waitMs: 6000 });
  if (confirm && confirm.status !== 'done' && !confirm.hostGone) {
    await recordGap(flow, 'delivery', 'handover_first_attempt_rejected', {
      error: confirm.error, receipt: confirm.receipt, reply: res.reply, actions: res.actions
    });
    if (/旧件/.test(String(confirm.error || ''))) {
      res = await agentSend(flow, {
        label: 'AI 交车旧件修正重试',
        image: DELIVERY_IMAGE,
        text: `上次交车被旧件去向拦下。本单无配件更换，请把 oldParts 设为 not_applicable（不涉及旧件）重新发起交车；其他信息不变：finalMileage=${FINAL_MILEAGE}，fuelLevel=${FUEL_LEVEL}，ownerConfirmed=true，pendingConfirmed=true，warrantyConfirmed=true，warrantyNote「本次维修项目按门店质保条款执行，具体以交车单与门店质保说明为准」，cleaned=true，settled=true，照片用附件（delivery）。`
      });
      confirm = await confirmTool(flow, 'handover_order', '确认交车归档（修正旧件）', { waitMs: 6000 });
    }
  }
  if (!confirm) {
    const check = await reload(flow, 'pages/handover/index', context.orderId, (x) => x.order && x.formUnlocked);
    if (!check.delivered) {
      res = await agentSend(flow, {
        label: 'AI 交车归档补充',
        image: DELIVERY_IMAGE,
        text: `请提交交车归档：finalMileage=${FINAL_MILEAGE}，fuelLevel=${FUEL_LEVEL}，ownerConfirmed=true，pendingConfirmed=true，warrantyConfirmed=true，warrantyNote「本次维修项目按门店质保条款执行，具体以交车单与门店质保说明为准」，cleaned=true，settled=true，oldParts=not_applicable，照片使用刚上传的附件（evidenceKind=delivery）。`
      });
      confirm = await confirmTool(flow, 'handover_order', '确认交车归档（补充）', { waitMs: 6000 });
    }
  }
  if (!confirm) {
    const retry = await explicitConfirmRetry(flow, {
      tool: 'handover_order',
      label: 'AI 交车归档纠正',
      confirmLabel: '确认交车归档（纠正）',
      image: DELIVERY_IMAGE,
      text: `系统显示本单尚未交车。请真正调用 handover_order 工具提交交车归档：finalMileage=${FINAL_MILEAGE}，fuelLevel=${FUEL_LEVEL}，ownerConfirmed=true，pendingConfirmed=true，warrantyConfirmed=true，warrantyNote「本次维修项目按门店质保条款执行，具体以交车单与门店质保说明为准」，cleaned=true，settled=true，oldParts=not_applicable，照片使用刚上传的附件（evidenceKind=delivery）。生成确认卡，不要只回复文字。`
    });
    res = retry.res;
    confirm = retry.confirm;
  }
  if (!confirm) {
    throw new Error(`AI 未发起交车确认：${JSON.stringify({ reply: res.reply, actions: res.actions, confirmations: res.confirmations })}`);
  }
  if (confirm.status !== 'done' && !confirm.hostGone) {
    await recordGap(flow, 'delivery', 'handover_rejected', {
      error: confirm.error, receipt: confirm.receipt, reply: res.reply, actions: res.actions
    });
    throw new Error(`AI 交车失败：${confirm.error || confirm.status}`);
  }
  s = await flow.waitFor(async () => {
    const d = await data(flow);
    return d.delivered ? d : null;
  }, { timeout: 15000, interval: 600, label: '交车状态刷新' }).catch(async () =>
    reload(flow, 'pages/handover/index', context.orderId, (x) => x.order && x.formUnlocked));
  const caseId = s.caseId || (s.order && s.order.caseDraftId) || '';
  await flow.assert(s.delivered === true && !!caseId, 'AI 交车：已交车并生成案例草稿', {
    delivered: s.delivered, caseId
  });
  flow.log('ai-handover-report-sections', {
    report: s.report ? {
      oldParts: s.report.oldParts, cleaned: s.report.cleaned, settled: s.report.settled,
      finalMileage: s.report.finalMileage, fuelLevel: s.report.fuelLevel,
      ownerConfirmed: s.report.ownerConfirmed, pendingConfirmed: s.report.pendingConfirmed,
      warrantyConfirmed: s.report.warrantyConfirmed,
      completedItems: !!String(s.report.completedItems || '').trim(),
      reworkQuality: !!String(s.report.reworkQuality || '').trim(),
      unprocessed: !!String(s.report.unprocessed || '').trim(),
      settlementNote: !!String(s.report.settlementNote || '').trim()
    } : null,
    sectionKeys: (s.reportSections || []).map((section) => section.key)
  });
  await flow.screenshot('321-ai-handover-delivered');
  saveContext({ stage: 'delivered', caseId });
}

async function verifyFinal(flow, context) {
  const detail = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  const order = detail.order;
  await flow.assert(!!order.deliveredAt, '最终核对：工单已交车', { deliveredAt: order.deliveredAt });
  await flow.assert(order.settlement && order.settlement.status === 'settled', '最终核对：工单已结清');
  await flow.assert(order.qualityStatus === 'passed', '最终核对：质检已通过', { qualityStatus: order.qualityStatus });
  await flow.assert(!!order.precheckCompletedAt, '最终核对：预检已完成');
  const mainQuote = order.mainQuote || {};
  const mainLines = await assertIssuedMainQuote(flow, context, mainQuote, '最终核对');
  await flow.assert(order.settlement && Number(order.settlement.paid) === EXPECTED_TOTAL_CENTS,
    '最终核对：结算实收为 350 元（检测费200+维修150）', {
    paid: order.settlement && order.settlement.paid, status: order.settlement && order.settlement.status
  });
  flow.log('final-order-summary', {
    orderId: context.orderId, caseId: context.caseId,
    plate: order.plate, workflowStatus: order.workflowStatus,
    deliveredAt: order.deliveredAt,
    mainQuote: {
      id: mainQuote.id, status: mainQuote.status, total: mainQuote.total,
      diagnosticAuthorizationId: mainQuote.diagnosticAuthorizationId, lines: mainLines
    },
    settlement: order.settlement,
    gaps: gaps.map((gap) => ({ stage: gap.stage, code: gap.code }))
  });
  await flow.screenshot('322-final-order-detail');
}

async function main() {
  const flow = await RealFlow.connect();
  let context = loadContext();
  gaps = context.flowVersion === FLOW_VERSION && Array.isArray(context.gaps) ? context.gaps.slice() : [];
  try {
    flow.log('test-start', {
      runId: process.env.TEST_RUN_ID || 'ai-teardown',
      evidenceDir: EVIDENCE_DIR,
      mode: 'agent-chat'
    });
    context = await createOrder(flow, context);
    await aiIntake(flow, context);
    await aiPrecheck(flow, context);
    await aiTeardownAuth(flow, context);
    context = loadContext();
    await ownerConfirmPackage(flow, context);
    await aiTeardownResults(flow, context);
    await aiQuote(flow, context);
    context = loadContext();
    await ownerConfirmQuote(flow, context);
    context = loadContext();
    await aiWork(flow, context);
    await aiQuality(flow, context);
    await aiCompletion(flow, context);
    await aiSettlement(flow, context);
    await aiHandover(flow, context);
    context = loadContext();
    await verifyFinal(flow, context);
    flow.log('test-complete', {
      orderId: context.orderId,
      caseId: context.caseId,
      stage: context.stage,
      gapCodes: gaps.map((gap) => `${gap.stage}:${gap.code}`)
    });
    await flow.saveReport({ result: 'passed', context, gaps });
    console.log('[DONE]', JSON.stringify({
      orderId: context.orderId,
      caseId: context.caseId,
      evidenceDir: EVIDENCE_DIR,
      gaps: gaps.map((gap) => ({ stage: gap.stage, code: gap.code }))
    }));
  } catch (error) {
    flow.log('test-failed', { message: error.message, stack: error.stack && error.stack.split('\n').slice(0, 8).join(' | ') });
    await flow.screenshot('error-state').catch(() => {});
    try {
      const state = await flow.state();
      const p = state.pageData || {};
      flow.log('failure-state', {
        route: state.route,
        store: state.store && state.store.name,
        orderId: (p.order && p.order.id) || p.orderId || '',
        workflowStatus: p.order && p.order.workflowStatus,
        formErrors: p.formErrors || null,
        context: loadContext(),
        gaps: gaps.map((gap) => ({ stage: gap.stage, code: gap.code }))
      });
    } catch (inner) { flow.log('failure-state-unavailable', { message: inner.message }); }
    await flow.saveReport({ result: 'failed', context: loadContext(), gaps, error: error.message }).catch(() => {});
    throw error;
  } finally {
    await flow.restoreChooseMedia().catch(() => {});
    flow.disconnect();
  }
}

main().catch((error) => {
  console.error('[FAILED]', error.message);
  process.exitCode = 1;
});
