const { RealFlow } = require('./driver.cjs');
const CASE_ID = 'c_1fb4b2d5-97d5-4d54-b1da-6741ac962cf0';
(async () => {
  const flow = await RealFlow.connect();
  try {
    const result = await flow.mp.evaluate(async ({ id }) => {
      const app = getApp();
      const base = app.globalData.apiBase;
      const tokenKey = `zj:token:${app.globalData.envName || 'local'}`;
      const headers = app.globalData.authMode === 'jwt'
        ? { Authorization: `Bearer ${wx.getStorageSync(tokenKey)}` }
        : { 'x-store-id': app.globalData.store.id, 'x-employee-id': app.globalData.user.id };
      const request = (url) => new Promise((resolve) => wx.request({
        url, header: headers,
        success: (res) => resolve({ status: res.statusCode, data: res.data }),
        fail: (error) => resolve({ status: 0, error: error.errMsg })
      }));
      const response = await request(`${base}/merchant/cases/${id}/public-preview?expectedVersion=6`);
      const preview = response.data && response.data.data;
      const image = preview && preview.images && preview.images[0];
      return {
        status: response.status,
        code: response.data && response.data.code,
        message: response.data && response.data.message,
        version: preview && preview.contentVersion,
        imageUrl: image && image.publicUrl,
        imageCount: preview && preview.images && preview.images.length
      };
    }, { id: CASE_ID });
    console.log('PREVIEW_RESPONSE', JSON.stringify(result, null, 2));
    if (result.imageUrl) {
      const response = await fetch(result.imageUrl);
      const buffer = Buffer.from(await response.arrayBuffer());
      console.log('PREVIEW_IMAGE_HTTP', JSON.stringify({ status: response.status, bytes: buffer.length, cache: response.headers.get('cache-control') }));
      require('node:fs').writeFileSync(`${process.env.TEMP}/withdrawn-preview-http.jpg`, buffer);
    }
  } finally { flow.disconnect(); }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
