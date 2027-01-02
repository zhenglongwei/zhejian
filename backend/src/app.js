const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const config = require('./config');
const requestContext = require('./middleware/request-context');
const { requireMerchant } = require('./middleware/auth');
const { notFoundHandler, errorHandler } = require('./middleware/error');
const { asyncHandler, sendData } = require('./lib/response');
const merchantRoutes = require('./routes/merchant');
const merchantAuthRoutes = require('./routes/merchant-auth');
const ownerRoutes = require('./routes/owner');
const publicRoutes = require('./routes/public');
const opsRoutes = require('./routes/ops');
const wxpayRoutes = require('./routes/wxpay');
const subscriptionPublicRoutes = require('./routes/subscription-public');
const mvpPayPublicRoutes = require('./routes/mvp-pay-public');
const { createCaseSiteRouter } = require('../../case-pool/lib/router');
const storage = require('./services/storage-service');
const publicCases = require('./services/public-case-service');
const { HttpError } = require('./lib/http-error');

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: config.corsOrigin }));
// 微信支付回调验签需要原始报文；其余接口继续用解析后的 JSON。
app.use(express.json({
  limit: '1mb',
  verify(req, res, buffer) {
    req.rawBody = buffer;
  }
}));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(requestContext);

app.get('/api/v1/health', (req, res) => {
  sendData(res, {
    ok: true,
    service: 'zhejian-api',
    version: '0.1.0',
    time: new Date().toISOString()
  });
});

// 本地开发存储的签名 URL 自带时效和 HMAC，不依赖微信请求头；OSS 直接使用其签名域名。
function sendImage(res, image) {
  if (image.redirect) return res.redirect(302, image.redirect);
  res.set({
    'Content-Type': image.contentType,
    'Cache-Control': image.cacheControl || 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    // <image> 由微信 WebView 直接加载，页面源为 servicewechat.com；
    // helmet 默认的 same-origin 会导致部分真机有 200 响应但拒绝渲染。
    'Cross-Origin-Resource-Policy': 'cross-origin'
  });
  res.send(image.buffer);
}

app.get('/api/v1/files/image', asyncHandler(async (req, res) => {
  sendImage(res, await storage.readImage(
    String(req.query.key || ''),
    String(req.query.expires || ''),
    String(req.query.signature || ''),
    { preview: true }
  ));
}));

// 商家案例预览图使用独立短期签名，不依赖匿名案例的 published 状态，也不能当作普通存储 URL 复用。
app.get('/api/v1/merchant/case-preview-images/:imageId', asyncHandler(async (req, res) => {
  const image = await publicCases.getMerchantPreviewImage(req.params.imageId, req.query || {});
  res.set({
    'Content-Type': image.contentType || 'image/jpeg',
    'Cache-Control': 'private, no-store, max-age=0',
    'CDN-Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  });
  res.send(image.buffer);
}));

app.get('/api/v1/files/certification/:storeId/:kind', asyncHandler(async (req, res) => {
  sendImage(res, await storage.readCertificationImage(
    req.params.storeId,
    req.params.kind,
    String(req.query.expires || ''),
    String(req.query.signature || ''),
    { preview: true }
  ));
}));

app.use('/api/v1/public/subscription', subscriptionPublicRoutes);
app.use('/api/v1/public/mvp-pay', mvpPayPublicRoutes);
app.use('/api/v1/public', publicRoutes);
app.use('/api/v1/public/wxpay', wxpayRoutes);
app.use('/api/v1/ops', opsRoutes);
// 极简运营后台静态页（口令登录后调用 /api/v1/ops/*）。
app.use('/ops', express.static(path.resolve(__dirname, '../ops'), { index: 'index.html' }));
// 网页/电脑端自助下单静态页（凭运营后台生成的收款链接进入）。
app.use('/subscribe', express.static(path.resolve(__dirname, '../subscribe'), { index: 'index.html' }));
app.use('/case-pool/assets', express.static(path.resolve(__dirname, '../../case-pool/assets'), {
  fallthrough: false,
  maxAge: config.nodeEnv === 'production' ? '7d' : 0,
  setHeaders(res) {
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  }
}));
app.use('/', createCaseSiteRouter());
app.use('/api/v1/merchant/auth', merchantAuthRoutes);
app.use('/api/v1/owner', ownerRoutes);
app.use('/api/v1/merchant', requireMerchant, merchantRoutes);
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
