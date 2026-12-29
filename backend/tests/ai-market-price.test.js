const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const aiAlerts = require('../src/services/ai-alert-service');
const aiJudgments = require('../src/services/ai-judgment-service');
const marketPrices = require('../src/services/market-price-service');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const COVERAGE_AI_OFF = { enabled: false, baseUrl: '', apiKey: '' };
const QWEN_AI = { enabled: true, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'test-qwen', model: 'qwen-plus', timeoutMs: 5000 };
const DOUBAO_AI = { enabled: true, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'test-ark', model: 'doubao-test-model', timeoutMs: 5000 };
const HUNYUAN_AI = { enabled: true, baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', apiKey: 'test-hunyuan', model: 'hunyuan-turbo', timeoutMs: 5000 };

function baseOrder() {
  return {
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', modelYear: '2019', displacement: '1.5L' },
    store: { name: '测试店', address: '杭州市余杭区', phone: '0571-88888888' },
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

function quotePayload(priceCents, extra = {}) {
  return {
    quote: {
      kind: 'main',
      lines: [Object.assign({
        name: '更换前刹车片', price: priceCents, supplyType: 'parts',
        partBrand: '博世', partModel: '原厂配套', partSource: 'store',
        warranty: '1年 / 2万公里', photoId: 'p1', note: '含工时'
      }, extra)]
    }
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
        const row = Object.assign({ status: 'pending', decidedById: '', decidedByName: '', decidedAt: null, decisionNote: '', override: null, createdAt: new Date(), updatedAt: new Date() }, data);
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

function qwenReply(payload) {
  return {
    ok: true,
    async json() {
      return { output: { choices: [{ message: { content: JSON.stringify(payload) } }] } };
    }
  };
}

function openAiReply(payload) {
  return {
    ok: true,
    async json() {
      return { choices: [{ message: { content: JSON.stringify(payload) } }] };
    }
  };
}

function sampleModelPayload(overrides = {}) {
  return Object.assign({
    found: true,
    tierLabel: '原厂件含工时',
    rangeLowYuan: 380,
    rangeHighYuan: 680,
    typicalYuan: 530,
    supportLevel: 'weak',
    supportSummary: '有原厂件和质保，但未写具体型号、少电子复位',
    highScenario: { channel: '4S店', priceText: '¥880–¥1050', priceYuan: 1050 },
    confidence: 'high'
  }, overrides);
}

function marketOptions(db, fetchImpl, overrides = {}) {
  return Object.assign({
    client: db,
    aiConfig: COVERAGE_AI_OFF,
    marketAiConfig: QWEN_AI,
    marketProviders: { doubao: null, hunyuan: null },
    fetchImpl,
    city: '杭州'
  }, overrides);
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

test('抽屉手动查市场价：纯模型回复（千问通道不联网），800 元刹车片高于上限给出价格事实与理由结论并逐项留痕', async () => {
  const db = createDb();
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return qwenReply(sampleModelPayload());
  };
  const view = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(80000), AUTH, marketOptions(db, fetchImpl));

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].body.parameters.enable_search, false, '千问纯模型必须 enable_search:false');
  assert.equal(fetchCalls[0].body.parameters.search_options, undefined, '不得携带任何搜索参数');

  const marketItems = view.alerts.filter((item) => item.type === 'price_above_market');
  assert.equal(marketItems.length, 1);
  const item = marketItems[0];
  assert.equal(item.typeLabel, '价格偏高参考');
  assert.equal(item.risk, 'price');
  assert.equal(item.requiresIndividualReview, true);
  assert.equal(item.persisted, true);
  assert.equal(item.title, '「更换前刹车片」报价偏高');
  assert.equal(item.market.priceText, '¥800');
  assert.equal(item.market.typicalText, '¥530');
  assert.equal(item.market.rangeText, '¥380–¥680');
  assert.equal(item.market.abovePct, 51, '800 相对均价 530 高出约 51%');
  assert.equal(item.market.mode, 'model');
  assert.equal(item.market.provider, 'qwen');
  assert.equal(item.market.providerLabel, '通义千问');
  assert.match(item.reason, /通义千问参考均价/);
  assert.equal(item.market.supportLevel, 'weak');
  assert.equal(item.market.supportLabel, '理由偏弱');
  assert.match(item.market.supportSummary, /未写具体型号/);
  assert.equal(item.market.highEndChannel, '4S店');
  assert.equal(item.market.highEndPriceText, '¥880–¥1050');
  assert.equal('talkScript' in item.market, false, '不再生成车主话术');
  assert.equal('checkPoints' in item.market, false, '不再返回冗长核对清单');
  assert.equal('highCases' in item.market, false, '不再返回高价场景段落');
  assert.equal(view.counts.batchable, 0);

  // 店员改价低于区间上限后：普通重新检查立即用缓存复算（不调模型），预警消失。
  const lowered = await aiAlerts.scanAlerts('o1', quotePayload(55000), AUTH, { client: db, aiConfig: COVERAGE_AI_OFF });
  assert.equal(fetchCalls.length, 1, '普通扫描只读缓存，绝不调模型');
  assert.equal(lowered.alerts.some((entry) => entry.type === 'price_above_market'), false);
});

test('缓存复用与价格上调联动：首次低于上限不报，上调超上限用缓存立即报；手动查价复用新鲜缓存', async () => {
  const db = createDb();
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return qwenReply(sampleModelPayload());
  };

  const within = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(60000), AUTH, marketOptions(db, fetchImpl));
  assert.equal(within.alerts.some((item) => item.type === 'price_above_market'), false, '均价附近（600 元，低于 662 阈值）不报');

  const raised = await aiAlerts.scanAlerts('o1', quotePayload(90000), AUTH, { client: db, aiConfig: COVERAGE_AI_OFF });
  assert.equal(fetchCount, 1, '改价重算直接复用缓存区间，不重复调模型');
  const raisedMarket = raised.alerts.find((item) => item.type === 'price_above_market');
  assert.ok(raisedMarket, '价格调到区间上限以上后基于缓存立刻出现提醒');

  const marketOnly = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(90000), AUTH, marketOptions(db, fetchImpl));
  assert.equal(marketOnly.alerts.filter((item) => item.type === 'price_above_market').length, 1, '同一报价重复查不重复生成同输入判断');
  assert.equal(fetchCount, 1, '7 天新鲜缓存内重复点查不重复调模型');

  const confirmed = await aiJudgments.decideJudgment('o1', raisedMarket.judgmentId, {
    action: 'accept', note: '已向车主说明品牌件与工时差异'
  }, AUTH, { client: db });
  assert.equal(confirmed.status, 'accepted');
  assert.ok(db.state.audits.length >= 1);
});

test('模型区间缺失、found=false 或全部供应商接口异常时：不生成假价格预警，原有本地漏项预警照常给出', async () => {
  for (const mode of ['not_found', 'bad_range', 'http_error', 'bad_json']) {
    marketPrices.clearCache();
    const db = createDb();
    db.state.order.inspectionItems.push({ id: 'i2', name: '变速箱油底壳渗漏', result: 'abnormal', handling: 'now', bodyPart: '底盘', note: '渗油明显', photoId: '' });
    const fetchImpl = async () => {
      if (mode === 'http_error') return { ok: false, status: 502, json: async () => ({}) };
      if (mode === 'not_found') return qwenReply({ found: false });
      if (mode === 'bad_range') return qwenReply(sampleModelPayload({ rangeLowYuan: 900, rangeHighYuan: 400 }));
      return { ok: true, json: async () => ({ output: { choices: [{ message: { content: '模型没有按约定输出JSON' } }] } }) };
    };
    const view = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(88000), AUTH, marketOptions(db, fetchImpl));
    assert.equal(view.alerts.some((item) => item.type === 'price_above_market'), false, `${mode} 不得生成假区间`);
    assert.match(view.marketMessage, /未生成价格参考/);
    assert.ok(view.alerts.some((item) => item.type === 'missing_item' && item.targetKey === '变速箱油底壳渗漏'), `${mode} 原有漏项预警照常给出`);
    assert.equal(view.aiUsed, false);
  }
});

test('模型降级链：默认优先用豆包（OpenAI 兼容接口、纯模型不联网、关闭思考），豆包成功后不再调用千问与混元', async () => {
  const db = createDb();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.Authorization });
    return openAiReply(sampleModelPayload());
  };
  const options = marketOptions(db, fetchImpl, {
    marketAiConfig: QWEN_AI,
    marketProviders: { doubao: DOUBAO_AI, qwen: QWEN_AI, hunyuan: HUNYUAN_AI }
  });
  const view = await aiAlerts.scanAlerts('o1', Object.assign(quotePayload(80000), { includeMarket: true }), AUTH, options);

  assert.equal(calls.length, 1, '豆包可用时只调一次豆包');
  assert.equal(calls[0].url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.equal(calls[0].auth, 'Bearer test-ark');
  assert.equal(calls[0].body.model, 'doubao-test-model');
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' }, '豆包关闭思考链以保证秒级响应');
  assert.equal(calls[0].body.enable_search, undefined);
  assert.equal(calls[0].body.tools, undefined, '豆包请求绝不携带联网搜索工具');
  assert.ok(!JSON.stringify(calls[0].body).includes('80000'), 'prompt 不含本单金额');

  const item = view.alerts.find((entry) => entry.type === 'price_above_market');
  assert.ok(item, '800 元应被豆包均价区间识别为偏高');
  assert.equal(item.market.provider, 'doubao');
  assert.equal(item.market.providerLabel, '豆包大模型');
  assert.match(item.reason, /豆包大模型参考均价/);
});

test('模型降级链：豆包超时/报错自动回落千问；豆包与千问都失败再回落腾讯混元', async () => {
  // 1) 豆包 HTTP 400（如接入点关闭）→ 千问接手成功
  {
    const db = createDb();
    const seenUrls = [];
    const fetchImpl = async (url, init) => {
      seenUrls.push(url);
      const body = JSON.parse(init.body);
      if (url.includes('volces.com')) return { ok: false, status: 400, json: async () => ({ error: { message: 'endpoint closed' } }) };
      assert.equal(body.parameters.enable_search, false, '回落千问也必须不联网');
      return qwenReply(sampleModelPayload({ rangeLowYuan: 400, rangeHighYuan: 700, typicalYuan: 540 }));
    };
    const view = await aiAlerts.scanAlerts('o1', Object.assign(quotePayload(80000), { includeMarket: true }), AUTH,
      marketOptions(db, fetchImpl, { marketProviders: { doubao: DOUBAO_AI, qwen: QWEN_AI, hunyuan: HUNYUAN_AI } }));
    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls[0].includes('volces.com'));
    assert.ok(seenUrls[1].includes('dashscope.aliyuncs.com'));
    const item = view.alerts.find((entry) => entry.type === 'price_above_market');
    assert.equal(item.market.providerLabel, '通义千问');
    assert.equal(item.market.typicalText, '¥540');
  }

  // 2) 豆包超时（AbortController 触发）+ 千问 502 → 混元接手成功
  {
    marketPrices.clearCache();
    const db = createDb();
    const seenUrls = [];
    const fetchImpl = async (url, init) => {
      seenUrls.push(url);
      if (url.includes('volces.com')) {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (url.includes('dashscope.aliyuncs.com')) return { ok: false, status: 502, json: async () => ({}) };
      return openAiReply(sampleModelPayload({ rangeLowYuan: 420, rangeHighYuan: 700, typicalYuan: 560 }));
    };
    const t0 = Date.now();
    const view = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(80000), AUTH, marketOptions(db, fetchImpl, {
      marketProviders: {
        doubao: Object.assign({}, DOUBAO_AI, { timeoutMs: 250 }),
        qwen: Object.assign({}, QWEN_AI, { timeoutMs: 2000 }),
        hunyuan: HUNYUAN_AI
      }
    }));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 3000, `豆包超时后应快速降级，实际耗时 ${elapsed}ms`);
    assert.equal(seenUrls.length, 3);
    assert.ok(seenUrls[2].includes('hunyuan.cloud.tencent.com'));
    const item = view.alerts.find((entry) => entry.type === 'price_above_market');
    assert.equal(item.market.providerLabel, '腾讯混元');
    assert.equal(item.market.typicalText, '¥560');
  }
});

test('提交前预检 includeMarket:true：纯模型核对 800 元刹车片；抽屉手动查同样纯模型且复用缓存不再重复调模型', async () => {
  const db = createDb();
  let fetchCount = 0;
  const bodies = [];
  const fetchImpl = async (url, init) => {
    fetchCount += 1;
    const body = JSON.parse(init.body);
    bodies.push(body);
    assert.notEqual((body.parameters || body).enable_search, true, '任何通道都不得开启联网搜索');
    return qwenReply(sampleModelPayload({
      highScenario: { channel: '部分4S店或品牌专修', priceText: '¥900–¥1050', priceYuan: 1050, note: '原厂配件含工时与原厂质保' }
    }));
  };
  const options = marketOptions(db, fetchImpl);

  const preflight = await aiAlerts.scanAlerts('o1', Object.assign(quotePayload(80000), { includeMarket: true }), AUTH, options);
  assert.equal(fetchCount, 1);
  const marketItems = preflight.alerts.filter((item) => item.type === 'price_above_market');
  assert.equal(marketItems.length, 1);
  assert.equal(marketItems[0].market.mode, 'model');
  assert.equal(marketItems[0].market.highEndPriceText, '¥900–¥1050');
  assert.match(marketItems[0].reason, /AI 行业行情估算/);
  assert.ok(!JSON.stringify(bodies[0]).includes('80000'), 'prompt 不应把本单报价金额写给模型');

  const normal = await aiAlerts.scanAlerts('o1', quotePayload(80000), AUTH, marketOptions(db, fetchImpl));
  assert.equal(fetchCount, 1, '普通扫描只读缓存');
  assert.equal(normal.alerts.some((item) => item.type === 'price_above_market'), true);

  const manual = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(82000), AUTH, options);
  assert.equal(fetchCount, 1, '抽屉手动查复用新鲜纯模型缓存，不重复调模型');
  const manualAlert = manual.alerts.find((item) => item.type === 'price_above_market');
  assert.equal(manualAlert.market.mode, 'model');
  assert.equal(manualAlert.market.priceText, '¥820', '卡片按本单最新报价展示');
});

test('区间上限偏宽时按基准均价 1.25 倍提示偏高；未超区间且低于均价 1.25 倍时不扰民', async () => {
  const db = createDb();
  const fetchImpl = async () => qwenReply(sampleModelPayload({ rangeLowYuan: 380, rangeHighYuan: 900, typicalYuan: 730, highScenario: null }));
  const view800 = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(80000), AUTH, marketOptions(db, fetchImpl));
  const item = view800.alerts.find((entry) => entry.type === 'price_above_market');
  assert.ok(item, '800 元虽低于上限 900，但超过基准均价（min(730, 中位640)=640）的 1.25 倍应提示');
  assert.match(item.reason, /比常见均价高出约/);

  marketPrices.clearCache();
  const view580 = await aiAlerts.scanMarketPriceAlerts('o1', quotePayload(58000), AUTH, marketOptions(db, fetchImpl));
  assert.equal(view580.alerts.some((entry) => entry.type === 'price_above_market'), false, '580 元低于 800 阈值不扰民');
});

test('普通扫描未查过均价时不报价格参考，接口只读查询不污染错误态', async () => {
  const db = createDb();
  const view = await aiAlerts.getAlerts('o1', AUTH, { client: db, aiConfig: COVERAGE_AI_OFF });
  assert.equal(view.alerts.some((item) => item.type === 'price_above_market'), false);
});
