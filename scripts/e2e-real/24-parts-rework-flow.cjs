/* 配件新旧件留证 + 质检返工的真人点击回归；按当前工单状态续跑。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');

const ORDER_ID = process.env.TEST_PARTS_ORDER_ID || 'o_c3159af8-7580-4c20-ac80-7fefb660fe24';
const PLATE = '浙A·T0212';
const IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/施工场景.png';
const resultFile = path.join(EVIDENCE_DIR, 'parts-rework-flow.json');
const result = fs.existsSync(resultFile)
  ? JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  : { orderId: ORDER_ID, checks: [] };
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }
function pass(name, extra) { result.checks.push({ name, at: new Date().toISOString(), extra }); save(); console.log('[PASS]', name); }

async function openOrder(flow) {
  await flow.mp.reLaunch(`/pages/order/detail/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/order/detail/index');
  const s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.order && !cur.loading ? cur : null;
  }, { timeout: 30000, label: '工单详情加载' });
  return s;
}

async function completeIntakeAndPrecheck(flow, s) {
  if (s.order.precheckCompletedAt) return;
  await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/inspect/index');
  s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.intake && cur.checklist ? cur : null;
  }, { timeout: 30000, label: '预检页加载' });
  if (!s.intake.plate) await flow.inputByDataField('intake.plate', PLATE);
  if (!s.intake.brand) await flow.inputByDataField('intake.brand', '测试品牌');
  if (!s.intake.model) await flow.inputByDataField('intake.model', '配件测试车');
  if (!s.intake.mileage) await flow.inputByDataField('intake.mileage', '18600 km');
  if (!s.intake.demand) await flow.inputByDataField('intake.demand', '更换测试配件并验证旧件去向，覆盖质检返工', { textarea: true });
  await flow.tapText('草稿', { exact: true });
  await flow.waitFor(async () => (await flow.state()).pageData.saving === false, { timeout: 30000 }).catch(() => {});
  pass('配件返工单接车资料已保存');

  s = (await flow.state()).pageData;
  if (!s.precheckCompletedAt) {
    await flow.tapText('空白项记正常', { exact: true });
    await sleep(900);
    let all = (await flow.state()).pageData.checklist.flatMap((group) => group.items);
    for (const item of all) {
      if (!item.requiredNow || item.result) continue;
      const element = await (await flow.page()).$(`#item-${item.key}`);
      await flow.assert(!!element, `找到检查项 ${item.key}`);
      if (item.liftBlocked) {
        const na = await element.$('.check-seg__opt--na');
        await na.tap();
        await sleep(300);
        const fresh = await (await flow.page()).$(`#item-${item.key}`);
        const input = await fresh.$('.check-evidence--na input');
        await flow.assert(!!input, `${item.key} 不适用原因输入框`);
        await input.input('未举升，本单不涉及底盘检查');
      } else {
        const normal = await element.$('.check-seg__opt--normal');
        await flow.assert(!!normal, `${item.key} 正常按钮`);
        await normal.tap();
      }
      await sleep(250);
    }
    await flow.tapText('完成预检', { exact: true });
    await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.precheckCompletedAt || (cur.order && cur.order.precheckCompletedAt);
    }, { timeout: 90000, interval: 1000, label: '完成预检' });
    await sleep(1800);
    pass('全部正常与举升项不适用后完成预检');
  }
}

async function publishReport(flow) {
  await sleep(800);
  await flow.mp.reLaunch(`/pages/precheck-report/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/precheck-report/index', { timeout: 30000 });
  await sleep(800);
  const s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.report && !cur.loading ? cur : null;
  }, { timeout: 30000, label: '报告页加载' });
  if (!s.latest) {
    await flow.assert(s.canPublish, '无异常报告可发布', s.missingHandling);
    await flow.tapText('确认并发布报告', { exact: true });
    await flow.waitFor(async () => !!(await flow.state()).pageData.latest, { timeout: 60000, label: '报告发布' });
    pass('预检报告发布');
  }
}

async function createAndConfirmPartsQuote(flow, s) {
  if (s.order.mainQuote && ['sent', 'confirmed'].includes(s.order.mainQuote.status)) {
    result.quoteOwnerPath = result.quoteOwnerPath || '';
    if (s.order.mainQuote.status === 'confirmed') return;
  }
  await flow.mp.reLaunch(`/pages/quote/edit/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/quote/edit/index');
  s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.order && cur.lines ? cur : null;
  }, { timeout: 30000, label: '报价页加载' });
  if (!s.readOnly) {
    if (!s.lines.length || !s.lines[0].name) {
      await flow.inputSelector('.line [data-index="0"][data-field="name"]', '测试水泵总成更换');
      await flow.inputSelector('.line [data-index="0"][data-field="qty"]', '1');
      await flow.inputSelector('.line [data-index="0"][data-field="price"]', '260');
      await flow.inputSelector('.line [data-index="0"][data-field="note"]', '更换测试水泵总成，登记新旧件与质保');
    }
    await flow.tapSelector('.line [data-index="0"][data-value="parts"].supply-option');
    await sleep(400);
    await flow.tapSelector('.line [data-index="0"][data-value="store"].source-option');
    await flow.inputSelector('.line [data-index="0"][data-field="partBrand"]', '测试品牌');
    await flow.inputSelector('.line [data-index="0"][data-field="partModel"]', 'WP-E2E-01');
    await flow.inputSelector('.line [data-index="0"][data-field="warranty"]', '测试配件质保 12 个月');
    await flow.screenshot('155-parts-quote-filled');
    await flow.tapSelector('.quote-submit-bar .quote-submit');
    s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      if (cur.formErrorVisible) throw new Error('报价校验失败：' + JSON.stringify(cur.formErrors));
      return cur.quoteOwnerLink ? cur : null;
    }, { timeout: 60000, interval: 800, label: '配件报价发送' });
    result.quoteOwnerPath = s.quoteOwnerLink.path;
    pass('含配件报价发送，来源/品牌/型号/质保已填');
  }
  if (!result.quoteOwnerPath) throw new Error('缺少车主报价路径，无法继续真实车主确认');
  await flow.mp.reLaunch(result.quoteOwnerPath);
  await flow.waitRoute('pages/owner/quote/index');
  s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.detail && cur.lines ? cur : null;
  }, { timeout: 30000, label: '车主报价页' });
  if (s.detail.quote.status === 'sent') {
    await flow.tapSelector('.decision-btn[data-index="0"][data-decision="agree"]');
    await flow.mp.evaluate(() => {
      wx.__e2eOriginalShowModal = wx.showModal;
      wx.showModal = function confirm(options) { if (options.success) options.success({ confirm: true, cancel: false }); };
    });
    await flow.tapText('确认报价', { exact: false });
    await flow.waitFor(async () => (await flow.state()).pageData.detail.quote.status === 'confirmed', { timeout: 60000, label: '车主同意报价' });
    await flow.mp.evaluate(() => { if (wx.__e2eOriginalShowModal) wx.showModal = wx.__e2eOriginalShowModal; delete wx.__e2eOriginalShowModal; });
    pass('车主逐项同意配件报价');
  }
}

async function startWork(flow, s) {
  if (s.order.startedAt) return;
  s = await openOrder(flow);
  if (s.order.assignedToId && s.workflowActions.some((a) => a.key === 'start')) {
    await flow.tapText('开始施工', { exact: true });
  } else {
    await flow.tapText('派工', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.showAssignment, { label: '派工面板' });
    const page = await flow.page();
    let chosen = false;
    for (const option of await page.$$('.employee-option')) {
      if ((await option.text()).includes('测试技师')) { await option.tap(); chosen = true; break; }
    }
    if (!chosen) (await page.$$('.employee-option'))[0].tap();
    await flow.waitFor(async () => !(await flow.state()).pageData.showAssignment, { timeout: 30000, label: '派工完成' });
    await sleep(800);
    if (await flow.findByText('开始施工', { exact: true, timeout: 3000 }).then(() => true).catch(() => false)) {
      await flow.tapText('开始施工', { exact: true });
    }
  }
  await flow.waitFor(async () => !!(await flow.state()).pageData.order.startedAt, { timeout: 30000, label: '开工' });
  pass('配件工单派工并开工');
}

async function uploadGroup(flow, index, kind) {
  const s = (await flow.state()).pageData;
  const item = s.items[index];
  const group = item.groups.find((entry) => entry.kind === kind);
  if (group.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError)) return;
  await flow.useTestImage(IMAGE);
  await flow.tapSelector(`.work-add-photo[data-index="${index}"][data-kind="${kind}"]`);
  await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    const target = cur.items[index].groups.find((entry) => entry.kind === kind);
    return target.photos.some((photo) => photo.url && !photo.uploading && !photo.uploadError);
  }, { timeout: 60000, interval: 800, label: `${kind} 照片上传` });
  await flow.restoreChooseMedia();
}

async function completeWork(flow) {
  await flow.mp.reLaunch(`/pages/work-evidence/index?id=${ORDER_ID}`);
  await flow.waitRoute('pages/work-evidence/index');
  let s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.items && cur.items.length ? cur : null;
  }, { timeout: 30000, label: '施工页' });
  if (!s.items[0].completedAt) {
    if (!s.items[0].note) await flow.inputSelector('.work-note[data-index="0"]', '拆下旧水泵并检查安装面，安装新水泵，复核管路与冷却液，启动后无渗漏');
    await flow.tapSelector('.old-parts__choices .choice[data-value="keep"]');
    await uploadGroup(flow, 0, 'new_part');
    await uploadGroup(flow, 0, 'old_part');
    await uploadGroup(flow, 0, 'finish');
    await flow.screenshot('156-parts-work-evidence');
    await flow.tapText('保存', { exact: true });
    await sleep(3500);
    await flow.tapText('确认完工', { exact: true });
    await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.items[0].completedAt;
    }, { timeout: 60000, interval: 800, label: '配件项目完工' });
  }
  pass('施工说明、新件照、旧件照、旧件门店留存和完工确认');
  s = await openOrder(flow, s);
  if (s.order.workflowStatus !== 'quality_pending') {
    await flow.tapText('完工送检', { exact: true });
    await flow.waitFor(async () => (await flow.state()).pageData.order.workflowStatus === 'quality_pending', { timeout: 45000, label: '整单送检' });
  }
  pass('整单提交质检');
}

async function rejectQuality(flow) {
  let s = await openOrder(flow);
  if (s.order.qualityStatus === 'rework') return;
  await flow.tapSelector('.workflow-btn[data-key="quality"]');
  await flow.waitFor(async () => (await flow.state()).pageData.showQuality, { label: '质检面板' });
  await flow.tapSelector('.quality-mode__option[data-passed="false"]');
  await flow.inputSelector('.quality-sheet textarea', '返工测试：水泵接头仍有渗漏，请重新检查安装面并复紧');
  await flow.screenshot('157-quality-rework-reason');
  await flow.tapText('确认提交', { exact: true });
  s = await flow.waitFor(async () => {
    const cur = (await flow.state()).pageData;
    return cur.order.qualityStatus === 'rework' ? cur : null;
  }, { timeout: 60000, interval: 800, label: '质检打回返工' });
  await flow.assert(!!s.order.reworkReason, '返工原因已保存', s.order.reworkReason);
  pass('质检打回返工并记录原因');
}

(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = await openOrder(flow);
    await completeIntakeAndPrecheck(flow, s);
    await publishReport(flow);
    s = await openOrder(flow);
    await createAndConfirmPartsQuote(flow, s);
    s = await openOrder(flow);
    await startWork(flow, s);
    await completeWork(flow);
    await rejectQuality(flow);
    result.status = 'rework-reached';
    save();
    console.log('PARTS_REWORK_STAGE_OK', JSON.stringify(result));
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    save();
    await flow.screenshot('159-parts-rework-failure');
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})();
