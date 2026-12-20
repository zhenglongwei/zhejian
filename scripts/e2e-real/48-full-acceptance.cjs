/* 2026-12-20 门店端全流程验收：接车登记 → 预检 → 报告 → 报价 → 车主确认 → 派工 → 施工 → 质检 → 竣工 → 结算 → 交车 → 案例。
 * 口径见 docs/03_测试/20261220_门店端全流程验收清单.md。
 * 预检的异常结论与照片必须由 AI 对话框真实产出（不能再用写死的检查项与写死的图），
 * 后面五个节点在 ASSISTANT_AI=1 时也走真实对话。只通过可见 UI、真实输入、本地测试图片推进，不写数据库。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'journey-context.json');
const PLATE = process.env.TEST_PLATE || '浙A·ACC20';
// 预检 AI 只用配得上的图：灯光项用大灯特写，外观划痕项用划痕图。
const LIGHT_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/灯光.jpg';
const SCRATCH_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';
const WORK_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/施工场景.png';
const QUALITY_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆前方.jpg';
const DELIVERY_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆右45度.jpg';
const CERT_NOTE = 'E2E测试店未取得相应维修资质，未签发纸质合格证';
// 预检 AI 默认执行：预检结论与照片必须由真实对话产出；排障时可用 SKIP_PRECHECK_AI=1 临时跳过。
const PRECHECK_AI_ON = process.env.SKIP_PRECHECK_AI !== '1';

function loadContext() {
  try { return JSON.parse(fs.readFileSync(CONTEXT_FILE, 'utf8')); } catch { return {}; }
}
function saveContext(patch) {
  const next = { ...loadContext(), ...patch, updatedAt: new Date().toISOString() };
  fs.writeFileSync(CONTEXT_FILE, JSON.stringify(next, null, 2));
  return next;
}
async function data(flow) { return (await flow.state()).pageData; }
async function reload(flow, route, id, ready) {
  const url = `/${route}?id=${encodeURIComponent(id)}`;
  // 上一步的延迟跳转可能覆盖本次 reLaunch，路由不符时重试。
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
async function tapButtonByText(flow, text, options = {}) {
  const exact = options.exact !== false;
  const page = await flow.page();
  const buttons = await page.$$('button, .btn, .case-mini-btn');
  for (const button of buttons) {
    const label = String(await button.text() || '').replace(/\s+/g, ' ').trim();
    if ((exact ? label === text : label.includes(text))) {
      await button.tap();
      await sleep(options.after || 600);
      return true;
    }
  }
  return false;
}
// 固定定位或页面顶部控件：不做滚动计算，直接点当前可见元素，避免点中吸顶导航。
async function tapDirect(flow, selector) {
  const element = await (await flow.page()).$(selector);
  if (!element) throw new Error(`找不到可点击元素 ${selector}`);
  await element.tap();
  await sleep(450);
}
// 流程按钮：主操作之外的按钮收在「更多操作」里，按 data-key 精确定位，必要时先展开。
async function tapWorkflowAction(flow, key) {
  const selector = `.workflow-btn[data-key="${key}"]`;
  if (!(await (await flow.page()).$(selector))) {
    const toggle = await (await flow.page()).$('.next-step__more-toggle');
    if (toggle) {
      await toggle.tap();
      await sleep(500);
    }
  }
  await flow.tapSelector(selector, { timeout: 10000 });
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

// 悬浮 AI 对话框：后面五个节点在 ASSISTANT_AI=1 时执行，预检节点用 force 强制执行。
// 走真实选图、输入与发送，等待页面应用回传。
const ASSISTANT_ON = process.env.ASSISTANT_AI === '1';
async function assistantRun(flow, options) {
  if (!ASSISTANT_ON && !options.force) return null;
  const node = options.node;
  await flow.waitFor(async () => (await flow.page()).$('ai-assistant'), {
    timeout: 20000, interval: 500, label: `${node} 节点 AI 入口挂载`
  });
  const host = await (await flow.page()).$('ai-assistant');
  const before = (await data(flow)).assistantApplied || null;
  const fab = await host.$('.ai-fab');
  if (!fab) throw new Error(`${node} 节点没有 AI 入口，页面可能未接入或已锁定`);
  await fab.tap();
  await flow.waitFor(async () => !!(await host.$('.ai-panel')), { timeout: 10000, label: `${node} AI 面板打开` });
  if (options.image) {
    await flow.useTestImage(options.image);
    const add = await host.$('.ai-bar__add');
    if (!add) throw new Error(`${node} 对话里找不到添加照片按钮`);
    await add.tap();
    // 上传由组件自己完成；发送按钮在传完前按下会自动排队发出。
    await sleep(1800);
    await flow.restoreChooseMedia();
  }
  if (options.text) {
    const input = await host.$('.ai-bar__input');
    if (!input) throw new Error(`${node} 对话里找不到输入框`);
    await input.input(options.text);
    await sleep(200);
  }
  const send = await host.$('.ai-bar__send');
  if (!send) throw new Error(`${node} 对话里找不到发送按钮`);
  await send.tap();
  const summary = await flow.waitFor(async () => {
    const current = (await data(flow)).assistantApplied;
    if (!current || !current.seq) return null;
    if (before && current.seq <= before.seq) return null;
    return current;
  }, { timeout: 180000, interval: 1500, label: `${node} AI 草稿应用回传` });
  flow.log('assistant-applied', { node, summary });
  await flow.screenshot(`ai-${node}-applied`);
  const conflict = (summary.conflicts || []).find((entry) => entry.status === 'pending');
  if (options.acceptConflict && conflict) {
    // 历史消息里也可能有待选冲突：只点这次回复里的那一条。
    const selector = `.ai-conflict__btn--primary[data-message-id="${summary.messageId}"]`;
    const accept = await host.$(selector);
    if (!accept) throw new Error(`${node} 对话里找不到采用新结论按钮`);
    await accept.tap();
    await flow.waitFor(async () => {
      const current = (await data(flow)).assistantApplied || {};
      const target = (current.conflicts || []).find((entry) => entry.id === conflict.id);
      return target && target.status === 'accepted' ? current : null;
    }, { timeout: 20000, interval: 800, label: `${node} 冲突采用回传` });
    flow.log('assistant-conflict-accepted', { node, conflict: conflict.id });
  }
  const close = await host.$('.ai-head__close');
  if (close) await close.tap();
  await sleep(500);
  return summary;
}
// 草稿至少要落到页面某处；没填也没留证的回复说明模型没读到有效内容，按失败处理。
function assertApplied(flow, summary, node) {
  if (!summary) return;
  const buckets = ['fieldsText', 'itemsText', 'customText', 'evidenceText'];
  const total = buckets.reduce((sum, key) => sum + String(summary[key] || '').length, 0)
    + (summary.conflicts || []).length;
  if (!total) {
    throw new Error(`${node} 节点的 AI 回复没有落到页面：${JSON.stringify(summary)}`);
  }
  flow.log('assistant-applied-ok', { node, conflicts: (summary.conflicts || []).length });
}

// F13：门店级默认说明由老板在门店资料维护，竣工页据此自动带出。
async function ensureStoreCertificateNote(flow, context) {
  if (context.certNoteSet === CERT_NOTE) return;
  try {
    await flow.mp.reLaunch('/pages/mine/index');
    await flow.waitRoute('pages/mine/index');
    await flow.waitFor(async () => (await data(flow)).store, { timeout: 30000, label: '门店资料' });
    let s = await data(flow);
    if (s.store && s.store.certificateNoteDefault === CERT_NOTE) {
      saveContext({ certNoteSet: CERT_NOTE });
      return;
    }
    if (s.isMock) {
      // 本地演示环境不提供门店资料编辑入口：门店默认值由接口预先配置，竣工页仍需按门店默认带出。
      flow.log('store-cert-note-mock-preset', { note: s.store && s.store.certificateNoteDefault });
      return;
    }
    await flow.tapSelector('.mine-store__edit', { timeout: 10000 });
    await flow.inputSelector('textarea[data-field="certificateNoteDefault"]', CERT_NOTE);
    await tapButtonByText(flow, '保存', { exact: true });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.store && current.store.certificateNoteDefault === CERT_NOTE ? current : null;
    }, { timeout: 30000, label: '保存门店默认说明' });
    saveContext({ certNoteSet: CERT_NOTE });
  } catch (error) {
    // 没有门店管理权限时退回手工填写，不阻断主流程。
    flow.log('store-cert-note-skipped', { message: error.message });
  }
}

async function createOrder(flow, context) {
  if (context.orderId) return context;
  await flow.ensureTestStore();
  await flow.mp.reLaunch('/pages/workbench/index');
  await flow.waitRoute('pages/workbench/index');
  await sleep(800);
  await flow.tapText('直接到店', { exact: false });
  await flow.waitRoute('pages/inspect/index', { timeout: 30000 });
  const orderId = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.orderId || current.order && current.order.id || null;
  }, { timeout: 30000, label: '新建工单' });
  saveContext({ orderId, plate: PLATE, stage: 'created' });
  await flow.inputByDataField('intake.plate', PLATE);
  await flow.inputByDataField('intake.brand', '大众');
  await flow.inputByDataField('intake.model', '朗逸');
  await flow.inputByDataField('intake.modelYear', '2024款');
  await flow.inputByDataField('intake.mileage', '32680');
  await flow.inputByDataField('intake.demand', 'E2E：右前翼子板有划痕，同时检查左前近光亮度', { textarea: true });
  await flow.tapText('车主信息、油量与随车物品', { exact: false }).catch(() => {});
  await flow.inputByDataField('intake.ownerName', 'E2E车主');
  await flow.inputByDataField('intake.ownerPhone', '13800000015');
  await flow.screenshot('200-new-intake-filled');
  await flow.tapText('完成预检', { exact: true });
  // 接车确认可能由原生模态框确认；测试环境直接确认。
  await modalConfirm(flow, true);
  await sleep(800);
  const after = await data(flow);
  const intakeErrors = (after.formErrors || []).filter((error) => !String(error.key || '').startsWith('item:'));
  if (intakeErrors.length) throw new Error(`接车资料校验失败：${JSON.stringify(intakeErrors)}`);
  saveContext({ stage: 'inspected' });
  return loadContext();
}

async function inspect(flow, context) {
  let s = await reload(flow, 'pages/inspect/index', context.orderId, (x) => x.checklist && x.checklist.length && x.intake);
  if (s.precheckCompleted || s.order && s.order.precheckCompletedAt) {
    // 断点续跑不能把已经走到报价/施工/结算的工单退回到“待发布报告”。
    if (['created', 'inspected'].includes(context.stage)) saveContext({ stage: 'inspected' });
    return;
  }
  // 服务端已有接车资料时，不重复填写；首跑只完成了建档，不能跳过检查项。
  if (s.intake && s.intake.plate) {
    flow.log('resume-existing-intake', { orderId: context.orderId });
  }
  // 验收口径：预检的异常结论与照片由 AI 对话框真实产出。
  // 灯光照只看到外观（车没通电），不得记正常；划痕照必须落到车身划痕项并挂在项下。
  const key = 'c_body_parts';
  if (PRECHECK_AI_ON) {
    const lightRun = await assistantRun(flow, {
      node: 'precheck',
      force: true,
      image: LIGHT_IMAGE,
      text: '这是左前大灯，帮我看看远近光有没有问题'
    });
    assertApplied(flow, lightRun, 'precheck-灯光');
    let after = await data(flow);
    let items = after.checklist.reduce((acc, group) => acc.concat(group.items), []);
    const light = items.find((entry) => entry.checklistKey === 'light_low_high')
      || items.find((entry) => entry.name === '远近光');
    if (!light) throw new Error('预检清单里找不到远近光');
    await flow.assert(light.result !== 'normal', '未点亮的灯光照片没有把远近光记成正常', { result: light.result });
    await flow.assert(!/划痕/.test(`${light.bodyPart}${light.note}`), '远近光项没有出现划痕类描述',
      { bodyPart: light.bodyPart, note: light.note });

    const scratchRun = await assistantRun(flow, {
      node: 'precheck',
      force: true,
      image: SCRATCH_IMAGE,
      text: '右前翼子板有一道约 10cm 划痕，局部掉漆，记到预检里'
    });
    assertApplied(flow, scratchRun, 'precheck-划痕');
    after = await data(flow);
    items = after.checklist.reduce((acc, group) => acc.concat(group.items), []);
    const paint = items.find((entry) => entry.checklistKey === 'body_parts')
      || items.find((entry) => (entry.name || '').indexOf('车身划痕') >= 0);
    if (!paint) throw new Error('预检清单里找不到车身划痕项');
    await flow.assert(paint.result === 'abnormal', '划痕照片落到车身划痕项并记异常',
      { result: paint.result, bodyPart: paint.bodyPart, note: paint.note });
    const photoBound = (after.photos || []).some((photo) => photo.itemKey === paint.key && photo.url);
    await flow.assert(photoBound, '划痕照片挂在车身划痕项下',
      { photos: (after.photos || []).map((photo) => ({ itemKey: photo.itemKey, caption: photo.caption })) });
    const lightNow = items.find((entry) => entry.key === light.key);
    await flow.assert(lightNow.result !== 'abnormal', '划痕照片没有把远近光判成异常', { result: lightNow.result });
    await flow.screenshot('201-precheck-ai-applied');
  }

  const page = await flow.page();
  let item = await page.$(`#item-${key}`);
  let abnormal = s.checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
  abnormal = (await data(flow)).checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
  if (abnormal.result !== 'abnormal') {
    const option = await item.$('.check-seg__opt--abnormal');
    await option.tap();
    await sleep(400);
  }
  s = await data(flow);
  abnormal = s.checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
  if (abnormal.handling !== 'now') {
    item = await (await flow.page()).$(`#item-${key}`);
    await (await item.$('.handling-opt[data-handling="now"]')).tap();
  }
  // AI 已写的部位与说明不覆盖，只补空白。
  item = await (await flow.page()).$(`#item-${key}`);
  const bodyInput = await item.$('.check-evidence__input');
  if (bodyInput && !(await bodyInput.value())) await bodyInput.input('右前翼子板');
  const noteInput = await item.$('.check-evidence__textarea');
  if (noteInput && !(await noteInput.value())) {
    await noteInput.input('右前翼子板约 10cm 划痕，局部掉漆；建议补漆处理');
  }
  // 预检异常项现在自动保存，不再寻找旧版“草稿”按钮。
  await sleep(1500);

  s = await data(flow);
  const hasPhoto = s.photos.some((photo) => photo.itemKey === key && photo.url && !photo.uploading && !photo.uploadError);
  if (!hasPhoto) {
    await flow.useTestImage(SCRATCH_IMAGE);
    item = await (await flow.page()).$(`#item-${key}`);
    await (await item.$('.evidence-add')).tap();
    await flow.waitFor(async () => (await data(flow)).photos.some((photo) => photo.itemKey === key && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, interval: 1000, label: '预检照片上传' });
  }
  await flow.restoreChooseMedia();
  // 空白项记正常需要二次确认（提示含安全必检项），确认后再逐项补齐剩余必检项。
  await flow.mp.pageScrollTo(0);
  await sleep(350);
  await tapDirect(flow, '.checklist-quick-normal');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.markNormalSheet && current.markNormalSheet.visible ? current : null;
  }, { timeout: 15000, interval: 400, label: '空白项记正常确认弹层' });
  await tapDirect(flow, '.mark-normal-sheet__confirm');
  await sleep(900);
  s = await data(flow);
  let all = s.checklist.flatMap((group) => group.items);
  for (const candidate of all) {
    if (!candidate.requiredNow || candidate.result) continue;
    item = await (await flow.page()).$(`#item-${candidate.key}`);
    if (candidate.liftBlocked) {
      await (await item.$('.check-seg__opt--na')).tap();
      await sleep(300);
      item = await (await flow.page()).$(`#item-${candidate.key}`);
      const input = await item.$('.check-evidence--na input');
      if (input) await input.input('当前未举升，已记录外观与油液检查，后续按施工需要举升复核');
    } else {
      await (await item.$('.check-seg__opt--normal')).tap();
    }
    await sleep(180);
  }
  s = await data(flow);
  all = s.checklist.flatMap((group) => group.items);
  const missing = all.filter((entry) => entry.requiredNow && !entry.result);
  if (missing.length) throw new Error(`预检仍有未完成项：${missing.map((entry) => entry.key).join(',')}`);
  await flow.screenshot('201-inspect-complete');
  await tapDirect(flow, '.inspect-submit');
  // 完成预检后页面会延迟 600ms 跳回工单详情；必须等真实跳转完成，
  // 否则后续 reLaunch 会被这个延迟跳转覆盖。
  await flow.waitFor(async () => {
    const state = await flow.state();
    return state.route === 'pages/order/detail/index' ? state : null;
  }, { timeout: 90000, interval: 800, label: '完成预检' });
  await sleep(900);
  saveContext({ stage: 'inspected' });
}

async function publishReport(flow, context) {
  let s = await reload(flow, 'pages/precheck-report/index', context.orderId, (x) => !x.loading && x.report && x.precheckCompleted === true);
  if (!s.canPublish && !s.latest) {
    await sleep(1500);
    s = await data(flow);
  }
  if (!s.canPublish && !s.latest) throw new Error(`报告不能发布：${JSON.stringify({ missingHandling: s.missingHandling, precheckCompleted: s.precheckCompleted, finished: s.finished })}`);
  if (!s.latest) {
    await flow.tapText('确认并发布报告', { exact: true });
    await flow.waitFor(async () => !!(await data(flow)).latest, { timeout: 60000, label: '发布预检报告' });
  }
  await flow.screenshot('202-report-published');
  saveContext({ stage: 'report-published' });
}

async function createQuote(flow, context) {
  let s = await reload(flow, 'pages/quote/edit/index', context.orderId, (x) => x.order && x.lines);
  if (s.mainQuote && ['sent', 'confirmed'].includes(s.mainQuote.status)) {
    saveContext({ quoteOwnerPath: context.quoteOwnerPath || '' });
    return;
  }
  await flow.inputSelector('.line [data-index="0"][data-field="name"]', '左前大灯检查与近光灯泡更换');
  await flow.inputSelector('.line [data-index="0"][data-field="qty"]', '1');
  await flow.inputSelector('.line [data-index="0"][data-field="price"]', '180');
  await flow.inputSelector('.line [data-index="0"][data-field="note"]', '检查灯泡与供电，更换后复测远近光');
  s = await data(flow);
  if (s.lines[0].supplyType !== 'service') {
    const page = await flow.page();
    const line = (await page.$$('.line'))[0];
    await (await line.$('.supply-option[data-value="service"]')).tap();
  }
  await flow.screenshot('203-quote-filled');
  await flow.mp.pageScrollTo(10000);
  await sleep(500);
  await flow.tapSelector('.quote-submit', { timeout: 10000 });
  await sleep(1200);
  s = await data(flow);
  if (s.formErrorVisible) throw new Error(`报价校验失败：${JSON.stringify(s.formErrors)}`);
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.quoteOwnerLink) return current;
    if (current.formErrorVisible) throw new Error(`报价校验失败：${JSON.stringify(current.formErrors)}`);
    return null;
  }, { timeout: 60000, interval: 800, label: '报价发送并生成车主链接' });
  const quoteOwnerPath = s.sharePath || s.quoteOwnerLink && s.quoteOwnerLink.path;
  if (!quoteOwnerPath) throw new Error('未取得车主报价路径');
  saveContext({ quoteOwnerPath, stage: 'quote-sent' });
}

async function ownerConfirmQuote(flow, context) {
  await flow.mp.reLaunch(context.quoteOwnerPath);
  await flow.waitRoute('pages/owner/quote/index');
  let s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.lines ? current : null;
  }, { timeout: 30000, label: '车主报价页' });
  if (s.detail.quote.status === 'confirmed') {
    saveContext({ stage: 'quote-confirmed' });
    return;
  }
  const page = await flow.page();
  const agree = await page.$('.decision-btn[data-index="0"][data-decision="agree"]');
  await agree.tap();
  await flow.screenshot('204-owner-quote-agreed');
  await modalConfirm(flow, true);
  await flow.tapText('确认报价', { exact: false });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote.status === 'confirmed' ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认报价' });
  const modals = await finishModals(flow);
  saveContext({ stage: 'quote-confirmed', quoteConfirmedAt: s.detail.quote.confirmedAt, quoteModals: modals });
}

async function startRepairAndWork(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  let status = s.order.workflowStatus;
  if (['quote_ready', 'quote_pending', 'supplement_pending'].includes(status)) throw new Error(`报价未完成，状态 ${status}`);
  if (status === 'assignment_pending') {
    // 流程按钮用 data-key 精确定位：按文字会点中包住按钮的父容器。
    await tapWorkflowAction(flow, 'assign');
    await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
    const employee = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.employees && current.employees[0] ? current.employees[0] : null;
    }, { timeout: 15000, label: '可选施工人员' });
    await flow.tapSelector(`.employee-option[data-id="${employee.id}"]`, { timeout: 10000 });
    await flow.waitFor(async () => ['ready_to_start', 'repairing'].includes((await data(flow)).order.workflowStatus), { timeout: 45000, label: '派工完成' });
    s = await data(flow);
    status = s.order.workflowStatus;
  }
  if (status === 'ready_to_start') {
    await tapWorkflowAction(flow, 'start');
    await flow.waitFor(async () => (await data(flow)).order.startedAt, { timeout: 45000, label: '开工' });
  }
  s = await reload(flow, 'pages/work-evidence/index', context.orderId, (x) => x.items && x.items.length);
  // 施工节点：先让对话框按完工照起草施工记录，再由人工补齐/确认。
  // 断点续跑时工单已过施工关口、页面锁定，入口不再渲染，这里只在该关口执行一次。
  if (context.stage === 'quote-confirmed') {
    const workAi = await assistantRun(flow, {
      node: 'work',
      image: WORK_IMAGE,
      text: '这是左前大灯灯泡更换后的完工照，已经装好并复测远近光正常；旧灯泡装袋交给车主带走。'
    });
    assertApplied(flow, workAi, 'work');
  }
  s = await data(flow);
  const item = s.items[0];
  if (!item.note) {
    // 施工记录默认折叠成摘要，点开后才出现输入框。
    if (!item.noteExpanded) {
      await flow.tapSelector('.work-note-summary[data-index="0"]', { timeout: 10000 });
      s = await flow.waitFor(async () => {
        const current = await data(flow);
        return current.items[0] && current.items[0].noteExpanded ? current : null;
      }, { timeout: 15000, interval: 400, label: '展开施工记录' });
    }
    await flow.inputSelector('.work-note[data-index="0"]', '检查左前大灯灯泡与供电线路，更换近光灯泡并复测远近光，照明恢复正常');
  } else if (!item.completedAt) {
    // 上次保存失败后，服务端可能尚无说明；本地草稿也可能已恢复，保持实际页面值即可。
    flow.log('resume-work-note', { noteLength: item.note.length });
  }
  s = await data(flow);
  const finishGroup = s.items[0].groups.find((group) => group.kind === 'finish');
  if (!finishGroup.photos.length) {
    await flow.useTestImage(WORK_IMAGE);
    const page = await flow.page();
    const card = (await page.$$('.work-card'))[0];
    const adds = await card.$$('.work-add-photo');
    let tapped = false;
    for (const add of adds) {
      if ((await add.text()).includes('完工')) { await add.tap(); tapped = true; break; }
    }
    if (!tapped && adds[0]) await adds[0].tap();
    await flow.waitFor(async () => {
      const current = (await data(flow)).items[0];
      const group = current.groups.find((entry) => entry.kind === 'finish');
      return group.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError);
    }, { timeout: 60000, interval: 1000, label: '完工照上传' });
    await flow.restoreChooseMedia();
  }
  s = await data(flow);
  if (s.items[0].needsActionBasis && !s.items[0].actionBasis) {
    await flow.tapText('处理后恢复，未鉴定故障件', { exact: true, timeout: 10000 });
  }
  if (!s.items[0].completedAt) {
    await flow.tapText('确认完工', { exact: true });
    await flow.waitFor(async () => (await data(flow)).items[0].completedAt, { timeout: 60000, label: '项目完工' });
  }
  s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'complete');
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });
  }
  saveContext({ stage: 'quality-pending' });
}

async function qualityAndCompletion(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'quality');
    await flow.waitFor(async () => (await data(flow)).showQuality, { timeout: 15000, label: '质检面板' });
    // 质检节点：对话框在质检弹层内浮出，按核验照片逐项给结论。
    const qualityAi = await assistantRun(flow, {
      node: 'quality',
      image: QUALITY_IMAGE,
      text: '质检复验：左前大灯近光正常，施工部位无松动、无渗漏。'
    });
    assertApplied(flow, qualityAi, 'quality');
    const qualityState = await data(flow);
    if (!qualityState.qualityLegacyMode) {
      // 同一核验方法的项目合并为一行；涉及安全或把握较低的预填必须逐项过目。
      for (let groupIndex = 0; groupIndex < (qualityState.qualityGroups || []).length; groupIndex += 1) {
        const current = await data(flow);
        const group = current.qualityGroups[groupIndex];
        if (!group) continue;
        if (group.prefill && group.prefill.status === 'pending'
          && group.prefill.requiresIndividualReview && !group.reviewed) {
          await flow.tapSelector(`#quality-group-${groupIndex} .quality-prefill__warn .quality-batch-btn`, { timeout: 10000 });
        }
        if (group.expanded) {
          for (const project of group.projects) {
            const state = await data(flow);
            if (!state.qualityProjectChecks[project.index].result) {
              await flow.tapSelector(`#quality-project-${project.index} .choice[data-value="passed"]`, { timeout: 10000 });
            }
          }
          continue;
        }
        const latest = await data(flow);
        if (!latest.qualityGroups[groupIndex].result) {
          await flow.tapSelector(`#quality-group-${groupIndex} .choice[data-value="passed"]`, { timeout: 10000 });
        }
      }
    } else {
      const page = await flow.page();
      for (const row of await page.$$('.quality-check-row')) {
        const passed = await row.$('.choice[data-value="passed"]');
        if (passed) await passed.tap();
      }
    }
    // 核验与照片在同一步骤：直接上传本轮质检照片，再切到备注步骤。
    await flow.useTestImage(QUALITY_IMAGE);
    await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).qualityPhotos.some((photo) => photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, label: '质检照片上传' });
    await flow.restoreChooseMedia();
    await flow.tapSelector('.quality-step-nav__item[data-step="note"]', { timeout: 10000 });
    await sleep(400);
    await flow.inputSelector('.quality-input', '灯光功能与施工部位已复验，施工照片齐全，无渗漏和松动');
    const qualityPage = await flow.page();
    const qualitySheet = await qualityPage.$('.quality-sheet');
    const qualitySubmit = qualitySheet ? await qualitySheet.$('.btn--block') : null;
    if (!qualitySubmit) throw new Error('找不到质检弹层提交按钮');
    await qualitySubmit.tap();
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'passed' && !(await data(flow)).showQuality,
      { timeout: 60000, label: '质检通过' });
  }

  // 关键回归：未竣工先结算必须被界面和后端同时拦住。
  const before = await data(flow);
  if (!before.order.finalInspection.declared) {
    await flow.mp.reLaunch(`/pages/settlement/index?id=${context.orderId}`);
    await flow.waitRoute('pages/settlement/index');
    s = await flow.waitFor(async () => (await data(flow)).order ? data(flow) : null, { timeout: 30000 });
    if (!s.settlementBlocked) throw new Error('未竣工时结算页未显示阻断');
    await flow.assert(s.completionDeclared === false, '结算页识别到未竣工状态');
    // 底部按钮已禁用；真实店员路径是顶部“去完成竣工核验”。
    await flow.tapSelector('.settlement-goto-completion', { timeout: 10000 });
    await flow.waitRoute('pages/completion/index', { timeout: 15000 });
  }

  await ensureStoreCertificateNote(flow, context);
  s = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
  if (!s.declared) {
    // 竣工节点：对话框按竣工照给复验结论与路试、合格证信息，页面仍由人工确认留档。
    const completionAi = await assistantRun(flow, {
      node: 'completion',
      image: WORK_IMAGE,
      text: '竣工复验：左前大灯已更换并复测远近光正常，扭矩已复紧并做防松标记，车内已清洁。'
    });
    assertApplied(flow, completionAi, 'completion');
    s = await data(flow);
    if (s.checkMode !== 'projects' || s.projectChecks.length !== 1) throw new Error('竣工页未按施工项目带出核验项', {
      mode: s.checkMode, count: s.projectChecks && s.projectChecks.length
    });
    const project = s.projectChecks[0];
    if (!/电气|灯光/.test(project.methodLabel)) throw new Error('灯光项目未匹配电气核验方法', project);
    if (!project.checked) await flow.tapSelector(`#completion-project-${project.quoteLineId}`);
    s = await data(flow);
    const cleaning = (s.checks || []).find((check) => check.key === 'cleaning');
    if (!cleaning || !cleaning.checked) await flow.tapSelector('#completion-cleaning');
    // F13：勾选「本次未路试」后自动填里程 0 与原因，不再强制手填；AI 已给完整路试信息时保留。
    s = await data(flow);
    const roadReady = s.roadTestChecked
      && String(s.roadTestDistance || '').trim()
      && String(s.roadTestResult || '').trim();
    if (!roadReady) await flow.tapSelector('#completion-no-road-test');
    s = await data(flow);
    if (roadReady) {
      flow.log('road-test-filled-by-ai', { distance: s.roadTestDistance, result: s.roadTestResult });
    } else if (String(s.roadTestDistance) !== '0') throw new Error('未路试开关未自动填里程 0', { roadTestDistance: s.roadTestDistance });
    if (!String(s.roadTestResult || '').trim()) throw new Error('路试结论为空');
    // F13：选择「本店未签发」后自动带出门店级默认说明；门店没配时才手工填写。
    await flow.tapSelector('.cert-mode[data-value="no"]');
    s = await data(flow);
    if (!String(s.certificateNote || '').trim()) {
      await flow.inputSelector('textarea[data-field="certificateNote"]', CERT_NOTE);
    } else if (s.certificateNoteSource === 'store' && s.certificateNote !== CERT_NOTE) {
      throw new Error('门店默认说明未按门店资料带出', { note: s.certificateNote });
    }
    await flow.screenshot('205-project-completion-filled');
    await flow.tapText('确认并留档', { exact: true });
    await flow.waitFor(async () => (await data(flow)).declared, { timeout: 60000, label: '按项目竣工核验' });
  }
  saveContext({ stage: 'completion-declared' });
}

async function settleAndHandover(flow, context) {
  let s = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
  if (!(s.order.settlement && s.order.settlement.status === 'settled')) {
    if (s.settlementBlocked) throw new Error('竣工后结算仍被阻断');
    await flow.inputSelector('input[data-field="paidText"]', '180');
    await flow.inputSelector('textarea[data-field="note"]', 'E2E：模拟现金收款，未发生真实资金交易');
    await flow.tapSelector('.payment-method[data-key="cash"]');
    await flow.mp.evaluate(() => {
      wx.__e2eHttp = [];
      if (!wx.__e2eOriginalRequest) {
        wx.__e2eOriginalRequest = wx.request;
        wx.request = function (options) {
          const originalSuccess = options.success;
          const originalFail = options.fail;
          options.success = function (response) {
            if (String(options.url || '').includes('/settlement')) {
              wx.__e2eHttp.push({ url: options.url, method: options.method, statusCode: response.statusCode, data: response.data });
            }
            if (originalSuccess) originalSuccess(response);
          };
          options.fail = function (error) {
            if (String(options.url || '').includes('/settlement')) wx.__e2eHttp.push({ url: options.url, method: options.method, fail: error });
            if (originalFail) originalFail(error);
          };
          return wx.__e2eOriginalRequest(options);
        };
      }
    });
    await flow.mp.pageScrollTo(10000);
    await sleep(400);
    await flow.tapSelector('.settlement-submit-bar .btn', { timeout: 10000 });
    try {
      s = await flow.waitFor(async () => {
        const current = await data(flow);
        return current.order && current.order.settlement && current.order.settlement.status === 'settled'
          ? current
          : (!current.submitting && current.formErrors && current.formErrors.length ? current : null);
      }, { timeout: 12000, interval: 800, label: '等待结算结果' });
    } catch (error) {
      flow.log('settlement-ui-no-success-state', { message: error.message });
    }
    if (!(s.order && s.order.settlement && s.order.settlement.status === 'settled')) {
      // 成功回调后的页面跳转可能在开发者工具中失效；重新读取服务端状态再判定，
      // 不能再次提交同一笔收款。
      const verified = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
      if (!(verified.order.settlement && verified.order.settlement.status === 'settled')) {
        const httpLog = await flow.mp.evaluate(() => wx.__e2eHttp || []).catch(() => []);
        throw new Error(`结算未成功：${JSON.stringify({ httpLog, submitting: verified.submitting, formErrors: verified.formErrors })}`);
      }
      s = verified;
    }
  }

  s = await reload(flow, 'pages/handover/index', context.orderId, (x) => x.order && x.formUnlocked);
  if (s.delivered) {
    saveContext({ stage: 'delivered', caseId: s.caseId || '' });
    return;
  }
  await flow.inputSelector('input[data-field="finalMileage"]', '32696');
  await flow.inputSelector('input[data-field="fuelLevel"]', '半箱油');
  // F13：竣工已确认车容与随车物品时直接引用竣工结论，交车页不再重复勾选。
  if (s.cleaningFromCompletion) {
    if (!s.cleaned) throw new Error('引用竣工结论时车容确认未自动带入');
    flow.log('cleaning-referenced-from-completion', {});
  } else if (!s.cleaned) {
    await flow.tapSelector('#handover-cleaned');
  }
  s = await data(flow);
  if (s.activeGroup !== 'fees') {
    const heads = await (await flow.page()).$$('.handover-group__head');
    for (const head of heads) {
      if ((await head.text()).includes('费用与未处理')) { await head.tap(); break; }
    }
    await sleep(400);
  }
  s = await data(flow);
  for (const [selector, field] of [
    ['#handover-pending-confirm', 'pendingConfirmed'],
    ['#handover-settled', 'settled'],
    ['#handover-owner-confirm', 'ownerConfirmed']
  ]) {
    const current = await data(flow);
    if (current[field]) continue;
    // 没有未施工/暂缓项目时，页面不渲染「逐项核对」确认框。
    if (selector === '#handover-pending-confirm' && !(current.pendingItems || []).length) continue;
    await flow.tapSelector(selector);
  }
  if (!(await data(flow)).settled) throw new Error('结算状态未自动带入交车页');

  if (!(await data(flow)).photos.some((photo) => photo.evidenceKind === 'delivery')) {
    if ((await data(flow)).activeGroup !== 'vehicle') {
      const heads = await (await flow.page()).$$('.handover-group__head');
      for (const head of heads) {
        if ((await head.text()).includes('车辆与物品')) { await head.tap(); break; }
      }
      await sleep(400);
    }
    await flow.useTestImage(DELIVERY_IMAGE);
    const adds = await (await flow.page()).$$('.handover-add-photo');
    await adds[0].tap();
    await flow.waitFor(async () => (await data(flow)).photos.some((photo) => photo.evidenceKind === 'delivery' && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, label: '交车照片上传' });
    await flow.restoreChooseMedia();
  }

  s = await data(flow);
  if (s.activeGroup !== 'report') {
    const heads = await (await flow.page()).$$('.handover-group__head');
    for (const head of heads) {
      if ((await head.text()).includes('交车报告与质保')) { await head.tap(); break; }
    }
    await sleep(500);
  }
  s = await data(flow);
  // F14：全文默认起草，店员逐段核对确认；未确认的段落不会写入交车记录。
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.reportDrafting) return null;
    return current.reportSections.every((section) => String(section.value || '').trim()) ? current : null;
  }, { timeout: 60000, interval: 800, label: '交车报告全文起草' });
  flow.log('report-auto-drafted', {
    keys: s.reportSections.filter((section) => section.autoDrafted).map((section) => section.key)
  });
  for (const section of s.reportSections) {
    const before = (await data(flow)).reportSections.find((entry) => entry.key === section.key);
    if (before.confirmed) continue;
    if ((await data(flow)).activeReportSection !== section.key) {
      await flow.tapSelector(`#handover-section-${section.key} .report-section__head`, { timeout: 10000 });
      await sleep(300);
    }
    const button = await (await flow.page()).$(`#handover-section-${section.key} .report-section__button`);
    if (!button) throw new Error(`找不到「确认本段」按钮：${section.key}`);
    const label = String(await button.text() || '').replace(/\s+/g, ' ').trim();
    if (!label.includes('确认本段')) throw new Error(`按钮文案异常：${section.key} ${label}`);
    await flow.tapSelector(`#handover-section-${section.key} .report-section__button`, { timeout: 10000 });
    await sleep(300);
    const after = (await data(flow)).reportSections.find((entry) => entry.key === section.key);
    if (!after.confirmed) throw new Error(`段落核对未生效：${section.key}`);
  }
  if (!(await data(flow)).warrantyConfirmed) await flow.tapSelector('#handover-warranty-confirm');
  // 交车节点：报告各段已有内容，对话框应把不一致的地方列成待选，采用后写回页面。
  const deliveryAi = await assistantRun(flow, {
    node: 'delivery',
    image: DELIVERY_IMAGE,
    text: '交车时已当面确认车况，油量半箱，交车里程 32696 公里，刹车片质保 6 个月或 1 万公里。',
    acceptConflict: true
  });
  assertApplied(flow, deliveryAi, 'delivery');
  // 采用新结论后要真的写回报告段，不能只改对话里的状态。
  const deliveryConflict = (deliveryAi.conflicts || []).find((entry) => entry.status === 'pending');
  if (deliveryConflict) {
    const section = (await data(flow)).reportSections.find((entry) => entry.key === deliveryConflict.field);
    if (!section || section.value !== deliveryConflict.value) {
      throw new Error('采用新结论后报告段未写回', { key: deliveryConflict.field, value: deliveryConflict.value, section });
    }
    flow.log('delivery-conflict-written-back', { key: deliveryConflict.field });
  }
  s = await data(flow);
  await flow.screenshot('206-handover-simplified');
  await flow.tapText('复核并确认交车', { exact: true });
  await flow.waitFor(async () => (await data(flow)).showSubmitConfirm, { timeout: 20000, label: '交车复核' });
  await flow.tapText('确认无误，完成交车', { exact: true });
  s = await flow.waitFor(async () => (await data(flow)).delivered, { timeout: 90000, label: '交车完成' });
  const latestOrder = (await flow.state()).pageData.order || {};
  saveContext({ stage: 'delivered', caseId: s.caseId || latestOrder.caseDraftId || '' });
}

async function main() {
  let flow;
  try {
    flow = await RealFlow.connect();
    let context = loadContext();
    context = await createOrder(flow, context);
    // 是否完成预检必须以服务端状态为准，不能依赖脚本中的 stage 标记。
    await inspect(flow, context);
    context = loadContext();
    if (context.stage === 'inspected') await publishReport(flow, context);
    context = loadContext();
    if (context.stage === 'report-published') await createQuote(flow, context);
    context = loadContext();
    if (context.stage === 'quote-sent') await ownerConfirmQuote(flow, context);
    context = loadContext();
    if (['quote-confirmed', 'quality-pending'].includes(context.stage)) await startRepairAndWork(flow, context);
    context = loadContext();
    if (context.stage === 'quality-pending' && process.env.PAUSE_AT_QUALITY !== '1') await qualityAndCompletion(flow, context);
    context = loadContext();
    if (['completion-declared', 'delivered'].includes(context.stage)) await settleAndHandover(flow, context);
    context = loadContext();
    // 案例节点：交车后打开案例草稿，用对话框起草标题与各段内容。
    if (ASSISTANT_ON && context.stage === 'delivered' && context.caseId) {
      await reload(flow, 'pages/case/detail/index', context.caseId, (x) => x.item && x.canEdit);
      const caseAi = await assistantRun(flow, {
        node: 'case',
        text: '这次是朗逸左前大灯近光不亮，检查灯泡与供电后更换灯泡并复测远近光正常，工时与材料共 180 元。请据此起草案例。',
        acceptConflict: true
      });
      assertApplied(flow, caseAi, 'case');
      const caseState = await data(flow);
      // 案例页已有自动生成的草稿：对话框应先列成待选，采用后才写回标题。
      const caseConflict = (caseAi.conflicts || []).find((entry) => entry.field === 'title' && entry.status === 'pending');
      if (caseConflict) {
        const title = String((caseState.form || {}).title || '');
        if (title !== caseConflict.value) {
          throw new Error('案例标题未按采用的新结论写回', { title, expected: caseConflict.value });
        }
        flow.log('case-conflict-written-back', { title });
      }
      await flow.saveReport({ status: 'assistant-case-applied', caseForm: caseState.form });
    }
    await flow.saveReport({ status: 'journey-order-passed', context: loadContext() });
    console.log('JOURNEY_STAGE_1_OK', JSON.stringify(loadContext(), null, 2));
  } catch (error) {
    console.error('JOURNEY_FAILED', error.stack || error);
    if (flow) {
      const state = await flow.state().catch(() => null);
      saveContext({ failure: { message: error.message, state } });
      await flow.screenshot('299-journey-failure').catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    if (flow) {
      await flow.restoreChooseMedia().catch(() => {});
      flow.disconnect();
    }
  }
}

main();
