const express = require('express');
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
const storage = require('./services/storage-service');
const { HttpError } = require('./lib/http-error');

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: config.corsOrigin }));
app.use(express.json({ limit: '1mb' }));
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

app.get('/api/v1/files/certification/:storeId/:kind', asyncHandler(async (req, res) => {
  sendImage(res, await storage.readCertificationImage(
    req.params.storeId,
    req.params.kind,
    String(req.query.expires || ''),
    String(req.query.signature || ''),
    { preview: true }
  ));
}));

app.use('/api/v1/merchant/auth', merchantAuthRoutes);
app.use('/api/v1/owner', ownerRoutes);
app.use('/api/v1/merchant', requireMerchant, merchantRoutes);
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
