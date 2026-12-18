const fs = require('fs');
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator');

const ROOT = 'c:/Users/longwei/WeChatProjects/zhejian';
const paths = JSON.parse(fs.readFileSync(ROOT + '/.trae/visual-owner-paths.json', 'utf8').replace(/^\uFEFF/, ''));
const outDir = ROOT + '/.trae/screenshots';
fs.mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const mp = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9421' });
  console.log('connected');
  await mp.evaluate(() => {
    const app = getApp();
    app.globalData.env = 'api';
    app.globalData.envName = 'staging';
    app.globalData.apiBase = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
    app.globalData.authMode = 'jwt';
    app.globalData.environmentBlocked = false;
    app.globalData.authError = '';
  });
  console.log('env switched to staging');

  const results = [];
  for (const scope of ['intake', 'quote', 'progress', 'completion', 'settlement', 'report']) {
    const url = paths[scope];
    await mp.reLaunch(url);
    await sleep(6000);
    let page = await mp.currentPage();
    let data = {};
    try { data = (await page.data()) || {}; } catch (e) { data = { _dataError: e.message }; }
    if (data.loading === true) {
      await sleep(8000);
      page = await mp.currentPage();
      try { data = (await page.data()) || {}; } catch (e) { data = { _dataError: e.message }; }
    }
    try { await mp.screenshot({ path: outDir + '/' + scope + '.png' }); } catch (e) { results.push({ scope, screenshotError: e.message }); }
    results.push({
      scope,
      path: page.path,
      loading: data.loading,
      error: data.error || data.errorMessage || '',
      detailPresent: !!data.detail || !!data.report || !!data.completion || !!data.settlement || !!data.progress
    });
  }
  console.log(JSON.stringify(results, null, 2));
  await mp.close();
})().catch((e) => { console.error('ERR', e && e.stack || e); process.exit(1); });
