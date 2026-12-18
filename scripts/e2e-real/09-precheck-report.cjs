const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
const result = { stage: 'precheck-report', checks: [], issues: [] };
const file = path.join(EVIDENCE_DIR, 'precheck-report.json');
function save() { fs.writeFileSync(file, JSON.stringify(result, null, 2)); }

(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/precheck-report/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/precheck-report/index');
    const s = await flow.waitFor(async () => {
      const cur = (await flow.state()).pageData;
      return cur.report && !cur.loading ? cur : null;
    }, { timeout: 30000, label: '报告加载' });
    await sleep(1000);
    result.summary = {
      precheckCompleted: s.precheckCompleted,
      missingHandling: s.missingHandling,
      canPublish: s.canPublish,
      selectedScope: s.selectedScope,
      scopeChoices: s.scopeChoices,
      latest: s.latest
    };
    await flow.assert(s.precheckCompleted, '报告识别到预检已完成');
    await flow.assert(s.missingHandling.length === 0, '异常项处理结论完整', s.missingHandling);
    await flow.assert(s.canPublish, '报告可发布');
    await flow.screenshot('60-precheck-report-preview');

    if (!s.latest) {
      await flow.tapText('确认并发布报告', { exact: true });
      await flow.waitFor(async () => !!(await flow.state()).pageData.latest, { timeout: 45000, label: '报告发布成功' });
      result.checks.push('检查报告真实发布');
    } else {
      result.checks.push('报告已发布，复用');
    }
    await sleep(800);
    const published = (await flow.state()).pageData;
    result.published = { scope: published.latest.scope, publishedAt: published.latest.publishedAt };
    await flow.screenshot('61-precheck-report-published');

    await flow.tapText('生成车主分享入口', { exact: true });
    await flow.waitFor(async () => !!(await flow.state()).pageData.ownerLink, { timeout: 30000, label: '车主分享入口生成' });
    const shareState = (await flow.state()).pageData;
    result.sharePath = shareState.sharePath || (shareState.ownerLink && shareState.ownerLink.path) || '';
    await flow.assert(result.sharePath.includes('/pages/owner/'), '生成车主报告路径', result.sharePath);
    result.checks.push('生成车主分享入口（不向真实会话发送）');
    await flow.screenshot('62-precheck-report-share');
    save();
    console.log('REPORT_DONE', JSON.stringify(result, null, 2));

    // 关闭分享面板，然后返回到工单详情。
    await flow.tapText('关闭', { exact: true });
    const page = await flow.page();
    const back = await page.$('nav-bar .nav-bar__back');
    if (back) await back.tap();
    await sleep(1500);
    console.log('ROUTE_AFTER_BACK', await flow.route());
  } catch (error) {
    result.status = 'failed';
    result.error = error.stack || String(error);
    result.failureState = await flow.state().catch(() => null);
    await flow.screenshot('99-precheck-report-failure');
    save();
    console.error('REPORT_FAILED', result.error);
    process.exitCode = 1;
  } finally { flow.disconnect(); }
})();
