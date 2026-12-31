/* 2026-12-29 AI 对话框真实全链路：新建工单，素材取自 C:\Users\longwei\Downloads\test，
 * 全程走真实页面控件、真实上传与真实模型对话，串起预检→报价→拆检→增项→施工→竣工→结算→交车→案例。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'ai-full-context.json');
const MATERIAL = 'C:/Users/longwei/Downloads/test';
const PLATE_IMG = `${MATERIAL}/灯光.jpg`;
const VIN_IMG = `${MATERIAL}/滤芯.jpg`;
const MILEAGE_IMG = `${MATERIAL}/油量表.png`;
const FUEL_IMG = `${MATERIAL}/油量表.png`;
const TEARDOWN_IMG = `${MATERIAL}/底盘漏油.jpeg`;
const WORK_IMG = `${MATERIAL}/新机油.jpg`;
const QUALITY_IMG = `${MATERIAL}/滤芯.jpg`;
const DELIVERY_IMG = `${MATERIAL}/油量表.png`;
const LEAK_IMG = `${MATERIAL}/底盘漏油.jpeg`;
const PLATE = process.env.TEST_PLATE || '浙A·AI29';
const VIN = 'LSVAM4187C2184638';
const DEMAND = '车辆停放后地面有油渍，要求检查发动机漏油部位并拆检处理';
const INSPECTION_NOTE = '发动机有渗油，需拆检确认渗漏部位。';
const INSPECTION_PRICE_YUAN = '100';
const INSPECTION_PRICE_CENTS = 10000;
const TEARDOWN_PART = '发动机';
const TEARDOWN_FINDING = '拆检发现发动机油底壳密封处明显渗油，底盘护板有油渍，需更换油底壳密封垫并更换机油。';
const REPAIR_NAME = '更换油底壳密封垫及机油';
const REPAIR_PRICE_YUAN = '800';
const REPAIR_PRICE_CENTS = 80000;
const REPAIR_NOTE = '更换油底壳密封垫并加注新机油，复装后怠速和路试检查无渗漏';
const CHANGE_REASON = '拆检发现发动机油底壳密封处渗油，需更换密封垫并更换机油';
const EXPECTED_TOTAL_CENTS = INSPECTION_PRICE_CENTS + REPAIR_PRICE_CENTS;
const TEST_STORE_ID = 's_766ef5d3-9eef-46ea-82c3-7f9daf341077';
const TEST_STORE_NAME = '临平辙见服务中心';
const PUBLIC_BASE = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const CERT_NOTE = 'E2E测试店未取得相应维修资质，未签发纸质合格证';

function loadContext() {
  try { return JSON.parse(fs.readFileSync(CONTEXT_FILE, 'utf8')); } catch { return {}; }
}
function saveContext(patch) {
  const next = { ...loadContext(), ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(CONTEXT_FILE, JSON.stringify(next, null, 2));
  return next;
}
async function data(flow) { return (await flow.state()).pageData; }
function qualityPhotosOf(state) {
  if (state && state.qualityLegacyMode) return state.qualityPhotos || [];
  return ((state && state.qualityProjectChecks) || []).reduce((all, item) => all.concat(item.photos || []), []);
}
function hasNotePlaceholder(value) {
  const text = String(value || '');
  const pattern = /待(?:补充|补填|补齐|补拍|填写|填|确认|核实|核对|完善|登记|记录|说明|检测|验证)|请(?:在此|自行|根据实际|补充|填写)|此处(?:填写|补充|记录)|TODO|TBD/ig;
  let match;
  while ((match = pattern.exec(text))) {
    const prefix = text.slice(Math.max(0, match.index - 8), match.index);
    if (/(?:无|没|没有|暂无|不存在|无需|无须|不需|不用)(?:其他|其它|任何|额外|新增)?$/.test(prefix)
      || /(?:无需|无须|不需|不用|暂无|无)等$/.test(prefix)) continue;
    return true;
  }
  return false;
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
  }, { timeout: 60000, interval: 700, label: `${route} 加载` });
}
async function tapDirect(flow, selector) {
  const element = await (await flow.page()).$(selector);
  if (!element) throw new Error(`找不到可点击元素 ${selector}`);
  await element.tap();
  await sleep(450);
}
async function tapWorkflowAction(flow, key) {
  const selector = `.workflow-btn[data-key="${key}"]`;
  if (!(await (await flow.page()).$(selector))) {
    const toggle = await (await flow.page()).$('.next-step__more-toggle');
    if (toggle) { await toggle.tap(); await sleep(450); }
  }
  await flow.tapSelector(selector, { timeout: 10000 });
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
        await sleep(900);
        continue;
      }
    }
    await element.tap();
    await sleep(options.after || 650);
    return;
  }
  throw new Error(`找不到可点击元素 ${selector}`);
}
async function closeErrorPanel(flow) {
  const page = await flow.page();
  const comp = (await page.$('form-error-panel')) || (await page.$('form-error-panel'));
  if (comp) {
    const close = (await comp.$('.form-error-close')) || (await comp.$('.form-error-footer'));
    if (close) {
      await close.tap();
      await sleep(450);
      return;
    }
  }
  await flow.mp.evaluate(() => {
    const pages = getCurrentPages();
    const p = pages[pages.length - 1];
    if (p && typeof p.closeFormErrors === 'function') p.closeFormErrors();
  }).catch(() => {});
  await sleep(350);
}
async function modalConfirm(flow, confirm = true) {
  await flow.mp.evaluate((shouldConfirm) => {
    wx.__e2eModals = wx.__e2eModals || [];
    wx.__e2eOriginalShowModal = wx.__e2eOriginalShowModal || wx.showModal;
    wx.showModal = function capture(options) {
      wx.__e2eModals.push({ title: options.title || '', content: options.content || '', confirmText: options.confirmText || '' });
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
async function ownerChoiceConfirm(flow) {
  await flow.mp.pageScrollTo(10000);
  await sleep(900);
  const page = await flow.page();
  const confirmBtn = await page.$('#owner-quote-actions .owner-btn--primary');
  if (confirmBtn) await confirmBtn.tap();
  else await flow.tapText('确认报价', { exact: false });
  await sleep(600);
}

// ---------- 0. 新建工单 ----------
// ---------- AI 对话框（真实 agent-chat 组件） ----------
async function agentHost(flow) {
  const page = await flow.page();
  return (await page.$('#agent-chat')) || (await page.$('agent-chat'));
}
async function agentMessages(flow) {
  const host = await agentHost(flow);
  if (!host) return [];
  try {
    const d = await host.data();
    return d.messages || [];
  } catch { return []; }
}
async function openAgentChat(flow) {
  let host = await agentHost(flow);
  if (!host) throw new Error('当前页面没有 agent-chat 组件');
  let panel = await host.$('.agent-panel');
  if (!panel) {
    const fab = await host.$('.agent-fab');
    if (!fab) throw new Error('找不到 AI 悬浮入口 .agent-fab');
    await fab.tap();
    await flow.waitFor(async () => {
      const h = await agentHost(flow);
      return h && (await h.$('.agent-panel')) ? true : null;
    }, { timeout: 15000, interval: 500, label: '打开 AI 对话框' });
    await sleep(1200);
    host = await agentHost(flow);
  }
  return host;
}
async function closeAgentChat(flow) {
  const host = await agentHost(flow);
  if (!host) return;
  const close = await host.$('.agent-head__close');
  if (close) await close.tap();
  await sleep(500);
}
async function chatSend(flow, options) {
  let host = await openAgentChat(flow);
  const before = await agentMessages(flow);
  const beforeIds = new Set(before.map((m) => m.id));
  if (options.image) {
    await flow.useTestImage(options.image);
    const add = await host.$('.agent-bar__add');
    if (!add) throw new Error('找不到 AI 对话框加照片按钮 .agent-bar__add');
    await add.tap();
    await sleep(2200);
    await flow.restoreChooseMedia().catch(() => {});
  }
  host = await agentHost(flow);
  if (options.text) {
    const input = await host.$('.agent-bar__input');
    if (!input) throw new Error('找不到 AI 对话框输入框 .agent-bar__input');
    await input.input(options.text);
    await sleep(300);
  }
  host = await agentHost(flow);
  const send = await host.$('.agent-bar__send');
  if (!send) throw new Error('找不到 AI 对话框发送按钮 .agent-bar__send');
  await send.tap();
  const reply = await flow.waitFor(async () => {
    const msgs = await agentMessages(flow);
    const last = msgs[msgs.length - 1];
    if (!last || beforeIds.has(last.id)) return null;
    if (last.role !== 'ai' || last.status === 'sending') return null;
    return last;
  }, { timeout: 180000, interval: 1500, label: options.label || `AI 对话回复：${String(options.text || '图片').slice(0, 18)}` });
  const summary = {
    label: options.label || null,
    reply: reply.text,
    status: reply.status,
    actions: ((reply.agent && reply.agent.actions) || []).map((a) => ({ tool: a.tool, ok: a.ok, receipt: a.receipt, error: a.error })),
    confirmations: ((reply.agent && reply.agent.confirmations) || []).map((c) => ({ tool: c.tool, status: c.status, title: c.title, preview: c.preview, receipt: c.receipt }))
  };
  flow.log('ai-chat-reply', summary);
  if (options.confirm) {
    const pending = ((reply.agent && reply.agent.confirmations) || []).filter((c) => c.status === 'waiting');
    if (pending.length) {
      host = await agentHost(flow);
      const btn = await host.$(`#msg-${reply.id} .agent-confirm--waiting .agent-confirm__btn--primary`);
      if (!btn) throw new Error('AI 回复出现待确认卡，但找不到确认按钮');
      await btn.tap();
      const settled = await flow.waitFor(async () => {
        const msgs = await agentMessages(flow);
        const msg = msgs.find((m) => m.id === reply.id);
        const cs = (msg && msg.agent && msg.agent.confirmations) || [];
        return cs.length && cs.every((c) => c.status === 'done' || c.status === 'cancelled' || c.status === 'error') ? msg : null;
      }, { timeout: 60000, interval: 800, label: options.label ? `${options.label} 确认执行` : 'AI 确认卡执行' });
      flow.log('ai-chat-confirmed', {
        confirmations: ((settled.agent && settled.agent.confirmations) || []).map((c) => ({ tool: c.tool, status: c.status, receipt: c.receipt, error: c.error }))
      });
      await sleep(800);
      return { reply: settled, summary: { ...summary, confirmed: true } };
    }
  }
  return { reply, summary };
}
async function waitForAiActionResult(flow, predicate, options = {}) {
  return flow.waitFor(async () => {
    const st = await data(flow);
    return predicate(st) ? st : null;
  }, { timeout: options.timeout || 30000, interval: 800, label: options.label || 'AI 写入后页面刷新' });
}

async function createOrder(flow, context) {
  if (context.orderId) return context;
  const initState = await flow.state();
  if (!initState.store || initState.store.name !== TEST_STORE_NAME) {
    throw new Error(`当前门店不是 ${TEST_STORE_NAME}，停止以避免操作其他门店`);
  }
  await flow.mp.reLaunch('/pages/workbench/index');
  await flow.waitRoute('pages/workbench/index');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.perm && current.perm.orderCreate ? current : null;
  }, { timeout: 30000, label: '工作台权限加载' });
  await flow.screenshot('300-workbench');
  await flow.mp.pageScrollTo(10000);
  await sleep(900);
  await tapDirect(flow, '.wb-intake');
  await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
  const orderId = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.orderId || (current.order && current.order.id) || null;
  }, { timeout: 30000, label: '新建工单' });
  saveContext({ orderId, plate: PLATE, rank: 0, stage: 'created' });
  return loadContext();
}

// ---------- 1. 预检第 1 页：信息登记（含漏填/错填） ----------
async function fillIntake(flow, context) {
  let s = await reload(flow, 'pages/inspect/index', context.orderId,
    (x) => x.isVehicleSchemaV2 && x.checklist && x.checklist.length && x.intake && x.order && x.v2Step);
  if (s.order && s.order.precheckCompletedAt) return;
  if (s.v2Step !== 1) {
    await flow.mp.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      if (p && typeof p.setV2Step === 'function') p.setV2Step(1);
    });
    await sleep(900);
  }
  s = await data(flow);
  await flow.screenshot('301-intake-empty');

  // 漏填校验：什么都不填直接下一步，应留在第 1 页并出错误面板。
  if (!String(s.intake.plate || '').trim()) {
    await tapDirect(flow, '.v2-next-submit');
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.formErrorVisible ? current : null;
    }, { timeout: 12000, interval: 500, label: '漏填车牌/诉求校验' });
    await flow.assert(s.v2Step === 1 && (s.formErrors || s.formErrorGroups || []).length > 0,
      '漏填必填项被拦住并提示', { v2Step: s.v2Step, errors: s.formErrors });
    await flow.screenshot('302-intake-missing-error');
    await closeErrorPanel(flow);
  }

  // 填错 VIN：非法 VIN 应被拦住。
  let current = await data(flow);
  if (!String(current.intake.demand || '').trim()) {
    await flow.inputByDataField('intake.plate', PLATE);
    await flow.inputByDataField('intake.demand', DEMAND, { textarea: true });
  }
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(String(current.intake.vin || '').toUpperCase()) || String(current.intake.vin || '') === 'ABC123') {
    await flow.inputByDataField('intake.vin', 'ABC123');
    await sleep(300);
    await tapDirect(flow, '.v2-form-title');
    await sleep(400);
    await tapDirect(flow, '.v2-next-submit');
    const errState = await flow.waitFor(async () => {
      const state = await data(flow);
      return state.formErrorVisible ? state : null;
    }, { timeout: 12000, interval: 500, label: '错填 VIN 校验' });
    const errs = errState.formErrors || errState.formErrorGroups || [];
    await flow.assert(errState.v2Step === 1 && errs.length > 0, '错填 VIN 被拦住并提示', { errors: errs });
    await flow.screenshot('303-intake-bad-vin-error');
    await closeErrorPanel(flow);
  }
  // 填写正确资料
  await flow.inputByDataField('intake.vin', VIN);
  await tapDirect(flow, '.v2-form-title');
  await sleep(500);
  await flow.waitFor(async () => !(await data(flow)).vinDecoding, { timeout: 20000, interval: 500, label: 'VIN 解析结束' }).catch(() => {});
  await flow.inputByDataField('intake.plate', PLATE);
  await flow.inputByDataField('intake.brand', '大众');
  await flow.inputByDataField('intake.model', '迈腾');
  await flow.inputByDataField('intake.modelYear', '2021款');
  await flow.inputByDataField('intake.engineModel', 'EA888');
  await flow.inputByDataField('intake.displacement', '2.0T');
  await flow.inputByDataField('intake.gearbox', '7 挡双离合');
  await flow.inputByDataField('intake.chassisCode', 'MQB');
  await flow.inputByDataField('intake.mileage', '32680');
  await flow.inputByDataField('fuelLevel', '半箱油');
  await flow.inputByDataField('intake.demand', DEMAND, { textarea: true });

  // 必拍留证缺失校验：没拍里程表/油量表，下一步应被拦住。
  let hasOdo = (await data(flow)).photos.some((p) => ['odometer', 'dashboard'].includes(p.evidenceKind) && p.url && !p.uploading && !p.uploadError);
  let hasFuel = (await data(flow)).photos.some((p) => ['fuel_level', 'dashboard'].includes(p.evidenceKind) && p.url && !p.uploading && !p.uploadError);
  if (!hasOdo || !hasFuel) {
    await tapDirect(flow, '.v2-next-submit');
    const evErr = await flow.waitFor(async () => {
      const state = await data(flow);
      return state.formErrorVisible ? state : null;
    }, { timeout: 12000, interval: 500, label: '仪表留证缺失校验' });
    const keys = (evErr.formErrors || []).map((e) => e.key).join(',');
    await flow.assert(evErr.v2Step === 1 && /intake_evidence/.test(keys), '未拍仪表留证被拦住并提示', {
      keys, title: evErr.formErrorTitle
    });
    await flow.screenshot('304-intake-evidence-missing-error');
    await closeErrorPanel(flow);
  }

  // 拍照通道：车牌、VIN（选填但走真实拍照上传）、里程表、油量表
  async function uploadSlot(slot, kindList, file) {
    const before = await data(flow);
    if (before[slot]) return;
    await flow.useTestImage(file);
    try {
      await tapReliable(flow, `.v2-pf-slot[data-slot="${slot}"]`, { timeout: 10000, after: 600 });
      await flow.waitFor(async () => {
        const state = await data(flow);
        const uploaded = (state.photos || []).some((p) => kindList.includes(p.evidenceKind)
          && p.url && !p.uploading && !p.uploadError);
        return uploaded && !state.plateRecognizing && !state.vinRecognizing && !state.dashboardRecognizing ? state : null;
      }, { timeout: 90000, interval: 1000, label: `${slot} 照片上传识别` });
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
  }
  await uploadSlot('plate', ['plate'], PLATE_IMG);
  await uploadSlot('vin', ['vin'], VIN_IMG);
  await sleep(600);
  await uploadSlot('mileage', ['odometer', 'dashboard'], MILEAGE_IMG);
  await sleep(600);
  await uploadSlot('fuel', ['fuel_level', 'dashboard'], FUEL_IMG);
  await sleep(800);
  // OCR 可能回填，核对回改正确值
  const afterOcr = await data(flow);
  if (astring(afterOcr.intake.plate) !== PLATE) await flow.inputByDataField('intake.plate', PLATE);
  if (astring(afterOcr.intake.vin).toUpperCase() !== VIN) {
    await flow.inputByDataField('intake.vin', VIN);
    await tapDirect(flow, '.v2-form-title');
    await sleep(300);
  }
  if (String(afterOcr.intake.brand || '') !== '大众') await flow.inputByDataField('intake.brand', '大众');
  if (String(afterOcr.intake.model || '') !== '迈腾') await flow.inputByDataField('intake.model', '迈腾');
  if (String(afterOcr.intake.modelYear || '') !== '2021款') await flow.inputByDataField('intake.modelYear', '2021款');
  if (String(afterOcr.intake.demand || '') !== DEMAND) await flow.inputByDataField('intake.demand', DEMAND, { textarea: true });
  if (String(afterOcr.intake.mileage || '') !== '32680') await flow.inputByDataField('intake.mileage', '32680');
  if (String(afterOcr.fuelLevel || '') !== '半箱油') await flow.inputByDataField('fuelLevel', '半箱油');
  await sleep(500);
  s = await data(flow);
  await flow.assert(String(s.intake.plate).replace(/\s/g, '') === PLATE && /^[A-HJ-NPR-Z0-9]{17}$/.test(String(s.intake.vin || '').toUpperCase()),
    '第 1 页登记信息填写与回读', { plate: s.intake.plate, vin: s.intake.vin, mileage: s.intake.mileage, fuelLevel: s.fuelLevel });
  await flow.screenshot('305-intake-filled');
  await flow.mp.pageScrollTo(10000);
  await sleep(600);
  await tapDirect(flow, '.v2-next-submit');
  await flow.waitFor(async () => {
    const state = await data(flow);
    return state.v2Step === 2 && !state.saving ? state : null;
  }, { timeout: 45000, interval: 700, label: '进入环检页（落库成功）' });
  saveContext({ rank: 1, stage: 'intake' });
  await flow.screenshot('306-ring-step');
}
function astring(v) { return String(v == null ? '' : v).trim(); }

// ---------- 2. 环检页 ----------
async function ringStep(flow, context) {
  let s = await reload(flow, 'pages/inspect/index', context.orderId,
    (x) => x.isVehicleSchemaV2 && x.checklist && x.checklist.length && x.intake && x.order);
  if (s.order && s.order.precheckCompletedAt) return;
  if (s.v2Step !== 2) {
    await flow.mp.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      if (p && typeof p.setV2Step === 'function') p.setV2Step(2);
    });
    await sleep(800);
  }
  const ringItems = (s.checklist || []).filter((g) => g.isRingGroup).reduce((all, g) => all.concat(g.items || []), []);
  await flow.assert(ringItems.length >= 1, '环检页带出环检项', { count: ringItems.length });
  const needMark = ringItems.some((it) => it.result !== 'normal');
  if (needMark) {
    await flow.tapSelector('.v2-quick-normal', { timeout: 10000 });
    await flow.waitFor(async () => {
      const state = await data(flow);
      const items = (state.checklist || []).filter((g) => g.isRingGroup).reduce((all, g) => all.concat(g.items || []), []);
      return items.length && items.every((it) => it.result === 'normal') ? state : null;
    }, { timeout: 12000, interval: 400, label: '环检一键正常' });
  }
  // 随车物品：点选 + 文字
  const state0 = await data(flow);
  const tags = await (await flow.page()).$$('.belonging-tag');
  if (tags.length) { await tags[0].tap(); await sleep(300); }
  const belongInput = await (await flow.page()).$('.belongings-input');
  if (belongInput && !String(state0.belongings || '').trim()) {
    await belongInput.input('后备箱有随车工具一套，车内无贵重物品');
    await sleep(300);
  }
  await flow.screenshot('307-ring-filled');
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  await tapDirect(flow, '.v2-next-submit');
  await flow.waitFor(async () => {
    const state = await data(flow);
    return state.v2Step === 3 && !state.saving ? state : null;
  }, { timeout: 60000, interval: 700, label: '进入 AI 检测页（落库成功）' });
  saveContext({ rank: 2, stage: 'ring' });
}

// ---------- 3. AI 检测页：采用建议/逐项确认/完成预检 ----------
async function precheckStep3(flow, context) {
  let s = await reload(flow, 'pages/inspect/index', context.orderId,
    (x) => x.isVehicleSchemaV2 && x.checklist && x.checklist.length && x.intake && x.order && x.v2Step);
  if (s.order && s.order.precheckCompletedAt) return;
  // 重新进入预检页会回到第 1 页，用真实按钮逐页前进到 AI 检测页（每一步都会落库）
  for (let guard = 0; guard < 3 && s.v2Step < 3; guard += 1) {
    const fromStep = s.v2Step;
    await flow.mp.pageScrollTo(10000);
    await sleep(500);
    await tapDirect(flow, '.v2-next-submit');
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.v2Step === fromStep + 1 && !current.saving ? current : null;
    }, { timeout: 45000, interval: 700, label: `预检从第 ${fromStep} 步进入下一步` });
  }
  if (s.v2Step !== 3) throw new Error(`预检未能进入第 3 步，当前 v2Step=${s.v2Step}`);
  // 等待首次生成落定
  await flow.waitFor(async () => !(await data(flow)).vehicleGenerating, { timeout: 5000, interval: 500, label: '等待生成状态开始' }).catch(() => {});
  let state = await flow.waitFor(async () => {
    const d = await data(flow);
    if (d.vehicleGenerating) return null;
    return d;
  }, { timeout: 180000, interval: 1000, label: 'AI 检测建议生成结束' });
  await flow.screenshot('308-precheck-step3');
  flow.log('step3-state', {
    generating: state.vehicleGenerating, error: state.vehicleGenerateError,
    candidates: (state.vehicleCandidates || []).length,
    baseline: (state.vehicleBaselineList || []).length,
    items: state.vehicleItemCount, session: state.vehicleSession && state.vehicleSession.status
  });
  if (state.vehicleGenerateError && !((state.vehicleCandidates || []).length || state.vehicleItemCount)) {
    const retry = await (await flow.page()).$('.v2-error-actions .btn');
    if (retry) {
      await retry.tap();
      await sleep(800);
      await flow.waitFor(async () => !(await data(flow)).vehicleGenerating, { timeout: 180000, interval: 1000, label: 'AI 检测建议重试生成' });
    }
  }
  state = await data(flow);
  if ((state.vehicleCandidates || []).length) {
    await flow.screenshot('309-precheck-candidates');
    await tapReliable(flow, '.v2-cand-adopt', { timeout: 10000, after: 900 });
    await flow.waitFor(async () => {
      const d = await data(flow);
      return !d.vehicleAdopting && (d.vehicleItemCount || 0) > 0 && !(d.vehicleCandidates || []).length ? d : null;
    }, { timeout: 60000, interval: 800, label: '采用本车检查清单' });
  }
  state = await data(flow);
  const flatten = (d) => (d.checklist || [])
    .reduce((all, g) => all.concat((g.items || []).map((it) => ({ ...it, groupKey: g.group }))), [])
    .concat((d.extras || []).map((it) => ({ ...it, groupKey: 'extras' })));
  // 漏检校验：还有必检未确认时点完成预检，应被拦住。
  let items = flatten(state);
  let requiredPending = items.filter((it) => it.requiredNow && !it.result && !it.locked);
  if (requiredPending.length) {
    await flow.mp.pageScrollTo(10000);
    await sleep(500);
    await tapDirect(flow, '.v2-next-submit');
    const blocked = await flow.waitFor(async () => {
      const d = await data(flow);
      return d.formErrorVisible ? d : null;
    }, { timeout: 15000, interval: 500, label: '完成预检必检校验' });
    await flow.assert((blocked.formErrors || blocked.formErrorGroups || []).length > 0, '未确认必检项被拦住', {
      errors: (blocked.formErrorGroups || []).map((g) => g.label)
    });
    await flow.screenshot('310-precheck-missing-error');
    await closeErrorPanel(flow);
  }
  // 举升：只要页面还没举升就先勾上，后续全项检查与 AI 写底盘项都基于已举升状态
  state = await data(flow);
  if (state.liftDone !== true) {
    const liftRow = await (await flow.page()).$('.lift-row');
    if (liftRow) await liftRow.tap();
    else await flow.tapSelector('.lift-switch', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).liftDone === true, { timeout: 15000, interval: 500, label: '打开举升' });
  }
  // AI 对话框实测：发真实漏油照片 + 指令，把异常写入当前预检页并绑定照片
  const chatResult = await chatSend(flow, {
    image: LEAK_IMG,
    text: '举升看到发动机油底壳密封处渗油，底盘护板有油渍。把「发动机」这一项预检记为异常并绑上刚发的照片，处理方法写“更换油底壳密封垫及机油”。',
    label: '预检-AI记录发动机渗油异常'
  });
  let aiItemState = await waitForAiActionResult(flow, (st) => {
    const all = flatten(st);
    const hit = all.find((it) => /发动机|油底壳/.test(`${it.name || ''}${it.label || ''}`) && it.result === 'abnormal');
    return hit && ((hit.boundPhotos || []).length || hit.photoCount > 0 || (hit.photos || []).length || hit.photoId) ? st : null;
  }, { timeout: 30000, label: 'AI 将发动机渗油写入预检并挂照片' });
  const aiLeakItem = flatten(aiItemState).find((it) => /发动机|油底壳/.test(`${it.name || ''}${it.label || ''}`) && it.result === 'abnormal');
  flow.log('ai-precheck-applied', {
    key: aiLeakItem && aiLeakItem.key,
    name: aiLeakItem && (aiLeakItem.name || aiLeakItem.label),
    result: aiLeakItem && aiLeakItem.result,
    photoCount: ((aiLeakItem && (aiLeakItem.boundPhotos || [])) || []).length || (aiLeakItem && aiLeakItem.photoCount) || 0,
    receipt: chatResult.summary
  });
  await flow.screenshot('312-precheck-ai-leak');
  await closeAgentChat(flow);
  // AI 写入后把页面上剩余所有可见检查项补齐（含常规项），模拟门店“所有项目都做好了”的状态
  for (let pass = 0; pass < 10; pass += 1) {
    state = await data(flow);
    const all = flatten(state);
    const pending = all.filter((it) => (!it.result || it.result === 'unchecked') && !it.locked && it.visible !== false);
    if (!pending.length) break;
    for (const candidate of pending) {
      let item = await (await flow.page()).$(`#item-${candidate.key}`);
      if (!item) {
        // 分组可能折叠或不在视口：滚动定位
        await flow.mp.pageScrollTo(0);
        await sleep(200);
        item = await (await flow.page()).$(`#item-${candidate.key}`);
      }
      if (!item) throw new Error(`找不到检查项节点 ${candidate.key}`);
      if (candidate.liftBlocked) {
        const na = await item.$('.check-seg__opt--na');
        if (na) {
          await na.tap();
          await sleep(300);
          item = await (await flow.page()).$(`#item-${candidate.key}`);
          const input = item ? await item.$('.check-evidence--na input') : null;
          if (input) await input.input('当前条件不具备，暂不检查');
        }
      } else {
        const normal = await item.$('.check-seg__opt--normal');
        if (normal) await normal.tap();
      }
      await sleep(160);
    }
  }
  state = await data(flow);
  items = flatten(state);
  const missing = items.filter((it) => it.requiredNow && !it.result && it.visible !== false);
  if (missing.length) throw new Error(`预检仍有未完成项：${missing.map((e) => `${e.key}/${e.liftBlocked ? 'lift' : 'normal'}`).join(',')}`);
  await flow.mp.pageScrollTo(0);
  await sleep(300);
  // AI 对话框实测：页面所有必检都已完成时询问，检查是否还会误报缺项
  const sceneBeforeAsk = await data(flow);
  const sceneFields = (sceneBeforeAsk.agentScene && sceneBeforeAsk.agentScene.fields) || {};
  flow.log('ai-precheck-scene-before-question', {
    summary: (sceneBeforeAsk.agentScene && sceneBeforeAsk.agentScene.summary || '').slice(0, 400),
    checklistDetail: String(sceneFields['页面检查清单全部项目当前值'] || '').slice(0, 1600),
    pageMissingInScene: String(sceneFields['页面检查清单全部项目当前值'] || '').split(/\r?\n/).filter((line) => /未检查|未记录/.test(line)).length
  });
  const doneChat = await chatSend(flow, {
    text: '现在预检做完了吗？还有哪些必检项没做？',
    label: '预检全部完成后-AI核对缺项'
  });
  flow.log('ai-precheck-done-question', {
    pageMissingCount: 0, reply: doneChat.summary.reply,
    actions: doneChat.summary.actions
  });
  await flow.assert(!/还没做完|还有\s*\d+\s*项(?:必检)?(?:没|未)/.test(String(doneChat.summary.reply || '')),
    '预检全部完成后 AI 不再误报必检缺项', { reply: doneChat.summary.reply, actions: doneChat.summary.actions });
  await flow.screenshot('311a-precheck-ai-all-done');
  await closeAgentChat(flow);
  await flow.screenshot('311-precheck-complete');
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  await tapDirect(flow, '.v2-next-submit');
  await flow.waitFor(async () => {
    const st = await flow.state();
    return st.route === 'pages/order/detail/index' ? st : null;
  }, { timeout: 90000, interval: 800, label: '完成预检并返回工单' });
  await sleep(900);
  saveContext({ rank: 3, stage: 'inspected' });
}

// ---------- 4. 发布预检报告 ----------
async function publishPrecheckReport(flow, context) {
  let s = await reload(flow, 'pages/precheck-report/index', context.orderId,
    (x) => !x.loading && x.report && x.precheckCompleted === true);
  if (!s.canPublish && !s.latest) {
    await sleep(1500);
    s = await data(flow);
  }
  if (!s.canPublish && !s.latest) {
    throw new Error(`报告不能发布：${JSON.stringify({ missingHandling: s.missingHandling, precheckCompleted: s.precheckCompleted, finished: s.finished })}`);
  }
  if (!s.latest) {
    await flow.tapText('确认并发布报告', { exact: true });
    await flow.waitFor(async () => !!(await data(flow)).latest, { timeout: 60000, label: '发布预检报告' });
  }
  s = await data(flow);
  await flow.assert(!!s.latest && !!s.latest.id, '预检报告已发布', { reportId: s.latest.id, version: s.latest.version });
  await flow.screenshot('312-precheck-report-published');
  saveContext({ rank: 4, stage: 'report-published', precheckReportId: s.latest.id });
}

// ---------- 5. 创建主报价（只含深度诊断/拆检费，备注发动机异响） ----------
async function handleQuoteAlerts(flow, state) {
  if (!state.alertReviewMode) return;
  await flow.screenshot('317-quote-ai-alerts');
  const page = await flow.page();
  const comp = (await page.$('#ai-alerts')) || (await page.$('ai-alerts'));
  if (!comp) throw new Error('AI 预警面板未找到');
  const btns = await comp.$$('.ai-alerts-foot-btn');
  let tapped = false;
  for (const btn of btns) {
    const text = String(await btn.text() || '');
    if (text.includes('仍要')) {
      await btn.tap();
      tapped = true;
      break;
    }
  }
  if (!tapped) throw new Error('找不到“仍要发给车主”按钮');
  await sleep(800);
}
async function submitQuoteAndGetPath(flow) {
  await flow.mp.pageScrollTo(10000);
  await sleep(700);
  await tapDirect(flow, '.quote-submit');
  const s = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.alertReviewMode && !current.submitting) return current;
    if (current.quoteOwnerLink && current.quoteOwnerLink.path && !current.submitting) return current;
    if (current.formErrorVisible && !current.submitting) return current;
    return null;
  }, { timeout: 90000, interval: 900, label: '提交报价/等待 AI 预警' });
  if (s.formErrorVisible && !s.quoteOwnerLink) {
    throw new Error(`报价提交校验失败：${JSON.stringify(s.formErrors)}`);
  }
  if (s.alertReviewMode) {
    await handleQuoteAlerts(flow, s);
    return flow.waitFor(async () => {
      const current = await data(flow);
      if (current.formErrorVisible && !current.submitting && !current.quoteOwnerLink) {
        throw new Error(`报价确认后提交失败：${JSON.stringify(current.formErrors)}`);
      }
      return current.quoteOwnerLink && current.quoteOwnerLink.path && !current.submitting ? current : null;
    }, { timeout: 90000, interval: 900, label: 'AI 预警确认后发出报价' });
  }
  return s;
}
async function createMainQuote(flow, context) {
  let s = await reload(flow, 'pages/quote/edit/index', context.orderId,
    (x) => x.order && Array.isArray(x.lines) && !x.linesPreparing && !x.draftLoading && x.canWrite !== false);
  if (s.mainQuote && ['sent', 'confirmed'].includes(s.mainQuote.status)) {
    if (!context.quoteOwnerPath) throw new Error('主报价已发出但缺少车主报价路径');
    return;
  }
  await flow.screenshot('313-quote-empty');
  // 清空已有行（预检模板可能带出）
  let lines = s.lines || [];
  while (lines.length) {
    const index = lines.length - 1;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await tapReliable(flow, `.line__remove[data-index="${index}"]`, { timeout: 10000 });
      const current = await data(flow);
      if ((current.lines || []).length <= index) break;
      await sleep(600);
    }
    s = await data(flow);
    if ((s.lines || []).length > index) throw new Error(`移除第 ${index + 1} 条报价行未生效`);
    lines = s.lines || [];
  }
  // 打开深度诊断/拆检费
  if (s.detectionEnabled !== true) {
    let toggleSelector = '';
    for (const candidate of ['.detection-fee__main switch', '.detection-fee__main .switch', '.detection-fee__switch']) {
      if (await (await flow.page()).$(candidate)) { toggleSelector = candidate; break; }
    }
    if (!toggleSelector) throw new Error('找不到深度诊断/拆检费开关');
    await tapReliable(flow, toggleSelector, { timeout: 10000, after: 1000 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.detectionEnabled === true ? current : null;
    }, { timeout: 15000, interval: 500, label: '打开深度诊断/拆检费' });
  }
  await flow.assert(!s.selectedAuthorizationId && (s.teardownScopeItems || []).length === 0,
    '主报价未选已确认授权与拆检部位（走报价备注生成拆检项路径）', {
      selectedAuthorizationId: s.selectedAuthorizationId, scopeItems: (s.teardownScopeItems || []).map((i) => i.part)
    });
  // 漏填校验：金额/说明/约定不填直接发 → 拦住
  await flow.mp.pageScrollTo(10000);
  await sleep(600);
  await tapDirect(flow, '.quote-submit');
  const bad = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.formErrorVisible ? current : null;
  }, { timeout: 12000, interval: 500, label: '报价漏填校验' });
  const badKeys = Object.keys(bad.fieldErrors || {}).filter((k) => bad.fieldErrors[k]);
  await flow.assert(badKeys.length >= 2 || (bad.formErrors || []).length >= 2, '报价漏填诊断费/说明/约定被拦住', {
    fieldErrors: bad.fieldErrors
  });
  await flow.screenshot('314-quote-missing-error');
  await closeErrorPanel(flow);
  // 填写
  await flow.inputSelector('.detection-fee__textarea', INSPECTION_NOTE);
  await flow.inputSelector('input[data-field="detectionPrice"]', INSPECTION_PRICE_YUAN);
  s = await data(flow);
  if (!s.detectionStandardChecked) {
    await tapReliable(flow, '.fee-term-check', { timeout: 10000, after: 600 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.detectionStandardChecked ? current : null;
    }, { timeout: 10000, interval: 400, label: '勾选标准收取约定' });
  }
  s = await data(flow);
  await flow.assert(s.detectionNote === INSPECTION_NOTE && Number(s.detectionPrice) === INSPECTION_PRICE_CENTS,
    '拆检费说明与金额写入', { note: s.detectionNote, price: s.detectionPrice });
  await flow.screenshot('315-quote-filled');
  const issued = await submitQuoteAndGetPath(flow);
  const quoteOwnerPath = issued.sharePath || (issued.quoteOwnerLink && issued.quoteOwnerLink.path);
  await flow.assert(!!quoteOwnerPath && quoteOwnerPath.includes('quote'), '主报价已发出并生成车主路径', {
    quoteOwnerPath, quoteId: issued.quoteOwnerLink && issued.quoteOwnerLink.quoteId
  });
  await flow.screenshot('316-quote-issued');
  saveContext({
    rank: 5, stage: 'quote-sent', quoteOwnerPath,
    quoteId: issued.quoteOwnerLink.quoteId || '', mainTotalCents: INSPECTION_PRICE_CENTS
  });
}

// ---------- 6. 车主确认主报价 ----------
async function ownerConfirmMainQuote(flow, context) {
  if (!context.quoteOwnerPath) throw new Error('缺少车主报价确认路径');
  await flow.mp.reLaunch(context.quoteOwnerPath);
  await flow.waitRoute('pages/owner/quote/index', { timeout: 30000 });
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && Array.isArray(current.lines) && current.lines.length ? current : null;
  }, { timeout: 45000, interval: 700, label: '车主报价页加载' });
  const inspection = s.lines.find((line) => line.kind === 'inspection');
  await flow.assert(!!inspection && inspection.name === '深度诊断/拆检费'
    && Number(inspection.price) === INSPECTION_PRICE_CENTS && Number(inspection.qty) === 1,
    '车主端看到深度诊断/拆检费及金额', {
    name: inspection && inspection.name, price: inspection && inspection.price, qty: inspection && inspection.qty
  });
  if (s.detail.quote.status === 'confirmed') {
    saveContext({ rank: 6, stage: 'main-confirmed' });
    return;
  }
  // 漏选校验：还没勾同意就点确认 → 提示还有 1 项未选择
  await ownerChoiceConfirm(flow);
  const errState = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.formErrorVisible ? current : null;
  }, { timeout: 10000, interval: 400, label: '车主未选校验' }).catch(() => null);
  if (errState) {
    await flow.screenshot('318-owner-quote-missing-decision');
    await closeErrorPanel(flow);
  }
  for (let index = 0; index < s.lines.length; index += 1) {
    const line = (await data(flow)).lines[index];
    if (!line || line.preauthorized || line.decision) continue;
    await tapReliable(flow, `.decision-btn[data-index="${index}"][data-decision="agree"]`, { timeout: 10000 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[index] && current.lines[index].decision === 'agree' ? current : null;
    }, { timeout: 10000, interval: 300, label: `车主同意第 ${index + 1} 项` });
  }
  await flow.screenshot('319-owner-quote-agreed');
  await modalConfirm(flow, true);
  await ownerChoiceConfirm(flow);
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote && current.detail.quote.status === 'confirmed'
      && !current.submitting ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认主报价' });
  const modals = await finishModals(flow);
  flow.log('owner-main-quote-modal', { modals });
  await flow.screenshot('320-owner-quote-confirmed');
  saveContext({ rank: 6, stage: 'main-confirmed' });
}

// ---------- 7. 拆检页：头部已授权 → 拆检记录 → 报告 ----------
async function teardownRecordAndReport(flow, context) {
  let s = await reload(flow, 'pages/teardown/index', context.orderId,
    (x) => x.view && !x.loading && (x.items || []).length > 0);
  await flow.assert(s.items.length >= 1 && s.items[0].part === TEARDOWN_PART,
    '拆检页头部显示车主已同意的拆检部位（报价备注自动生成）', {
    items: s.items.map((i) => ({ part: i.part, reason: i.reason, status: i.authorizationStatus, amount: i.authorizationAmount }))
  });
  await flow.assert(s.hero && s.hero.authorizedCount === s.items.length && s.activeTab === 'record',
    '头部已授权摘要正确且默认进入拆检 tab', { hero: s.hero, activeTab: s.activeTab, tabs: s.tabs });
  await flow.assert(String(s.items[0].reason || '').includes('发动机有渗油'), '拆检项原因保留报价说明', {
    reason: s.items[0].reason
  });
  await flow.screenshot('321-teardown-hero-record');

  // 三页签切换实测
  await tapDirect(flow, '.teardown-tab[data-tab="auth"]');
  await flow.waitFor(async () => (await data(flow)).activeTab === 'auth', { timeout: 8000, interval: 300, label: '切到授权 tab' });
  await flow.screenshot('322-teardown-auth-tab');
  await tapDirect(flow, '.teardown-tab[data-tab="report"]');
  await flow.waitFor(async () => (await data(flow)).activeTab === 'report', { timeout: 8000, interval: 300, label: '切到报告 tab' });
  await flow.screenshot('323-teardown-report-tab-empty');
  await tapDirect(flow, '.teardown-tab[data-tab="record"]');
  await flow.waitFor(async () => (await data(flow)).activeTab === 'record', { timeout: 8000, interval: 300, label: '切回拆检 tab' });
  // 头部主按钮联动：先切到授权再点头部按钮应回到拆检
  await tapDirect(flow, '.teardown-tab[data-tab="auth"]');
  await sleep(300);
  const heroActionLabel = s.hero.actionLabel;
  await tapReliable(flow, '#teardown-hero-action', { timeout: 10000 });
  await flow.waitFor(async () => (await data(flow)).activeTab === 'record', { timeout: 8000, interval: 300, label: '头部按钮进入拆检记录' });
  flow.log('teardown-hero-action', { label: heroActionLabel });

  // 拆检记录：异常但漏填现象/漏拍照 → 保存被拦住
  s = await data(flow);
  const selected = (s.recordRows || [])[0] || {};
  if (selected.draftResult !== 'abnormal') {
    await tapReliable(flow, '.teardown-result[data-index="0"][data-result="abnormal"]', { timeout: 10000 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.recordRows[0] && current.recordRows[0].draftResult === 'abnormal' ? current : null;
    }, { timeout: 10000, interval: 300, label: '选择拆检结果异常' });
  }
  const beforeSave = await data(flow);
  if (!beforeSave.recordRows[0].result) {
    await tapDirect(flow, '#teardown-results ~ .btn, .card .btn--block');
    // 上面的选择器不稳定，改用文本精确点击
  }
  const saveBtnByText = async () => {
    await flow.mp.pageScrollTo(10000);
    await sleep(500);
    const page = await flow.page();
    const btns = await page.$$('.btn');
    for (const btn of btns) {
      const text = String(await btn.text() || '').trim();
      if (text === '保存拆检结果') { await btn.tap(); await sleep(500); return true; }
    }
    return false;
  };
  const now0 = await data(flow);
  if (!now0.recordRows[0].result) {
    await saveBtnByText();
    const err = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.formErrorVisible ? current : null;
    }, { timeout: 12000, interval: 400, label: '拆检异常漏填校验' });
    const msgs = (err.formErrors || []).map((e) => e.message || '').join('|');
    await flow.assert(/写明现象|现场照片/.test(msgs), '异常拆检漏填现象/照片被拦住', { msgs });
    await flow.screenshot('324-teardown-abnormal-missing-error');
    await closeErrorPanel(flow);
  }
  // 填写发现 + 上传照片
  await flow.inputSelector('#teardown-finding-0', TEARDOWN_FINDING);
  const cur = await data(flow);
  if (!(cur.recordRows[0].draftPhotos || []).length) {
    await flow.useTestImage(TEARDOWN_IMG);
    try {
      await tapReliable(flow, '#teardown-photo-0 .teardown-photo-add[data-index="0"]', { timeout: 10000, after: 600 });
      await flow.waitFor(async () => {
        const current = await data(flow);
        const row = (current.recordRows || [])[0] || {};
        return (row.draftPhotos || []).length >= 1 && !row.uploading ? current : null;
      }, { timeout: 90000, interval: 1000, label: '拆检现场照片上传' });
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
  }
  await flow.screenshot('325-teardown-record-filled');
  await saveBtnByText();
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    const savedItem = (current.view.items || [])[0] || {};
    return !current.savingResults && savedItem.result === 'abnormal' && savedItem.finding === TEARDOWN_FINDING
      && (savedItem.photos || []).length >= 1 ? current : null;
  }, { timeout: 45000, interval: 800, label: '保存拆检结果' });
  await flow.assert(s.hero.recordedCount === 1 && /已记录 1\/1/.test(s.hero.progressText), '头部进度更新为已记录 1/1', {
    progressText: s.hero.progressText
  });
  await flow.assert((s.abnormalResultItems || []).length === 1 && (s.abnormalResultItems[0].part === TEARDOWN_PART),
    '拆检发现异常卡片出现并指向报价增项', { abnormal: s.abnormalResultItems });
  await flow.screenshot('326-teardown-record-saved');

  // AI 对话框实测：读取当前拆检状态，确认回答基于已保存结果而不是泛泛而谈
  const tdChat = await chatSend(flow, {
    text: '帮我核对一下现在拆检授权、结果记录和报告状态，下一步做什么？',
    label: '拆检-AI核对拆检与报告状态'
  });
  await flow.assert(/发动机|异常|报告/.test(String(tdChat.summary.reply || '')), '拆检页 AI 回复结合本单当前拆检状态', {
    reply: tdChat.summary.reply, actions: tdChat.summary.actions
  });
  await flow.screenshot('326b-teardown-ai-state');
  await closeAgentChat(flow);

  // 报告 tab：发布并发送车主
  await tapDirect(flow, '.teardown-tab[data-tab="report"]');
  await flow.waitFor(async () => (await data(flow)).activeTab === 'report', { timeout: 8000, interval: 300, label: '切到报告 tab' });
  let reportState = await data(flow);
  if (!reportState.latestReport) {
    await flow.tapText('发布拆检报告', { exact: true });
    reportState = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.latestReport && current.latestReport.version >= 1 && !current.publishing ? current : null;
    }, { timeout: 45000, interval: 800, label: '发布拆检报告' });
  }
  await flow.assert(reportState.latestReport.summary && reportState.latestReport.summary.abnormal >= 1,
    '拆检报告汇总包含 1 项异常', { summary: reportState.latestReport.summary });
  await flow.screenshot('327-teardown-report-published');
  if (!reportState.sharePath || !reportState.sharePath.startsWith('/pages/owner/teardown/index?token=')) {
    await flow.tapText('发送给车主', { exact: true });
    reportState = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.sharePath && current.sharePath.startsWith('/pages/owner/teardown/index?token=') ? current : null;
    }, { timeout: 30000, interval: 600, label: '生成拆检报告分享路径' });
  }
  await flow.screenshot('328-teardown-share-sheet');
  const close = await (await flow.page()).$('.action-sheet .btn--ghost');
  if (close) await close.tap();
  await sleep(400);

  // 回拆检 tab，准备带出增项
  await tapDirect(flow, '.teardown-tab[data-tab="record"]');
  await flow.waitFor(async () => (await data(flow)).activeTab === 'record', { timeout: 8000, interval: 300, label: '回拆检 tab' });
  await flow.screenshot('329-teardown-record-ready-for-supplement');
  saveContext({
    rank: 7, stage: 'teardown-recorded',
    teardownReportPath: reportState.sharePath, teardownReportId: reportState.latestReport.id
  });
}

// ---------- 8. 拆检异常带出增项报价 ----------
async function supplementQuote(flow, context) {
  if (context.supplementOwnerPath) return;
  let s = await reload(flow, 'pages/teardown/index', context.orderId,
    (x) => x.view && !x.loading && (x.items || []).length > 0);
  if (s.activeTab !== 'record') {
    await tapDirect(flow, '.teardown-tab[data-tab="record"]');
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.activeTab === 'record' ? current : null;
    }, { timeout: 10000, interval: 300, label: '切回拆检 tab（带出增项）' });
  }
  await flow.assert((s.abnormalResultItems || []).length >= 1, '拆检 tab 有异常发现可带出增项', {
    abnormal: s.abnormalResultItems
  });
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  await flow.tapText('去报价', { exact: true });
  await flow.waitRoute('pages/quote/edit/index', { timeout: 30000 });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && Array.isArray(current.lines) && !current.linesPreparing && !current.draftLoading && current.isSupplement ? current : null;
  }, { timeout: 90000, interval: 700, label: '增项报价页加载' });
  const prefilledFinding = (s.lines || []).find((line) => String(line.name || '').includes(TEARDOWN_PART)
    || String(line.findingTitle || '').includes(TEARDOWN_PART));
  await flow.assert((s.missingFindingsCount || 0) >= 1 || !!prefilledFinding,
    '增项页自动带入拆检异常发现（或可点按钮带出）', {
    missingFindingsCount: s.missingFindingsCount, lines: (s.lines || []).map((l) => l.name), photos: (s.photos || []).length
  });
  await flow.screenshot('330-supplement-empty');
  // 漏填校验：原因/项目/照片都空直接发 → 拦住
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  await tapDirect(flow, '.quote-submit');
  const bad = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.formErrorVisible ? current : null;
  }, { timeout: 12000, interval: 500, label: '增项漏填校验' });
  await flow.assert((bad.formErrors || []).length > 0, '增项缺原因/明细/照片被拦住', {
    errors: (bad.formErrors || []).map((e) => e.label || e.key)
  });
  await flow.screenshot('331-supplement-missing-error');
  await closeErrorPanel(flow);
  // 填增项原因
  await flow.inputSelector('textarea[data-field="changeReason"]', CHANGE_REASON);
  // 带出检测发现
  let linesBefore = (await data(flow)).lines || [];
  let appended = linesBefore.find((l) => String(l.name || '').includes(TEARDOWN_PART));
  if (!appended) {
    const missingBtn = await (await flow.page()).$('.quote-missing__btn');
    if (missingBtn) await missingBtn.tap();
    else await flow.tapText('带出检测发现', { exact: true });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return (current.lines || []).some((l) => String(l.name || '').includes('发动机')) ? current : null;
    }, { timeout: 12000, interval: 400, label: '带出拆检发现为报价行' });
    await sleep(400);
  }
  s = await data(flow);
  const lineIndex = (s.lines || []).findIndex((l) => String(l.name || '').includes('发动机') || String(l.findingTitle || '').includes('发动机'));
  if (lineIndex < 0) throw new Error(`带出的拆检发现行未找到：${JSON.stringify((s.lines || []).map((l) => l.name))}`);
  const line0 = s.lines[lineIndex];
  flow.log('supplement-line-from-finding', {
    name: line0.name, note: line0.note, photoId: line0.photoId, detailOpen: line0.detailOpen
  });
  // 修改项目名/数量/金额/工时
  await flow.inputSelector(`.line [data-index="${lineIndex}"][data-field="name"]`, REPAIR_NAME);
  await flow.inputSelector(`.line [data-index="${lineIndex}"][data-field="qty"]`, '1');
  await flow.inputSelector(`.line [data-index="${lineIndex}"][data-field="price"]`, REPAIR_PRICE_YUAN);
  s = await data(flow);
  if ((s.lines[lineIndex].supplyType || '') !== 'service') {
    await tapReliable(flow, `.supply-option[data-index="${lineIndex}"][data-value="service"]`, { timeout: 10000, after: 600 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[lineIndex] && current.lines[lineIndex].supplyType === 'service' ? current : null;
    }, { timeout: 10000, interval: 300, label: '选择纯工时' });
  }
  // 确认依据照片已自动关联；若没关联则展开明细手动点选
  s = await data(flow);
  if (!s.lines[lineIndex].photoId) {
    if (!s.lines[lineIndex].detailOpen) {
      await tapReliable(flow, `.line__detail-toggle[data-index="${lineIndex}"]`, { timeout: 10000, after: 500 });
    }
    const photoEls = await (await flow.page()).$$('.line .evidence-photo');
    if (!photoEls.length) throw new Error('增项页没有可选的已确认现场照片');
    const firstPhoto = await photoEls[0].attribute('data-photo-id');
    await tapReliable(flow, `.line .evidence-photo[data-photo-id="${firstPhoto}"]`, { timeout: 10000, after: 500 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[lineIndex] && current.lines[lineIndex].photoId ? current : null;
    }, { timeout: 10000, interval: 300, label: '关联增项现场照片' });
  }
  // 清理页面里其余未填/自动带出的报价行，只保留本次要发的已填增项行
  s = await data(flow);
  if ((s.lines || []).length > 1) {
    flow.log('supplement-extra-lines-before-cleanup', (s.lines || []).map((l) => ({
      name: l.name, findingTitle: l.findingTitle, price: l.price, supplyType: l.supplyType
    })));
    for (let pass = 0; pass < 5; pass += 1) {
      s = await data(flow);
      const keepIndex = (s.lines || []).findIndex((l) => String(l.name || '') === REPAIR_NAME);
      if ((s.lines || []).length <= 1 && keepIndex >= 0) break;
      const removeIndex = (s.lines || []).findIndex((_, idx) => idx !== keepIndex);
      if (removeIndex < 0) break;
      const beforeCount = (s.lines || []).length;
      const btn = await (await flow.page()).$(`.line__remove[data-index="${removeIndex}"]`);
      if (!btn) throw new Error('增项页多出报价行且找不到删除按钮');
      await btn.tap();
      await flow.waitFor(async () => {
        const current = await data(flow);
        const keep = (current.lines || []).find((l) => String(l.name || '') === REPAIR_NAME);
        return keep && (current.lines || []).length < beforeCount ? current : null;
      }, { timeout: 8000, interval: 300, label: '清理增项多余报价行' });
      await sleep(300);
    }
  }
  s = await data(flow);
  const finalLineIndex = (s.lines || []).findIndex((l) => String(l.name || '') === REPAIR_NAME);
  await flow.assert(finalLineIndex >= 0
    && Number(s.lines[finalLineIndex].price) === REPAIR_PRICE_CENTS
    && s.lines[finalLineIndex].photoId && String(s.changeReason || '').length >= 2,
    '增项项目、金额、原因、依据照片齐全', {
    name: s.lines[finalLineIndex] && s.lines[finalLineIndex].name,
    price: s.lines[finalLineIndex] && s.lines[finalLineIndex].price,
    photoId: s.lines[finalLineIndex] && s.lines[finalLineIndex].photoId,
    changeReason: s.changeReason
  });
  await flow.screenshot('332-supplement-filled');
  const issued = await submitQuoteAndGetPath(flow);
  const pathOut = issued.sharePath || (issued.quoteOwnerLink && issued.quoteOwnerLink.path);
  await flow.assert(!!pathOut && pathOut.includes('quote'), '增项报价已发出并生成车主路径', {
    pathOut, quoteId: issued.quoteOwnerLink && issued.quoteOwnerLink.quoteId
  });
  await flow.screenshot('333-supplement-issued');
  saveContext({
    rank: 8, stage: 'supplement-sent', supplementOwnerPath: pathOut,
    supplementQuoteId: issued.quoteOwnerLink.quoteId || '',
    supplementTotalCents: REPAIR_PRICE_CENTS
  });
}

// ---------- 9. 车主确认增项 ----------
async function ownerConfirmSupplement(flow, context) {
  if (!context.supplementOwnerPath) throw new Error('缺少车主增项确认路径');
  await flow.mp.reLaunch(context.supplementOwnerPath);
  await flow.waitRoute('pages/owner/quote/index', { timeout: 30000 });
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && Array.isArray(current.lines) && current.lines.length ? current : null;
  }, { timeout: 45000, interval: 700, label: '车主增项页加载' });
  if (s.detail.quote.status === 'confirmed') {
    saveContext({ rank: 9, stage: 'supplement-confirmed' });
    return;
  }
  await flow.assert(s.lines.some((l) => String(l.name || '') === REPAIR_NAME
    && Number(l.price) === REPAIR_PRICE_CENTS), '车主端看到增项项目与金额', {
    lines: s.lines.map((l) => ({ name: l.name, price: l.price, kind: l.kind }))
  });
  for (let index = 0; index < s.lines.length; index += 1) {
    const line = (await data(flow)).lines[index];
    if (!line || line.preauthorized || line.decision) continue;
    await tapReliable(flow, `.decision-btn[data-index="${index}"][data-decision="agree"]`, { timeout: 10000 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[index] && current.lines[index].decision === 'agree' ? current : null;
    }, { timeout: 10000, interval: 300, label: `车主同意增项第 ${index + 1} 项` });
  }
  await flow.screenshot('334-owner-supplement-agreed');
  await modalConfirm(flow, true);
  await ownerChoiceConfirm(flow);
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote && current.detail.quote.status === 'confirmed'
      && !current.submitting ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认增项报价' });
  const modals = await finishModals(flow);
  flow.log('owner-supplement-modal', { modals });
  await flow.screenshot('335-owner-supplement-confirmed');
  saveContext({ rank: 9, stage: 'supplement-confirmed' });
}

// ---------- 10. 派工/开工/施工留证/提交质检 ----------
async function workAndQualityPending(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  let status = s.order.workflowStatus;
  if (['quote_ready', 'quote_pending', 'supplement_pending'].includes(status)) {
    throw new Error(`报价未完成，状态 ${status}`);
  }
  if (status === 'assignment_pending') {
    await tapWorkflowAction(flow, 'assign');
    await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
    const employee = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.employees && current.employees[0] ? current.employees[0] : null;
    }, { timeout: 15000, label: '可选施工人员' });
    await sleep(700);
    await flow.screenshot('336-assign-sheet');
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      let current = await data(flow);
      if (current.order.workflowStatus !== 'assignment_pending' && current.order.assignedToId) break;
      if (!current.showAssignment) {
        await tapWorkflowAction(flow, 'assign');
        await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
        await sleep(700);
      }
      const option = await (await flow.page()).$(`.employee-option[data-id="${employee.id}"]`);
      if (!option) throw new Error('派工弹层找不到可选施工人员');
      await option.tap();
      await sleep(1200);
      current = await data(flow);
      if (current.order.workflowStatus !== 'assignment_pending' && current.order.assignedToId) break;
    }
    await flow.waitFor(async () => ['ready_to_start', 'repairing'].includes((await data(flow)).order.workflowStatus),
      { timeout: 45000, label: '派工完成' });
    s = await data(flow);
    await flow.assert(!!s.order.assignedToId, '派工已写入工单', { assignedToName: s.order.assignedToName });
    status = s.order.workflowStatus;
  }
  if (status === 'ready_to_start') {
    await tapWorkflowAction(flow, 'start');
    await flow.waitFor(async () => (await data(flow)).order.startedAt, { timeout: 45000, label: '开工' });
    await flow.assert(!!(await data(flow)).order.startedAt, '开工时间已登记');
  }
  s = await reload(flow, 'pages/work-evidence/index', context.orderId, (x) => x.items && x.items.length);
  const itemCount = (s.items || []).length;
  await flow.screenshot('337-work-evidence');
  for (let index = 0; index < itemCount; index += 1) {
    let item = (await data(flow)).items[index];
    if (!item) continue;
    if (item.completedAt) continue;
    if (!item.note || hasNotePlaceholder(item.note)) {
      await flow.inputSelector(`.work-note[data-index="${index}"]`, index === 0 ? REPAIR_NOTE : `E2E：${item.name || '施工项目'}已按报价完成。`);
    }
    item = (await data(flow)).items[index];
    const finishGroup = (item.groups || []).find((group) => group.kind === 'finish');
    if (finishGroup && !finishGroup.photos.length) {
      try {
        await flow.useTestImage(WORK_IMG);
        await flow.tapSelector(`.work-add-photo[data-index="${index}"][data-kind="finish"]`, { timeout: 10000 });
        await flow.waitFor(async () => {
          const current = await data(flow);
          const group = ((current.items[index] || {}).groups || []).find((entry) => entry.kind === 'finish');
          return group && group.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError);
        }, { timeout: 90000, interval: 1000, label: `第 ${index + 1} 项完工照上传` });
      } finally {
        await flow.restoreChooseMedia().catch(() => {});
      }
    }
    item = (await data(flow)).items[index];
    if (item.needsActionBasis && !item.actionBasis) {
      await flow.tapText('处理后恢复，未鉴定故障件', { exact: true, timeout: 10000 }).catch(() => {});
    }
    await flow.waitFor(async () => !(await data(flow)).items[index].saving,
      { timeout: 40000, interval: 500, label: `第 ${index + 1} 项上一次保存结束` });
    for (let attempt = 1; attempt <= 3 && !(await data(flow)).items[index].completedAt; attempt += 1) {
      await flow.tapSelector(`.btn[data-index="${index}"][data-complete="true"]`, { timeout: 10000 });
      try {
        await flow.waitFor(async () => {
          const current = await data(flow);
          return ((current.items || [])[index] || {}).completedAt ? current : null;
        }, { timeout: 25000, interval: 800, label: `第 ${index + 1} 项项目完工` });
      } catch (error) {
        const now = ((await data(flow)).items || [])[index] || {};
        flow.log('work-complete-retry', {
          index, attempt, saving: !!now.saving, missingText: now.missingText || '',
          formErrors: ((await data(flow)).formErrors || []).map((e) => e.key)
        });
        await sleep(2000);
      }
    }
    const final = ((await data(flow)).items || [])[index] || {};
    if (!final.completedAt) {
      throw new Error(`第 ${index + 1} 项始终没能确认完工：${JSON.stringify({
        saving: !!final.saving, missingText: final.missingText || '', auditMissing: !!final.auditMissing
      })}`);
    }
    await flow.screenshot(`338-work-item-${index + 1}-completed`);
  }
  await flow.restoreChooseMedia().catch(() => {});
  s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'complete');
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending',
      { timeout: 60000, label: '提交质检' });
  }
  saveContext({ rank: 10, stage: 'quality-pending' });
}

// ---------- 11. 质检 + 竣工核验（现为同一张竣工检验页） ----------
async function tapButtonByText(flow, text, options = {}) {
  await flow.mp.pageScrollTo(10000);
  await sleep(options.scrollWait || 500);
  const page = await flow.page();
  const els = await page.$$(options.selector || '.btn');
  for (const el of els) {
    const t = String(await el.text() || '').trim();
    if (t === text || (options.includes && t.includes(text))) {
      await el.tap();
      await sleep(options.after || 600);
      return true;
    }
  }
  throw new Error(`找不到按钮：${text}`);
}
async function qualityAndCompletion(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'quality');
    await flow.waitRoute('pages/completion/index', { timeout: 30000 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.order && current.order.id === context.orderId && !current.loading ? current : null;
    }, { timeout: 30000, interval: 600, label: '竣工检验页加载' });
  } else {
    s = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
  }
  if (!s.declared) {
    await flow.screenshot('341-completion-initial');
    const projectCount = (s.projectChecks || []).length;
    if (s.checkMode !== 'projects' || projectCount < 1) {
      throw new Error(`竣工页未按施工项目带出核验项：${JSON.stringify({ mode: s.checkMode, count: projectCount })}`);
    }
    flow.log('completion-projects-carried', {
      checks: (s.projectChecks || []).map((p) => `${p.name}/${p.methodLabel}/${p.fromQuality ? '带出质检结论' : '待勾选'}`)
    });
    // 漏检校验：一项都没选直接提交 → 拦住
    await tapButtonByText(flow, '提交竣工检验');
    const blocked = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.formErrorVisible ? current : null;
    }, { timeout: 12000, interval: 400, label: '竣工检验漏检校验' });
    await flow.assert((blocked.formErrors || blocked.formErrorGroups || []).length > 0, '未选择检验结果被拦住', {
      errors: blocked.formErrors
    });
    await flow.screenshot('342-completion-missing-error');
    await closeErrorPanel(flow);

    // 每个施工项目选择“正常”
    for (const project of ((await data(flow)).projectChecks || [])) {
      const current = (await data(flow)).projectChecks.find((p) => p.quoteLineId === project.quoteLineId);
      if (!current || current.result === 'passed') continue;
      await tapReliable(flow, `#completion-project-${project.quoteLineId} .choice[data-value="passed"]`, { timeout: 10000 });
      await flow.waitFor(async () => {
        const now = await data(flow);
        const after = (now.projectChecks || []).find((p) => p.quoteLineId === project.quoteLineId);
        return after && after.result === 'passed' && after.checked ? now : null;
      }, { timeout: 10000, interval: 300, label: `项目检验 ${project.name} 正常` });
    }
    // 施工项目检验照片
    let photoState = await data(flow);
    if (!(photoState.projectChecks || []).some((p) => (p.photos || []).some((ph) => ph.url))) {
      try {
        await flow.useTestImage(QUALITY_IMG);
        await tapReliable(flow, '.completion-add-photo[data-index="0"]', { timeout: 10000 });
        await flow.waitFor(async () => {
          const now = await data(flow);
          return (now.projectChecks || []).some((p) => (p.photos || []).some((ph) =>
            ph.url && !ph.uploading && !ph.uploadError));
        }, { timeout: 60000, interval: 1000, label: '施工项目检验照片上传' });
      } finally {
        await flow.restoreChooseMedia().catch(() => {});
      }
    }
    // 未路试：自动带出里程 0 与未路试原因
    photoState = await data(flow);
    if (!photoState.noRoadTest) {
      await tapReliable(flow, '#completion-no-road-test', { timeout: 10000 });
      await flow.waitFor(async () => {
        const now = await data(flow);
        return now.noRoadTest && String(now.roadTestDistance) === '0' && String(now.roadTestResult || '').trim() ? now : null;
      }, { timeout: 10000, interval: 300, label: '未路试开关带出里程 0 与原因' });
    }
    // 合格证：本店未签发，填写说明
    photoState = await data(flow);
    if (photoState.certificateMode !== 'no') {
      await tapReliable(flow, '.cert-mode[data-value="no"]', { timeout: 10000 });
      await flow.waitFor(async () => (await data(flow)).certificateMode === 'no', { timeout: 8000, interval: 300, label: '选择本店未签发' });
    }
    if (!String((await data(flow)).certificateNote || '').trim()) {
      await flow.inputSelector('textarea[data-field="certificateNote"]', CERT_NOTE);
    }
    await flow.screenshot('342-completion-filled');
    await tapButtonByText(flow, '提交竣工检验');
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.declared && !current.submitting ? current : null;
    }, { timeout: 90000, interval: 800, label: '提交竣工检验并留档' });
  }
  await flow.screenshot('343-completion-declared');
  saveContext({ rank: 11, stage: 'completion-declared' });
}

// ---------- 12. 结算 + 交车 ----------
async function settleAndHandover(flow, context) {
  let s = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
  if (!(s.order.settlement && s.order.settlement.status === 'settled')) {
    if (s.settlementBlocked) throw new Error('竣工后结算仍被阻断');
    await flow.screenshot('344-settlement-initial');
    await flow.assert(Number(s.quoteTotal) === EXPECTED_TOTAL_CENTS, '结算报价合计包含拆检费与增项', {
      quoteTotal: s.quoteTotal, expected: EXPECTED_TOTAL_CENTS
    });
    const dueYuan = Math.round(Number(s.due) || 0) / 100;
    await flow.assert(Number(s.due) === EXPECTED_TOTAL_CENTS, '应收等于报价合计', { due: s.due, quoteTotal: s.quoteTotal });
    // 漏填校验：实收改成与应收不一致且不写差异说明 → 拦住
    await flow.inputSelector('input[data-field="paidText"]', String(Math.max(0, dueYuan - 100)));
    await flow.waitFor(async () => (await data(flow)).differenceReasonRequired === true, {
      timeout: 8000, interval: 300, label: '实收不一致出现差异说明输入框'
    });
    await flow.mp.pageScrollTo(10000);
    await sleep(400);
    await tapDirect(flow, '.settlement-submit-bar .btn');
    const badSettle = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.formErrorVisible ? current : null;
    }, { timeout: 10000, interval: 400, label: '结算实收不一致校验' });
    await flow.assert((badSettle.formErrors || []).length > 0, '结算实收与应收不一致且未写说明被拦住', {
      errors: (badSettle.formErrors || []).map((e) => e.key || e.label)
    });
    await flow.screenshot('344b-settlement-missing-error');
    await closeErrorPanel(flow);
    await flow.inputSelector('input[data-field="paidText"]', String(dueYuan));
    await flow.inputSelector('textarea[data-field="note"]', 'E2E：模拟现金收款，未发生真实资金交易');
    if ((await data(flow)).paymentMethod !== 'cash') {
      await flow.tapSelector('.payment-method[data-key="cash"]');
    }
    await flow.mp.pageScrollTo(10000);
    await sleep(500);
    await flow.tapSelector('.settlement-submit-bar .btn', { timeout: 10000 });
    try {
      s = await flow.waitFor(async () => {
        const current = await data(flow);
        return current.order && current.order.settlement && current.order.settlement.status === 'settled'
          ? current
          : (!current.submitting && current.formErrors && current.formErrors.length ? current : null);
      }, { timeout: 15000, interval: 800, label: '等待结算结果' });
    } catch (error) {
      flow.log('settlement-ui-no-success-state', { message: error.message });
    }
    if (!(s.order && s.order.settlement && s.order.settlement.status === 'settled')) {
      const verified = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
      if (!(verified.order.settlement && verified.order.settlement.status === 'settled')) {
        throw new Error(`结算未成功：${JSON.stringify({ submitting: verified.submitting, formErrors: verified.formErrors })}`);
      }
      s = verified;
    }
    await flow.assert(s.order.settlement.status === 'settled', '结算已完成');
    await flow.screenshot('345-settlement-settled');
  }
  s = await data(flow);
  await flow.assert(Number(s.order.settlement.paid) === EXPECTED_TOTAL_CENTS
    && ['cash', 'wechat'].includes(s.order.settlement.paymentMethod), '结算按 900 元模拟收款', {
    paid: s.order.settlement.paid, method: s.order.settlement.paymentMethod
  });
  saveContext({ rank: 12, stage: 'settled' });

  s = await reload(flow, 'pages/handover/index', context.orderId, (x) => x.order && x.formUnlocked);
  if (s.delivered) {
    const caseId = s.caseId || (s.order && s.order.caseDraftId) || context.caseId || '';
    saveContext({ rank: 12, stage: 'delivered', caseId });
    return;
  }
  await flow.screenshot('346-handover-initial');
  // 漏填校验：什么都没填直接确认交车 → 拦住
  await tapButtonByText(flow, '确认交车');
  const blocked = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.formErrorVisible ? current : null;
  }, { timeout: 10000, interval: 400, label: '交车漏填校验' });
  await flow.assert((blocked.formErrors || []).length >= 3, '交车缺里程/照片/核对项被拦住', {
    errors: (blocked.formErrors || []).map((e) => e.key)
  });
  await flow.screenshot('346b-handover-missing-error');
  await closeErrorPanel(flow);

  await flow.inputSelector('input[data-field="finalMileage"]', '32696');
  await flow.inputSelector('input[data-field="fuelLevel"]', '半箱油');
  s = await data(flow);
  if (!s.cleaned) {
    await tapReliable(flow, '#handover-cleaned', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).cleaned === true, { timeout: 8000, interval: 300, label: '勾选工具无遗留/物品已核对' });
  }
  if (!s.photos.some((photo) => (photo.evidenceKind || 'delivery') === 'delivery')) {
    try {
      await flow.useTestImage(DELIVERY_IMG);
      await tapReliable(flow, '.handover-add-photo[data-kind="delivery"]', { timeout: 10000 });
      await flow.waitFor(async () => (await data(flow)).photos.some((photo) =>
        (photo.evidenceKind || 'delivery') === 'delivery' && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, interval: 1000, label: '交车交接照片上传' });
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
  }
  s = await data(flow);
  if ((s.unhandledItems || []).length && !s.pendingConfirmed) {
    await tapReliable(flow, '#handover-pending-confirm', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).pendingConfirmed === true, { timeout: 8000, interval: 300, label: '确认已说明未处理项目' });
  }
  const warrantyText = '油底壳密封垫及机油质保 6 个月或 1 万公里；质保期内非人为损坏免费检修。';
  await flow.inputSelector('textarea[data-field="warrantyNote"]', warrantyText);
  s = await data(flow);
  if (!s.warrantyConfirmed) {
    await tapReliable(flow, '#handover-warranty-confirm', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).warrantyConfirmed === true, { timeout: 8000, interval: 300, label: '确认已告知质保' });
  }
  s = await data(flow);
  if (!s.ownerConfirmed) {
    await tapReliable(flow, '#handover-owner-confirm', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).ownerConfirmed === true, { timeout: 8000, interval: 300, label: '确认车主现场接车' });
  }
  if (!(await data(flow)).reportPreviewOpen) {
    await tapReliable(flow, '.handover-preview-card .between', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).reportPreviewOpen === true, { timeout: 8000, interval: 300, label: '展开交车报告预览' });
  }
  await flow.screenshot('347-handover-filled');
  await tapButtonByText(flow, '确认交车');
  let after = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.alertReviewMode && !current.alertChecking) return current;
    if (current.delivered && !current.submitting) return current;
    return null;
  }, { timeout: 60000, interval: 800, label: '确认交车/等待 AI 预警' });
  if (!after.delivered && after.alertReviewMode) {
    await flow.screenshot('348-handover-ai-alerts');
    const page = await flow.page();
    const comp = (await page.$('#ai-alerts')) || (await page.$('ai-alerts'));
    const btns = comp ? await comp.$$('.ai-alerts-foot-btn') : [];
    let tapped = false;
    for (const btn of btns) {
      if (String(await btn.text() || '').includes('仍要确认交车')) { await btn.tap(); tapped = true; break; }
    }
    if (!tapped) throw new Error('交车 AI 预警找不到“仍要确认交车”按钮');
    after = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.delivered && !current.submitting ? current : null;
    }, { timeout: 90000, interval: 800, label: 'AI 预警确认后完成交车' });
  }
  const latest = await data(flow);
  const order = latest.order || {};
  const caseId = latest.caseId || order.caseDraftId || '';
  await flow.assert(!!caseId, '交车后生成案例草稿', { caseId });
  await flow.screenshot('349-handover-delivered');
  saveContext({ rank: 12, stage: 'delivered', caseId });
}

// ---------- 13. 案例生成并公开 ----------
async function publishCase(flow, context) {
  if (!context.caseId) throw new Error('缺少案例草稿 ID');
  const caseId = context.caseId;
  let s = await reload(flow, 'pages/case/detail/index', caseId, (x) => x.item && !x.loading);
  await flow.waitFor(async () => !(await data(flow)).generating, { timeout: 240000, interval: 1500, label: '案例内容生成结束' }).catch(async () => {
    flow.log('case-generating-timeout', { aiStatus: (await data(flow)).item && (await data(flow)).item.aiStatus });
  });
  s = await data(flow);
  await flow.screenshot('350-case-detail');
  flow.log('case-state', {
    aiStatus: s.item.aiStatus, aiFallback: s.aiFallback, canEdit: s.canEdit, canPublish: s.canPublish,
    certificationApproved: s.certificationApproved, blockers: s.blockers,
    images: (s.images || []).length, title: s.item.title
  });
  const alreadyPublished = s.item.status === 'published';
  if (alreadyPublished) flow.log('case-already-published', { caseId, title: s.item.title });
  if (!alreadyPublished && !String(s.titleInput || '').trim()) {
    await flow.inputSelector('.case-title-input', '迈腾底盘漏油：拆检更换油底壳密封垫及机油');
  }
  if (!alreadyPublished && s.dirty) {
    await flow.tapText('保存修改', { exact: true });
    await flow.waitFor(async () => !(await data(flow)).dirty, { timeout: 30000, label: '保存案例修改' });
  }
  // 有可打码图片时，实测一次“生成副本/打码”按钮
  s = await data(flow);
  if (!alreadyPublished && (s.images || []).length && !s.images.every((img) => img.hasPublicCopy)) {
    const idx = s.images.findIndex((img) => !img.hasPublicCopy);
    const maskOps = await (await flow.page()).$$('.case-image-chip__ops .case-mini-btn--primary');
    if (idx >= 0 && maskOps.length) {
      const target = maskOps[idx] || maskOps[0];
      await target.tap();
      await flow.waitFor(async () => (await data(flow)).maskVisible, { timeout: 10000, label: '打码弹层打开' });
      await flow.screenshot('351-case-mask');
      await flow.waitFor(async () => !(await data(flow)).maskAutoDetecting, { timeout: 20000, label: '车牌自动检测结束' }).catch(() => {});
      const maskBtn = await (await flow.page()).$('.case-mask-footer .btn');
      if (maskBtn) await maskBtn.tap();
      await flow.waitFor(async () => {
        const current = await data(flow);
        return !current.maskVisible && !current.maskSaving && (current.images || []).length ? current : null;
      }, { timeout: 60000, interval: 800, label: '生成公开副本' }).catch(() => {});
      if ((await data(flow)).maskVisible) {
        const close = await (await flow.page()).$('.case-mask-close');
        if (close) await close.tap();
      }
    }
  }
  s = await data(flow);
  if (s.blockers && s.blockers.length) throw new Error(`案例发布仍有阻塞项：${JSON.stringify(s.blockers)}`);
  if (!s.certificationApproved) {
    flow.log('case-store-not-certified', { store: (await flow.state()).store });
    throw new Error('测试门店未通过资质认证，无法发布公开案例');
  }
  if (!alreadyPublished) {
    await flow.mp.pageScrollTo(10000);
    await sleep(600);
    await modalConfirm(flow, true);
    await flow.tapText('发布到辙见案例库', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.item && current.item.status === 'published' && !current.publishing ? current : null;
    }, { timeout: 60000, interval: 700, label: '案例发布成功' });
    const modals = await finishModals(flow);
    flow.log('case-publish-modals', { modals });
    await flow.screenshot('352-case-published');
  }
  // 匿名公开接口校验
  const detailResp = await fetch(`${PUBLIC_BASE}/public/cases/${encodeURIComponent(caseId)}?storeId=${TEST_STORE_ID}`, {
    headers: { Accept: 'application/json' }
  });
  const detailBody = await detailResp.json().catch(() => null);
  const view = detailBody && detailBody.data ? detailBody.data : detailBody;
  await flow.assert(detailResp.status === 200 && view && view.id === caseId, '匿名公开案例详情可读', {
    status: detailResp.status, title: view && view.title
  });
  const listResp = await fetch(`${PUBLIC_BASE}/public/cases?storeId=${TEST_STORE_ID}`, { headers: { Accept: 'application/json' } });
  const listBody = await listResp.json().catch(() => null);
  const listItems = (listBody && listBody.data && listBody.data.items) || [];
  await flow.assert(listResp.status === 200 && listItems.some((it) => it.id === caseId), '公开案例列表包含本案例');
  const serialized = JSON.stringify(view);
  for (const forbidden of ['ownerName', 'ownerPhone', 'plateNumber', 'vin', 'costCents']) {
    await flow.assert(!serialized.includes(`"${forbidden}"`), `公开案例响应不含 ${forbidden}`);
  }
  await flow.assert(!/浙A|E2915|LSVAM4187C2184638/i.test(serialized), '公开案例不含车牌/VIN 原值');
  flow.log('public-case-verified', {
    title: view.title, images: (view.images || []).length, amountSummary: view.amountSummary
  });
  // 案例池页面可见（默认草稿 tab 不含已公开案例，需切到“已公开”）
  await flow.mp.reLaunch('/pages/cases/index');
  await flow.waitRoute('pages/cases/index');
  await flow.waitFor(async () => !(await data(flow)).loading, { timeout: 30000, interval: 600, label: '案例池草稿页加载' });
  await flow.tapSelector('.tabs .tab[data-key="published"]', { timeout: 10000 });
  const listState = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.active === 'published' && !current.loading && current.cases ? current : null;
  }, { timeout: 30000, interval: 600, label: '已公开案例池加载' });
  await flow.assert((listState.cases || []).some((it) => it.id === caseId), '已公开案例池列表出现本案例', {
    count: (listState.cases || []).length
  });
  await flow.screenshot('353-case-pool');
  saveContext({
    rank: 13, stage: 'published', publicTitle: view.title,
    publicAmountSummary: view.amountSummary || null
  });
}

async function main() {
  const flow = await RealFlow.connect();
  try {
    flow.log('run-start', { evidenceDir: EVIDENCE_DIR, forceNew: process.env.FORCE_NEW === '1' });
    let context = process.env.FORCE_NEW === '1' ? {} : loadContext();
    if (context.rank == null) context.rank = 0;
    context = await createOrder(flow, context);
    if (context.rank < 1) await fillIntake(flow, context);
    if (loadContext().rank < 2) await ringStep(flow, loadContext());
    if (loadContext().rank < 3) await precheckStep3(flow, loadContext());
    if (loadContext().rank < 4) await publishPrecheckReport(flow, loadContext());
    if (loadContext().rank < 5) await createMainQuote(flow, loadContext());
    if (loadContext().rank < 6) await ownerConfirmMainQuote(flow, loadContext());
    if (loadContext().rank < 7) await teardownRecordAndReport(flow, loadContext());
    if (loadContext().rank < 8) await supplementQuote(flow, loadContext());
    if (loadContext().rank < 9) await ownerConfirmSupplement(flow, loadContext());
    if (loadContext().rank < 10) await workAndQualityPending(flow, loadContext());
    if (loadContext().rank < 11) await qualityAndCompletion(flow, loadContext());
    if (loadContext().rank < 12 || (loadContext().rank === 12 && loadContext().stage === 'settled')) await settleAndHandover(flow, loadContext());
    if (loadContext().rank < 13) await publishCase(flow, loadContext());
    const finalCtx = loadContext();
    const state = await flow.state();
    await flow.assert(state.store && state.store.name === TEST_STORE_NAME, '全程在临平辙见服务中心执行', {
      store: state.store && state.store.name
    });
    flow.log('run-complete', finalCtx);
    await flow.saveReport({
      result: 'passed', context: finalCtx,
      checks: flow.actions.filter((a) => a.action === 'PASS').map((a) => a.name),
      exceptions: flow.exceptions
    });
    console.log('[DONE]', JSON.stringify({ orderId: finalCtx.orderId, caseId: finalCtx.caseId, evidenceDir: EVIDENCE_DIR }));
  } catch (error) {
    flow.log('test-failed', { message: error.message, stack: error.stack && error.stack.split('\n').slice(0, 8).join(' | ') });
    await flow.screenshot('399-error-state').catch(() => {});
    try {
      const state = await flow.state();
      const p = state.pageData || {};
      flow.log('failure-state', {
        route: state.route, store: state.store && state.store.name,
        orderId: (p.order && p.order.id) || p.orderId || '', v2Step: p.v2Step,
        workflowStatus: p.order && p.order.workflowStatus,
        formErrors: p.formErrors || null, fieldErrors: p.fieldErrors || null,
        context: loadContext()
      });
    } catch (inner) { flow.log('failure-state-unavailable', { message: inner.message }); }
    await flow.saveReport({ result: 'failed', context: loadContext(), error: error.message, exceptions: flow.exceptions }).catch(() => {});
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