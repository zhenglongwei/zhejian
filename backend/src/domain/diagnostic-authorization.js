const crypto = require('crypto');
const { lineDecision } = require('./owner-decisions');

function money(value) {
  return Number(value || 0);
}

function isConfirmedAuthorization(authorization) {
  return !!authorization && authorization.status === 'confirmed';
}

function authorizationScopeSnapshot(authorization) {
  return {
    id: authorization.id,
    kind: authorization.kind || 'deep_diagnosis',
    scopeReason: String(authorization.scopeReason || ''),
    risks: String(authorization.risks || ''),
    amountCents: money(authorization.amountCents),
    feeTerms: String(authorization.feeTerms || '').trim(),
    confirmedAt: authorization.confirmedAt || null,
    confirmChannel: authorization.confirmChannel || ''
  };
}

function authorizationScopeHash(authorization) {
  const stable = authorizationScopeSnapshot(authorization);
  delete stable.id;
  delete stable.confirmedAt;
  delete stable.confirmChannel;
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function matchesInspectionLine(authorization, line) {
  if (!isConfirmedAuthorization(authorization) || !line || line.kind !== 'inspection') return false;
  const sameAmountTerms = money(authorization.amountCents) === money(line.price !== undefined ? line.price : line.priceCents)
    && String(authorization.feeTerms || '').trim() === String(line.feeTerms || '').trim();
  const boundHash = line.authorizationSnapshot && line.authorizationSnapshot.scopeHash;
  return sameAmountTerms && (!boundHash || boundHash === authorizationScopeHash(authorization));
}

function findAuthorization(order, authorizationId) {
  return (order.diagnosticAuthorizations || [])
    .find((item) => item.id === authorizationId) || null;
}

function quoteInspectionLine(quote) {
  return (quote && quote.lines || []).find((line) => line.kind === 'inspection') || null;
}

function quoteInspectionAuthorization(order, quote) {
  const line = quoteInspectionLine(quote);
  if (!line || !quote.diagnosticAuthorizationId) return null;
  const authorization = findAuthorization(order, quote.diagnosticAuthorizationId);
  return matchesInspectionLine(authorization, line) ? authorization : null;
}

// 仅已确认报价中车主明确同意（历史空决定按整单同意兼容）的诊断费可作为结算依据。
function confirmedQuoteInspection(order) {
  const candidates = (order && order.quotes || [])
    .filter((quote) => quote.status === 'confirmed')
    .flatMap((quote) => (quote.lines || [])
      .filter((line) => line.kind === 'inspection' && lineDecision(line, quote) === 'agree')
      .map((line) => ({ quote, line })))
    .sort((a, b) => {
      const versionDiff = Number(b.quote.version || 0) - Number(a.quote.version || 0);
      if (versionDiff) return versionDiff;
      return new Date(b.quote.confirmedAt || 0) - new Date(a.quote.confirmedAt || 0);
    });
  return candidates[0] || null;
}

function confirmedAuthorizations(order) {
  return (order && order.diagnosticAuthorizations || []).filter(isConfirmedAuthorization);
}

// 仅诊断结算可来自独立事前授权，也可来自已确认报价内的 inspection 行。
function diagnosisFeeBasis(order, selectedAuthorizationId = '', selectedQuoteId = '', selectedQuoteLineId = '') {
  if (selectedQuoteId || selectedQuoteLineId) {
    const quote = (order.quotes || []).find((item) => item.id === selectedQuoteId && item.status === 'confirmed');
    const line = quote && (quote.lines || []).find((item) => item.id === selectedQuoteLineId && item.kind === 'inspection');
    if (!quote || !line || lineDecision(line, quote) !== 'agree') {
      return { error: '所选报价中的诊断/拆检费未确认或不属于本单' };
    }
    return {
      source: 'quote', quote, line,
      amountCents: money(line.qty) * money(line.priceCents),
      feeTerms: line.feeTerms || ''
    };
  }
  if (selectedAuthorizationId) {
    const authorization = findAuthorization(order, selectedAuthorizationId);
    if (!isConfirmedAuthorization(authorization)) {
      return { error: '请选择已确认的深度诊断/拆检授权' };
    }
    return {
      source: 'authorization',
      authorization,
      amountCents: money(authorization.amountCents),
      feeTerms: authorization.feeTerms || ''
    };
  }

  const quoteFee = confirmedQuoteInspection(order);
  if (quoteFee) {
    return {
      source: 'quote',
      quote: quoteFee.quote,
      line: quoteFee.line,
      amountCents: money(quoteFee.line.qty) * money(quoteFee.line.priceCents),
      feeTerms: quoteFee.line.feeTerms || ''
    };
  }

  const authorizations = confirmedAuthorizations(order);
  if (authorizations.length === 1) {
    const authorization = authorizations[0];
    return {
      source: 'authorization',
      authorization,
      amountCents: money(authorization.amountCents),
      feeTerms: authorization.feeTerms || ''
    };
  }
  if (authorizations.length > 1) {
    return { error: '本单有多笔已确认诊断/拆检费，请选择本次结算依据' };
  }
  return { error: '没有已确认的诊断/拆检费；请先取得车主确认，不能结算未确认费用' };
}

function authorizationChannelLabel(authorization) {
  const channel = authorization && authorization.confirmChannel || 'face';
  if (authorization && authorization.status === 'pending') return '待车主阅读确认';
  if (channel === 'owner_link') return '车主通过专属链接确认';
  if (channel === 'staff_recorded') return '店员已核对线下确认';
  if (channel === 'face' || channel === 'proxy') {
    return authorization.confirmedByName === '车主本人'
      ? '历史线下代录/原始记录待核'
      : '历史线下记录';
  }
  return channel === 'pending' ? '待车主阅读确认' : '确认记录待核对';
}

function authorizationView(authorization) {
  const channel = authorization && authorization.confirmChannel || 'face';
  const historical = channel === 'face' || channel === 'proxy';
  return {
    id: authorization.id,
    kind: authorization.kind,
    amount: money(authorization.amountCents),
    feeTerms: authorization.feeTerms || '',
    scopeReason: authorization.scopeReason || '',
    risks: authorization.risks || '',
    status: authorization.status,
    confirmedAt: authorization.confirmedAt || null,
    confirmedByName: authorization.confirmedByName || '',
    confirmChannel: channel,
    createdByName: authorization.createdByName || '',
    createdAt: authorization.createdAt || null,
    channelLabel: authorizationChannelLabel(authorization),
    historical,
    historyLabel: historical ? authorizationChannelLabel(authorization) : ''
  };
}

module.exports = {
  isConfirmedAuthorization,
  matchesInspectionLine,
  findAuthorization,
  quoteInspectionLine,
  quoteInspectionAuthorization,
  confirmedQuoteInspection,
  confirmedAuthorizations,
  diagnosisFeeBasis,
  authorizationChannelLabel,
  authorizationScopeSnapshot,
  authorizationScopeHash,
  authorizationView
};
