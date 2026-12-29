// 服务端内部确认凭证：带模块私有 Symbol，客户端 JSON 或模型自报参数都无法构造。
const GRANT_MARK = Symbol('zhejian.semanticGrant');

function createSemanticGrant({ orderId, storeId }) {
  return Object.freeze({
    [GRANT_MARK]: true,
    orderId: String(orderId || ''),
    storeId: String(storeId || '')
  });
}

function hasSemanticGrant(grant, { orderId, storeId }) {
  return !!(grant && typeof grant === 'object'
    && grant[GRANT_MARK] === true
    && grant.orderId === String(orderId || '')
    && grant.storeId === String(storeId || ''));
}

module.exports = { createSemanticGrant, hasSemanticGrant };
