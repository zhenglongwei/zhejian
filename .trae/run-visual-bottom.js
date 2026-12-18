const fs = require('fs');
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator');

const ROOT = 'c:/Users/longwei/WeChatProjects/zhejian';
const paths = JSON.parse(fs.readFileSync(ROOT + '/.trae/visual-owner-paths.json', 'utf8').replace(/^\uFEFF/, ''));
const outDir = ROOT + '/.trae/screenshots';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const mp = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9421' });
  await mp.evaluate(() => {
    const app = getApp();
    app.globalData.env = 'api';
    app.globalData.envName = 'staging';
    app.globalData.apiBase = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
    app.globalData.authMode = 'jwt';
    app.globalData.environmentBlocked = false;
  });
  const out = [];
  for (const scope of ['intake', 'quote', 'progress', 'completion', 'settlement', 'report']) {
    await mp.reLaunch(paths[scope]);
    await sleep(4500);
    await mp.evaluate(() => new Promise((r) => wx.pageScrollTo({ scrollTop: 20000, duration: 0, complete: r })));
    await sleep(1000);
    await mp.screenshot({ path: outDir + '/' + scope + '-bottom.png' });
    const p = await mp.currentPage();
    const d = await p.data();
    out.push({ scope, loading: d.loading, error: d.error || '' });
  }
  console.log(JSON.stringify(out));
  await mp.close();
})().catch((e) => { console.error('ERR', e && e.stack || e); process.exit(1); });
