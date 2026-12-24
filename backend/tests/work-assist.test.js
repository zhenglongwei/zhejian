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

test('照片自动归属：未配置视觉服务时不发送图片也不猜缺口；启用后识别画面并匹配项目或提示范围外', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine()])] });
  const photos = [
    { clientId: 'c1', url: 'storage://merchant-photos/s1/repair/a.jpg' },
    { clientId: 'c2', url: 'storage://merchant-photos/s1/repair/b.jpg' },
    { clientId: 'c3', url: 'storage://merchant-photos/s1/repair/c.jpg' }
  ];

  const localDb = createDb(order);
  let visionCalls = 0;
  const countingFetch = async () => { visionCalls += 1; return { ok: false, json: async () => ({}) }; };
  const local = await workAssist.attributePhotos('o1', { photos, items: [] }, AUTH, Object.assign({
    client: localDb, visionConfig: VISION_OFF, fetchImpl: countingFetch
  }, NO_EXISTING_PHOTO));
  assert.equal(visionCalls, 0, '没有视觉服务时不发送施工照片');
  assert.equal(local.visionUsed, false);
  assert.equal(localDb.state.judgments.length, 0, '不再按留证缺口猜归属');
  local.attributions.forEach((item) => {
    assert.equal(item.proposal, null);
    assert.equal(item.outOfScope, false);
    assert.equal(item.description, '');
    assert.match(item.unassignedReason, /暂时无法识别/);
    assert.match(item.unassignedReason, /新建项目/);
  });

  const visionDb = createDb(order);
  let sentContent = null;
  const refinedReply = aiReply({
    photos: [
      {
        photoId: 'c1', description: '拆下的旧刹车片', matched: true, quoteLineId: 'l1',
        evidenceKind: 'old_part', confidence: 'high', reason: '画面是拆下的旧刹车片'
      },
      {
        photoId: 'c2', description: '举升机旁准备更换的刹车油瓶', matched: false,
        suggestedName: '更换刹车油', confidence: 'medium', reason: '画面是刹车油瓶，不在本单已列项目里'
      }
    ]
  });
  const refined = await workAssist.attributePhotos('o1', { photos, items: [] }, AUTH, Object.assign({
    client: visionDb,
    visionConfig: VISION_ON,
    fetchImpl: async (url, init) => {
      sentContent = JSON.parse(init.body).messages[0].content;
      return refinedReply(url, init);
    },
    readImageBuffer: async () => ({ buffer: Buffer.from('image-bytes') })
  }, NO_EXISTING_PHOTO));
  assert.equal(refined.visionUsed, true);
  assert.ok(Array.isArray(sentContent));
  const textParts = sentContent.filter((part) => part.type === 'text').map((part) => part.text);
  assert.ok(textParts.some((text) => text.includes('1. photoId=c1')), '提示词按顺序列出本批照片 ID');
  assert.ok(textParts.includes('photoId=c1') && textParts.includes('photoId=c2') && textParts.includes('photoId=c3'), '每张图片前标注对应 photoId');
  assert.equal(sentContent.filter((part) => part.type === 'image_url').length, 3);
  const refinedFirst = refined.attributions.find((item) => item.clientId === 'c1');
  assert.equal(refinedFirst.proposal.quoteLineId, 'l1');
  assert.equal(refinedFirst.proposal.evidenceKind, 'old_part');
  assert.equal(refinedFirst.proposal.reason, '画面是拆下的旧刹车片');
  assert.equal(refinedFirst.description, '拆下的旧刹车片');
  assert.equal(refinedFirst.outOfScope, false);
  assert.equal(refinedFirst.confidenceLabel, '把握高');
  assert.equal(refinedFirst.status, 'pending');

  const refinedSecond = refined.attributions.find((item) => item.clientId === 'c2');
  assert.equal(refinedSecond.proposal, null);
  assert.equal(refinedSecond.description, '举升机旁准备更换的刹车油瓶');
  assert.equal(refinedSecond.outOfScope, true);
  assert.equal(refinedSecond.suggestedName, '更换刹车油');
  assert.match(refinedSecond.unassignedReason, /不属于本单施工项目/);
  assert.match(refinedSecond.unassignedReason, /超出施工范围/);
  assert.equal(refinedSecond.judgmentId, '', '范围外照片不落已有项目的归属判断');

  const refinedThird = refined.attributions.find((item) => item.clientId === 'c3');
  assert.equal(refinedThird.proposal, null);
  assert.equal(refinedThird.outOfScope, false);
  assert.match(refinedThird.unassignedReason, /未能确定/);
  assert.match(refinedThird.unassignedReason, /新建项目/);
  assert.equal(visionDb.state.judgments.filter((row) => row.kind === PHOTO_KIND).length, 1);
});

test('照片归属视觉配置：优先内部工作视觉，未启用时复用已启用的助手视觉；显式关闭则不发送', () => {
  const cfg = require('../src/config');
  const savedWork = cfg.workVision;
  const savedAssistant = cfg.assistant;
  try {
    cfg.workVision = VISION_OFF;
    cfg.assistant = { enabled: true, baseUrl: 'https://assistant.test', apiKey: 'k', model: 'qwen-vl-plus' };
    assert.equal(workAssist.attributionVision({}), cfg.assistant);
    cfg.workVision = VISION_ON;
    assert.equal(workAssist.attributionVision({}), cfg.workVision);
    assert.equal(workAssist.attributionVision({ visionConfig: VISION_OFF }), null, '显式关闭必须严格生效');
    cfg.workVision = VISION_OFF;
    cfg.assistant = { enabled: false, baseUrl: '', apiKey: '' };
    assert.equal(workAssist.attributionVision({}), null);
  } finally {
    cfg.workVision = savedWork;
    cfg.assistant = savedAssistant;
  }
});

test('照片归属解析：编造的项目、越界的用途与空依据一律丢弃；范围外与描述可被识别', () => {
  const candidates = [
    { quoteLineId: 'l1', lineName: '更换前刹车片', kinds: ['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'], mutable: true },
    { quoteLineId: 'l2', lineName: '四轮定位', kinds: ['before', 'assembly', 'torque', 'finish'], mutable: true },
    { quoteLineId: 'l3', lineName: '已完工项目', kinds: ['finish'], mutable: false }
  ];
  const batch = [{ clientId: 'c1' }, { clientId: 'c2' }, { clientId: 'c3' }, { clientId: 'c4' }, { clientId: 'c5' }, { clientId: 'c6' }, { clientId: 'c7' }, { clientId: 'c8' }];
  const parsed = workAssist.parseAttribution(JSON.stringify({
    photos: [
      { photoId: 'c1', quoteLineId: 'l9', evidenceKind: 'finish', confidence: 'high', reason: '编造的项目' },
      { photoId: 'c2', quoteLineId: 'l2', evidenceKind: 'new_part', confidence: 'high', reason: '工时项目不能挂新件照' },
      { photoId: 'c3', quoteLineId: 'l2', evidenceKind: 'finish', confidence: 'high', reason: '' },
      { photoId: 'c4', quoteLineId: 'l3', evidenceKind: 'finish', confidence: 'high', reason: '已完工项目不能再归属' },
      { photoId: 'c5', quoteLineId: 'l1', evidenceKind: 'new_part', confidence: 'high', reason: '画面可见新件包装' },
      {
        photoId: 'c6', description: '举升机旁的刹车油瓶', matched: false, suggestedName: '更换刹车油',
        confidence: 'medium', reason: '画面是刹车油瓶，本单没有这个项目'
      },
      { photoId: 'c7', quoteLineId: 'l1', evidenceKind: 'finish', confidence: 'high', reason: '旧格式没有 matched，但带了新项目名', suggestedName: '洗车' },
      {
        photoId: 'c8', description: '轮胎侧壁鼓包特写', matched: 'false', suggestedName: '更换轮胎',
        confidence: 'high', reason: '画面是轮胎鼓包，本单没有这个项目'
      }
    ]
  }), batch, candidates);
  assert.equal(parsed.size, 4);
  assert.equal(parsed.get('c5').matched, true);
  assert.equal(parsed.get('c5').evidenceKind, 'new_part');
  assert.equal(parsed.get('c5').kindLabel, '新件 / 配件身份');
  assert.equal(parsed.get('c5').description, '画面可见新件包装', '只有依据时描述回退为依据');
  assert.equal(parsed.get('c6').matched, false);
  assert.equal(parsed.get('c6').description, '举升机旁的刹车油瓶');
  assert.equal(parsed.get('c6').suggestedName, '更换刹车油');
  assert.equal(parsed.get('c6').quoteLineId, '');
  assert.equal(parsed.get('c7').matched, true, '明确给出合法项目时按已有项目匹配，不按建议名另起项目');
  assert.equal(parsed.get('c8').matched, false, '字符串 false 也按范围外处理');
  assert.equal(parsed.get('c8').suggestedName, '更换轮胎');

  const indexed = workAssist.parseAttribution(JSON.stringify({
    photos: [{
      photoId: '1', description: '装好的刹车片', matched: true, quoteLineId: 'l1',
      evidenceKind: 'finish', confidence: 'high', reason: '画面清晰'
    }]
  }), [{ clientId: 'c1' }], candidates);
  assert.equal(indexed.get('c1').matched, true, '模型退回序号时按本批顺序对应');

  assert.equal(workAssist.parseAttribution('抱歉，我无法判断', [{ clientId: 'c1' }], candidates).size, 0);
});

test('照片归属确认与否决只改判断状态；改判必须落在本单可施工项目与允许的用途上', async () => {
  const order = baseOrder({ quotes: [confirmedQuote([quoteLine(), serviceLine()])] });
  const db = createDb(order);
  const view = await workAssist.attributePhotos('o1', {
    photos: [{ clientId: 'c1', url: 'storage://merchant-photos/s1/repair/a.jpg' }],
    items: []
  }, AUTH, Object.assign({
    client: db,
    visionConfig: VISION_ON,
    fetchImpl: aiReply({
      photos: [{
        photoId: 'c1', description: '装好的刹车片和轮毂', matched: true, quoteLineId: 'l1',
        evidenceKind: 'finish', confidence: 'high', reason: '画面是刹车片完工状态'
      }]
    }),
    readImageBuffer: async () => ({ buffer: Buffer.from('image-bytes') })
  }, NO_EXISTING_PHOTO));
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
