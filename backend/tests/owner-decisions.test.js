const test = require('node:test');
const assert = require('node:assert/strict');
const {
  lineDecision,
  agreedQuoteTotal,
  quoteDecisionSummary
} = require('../src/domain/owner-decisions');
const { settlementAmounts } = require('../src/domain/workflow');
const { confirmedRepairLines } = require('../src/domain/evidence');
const { normalizeDecisions, assertCanConfirmDecisions } = require('../src/services/quote-service');
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');
const { getQuote } = require('../src/services/owner-service');

function quote(status = 'confirmed') {
  return {
    id: 'q1',
    kind: 'main',
    status,
    totalCents: 50000,
    lines: [
      { id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, priceCents: 30000, decision: 'agree' },
      { id: 'l2', kind: 'repair', name: '更换机油', qty: 1, priceCents: 20000, decision: 'defer', decisionNote: '下次保养' }
    ]
  };
}

test('历史已确认报价没有逐项决定时按全部同意兼容', () => {
  const oldQuote = quote();
  oldQuote.lines.forEach((line) => { line.decision = ''; });
  assert.equal(lineDecision(oldQuote.lines[0], oldQuote), 'agree');
  assert.equal(agreedQuoteTotal(oldQuote), 50000);
  assert.deepEqual(quoteDecisionSummary(oldQuote), { agree: 2, defer: 0, reject: 0, pending: 0 });
});

test('待确认报价空决定保持待确认，不提前进入施工', () => {
  const pending = quote('sent');
  pending.lines.forEach((line) => { line.decision = ''; });
  assert.equal(lineDecision(pending.lines[0], pending), '');
  assert.equal(agreedQuoteTotal(pending), 0);
  assert.equal(confirmedRepairLines({ quotes: [pending] }).length, 0);
});

test('仅同意项目进入结算与施工，暂缓和拒绝项目保留原因', () => {
  const confirmed = quote();
  const order = { quotes: [confirmed], diagnosticAuthorizations: [] };
  assert.equal(agreedQuoteTotal(confirmed), 30000);
  assert.equal(settlementAmounts(order).quoteTotal, 30000);
  const lines = confirmedRepairLines(order);
  assert.deepEqual(lines.map(({ line }) => line.id), ['l1']);
  assert.equal(quoteDecisionSummary(confirmed).defer, 1);
});

test('逐项决定必须覆盖全部报价行，拒绝未知行和重复行', () => {
  const pending = quote('sent');
  assert.throws(() => normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'agree' }
  ]), /未选择/);
  assert.throws(() => normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'agree' },
    { lineId: 'l2', decision: 'maybe' }
  ]), /同意、暂缓或不做/);
  assert.throws(() => normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'agree' },
    { lineId: 'l1', decision: 'defer' },
    { lineId: 'l2', decision: 'reject' }
  ]), /重复/);
  assert.throws(() => normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'agree' },
    { lineId: 'l2', decision: 'reject', note: '本次不做' },
    { lineId: 'unknown', decision: 'agree' }
  ]), /已变化/);
  const decisions = normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'agree', note: ' 尽快施工 ' },
    { lineId: 'l2', decision: 'defer', note: '下次保养' }
  ]);
  assert.equal(decisions.get('l1').note, '尽快施工');
  assert.equal(decisions.get('l2').decision, 'defer');
});

test('有施工项目时不能全部不做；仅诊断费报价仍可按历史整单确认', () => {
  const pending = quote('sent');
  const none = normalizeDecisions(pending, [
    { lineId: 'l1', decision: 'reject', note: '暂不维修' },
    { lineId: 'l2', decision: 'defer', note: '下次再说' }
  ]);
  assert.throws(() => assertCanConfirmDecisions(pending, none), /至少同意一个施工项目/);

  const diagnosisOnly = {
    lines: [{ id: 'd1', kind: 'inspection', name: '深度诊断/拆检费' }]
  };
  const all = normalizeDecisions(diagnosisOnly, [{ lineId: 'd1', decision: 'agree' }]);
  assert.doesNotThrow(() => assertCanConfirmDecisions(diagnosisOnly, all));
});

test('车主 token 绑定工单与用途，报价 token 不能读取交车报告', async () => {
  const order = { id: 'o1', storeId: 's1' };
  const quoteLink = createOwnerToken(order, 'quote');
  const reportLink = createOwnerToken(order, 'report');
  assert.equal(verifyOwnerToken(quoteLink.token).scope, 'quote');
  assert.equal(verifyOwnerToken(reportLink.token).scope, 'report');
  assert.match(quoteLink.path, /^\/pages\/owner\/quote\/index\?token=/);
  assert.throws(() => verifyOwnerToken('not-a-token'), (error) => error.status === 401);
  await assert.rejects(() => getQuote(reportLink.token, 'q1'), (error) => error.status === 403);
});
