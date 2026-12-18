/* 2026-12-15 全链路：新接车 → 预检 → 报告 → 报价 → 施工 → 质检 → 竣工 → 结算 → 交车 → 案例。
 * 只通过可见 UI、真实输入、本地测试图片与车主确认操作推进；不直接写数据库。
 * 运行上下文保存在系统临时目录，供分段失败后恢复。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'journey-context.json');
const PLATE = process.env.TEST_PLATE || '浙A·E2E15';
const MAIN_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';
const WORK_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/施工场景.png';
const QUALITY_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆前方.jpg';
const DELIVERY_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/车辆右45度.jpg';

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
  await flow.mp.reLaunch(`/${route}?id=${encodeURIComponent(id)}`);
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
  await flow.inputByDataField('intake.demand', 'E2E：刹车冷车异响，同时检查左前近光亮度', { textarea: true });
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
  const key = 'c_light_low_high';
  const page = await flow.page();
  let item = await page.$(`#item-${key}`);
  let abnormal = s.checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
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
  item = await (await flow.page()).$(`#item-${key}`);
  await (await item.$('.check-evidence__input')).input('左前大灯');
  await (await item.$('.check-evidence__textarea')).input('近光亮度不足，灯罩轻微发黄；建议检查灯泡与供电，夜间照明不足时谨慎驾驶');
  // 预检异常项现在自动保存，不再寻找旧版“草稿”按钮。
  await sleep(1500);

  s = await data(flow);
  const hasPhoto = s.photos.some((photo) => photo.itemKey === key && photo.url && !photo.uploading && !photo.uploadError);
  if (!hasPhoto) {
    await flow.useTestImage(MAIN_IMAGE);
    item = await (await flow.page()).$(`#item-${key}`);
    await (await item.$('.evidence-add')).tap();
    await flow.waitFor(async () => (await data(flow)).photos.some((photo) => photo.itemKey === key && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, interval: 1000, label: '预检照片上传' });
  }
  await flow.restoreChooseMedia();
  await flow.tapText('空白项记正常', { exact: true });
  await sleep(700);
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
  await flow.tapText('完成预检', { exact: true });
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.route === 'pages/order/detail/index' || current.order && current.order.precheckCompletedAt;
  }, { timeout: 90000, interval: 1000, label: '完成预检' });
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
    await flow.tapText('派工', { exact: true });
    await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
    const employee = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.employees && current.employees[0] ? current.employees[0] : null;
    }, { timeout: 15000, label: '可选施工人员' });
    await flow.tapText(employee.name, { exact: false });
    await flow.waitFor(async () => ['ready_to_start', 'repairing'].includes((await data(flow)).order.workflowStatus), { timeout: 45000, label: '派工完成' });
    s = await data(flow);
    status = s.order.workflowStatus;
  }
  if (status === 'ready_to_start') {
    await flow.tapText('开始施工', { exact: true });
    await flow.waitFor(async () => (await data(flow)).order.startedAt, { timeout: 45000, label: '开工' });
  }
  s = await reload(flow, 'pages/work-evidence/index', context.orderId, (x) => x.items && x.items.length);
  const item = s.items[0];
  if (!item.note) {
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
    await flow.tapSelector('.workflow-btn[data-key="complete"]', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending', { timeout: 60000, label: '提交质检' });
  }
  saveContext({ stage: 'quality-pending' });
}

async function qualityAndCompletion(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'passed') {
    await flow.tapSelector('.workflow-btn[data-key="quality"]', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).showQuality, { timeout: 15000, label: '质检面板' });
    const qualityState = await data(flow);
    if (!qualityState.qualityLegacyMode) {
      for (let index = 0; index < qualityState.qualityProjectChecks.length; index += 1) {
        const current = await data(flow);
        if (!current.qualityProjectChecks[index].result) {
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
    await flow.tapText('质检照片', { exact: true });
    await sleep(400);
    await flow.useTestImage(QUALITY_IMAGE);
    await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
    await flow.waitFor(async () => (await data(flow)).qualityPhotos.some((photo) => photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, label: '质检照片上传' });
    await flow.restoreChooseMedia();
    await flow.tapText('备注 / 原因', { exact: true });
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

  s = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
  if (!s.declared) {
    if (s.checkMode !== 'projects' || s.projectChecks.length !== 1) throw new Error('竣工页未按施工项目带出核验项', {
      mode: s.checkMode, count: s.projectChecks && s.projectChecks.length
    });
    const project = s.projectChecks[0];
    if (!/电气|灯光/.test(project.methodLabel)) throw new Error('灯光项目未匹配电气核验方法', project);
    await flow.tapSelector(`#completion-project-${project.quoteLineId}`);
    await flow.tapSelector('#completion-cleaning');
    await flow.inputSelector('input[data-field="roadTestDistance"]', '0');
    await flow.inputSelector('textarea[data-field="roadTestResult"]', '本次为灯光项目，未安排道路试验；原地复测远近光及供电功能正常');
    await flow.tapSelector('.cert-mode[data-value="no"]');
    await flow.inputSelector('textarea[data-field="certificateNote"]', 'E2E测试店未取得相应维修资质，未签发纸质合格证');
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
  if (!s.cleaned) await flow.tapSelector('#handover-cleaned');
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
    if (!(await data(flow))[field]) await flow.tapSelector(selector);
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
  const warranty = s.reportSections.find((section) => section.key === 'warranty');
  if (warranty && !String(warranty.value || '').trim()) {
    await flow.tapSelector('#handover-section-warranty .report-section__head');
    await flow.inputSelector('#handover-section-warranty textarea', '已告知车主本次灯光施工的质保范围以门店记录为准；后续出现灯光闪烁、进水或亮度异常请及时回店检查。');
  }
  if (!(await data(flow)).warrantyConfirmed) await flow.tapSelector('#handover-warranty-confirm');
  s = await data(flow);
  // 草稿可能恢复此前输入；关键是可选段不再强制逐段确认。
  const optionalUnconfirmed = s.reportSections.filter((section) => !section.required && !section.confirmed);
  if (optionalUnconfirmed.some((section) => section.value && !section.confirmed)) {
    flow.log('optional-sections-left-for-server-facts', { keys: optionalUnconfirmed.map((section) => section.key) });
  }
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
