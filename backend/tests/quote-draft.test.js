const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const quoteDraft = require('../src/services/quote-draft-service');
const aiJudgments = require('../src/services/ai-judgment-service');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const AI_CONFIG = { baseUrl: 'https://ai.test', apiKey: 'k', model: 'qwen-plus', timeoutMs: 1000 };

// 门店历史报价行的内存替身：只实现门店知识库价格统计用到的查询。
let priceRows = [];
prisma.quoteLine = {
  async findMany({ where }) {
    return priceRows
      .filter((row) => where.name.in.includes(row.name))
      .slice()
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((row) => ({ name: row.name, priceCents: row.priceCents, quote: { createdAt: row.createdAt } }));
  }
};

function priceRow(name, priceCents, createdAt) {
  return { name, priceCents, createdAt: createdAt || new Date('2026-12-01T00:00:00Z') };
}

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', modelYear: '2019' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', symptomCondition: '冷车起步时', intakeMileage: 68000,
    precheckCompletedAt: new Date(), precheckMode: 'quick',
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', result: 'abnormal', handling: 'now', bodyPart: '前轮', note: '磨损接近极限', photoId: 'p1' },
      { id: 'i2', name: '轮胎花纹', result: 'normal', handling: '', bodyPart: '', note: '', photoId: '' }
    ],
    photos: [{ id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', stage: 'inspect' }],
    quotes: [], intakeConfirmations: [], repairWorks: [], cases: [], audits: [],
    diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    precheckReports: [], settlement: null, report: null,
    deliveredAt: null, cancelledAt: null, startedAt: null, repairCompletedAt: null,
    qualityStatus: '', createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function createDb(order) {
  const state = { order, judgments: [], audits: [] };
  const db = {
    state,
    $transaction: async (callback) => callback(db),
    $queryRaw: async () => [],
    repairOrder: { findFirst: async () => state.order },
    aiJudgment: {
      async findMany({ where }) {
        return state.judgments.filter((row) => {
          if (where.orderId && row.orderId !== where.orderId) return false;
          if (where.stage && row.stage !== where.stage) return false;
          if (where.kind && where.kind.in && !where.kind.in.includes(row.kind)) return false;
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

function aiReply(lines) {
  return async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ lines }) } }] })
  });
}

test.beforeEach(() => {
  priceRows = [];
});

test.after(async () => {
  await prisma.$disconnect();
});

test('AI 只出报价草稿：缺名称、缺依据、编造依据的行被丢弃，AI 给的价格一律不用', () => {
  const facts = quoteDraft.draftFacts(baseOrder());
  const draft = quoteDraft.parseDraft(JSON.stringify({
    lines: [
      {
        name: '更换前刹车片', partAdvice: '品牌件，规格以门店常用件为准', laborAdvice: '拆卸更换并调整',
        source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high',
        price: 380, priceCents: 38000, amount: 380
      },
      { name: '更换刹车盘', source: 'precheck', sourceItemName: '刹车盘厚度', basis: '预检未记录', confidence: 'medium' },
      { name: '刹车油更换', source: 'precheck', sourceItemName: '刹车片厚度', basis: '', confidence: 'low' },
      { name: '正时罩盖渗漏处理', partAdvice: '密封垫', laborAdvice: '拆罩盖更换密封垫', source: 'vehicle', sourceItemName: '', basis: '该车型常见渗漏', confidence: 'medium' },
      { name: '刹车片厚度', source: 'vehicle', sourceItemName: '', basis: '与检测发现重名', confidence: 'medium' },
      { name: '四轮定位', source: 'precheck', sourceItemName: '刹车片厚度', basis: '换片后需定位', confidence: 'high' },
      { name: '四轮定位', source: 'precheck', sourceItemName: '刹车片厚度', basis: '重复行', confidence: 'high' }
    ]
  }), facts);

  assert.deepEqual(draft.lines.map((item) => item.name), ['更换前刹车片', '正时罩盖渗漏处理', '四轮定位']);
  assert.equal(draft.lines[0].sourceItemName, '刹车片厚度');
  assert.equal(draft.lines[1].source, 'vehicle');
  assert.deepEqual(draft.undecided, ['更换刹车盘', '刹车油更换', '刹车片厚度']);
  // 草稿里没有任何价格字段：AI 不定价。
  draft.lines.forEach((line) => {
    assert.deepEqual(Object.keys(line).sort(), ['basis', 'confidence', 'laborAdvice', 'name', 'partAdvice', 'source', 'sourceItemName']);
  });
  assert.match(quoteDraft.buildPrompt(facts), /你不定价/);
});

test('AI 草稿不产出检测/检查类项目，提示词要求合并进深度诊断/拆检费', () => {
  const facts = quoteDraft.draftFacts(baseOrder());
  const draft = quoteDraft.parseDraft(JSON.stringify({
    lines: [
      {
        name: '灯光检查', source: 'precheck', sourceItemName: '刹车片厚度',
        basis: '预检发现灯光异常', confidence: 'high'
      },
      {
        name: '拆检正时罩盖', source: 'precheck', sourceItemName: '刹车片厚度',
        basis: '拆检后确认', confidence: 'medium'
      },
      {
        name: '左前大灯检查与近光灯泡更换', source: 'precheck', sourceItemName: '刹车片厚度',
        basis: '检查后更换灯泡', confidence: 'high'
      }
    ]
  }), facts);

  assert.deepEqual(draft.lines.map((item) => item.name), ['左前大灯检查与近光灯泡更换']);
  assert.deepEqual(draft.undecided, ['灯光检查', '拆检正时罩盖']);
  const prompt = quoteDraft.buildPrompt(facts);
  assert.match(prompt, /检测\/检查类项目/);
  assert.match(prompt, /深度诊断\/拆检费/);
});

test('历史草稿夹带检测/检查类项目时读取隐藏，并允许按当前检测事实重新起草', async () => {
  const order = baseOrder();
  const db = createDb(order);
  const facts = quoteDraft.draftFacts(order);
  db.state.judgments.push({
    id: 'old_check', orderId: 'o1', stage: 'quote', kind: 'quote_line', targetKey: '灯光检查',
    inputHash: aiJudgments.inputHashOf(facts),
    payload: {
      name: '灯光检查', partAdvice: '', laborAdvice: '',
      source: 'precheck', sourceItemName: '刹车片厚度'
    },
    reason: '预检发现灯光异常', confidence: 'high', risk: 'price', status: 'pending',
    decidedById: '', decidedByName: '', decidedAt: null, decisionNote: '', override: null,
    createdAt: new Date(), updatedAt: new Date()
  });

  const hidden = await quoteDraft.getDraft('o1', AUTH, { client: db });
  assert.equal(hidden.generated, false);
  assert.deepEqual(hidden.judgments, []);

  let called = 0;
  const regenerated = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: async () => {
      called += 1;
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                lines: [{
                  name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换',
                  source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
                }]
              })
            }
          }]
        })
      };
    }
  });
  assert.equal(called, 1, '没有有效草稿时重新调用 AI');
  assert.deepEqual(regenerated.judgments.map((item) => item.name), ['更换前刹车片']);
});

test('AI 推荐改判不能改成检测/检查类项目', async () => {
  const db = createDb(baseOrder());
  const view = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([{
      name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换',
      source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
    }])
  });
  const judgmentId = view.judgments[0].judgmentId;
  await assert.rejects(
    () => quoteDraft.decideDraftItem('o1', judgmentId, {
      action: 'override', name: '灯光检查', laborAdvice: '检查灯光'
    }, AUTH, { client: db }),
    /属于检测\/检查项目.*深度诊断\/拆检费/
  );
  assert.equal(db.state.judgments[0].status, 'pending');
});

test('报价草稿必须逐项过目：涉及价格，不允许批量确认，且确认前不写入报价业务数据', async () => {
  const db = createDb(baseOrder());
  const view = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([{
      name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换并调整',
      source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
    }])
  });

  assert.equal(view.judgments.length, 1);
  const judgment = view.judgments[0];
  assert.equal(judgment.name, '更换前刹车片');
  assert.equal(judgment.risk, 'price');
  assert.equal(judgment.requiresIndividualReview, true);
  assert.equal(judgment.status, 'pending');
  assert.equal(judgment.photoId, 'p1', '依据照片来自本单已确认说明的检测照片');
  assert.equal(judgment.priceHint, null, '没有本店历史价格时不给任何价格');
  assert.equal(db.state.order.quotes.length, 0, '草稿不写入报价');

  // 确认只改判断状态：报价行仍要店员填写并发出才写入业务数据。
  const accepted = await quoteDraft.decideDraftItem('o1', judgment.judgmentId, { action: 'accept' }, AUTH, { client: db });
  assert.equal(accepted.judgment.status, 'accepted');
  assert.equal(accepted.judgment.decidedByName, '陈师傅');
  assert.equal(db.state.order.quotes.length, 0);
  assert.match(db.state.audits[db.state.audits.length - 1].text, /确认了报价环节的 AI 判断/);

  // 已拍板的判断不能改判。
  await assert.rejects(() => quoteDraft.decideDraftItem('o1', judgment.judgmentId, { action: 'reject' }, AUTH, { client: db }), /不能改判/);
});

test('价格区间只来自本店历史报价：给区间和依据，不给定值', async () => {
  priceRows = [priceRow('更换前刹车片', 38000), priceRow('更换前刹车片', 42000, new Date('2026-12-10T00:00:00Z'))];
  const db = createDb(baseOrder());
  const view = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([
      {
        name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换并调整',
        source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
      },
      {
        name: '四轮定位', partAdvice: '', laborAdvice: '调整前束与外倾',
        source: 'precheck', sourceItemName: '刹车片厚度', basis: '换片后需定位', confidence: 'medium'
      }
    ])
  });

  const brake = view.judgments.find((item) => item.name === '更换前刹车片');
  assert.deepEqual(brake.priceHint, {
    minCents: 38000, maxCents: 42000, avgCents: 40000, lastCents: 42000, sampleCount: 2
  });
  assert.equal(view.judgments.find((item) => item.name === '四轮定位').priceHint, null);
  assert.equal(db.state.judgments[0].payload.price, undefined, '判断里不存任何价格');
});

test('同一份检测事实已有草稿时复用；店员否决的同一输入不再重试；改判记录店员自己的处置', async () => {
  const db = createDb(baseOrder());
  const first = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([{
      name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换',
      source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
    }])
  });
  const judgmentId = first.judgments[0].judgmentId;
  await quoteDraft.decideDraftItem('o1', judgmentId, { action: 'reject', note: '车主只要求检查' }, AUTH, { client: db });

  let called = 0;
  const reused = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: async () => { called += 1; return { ok: true, json: async () => ({ choices: [{ message: { content: '{"lines":[]}' } }] }) }; }
  });
  assert.equal(called, 0, '已有草稿时不重复调用 AI');
  assert.equal(reused.reused, true);
  assert.equal(reused.judgments[0].status, 'rejected');

  // 明确要求重来才重新生成；已被否决的同一输入不再写入。
  const forced = await quoteDraft.draftQuote('o1', { force: true }, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([
      {
        name: '更换前刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换',
        source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检发现磨损接近极限', confidence: 'high'
      },
      {
        name: '更换后刹车片', partAdvice: '品牌件', laborAdvice: '拆卸更换',
        source: 'precheck', sourceItemName: '刹车片厚度', basis: '后片同样磨损', confidence: 'medium'
      }
    ])
  });
  assert.equal(forced.reused, false);
  assert.equal(forced.skipped, 1, '被否决的同一输入不再重试');
  const second = forced.judgments.find((item) => item.name === '更换后刹车片');
  const override = await quoteDraft.decideDraftItem('o1', second.judgmentId, {
    action: 'override', name: '更换后刹车片（含手刹调整）', laborAdvice: '拆卸更换并调整手刹'
  }, AUTH, { client: db });
  assert.equal(override.judgment.status, 'rejected');
  assert.equal(override.judgment.overridden, true);
  assert.equal(override.judgment.override.name, '更换后刹车片（含手刹调整）');
});

test('草稿依据含已授权拆检结论；未授权或未记录异常的部位不作为依据', async () => {
  const order = baseOrder({
    diagnosticAuthorizations: [
      { id: 'da1', kind: 'disassembly', status: 'confirmed', amountCents: 20000 },
      { id: 'da2', kind: 'disassembly', status: 'pending', amountCents: 10000 }
    ],
    teardownItems: [
      { id: 't1', part: '前刹车分泵', result: 'abnormal', finding: '活塞卡滞', photoId: 'p2', authorizationId: 'da1' },
      { id: 't2', part: '刹车盘', result: 'abnormal', finding: '未授权部位', photoId: '', authorizationId: 'da2' },
      { id: 't3', part: '转向拉杆', result: 'normal', finding: '', photoId: '', authorizationId: 'da1' }
    ],
    photos: [
      { id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', stage: 'inspect' },
      { id: 'p2', caption: '分泵活塞卡滞', captionStatus: 'confirmed', stage: 'teardown' }
    ]
  });
  const db = createDb(order);
  const view = await quoteDraft.getDraft('o1', AUTH, { client: db });
  assert.deepEqual(view.findings.map((item) => `${item.source}:${item.name}`), [
    'precheck:刹车片厚度', 'teardown:前刹车分泵'
  ]);
  assert.equal(view.findings[1].photoId, 'p2');

  const drafted = await quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([
      {
        name: '更换前刹车分泵', partAdvice: '原厂件', laborAdvice: '拆卸分泵并排气',
        source: 'teardown', sourceItemName: '前刹车分泵', basis: '拆检发现活塞卡滞', confidence: 'high'
      },
      {
        name: '更换刹车盘', partAdvice: '', laborAdvice: '',
        source: 'teardown', sourceItemName: '刹车盘', basis: '未授权部位不作为依据', confidence: 'medium'
      }
    ])
  });
  assert.deepEqual(drafted.judgments.map((item) => item.name), ['更换前刹车分泵']);
  assert.equal(drafted.judgments[0].sourceLabel, '拆检结论');
  assert.deepEqual(drafted.undecided, ['更换刹车盘']);
});

test('AI 不可用时手工流程不受影响；预检未完成或主报价已确认时不能起草', async () => {
  const db = createDb(baseOrder());
  await assert.rejects(() => quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: { enabled: false, baseUrl: '', apiKey: '' }
  }), (error) => error.status === 503 && error.code === 'AI_NOT_CONFIGURED');
  assert.equal(db.state.judgments.length, 0);
  const view = await quoteDraft.getDraft('o1', AUTH, { client: db });
  assert.equal(view.generated, false);
  assert.equal(view.judgments.length, 0);

  const notPrechecked = createDb(baseOrder({ precheckCompletedAt: null }));
  await assert.rejects(() => quoteDraft.draftQuote('o1', {}, AUTH, {
    client: notPrechecked, aiConfig: AI_CONFIG, fetchImpl: aiReply([])
  }), /请先完成预检/);

  const confirmed = createDb(baseOrder({
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', totalCents: 10000, lines: [] }]
  }));
  await assert.rejects(() => quoteDraft.draftQuote('o1', {}, AUTH, {
    client: confirmed, aiConfig: AI_CONFIG, fetchImpl: aiReply([])
  }), /车主已确认的主报价不能修改/);
  assert.equal((await quoteDraft.getDraft('o1', AUTH, { client: confirmed })).canDraft, false);
});

test('AI 返回无法解析的内容时明确报错，不写入任何判断', async () => {
  const db = createDb(baseOrder());
  await assert.rejects(() => quoteDraft.draftQuote('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '抱歉，我无法给出报价' } }] }) })
  }), (error) => error.status === 502 && error.code === 'AI_INVALID_RESPONSE');
  assert.equal(db.state.judgments.length, 0);
});
