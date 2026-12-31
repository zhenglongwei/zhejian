const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const aiAlerts = require('../src/services/ai-alert-service');
const aiJudgments = require('../src/services/ai-judgment-service');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };
const AI_CONFIG = { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'qwen-plus', timeoutMs: 1000 };
const AI_OFF = { enabled: false, baseUrl: '', apiKey: '' };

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
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', modelYear: '2019' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', symptomCondition: '冷车起步时', intakeMileage: 68000,
    precheckCompletedAt: new Date(), precheckMode: 'quick',
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', result: 'abnormal', handling: 'now', bodyPart: '前轮', note: '磨损接近极限', photoId: 'p1' },
      { id: 'i2', name: '轮胎花纹', result: 'normal', handling: '', bodyPart: '', note: '', photoId: '' }
    ],
    diagnosticAuthorizations: [{ id: 'da1', kind: 'disassembly', status: 'confirmed', amountCents: 20000 }],
    teardownItems: [
      { id: 't1', part: '前刹车分泵', result: 'abnormal', finding: '活塞卡滞', photoId: 'p2', authorizationId: 'da1' }
    ],
    photos: [
      { id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', stage: 'inspect', inspectionItemId: 'i1', url: 'https://img/p1.jpg' },
      { id: 'p2', caption: '分泵活塞卡滞', captionStatus: 'confirmed', stage: 'teardown', teardownItemId: 't1', url: 'https://img/p2.jpg' }
    ],
    quotes: [], repairWorks: [], report: null,
    deliveredAt: null, cancelledAt: null, startedAt: null, repairCompletedAt: null,
    createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

function quoteLine(overrides = {}) {
  return Object.assign({
    id: 'l1', kind: 'repair', name: '更换前刹车片', qty: 1, priceCents: 38000,
    supplyType: 'parts', partSource: 'store', partBrand: '品牌件', partModel: 'X1',
    warranty: '1年 / 2万公里', evidencePhotoId: '', evidenceNote: '',
    decision: '', decisionNote: '', decidedAt: null
  }, overrides);
}

function sentQuote(lines, overrides = {}) {
  return Object.assign({
    id: 'q1', kind: 'main', status: 'sent', totalCents: 0, version: 1,
    createdAt: new Date('2026-12-18T00:00:00Z'), lines
  }, overrides);
}

function createDb(order, options = {}) {
  const state = {
    order,
    judgments: [],
    audits: [],
    previousOrders: options.previousOrders || [],
    store: options.store === undefined ? { intro: '', services: [], capabilities: [] } : options.store
  };
  const db = {
    state,
    $transaction: async (callback) => callback(db),
    repairOrder: {
      findFirst: async () => state.order,
      findMany: async () => state.previousOrders
    },
    store: {
      async findUnique() {
        return state.store;
      }
    },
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

function typesOf(view) {
  return view.alerts.map((item) => item.type).sort();
}

test.beforeEach(() => {
  priceRows = [];
});

test.after(async () => {
  await prisma.$disconnect();
});

test('预警按本单与本店历史事实给出：漏项、无依据、历史冲突、价格异常、政策缺失', async () => {
  priceRows = [priceRow('空调滤芯更换', 12000), priceRow('空调滤芯更换', 12000, new Date('2026-12-10T00:00:00Z'))];
  const order = baseOrder({
    quotes: [sentQuote([
      quoteLine({ id: 'l1', name: '更换前刹车片', evidencePhotoId: 'p1' }),
      quoteLine({ id: 'l2', name: '四轮定位', priceCents: 12000, supplyType: 'service', warranty: '', evidenceNote: '换片后定位' }),
      quoteLine({ id: 'l3', name: '空调滤芯更换', priceCents: 6000, supplyType: 'parts', warranty: '' }),
      { id: 'l4', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 20000 }
    ])]
  });
  const previousOrders = [{
    id: 'o0', plateNumber: '浙A12345', createdAt: new Date('2026-10-01T00:00:00Z'),
    quotes: [{
      id: 'q0', kind: 'main', status: 'confirmed', createdAt: new Date('2026-10-01T00:00:00Z'),
      lines: [quoteLine({ id: 'pl1', name: '四轮定位', decision: 'reject', decisionNote: '车主暂不做', decidedAt: new Date('2026-10-02T00:00:00Z') })]
    }]
  }];
  const db = createDb(order, {
    previousOrders,
    store: { intro: '本店维修项目质保 1年 / 2万公里', services: [], capabilities: [] }
  });

  const view = await aiAlerts.scanAlerts('o1', {}, AUTH, { client: db, aiConfig: AI_OFF });
  assert.equal(view.aiUsed, false, 'AI 未配置时退化为本地比对，预警照常给出');
  assert.deepEqual(typesOf(view), [
    'history_conflict', 'missing_item', 'no_basis', 'no_basis', 'policy_missing', 'policy_missing', 'price_outlier'
  ]);

  const missing = view.alerts.find((item) => item.type === 'missing_item');
  assert.equal(missing.targetName, '前刹车分泵');
  assert.equal(missing.stage, 'quote');
  assert.equal(missing.confidence, 'low', '名称比对类预警在 AI 不可用时按低把握处理');
  assert.equal(missing.requiresIndividualReview, true);

  const noBasis = view.alerts.filter((item) => item.type === 'no_basis').map((item) => item.targetName);
  assert.deepEqual(noBasis.sort(), ['四轮定位', '空调滤芯更换'].sort());
  assert.ok(!view.alerts.some((item) => item.targetName === '更换前刹车片'), '有检测发现对应的项目不算无依据');

  const conflict = view.alerts.find((item) => item.type === 'history_conflict');
  assert.equal(conflict.targetName, '四轮定位');
  assert.match(conflict.detail, /车主暂不做/);
  assert.equal(conflict.confidence, 'high');

  const price = view.alerts.find((item) => item.type === 'price_outlier');
  assert.equal(price.targetName, '空调滤芯更换');
  assert.equal(price.risk, 'price', '价格异常涉及价格');
  assert.equal(price.riskLabel, '涉及价格');
  assert.equal(price.requiresIndividualReview, true, '涉及价格的预警禁止批量确认');
  assert.match(price.detail, /本次 60\.00 元；本店历史同项目均价 120\.00 元（2 次/);
  assert.match(price.reason, /AI 不定价/);

  const policy = view.alerts.filter((item) => item.type === 'policy_missing').map((item) => item.targetName);
  assert.deepEqual(policy.sort(), ['四轮定位', '空调滤芯更换'].sort());

  // 每条预警都写入了 AI 判断，店员看得到依据。
  assert.equal(db.state.judgments.length, view.alerts.length);
  view.alerts.forEach((item) => {
    assert.equal(item.persisted, true);
    assert.ok(item.judgmentId);
    assert.ok(item.reason);
  });
});

test('缺证只看车主已确认的换件项目；里程异常按交车里程判断；补齐后不再提醒', async () => {
  const confirmedQuote = sentQuote([
    quoteLine({ id: 'l1', name: '更换前刹车片', supplyType: 'parts', decision: 'agree' }),
    quoteLine({ id: 'l2', name: '四轮定位', supplyType: 'service', decision: 'agree', priceCents: 12000 })
  ], { status: 'confirmed' });
  const order = baseOrder({
    quotes: [confirmedQuote],
    repairWorks: [{ id: 'w1', quoteLineId: 'l1', name: '更换前刹车片', completedAt: new Date() }]
  });
  const db = createDb(order);

  const withMileage = await aiAlerts.scanAlerts('o1', { finalMileage: '68000' }, AUTH, { client: db, aiConfig: AI_OFF });
  const evidence = withMileage.alerts.find((item) => item.type === 'missing_evidence');
  assert.ok(evidence, '已完工的换件项目没有新件照时提醒缺证');
  assert.equal(evidence.targetName, '更换前刹车片');
  assert.equal(evidence.stage, 'quote');
  const mileage = withMileage.alerts.find((item) => item.type === 'mileage_anomaly');
  assert.ok(mileage);
  assert.equal(mileage.stage, 'handover');
  assert.match(mileage.title, /68000 km/);
  assert.ok(!withMileage.alerts.some((item) => item.type === 'missing_evidence' && item.targetName === '四轮定位'), '纯工时项目不要求新件照');

  // 交车里程按实际填写后不再提醒里程异常。
  const moved = await aiAlerts.scanAlerts('o1', { finalMileage: 68500 }, AUTH, { client: db, aiConfig: AI_OFF });
  assert.ok(!moved.alerts.some((item) => item.type === 'mileage_anomaly'));

  // 补上新件照后不再提醒缺证。
  order.photos.push({
    id: 'p9', caption: '新刹车片', captionStatus: 'confirmed', stage: 'work',
    workId: 'w1', evidenceKind: 'new_part', url: 'https://img/p9.jpg'
  });
  const fixed = await aiAlerts.scanAlerts('o1', { finalMileage: 68500 }, AUTH, { client: db, aiConfig: AI_OFF });
  assert.ok(!fixed.alerts.some((item) => item.type === 'missing_evidence'));
  assert.ok(!fixed.alerts.some((item) => item.type === 'mileage_anomaly'));
});

test('页面正在编辑、尚未发出的报价行也参与判断；没有任何报价项目时不报漏项', async () => {
  const db = createDb(baseOrder());
  const covered = await aiAlerts.scanAlerts('o1', {
    quote: {
      kind: 'main',
      lines: [
        { name: '更换前刹车片', price: 38000, supplyType: 'parts', warranty: '1年 / 2万公里', photoId: 'p1', note: '' },
        { name: '更换前刹车分泵', price: 52000, supplyType: 'parts', warranty: '1年 / 2万公里', photoId: 'p2', note: '' }
      ]
    }
  }, AUTH, { client: db, aiConfig: AI_OFF });
  assert.deepEqual(covered.alerts, [], '两条检测发现都已带出');

  const emptyDb = createDb(baseOrder());
  const empty = await aiAlerts.scanAlerts('o1', { quote: { kind: 'main', lines: [] } }, AUTH, { client: emptyDb, aiConfig: AI_OFF });
  assert.deepEqual(empty.alerts, [], '还没开始报价时不催漏项');
  assert.equal(emptyDb.state.judgments.length, 0, '没有预警就不写任何判断');
});

test('AI 只用于减少误报：名称对不上但 AI 认定同一件事时不再提醒；AI 异常时退回本地比对', async () => {
  const order = baseOrder({
    inspectionItems: [
      { id: 'i1', name: '制动片磨损', result: 'abnormal', handling: 'now', bodyPart: '前轮', note: '接近极限', photoId: '' }
    ],
    teardownItems: [], diagnosticAuthorizations: [],
    quotes: [sentQuote([quoteLine({ id: 'l1', name: '更换前刹车片', warranty: '1年 / 2万公里' })])]
  });

  const local = await aiAlerts.scanAlerts('o1', {}, AUTH, {
    client: createDb(order), aiConfig: AI_OFF
  });
  assert.equal(local.aiUsed, false);
  const localMissing = local.alerts.find((item) => item.type === 'missing_item');
  assert.ok(localMissing, '本地名称比对不上时给出漏项预警');
  assert.equal(localMissing.confidence, 'low');

  const refined = await aiAlerts.scanAlerts('o1', {}, AUTH, {
    client: createDb(order),
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply({ coverage: [{ finding: '制动片磨损', line: '更换前刹车片' }], unbasedLines: [] })
  });
  assert.equal(refined.aiUsed, true);
  assert.ok(!refined.alerts.some((item) => item.type === 'missing_item'), 'AI 认定同一件事后不再提醒');
  assert.ok(!refined.alerts.some((item) => item.type === 'no_basis'));

  // AI 明确确认没有对应项目时，把握程度从低升为一般。
  const confirmed = await aiAlerts.scanAlerts('o1', {}, AUTH, {
    client: createDb(order),
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply({ coverage: [{ finding: '制动片磨损', line: '' }], unbasedLines: ['更换前刹车片'] })
  });
  assert.equal(confirmed.aiUsed, true);
  assert.equal(confirmed.alerts.find((item) => item.type === 'missing_item').confidence, 'medium');
  assert.equal(confirmed.alerts.find((item) => item.type === 'no_basis').confidence, 'medium');

  // AI 返回无法解析的内容或编造名称时一律丢弃，退回本地比对。
  const broken = await aiAlerts.scanAlerts('o1', {}, AUTH, {
    client: createDb(order), aiConfig: AI_CONFIG, fetchImpl: aiReply('抱歉，我无法判断')
  });
  assert.equal(broken.aiUsed, false);
  assert.ok(broken.alerts.some((item) => item.type === 'missing_item'));

  const fabricated = aiAlerts.parseCoverage(JSON.stringify({
    coverage: [{ finding: '制动片磨损', line: '更换后刹车片' }, { finding: '并不存在的发现', line: '更换前刹车片' }],
    unbasedLines: ['并不存在的项目']
  }), { findings: [{ name: '制动片磨损' }], lines: [{ name: '更换前刹车片' }] });
  assert.equal(fabricated.covered.size, 0);
  assert.equal(fabricated.basedLines.size, 0);
  assert.equal(fabricated.confirmedUnbasedLines.size, 0);
  assert.equal(fabricated.confirmedMissingFindings.size, 0, '编造的项目名整行丢弃，不算 AI 确认漏项');
});

test('路试复现等症状型项不催报价：拆检根因覆盖后不再提示症状漏项；真正漏掉的拆检异常仍提醒', async () => {
  const symptomOrder = baseOrder({
    ownerRequest: '车辆启动时听到异响',
    inspectionItems: [
      {
        id: 'i_road', name: '启动工况路试复现', planMethod: 'road', result: 'abnormal',
        handling: 'now', bodyPart: '', note: '启动时有叽叽声', photoId: ''
      }
    ],
    teardownItems: [
      {
        id: 't_belt', part: '外表和仪器检测都没', result: 'unchecked',
        finding: '皮带弹力不足，老化', authorizationId: 'da1'
      },
      { id: 't_engine', part: '发动机', result: 'abnormal', finding: '火花塞老化，需更换', authorizationId: 'da1' }
    ]
  });
  const findings = aiAlerts.findingsOf(symptomOrder);
  assert.equal(findings[0].symptomOnly, true, '预检路试项标记为症状记录，不是维修项目');
  assert.equal(findings[1].basisOnly, true, '留下实际记录的未拆检项只作报价依据参考，不当作已确认异常');
  assert.equal(findings[2].symptomOnly, false, '拆检异常仍是需要核对的检测发现');
  assert.equal(findings[2].basisOnly, false);

  const prompt = aiAlerts.buildCoveragePrompt({
    demand: '车辆启动时听到异响',
    findings: findings.map((item) => ({
      name: item.name,
      note: item.note,
      symptomOnly: item.symptomOnly,
      basisOnly: item.basisOnly
    })),
    lines: [{ name: '更换火花塞' }, { name: '更换附件皮带' }]
  });
  assert.match(prompt, /车主主诉：车辆启动时听到异响/);
  assert.match(prompt, /\[症状记录\] 【启动工况路试复现】说明：启动时有叽叽声（症状记录/);
  assert.match(prompt, /\[参考记录\] 【外表和仪器检测都没】说明：皮带弹力不足，老化/);
  assert.match(prompt, /【发动机】说明：火花塞老化，需更换/);
  assert.match(prompt, /不是需要单独报价的维修项目/);
  assert.match(prompt, /只照抄【】内的名称/);
  assert.match(prompt, /不能因为它们没有单独报价而判漏项/);

  // 模型有时会把整行说明一起抄回 finding / line，按清单原名识别前缀，不能整行丢掉导致全部对不上。
  const echoed = aiAlerts.parseCoverage(JSON.stringify({
    coverage: [
      { finding: '[症状记录] 启动工况路试复现：启动时有叽叽声（症状记录，不是需要单独报价的维修项目）', line: '更换附件皮带' },
      { finding: '发动机：火花塞老化，需更换', line: '更换火花塞' }
    ],
    unbasedLines: []
  }), {
    findings: [{ name: '启动工况路试复现' }, { name: '发动机' }],
    lines: [{ name: '更换附件皮带' }, { name: '更换火花塞' }]
  });
  assert.equal(echoed.covered.size, 2);
  assert.equal(echoed.basedLines.size, 2);
  assert.equal(echoed.confirmedMissingFindings.size, 0);

  const payload = {
    quote: {
      kind: 'supplement',
      lines: [
        { name: '更换火花塞', price: 35000, supplyType: 'parts' },
        { name: '更换附件皮带', price: 18000, supplyType: 'parts' }
      ]
    }
  };
  const covered = await aiAlerts.scanAlerts('o1', payload, AUTH, {
    client: createDb(symptomOrder),
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply({
      coverage: [
        { finding: '启动工况路试复现', line: '更换火花塞' },
        { finding: '外表和仪器检测都没', line: '更换附件皮带' },
        { finding: '发动机', line: '更换火花塞' }
      ],
      unbasedLines: []
    })
  });
  assert.equal(
    covered.alerts.some((item) => item.type === 'missing_item'),
    false,
    '路试症状已由皮带与火花塞维修项目覆盖，不再提示「叽叽声没有报价」'
  );
  assert.equal(covered.alerts.some((item) => item.type === 'no_basis'), false);

  const onlyBelt = await aiAlerts.scanAlerts('o1', {
    quote: { kind: 'supplement', lines: [{ name: '更换附件皮带', price: 18000, supplyType: 'parts' }] }
  }, AUTH, {
    client: createDb(symptomOrder),
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply({
      coverage: [
        { finding: '启动工况路试复现', line: '更换附件皮带' },
        { finding: '外表和仪器检测都没', line: '更换附件皮带' },
        { finding: '发动机', line: '' }
      ],
      unbasedLines: []
    })
  });
  const missing = onlyBelt.alerts.filter((item) => item.type === 'missing_item');
  assert.deepEqual(missing.map((item) => item.targetName), ['发动机'], '只提醒真正未覆盖的拆检异常，不提醒路试症状项');
});

test('预警可见、可否决、可留痕：否决后同一输入不再重试，批量确认拦截涉及价格的预警', async () => {
  priceRows = [priceRow('空调滤芯更换', 12000), priceRow('空调滤芯更换', 12000, new Date('2026-12-10T00:00:00Z'))];
  const order = baseOrder({
    quotes: [sentQuote([
      quoteLine({ id: 'l1', name: '更换前刹车片', evidencePhotoId: 'p1', warranty: '1年 / 2万公里' }),
      quoteLine({ id: 'l2', name: '空调滤芯更换', priceCents: 6000, supplyType: 'parts', warranty: '1年 / 2万公里' })
    ])]
  });
  const db = createDb(order);

  // 只读查看不写任何判断。
  const readOnly = await aiAlerts.getAlerts('o1', AUTH, { client: db, aiConfig: AI_OFF });
  assert.equal(db.state.judgments.length, 0);
  assert.ok(readOnly.alerts.every((item) => item.persisted === false));

  const view = await aiAlerts.scanAlerts('o1', { finalMileage: 68000 }, AUTH, { client: db, aiConfig: AI_OFF });
  const price = view.alerts.find((item) => item.type === 'price_outlier');
  const missing = view.alerts.find((item) => item.type === 'missing_item');
  assert.ok(price && missing);

  // 涉及价格的预警不能批量确认。
  await assert.rejects(() => aiJudgments.decideJudgments('o1', {
    judgmentIds: [price.judgmentId, missing.judgmentId], action: 'accept'
  }, AUTH, { client: db }), (error) => error.status === 400
    && /必须逐项确认/.test(error.message)
    && error.data.code === 'AI_JUDGMENT_REQUIRES_INDIVIDUAL_REVIEW');

  // 否决留痕；同一输入再次扫描不再重试。
  const rejected = await aiJudgments.decideJudgment('o1', missing.judgmentId, {
    action: 'reject', note: '车主明确本次不处理'
  }, AUTH, { client: db });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decidedByName, '陈师傅');
  assert.match(db.state.audits[db.state.audits.length - 1].text, /否决了报价环节的 AI 判断/);

  const rescanned = await aiAlerts.scanAlerts('o1', { finalMileage: 68000 }, AUTH, { client: db, aiConfig: AI_OFF });
  assert.equal(rescanned.skipped, 1, '已被否决的同一输入不再重试');
  const sameAlert = rescanned.alerts.find((item) => item.type === 'missing_item');
  assert.equal(sameAlert.judgmentId, missing.judgmentId);
  assert.equal(sameAlert.status, 'rejected');
  assert.equal(sameAlert.statusLabel, '已否决');
  assert.equal(sameAlert.decisionNote, '车主明确本次不处理');
  assert.equal(db.state.judgments.length, view.alerts.length, '没有新增判断');

  // 已拍板的判断不能改判。
  await assert.rejects(() => aiJudgments.decideJudgment('o1', missing.judgmentId, { action: 'accept' }, AUTH, { client: db }), /不能改判/);

  // 可批量的预警允许批量确认；涉及价格与把握低的仍要逐项过目。
  const batchable = rescanned.alerts.filter((item) => item.status === 'pending' && !item.requiresIndividualReview);
  assert.deepEqual(batchable.map((item) => item.type), ['mileage_anomaly']);
  const batch = await aiJudgments.decideJudgments('o1', {
    judgmentIds: batchable.map((item) => item.judgmentId), action: 'accept'
  }, AUTH, { client: db });
  assert.equal(batch.judgments.length, batchable.length);

  // 事实变了、不再触发的已处理预警进入历史留痕。
  const finalView = await aiAlerts.scanAlerts('o1', { finalMileage: 68500 }, AUTH, { client: db, aiConfig: AI_OFF });
  assert.ok(!finalView.alerts.some((item) => item.type === 'mileage_anomaly'), '里程按实际填写后不再提醒');
  assert.ok(finalView.history.some((item) => item.type === 'mileage_anomaly' && item.status === 'accepted'));
  assert.ok(finalView.history.every((item) => item.status !== 'pending'));
});

test('工单已结束时不再给预警；名称比对与门店质保政策口径明确', async () => {
  const cancelled = createDb(baseOrder({ cancelledAt: new Date() }));
  const view = await aiAlerts.scanAlerts('o1', { finalMileage: 68000 }, AUTH, { client: cancelled, aiConfig: AI_OFF });
  assert.deepEqual(view.alerts, []);
  assert.equal(cancelled.state.judgments.length, 0);

  assert.equal(aiAlerts.nameCovers('更换前刹车片', '刹车片厚度'), true);
  assert.equal(aiAlerts.nameCovers('更换前刹车片', '制动片磨损'), false);
  assert.equal(aiAlerts.nameCovers('四轮定位', '轮胎花纹'), false);

  assert.equal(aiAlerts.storeWarrantyPolicy({ intro: '本店质保 1年 / 2万公里' }).explicit, true);
  assert.equal(aiAlerts.storeWarrantyPolicy({ intro: '本店提供质保服务' }).explicit, false, '只提质保没有期限不算政策明确');
  assert.equal(aiAlerts.storeWarrantyPolicy(null).explicit, false);

  // 同一辆车此前被拒绝过的项目才会提醒；别的车不算。
  const history = aiAlerts.historyFacts([{
    id: 'o0', plateNumber: '浙A12345',
    quotes: [{ id: 'q0', status: 'confirmed', lines: [
      quoteLine({ id: 'pl1', name: '四轮定位', decision: 'reject' }),
      quoteLine({ id: 'pl2', name: '更换前刹车片', decision: 'agree', warranty: '6个月 / 1万公里' })
    ] }]
  }], ['四轮定位', '更换前刹车片']);
  assert.equal(history.rejected.get('四轮定位').orderId, 'o0');
  assert.equal(history.rejected.has('更换前刹车片'), false);
  assert.equal(history.warranties.get('更换前刹车片'), '6个月 / 1万公里');
});

test('检查全正常且车主是保养诉求：自动带出的保养项目不算缺乏检测依据', async () => {
  const normalInspection = [
    { id: 'i1', name: '机油与机滤', result: 'normal', handling: '', bodyPart: '', note: '', photoId: '' },
    { id: 'i2', name: '轮胎花纹', result: 'normal', handling: '', bodyPart: '', note: '', photoId: '' }
  ];
  const order = baseOrder({
    ownerRequest: '例行保养',
    inspectionItems: normalInspection,
    diagnosticAuthorizations: [],
    teardownItems: [],
    photos: []
  });
  const maintenanceOnly = await aiAlerts.scanAlerts('o1', {
    quote: { kind: 'main', lines: [
      { name: '更换机油', price: 380, supplyType: 'parts' },
      { name: '更换机油滤清器', price: 45, supplyType: 'parts' },
      { name: '更换空气滤芯', price: 80, supplyType: 'parts' }
    ] }
  }, AUTH, { client: createDb(order), aiConfig: AI_OFF });
  assert.equal(maintenanceOnly.alerts.some((item) => item.type === 'no_basis'), false, '保养项目依据是车主保养诉求，不应报缺乏检测依据');

  const mixed = await aiAlerts.scanAlerts('o1', {
    quote: { kind: 'main', lines: [
      { name: '更换机油', price: 380, supplyType: 'parts' },
      { name: '更换前刹车片', price: 800, supplyType: 'parts' }
    ] }
  }, AUTH, { client: createDb(order), aiConfig: AI_OFF });
  const noBasis = mixed.alerts.filter((item) => item.type === 'no_basis').map((item) => item.targetName);
  assert.deepEqual(noBasis, ['更换前刹车片'], '保养诉求下的非保养维修项目仍需要检测依据');
});
