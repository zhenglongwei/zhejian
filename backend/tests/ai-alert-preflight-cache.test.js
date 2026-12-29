const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const aiAlerts = require('../src/services/ai-alert-service');
const marketPrices = require('../src/services/market-price-service');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const AI_CONFIG = {
  enabled: true,
  baseUrl: 'https://ai.test/v1',
  apiKey: 'test-key',
  model: 'test-model',
  timeoutMs: 5000
};

function baseOrder() {
  return {
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', modelYear: '2019', displacement: '1.5L' },
    store: { name: '测试店', city: '杭州', address: '杭州市余杭区', phone: '0571-88888888' },
    ownerRequest: '刹车异响', symptomCondition: '冷车时', intakeMileage: 68000,
    precheckCompletedAt: new Date(), precheckMode: 'quick',
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', result: 'abnormal', handling: 'now', bodyPart: '前轮', note: '磨损接近极限', photoId: 'p1' }
    ],
    diagnosticAuthorizations: [], teardownItems: [],
    photos: [{ id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', stage: 'inspect', inspectionItemId: 'i1' }],
    quotes: [], repairWorks: [], report: null,
    deliveredAt: null, cancelledAt: null, startedAt: null, repairCompletedAt: null,
    createdAt: new Date(), updatedAt: new Date()
  };
}

function quotePayload(price, name = '更换前刹车片') {
  return {
    quote: {
      kind: 'main',
      lines: [{
        name,
        price,
        supplyType: 'parts',
        partBrand: '博世',
        partModel: '原厂配套',
        partSource: 'store',
        warranty: '1年 / 2万公里',
        photoId: 'p1',
        note: '含工时'
      }]
    },
    includeMarket: true
  };
}

function createDb() {
  const state = { order: baseOrder(), judgments: [], audits: [] };
  const db = {
    state,
    $transaction: async (callback) => callback(db),
    repairOrder: { findFirst: async () => state.order, findMany: async () => [] },
    store: { findUnique: async () => ({ city: '杭州', intro: '', services: [], capabilities: [] }) },
    aiJudgment: {
      async findMany({ where }) {
        return state.judgments.filter((row) => {
          if (where.orderId && row.orderId !== where.orderId) return false;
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
    auditTrail: { async create({ data }) { state.audits.push(data); return data; } }
  };
  return db;
}

// 同时兼容报价覆盖核对与市场价估算的返回结构；按调用次数计数。
const mixedContent = JSON.stringify({
  coverage: [],
  unbasedLines: [],
  found: true,
  tierLabel: '原厂件含工时',
  rangeLowYuan: 380,
  rangeHighYuan: 680,
  typicalYuan: 530,
  supportLevel: 'weak',
  supportSummary: '有原厂件和质保，但未写具体型号',
  confidence: 'high'
});

function makeFetch(calls) {
  return async (url, init) => {
    calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
    const message = { message: { content: mixedContent } };
    return {
      ok: true,
      async json() {
        return { choices: [message], output: { choices: [message] } };
      }
    };
  };
}

function options(db, calls) {
  return {
    client: db,
    aiConfig: AI_CONFIG,
    marketAiConfig: AI_CONFIG,
    marketProviders: { doubao: null, hunyuan: null },
    fetchImpl: makeFetch(calls),
    city: '杭州'
  };
}

const originalQuoteLineFindMany = prisma.quoteLine.findMany;
prisma.quoteLine.findMany = async () => [];

test.beforeEach(() => {
  marketPrices.clearCache();
});

test.after(() => {
  prisma.quoteLine.findMany = originalQuoteLineFindMany;
  marketPrices.clearCache();
});

test('提交前预检：报价与检测信息未变化时复用上次结果，不再调 AI 也不重复写判断', async () => {
  const db = createDb();
  const calls = [];
  const opts = options(db, calls);

  const first = await aiAlerts.scanAlerts('o1', quotePayload(80000), AUTH, opts);
  assert.equal(calls.length, 2, '首次预检会跑一次覆盖核对和一次市场价估算');
  assert.ok(first.alerts.length > 0);
  const savedCount = db.state.judgments.length;

  const second = await aiAlerts.scanAlerts('o1', quotePayload(80000), AUTH, opts);
  assert.equal(calls.length, 2, '报价、检测等信息未变化，不应再调 AI');
  assert.equal(second.reused, true);
  assert.equal(second.counts.total, first.counts.total);
  assert.equal(db.state.judgments.length, savedCount, '复用结果时不应重复写入判断记录');

  db.state.judgments[0].status = 'accepted';
  db.state.judgments[0].decidedAt = new Date();
  db.state.judgments[0].decidedByName = '陈师傅';
  const afterDecision = await aiAlerts.scanAlerts('o1', quotePayload(80000), AUTH, opts);
  assert.equal(calls.length, 2);
  assert.equal(afterDecision.reused, true);
  assert.equal(afterDecision.counts.accepted, 1, '复用结果也要反映最新的确认/否决状态');

  const changedQuote = await aiAlerts.scanAlerts('o1', quotePayload(68000, '更换前刹车盘'), AUTH, opts);
  assert.equal(changedQuote.reused, undefined);
  assert.ok(calls.length > 2, '报价项目变化后应重新检查');
});

test('提交前预检：检测发现内容变化后重新检查，即使报价没变', async () => {
  const db = createDb();
  const calls = [];
  const opts = options(db, calls);
  const payload = quotePayload(80000);

  await aiAlerts.scanAlerts('o1', payload, AUTH, opts);
  assert.equal(calls.length, 2);

  db.state.order.inspectionItems[0].note = '磨损已到极限，建议立即更换';
  const view = await aiAlerts.scanAlerts('o1', payload, AUTH, opts);
  assert.equal(view.reused, undefined);
  assert.ok(calls.length > 2, '检测发现变化后应重新检查');
});