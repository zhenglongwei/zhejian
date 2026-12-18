const test = require('node:test');
const assert = require('node:assert/strict');
const { handoverReadiness } = require('../../utils/handover-readiness');

function readyOrder(patch = {}) {
  return {
    workflowStatus: 'paid',
    mainQuote: { status: 'confirmed' },
    repairCompletedAt: new Date(),
    qualityStatus: 'passed',
    finalInspection: { declared: true },
    settlement: { kind: 'repair', status: 'settled' },
    ...patch
  };
}

test('施工中的工单不能进入交车表单，首个待办是施工而不是结算', () => {
  const readiness = handoverReadiness(readyOrder({
    workflowStatus: 'repairing',
    repairCompletedAt: null,
    qualityStatus: '',
    finalInspection: { declared: false },
    settlement: null
  }));
  assert.equal(readiness.ready, false);
  assert.equal(readiness.pendingCount, 4);
  assert.equal(readiness.firstPending.key, 'repair');
  assert.deepEqual(readiness.items.map((item) => item.done), [true, false, false, false, false]);
  assert.equal(readiness.items[1].action, 'repair');
  assert.equal(readiness.items[2].action, '');
  assert.equal(readiness.items[2].unlocked, false);
});

test('报价未确认时先引导车主确认，已确认但未结算时只缺结算', () => {
  const quotePending = handoverReadiness(readyOrder({
    mainQuote: { status: 'sent' },
    repairCompletedAt: null,
    qualityStatus: '',
    finalInspection: { declared: false },
    settlement: null
  }));
  assert.equal(quotePending.firstPending.key, 'quote');
  assert.equal(quotePending.items[0].action, 'ownerQuote');

  const onlySettlement = handoverReadiness(readyOrder({ settlement: { kind: 'repair', status: 'pending' } }));
  assert.equal(onlySettlement.ready, false);
  assert.equal(onlySettlement.pendingCount, 1);
  assert.equal(onlySettlement.firstPending.key, 'settlement');
  assert.equal(onlySettlement.items[4].action, 'settlement');
});

test('质检通过但竣工声明缺失时仍不能交车；全部满足后就绪', () => {
  const noCompletion = handoverReadiness(readyOrder({ finalInspection: { declared: false } }));
  assert.equal(noCompletion.pendingCount, 1);
  assert.equal(noCompletion.firstPending.key, 'completion');
  assert.equal(noCompletion.firstPending.action, 'completion');

  const ready = handoverReadiness(readyOrder());
  assert.equal(ready.ready, true);
  assert.equal(ready.pendingCount, 0);
});

test('仅诊断提车只要求诊断费结清；已交车始终为只读完成态', () => {
  const diagnosis = handoverReadiness({ settlement: { kind: 'diagnosis_only', status: 'settled' } });
  assert.equal(diagnosis.diagnosisOnly, true);
  assert.equal(diagnosis.ready, true);
  assert.equal(diagnosis.items.length, 1);

  const delivered = handoverReadiness(readyOrder({ deliveredAt: new Date() }));
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.ready, true);
  assert.equal(delivered.pendingCount, 0);
});
