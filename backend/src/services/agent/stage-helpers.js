// 阶段能力公共助手：服务解析、照片地址校验、车主链接和金额换算。
const storage = require('../storage-service');
const orderService = require('../order-service');
const ownerAccess = require('../owner-access-service');
const { badRequest } = require('../../lib/http-error');

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function keepText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max || 2000);
}

function serviceOf(services, key, fallback) {
  const source = services || {};
  return source[key] || fallback;
}

function orderServiceOf(services) {
  return serviceOf(services, 'orderService', orderService);
}

function dbOf(services) {
  return (services && services.db) || null;
}

async function loadOrderFor(orderId, auth, services) {
  const svc = orderServiceOf(services);
  return svc.loadOrder(orderId, auth.storeId, dbOf(services));
}

function validatePhotoUrl(url, storeId) {
  const value = String(url || '').trim();
  if (!value) throw badRequest('照片地址不能为空');
  if (!storage.isManagedKey(value)) {
    throw badRequest('照片必须先在对话框上传，不能使用外部链接或编造地址');
  }
  const key = storage.keyFromUrl(value);
  storage.assertNonCertificationKey(key);
  storage.signDownloadUrl(key, storeId);
  return value;
}

function photoUrlOf(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.url || entry.photoUrl || '').trim();
}

function normalizeEvidencePhotos(list, storeId, options = {}) {
  const allowed = Array.isArray(options.allowedKinds) ? options.allowedKinds : [];
  const defaultKind = options.defaultKind || '';
  const max = Number(options.max) || 20;
  const source = Array.isArray(list) ? list : [];
  if (source.length > max) throw badRequest(`一次最多上传 ${max} 张照片`);
  return source.map((entry) => {
    const url = validatePhotoUrl(photoUrlOf(entry), storeId);
    const photo = { url };
    if (entry && typeof entry === 'object') {
      if (entry.id) photo.id = cleanText(entry.id, 80);
      if (entry.caption !== undefined) photo.caption = keepText(entry.caption, options.captionMax || 200);
      if (allowed.length) {
        const kind = cleanText(entry.evidenceKind, 40);
        if (kind && !allowed.includes(kind)) {
          throw badRequest(`照片用途只能是 ${allowed.join('/')}`);
        }
        photo.evidenceKind = kind || defaultKind;
      }
      if (options.allowQuoteLineId) {
        const quoteLineId = cleanText(entry.quoteLineId, 80);
        if (quoteLineId) photo.quoteLineId = quoteLineId;
      }
    } else if (allowed.length && defaultKind) {
      photo.evidenceKind = defaultKind;
    }
    return photo;
  });
}

function ownerLinkOf(order, scope, extra = {}) {
  return ownerAccess.createOwnerToken(
    order,
    scope,
    extra.quoteId || '',
    extra.authorizationId || '',
    extra.reportId || ''
  );
}

function yuanText(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function centsFromYuan(value, label, options = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw badRequest(`${label}必须是大于等于 0 的数字`);
  if (options.positive && number <= 0) throw badRequest(`${label}必须大于 0`);
  return Math.round(number * 100);
}

module.exports = {
  cleanText,
  keepText,
  serviceOf,
  orderServiceOf,
  dbOf,
  loadOrderFor,
  validatePhotoUrl,
  normalizeEvidencePhotos,
  ownerLinkOf,
  yuanText,
  centsFromYuan
};
