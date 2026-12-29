'use strict';

const express = require('express');
const publicCases = require('../services/public-case-service');
const engagement = require('../services/public-engagement-service');
const { HttpError } = require('../lib/http-error');
const { asyncHandler, sendData } = require('../lib/response');

function createPublicRouter(service = publicCases, engagementService = engagement) {
  const router = express.Router();

  // 下架、版本变化和资质失效必须立即生效，禁止浏览器或共享缓存继续提供旧内容。
  router.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store, max-age=0',
      'CDN-Cache-Control': 'no-store'
    });
    next();
  });

  router.get('/cases', asyncHandler(async (req, res) => {
    const query = { storeId: req.query.storeId };
    const full = req.query.full === '1' || req.query.full === 'true';
    const items = await service.listCases(query, { fullContent: full });
    sendData(res, { items, total: items.length });
  }));

  router.get('/cases/:id', asyncHandler(async (req, res) => {
    const full = req.query.full === '1' || req.query.full === 'true';
    const item = await service.getCase(req.params.id, { storeId: req.query.storeId }, { fullContent: full });
    sendData(res, item);
  }));

  router.get('/stores/:id', asyncHandler(async (req, res) => {
    sendData(res, await service.getStoreProfile(req.params.id));
  }));

  router.post('/reports', asyncHandler(async (req, res) => {
    const result = await engagementService.createReport(req.body || {}, { ip: req.ip });
    if (req.accepts(['html', 'json']) === 'html' && req.is('application/x-www-form-urlencoded')) {
      return res.redirect(303, '/about?reported=1#report');
    }
    sendData(res, result, 201);
  }));

  router.post('/leads', asyncHandler(async (req, res) => {
    const result = await engagementService.trackLead(req.body || {}, { ip: req.ip });
    sendData(res, result, 201);
  }));

  // 现有 brand-web 只读取 data.hasPublicCases；total 同时供后续案例站使用。
  router.get('/h5/case-shelf', asyncHandler(async (req, res) => {
    sendData(res, await service.getShelf());
  }));

  // 门店照片只在当前门店公开档案可见时提供，不返回裸存储地址。
  router.get('/store-images/:imageId', asyncHandler(async (req, res) => {
    const image = await service.getPublicStoreImage(req.params.imageId, req.query.storeId);
    if (!Buffer.isBuffer(image.buffer)) {
      throw new HttpError(502, '门店图片暂时无法读取', 'PUBLIC_STORE_IMAGE_UNAVAILABLE');
    }
    res.set({
      'Content-Type': image.contentType || 'image/jpeg',
      'Cache-Control': 'no-store, max-age=0',
      'CDN-Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin'
    });
    return res.send(image.buffer);
  }));

  // 不使用公开副本的裸存储地址；每次请求都重新校验案例版本、状态和门店认证。
  router.get('/case-images/:imageId', asyncHandler(async (req, res) => {
    const image = await service.getPublicImage(req.params.imageId);
    if (!Buffer.isBuffer(image.buffer)) {
      throw new HttpError(502, '公开图片暂时无法读取', 'PUBLIC_IMAGE_UNAVAILABLE');
    }
    res.set({
      'Content-Type': image.contentType || 'image/jpeg',
      'Cache-Control': 'no-store, max-age=0',
      'CDN-Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin'
    });
    return res.send(image.buffer);
  }));

  return router;
}

const router = createPublicRouter();

module.exports = router;
module.exports.createPublicRouter = createPublicRouter;
