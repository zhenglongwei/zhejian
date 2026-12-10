const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { HttpError } = require('../lib/http-error');

const ISSUER = 'zhejian-owner';
const AUDIENCE = 'owner-link';
const QUOTE_TTL_SECONDS = 7 * 24 * 60 * 60;
const REPORT_TTL_SECONDS = 30 * 24 * 60 * 60;

function ownerSecret() {
  const secret = config.jwtSecret || (config.nodeEnv === 'production' ? '' : 'zhejian-local-owner-link-secret');
  if (!secret) throw new HttpError(503, '车主链接尚未配置', 'OWNER_LINK_NOT_CONFIGURED');
  return secret;
}

function createOwnerToken(order, scope, quoteId = '', authorizationId = '') {
  const allowedScope = ['report', 'progress', 'settlement', 'completion', 'intake', 'precheck', 'diagnosis'].includes(scope) ? scope : 'quote';
  const expiresIn = allowedScope === 'quote' ? QUOTE_TTL_SECONDS : REPORT_TTL_SECONDS;
  const token = jwt.sign(
    {
      storeId: order.storeId,
      orderId: order.id,
      quoteId: allowedScope === 'quote' ? String(quoteId || '') : '',
      authorizationId: allowedScope === 'diagnosis' ? String(authorizationId || '') : '',
      tokenType: 'owner_order',
      scope: allowedScope
    },
    ownerSecret(),
    { issuer: ISSUER, audience: AUDIENCE, expiresIn, algorithm: 'HS256' }
  );
  const page = { report: 'report', progress: 'progress', quote: 'quote', settlement: 'settlement', completion: 'completion', intake: 'intake', precheck: 'precheck', diagnosis: 'diagnosis' }[allowedScope];
  return {
    token,
    scope: allowedScope,
    expiresIn,
    path: `/pages/owner/${page}/index?token=${encodeURIComponent(token)}${allowedScope === 'quote' && quoteId ? `&quoteId=${encodeURIComponent(quoteId)}` : ''}`
  };
}

function verifyOwnerToken(token) {
  try {
    const payload = jwt.verify(String(token || ''), ownerSecret(), {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256']
    });
    if (payload.tokenType !== 'owner_order'
      || !['quote', 'report', 'progress', 'settlement', 'completion', 'intake', 'precheck', 'diagnosis'].includes(payload.scope)
      || !payload.orderId || !payload.storeId) {
      throw new Error('invalid owner token');
    }
    return payload;
  } catch (error) {
    throw new HttpError(401, '链接已失效，请联系门店重新发送', 'OWNER_LINK_INVALID');
  }
}

function assertOwnerOrder(payload, order) {
  if (!order || payload.orderId !== order.id || payload.storeId !== order.storeId) {
    throw new HttpError(404, '维修单不存在', 'ORDER_NOT_FOUND');
  }
  return payload;
}

function randomSignatureName() {
  return `owner-signature-${crypto.randomUUID()}.png`;
}

module.exports = { createOwnerToken, verifyOwnerToken, assertOwnerOrder, randomSignatureName };
