const test = require('node:test');
const assert = require('node:assert/strict');
const { appendNodePhotos } = require('../src/services/evidence-service');
const {
  workMissingEvidence,
  normalizeOldPartPhotoIds,
  suggestWorkActionBasis,
  photosForWork,
  assertAllWorkEvidence,
  assertQualityEvidence,
  assertCompletionPayload,
  normalizeQualityChecks,
  normalizeProjectVerifications,
  derivedOldParts
} = require('../src/domain/evidence');
const { generatedWorkNote } = require('../../constants/completion-checks');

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

test('历史检查可识别空白说明；新完工允许自动记录，并要求完工照、新件和旧件依据', () => {
  const line = partsLine();
  assert.deepEqual(workMissingEvidence(line, null, []), ['施工说明', '逐项完工确认', '完工照', '新件照', '旧件去向', '旧件依据或选择无旧件']);
  assert.deepEqual(workMissingEvidence(line, null, [], { allowGeneratedNote: true }), ['逐项完工确认', '完工照', '新件照', '旧件去向', '旧件依据或选择无旧件']);

  const work = completeWork();
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), ['新件照', '旧件依据或选择无旧件']);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part'), photo('old_part')]), []);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]), ['旧件依据或选择无旧件']);
});

test('旧件可引用本单检查照片，不移动原图；跨单、施工照和已拒绝照片不能引用', () => {
  const line = partsLine();
  const inspection = { id: 'p_inspect', stage: 'inspect', url: 'test-image://inspect.jpg', captionStatus: 'confirmed' };
  const work = completeWork({ oldPartPhotoIds: ['p_inspect'] });
  const photos = [photo('finish'), photo('new_part'), inspection];
  assert.deepEqual(workMissingEvidence(line, work, photos), [], '检查照片引用可作为旧件依据');
  assert.equal(inspection.workId, undefined, '校验过程不改变原图归属');

  const order = orderWith(line, work, photos);
  assert.equal(photosForWork(order, 'w1').some((item) => item.id === 'p_inspect'), true);
  assert.deepEqual(normalizeOldPartPhotoIds(['p_inspect', 'p_inspect'], photos), ['p_inspect']);
  assert.throws(() => normalizeOldPartPhotoIds(['p_missing'], photos), /只能选用本单已有/);
  assert.throws(() => normalizeOldPartPhotoIds(['finish'], photos), /只能选用本单已有/, '施工照片不能伪装成检查图引用');
  assert.throws(() => normalizeOldPartPhotoIds(['p_rejected'], [
    ...photos, { id: 'p_rejected', stage: 'inspect', captionStatus: 'rejected' }
  ]), /未通过说明确认/);
});

test('无旧件本身就是结论，不再要求重复写原因；纯工时项目不强制新旧件照片', () => {
  const line = partsLine();
  const work = completeWork({ oldPartsStatus: 'not_applicable', oldPartsNote: '', note: '' });
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')], { allowGeneratedNote: true }), [], '无旧件且施工说明留空也不重复拦截');
  work.note = '修复件，没有更换下来的旧件';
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
  order.repairWorks[1].note = '';
  assert.doesNotThrow(() => assertAllWorkEvidence(order), '整车送检也允许已完工项目使用自动施工记录');
  assert.doesNotThrow(() => assertAllWorkEvidence(order));
});

test('系统只对明确预检异常且本次处理的项目补全依据，并生成客观施工记录', () => {
  const line = partsLine({ name: '更换前刹车片' });
  assert.equal(generatedWorkNote(line), '已按确认项目完成：更换前刹车片');
  assert.equal(suggestWorkActionBasis({
    inspectionItems: [{ name: '刹车片/刹车盘厚度', result: 'abnormal', handling: 'now' }],
    photos: []
  }, line), 'confirmed_fault');
  assert.equal(suggestWorkActionBasis({
    inspectionItems: [{ name: '刹车片/刹车盘厚度', result: 'abnormal', handling: 'observe' }],
    photos: []
  }, line), '', '仅观察的项目不能自动认定为本次故障依据');
  assert.equal(suggestWorkActionBasis({ inspectionItems: [], photos: [] }, line), '');
});

test('新完工的更换项目必须选择处理依据，但历史整单提交不追溯', () => {
  const line = partsLine({ name: '近光灯泡更换', supplyType: 'service' });
  const work = completeWork({ actionBasis: '' });
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')], { requireActionBasis: true }), ['本次处理依据']);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), [], '历史整单提交不追溯新字段');
  work.actionBasis = 'replaced_recovered';
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')], { requireActionBasis: true }), []);
  work.actionBasis = 'other';
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')], { requireActionBasis: true }), ['其他处理依据说明']);
});

test('项目复验必须明确选择；异常和未执行不能按合格提交，无关维度自动不适用', () => {
  const order = orderWith(partsLine({ name: '左前大灯检查与近光灯泡更换' }), completeWork(), []);
  assert.throws(() => assertQualityEvidence({
    projectChecks: [], photos: [{ url: 'new.jpg' }]
  }, order), /复验结果/);
  const passed = assertQualityEvidence({
    projectChecks: [{ quoteLineId: 'l1', result: 'passed' }],
    photos: [{ url: 'new.jpg' }]
  }, order);
  assert.equal(passed[0].result, 'passed');
  const checks = normalizeQualityChecks({}, order, passed);
  assert.equal(checks.function.result, 'passed');
  assert.equal(checks.safety.result, 'na');
  assert.equal(checks.leak.result, 'na');
  assert.match(checks.safety.note, /无相关作业/);

  assert.throws(() => assertQualityEvidence({
    projectChecks: [{ quoteLineId: 'l1', result: 'issue', note: '灯光仍闪烁' }],
    photos: [{ url: 'new.jpg' }]
  }, order), /尚未复验正常/);
  assert.throws(() => assertQualityEvidence({
    projectChecks: [{ quoteLineId: 'l1', result: 'not_checked', note: '' }],
    photos: [{ url: 'new.jpg' }]
  }, order), /实际情况/);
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

test('竣工声明允许如实记录未路试，但里程与勾选必须一致', () => {
  const base = {
    checks: { torque: true, roadTest: false, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '本次仅检修灯光，未安排道路试验，原地复验正常',
    certificateIssued: false,
    certificateNote: '测试门店未签发合格证'
  };
  assert.doesNotThrow(() => assertCompletionPayload(base));
  assert.throws(() => assertCompletionPayload({ ...base, checks: { ...base.checks, torque: false } }), /扭矩复紧/);
  assert.throws(() => assertCompletionPayload({ ...base, roadTestDistanceKm: 3 }), /有路试里程/);
  assert.throws(() => assertCompletionPayload({ ...base, checks: { ...base.checks, roadTest: true } }), /0 公里不能勾选/);
  assert.throws(() => assertCompletionPayload({ ...base, roadTestResult: '' }), /未路试时请说明原因/);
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
