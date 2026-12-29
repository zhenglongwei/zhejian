/* 预检完整流程：真实点击检查项、填写异常证据、上传照片后完成预检。 */
const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const { precheckChecklistStats } = require('../../constants/precheck-checklist');

const ORDER_ID = process.env.TEST_ORDER_ID || 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const EVIDENCE_IMAGE = 'C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/表面破损.jpeg';
const resultFile = path.join(EVIDENCE_DIR, 'inspect.json');
const previousResult = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
const result = Object.assign({ stage: 'inspect', orderId: ORDER_ID, checks: [], issues: [], startedAt: new Date().toISOString() }, previousResult || {});
result.checks = Array.isArray(result.checks) ? result.checks : [];
result.issues = Array.isArray(result.issues) ? result.issues : [];
function save() { fs.writeFileSync(resultFile, JSON.stringify(result, null, 2)); }

async function itemEl(flow, key) {
  const page = await flow.page();
  return page.$(`#item-${key}`);
}
async function scrollIntoView(flow, element) {
  try {
    const offset = await element.offset();
    if (offset && (offset.top > 500 || offset.top < 90)) {
      await flow.mp.pageScrollTo(Math.max(0, Math.round(offset.top - 260)));
      await sleep(600);
      return true;
    }
  } catch (error) { /* 位置读取失败时由调用方重新查找并尝试 */ }
  return false;
}
async function tapFresh(flow, key, selector) {
  let item = await itemEl(flow, key);
  if (!item) throw new Error(`找不到检查项 ${key}`);
  let target = await item.$(selector);
  if (!target) throw new Error(`检查项 ${key} 找不到控件 ${selector}`);
  const scrolled = await scrollIntoView(flow, target);
  if (scrolled) {
    // 滚动会使旧元素坐标失效，必须重新获取。
    item = await itemEl(flow, key);
    target = await item.$(selector);
  }
  await target.tap();
  await sleep(400);
}
async function tapResult(flow, key, resultKey) {
  await tapFresh(flow, key, `.check-seg__opt--${resultKey}`);
}
async function state(flow) { return (await flow.state()).pageData; }

(async () => {
  const flow = await RealFlow.connect();
  try {
    let s = await flow.state();
    if (s.route !== 'pages/inspect/index' || (s.pageData.orderId && s.pageData.orderId !== ORDER_ID)) {
      await flow.mp.reLaunch(`/pages/inspect/index?id=${ORDER_ID}`);
      await flow.waitRoute('pages/inspect/index');
    }
    await flow.waitFor(async () => {
      const cur = await state(flow);
      return cur.checklist && cur.checklist.length && cur.intake;
    }, { timeout: 30000, label: '预检清单加载' });
    s = await state(flow);
    const quickStats = precheckChecklistStats('quick');
    await flow.assert(s.checklist.reduce((n, g) => n + g.items.length, 0) === quickStats.total, `清单共 ${quickStats.total} 项`);
    await flow.assert(s.progress.requiredTotal === quickStats.required, `快速模式必检 ${quickStats.required} 项`, s.progress);
    await flow.screenshot('50-inspect-overview');

    // 模式切换已验证过时，不重复切换；首次执行仍完整走一遍。
    if (!result.checks.includes('快速/完整模式切换')) {
      if (s.precheckMode !== 'quick') await flow.tapText('快速', { exact: true });
      await flow.tapText('完整', { exact: true });
      s = await flow.state().then(x => x.pageData);
      await flow.assert(s.precheckMode === 'full', '完整模式可切换');
      await flow.tapText('快速', { exact: true });
      result.checks.push('快速/完整模式切换');
    }

    const ABNORMAL_KEY = 'c_light_low_high';
    s = await state(flow);
    let abnormalItem = s.checklist.flatMap(g => g.items).find(x => x.key === ABNORMAL_KEY);
    if (!abnormalItem) throw new Error('找不到远近光检查项');

    if (abnormalItem.result !== 'abnormal' || abnormalItem.locked) {
      await tapResult(flow, ABNORMAL_KEY, 'abnormal');
      // 再点一次验证可撤销，然后重新选为异常。
      await tapResult(flow, ABNORMAL_KEY, 'abnormal');
      s = await state(flow);
      abnormalItem = s.checklist.flatMap(g => g.items).find(x => x.key === ABNORMAL_KEY);
      await flow.assert(!abnormalItem.result, '异常结果再次点击可撤销');
      await tapResult(flow, ABNORMAL_KEY, 'abnormal');
    }

    let item = await itemEl(flow, ABNORMAL_KEY);
    s = await state(flow);
    abnormalItem = s.checklist.flatMap(g => g.items).find(x => x.key === ABNORMAL_KEY);
    if (abnormalItem.handling !== 'now') {
      await tapFresh(flow, ABNORMAL_KEY, '.handling-opt[data-handling="now"]');
    }
    item = await itemEl(flow, ABNORMAL_KEY);
    const bodyInput = await item.$('.check-evidence__input');
    await bodyInput.input('左前大灯');
    const noteInput = await item.$('.check-evidence__textarea');
    await noteInput.input('近光亮度不足，灯罩轻微发黄；建议检查灯泡与供电后更换损坏部件');
    result.checks.push('异常项处理结论、部位、现象说明（含处理建议）填写');

    // 上传前先保存草稿，避免原生文件选择器导致小程序页面栈重置时丢失已填内容。
    await flow.tapText('草稿', { exact: true });
    await sleep(2500);
    result.checks.push('异常证据填写后保存草稿');

    // 若该异常项还没有照片，点击“拍证据”并等待桌面文件选择器完成上传。
    s = await state(flow);
    abnormalItem = s.checklist.flatMap(g => g.items).find(x => x.key === ABNORMAL_KEY);
    const usablePhotos = s.photos.filter(p => p.itemKey === ABNORMAL_KEY && p.url && !p.uploading && !p.uploadError);
    if (!usablePhotos.length) {
      // 只删本异常项中没有成功 URL 的失败/上传中占位图，不碰已成功证据。
      const failedPhotos = s.photos.filter(p => p.itemKey === ABNORMAL_KEY && !p.url);
      if (failedPhotos.length) {
        const page = await flow.page();
        const item = await page.$(`#item-${ABNORMAL_KEY}`);
        const dels = await item.$$('.inspect-photo__del');
        for (const del of dels) await del.tap().catch(() => {});
        await sleep(600);
      }
      await flow.useTestImage(EVIDENCE_IMAGE);
      await tapFresh(flow, ABNORMAL_KEY, '.evidence-add');
      await flow.waitFor(async () => {
        const cur = await state(flow);
        return cur.photos.some(p => p.itemKey === ABNORMAL_KEY && p.url && !p.uploading && !p.uploadError);
      }, { timeout: 60000, interval: 1000, label: '异常证据照片真实上传' });
      result.checks.push('异常项真实上传现场照片');
    } else {
      result.checks.push('异常项已有照片，复用');
    }
    await flow.screenshot('51-abnormal-evidence-complete');
    save();

    // 空白项记正常：不应覆盖异常，也不应替安全项/举升项做结论。
    s = await state(flow);
    const hadAbnormal = s.checklist.flatMap(g => g.items).find(x => x.key === ABNORMAL_KEY).result === 'abnormal';
    if (!result.checks.includes('空白项记正常保留异常与安全项')) {
      await flow.tapText('空白项记正常', { exact: true });
      await sleep(800);
      s = await state(flow);
      let all = s.checklist.flatMap(g => g.items);
      await flow.assert(all.find(x => x.key === ABNORMAL_KEY).result === 'abnormal', '一键正常不覆盖已有异常');
      const untouchedSafety = all.filter(x => x.safety && !x.liftBlocked && !x.result);
      await flow.assert(untouchedSafety.length > 0, '安全项仍需人工确认', untouchedSafety.map(x => x.key));
      result.checks.push('空白项记正常保留异常与安全项');
    }

    // 逐项处理剩余必检项：安全项点正常；举升项点不适用并填写原因。
    all = s.checklist.flatMap(g => g.items);
    for (const candidate of all) {
      if (!candidate.requiredNow) continue;
      if (candidate.result === 'na' && candidate.liftBlocked && !candidate.note) {
        const el = await itemEl(flow, candidate.key);
        const naInput = await el.$('.check-evidence--na input');
        if (!naInput) throw new Error(`${candidate.key} 找不到不适用原因输入框`);
        await naInput.input('当前未举升，无法检查底盘，后续举升后补充');
        continue;
      }
      if (candidate.result || !candidate.requiredNow) continue;
      if (candidate.liftBlocked) {
        await tapResult(flow, candidate.key, 'na');
        const el = await itemEl(flow, candidate.key);
        const naInput = await el.$('.check-evidence--na input');
        if (!naInput) throw new Error(`${candidate.key} 找不到不适用原因输入框`);
        await naInput.input('当前未举升，无法检查底盘，后续举升后补充');
      } else {
        await tapResult(flow, candidate.key, 'normal');
      }
    }
    await sleep(600);
    s = await state(flow);
    all = s.checklist.flatMap(g => g.items);
    const stillMissing = all.filter(x => x.requiredNow && !x.result);
    await flow.assert(stillMissing.length === 0, '所有当前必检项均有结果', stillMissing.map(x => x.key));
    const naMissing = all.filter(x => x.result === 'na' && !x.note);
    await flow.assert(naMissing.length === 0, '不适用项均填写原因', naMissing.map(x => x.key));
    result.checks.push('安全项与举升项逐项确认');
    await flow.screenshot('52-checklist-complete');
    save();

    await flow.tapText('完成预检', { exact: true });
    await flow.waitFor(async () => {
      const cur = await flow.state();
      return cur.route === 'pages/order/detail/index' || (cur.pageData.order && cur.pageData.order.precheckCompletedAt);
    }, { timeout: 90000, interval: 1000, label: '预检保存并返回工单' });
    await sleep(1200);
    s = await flow.state();
    result.finalRoute = s.route;
    result.status = 'passed';
    result.finishedAt = new Date().toISOString();
    save();
    await flow.screenshot('53-order-after-precheck');
    await flow.saveReport({ status: 'inspect-passed', result });
    console.log('INSPECT_DONE', JSON.stringify({ status: result.status, route: result.finalRoute, checks: result.checks }, null, 2));
  } catch (error) {
    result.status = 'failed';
    result.error = error && error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-inspect-failure');
    save();
    await flow.saveReport({ status: 'inspect-failed', result }).catch(() => {});
    console.error('INSPECT_FAILED', result.error);
    process.exitCode = 1;
  } finally {
    await flow.restoreChooseMedia();
    flow.disconnect();
  }
})();
