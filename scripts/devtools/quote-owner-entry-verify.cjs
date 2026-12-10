/*
 * 报价 → 车主链接 真实页面回归（需要微信开发者工具自动化端口 9421）。
 *
 * 运行前：
 * 1. 微信开发者工具已打开本项目，并以 --auto-port 9421 启动自动化；
 * 2. 本地/预发存在一张 workflowStatus=quote_pending 的报价待确认单；
 * 3. 默认连接预发，可用 VERIFY_BASE / VERIFY_ORDER_ID / VERIFY_PLATE 覆盖。
 *
 * 用法：node scripts/devtools/quote-owner-entry-verify.cjs
 * 可选：VERIFY_ORDER_ID=<id> VERIFY_PLATE=<车牌> VERIFY_ENV=staging|local
 */
const assert = require('node:assert/strict');
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator');

const ENV = process.env.VERIFY_ENV || 'staging';
const ORDER_ID = process.env.VERIFY_ORDER_ID || '';
const PLATE = process.env.VERIFY_PLATE || '浙A·A98J6';
const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

function check(name, condition, extra) {
  assert.ok(condition, `${name}${extra ? ': ' + JSON.stringify(extra) : ''}`);
  passed += 1;
  console.log('PASS ', name);
}

async function current(mp, expectedPath) {
  const page = await mp.currentPage();
  if (expectedPath) assert.equal(page.path, expectedPath);
  return page;
}

async function waitData(page, predicate, timeout = 12000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const data = await page.data();
    if (predicate(data)) return data;
    await SLEEP(500);
  }
  throw new Error('等待页面数据超时');
}

(async () => {
  const mp = await automator.connect({ wsEndpoint: process.env.DEVTOOLS_WS || 'ws://127.0.0.1:9421' });
  try {
    await mp.evaluate((env) => {
      const app = getApp();
      app.applyEnvironment(env);
      app.globalData.environmentBlocked = false;
    }, ENV);
    await SLEEP(3000);

    await mp.reLaunch('/pages/workbench/index');
    await SLEEP(3500);
    let page = await current(mp, 'pages/workbench/index');
    let data = await waitData(page, (d) => !!d.focus && !d.loading);
    if (!ORDER_ID) check('优先处理卡片是目标报价待确认车', data.focus.plate === PLATE, data.focus);
    check('工作台主按钮明确是发送给车主，而非“请车主确认”代操作', /发送给车主确认/.test(data.focus.primaryText), data.focus);

    await (await page.$('.wb-focus .btns .btn:first-child')).tap();
    data = await waitData(page, (d) => !!d.ownerLink);
    check('点击主按钮生成真实车主链接并打开分享面板', /^\/pages\/owner\/quote\/index\?token=/.test(data.ownerLink.path));
    check('面板保留明确的门店代确认次入口', data.ownerLinkCanFaceConfirm === true);
    const share = await mp.evaluate(() => getCurrentPages().slice(-1)[0].onShareAppMessage());
    check('onShareAppMessage 使用车主 token 深链', share.path === data.ownerLink.path, { path: share.path });
    const ownerPath = data.ownerLink.path;

    await mp.reLaunch(ownerPath);
    await SLEEP(4000);
    page = await current(mp, 'pages/owner/quote/index');
    data = await waitData(page, (d) => d.loading === false);
    check('车主深链可打开本人报价页且允许逐项决定', !!data.detail && data.canDecide === true && !data.error, {
      plate: data.detail && data.detail.plate, canDecide: data.canDecide, error: data.error
    });

    const orderId = ORDER_ID || (await mp.evaluate(() => {
      const pages = getCurrentPages();
      return pages[pages.length - 1].data.detail && pages[pages.length - 1].data.detail.orderId;
    }));
    assert.ok(orderId, '无法从车主报价页取得 orderId');
    await mp.reLaunch('/pages/order/detail/index?id=' + encodeURIComponent(orderId));
    await SLEEP(4000);
    page = await current(mp, 'pages/order/detail/index');
    data = await waitData(page, (d) => !!d.order && !d.loading);
    const ownerAction = data.workflowActions.find((action) => action.key === 'ownerQuote');
    const faceAction = data.workflowActions.find((action) => action.key === 'confirmFace');
    check('详情顶部主动作是车主本人链接', !!ownerAction && ownerAction.style === 'primary' && /车主本人/.test(ownerAction.label), ownerAction);
    check('当面代确认是独立次按钮并明确“代确认”', !!faceAction && /当面代确认/.test(faceAction.label), faceAction);

    await (await page.$('.workflow-actions .btn:nth-child(2)')).tap();
    await SLEEP(1800);
    page = await current(mp, 'pages/confirm/index');
    data = await page.data();
    check('次按钮进入 mode=face 的门店代确认页', data.mode === 'face');
    const confirmTitle = await mp.evaluate(() => wx.getNavigationBarTitle && wx.getNavigationBarTitle());
    void confirmTitle;

    console.log(`QUOTE_ENTRY_UI_OK: ${passed} checks`);
  } finally {
    await mp.disconnect();
  }
})().catch((error) => {
  console.error('QUOTE_ENTRY_UI_FAIL', error && error.stack || error);
  process.exit(1);
});
