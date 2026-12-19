const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const qualityAssist = require('../src/services/quality-assist-service');
const evidence = require('../src/domain/evidence');
const { PREFILL_KIND } = require('../../constants/quality-assist');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const VISION_ON = { enabled: true, baseUrl: 'https://vision.test', apiKey: '', model: 'internal-work-vision', timeoutMs: 1000 };
const VISION_OFF = { enabled: false, baseUrl: '', apiKey: '' };

function quoteLine(overrides = {}) {
  return Object.assign({
    id: 'l1', kind: 'repair', name: '更换前刹车片', qty: 1, priceCents: 38000,
    supplyType: 'parts', partSource: 'store', partBrand: '品牌件', partModel: 'X1',
    warranty: '1年 / 2万公里', evidencePhotoId: '', evidenceNote: '',
    decision: 'agree', decisionNote: '', decidedAt: null
  }, overrides);
}

function confirmedQuote(lines) {
  return {
    id: 'q1', kind: 'main', status: 'confirmed', totalCents: 0, version: 1,
    createdAt: new Date('2026-12-18T00:00:00Z'), lines
  };
}

function workPhoto(workId, evidenceKind, name) {
  return {
    id: `p_${name}`, url: `storage://merchant-photos/s1/repair/${name}.jpg`, stage: 'repair',
    workId, evidenceKind, captionStatus: 'confirmed'
  };
}

// 一个已完工、留证齐全的配件项目。
function completedWork(line, name, options) {
  const settings = options || {};
  const work = {
    id: `w_${line.id}`, quoteLineId: line.id, name: line.name, note: '已按确认项目完成',
    completedAt: new Date('2026-12-19T00:00:00Z'), station: '1号工位', oldPartsStatus: 'keep'
  };
  const photos = [
    workPhoto(work.id, 'finish', `${line.id}_finish`),
    workPhoto(work.id, 'new_part', `${line.id}_new`),
    workPhoto(work.id, 'old_part', `${line.id}_old`)
  ];
  if (settings.drop) {
    return { work, photos: photos.filter((photo) => !settings.drop.includes(photo.evidenceKind)) };
  }
  return { work, photos };
}

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345',
    ownerRequest: '刹车异响', startedAt: new Date(), repairCompletedAt: new Date(),
    qualityStatus: 'pending', inspectionItems: [], teardownItems: [], diagnosticAuthorizations: [],
    photos: [], quotes: [], repairWorks: [], report: null,
    settlement: null, deliveredAt: null, cancelledAt: null,
    createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function createDb(order) {
  const state = { order, judgments: [], audits: [] };
  const db = {
    state,
    $transaction: async (callback) => callback(db),
    repairOrder: { findFirst: async () => state.order },
    aiJudgment: {
      async findMany({ where }) {
        return state.judgments.filter((row) => {
          if (where.orderId && row.orderId !== where.orderId) return false;
          if (typeof where.kind === 'string' && row.kind !== where.kind) return false;
          if (where.kind && where.kind.in && !where.kind.in.includes(row.kind)) return false;
          if (where.id && where.id.in && !where.id.in.includes(row.id)) return false;
          return true;
        });
      },
      async findFirst({ where }) {
        return state.judgments.find((row) => row.id === where.id && row.orderId === where.orderId) || null;
      },
      async findUnique({ where }) {
        const key = where.orderId_stage_kind_targetKey_inputHash;
        return state.judgments.find((row) => row.orderId === key.orderId && row.stage === key.stage
          && row.kind === key.kind && row.targetKey === key.targetKey && row.inputHash === key.inputHash) || null;
      },
      async create({ data }) {
        const row = Object.assign({
          status: 'pending', decidedById: '', decidedByName: '', decidedAt: null,
          decisionNote: '', override: null, createdAt: new Date(), updatedAt: new Date()
        }, data);
        state.judgments.push(row);
        return row;
      },
      async update({ where, data }) {
        const row = state.judgments.find((item) => item.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }
    },
    auditTrail: {
      async create({ data }) {
        state.audits.push(data);
        return data;
      }
    }
  };
  return db;
}

function aiReply(payload) {
  return async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) } }] })
  });
}

function orderWithTwoBrakesAndOil(options = {}) {
  const front = quoteLine();
  const rear = quoteLine({ id: 'l2', name: '更换后刹车片' });
  const oil = quoteLine({ id: 'l3', name: '更换机油机滤', partBrand: '', partModel: '' });
  const frontWork = completedWork(front, 'front');
  const rearWork = completedWork(rear, 'rear');
  const oilWork = completedWork(oil, 'oil', options.oilDrop ? { drop: options.oilDrop } : null);
  return baseOrder({
    quotes: [confirmedQuote([front, rear, oil])],
    repairWorks: [frontWork.work, rearWork.work, oilWork.work],
    photos: frontWork.photos.concat(rearWork.photos, oilWork.photos)
  });
}

test.after(async () => {
  await prisma.$disconnect();
});

test('同一核验方法的项目合并为一行；留证齐全才预填复验正常，安全部位必须逐项过目', async () => {
  const order = orderWithTwoBrakesAndOil();
  const db = createDb(order);

  const view = await qualityAssist.draftAssist('o1', {}, AUTH, { client: db, visionConfig: VISION_OFF });
  assert.equal(view.canAssist, true);
  assert.equal(view.groups.length, 2, '两条刹车项目合并为一行，机油单独一行');
  const brake = view.groups.find((group) => group.methodKey === 'brake');
  const oil = view.groups.find((group) => group.methodKey === 'oil');
  assert.deepEqual(brake.quoteLineIds, ['l1', 'l2']);
  assert.match(brake.projectNames, /更换前刹车片、更换后刹车片/);
  assert.equal(brake.prefill.result, 'passed');
  assert.equal(brake.prefill.risk, 'safety');
  assert.equal(brake.prefill.requiresIndividualReview, true, '涉及安全部位的预填禁止批量确认');
  assert.match(brake.prefill.reason, /AI 不下安全结论/);
  assert.equal(oil.prefill.result, 'passed');
  assert.equal(oil.prefill.requiresIndividualReview, false);
  assert.equal(view.counts.total, 2);
  assert.equal(db.state.judgments.length, 2);
  assert.equal(db.state.judgments[0].kind, PREFILL_KIND);

  // 同一份事实已有判断就不再重试，避免反复给出同一份预填。
  const again = await qualityAssist.draftAssist('o1', {}, AUTH, { client: db, visionConfig: VISION_OFF });
  assert.equal(again.drafted, 0);
  assert.equal(db.state.judgments.length, 2);
});

test('留证不齐不预填核验结果，只提示缺什么', async () => {
  const order = orderWithTwoBrakesAndOil({ oilDrop: ['finish'] });
  const db = createDb(order);

  const view = await qualityAssist.draftAssist('o1', {}, AUTH, { client: db, visionConfig: VISION_OFF });
  const oil = view.groups.find((group) => group.methodKey === 'oil');
  assert.equal(oil.prefill.result, '');
  assert.equal(oil.prefill.confidence, 'low');
  assert.equal(oil.prefill.requiresIndividualReview, true, '把握低的预填必须逐项过目');
  assert.match(oil.prefill.reason, /还缺完工照/);
  assert.match(oil.prefill.resultLabel, /未预填/);
});

test('未启用内部视觉服务时不发送施工照片；启用后按画面核对结果预填', async () => {
  const order = orderWithTwoBrakesAndOil();
  let visionCalls = 0;
  const countingFetch = async () => { visionCalls += 1; return { ok: false, json: async () => ({}) }; };

  const localDb = createDb(order);
  const local = await qualityAssist.draftAssist('o1', {}, AUTH, {
    client: localDb, visionConfig: VISION_OFF, fetchImpl: countingFetch
  });
  assert.equal(visionCalls, 0, '未启用内部视觉服务时不发送施工照片');
  assert.equal(local.visionUsed, false);

  const visionDb = createDb(order);
  const refined = await qualityAssist.draftAssist('o1', {}, AUTH, {
    client: visionDb,
    visionConfig: VISION_ON,
    fetchImpl: aiReply({ checks: [{ photoId: 'p_l1_finish', clear: false, advice: '画面过暗，看不清装配状态' }] }),
    readImageBuffer: async () => ({ buffer: Buffer.from('image-bytes') })
  });
  assert.equal(refined.visionUsed, true);
  const brake = refined.groups.find((group) => group.methodKey === 'brake');
  assert.equal(brake.prefill.result, '', '画面看不清就不能预填合格');
  assert.match(brake.prefill.reason, /看不清或无法确认/);
  assert.match(brake.prefill.reason, /画面过暗/);
  assert.equal(visionDb.state.judgments[0].model, 'internal-work-vision');
});

test('确认与否决只改判断状态；改判必须写明结果，异常必须写明实际情况', async () => {
  const order = orderWithTwoBrakesAndOil();
  const db = createDb(order);
  const view = await qualityAssist.draftAssist('o1', {}, AUTH, { client: db, visionConfig: VISION_OFF });
  const brake = view.groups.find((group) => group.methodKey === 'brake');
  const oil = view.groups.find((group) => group.methodKey === 'oil');

  await assert.rejects(() => qualityAssist.decideAssist('o1', oil.prefill.judgmentId, {
    action: 'override', result: 'issue'
  }, AUTH, { client: db }), /必须写明实际情况/);
  await assert.rejects(() => qualityAssist.decideAssist('o1', oil.prefill.judgmentId, {
    action: 'override', result: ''
  }, AUTH, { client: db }), /请选择复验结果/);

  const overridden = await qualityAssist.decideAssist('o1', oil.prefill.judgmentId, {
    action: 'override', result: 'issue', overrideNote: '机油滤清器接口渗油，需返工'
  }, AUTH, { client: db });
  assert.equal(overridden.judgment.status, 'rejected');
  assert.equal(overridden.judgment.overridden, true);
  assert.equal(overridden.judgment.override.result, 'issue');

  const accepted = await qualityAssist.decideAssist('o1', brake.prefill.judgmentId, {
    action: 'accept'
  }, AUTH, { client: db });
  assert.equal(accepted.judgment.status, 'accepted');
  // 确认或改判都不写质检结果：写入仍由质检提交动作完成。
  assert.equal(order.qualityChecks, undefined);
  await assert.rejects(() => qualityAssist.decideAssist('o1', brake.prefill.judgmentId, {
    action: 'accept'
  }, AUTH, { client: db }), /不能改判/);
  assert.ok(db.state.audits.length >= 2);
});

test('施工未完工、质检已通过或已结清时不能预填', async () => {
  const pending = createDb(baseOrder({ repairCompletedAt: null }));
  await assert.rejects(() => qualityAssist.draftAssist('o1', {}, AUTH, { client: pending }), /施工完工后才能预填/);

  const passed = createDb(baseOrder({ qualityStatus: 'passed' }));
  await assert.rejects(() => qualityAssist.draftAssist('o1', {}, AUTH, { client: passed }), /质检已通过/);

  const rework = createDb(baseOrder({ qualityStatus: 'rework', repairCompletedAt: null }));
  await assert.rejects(() => qualityAssist.draftAssist('o1', {}, AUTH, { client: rework }), /施工完工后才能预填/);

  const settled = createDb(baseOrder({ settlement: { status: 'settled' } }));
  await assert.rejects(() => qualityAssist.draftAssist('o1', {}, AUTH, { client: settled }), /已结清/);
});

test('合并行提交按核验方法展开到每个项目；逐项改覆盖合并行；不削弱如实记录要求', () => {
  const order = orderWithTwoBrakesAndOil();

  const merged = evidence.normalizeProjectVerifications({
    projectGroups: [
      { methodKey: 'brake', result: 'passed', note: '' },
      { methodKey: 'oil', result: 'passed', note: '' }
    ]
  }, order);
  assert.equal(merged.length, 3);
  assert.ok(merged.every((item) => item.result === 'passed'));
  assert.equal(merged.find((item) => item.quoteLineId === 'l1').methodKey, 'brake');
  evidence.assertProjectVerifications(merged);

  // 逐项改：合并行仍给默认值，被单独改过的项目以 projectChecks 为准。
  const mixed = evidence.normalizeProjectVerifications({
    projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }, { methodKey: 'oil', result: 'passed', note: '' }],
    projectChecks: [{ quoteLineId: 'l2', result: 'issue', note: '后刹车片装配不到位，需返工' }]
  }, order);
  assert.equal(mixed.find((item) => item.quoteLineId === 'l1').result, 'passed');
  assert.equal(mixed.find((item) => item.quoteLineId === 'l2').result, 'issue');
  assert.throws(() => evidence.assertProjectVerifications(mixed), /尚未复验正常/);

  // 合并行不能绕过「异常或未执行必须如实说明」。
  const noNote = evidence.normalizeProjectVerifications({
    projectGroups: [{ methodKey: 'brake', result: 'not_checked', note: '' }, { methodKey: 'oil', result: 'passed', note: '' }]
  }, order);
  assert.throws(() => evidence.assertProjectVerifications(noNote), /请填写实际情况和后续处理/);

  // 缺一行就按缺项拦截，不会因为合并而漏掉项目。
  const missing = evidence.normalizeProjectVerifications({
    projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }]
  }, order);
  assert.throws(() => evidence.assertProjectVerifications(missing), /请选择「更换机油机滤」的复验结果/);

  assert.throws(() => evidence.normalizeProjectVerifications({
    projectGroups: [{ methodKey: 'not_a_method', result: 'passed', note: '' }]
  }, order), /合并核验行与本单项目不一致/);

  // 合并行同样按项目模式校验，并保留本轮质检照片要求。
  const verifications = evidence.assertQualityEvidence({
    projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }, { methodKey: 'oil', result: 'passed', note: '' }],
    photos: [{ url: 'storage://merchant-photos/s1/quality/q1.jpg', evidenceKind: 'quality' }]
  }, order);
  assert.equal(verifications.length, 3);
  assert.throws(() => evidence.assertQualityEvidence({
    projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }, { methodKey: 'oil', result: 'passed', note: '' }],
    photos: []
  }, order), /至少上传一张核验照片/);
});
