const test = require('node:test');
const assert = require('node:assert/strict');
const { currentQuote, deriveStage, matchesFilter } = require('../src/domain/order-stage');

function order(overrides) {
  return Object.assign({
    inspectState: 'none',
    deliveredAt: null,
    repairCompletedAt: null,
    precheckCompletedAt: null,
    report: null,
    quotes: []
  }, overrides);
}

function quote(status, version, createdAt) {
  return {
    status,
    version,
    createdAt: new Date(createdAt || '2026-12-05T08:00:00Z')
  };
}

test('阶段由真实动作推导，不接受客户端直接写 stage', () => {
  assert.equal(deriveStage(order()), 'intake');
  assert.equal(deriveStage(order({ inspectState: 'doing' })), 'inspect');
  assert.equal(deriveStage(order({ inspectState: 'skipped', precheckCompletedAt: new Date() })), 'quote');
  assert.equal(deriveStage(order({ quotes: [quote('confirmed')] })), 'repair');
  assert.equal(deriveStage(order({ repairCompletedAt: new Date(), qualityStatus: 'pending', quotes: [quote('confirmed')] })), 'done');
  assert.equal(deriveStage(order({ deliveredAt: new Date(), quotes: [quote('confirmed')] })), 'delivery');
});

test('最新有效报价决定当前阶段，作废报价不占位', () => {
  const item = order({
    precheckCompletedAt: new Date('2026-12-05T08:00:00Z'),
    quotes: [
      quote('void', 1, '2026-12-05T08:00:00Z'),
      quote('sent', 2, '2026-12-05T09:00:00Z')
    ]
  });
  assert.equal(currentQuote(item).version, 2);
  assert.equal(deriveStage(item), 'quote');
});

test('列表筛选覆盖待报价、待确认、施工中和已交车', () => {
  const noQuote = order();
  const sent = order({ inspectState: 'skipped', precheckCompletedAt: new Date(), quotes: [quote('sent')] });
  const confirmed = order({ quotes: [quote('confirmed')] });
  const delivered = order({ deliveredAt: new Date(), quotes: [quote('confirmed')] });

  assert.equal(matchesFilter(noQuote, 'quote'), true);
  assert.equal(matchesFilter(sent, 'confirm'), true);
  assert.equal(matchesFilter(confirmed, 'progress'), true);
  assert.equal(matchesFilter(delivered, 'done'), true);
  assert.equal(matchesFilter(sent, 'progress'), false);
});
