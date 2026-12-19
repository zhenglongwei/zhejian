const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const workAssist = require('../src/services/work-assist-service');
const { NOTE_KIND, PHOTO_KIND, gapKind } = require('../../constants/work-assist');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const AI_CONFIG = { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'qwen-plus', timeoutMs: 1000 };
const AI_OFF = { enabled: false, baseUrl: '', apiKey: '' };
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

function serviceLine(overrides = {}) {
  return quoteLine(Object.assign({
    id: 'l2', name: '四轮定位', supplyType: 'service', partSource: '', partBrand: '', partModel: '', warranty: ''
  }, overrides));
}

function confirmedQuote(lines) {
  return {
    id: 'q1', kind: 'main', status: 'confirmed', totalCents: 0, version: 1,
    createdAt: new Date('2026-12-18T00:00:00Z'), lines
  };
}

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345',
    ownerRequest: '刹车异响', startedAt: new Date(), qualityStatus: 'repairing',
    inspectionItems: [], teardownItems: [], diagnosticAuthorizations: [],
    photos: [], quotes: [], repairWorks: [], report: null,
    settlement: null, deliveredAt: null, cancelledAt: null, repairCompletedAt: null,
    createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function workPhoto(workId, evidenceKind, name) {
  return {
    id: `p_${name}`, url: `storage://merchant-photos/s1/repair/${name}.jpg`, stage: 'repair',
    workId, evidenceKind, captionStatus: 'confirmed'
  };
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

const NO_EXISTING_PHOTO = { findPhotoByUrl: async () => null };

test.after(async () => {
  await prisma.$disconnect();
});

test('留证缺口主动提醒：施工进行中就提示缺完工照、新件照与旧件去向，纯工时项目只提示完工照', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine(), serviceLine()])] });
  const db = createDb(order);

  const view = await workAssist.scanAssist('o1', {}, AUTH, { client: db });
  assert.equal(view.canAssist, true);
  assert.deepEqual(view.gaps.map((gap) => gap.type).sort(), [
    'missing_finish', 'missing_finish', 'missing_new_part', 'missing_old_parts'
  ]);
  assert.deepEqual(view.gaps.filter((gap) => gap.quoteLineId === 'l2').map((gap) => gap.type), ['missing_finish']);

  // 每条提醒都是一条写明依据的 AI 判断，店员看得到。
  assert.equal(db.state.judgments.length, 4);
  view.gaps.forEach((gap) => {
    assert.equal(gap.persisted, true);
    assert.ok(gap.judgmentId);
    assert.ok(gap.reason);
    assert.equal(gap.stage, 'work');
    assert.equal(gap.requiresIndividualReview, false, '缺口是事实提醒，不涉及安全与价格');
  });
  assert.match(view.gaps.find((gap) => gap.type === 'missing_new_part').title, /缺新件照/);
});

test('页面尚未保存的照片与旧件去向也算已留证；只读查看不写任何判断', async () => {
  const order = baseOrder({
    quotes: [confirmedQuote([quoteLine(), serviceLine(), quoteLine({ id: 'l3', name: '更换空调滤芯' })])],
    repairWorks: [{ id: 'w3', quoteLineId: 'l3', name: '更换空调滤芯', completedAt: new Date(), oldPartsStatus: 'keep' }],
    photos: [
      workPhoto('w3', 'finish', 'finish3'),
      workPhoto('w3', 'new_part', 'new3'),
      workPhoto('w3', 'old_part', 'old3')
    ]
  });
  const db = createDb(order);

  const view = await workAssist.scanAssist('o1', {
    items: [{
      quoteLineId: 'l1',
      oldPartsStatus: 'take',
      photos: [
        { url: 'storage://merchant-photos/s1/repair/a.jpg', evidenceKind: 'finish' },
        { url: 'storage://merchant-photos/s1/repair/b.jpg', evidenceKind: 'new_part' },
        { url: 'storage://merchant-photos/s1/repair/c.jpg', evidenceKind: 'old_part' }
      ]
    }]
  }, AUTH, { client: db });
  assert.deepEqual(view.gaps.map((gap) => gap.type), ['missing_finish'], '只剩还没动过的工时项目缺完工照');
  assert.equal(db.state.judgments.length, 1);

  const readOnly = await workAssist.getAssist('o1', AUTH, { client: db });
  assert.equal(db.state.judgments.length, 1, '只读查看不新增判断');
  assert.deepEqual(readOnly.gaps.map((gap) => `${gap.quoteLineId}:${gap.type}`).sort(), [
    'l1:missing_finish', 'l1:missing_new_part', 'l1:missing_old_parts', 'l2:missing_finish'
  ]);
  assert.ok(readOnly.gaps.filter((gap) => gap.quoteLineId === 'l1').every((gap) => gap.persisted === false),
    '只读按已保存状态判断，页面未保存内容不计入，也不写判断');
});

test('缺口提醒可见、可否决、可留痕：否决后同一输入不再重试，补齐后进入历史', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine()])] });
  const db = createDb(order);

  const view = await workAssist.scanAssist('o1', {}, AUTH, { client: db });
  const finish = view.gaps.find((gap) => gap.type === 'missing_finish');
  const newPart = view.gaps.find((gap) => gap.type === 'missing_new_part');
  assert.ok(finish && newPart);

  const rejected = await workAssist.decideAssist('o1', finish.judgmentId, {
    action: 'reject', note: '车主自带件，本次不拍完工照'
  }, AUTH, { client: db });
  assert.equal(rejected.judgment.status, 'rejected');
  assert.equal(rejected.judgment.decidedByName, '陈师傅');
  assert.match(db.state.audits[db.state.audits.length - 1].text, /否决了施工环节的 AI 判断/);

  const rescanned = await workAssist.scanAssist('o1', {}, AUTH, { client: db });
  assert.equal(rescanned.skipped, 1, '已被否决的同一缺口不再重试');
  const same = rescanned.gaps.find((gap) => gap.type === 'missing_finish');
  assert.equal(same.judgmentId, finish.judgmentId);
  assert.equal(same.status, 'rejected');
  assert.equal(same.decisionNote, '车主自带件，本次不拍完工照');
  assert.equal(db.state.judgments.length, view.gaps.length, '没有新增判断');

  // 缺口提醒只能确认或否决，不能改判；已拍板的判断不能反悔。
  await assert.rejects(() => workAssist.decideAssist('o1', newPart.judgmentId, {
    action: 'override', draftNote: '不需要新件照'
  }, AUTH, { client: db }), /只能确认或否决/);
  await assert.rejects(() => workAssist.decideAssist('o1', finish.judgmentId, {
    action: 'accept'
  }, AUTH, { client: db }), /不能改判/);

  // 补齐后不再提醒，已处理的判断进入历史留痕。
  order.repairWorks = [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', oldPartsStatus: 'keep' }];
  order.photos = [
    workPhoto('w1', 'finish', 'f1'),
    workPhoto('w1', 'new_part', 'n1'),
    workPhoto('w1', 'old_part', 'o1')
  ];
  const fixed = await workAssist.scanAssist('o1', {}, AUTH, { client: db });
  assert.deepEqual(fixed.gaps, []);
  assert.ok(fixed.history.some((item) => item.kind === gapKind('missing_finish') && item.status === 'rejected'));
  assert.ok(fixed.history.every((item) => item.status !== 'pending'));
});

test('施工说明默认起草：打开就写好并留痕；已有说明不覆盖；同一份事实不重复起草', async () => {
  const order = baseOrder({
    quotes: [confirmedQuote([quoteLine(), serviceLine()])],
    repairWorks: [{ id: 'w2', quoteLineId: 'l2', name: '四轮定位', note: '已做四轮定位，数据正常' }]
  });
  const db = createDb(order);
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ note: '按报价项目施工，施工内容待补充' }) } }] })
    };
  };

  const view = await workAssist.draftNotes('o1', {}, AUTH, { client: db, noteConfig: AI_CONFIG, fetchImpl });
  assert.equal(calls, 1, '已有说明的项目不自动起草');
  assert.equal(view.drafted, 1);
  const draft = view.notes.find((note) => note.quoteLineId === 'l1');
  assert.ok(draft);
  assert.equal(draft.status, 'pending');
  assert.equal(draft.note, '按报价项目施工，施工内容待补充');
  assert.equal(draft.confidence, 'low', '店员尚未提供施工事实时把握为低');
  assert.equal(draft.requiresIndividualReview, true);
  assert.equal(db.state.judgments.length, 1);
  assert.equal(db.state.judgments[0].kind, NOTE_KIND);
  assert.ok(db.state.judgments[0].reason);

  // 同一份事实再次打开页面不再调用 AI。
  const again = await workAssist.draftNotes('o1', {}, AUTH, { client: db, noteConfig: AI_CONFIG, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(again.drafted, 0);

  // 确认初稿只改判断状态，施工说明仍由店员保存后才写入业务数据。
  const accepted = await workAssist.decideAssist('o1', draft.judgmentId, { action: 'accept' }, AUTH, { client: db });
  assert.equal(accepted.judgment.status, 'accepted');
  assert.equal(order.repairWorks.find((work) => work.quoteLineId === 'l1') || null, null);

  // 已确认的同一份事实不再重试。
  const afterAccept = await workAssist.draftNotes('o1', {}, AUTH, { client: db, noteConfig: AI_CONFIG, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(afterAccept.drafted, 0);
});

test('AI 不可用时默认起草静默降级，手工流程不受影响', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine()])] });
  const db = createDb(order);

  const view = await workAssist.draftNotes('o1', {}, AUTH, { client: db, noteConfig: AI_OFF });
  assert.equal(view.drafted, 0);
  assert.equal(view.failures.length, 1);
  assert.match(view.message, /手工填写/);
  assert.equal(db.state.judgments.length, 0, 'AI 不可用时不写任何判断');

  // 单项重新起草把错误交给页面提示。
  await assert.rejects(() => workAssist.draftNotes('o1', { quoteLineId: 'l1' }, AUTH, {
    client: db, noteConfig: AI_OFF
  }), /尚未配置/);
});

test('照片自动归属：未启用内部视觉服务时不发送图片，按缺口给低把握建议；启用后采用模型结果', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine()])] });
  const photos = [
    { clientId: 'c1', url: 'storage://merchant-photos/s1/repair/a.jpg' },
    { clientId: 'c2', url: 'storage://merchant-photos/s1/repair/b.jpg' }
  ];

  const localDb = createDb(order);
  let visionCalls = 0;
  const countingFetch = async () => { visionCalls += 1; return { ok: false, json: async () => ({}) }; };
  const local = await workAssist.attributePhotos('o1', { photos, items: [] }, AUTH, Object.assign({
    client: localDb, visionConfig: VISION_OFF, fetchImpl: countingFetch
  }, NO_EXISTING_PHOTO));
  assert.equal(visionCalls, 0, '未启用内部视觉服务时不发送施工照片');
  assert.equal(local.visionUsed, false);
  const first = local.attributions.find((item) => item.clientId === 'c1');
  const second = local.attributions.find((item) => item.clientId === 'c2');
  assert.equal(first.proposal.quoteLineId, 'l1');
  assert.equal(first.proposal.evidenceKind, 'finish');
  assert.equal(second.proposal.evidenceKind, 'new_part');
  assert.equal(first.status, 'pending');
  assert.equal(first.requiresIndividualReview, true, '本地建议把握低，必须逐张核对');
  assert.match(first.reason, /未启用内部视觉服务/);
  assert.equal(localDb.state.judgments.filter((row) => row.kind === PHOTO_KIND).length, 2);
  assert.equal(localDb.state.judgments[0].confidence, 'low');

  const visionDb = createDb(order);
  const refined = await workAssist.attributePhotos('o1', { photos, items: [] }, AUTH, Object.assign({
    client: visionDb,
    visionConfig: VISION_ON,
    fetchImpl: aiReply({
      photos: [{ photoId: 'c1', quoteLineId: 'l1', evidenceKind: 'old_part', confidence: 'high', reason: '画面是拆下的旧刹车片' }]
    }),
    readImageBuffer: async () => ({ buffer: Buffer.from('image-bytes') })
  }, NO_EXISTING_PHOTO));
  assert.equal(refined.visionUsed, true);
  const refinedFirst = refined.attributions.find((item) => item.clientId === 'c1');
  assert.equal(refinedFirst.proposal.evidenceKind, 'old_part');
  assert.equal(refinedFirst.proposal.reason, '画面是拆下的旧刹车片');
  assert.equal(refinedFirst.confidenceLabel, '把握高');
  // 模型没有覆盖的照片退回本地建议。
  const refinedSecond = refined.attributions.find((item) => item.clientId === 'c2');
  assert.equal(refinedSecond.proposal.evidenceKind, 'new_part');
  assert.match(refinedSecond.reason, /模型未给出可用归属/);
});

test('照片归属解析：编造的项目、越界的用途与空依据一律丢弃', () => {
  const candidates = [
    { quoteLineId: 'l1', lineName: '更换前刹车片', kinds: ['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'], mutable: true },
    { quoteLineId: 'l2', lineName: '四轮定位', kinds: ['before', 'assembly', 'torque', 'finish'], mutable: true },
    { quoteLineId: 'l3', lineName: '已完工项目', kinds: ['finish'], mutable: false }
  ];
  const parsed = workAssist.parseAttribution(JSON.stringify({
    photos: [
      { photoId: 'c1', quoteLineId: 'l9', evidenceKind: 'finish', confidence: 'high', reason: '编造的项目' },
      { photoId: 'c2', quoteLineId: 'l2', evidenceKind: 'new_part', confidence: 'high', reason: '工时项目不能挂新件照' },
      { photoId: 'c3', quoteLineId: 'l2', evidenceKind: 'finish', confidence: 'high', reason: '' },
      { photoId: 'c4', quoteLineId: 'l3', evidenceKind: 'finish', confidence: 'high', reason: '已完工项目不能再归属' },
      { photoId: 'c5', quoteLineId: 'l1', evidenceKind: 'new_part', confidence: 'high', reason: '画面可见新件包装' }
    ]
  }), [{ clientId: 'c1' }, { clientId: 'c2' }, { clientId: 'c3' }, { clientId: 'c4' }, { clientId: 'c5' }], candidates);
  assert.equal(parsed.size, 1);
  assert.equal(parsed.get('c5').evidenceKind, 'new_part');
  assert.equal(parsed.get('c5').kindLabel, '新件 / 配件身份');

  assert.equal(workAssist.parseAttribution('抱歉，我无法判断', [{ clientId: 'c1' }], candidates).size, 0);
});

test('照片归属确认与否决只改判断状态；改判必须落在本单可施工项目与允许的用途上', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine(), serviceLine()])] });
  const db = createDb(order);
  const view = await workAssist.attributePhotos('o1', {
    photos: [{ clientId: 'c1', url: 'storage://merchant-photos/s1/repair/a.jpg' }],
    items: []
  }, AUTH, Object.assign({ client: db, visionConfig: VISION_OFF }, NO_EXISTING_PHOTO));
  const attribution = view.attributions[0];
  assert.equal(attribution.proposal.quoteLineId, 'l1');
  assert.equal(attribution.proposal.evidenceKind, 'finish');

  await assert.rejects(() => workAssist.decideAssist('o1', attribution.judgmentId, {
    action: 'override', quoteLineId: 'l2', evidenceKind: 'new_part'
  }, AUTH, { client: db }), /不支持这种照片用途/);
  await assert.rejects(() => workAssist.decideAssist('o1', attribution.judgmentId, {
    action: 'override', quoteLineId: 'l9', evidenceKind: 'finish'
  }, AUTH, { client: db }), /请选择本单可施工的项目/);

  const overridden = await workAssist.decideAssist('o1', attribution.judgmentId, {
    action: 'override', quoteLineId: 'l2', evidenceKind: 'finish'
  }, AUTH, { client: db });
  assert.equal(overridden.judgment.status, 'rejected');
  assert.equal(overridden.judgment.overridden, true);
  assert.equal(overridden.judgment.override.quoteLineId, 'l2');
  assert.match(overridden.judgment.override.label, /四轮定位/);
  // 确认或改判都不写照片记录：写入仍由施工记录保存动作完成。
  assert.equal(order.photos.length, 0);
  assert.equal(order.repairWorks.length, 0);
  await assert.rejects(() => workAssist.decideAssist('o1', attribution.judgmentId, {
    action: 'accept'
  }, AUTH, { client: db }), /不能改判/);
});

test('已保存的照片不能重新归属；其他维修单或未上传完成的图片不能使用', async () => {
  const order = baseOrder({
    quotes: [confirmedQuote([quoteLine()])],
    repairWorks: [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片' }],
    photos: [workPhoto('w1', 'finish', 'saved')]
  });
  const db = createDb(order);

  await assert.rejects(() => workAssist.attributePhotos('o1', {
    photos: [{ clientId: 'c1', url: 'storage://merchant-photos/s1/repair/saved.jpg' }], items: []
  }, AUTH, Object.assign({ client: db, visionConfig: VISION_OFF }, NO_EXISTING_PHOTO)), /已保存到施工记录/);

  await assert.rejects(() => workAssist.attributePhotos('o1', {
    photos: [{ clientId: 'c2', url: 'storage://merchant-photos/s1/repair/other.jpg' }], items: []
  }, AUTH, {
    client: db,
    visionConfig: VISION_OFF,
    findPhotoByUrl: async () => ({ id: 'p9', orderId: 'o2' })
  }), /其他维修单/);

  await assert.rejects(() => workAssist.attributePhotos('o1', {
    photos: [{ clientId: 'c3', url: 'https://example.com/x.jpg' }], items: []
  }, AUTH, Object.assign({ client: db, visionConfig: VISION_OFF }, NO_EXISTING_PHOTO)), /尚未上传成功/);

  assert.equal(db.state.judgments.length, 0);
});

test('未开工或已锁定的工单不写任何判断', async () => {
  const notStarted = createDb(baseOrder({ startedAt: null, quotes: [confirmedQuote([quoteLine()])] }));
  await assert.rejects(() => workAssist.scanAssist('o1', {}, AUTH, { client: notStarted }), /请先开始施工/);
  assert.equal(notStarted.state.judgments.length, 0);

  const locked = createDb(baseOrder({ qualityStatus: 'passed', quotes: [confirmedQuote([quoteLine()])] }));
  await assert.rejects(() => workAssist.scanAssist('o1', {}, AUTH, { client: locked }), /已锁定/);
  const view = await workAssist.getAssist('o1', AUTH, { client: locked });
  assert.equal(view.canAssist, false);
  assert.deepEqual(view.gaps, []);
  assert.equal(locked.state.judgments.length, 0);
});
