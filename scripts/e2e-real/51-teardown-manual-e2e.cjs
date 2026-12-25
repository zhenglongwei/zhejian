/* 2026-12-23 端到端验收（手工路径）：全程不操作 AI 对话框，只用页面可见控件与真实输入/选图。
 * 覆盖：接车 → 预检（举升/异常/照片）→ 发布预检报告 → 拆检手工登记与授权 → 车主 package 确认
 * → 拆检异常与照片 → 发布拆检报告 → 报价（深度诊断/拆检费绑定已确认授权 + 维修行）→ 车主逐项确认
 * → 派工/开工/施工留证/完工 → 质检 → 竣工 → 结算 → 交车。
 * 只进专属测试店，只通过可见 UI 与真实输入推进，不写数据库。
 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const CONTEXT_FILE = path.join(EVIDENCE_DIR, 'manual-teardown-context.json');
const PLATE = process.env.TEST_PLATE || '浙A·TD231';
const LIB = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库';
const PRECHECK_IMAGE = `${LIB}/刹车片检测.png`;
const WORK_IMAGE = `${LIB}/施工场景.png`;
const QUALITY_IMAGE = `${LIB}/车辆前方.jpg`;
const DELIVERY_IMAGE = `${LIB}/车辆右45度.jpg`;
const CERT_NOTE = 'E2E测试店未取得相应维修资质，未签发纸质合格证';

const TEARDOWN_PART = '左前刹车分泵';
const TEARDOWN_REASON = '预检发现左前刹车片剩余约2mm且踩刹车有金属异响，需拆开确认卡钳导向销与刹车盘';
const TEARDOWN_TARGET = '检查卡钳导向销是否锈蚀卡滞、刹车片与刹车盘磨损情况、分泵是否渗漏';
const TEARDOWN_SOURCE_ITEM = '刹车片/刹车盘厚度';
const AUTH_AMOUNT_YUAN = '200';
const AUTH_AMOUNT_CENTS = 20000;
const FEE_TERMS = '拆检费200元，在本店维修时全额抵扣维修费';
const RISKS = '左前卡钳导向销锈蚀或滑丝可能需更换；拆装可能损伤防尘套。';
const TEARDOWN_FINDING = '拆下左前轮检查：刹车片剩余约2mm，卡钳导向销锈蚀卡滞，刹车盘内侧沟槽明显';
const REPAIR_NAME = '左前刹车分泵拆装检修';
const REPAIR_PRICE_YUAN = '150';
const REPAIR_PRICE_CENTS = 15000;
const REPAIR_NOTE = '拆装检修左前刹车分泵，清理并润滑卡钳导向销，复装后路试制动正常';
const EXPECTED_TOTAL_CENTS = REPAIR_PRICE_CENTS + AUTH_AMOUNT_CENTS;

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

async function tapWorkflowAction(flow, key) {
  const selector = `.workflow-btn[data-key="${key}"]`;
  if (!(await (await flow.page()).$(selector))) {
    const toggle = await (await flow.page()).$('.next-step__more-toggle');
    if (toggle) { await toggle.tap(); await sleep(450); }
  }
  await flow.tapSelector(selector, { timeout: 10000 });
}

// 滚动后立刻点在开发者工具里偶尔会吞掉首次点击：滚动后多稳一下，点完由调用方核对结果。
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

async function createOrder(flow, context) {
  if (context.orderId) return context;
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
  saveContext({ orderId, plate: PLATE, stage: 'created' });
  return loadContext();
}

async function fillIntakeAndDraft(flow, context) {
  const s = await reload(flow, 'pages/inspect/index', context.orderId,
    (x) => x.checklist && x.checklist.length && x.intake && x.order);
  if (s.precheckCompleted || (s.order && s.order.precheckCompletedAt)) return;
  if (s.order && s.order.plate === PLATE && s.order.ownerPhone) {
    flow.log('intake-already-drafted', { plate: s.order.plate });
    return;
  }
  await flow.inputByDataField('intake.plate', PLATE);
  await flow.inputByDataField('intake.brand', '大众');
  await flow.inputByDataField('intake.model', '朗逸');
  await flow.inputByDataField('intake.modelYear', '2024款');
  await flow.inputByDataField('intake.mileage', '32680');
  await flow.inputByDataField('intake.demand',
    'E2E：踩刹车时左前轮有金属摩擦异响，怀疑刹车片磨损，要求深度检查', { textarea: true });
  if (!(await data(flow)).intakeMoreExpanded) {
    await flow.tapText('车主信息、油量与随车物品', { exact: false }).catch(() => {});
  }
  await flow.inputByDataField('intake.ownerName', 'E2E车主');
  await flow.inputByDataField('intake.ownerPhone', '13800000015');
  await tapDirect(flow, '.inspect-draft-link');
  const drafted = await flow.waitFor(async () => {
    const current = await data(flow);
    return !current.saving && current.order && current.order.plate === PLATE
      && current.order.ownerPhone === '13800000015' ? current : null;
  }, { timeout: 45000, interval: 700, label: '接车草稿保存' });
  await flow.assert(String(drafted.order.mileage || '').replace(/[^0-9]/g, '') === '32680',
    '接车草稿回读里程', { mileage: drafted.order.mileage });
  await flow.screenshot('200-intake-draft-saved');
  saveContext({ stage: 'intake-drafted' });
}

async function inspectPrecheck(flow, context) {
  let s = await reload(flow, 'pages/inspect/index', context.orderId,
    (x) => x.checklist && x.checklist.length && x.intake && x.order);
  if (s.precheckCompleted || (s.order && s.order.precheckCompletedAt)) {
    if (['created', 'intake-drafted'].includes(context.stage)) saveContext({ stage: 'inspected' });
    return;
  }
  if (s.liftDone !== true) {
    await flow.tapSelector('.lift-switch', { timeout: 10000 }).catch(async () => {
      await flow.tapSelector('.lift-row', { timeout: 10000 });
    });
    await flow.waitFor(async () => (await data(flow)).liftDone === true, { timeout: 15000, label: '打开举升' });
  }
  // AI 检测建议异步生成，可能新增必检项或把路试项升级为必做；等它落定再补清单，避免刚标完又出现 4 个必检未选。
  await flow.waitFor(async () => {
    const d = await data(flow);
    const plan = d.plan || {};
    return plan.visible && !plan.loading && (plan.generated || plan.error || !plan.canGenerate || plan.readOnly) ? d : null;
  }, { timeout: 45000, interval: 700, label: 'AI 检测建议加载完成' }).catch(() => {
    flow.log('plan-wait-timeout', { message: 'AI 检测建议未在 45 秒内落定，继续按当前清单执行' });
  });
  const key = 'c_brake_thickness';
  await flow.waitFor(async () => {
    const page = await flow.page();
    return !!(await page.$(`#item-${key}`));
  }, { timeout: 15000, label: '刹车片厚度项出现' });

  let item = await (await flow.page()).$(`#item-${key}`);
  let target = (await data(flow)).checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
  await flow.assert(!!target && target.liftBlocked === false, '举升后举升组可检', {
    liftDone: (await data(flow)).liftDone, liftBlocked: target && target.liftBlocked
  });
  if (target.result !== 'abnormal') {
    await (await item.$('.check-seg__opt--abnormal')).tap();
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.checklist.flatMap((group) => group.items)
        .find((entry) => entry.key === key).result === 'abnormal' ? current : null;
    }, { timeout: 10000, label: '刹车片厚度记异常' });
  }
  s = await data(flow);
  target = s.checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
  if (target.handling !== 'now') {
    item = await (await flow.page()).$(`#item-${key}`);
    await (await item.$('.handling-opt[data-handling="now"]')).tap();
  }
  item = await (await flow.page()).$(`#item-${key}`);
  const bodyInput = await item.$('.check-evidence__input');
  if (bodyInput && !(await bodyInput.value())) await bodyInput.input('左前刹车片');
  const noteInput = await item.$('.check-evidence__textarea');
  if (noteInput && !(await noteInput.value())) {
    await noteInput.input('左前刹车片剩余约2mm，磨损接近极限，踩刹车有金属摩擦声，建议拆检卡钳导向销与刹车盘');
  }
  await flow.waitFor(async () => {
    const current = await data(flow);
    const row = current.checklist.flatMap((group) => group.items).find((entry) => entry.key === key);
    return row && row.handling === 'now' && row.bodyPart === '左前刹车片' && String(row.note || '').includes('2mm');
  }, { timeout: 15000, label: '异常描述写入检查项' });

  s = await data(flow);
  const hasPhoto = (s.photos || []).some((photo) => photo.itemKey === key
    && photo.url && !photo.uploading && !photo.uploadError);
  try {
    if (!hasPhoto) {
      await flow.useTestImage(PRECHECK_IMAGE);
      item = await (await flow.page()).$(`#item-${key}`);
      if (!item) throw new Error('找不到刹车片检查项节点');
      await (await item.$('.evidence-add')).tap();
      await flow.waitFor(async () => (await data(flow)).photos.some((photo) => photo.itemKey === key
        && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, interval: 1000, label: '预检照片上传' });
    }
  } finally {
    await flow.restoreChooseMedia().catch(() => {});
  }
  await flow.screenshot('201-precheck-abnormal');

  await flow.mp.pageScrollTo(0);
  await sleep(350);
  await tapDirect(flow, '.checklist-quick-normal');
  await flow.waitFor(async () => {
    const current = await data(flow);
    return current.markNormalSheet && current.markNormalSheet.visible ? current : null;
  }, { timeout: 15000, interval: 400, label: '空白项记正常确认弹层' });
  await tapDirect(flow, '.mark-normal-sheet__confirm');
  await sleep(900);
  for (let pass = 0; pass < 4; pass += 1) {
    const all = (await data(flow)).checklist.flatMap((group) => group.items);
    const pending = all.filter((entry) => entry.requiredNow && !entry.result);
    if (!pending.length) break;
    for (const candidate of pending) {
      item = await (await flow.page()).$(`#item-${candidate.key}`);
      if (!item) throw new Error(`找不到检查项节点 ${candidate.key}`);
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
  }
  s = await data(flow);
  all = s.checklist.flatMap((group) => group.items);
  const missing = all.filter((entry) => entry.requiredNow && !entry.result);
  if (missing.length) throw new Error(`预检仍有未完成项：${missing.map((entry) => entry.key).join(',')}`);
  await flow.screenshot('202-inspect-complete');
  await tapDirect(flow, '.inspect-submit');
  await flow.waitFor(async () => {
    const state = await flow.state();
    return state.route === 'pages/order/detail/index' ? state : null;
  }, { timeout: 90000, interval: 800, label: '完成预检' });
  await sleep(900);
  saveContext({ stage: 'inspected' });
}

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
  await flow.screenshot('203-precheck-report-published');
  saveContext({ stage: 'report-published', precheckReportId: s.latest.id });
}

async function teardownAuthorize(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (!s.order.precheckCompletedAt) throw new Error('预检未完成，无法进入拆检');
  await flow.tapText('进入拆检', { exact: false });
  await flow.waitRoute('pages/teardown/index', { timeout: 30000 });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.view && !current.loading ? current : null;
  }, { timeout: 45000, interval: 700, label: '拆检页加载' });
  await flow.assert(s.orderId === context.orderId, '拆检页归属本工单');

  let item = (s.items || []).find((row) => row.part === TEARDOWN_PART);
  if (!item) {
    await flow.tapText('手工登记', { exact: false });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.itemForm && current.itemForm.visible ? current : null;
    }, { timeout: 10000, label: '手工登记表单' });
    await flow.inputSelector('#teardown-item-part', TEARDOWN_PART);
    await flow.inputSelector('#teardown-item-reason', TEARDOWN_REASON);
    await flow.inputSelector('#teardown-item-target', TEARDOWN_TARGET);
    await flow.inputSelector('input[data-field="sourceItemName"]', TEARDOWN_SOURCE_ITEM);
    await flow.tapText('保存到清单', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return !current.savingItems && (current.items || []).some((row) => row.part === TEARDOWN_PART)
        ? current : null;
    }, { timeout: 30000, interval: 700, label: '拆检清单保存' });
    item = s.items.find((row) => row.part === TEARDOWN_PART);
    await flow.assert(!!item.id && item.inspectTarget === TEARDOWN_TARGET, '拆检部位已手工登记', {
      part: item.part, source: item.source, sourceItemName: item.sourceItemName
    });
    await flow.screenshot('204-teardown-item-saved');
  }

  s = await data(flow);
  let auth = (s.authorizations || []).find((row) => row.status === 'pending' || row.status === 'confirmed');
  if (!auth) {
    if (!(s.authRows || []).some((row) => row.part === TEARDOWN_PART && row.selected)) {
      throw new Error('拆检授权表单没有可勾选的拆检部位');
    }
    await flow.inputSelector('#teardown-auth-amount', AUTH_AMOUNT_YUAN);
    await flow.inputSelector('#teardown-auth-terms', FEE_TERMS);
    await flow.inputSelector('#teardown-auth-risks', RISKS);
    await flow.assert((await data(flow)).authForm.confirmChannel === 'pending', '授权渠道为车主小程序确认');
    await flow.tapText('发起授权', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return !current.authorizing && (current.authorizations || []).some((row) => row.status === 'pending')
        ? current : null;
    }, { timeout: 45000, interval: 700, label: '发起拆检授权' });
    auth = s.authorizations.find((row) => row.status === 'pending');
    await flow.assert(auth.amount === AUTH_AMOUNT_CENTS && auth.feeTerms === FEE_TERMS && auth.status === 'pending',
      '拆检授权金额、条款与待确认状态', { amount: auth.amount, feeTerms: auth.feeTerms, status: auth.status });
    const authPartNames = (auth.parts || []).map((row) => (typeof row === 'string' ? row : (row && row.part) || ''));
    await flow.assert(authPartNames.some((name) => name === TEARDOWN_PART), '授权范围包含登记部位', {
      parts: auth.parts
    });
    await flow.assert(!(s.items.find((row) => row.part === TEARDOWN_PART) || {}).recordable
      || auth.status === 'confirmed', '车主未确认前不可录拆检结果', {
      recordable: (s.items.find((row) => row.part === TEARDOWN_PART) || {}).recordable
    });
    await flow.screenshot('205-teardown-auth-pending');
  }
  await flow.assert(auth.amount === AUTH_AMOUNT_CENTS && auth.feeTerms === FEE_TERMS, '授权记录字段与登记一致');

  if (auth.status === 'pending') {
    const linkButton = await (await flow.page()).$(`.teardown-item .btn--secondary[data-id="${auth.id}"]`);
    if (!linkButton) throw new Error('找不到发送车主确认链接按钮');
    await flow.tapSelector(`.teardown-item .btn--secondary[data-id="${auth.id}"]`, { timeout: 10000 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.sharePath && current.sharePath.startsWith('/pages/owner/package/index?token=') ? current : null;
    }, { timeout: 30000, interval: 600, label: '车主 package 确认链接' });
    saveContext({ packageOwnerPath: s.sharePath, authorizationId: auth.id, stage: 'package-link' });
    flow.log('package-owner-link-created', { path: s.sharePath, authorizationId: auth.id });
  } else if (!context.packageOwnerPath) {
    throw new Error('授权已确认但缺少 package 确认路径，无法继续车主页验证');
  }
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
  await flow.assert(auth.amount === AUTH_AMOUNT_CENTS && auth.feeTerms === FEE_TERMS,
    '车主看到授权金额与条款', { amount: auth.amount, feeTerms: auth.feeTerms });
  await flow.assert((s.detail.items || []).some((row) => row.part === TEARDOWN_PART),
    '车主看到拆检部位', { parts: (s.detail.items || []).map((row) => row.part) });
  if (auth.status === 'confirmed') {
    flow.log('package-already-confirmed', { confirmedAt: auth.confirmedAt });
    saveContext({ stage: 'package-confirmed', packageConfirmedAt: auth.confirmedAt || '' });
    return;
  }
  await flow.assert(s.detail.canConfirm === true, '车主端可确认拆检');
  await flow.tapSelector('#owner-package-agree', { timeout: 10000 });
  await flow.waitFor(async () => (await data(flow)).agreed === true, { timeout: 10000, label: '勾选同意拆检' });
  await flow.screenshot('206-owner-package-agree');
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
  await flow.screenshot('207-owner-package-confirmed');
  saveContext({ stage: 'package-confirmed', packageConfirmedAt: s.detail.authorization.confirmedAt || '' });
}

async function teardownResultsAndReport(flow, context) {
  let s = await reload(flow, 'pages/teardown/index', context.orderId,
    (x) => x.view && !x.loading && (x.recordRows || []).length > 0);
  let row = s.recordRows.find((entry) => entry.part === TEARDOWN_PART);
  if (!row) throw new Error('拆检结果区找不到已授权部位');
  const viewItem = () => (s.view.items || []).find((entry) => entry.part === TEARDOWN_PART) || {};
  if ((viewItem().result || '') !== 'abnormal') {
    await flow.tapSelector('.teardown-result[data-index="0"][data-result="abnormal"]', { timeout: 10000 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.recordRows[0] && current.recordRows[0].draftResult === 'abnormal' ? current : null;
    }, { timeout: 10000, label: '选择拆检结果异常' });
    await flow.inputSelector('#teardown-finding-0', TEARDOWN_FINDING);
    s = await data(flow);
    row = s.recordRows[0];
    await flow.assert(row.draftResult === 'abnormal' && row.draftFinding === TEARDOWN_FINDING,
      '拆检异常描述写入表单', { draftResult: row.draftResult });
    const hasDraftPhoto = (row.draftPhotos || []).length > 0;
    try {
      if (!hasDraftPhoto) {
        await flow.useTestImage(PRECHECK_IMAGE);
        await flow.tapSelector('#teardown-photo-0 .teardown-photo-add[data-index="0"]', { timeout: 10000 });
        await flow.waitFor(async () => {
          const current = await data(flow);
          const next = (current.recordRows || [])[0] || {};
          return (next.draftPhotos || []).length >= 1 && !next.uploading ? current : null;
        }, { timeout: 60000, interval: 1000, label: '拆检现场照片上传' });
      }
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
    await flow.screenshot('208-teardown-result-filled');
    await flow.tapText('保存拆检结果', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      const saved = (current.view.items || []).find((entry) => entry.part === TEARDOWN_PART) || {};
      return !current.savingResults && saved.result === 'abnormal' && saved.finding === TEARDOWN_FINDING
        && (saved.photos || []).length >= 1 ? current : null;
    }, { timeout: 45000, interval: 800, label: '保存拆检结果' });
  }
  s = await data(flow);
  let saved = (s.view.items || []).find((entry) => entry.part === TEARDOWN_PART) || {};
  await flow.assert(saved.result === 'abnormal' && saved.finding === TEARDOWN_FINDING
    && (saved.photos || []).some((photo) => photo.url), '拆检结果与照片已保存', {
    result: saved.result, photos: (saved.photos || []).length, finding: saved.finding
  });
  await flow.screenshot('209-teardown-result-saved');

  if (!s.latestReport) {
    await flow.tapText('发布拆检报告', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.latestReport && current.latestReport.version >= 1 && !current.publishing ? current : null;
    }, { timeout: 45000, interval: 800, label: '发布拆检报告' });
    await flow.assert(s.latestReport.summary && s.latestReport.summary.abnormal >= 1,
      '拆检报告汇总包含异常项', { summary: s.latestReport.summary });
    await flow.screenshot('210-teardown-report-published');
  } else {
    await flow.assert(s.latestReport.summary && s.latestReport.summary.abnormal >= 1, '拆检报告已存在且含异常项');
  }
  s = await data(flow);
  if (!s.sharePath || !s.sharePath.startsWith('/pages/owner/teardown/index?token=')) {
    await flow.tapText('发送给车主', { exact: true });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.sharePath && current.sharePath.startsWith('/pages/owner/teardown/index?token=') ? current : null;
    }, { timeout: 30000, interval: 600, label: '生成拆检报告分享路径' });
  }
  saveContext({
    teardownReportPath: s.sharePath,
    teardownReportVersion: s.latestReport.version,
    stage: 'teardown-report-published'
  });
  const close = await (await flow.page()).$('.closeShare');
  if (close) await close.tap();
  await sleep(300);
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
    && String(inspection.feeTerms || '').trim() === FEE_TERMS,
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

async function createQuote(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.mainQuote && ['sent', 'confirmed'].includes(s.order.mainQuote.status)) {
    if (!context.quoteOwnerPath) throw new Error('报价已发出但缺少车主报价路径');
    const sentLines = await assertIssuedMainQuote(flow, context, s.order.mainQuote, '手工报价（已发出回读）');
    flow.log('quote-issued-summary', {
      quoteId: s.order.mainQuote.id, status: s.order.mainQuote.status,
      total: s.order.mainQuote.total, lines: sentLines
    });
    flow.log('quote-already-sent', { status: s.order.mainQuote.status });
    return;
  }
  await flow.tapText('新建报价', { exact: true });
  await flow.waitRoute('pages/quote/edit/index', { timeout: 30000 });
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    return current.order && Array.isArray(current.lines) && !current.linesPreparing
      && !current.draftLoading && current.canWrite !== false ? current : null;
  }, { timeout: 90000, interval: 700, label: '报价页加载' });

  let lines = s.lines || [];
  while (lines.length) {
    const index = lines.length - 1;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await tapReliable(flow, `.line__remove[data-index="${index}"]`, { timeout: 10000 });
      const current = await data(flow);
      if ((current.lines || []).length <= index) break;
      flow.log('line-remove-retry', { index, attempt, count: (current.lines || []).length });
      await sleep(700);
    }
    s = await data(flow);
    if ((s.lines || []).length > index) {
      throw new Error(`移除第 ${index + 1} 条报价行未生效`);
    }
    lines = s.lines || [];
  }
  await tapReliable(flow, '.add-line', { timeout: 10000, after: 800 });
  await flow.waitFor(async () => (await data(flow)).lines.length === 1, { timeout: 10000, label: '新增报价行' });
  await flow.inputSelector(`.line [data-index="0"][data-field="name"]`, REPAIR_NAME);
  await flow.inputSelector(`.line [data-index="0"][data-field="qty"]`, '1');
  await flow.inputSelector(`.line [data-index="0"][data-field="price"]`, REPAIR_PRICE_YUAN);
  await flow.inputSelector(`.line [data-index="0"][data-field="note"]`, REPAIR_NOTE);
  if ((await data(flow)).lines[0].supplyType !== 'service') {
    await tapReliable(flow, '.supply-option[data-index="0"][data-value="service"]', { timeout: 10000, after: 700 });
    await flow.waitFor(async () => {
      const current = await data(flow);
      return current.lines[0] && current.lines[0].supplyType === 'service' ? current : null;
    }, { timeout: 10000, label: '选择纯工时' });
  }
  s = await data(flow);
  await flow.assert(s.lines[0].name === REPAIR_NAME && Number(s.lines[0].price) === REPAIR_PRICE_CENTS
    && s.lines[0].note === REPAIR_NOTE && s.lines[0].supplyType === 'service', '维修报价行字段写入', {
    name: s.lines[0].name, price: s.lines[0].price, supplyType: s.lines[0].supplyType
  });

  if (s.detectionEnabled !== true) {
    let toggleSelector = '';
    for (const candidate of ['.detection-fee__main switch', '.detection-fee__main .switch', '.detection-fee__switch']) {
      if (await (await flow.page()).$(candidate)) { toggleSelector = candidate; break; }
    }
    if (!toggleSelector) throw new Error('找不到深度诊断/拆检费开关');
    await tapReliable(flow, toggleSelector, { timeout: 10000, after: 900 });
    s = await flow.waitFor(async () => {
      const current = await data(flow);
      return current.detectionEnabled === true ? current : null;
    }, { timeout: 15000, interval: 500, label: '打开深度诊断/拆检费' });
  }
  s = await data(flow);
  const confirmedAuth = (s.authorizations || []).find((row) => row.status === 'confirmed');
  await flow.assert(!!confirmedAuth, '报价页读取到已确认拆检授权');
  await flow.assert(s.selectedAuthorizationId === confirmedAuth.id, '检测费自动关联已确认授权', {
    selectedAuthorizationId: s.selectedAuthorizationId, authId: confirmedAuth.id
  });
  await flow.assert(Number(s.detectionPrice) === AUTH_AMOUNT_CENTS && s.detectionPriceText === '200.00',
    '检测费金额来自授权', { detectionPrice: s.detectionPrice, text: s.detectionPriceText });
  await flow.assert(s.lockedAuthorizationTerms === FEE_TERMS, '检测费条款锁定为授权原文', {
    lockedAuthorizationTerms: s.lockedAuthorizationTerms
  });
  await flow.screenshot('211-quote-detection-bound');

  await flow.mp.pageScrollTo(10000);
  await sleep(1000);
  await tapDirect(flow, '.quote-submit');
  s = await flow.waitFor(async () => {
    const current = await data(flow);
    if (current.formErrorVisible && !current.submitting) return current;
    return current.quoteOwnerLink && current.quoteOwnerLink.path && !current.submitting ? current : null;
  }, { timeout: 60000, interval: 800, label: '提交报价' });
  if (s.formErrorVisible) {
    throw new Error(`报价提交校验失败：${JSON.stringify(s.formErrors)}`);
  }
  const quoteOwnerPath = s.sharePath || s.quoteOwnerLink.path;
  await flow.assert(!!quoteOwnerPath && quoteOwnerPath.includes('quote'), '报价已发出并生成车主路径', {
    quoteOwnerPath, quoteId: s.quoteOwnerLink.quoteId
  });
  await flow.screenshot('212-quote-issued');
  saveContext({ quoteOwnerPath, quoteId: s.quoteOwnerLink.quoteId || '', stage: 'quote-sent' });
  s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  const issuedLines = await assertIssuedMainQuote(flow, context, s.order.mainQuote || {}, '手工报价');
  flow.log('quote-issued-summary', {
    quoteId: (s.order.mainQuote || {}).id, status: (s.order.mainQuote || {}).status,
    total: (s.order.mainQuote || {}).total, lines: issuedLines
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
  const inspection = s.lines.find((line) => line.kind === 'inspection');
  await flow.assert(!!inspection && inspection.name === '深度诊断/拆检费'
    && Number(inspection.price) === AUTH_AMOUNT_CENTS && Number(inspection.amount) === AUTH_AMOUNT_CENTS
    && Number(inspection.qty) === 1 && inspection.preauthorized === true
    && inspection.feeTerms === FEE_TERMS, '车主端检测费行展示已事前确认与授权原文', {
    name: inspection && inspection.name, price: inspection && inspection.price,
    amount: inspection && inspection.amount, qty: inspection && inspection.qty,
    preauthorized: inspection && inspection.preauthorized, feeTerms: inspection && inspection.feeTerms
  });
  const repair = s.lines.find((line) => line.kind !== 'inspection');
  await flow.assert(!!repair && repair.name === REPAIR_NAME && Number(repair.price) === REPAIR_PRICE_CENTS
    && Number(repair.amount) === REPAIR_PRICE_CENTS && Number(repair.qty) === 1
    && repair.supplyType === 'service', '车主端维修行金额与数量正确', {
    name: repair && repair.name, price: repair && repair.price,
    amount: repair && repair.amount, qty: repair && repair.qty, supplyType: repair && repair.supplyType
  });
  await flow.assert(s.lines.length === 2 && (s.lines.filter((line) => line.kind === 'inspection').length === 1)
    && Number(s.detail.quote.total) === EXPECTED_TOTAL_CENTS, '车主端报价合计 350 元且仅一条检测费', {
    lineCount: s.lines.length, total: s.detail.quote.total
  });
  const teardownReport = s.teardownReport;
  await flow.assert(!!teardownReport && (teardownReport.findings || []).some((finding) =>
    finding.part === TEARDOWN_PART && finding.finding === TEARDOWN_FINDING
    && (finding.photos || []).some((photo) => photo.url)), '车主端报价页带出拆检报告异常与照片', {
    findings: ((teardownReport && teardownReport.findings) || []).map((f) => ({
      part: f.part, photos: (f.photos || []).length
    }))
  });
  if (s.detail.quote.status === 'confirmed') {
    flow.log('owner-quote-already-confirmed', { total: s.detail.quote.total });
    saveContext({ stage: 'quote-confirmed', quoteTotalCents: EXPECTED_TOTAL_CENTS });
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
  await flow.screenshot('213-owner-quote-agreed');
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
  await flow.assert(s.detail.quote.status === 'confirmed'
    && Number(s.detail.quote.total) === EXPECTED_TOTAL_CENTS, '车主已确认报价且合计 350 元', {
    status: s.detail.quote.status, total: s.detail.quote.total
  });
  await flow.screenshot('214-owner-quote-confirmed');
  saveContext({ stage: 'quote-confirmed', quoteTotalCents: EXPECTED_TOTAL_CENTS });
}

async function startRepairAndWork(flow, context) {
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
    await sleep(900);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      let current = await data(flow);
      if (current.order.workflowStatus !== 'assignment_pending' && current.order.assignedToId) break;
      if (!current.showAssignment) {
        await tapWorkflowAction(flow, 'assign');
        await flow.waitFor(async () => (await data(flow)).showAssignment, { timeout: 10000, label: '派工弹层' });
        await sleep(900);
      }
      const option = await (await flow.page()).$(`.employee-option[data-id="${employee.id}"]`);
      if (!option) throw new Error('派工弹层找不到可选施工人员');
      await option.tap();
      await sleep(1200);
      current = await data(flow);
      if (current.order.workflowStatus !== 'assignment_pending' && current.order.assignedToId) break;
      flow.log('assign-retry', { attempt, showAssignment: current.showAssignment, status: current.order.workflowStatus });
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
  for (let index = 0; index < itemCount; index += 1) {
    let item = (await data(flow)).items[index];
    if (!item) continue;
    if (item.completedAt) {
      flow.log('work-item-already-completed', { index, name: item.name });
      continue;
    }
    if (!item.note || hasNotePlaceholder(item.note)) {
      await flow.inputSelector(`.work-note[data-index="${index}"]`, index === 0
        ? REPAIR_NOTE
        : `E2E：${item.name || '施工项目'}已按报价完成，完工后复测正常。`);
    }
    item = (await data(flow)).items[index];
    const finishGroup = (item.groups || []).find((group) => group.kind === 'finish');
    if (finishGroup && !finishGroup.photos.length) {
      try {
        await flow.useTestImage(WORK_IMAGE);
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
      await flow.tapText('处理后恢复，未鉴定故障件', { exact: true, timeout: 10000 });
    }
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
    await flow.screenshot(`215-work-item-${index + 1}-completed`);
  }
  await flow.restoreChooseMedia().catch(() => {});
  s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'pending' && s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'complete');
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'pending',
      { timeout: 60000, label: '提交质检' });
  }
  saveContext({ stage: 'quality-pending' });
}

async function qualityAndCompletion(flow, context) {
  let s = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
  if (s.order.qualityStatus !== 'passed') {
    await tapWorkflowAction(flow, 'quality');
    await flow.waitFor(async () => (await data(flow)).showQuality, { timeout: 15000, label: '质检面板' });
    const qualityState = await data(flow);
    if (qualityState.qualityLegacyMode) throw new Error('质检页未按项目带出核验项');
    const projectChecks = qualityState.qualityProjectChecks || [];
    await flow.assert(projectChecks.length >= 1, '质检按项目列出核验项', {
      projects: projectChecks.map((item) => item.name)
    });
    for (let index = 0; index < projectChecks.length; index += 1) {
      const latest = await data(flow);
      const item = (latest.qualityProjectChecks || [])[index];
      if (item && item.result !== 'passed') {
        await flow.tapSelector(`#quality-project-${index} .choice[data-value="passed"]`, { timeout: 10000 });
      }
      await flow.waitFor(async () => {
        const now = await data(flow);
        const after = (now.qualityProjectChecks || [])[index];
        return !!after && after.result === 'passed';
      }, { timeout: 10000, label: `质检项 ${index + 1} 结果正常` });
    }
    try {
      await flow.useTestImage(QUALITY_IMAGE);
      await flow.tapSelector('.quality-add-photo', { timeout: 10000 });
      await flow.waitFor(async () => qualityPhotosOf(await data(flow)).some((photo) =>
        photo.url && !photo.uploading && !photo.uploadError), { timeout: 60000, label: '质检照片上传' });
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
    await flow.tapSelector('.quality-step-nav__item[data-step="note"]', { timeout: 10000 });
    await sleep(400);
    await flow.inputSelector('.quality-input', '施工项目已逐项复验，施工部位无松动、无渗漏，完工照片齐全');
    await flow.screenshot('216-quality-filled');
    const qualityPage = await flow.page();
    const qualitySheet = await qualityPage.$('.quality-sheet');
    const qualitySubmit = qualitySheet ? await qualitySheet.$('.btn--block') : null;
    if (!qualitySubmit) throw new Error('找不到质检弹层提交按钮');
    await qualitySubmit.tap();
    await flow.waitFor(async () => (await data(flow)).order.qualityStatus === 'passed' && !(await data(flow)).showQuality,
      { timeout: 60000, label: '质检通过' });
  }
  await flow.assert((await data(flow)).order.qualityStatus === 'passed', '质检已通过');

  s = await reload(flow, 'pages/completion/index', context.orderId, (x) => x.order && !x.loading);
  if (!s.declared) {
    const projectCount = (s.projectChecks || []).length;
    if (s.checkMode !== 'projects' || projectCount < 1) {
      throw new Error(`竣工页未按施工项目带出核验项：${JSON.stringify({ mode: s.checkMode, count: projectCount })}`);
    }
    const brake = (s.projectChecks || []).find((project) =>
      project.name === REPAIR_NAME || /制动|刹车/.test(String(project.methodLabel || '')));
    if (!brake || !/制动|刹车/.test(String(brake.methodLabel || ''))) {
      throw new Error(`维修项目未匹配制动核验方法：${JSON.stringify((s.projectChecks || []).map((p) => ({
        name: p.name, method: p.methodLabel
      })))}`);
    }
    flow.log('completion-projects-carried', {
      count: projectCount,
      checks: (s.projectChecks || []).map((p) => `${p.name}/${p.methodLabel}/${p.fromQuality ? '带出质检结论' : '待勾选'}`)
    });
    for (const project of (await data(flow)).projectChecks || []) {
      if (!project.checked) await flow.tapSelector(`#completion-project-${project.quoteLineId}`);
    }
    s = await data(flow);
    const cleaning = (s.checks || []).find((check) => check.key === 'cleaning');
    if (!cleaning || !cleaning.checked) await flow.tapSelector('#completion-cleaning');
    s = await data(flow);
    const roadReady = s.roadTestChecked && String(s.roadTestDistance || '').trim()
      && String(s.roadTestResult || '').trim();
    if (!roadReady) await flow.tapSelector('#completion-no-road-test');
    s = await data(flow);
    if (!roadReady && String(s.roadTestDistance) !== '0') {
      throw new Error(`未路试开关未自动填里程 0：${s.roadTestDistance}`);
    }
    if (!String(s.roadTestResult || '').trim()) throw new Error('路试结论为空');
    await flow.tapSelector('.cert-mode[data-value="no"]');
    s = await data(flow);
    if (!String(s.certificateNote || '').trim()) {
      await flow.inputSelector('textarea[data-field="certificateNote"]', CERT_NOTE);
    }
    await flow.screenshot('217-completion-filled');
    await flow.tapText('确认并留档', { exact: true });
    await flow.waitFor(async () => (await data(flow)).declared, { timeout: 60000, label: '按项目竣工核验' });
  }
  saveContext({ stage: 'completion-declared' });
}

async function settleAndHandover(flow, context) {
  let s = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
  if (!(s.order.settlement && s.order.settlement.status === 'settled')) {
    if (s.settlementBlocked) throw new Error('竣工后结算仍被阻断');
    await flow.assert(Number(s.quoteTotal) === EXPECTED_TOTAL_CENTS, '结算报价合计包含检测费与维修费', {
      quoteTotal: s.quoteTotal, expected: EXPECTED_TOTAL_CENTS
    });
    const currentDueYuan = Math.round(Number(s.due) || 0) / 100;
    await flow.assert(Number(s.due) === EXPECTED_TOTAL_CENTS, '应收等于报价合计', {
      due: s.due, quoteTotal: s.quoteTotal
    });
    await flow.inputSelector('input[data-field="paidText"]', String(currentDueYuan));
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
      const verified = await reload(flow, 'pages/settlement/index', context.orderId, (x) => x.order);
      if (!(verified.order.settlement && verified.order.settlement.status === 'settled')) {
        const httpLog = await flow.mp.evaluate(() => wx.__e2eHttp || []).catch(() => []);
        throw new Error(`结算未成功：${JSON.stringify({ httpLog, submitting: verified.submitting, formErrors: verified.formErrors })}`);
      }
      s = verified;
    }
    await flow.assert(s.order.settlement.status === 'settled', '结算已完成');
    await flow.screenshot('218-settlement-settled');
  }
  s = await data(flow);
  await flow.assert(Number(s.order.settlement.paid) === EXPECTED_TOTAL_CENTS
    && s.order.settlement.paymentMethod === 'cash', '结算已按 350 元现金模拟收款', {
    paid: s.order.settlement.paid, method: s.order.settlement.paymentMethod
  });
  saveContext({ stage: 'settled' });

  s = await reload(flow, 'pages/handover/index', context.orderId, (x) => x.order && x.formUnlocked);
  if (s.delivered) {
    saveContext({ stage: 'delivered', caseId: s.caseId || (s.order && s.order.caseDraftId) || '' });
    return;
  }
  await flow.inputSelector('input[data-field="finalMileage"]', '32696');
  await flow.inputSelector('input[data-field="fuelLevel"]', '半箱油');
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
  for (const [selector, field] of [
    ['#handover-pending-confirm', 'pendingConfirmed'],
    ['#handover-settled', 'settled'],
    ['#handover-owner-confirm', 'ownerConfirmed']
  ]) {
    const current = await data(flow);
    if (current[field]) continue;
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
    try {
      await flow.useTestImage(DELIVERY_IMAGE);
      const adds = await (await flow.page()).$$('.handover-add-photo');
      await adds[0].tap();
      await flow.waitFor(async () => (await data(flow)).photos.some((photo) =>
        photo.evidenceKind === 'delivery' && photo.url && !photo.uploading && !photo.uploadError),
      { timeout: 60000, label: '交车照片上传' });
    } finally {
      await flow.restoreChooseMedia().catch(() => {});
    }
  }

  s = await data(flow);
  if (s.activeGroup !== 'report') {
    const heads = await (await flow.page()).$$('.handover-group__head');
    for (const head of heads) {
      if ((await head.text()).includes('交车报告与质保')) { await head.tap(); break; }
    }
    await sleep(500);
  }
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
  await flow.screenshot('219-handover-filled');
  await flow.tapText('复核并确认交车', { exact: true });
  await flow.waitFor(async () => (await data(flow)).showSubmitConfirm, { timeout: 20000, label: '交车复核' });
  await flow.tapText('确认无误，完成交车', { exact: true });
  s = await flow.waitFor(async () => (await data(flow)).delivered, { timeout: 90000, label: '交车完成' });
  const latest = await data(flow);
  const order = latest.order || {};
  const caseId = s.caseId || order.caseDraftId || '';
  await flow.assert(!!caseId, '交车后生成案例草稿', { caseId });
  await flow.screenshot('220-handover-delivered');
  saveContext({ stage: 'delivered', caseId });
}

async function main() {
  const flow = await RealFlow.connect();
  let context = loadContext();
  try {
    flow.log('test-start', { runId: process.env.TEST_RUN_ID || 'manual-teardown', evidenceDir: EVIDENCE_DIR });
    context = await createOrder(flow, context);
    await fillIntakeAndDraft(flow, context);
    await inspectPrecheck(flow, context);
    await publishPrecheckReport(flow, context);
    await teardownAuthorize(flow, context);
    context = loadContext();
    await ownerConfirmPackage(flow, context);
    await teardownResultsAndReport(flow, context);
    await createQuote(flow, context);
    context = loadContext();
    await ownerConfirmQuote(flow, context);
    await startRepairAndWork(flow, context);
    await qualityAndCompletion(flow, context);
    await settleAndHandover(flow, context);
    context = loadContext();
    const detail = await reload(flow, 'pages/order/detail/index', context.orderId, (x) => x.order && x.workflowActions);
    await flow.assert(detail.order.deliveredAt, '工单已交车', { deliveredAt: detail.order.deliveredAt });
    await flow.assert(detail.order.settlement && detail.order.settlement.status === 'settled', '工单已结算');
    await flow.assert(Number(detail.order.settlement.paid) === EXPECTED_TOTAL_CENTS,
      '工单结算实收 350 元', { paid: detail.order.settlement.paid });
    await flow.assert(detail.order.mainQuote && detail.order.mainQuote.status === 'confirmed',
      '主报价已车主确认', { status: detail.order.mainQuote && detail.order.mainQuote.status });
    flow.log('test-complete', { orderId: context.orderId, caseId: context.caseId, stage: context.stage });
    await flow.saveReport({ result: 'passed', context });
    console.log('[DONE]', JSON.stringify({ orderId: context.orderId, caseId: context.caseId, evidenceDir: EVIDENCE_DIR }));
  } catch (error) {
    flow.log('test-failed', { message: error.message, stack: error.stack && error.stack.split('\n').slice(0, 6).join(' | ') });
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
        context: loadContext()
      });
    } catch (inner) { flow.log('failure-state-unavailable', { message: inner.message }); }
    await flow.saveReport({ result: 'failed', context: loadContext(), error: error.message }).catch(() => {});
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
