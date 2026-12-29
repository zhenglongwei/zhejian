const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const { orderSummary } = require('../src/services/agent/workflow-tools');
const { buildSystemPrompt } = require('../src/services/agent/prompt');
const { stringifyResult } = require('../src/services/agent/runtime');
const { runAgent } = require('../src/services/agent/agent-service');

function installWx() {
  const store = {};
  global.wx = {
    getStorageSync: (key) => store[key],
    setStorageSync: (key, value) => { store[key] = value; },
    getStorage: ({ key, success }) => { if (success && store[key] !== undefined) success({ data: store[key] }); },
    setStorage: ({ key, data, success }) => { store[key] = data; if (success) success(); return Promise.resolve(); },
    removeStorageSync: (key) => { delete store[key]; },
    showToast: () => {},
    offNetworkStatusChange: () => {},
    onNetworkStatusChange: () => {}
  };
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['owner'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
}

function loadPage(relPath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relPath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        target[parts[i]] = target[parts[i]] || {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  return page;
}

test('后端 orderSummary 与 prompt 完整携带车辆规格（含变速箱/排量/发动机型号/年款/车架号）', () => {
  const summary = orderSummary({
    id: 'o1',
    plateNumber: '浙ATEST6',
    ownerRequest: '换挡顿挫',
    intakeMileage: 32000,
    vehicle: {
      brand: '大众', model: '高尔夫', modelYear: '2016',
      gearbox: '5挡手动', displacement: '1.4T', engineModel: 'EA211', chassisCode: 'MQB',
      vin: 'LSVTEST123456789'
    }
  });
  assert.equal(summary.gearbox, '5挡手动');
  assert.equal(summary.displacement, '1.4T');
  assert.equal(summary.engineModel, 'EA211');
  assert.equal(summary.chassisCode, 'MQB');

  const prompt = buildSystemPrompt({
    order: {}, summary, precheck: { groups: [], custom: [], abnormal: [], gaps: [] },
    stages: {}, memory: { recentTurns: [] }, toolCatalog: '',
    page: { node: 'precheck', summary: '预检中', fields: { '页面备注': '页面刚改还没保存' } }
  });
  assert.match(prompt, /变速箱 5挡手动/);
  assert.match(prompt, /排量 1\.4T/);
  assert.match(prompt, /2016款/);
  assert.match(prompt, /LSVTEST123456789/);
  assert.match(prompt, /页面备注：页面刚改还没保存/);
  assert.match(prompt, /绝不能说成「页面没有」/);
});

test('runAgent 把 page.fields 中非落库的车辆草稿值透传给模型，且不会静默写入车辆表', async () => {
  const store = 's1';
  const auth = { storeId: store, employeeId: 'u1', actorName: '测试', roles: ['owner'] };
  const order = {
    id: 'o1', storeId: store, plateNumber: '浙ATEST6', ownerRequest: '异响', intakeMileage: 10000,
    workflowStatus: 'prechecking', quotes: [], inspectionItems: [], photos: [], diagnosticAuthorizations: [],
    teardownItems: [], repairWorks: [], precheckReports: [], teardownReports: [], cases: [],
    vehicle: { brand: '大众', model: '高尔夫', gearbox: null }
  };
  let seenSystem = '';
  const intakeWrites = [];
  const db = {
    assistantMessage: {
      findFirst: async () => null,
      findMany: async () => [],
      create: async ({ data }) => Object.assign({ id: 'm_' + Math.random(), createdAt: new Date() }, data),
      update: async () => null
    }
  };
  const services = {
    roadTestRequired: () => false,
    orderService: {
      loadOrder: async () => order,
      updateIntake: async (id, payload) => { intakeWrites.push(payload); return order; }
    }
  };
  await runAgent(auth, {
    orderId: 'o1',
    node: 'precheck',
    text: '这台车是什么变速箱？',
    page: { node: 'precheck', fields: { '变速箱（页面当前值）': '5挡手动', '发动机型号': 'EA211' } }
  }, {
    db,
    services,
    confirmSecret: 'sec',
    callModel: async ({ messages }) => {
      if (!seenSystem) {
        const sys = messages.find((m) => m.role === 'system');
        seenSystem = sys ? sys.content : '';
      }
      return { content: '页面上显示的是 5挡手动。', toolCalls: [] };
    }
  });
  assert.match(seenSystem, /变速箱（页面当前值）：5挡手动/);
  assert.match(seenSystem, /发动机型号：EA211/);
  assert.equal(intakeWrites.filter((p) => p && p.gearbox).length, 0, 'AI 读取页面草稿不得自动落库变速箱');
});

test('工具回执超长时保留 data 主体字段，不再掏空成只剩 truncated 的空壳', () => {
  const bigRows = Array.from({ length: 200 }, (_, i) => ({
    name: `检查项目${i}`, result: 'abnormal', note: '这是一段比较长的检查说明，用来撑大回执体积。'.repeat(6)
  }));
  const text = stringifyResult({ ok: true, receipt: '读取成功', data: { gearbox: '5挡手动', engineModel: 'EA211', rows: bigRows } });
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.data.gearbox, '5挡手动');
  assert.equal(parsed.data.engineModel, 'EA211');
  assert.ok(Array.isArray(parsed.data.rows) && parsed.data.rows.length >= 3, '长数组应保留前半部分样本');
  assert.ok(text.length <= 24500, `回执应控制在预算内，实际 ${text.length}`);
});

test('8 个节点页面的 buildAgentScene 都输出当前页面 fields，未保存值也能被 AI 拿到', () => {
  installWx();
  try {
    // 1. 预检：车架号解析出的变速箱未点保存，页面 intake 有值
    const inspect = loadPage('pages/inspect/index.js');
    inspect.setData({
      order: { id: 'o1' },
      orderId: 'o1',
      intake: { plate: '浙ATEST6', gearbox: '5挡手动', displacement: '1.4T', modelYear: '2016', demand: '变速箱异响' }
    });
    const sInspect = inspect.buildAgentScene();
    assert.equal(sInspect.fields['变速箱（页面当前值）'], '5挡手动');
    assert.equal(sInspect.fields['变速箱'], '5挡手动');
    assert.equal(sInspect.fields['排量'], '1.4T');

    // 2. 报价：超过 15 行的第 18 行也必须进入 fields
    const quote = loadPage('pages/quote/edit/index.js');
    quote.setData({
      orderId: 'o1', order: { id: 'o1' },
      lines: Array.from({ length: 18 }, (_, i) => ({ name: i === 17 ? '第18项摆臂更换' : `项目${i}`, qty: 1, priceText: '100' })),
      totalText: '1800'
    });
    assert.match(quote.buildAgentScene().fields['页面报价行全部明细（非仅前 15 项）'], /第18项摆臂更换/);

    // 3. 拆检
    const teardown = loadPage('pages/teardown/index.js');
    teardown.setData({
      orderId: 'o1', order: { id: 'o1' },
      itemForm: { visible: true, part: '变速箱壳体', reason: '异响', inspectTarget: '' },
      authForm: { amountYuan: '300', feeTerms: '按项', risks: '可能需换总成' }
    });
    const sTeardown = teardown.buildAgentScene({ orderId: 'o1', items: [{ part: '变速箱总成', authorizationStatus: 'confirmed', finding: '内部磨损' }], counts: {} });
    assert.match(sTeardown.fields['拆检部位明细（全部，非仅前 4 项）'], /内部磨损/);
    assert.match(sTeardown.fields['页面新部位表单未保存输入'], /变速箱壳体/);

    // 4. 施工留证
    const work = loadPage('pages/work-evidence/index.js');
    work.setData({
      orderId: 'o1',
      order: { id: 'o1', gearbox: '5挡手动' },
      items: [{ name: '更换离合器片', completedAt: '', note: '已拆到变速箱发现压盘磨损' }]
    });
    assert.match(work.buildAgentScene().fields['施工项目当前页面明细（全部，含未保存说明）'], /压盘磨损/);

    // 5. 竣工检验
    const completion = loadPage('pages/completion/index.js');
    completion.setData({
      orderId: 'o1', order: { id: 'o1' },
      certificateMode: 'yes', certificateNo: 'ZJ-2026-888', certificateNote: '纸质合格证已盖章',
      roadTestResult: '路试 3 公里无异常'
    });
    const fCompletion = completion.buildAgentScene().fields;
    assert.equal(fCompletion['合格证编号'], 'ZJ-2026-888');
    assert.equal(fCompletion['路试结论（页面输入值）'], '路试 3 公里无异常');

    // 6. 结算
    const settlement = loadPage('pages/settlement/index.js');
    settlement.setData({
      orderId: 'o1', order: { id: 'o1' }, discountReason: '老客户减免工时费 50 元', note: '线下扫码已付'
    });
    const fSettle = settlement.buildAgentScene().fields;
    assert.equal(fSettle['减免原因（页面当前值）'], '老客户减免工时费 50 元');
    assert.equal(fSettle['结算备注（页面当前值）'], '线下扫码已付');

    // 7. 交车
    const handover = loadPage('pages/handover/index.js');
    handover.setData({
      orderId: 'o1', order: { id: 'o1' },
      cleaned: true, cleaningDone: true, note: '随车物品已当面点清', fuelLevel: '满箱'
    });
    const fHand = handover.buildAgentScene().fields;
    assert.equal(fHand['工具无遗留，随车物品已核对'], '已勾选');
    assert.equal(fHand['交车备注（页面当前值）'], '随车物品已当面点清');

    // 8. 工单详情
    const detail = loadPage('pages/order/detail/index.js');
    detail.orderId = 'o1';
    detail.setData({ order: { id: 'o1', workflowLabel: '施工中', gearbox: '5挡手动', displacement: '1.4T' } });
    assert.equal(detail.buildAgentScene().fields['变速箱'], '5挡手动');
  } finally {
    delete global.wx;
    delete global.Page;
    delete global.getApp;
  }
});
