const test = require('node:test');
const assert = require('node:assert/strict');
const { appendNodePhotos } = require('../src/services/evidence-service');
const {
  workMissingEvidence,
  assertAllWorkEvidence,
  assertQualityEvidence,
  derivedOldParts
} = require('../src/domain/evidence');

function partsLine(overrides) {
  return {
    id: 'l1',
    kind: 'repair',
    name: '前刹车片更换',
    supplyType: 'parts',
    partSource: 'store',
    partBrand: '博世',
    partModel: '0986AB1195',
    ...overrides
  };
}

function orderWith(line, work, photos) {
  return {
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', createdAt: new Date(), lines: [line] }],
    repairWorks: work ? [work] : [],
    photos: photos || []
  };
}

function completeWork(overrides) {
  return {
    id: 'w1',
    quoteLineId: 'l1',
    note: '已更换并路试',
    completedAt: new Date(),
    oldPartsStatus: 'take',
    ...overrides
  };
}

function photo(kind, id) {
  return { id: id || kind, workId: 'w1', evidenceKind: kind, url: `test-image://${kind}.jpg`, captionStatus: 'confirmed' };
}

test('施工完工要求说明、完工确认和完工照，含件项目还要新件与旧件依据', () => {
  const line = partsLine();
  assert.deepEqual(workMissingEvidence(line, null, []), ['施工说明', '逐项完工确认', '完工照', '新件照', '旧件去向', '旧件照或“无旧件”原因']);

  const work = completeWork();
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), ['新件照', '旧件照或“无旧件”原因']);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part'), photo('old_part')]), []);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]), ['旧件照或“无旧件”原因']);
});

test('无旧件必须填写原因，纯工时项目不强制新旧件照片', () => {
  const line = partsLine();
  const work = completeWork({ oldPartsStatus: 'not_applicable', oldPartsNote: '' });
  assert.match(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]).join(','), /无旧件/);
  work.oldPartsNote = '修复件，没有更换下来的旧件';
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]), []);

  const service = partsLine({ id: 'l2', supplyType: 'service' });
  const serviceWork = completeWork({ quoteLineId: 'l2' });
  assert.deepEqual(workMissingEvidence(service, serviceWork, [photo('finish')]), []);
});

test('整单完工检查覆盖主报价和已同意增项，并指出具体项目', () => {
  const main = partsLine();
  const supplement = partsLine({ id: 'l2', name: '刹车油更换', supplyType: 'service' });
  const order = {
    quotes: [
      { kind: 'main', status: 'confirmed', createdAt: new Date('2026-12-08T01:00:00Z'), lines: [main] },
      { kind: 'supplement', status: 'confirmed', createdAt: new Date('2026-12-08T02:00:00Z'), lines: [supplement] },
      { kind: 'supplement', status: 'sent', createdAt: new Date('2026-12-08T03:00:00Z'), lines: [partsLine({ id: 'l3', name: '未同意增项' })] }
    ],
    repairWorks: [{ id: 'w1', quoteLineId: 'l1', note: '完成', completedAt: new Date(), oldPartsStatus: 'take' }],
    photos: [photo('finish'), photo('new_part'), photo('old_part')]
  };
  assert.throws(() => assertAllWorkEvidence(order), /刹车油更换/);
  order.repairWorks.push({ id: 'w2', quoteLineId: 'l2', note: '完成', completedAt: new Date() });
  order.photos.push({ id: 'p2', workId: 'w2', evidenceKind: 'finish', url: 'test-image://finish2.jpg' });
  assert.doesNotThrow(() => assertAllWorkEvidence(order));
});

test('质检三项必须核验，不适用需原因，并至少有一张本轮新照片', () => {
  const checks = {
    function: { result: 'passed' },
    safety: { result: 'passed' },
    leak: { result: 'passed' }
  };
  assert.throws(() => assertQualityEvidence({ checks, photos: [] }), /核验照片/);
  assert.throws(() => assertQualityEvidence({ checks, photos: [{ id: 'old', url: 'old.jpg' }] }), /本次质检/);
  assert.doesNotThrow(() => assertQualityEvidence({ checks, photos: [{ url: 'new.jpg' }] }));
  const withNa = { ...checks, leak: { result: 'na', note: '' } };
  assert.throws(() => assertQualityEvidence({ checks: withNa, photos: [{ url: 'new.jpg' }] }), /不适用/);
});

test('同一施工照片在保存重试时按 URL、项目和用途去重', async () => {
  let creates = 0;
  const tx = {
    photo: {
      create: async ({ data }) => {
        creates += 1;
        return data;
      }
    }
  };
  const order = { id: 'o1', photos: [] };
  const input = [{ url: 'https://img.test/same.jpg', evidenceKind: 'finish' }];
  const options = { stage: 'repair', workId: 'w1' };
  await appendNodePhotos(tx, order, input, options);
  await appendNodePhotos(tx, order, input, options);
  assert.equal(creates, 1);
  assert.equal(order.photos.length, 1);
  // 同一 URL 用于另一个项目时不能误去重。
  await appendNodePhotos(tx, order, input, { ...options, workId: 'w2' });
  assert.equal(creates, 2);
});

test('旧件汇总区分全部一致、混合、无配件和尚未登记', () => {
  const line = partsLine();
  const order = orderWith(line, completeWork(), []);
  assert.equal(derivedOldParts(order), 'take');
  order.repairWorks.push(completeWork({ id: 'w2', quoteLineId: 'l2', oldPartsStatus: 'keep' }));
  order.quotes[0].lines.push(partsLine({ id: 'l2' }));
  assert.equal(derivedOldParts(order), 'mixed');
  assert.equal(derivedOldParts({
    quotes: [{ status: 'confirmed', kind: 'main', lines: [partsLine({ supplyType: 'service' })] }],
    repairWorks: [completeWork()]
  }), 'not_applicable');
  assert.equal(derivedOldParts({ quotes: order.quotes, repairWorks: [] }), '');
});
