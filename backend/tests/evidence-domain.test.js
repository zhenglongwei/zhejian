const test = require('node:test');
const assert = require('node:assert/strict');
const { appendNodePhotos } = require('../src/services/evidence-service');
const {
  workMissingEvidence,
  normalizeOldPartPhotoIds,
  photosForWork,
  assertAllWorkEvidence,
  assertQualityEvidence,
  assertCompletionPayload,
  normalizeQualityChecks,
  normalizeProjectVerifications,
  derivedOldParts
} = require('../src/domain/evidence');
const { workNeedsTorquePhoto } = require('../../constants/completion-checks');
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

test('历史检查可识别空白说明；新完工始终要求施工说明、完工/新件标识和旧件依据', () => {
  const line = partsLine();
  assert.deepEqual(workMissingEvidence(line, null, []), ['施工说明', '逐项完工确认', '完工 / 新件标识', '旧件去向', '旧件依据或选择无旧件']);

  const work = completeWork();
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), ['新件标识', '旧件依据或选择无旧件']);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part'), photo('old_part')]), []);
  assert.deepEqual(workMissingEvidence(line, work, [photo('work_result'), photo('old_part')]), [], '一张完工 / 新件标识照同时满足完工和新件');
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]), ['旧件依据或选择无旧件']);
  assert.deepEqual(workMissingEvidence(line, { ...work, note: '   ' }, [photo('finish'), photo('new_part'), photo('old_part')]), ['施工说明']);
  assert.deepEqual(workMissingEvidence(line, { ...work, note: '施工内容待补充' }, [photo('finish'), photo('new_part'), photo('old_part')]), ['施工说明中的待补内容']);
  assert.deepEqual(workMissingEvidence(line, { ...work, note: '已更换前刹车片，请填写实际扭矩' }, [photo('finish'), photo('new_part'), photo('old_part')]), ['施工说明中的待补内容']);
  assert.deepEqual(workMissingEvidence(line, { ...work, note: '已更换前刹车片，无待补充事项' }, [photo('finish'), photo('new_part'), photo('old_part')]), []);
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
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish'), photo('new_part')]), ['施工说明'], '无旧件也不能省略施工说明');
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
  assert.throws(() => assertAllWorkEvidence(order), /刹车油更换.*施工说明/);
  order.repairWorks[1].note = '完成';
  assert.doesNotThrow(() => assertAllWorkEvidence(order));
});

test('扭矩与留证照片分组只按报价项目类型判定', () => {

  assert.equal(workNeedsTorquePhoto({ name: '车身划痕、漆面与外观件', supplyType: 'parts' }), false);
  assert.equal(workNeedsTorquePhoto({ name: '更换雨刮片', supplyType: 'parts' }), false);
  assert.equal(workNeedsTorquePhoto({ name: '更换前刹车片', supplyType: 'parts' }), true);
  assert.equal(workNeedsTorquePhoto({ name: '四轮定位', supplyType: 'service' }), true);

  const { allowedPhotoKinds } = require('../../constants/work-assist');
  assert.deepEqual(allowedPhotoKinds('parts', { name: '车身划痕、漆面与外观件' }), ['old_part', 'new_part', 'assembly', 'finish']);
  assert.deepEqual(allowedPhotoKinds('parts', { name: '更换前刹车片' }), ['old_part', 'new_part', 'assembly', 'torque', 'finish']);
  assert.equal(allowedPhotoKinds('service', { name: '更换前刹车片' }).includes('before'), false);
});

test('完工留证不再要求处理依据，历史或空值均不影响完工', () => {
  const line = partsLine({ name: '近光灯泡更换', supplyType: 'service' });
  const work = completeWork({ actionBasis: '' });
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), []);
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')], { requireActionBasis: true }), [], '旧调用参数也不会触发处理依据门槛');
  work.actionBasis = 'other';
  assert.deepEqual(workMissingEvidence(line, work, [photo('finish')]), [], '其他处理依据说明也不再拦截');
});

test('项目复验必须明确选择；异常和未执行不能按合格提交，无关维度自动不适用', () => {
  const order = orderWith(partsLine({ name: '左前大灯检查与近光灯泡更换' }), completeWork(), []);
  assert.throws(() => assertQualityEvidence({
    projectChecks: [], photos: [{ url: 'new.jpg' }]
  }, order), /检验结果/);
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
  }, order), /检验结果不是正常/);
  assert.throws(() => assertQualityEvidence({
    projectChecks: [{ quoteLineId: 'l1', result: 'not_checked', note: '' }],
    photos: [{ url: 'new.jpg' }]
  }, order), /实际情况/);
});

test('质检三项必须核验，不适用需原因；照片按需选传，项目照片须属于本次复验清单', () => {
  const checks = {
    function: { result: 'passed' },
    safety: { result: 'passed' },
    leak: { result: 'passed' }
  };
  assert.doesNotThrow(() => assertQualityEvidence({ checks, photos: [] }));
  assert.doesNotThrow(() => assertQualityEvidence({ checks, photos: [{ url: 'new.jpg' }] }));
  const withNa = { ...checks, leak: { result: 'na', note: '' } };
  assert.throws(() => assertQualityEvidence({ checks: withNa, photos: [] }), /不适用/);

  const order = orderWith(partsLine(), completeWork(), []);
  const projectPayload = {
    projectChecks: [{ quoteLineId: 'l1', result: 'passed' }],
    photos: []
  };
  assert.doesNotThrow(() => assertQualityEvidence(projectPayload, order));
  assert.doesNotThrow(() => assertQualityEvidence({
    ...projectPayload,
    photos: [{ url: 'new.jpg', evidenceKind: 'quality', quoteLineId: 'l1' }]
  }, order));
  assert.throws(() => assertQualityEvidence({
    ...projectPayload,
    photos: [{ url: 'new.jpg', evidenceKind: 'quality', quoteLineId: 'l_missing' }]
  }, order), /不在本次检验清单/);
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

test('竣工声明允许如实记录未路试，已路试不强制登记里程', () => {
  const base = {
    checks: { torque: true, roadTest: false },
    roadTestDistanceKm: 0,
    roadTestResult: '本次仅检修灯光，未安排道路试验，原地复验正常',
    certificateIssued: false,
    certificateNote: '测试门店未签发合格证'
  };
  assert.doesNotThrow(() => assertCompletionPayload(base));
  assert.throws(() => assertCompletionPayload({ ...base, checks: { ...base.checks, torque: false } }), /扭矩复紧/);
  assert.throws(() => assertCompletionPayload({ ...base, roadTestDistanceKm: 3 }), /有路试里程/);
  const noDistance = { ...base, checks: { ...base.checks, roadTest: true } };
  delete noDistance.roadTestDistanceKm;
  assert.doesNotThrow(() => assertCompletionPayload(noDistance));
  assert.doesNotThrow(() => assertCompletionPayload({ ...base, checks: { ...base.checks, roadTest: true }, roadTestDistanceKm: 0 }));
  assert.throws(() => assertCompletionPayload({ ...base, roadTestResult: '' }), /未路试时请说明原因/);
});

test('合格证按需登记：无需签发不要求证号或未签发说明，已签发与未签发才校验对应字段', () => {
  const base = {
    checks: { torque: true, roadTest: true },
    roadTestDistanceKm: 3,
    roadTestResult: '路试制动正常',
    inspector: '陈师傅'
  };
  assert.doesNotThrow(() => assertCompletionPayload({ ...base, certificateIssued: null }));
  assert.doesNotThrow(() => assertCompletionPayload({ ...base, certificateIssued: true, certificateNo: 'ZJ-001' }));
  assert.doesNotThrow(() => assertCompletionPayload({ ...base, certificateIssued: false, certificateNote: '本店暂无资质未签发' }));
  assert.throws(() => assertCompletionPayload({ ...base, certificateIssued: true, certificateNo: '' }), /纸质证号/);
  assert.throws(() => assertCompletionPayload({ ...base, certificateIssued: false, certificateNote: '' }), /未签发合格证请填写实际情况说明/);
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
