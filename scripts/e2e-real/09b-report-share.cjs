const fs = require('node:fs');
const path = require('node:path');
const { RealFlow, sleep, EVIDENCE_DIR } = require('./driver.cjs');
const ORDER_ID = 'o_6fe9098a-8e5d-4e81-b30d-69bdcb057394';
(async () => {
  const flow = await RealFlow.connect();
  try {
    await flow.mp.reLaunch(`/pages/precheck-report/index?id=${ORDER_ID}`);
    await flow.waitRoute('pages/precheck-report/index');
    await flow.waitFor(async () => !!(await flow.state()).pageData.latest, { timeout: 30000, label: '已发布报告' });
    await sleep(800);
    let s = (await flow.state()).pageData;
    if (!s.ownerLink) await flow.tapText('生成车主分享入口', { exact: true });
    await flow.waitFor(async () => !!(await flow.state()).pageData.ownerLink, { timeout: 30000 });
    s = (await flow.state()).pageData;
    const sharePath = s.sharePath || (s.ownerLink && s.ownerLink.path) || '';
    if (!sharePath.includes('/pages/owner/')) throw new Error('车主路径异常 ' + sharePath);
    const file = path.join(EVIDENCE_DIR, 'precheck-report.json');
    const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { stage: 'precheck-report', checks: [] };
    result.sharePath = sharePath;
    result.status = 'passed';
    result.checks = Array.from(new Set((result.checks || []).concat(['检查报告真实发布', '生成车主分享入口（不向真实会话发送）'])));
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    console.log('SHARE_OK', sharePath);
    await flow.screenshot('62-precheck-report-share');
  } finally { flow.disconnect(); }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
