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
function qualityPhotosOf(state) {
  if (state && state.qualityLegacyMode) return state.qualityPhotos || [];
  return ((state && state.qualityProjectChecks) || []).reduce((all, item) => all.concat(item.photos || []), []);
}
// 断言失败时只带必要摘要，别把整页 data 塞进日志。
function lineBrief(lines) {
  return (lines || []).map((line) => ({
    name: line.name, qty: line.qty, price: line.price, supplyType: line.supplyType
  }));
}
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
async function closeAssistantPanel(host) {
  const close = await host.$('.ai-head__close');
  if (close) await close.tap();
  await sleep(500);
}
// 上游模型偶发返回异常 JSON，服务端会把这条回复降级成「AI 暂不可用」：
// 验收按真人做法重说一次，而不是等满超时后把整条链路判死。
async function assistantRun(flow, options) {
  if (!ASSISTANT_ON && !options.force) return null;
  const attempts = options.attempts || 2;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await assistantOnce(flow, options);
    } catch (error) {
      lastError = error;
      flow.log('assistant-attempt-failed', { node: options.node, attempt, message: error.message });
      await sleep(1500);
    }
  }
  throw new Error(`${options.node} 节点对话连续 ${attempts} 次没有产出草稿：${lastError && lastError.message}`);
}

async function assistantOnce(flow, options) {
  const node = options.node;
  await flow.waitFor(async () => (await flow.page()).$('ai-assistant'), {
    timeout: 20000, interval: 500, label: `${node} 节点 AI 入口挂载`
  });
  const host = await (await flow.page()).$('ai-assistant');
  const before = (await data(flow)).assistantApplied || null;
  const panelOpen = !!(await host.$('.ai-panel'));
  if (panelOpen) {
    // 上一次失败时面板还开着：悬浮按钮此时本就不渲染，先把带上去的照片清掉，
    // 避免同图重复上传，然后直接复用这个已打开的面板。
    let del = await host.$('.ai-tray__del');
    while (del) {
      await del.tap();
      await sleep(400);
      del = await host.$('.ai-tray__del');
    }
  } else {
    const fab = await host.$('.ai-fab');
    if (!fab) throw new Error(`${node} 节点没有 AI 入口，页面可能未接入或已锁定`);
    await fab.tap();
    await flow.waitFor(async () => !!(await host.$('.ai-panel')), { timeout: 10000, label: `${node} AI 面板打开` });
  }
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
  let outcome;
  try {
    outcome = await flow.waitFor(async () => {
      const current = (await data(flow)).assistantApplied;
      if (current && current.seq && (!before || current.seq > before.seq)) return { summary: current };
      // 气泡直接给出降级文案时不必等满超时：立刻判失败，交给上层重说一次。
      const bubbles = await host.$$('.ai-bubble--ai .ai-bubble__text').catch(() => []);
      for (const bubble of bubbles.slice(-2)) {
        const text = String(await bubble.text().catch(() => '') || '').trim();
        if (/暂不可用|请手工填写|稍后|出了点问题/.test(text)) return { failedText: text };
      }
      return null;
    }, { timeout: options.timeout || 180000, interval: 4000, label: `${node} AI 草稿应用回传` });
  } catch (error) {
    await closeAssistantPanel(host);
    throw error;
  }
  if (outcome.failedText) {
    await closeAssistantPanel(host);
    throw new Error(`对话降级为手工填写：${outcome.failedText}`);
  }
  let summary = outcome.summary;
  flow.log('assistant-applied', { node, summary });
  await flow.screenshot(`ai-${node}-applied`);
  const pendingConflicts = (summary.conflicts || []).filter((entry) => entry.status === 'pending');
  if (options.acceptConflict && pendingConflicts.length) {
    // 一次回复可能改多个已有值，逐条采用，任何一条没采用都不算这轮走完。
    for (const conflict of pendingConflicts) {
      const selector = `.ai-conflict__btn--primary[data-message-id="${summary.messageId}"][data-conflict-id="${conflict.id}"]`;
      const accept = await host.$(selector);
      if (!accept) {
        await closeAssistantPanel(host);
        throw new Error(`${node} 对话里找不到采用新结论按钮：${conflict.id}`);
      }
      await accept.tap();
      summary = await flow.waitFor(async () => {
        const current = (await data(flow)).assistantApplied || {};
        const target = (current.conflicts || []).find((entry) => entry.id === conflict.id);
        return target && target.status === 'accepted' ? current : null;
      }, { timeout: 20000, interval: 800, label: `${node} 冲突采用回传` });
      flow.log('assistant-conflict-accepted', { node, conflict: conflict.id });
    }
  }
  await closeAssistantPanel(host);
  return summary;
}
// 草稿至少要落到页面某处；没填也没留证的回复说明模型没读到有效内容，按失败处理。
function assertApplied(flow, summary, node) {
  if (!summary) return;
  const buckets = ['fieldsText', 'itemsText', 'customText', 'evidenceText'];
  const total = buckets.reduce((sum, key) => sum + String(summary[key] || '').length, 0)
    + (summary.conflicts || []).length
    // 报价与结算的改判/删项走 corrections，回执本身就是页面改动，不能算没落地。
    + (summary.corrections || []).length;
  if (!total) {
    throw new Error(`${node} 节点的 AI 回复没有落到页面：${JSON.stringify(summary)}`);
  }
  flow.log('assistant-applied-ok', {
    node,
    conflicts: (summary.conflicts || []).length,
    corrections: (summary.corrections || []).length
  });
}

// 只负责打开/收起对话框，面板内的操作由 runner 完成。
async function assistantPanel(flow, node, runner) {
  const host = await (await flow.page()).$('ai-assistant');
  if (!host) throw new Error(`${node} 节点没有 AI 入口，页面可能未接入或已锁定`);
  if (!(await host.$('.ai-panel'))) {
    const fab = await host.$('.ai-fab');
    if (!fab) throw new Error(`${node} 节点的 AI 入口不可见`);
    await fab.tap();
    await flow.waitFor(async () => !!(await host.$('.ai-panel')), { timeout: 10000, label: `${node} 打开面板` });
  }
  try {
    return await runner(host);
  } finally {
    await closeAssistantPanel(host);
  }
}

// 撤回这条回复的改动：只点这次回复上的撤回按钮，撤回后核对页面真的回到原值。
async function undoAssistantApply(flow, options) {
  const summary = options.summary;
  if (!summary) return;
  if (!summary.undoable) {
    throw new Error(`${options.node} 的对话改动没有给出撤回入口：${JSON.stringify(summary)}`);
  }
  await assistantPanel(flow, options.node, async (host) => {
    const btn = await host.$(`.ai-undo__btn[data-message-id="${summary.messageId}"]`);
    if (!btn) throw new Error(`${options.node} 对话里找不到撤回按钮`);
    await btn.tap();
    const undone = await flow.waitFor(async () => {
      const current = (await data(flow)).assistantApplied || {};
      return current.messageId === summary.messageId && current.undoneText ? current : null;
    }, { timeout: 30000, interval: 800, label: `${options.node} 撤回回传` });
    flow.log('assistant-undo-applied', { node: options.node, undoneText: undone.undoneText });
  });
  const actual = await options.read();
  await flow.assert(actual === options.expectText, options.label, { actual, expected: options.expectText });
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
  if (ASSISTANT_ON) {
    // 第八批：接车信息用口语补录——电话与随车物品要真落到页面，不是只出草稿。
    const pre = await data(flow);
    const prePhone = String((pre.intake || {}).ownerPhone || '').replace(/\D/g, '');
    const preRecorded = ['13800000015', '13900000016'].includes(prePhone)
      && /行车记录仪/.test(String(pre.belongings || ''));
    let s = pre;
    if (preRecorded) {
      // 断点续跑：这一单上一次已把接车信息录进去了，重复说一遍页面会静默跳过，不再当作失败。
      flow.log('intake-record-skipped', { note: '接车电话与随车物品已在页面上，本轮只跑更正与撤回' });
    } else {
      const intakeAi = await assistantRun(flow, {
        node: 'precheck',
        text: '接车时车主说联系电话 138 0000 0015，随车物品有行车记录仪和千斤顶。'
      });
      assertApplied(flow, intakeAi, 'intake 补录');
      s = await data(flow);
      const phone = String((s.intake || {}).ownerPhone || '').replace(/\D/g, '');
      await flow.assert(phone === '13800000015', '接车电话按口语落进页面', { phone });
      await flow.assert(/行车记录仪/.test(String(s.belongings || ''))
        && (s.belongingOptions || []).length > 0, '随车物品按口语续写并重算选项', {
        belongings: s.belongings, options: (s.belongingOptions || []).length
      });
    }
    // 说错了要能改：已有值与 AI 读到的不一致时走待选，采用后才覆盖。
    // 断点续跑时页面上可能已经是更正后的号码，方向按当前值反过来取。
    const nowPhone = String(((await data(flow)).intake || {}).ownerPhone || '').replace(/\D/g, '');
    const nextPhone = nowPhone === '13900000016' ? '13800000015' : '13900000016';
    const group = (value) => String(value).replace(/(\d{3})(\d{4})(\d{4})/, '$1 $2 $3');
    const fixAi = await assistantRun(flow, {
      node: 'precheck',
      text: `刚才电话记错了，车主说改成 ${group(nextPhone)}。`,
      acceptConflict: true
    });
    s = await data(flow);
    const fixedPhone = String((s.intake || {}).ownerPhone || '').replace(/\D/g, '');
    await flow.assert(fixedPhone === nextPhone, '接车电话更正后写回页面', {
      summary: fixAi && fixAi.fieldsText, fixedPhone, nextPhone
    });
    await flow.assert((fixAi.conflicts || []).some((entry) => entry.status === 'accepted'),
      '接车信息更正走待选而不是静默覆盖');
    // 改动要能撤回：撤回后回到原号码。
    await undoAssistantApply(flow, {
      node: 'precheck',
      summary: fixAi,
      label: '撤回接车电话更正',
      read: async () => String(((await data(flow)).intake || {}).ownerPhone || '').replace(/\D/g, ''),
      expectText: nowPhone || '13800000015'
    });
  } else {
    await flow.inputByDataField('intake.ownerPhone', '13800000015');
  }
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

// 断点续跑：分清对话的哪一步已经落在这张单上，避免重复说同一句话把页面带偏。
async function quoteDialogueStage(flow) {
  const q = await data(flow);
  const lines = q.lines || [];
  const wiper = lines.find((line) => /雨刮/.test(String(line.name || '')));
  const hasFilter = lines.some((line) => /空调滤芯/.test(String(line.name || '')));
  if (!wiper && !hasFilter) return 'none';
  if (hasFilter || Number(wiper.price) !== 18000) return 'added';
  return 'done';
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
  const quoteStage = ASSISTANT_ON ? await quoteDialogueStage(flow) : 'off';
  if (quoteStage === 'done') {
    flow.log('quote-dialogue-skipped', { note: '对话加项与改价删项已在这张报价单上，本轮只补发送' });
  }
  if (ASSISTANT_ON && quoteStage !== 'done') {
    let addAi = null;
    let q = await data(flow);
    if (quoteStage === 'none') {
      // 第七批：一句话加项直接落在本页表单上，发送仍走下面的提交按钮。
      addAi = await assistantRun(flow, {
        node: 'quote',
        text: '再加两项，都按纯工时不含配件算：更换雨刮片 150 元、更换空调滤芯 90 元。'
      });
      assertApplied(flow, addAi, 'quote 加项');
      // AI 判断不了项目类型时会留空由门店选，这里按页面真实控件补选。
      q = await data(flow);
      const page = await flow.page();
      const rows = await page.$$('.line');
      for (let index = 1; index < rows.length; index += 1) {
        const line = (q.lines || [])[index];
        if (!line || line.supplyType) continue;
        await (await rows[index].$('.supply-option[data-value="service"]')).tap();
      }
      q = await data(flow);
      const wiper = (q.lines || []).find((line) => /雨刮/.test(line.name || ''));
      const filter = (q.lines || []).find((line) => /空调滤芯/.test(line.name || ''));
      await flow.assert(wiper && wiper.price === 15000 && filter && filter.price === 9000,
        '一句话加的两个报价项目带金额落进报价单', { lines: lineBrief(q.lines) });
      await flow.assert((q.lines || []).length === 3 && /左前大灯/.test(q.lines[0].name || ''),
        '对话加项只追加，不覆盖已填的第一行', { lines: lineBrief(q.lines) });
      await flow.screenshot('203a-quote-dialogue-added');
    } else {
      flow.log('quote-dialogue-add-skipped', { note: '两项已在这张单上，本轮只跑改价与删项' });
    }
    // 门店端专属：车主可能问的问题只在对话里出现，不进单据、不发车主。
    const questions = ((addAi && addAi.questions) || []).filter((qa) => qa && qa.question && qa.answer);
    if (questions.length) {
      const shown = await assistantPanel(flow, 'quote', async (host) => {
        const title = await host.$('.ai-questions__title');
        const tip = await host.$('.ai-questions__tip');
        return {
          title: title ? String(await title.text()).trim() : '',
          tip: tip ? String(await tip.text()).trim() : '',
          rows: (await host.$$('.ai-question')).length
        };
      });
      await flow.assert(shown.title.includes('车主可能问的问题') && shown.tip === '仅门店可见'
        && shown.rows === questions.length, '车主可能问的问题在对话里如实展示', { shown, questions });
    } else if (addAi) {
      flow.log('quote-owner-questions-empty', { note: '这次模型没有给出问答，页面按口径不显示该区块' });
    }
    const changeAi = await assistantRun(flow, {
      node: 'quote',
      text: '雨刮片改成 180，空调滤芯这一项车主说不换了，从单上删掉。'
    });
    assertApplied(flow, changeAi, 'quote 改价删项');
    q = await data(flow);
    const wiperAfter = (q.lines || []).find((line) => /雨刮/.test(line.name || ''));
    await flow.assert(wiperAfter && wiperAfter.price === 18000, '一句话改价落到报价单', {
      lines: lineBrief(q.lines)
    });
    await flow.assert(!(q.lines || []).some((line) => /空调滤芯/.test(line.name || ''))
      && q.lines.length === 2, '一句话删项真的从单上去掉', { lines: lineBrief(q.lines) });
    await flow.screenshot('203b-quote-dialogue-changed');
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
  // 车主要对报价单上每一项逐条表态，项目数会随对话加项变化：按当前行数逐条点同意，已选过的跳过。
  const lineCount = (s.lines || []).length;
  for (let index = 0; index < lineCount; index += 1) {
    const current = await data(flow);
    const line = (current.lines || [])[index];
    if (!line || line.decision || line.preauthorized) continue;
    const btn = await (await flow.page()).$(`.decision-btn[data-index="${index}"][data-decision="agree"]`);
    if (!btn) throw new Error(`车主报价页找不到第 ${index + 1} 项的同意按钮`);
    await btn.tap();
    await flow.waitFor(async () => {
      const after = await data(flow);
      const row = (after.lines || [])[index];
      return row && row.decision === 'agree' ? after : null;
    }, { timeout: 15000, interval: 500, label: `第 ${index + 1} 项已选同意` });
  }
  await flow.screenshot('204-owner-quote-agreed');
  await modalConfirm(flow, true);
  await flow.tapText('确认报价', { exact: false });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.detail && current.detail.quote.status === 'confirmed' ? current : null;
  }, { timeout: 120000, interval: 1000, label: '车主确认报价' });
  const modals = await finishModals(flow);
  saveContext({ stage: 'quote-confirmed', quoteConfirmedAt: s.detail.quote.confirmedAt, quoteModals: modals });
  // 第七批口径：报价已确认后门店端不再接受对话改动，页面上 AI 入口应随只读状态消失。
  await reload(flow, 'pages/quote/edit/index', context.orderId, (x) => x.order && x.lines);
  const locked = await data(flow);
  const readOnlyQuote = !!locked.readOnly || !locked.canWrite || (locked.mainQuote || {}).status === 'confirmed';
  const host = await (await flow.page()).$('ai-assistant');
  const fab = host ? await host.$('.ai-fab') : null;
  await flow.assert(readOnlyQuote ? !fab : !!fab, '已确认报价的对话入口按只读收口', {
    readOnly: locked.readOnly, canWrite: locked.canWrite, status: (locked.mainQuote || {}).status, hasFab: !!fab
  });
}

// 与 pages/work-evidence 的占位判定同口径：带「待确认/请补充」这类占位的施工说明，页面不会放行完工。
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
  // 断点续跑时工单已过施工关口、页面锁定，入口不再渲染：只在还有项目没收口时走这一步。
  const openWorkItems = (s.items || []).filter((entry) => !entry.completedAt).length;
  if (context.stage === 'quote-confirmed' && openWorkItems) {
    const workAi = await assistantRun(flow, {
      node: 'work',
      acceptConflict: true,
      image: WORK_IMAGE,
      text: '这是左前大灯灯泡更换后的完工照，已经装好并复测远近光正常；旧灯泡装袋交给车主带走。'
    });
    assertApplied(flow, workAi, 'work');
  }
  s = await data(flow);
  // 报价确认后每个同意项生成一个施工项目，逐项目补记录、完工照与收口，不能只处理第一条。
  const itemCount = (s.items || []).length;
  for (let index = 0; index < itemCount; index += 1) {
    let item = (await data(flow)).items[index];
    if (!item) continue;
    if (item.completedAt) {
      // 已收口的项目页面不再给编辑控件，重复提交没有意义。
      flow.log('work-item-already-completed', { index, name: item.name });
      continue;
    }
    if (!item.note || hasNotePlaceholder(item.note)) {
      // 施工说明始终是可见输入框；带「待补充」这类占位的说明页面会拦下完工，这里按真人做法改写成实际结果。
      await flow.inputSelector(`.work-note[data-index="${index}"]`, index === 0
        ? '检查左前大灯灯泡与供电线路，更换近光灯泡并复测远近光，照明恢复正常'
        : `E2E：${item.name || '施工项目'}已按报价完成，完工后复测正常。`);
    } else if (!item.completedAt) {
      // 上次保存失败后，服务端可能尚无说明；本地草稿也可能已恢复，保持实际页面值即可。
      flow.log('resume-work-note', { index, noteLength: item.note.length });
    }
    item = (await data(flow)).items[index];
    const finishGroup = (item.groups || []).find((group) => group.kind === 'finish');
    if (finishGroup && !finishGroup.photos.length) {
      await flow.useTestImage(WORK_IMAGE);
      await flow.tapSelector(`.work-add-photo[data-index="${index}"][data-kind="finish"]`, { timeout: 10000 });
      await flow.waitFor(async () => {
        const current = await data(flow);
        const group = ((current.items[index] || {}).groups || []).find((entry) => entry.kind === 'finish');
        return group && group.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError);
      }, { timeout: 90000, interval: 1000, label: `第 ${index + 1} 项完工照上传` });
      await flow.restoreChooseMedia();
    }
    item = (await data(flow)).items[index];
    if (item.needsActionBasis && !item.actionBasis) {
      await flow.tapText('处理后恢复，未鉴定故障件', { exact: true, timeout: 10000 });
    }
    item = (await data(flow)).items[index];
    if (!item.completedAt) {
      // 保存中的项目按钮只是显示「提交中…」，此时点下去页面不会有任何反应，
      // 先等上一次保存结束，再点完工；没生效就按真人重试，并把缺口一起报出来。
      await flow.waitFor(async () => !(await data(flow)).items[index].saving, {
        timeout: 40000, interval: 500, label: `第 ${index + 1} 项上一次保存结束`
      });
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
            index, attempt, saving: !!now.saving,
            missingText: now.missingText || '', formErrors: ((await data(flow)).formErrors || []).map((e) => e.key)
          });
          await sleep(2500);
        }
      }
      const final = ((await data(flow)).items || [])[index] || {};
      if (!final.completedAt) {
        throw new Error(`第 ${index + 1} 项始终没能确认完工：${JSON.stringify({
          saving: !!final.saving, missingText: final.missingText || '', auditMissing: !!final.auditMissing
        })}`);
      }
    }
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
      acceptConflict: true,
      image: QUALITY_IMAGE,
      text: '质检复验：左前大灯近光正常，施工部位无松动、无渗漏。'
    });
    assertApplied(flow, qualityAi, 'quality');
    const qualityState = await data(flow);
    if (!qualityState.qualityLegacyMode) {
      const projectCount = (qualityState.qualityProjectChecks || []).length;
      for (let index = 0; index < projectCount; index += 1) {
        const current = await data(flow);
        const item = (current.qualityProjectChecks || [])[index];
        if (item && !item.result) {
          await flow.tapSelector(`#quality-project-${index} .choice[data-value="passed"]`, { timeout: 10000 });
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
    await flow.waitFor(async () => qualityPhotosOf(await data(flow)).some((photo) => photo.url && !photo.uploading && !photo.uploadError),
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
      acceptConflict: true,
      image: WORK_IMAGE,
      text: '竣工复验：左前大灯已更换并复测远近光正常，扭矩已复紧并做防松标记，车内已清洁。'
    });
    assertApplied(flow, completionAi, 'completion');
    s = await data(flow);
    const projectCount = (s.projectChecks || []).length;
    if (s.checkMode !== 'projects' || projectCount < 2) throw new Error('竣工页未按施工项目带出核验项', {
      mode: s.checkMode, count: projectCount
    });
    // 报价确认后每个同意项都带一条竣工核验项；灯光那项必须匹配到电气核验方法。
    const light = (s.projectChecks || []).find((project) => /灯/.test(String(project.name || ''))
      || /电气|灯光/.test(String(project.methodLabel || '')));
    if (!light || !/电气|灯光/.test(String(light.methodLabel || ''))) {
      throw new Error('灯光项目未匹配电气核验方法', { checks: (s.projectChecks || []).map((p) => ({ name: p.name, method: p.methodLabel })) });
    }
    flow.log('completion-projects-carried', {
      count: projectCount, checks: (s.projectChecks || []).map((p) => `${p.name}/${p.methodLabel}/${p.fromQuality ? '带出质检结论' : '待勾选'}`)
    });
    for (const project of (await data(flow)).projectChecks || []) {
      if (!project.checked) await flow.tapSelector(`#completion-project-${project.quoteLineId}`);
    }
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
    // 减免基数必须是报价合计：页面 due 已含上一次减免，续跑时再减一次会把金额算错。
    const quoteTotalYuan = Math.round(Number(s.quoteTotal) || Number(s.due) || 0) / 100;
    const currentDueYuan = Math.round(Number(s.due) || 0) / 100;
    const discountYuan = 30;
    const shortYuan = 20;
    const dueAfterDiscount = quoteTotalYuan - discountYuan;
    const partPaid = dueAfterDiscount - shortYuan;
    const st0 = await data(flow);
    const dialogueAlready = Number(st0.otherDiscountText) === discountYuan && Number(st0.paidText) === dueAfterDiscount;
    if (ASSISTANT_ON && dueAfterDiscount > 0 && dialogueAlready) {
      flow.log('settlement-dialogue-skipped', { note: '结算减免与实收已按对话录好，本轮只补收款确认' });
    }
    if (ASSISTANT_ON && dueAfterDiscount > 0 && !dialogueAlready) {
      // 第八批：结算的减免、实收、差异说明用口语录入，且对话缺口必须与本页提交校验同口径。
      const partAi = await assistantRun(flow, {
        node: 'settlement',
        acceptConflict: true,
        text: `车主是老客户，其他减免 ${discountYuan} 元，减免原因按老客户优惠价记；今天现金只收了 ${partPaid} 元，剩下 ${shortYuan} 元车主说下次补。`
      });
      assertApplied(flow, partAi, 'settlement 减免与实收');
      let st = await data(flow);
      await flow.assert(Number(st.otherDiscountText) === discountYuan
        && /老客户/.test(String(st.discountReason || ''))
        && Number(st.paidText) === partPaid, '结算字段按口语落进表单', {
        otherDiscountText: st.otherDiscountText, discountReason: st.discountReason, paidText: st.paidText
      });
      await flow.assert(Math.round(st.due) === dueAfterDiscount * 100
        && st.differenceReasonRequired === true, '减免入账后应收重算并要求差异说明', {
        due: st.due, dueAfterDiscount
      });
      await flow.screenshot('206-settlement-dialogue-part');
      // 真点一次确认收款：实收不等于应收时必须拦下来，不能静默结清。
      await flow.tapSelector('.settlement-submit-bar .btn', { timeout: 10000 });
      const blocked = await flow.waitFor(async () => ((await data(flow)).formErrorVisible ? await data(flow) : null),
        { timeout: 15000, interval: 400, label: '实收不等于应收时提交被拦下' });
      await flow.assert((blocked.formErrors || []).some((error) => error.key === 'paid'),
        '确认结清仍要求实收等于应收', { errors: (blocked.formErrors || []).map((error) => error.key) });
      await flow.screenshot('206b-settlement-paid-mismatch-blocked');
      // 错误面板是自定义组件，页面级选择器穿不进去，只能从组件节点往里点。
      await flow.tapInside('form-error-panel', '.form-error-footer', { timeout: 8000 });
      await sleep(400);
      const fixAi = await assistantRun(flow, {
        node: 'settlement',
        acceptConflict: true,
        text: `车主把剩下的 ${shortYuan} 元当场补上了，实收按应收全额 ${dueAfterDiscount} 元现金结清。`
      });
      assertApplied(flow, fixAi, 'settlement 实收补齐');
      st = await data(flow);
      await flow.assert(Number(st.paidText) === dueAfterDiscount && st.differenceReasonRequired === false,
        '实收补齐后差异说明要求随之解除', { paidText: st.paidText, due: st.due });
    } else {
      await flow.inputSelector('input[data-field="paidText"]', String(currentDueYuan || 180));
    }
    await flow.inputSelector('textarea[data-field="note"]', 'E2E：模拟现金收款，未发生真实资金交易');
    if ((await data(flow)).paymentMethod !== 'cash') {
      await flow.tapSelector('.payment-method[data-key="cash"]');
    }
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
    if (!String(before.value || '').trim()) {
      await flow.inputSelector(`#handover-section-${section.key} textarea`,
        'E2E：门店已按本单检测、报价、施工与结算记录核对本段内容。', { timeout: 10000 });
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
  const deliveryConflict = (deliveryAi.conflicts || []).find((entry) => entry.status === 'accepted');
  if (deliveryConflict) {
    const section = (await data(flow)).reportSections.find((entry) => entry.key === deliveryConflict.field);
    if (!section || (String(section.value || '')).indexOf(String(deliveryConflict.value || '').slice(0, 8)) < 0) {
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
