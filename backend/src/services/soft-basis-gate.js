// 语义类软提醒统一闸门：硬规则已在外面校验完；这里只负责“风险知情确认一次 + 防重放”。
const { HttpError, badRequest } = require('../lib/http-error');
const {
  signManualSemanticToken,
  verifyManualSemanticToken
} = require('./agent/confirmation');
const { consumeConfirmationForOrder } = require('./confirmation-ledger-service');
const { hasSemanticGrant } = require('./semantic-grant');

// 返回 true 表示本次软提醒已获店员知情确认，调用方可以把 basisConfirmedHash 落库复用。
async function assertSoftBasisGate(dbOrTx, {
  orderId,
  storeId,
  scope,
  warnings,
  dto,
  semanticToken,
  semanticGrant,
  secret
}) {
  if (!Array.isArray(warnings) || !warnings.length) return false;
  if (hasSemanticGrant(semanticGrant, { orderId, storeId })) return true;

  if (semanticToken) {
    const verified = verifyManualSemanticToken(semanticToken, { orderId, storeId, scope, args: dto }, { secret });
    if (!verified) throw badRequest('确认凭证已失效或内容已变化，请重新操作', 'SOFT_BASIS_TOKEN_INVALID');
    await consumeConfirmationForOrder(dbOrTx, semanticToken, scope, orderId);
    return true;
  }

  const token = signManualSemanticToken({
    orderId,
    storeId,
    scope,
    args: dto,
    expiresAt: Date.now() + 10 * 60 * 1000
  }, { secret });
  throw new HttpError(409, warnings.join('；'), 'SOFT_BASIS_CONFIRM_REQUIRED', { token, warnings });
}

module.exports = { assertSoftBasisGate };
