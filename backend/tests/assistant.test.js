const test = require('node:test');
const assert = require('node:assert/strict');

const assistant = require('../src/services/assistant-service');
const assistantNode = require('../src/services/assistant-node-service');
const { assistantRecognizeSchema, assistantMessagesQuerySchema } = require('../src/schemas/assistant');

const STORE = 's1';
const AUTH = { storeId: STORE, employeeId: 'u1', actorName: '测试员工' };
const KEY = (name) => `merchant-photos/${STORE}/inspection/2026/12/19/${name}.jpg`;
const URL = (name) => `storage://${KEY(name)}`;

function order(overrides = {}) {
  return Object.assign({
    id: 'o1',
    storeId: STORE,
    plateNumber: '',
    intakeMileage: null,
    fuelLevel: '',
    vehicle: { vin: '', brand: '', model: '' }
  }, overrides);
}

function visionConfig(overrides = {}) {
  return Object.assign({
    enabled: true,
    apiKey: 'k',
    baseUrl: 'https://vision.test/v1',
    model: 'qwen-vl-plus',
    timeoutMs: 1000
  }, overrides);
}

function buildOptions(content, extra = {}) {
  const calls = { fetch: 0, decode: [], bodies: [], saved: [], updated: [], audits: [], queries: [] };
  const historyRows = extra.historyRows || [];
  const db = {
    assistantMessage: {
      // 服务端按时间倒序取最近几条，这里照此返回。
      findMany: async (args) => { calls.queries.push(args); return historyRows.slice().reverse(); },
      create: async ({ data }) => { calls.saved.push(data); return data; },
      updateMany: async (args) => { calls.updated.push(args); return { count: 1 }; }
    },
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => { calls.audits.push(data); return data; } }
  };
  const options = Object.assign({
    order: order(),
    db,
    config: visionConfig(),
    readImageBuffer: async () => ({ buffer: Buffer.from('img'), contentType: 'image/jpeg' }),
    fetchImpl: async (url, init) => {
      calls.fetch += 1;
      calls.bodies.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
    decodeVin: async (storeId, vin) => {
      calls.decode.push(vin);
      return {
        brand: '大众',
        model: '朗逸 2021款',
        series: '朗逸',
        modelYear: '2021',
        engineModel: 'EA211',
        chassisCode: 'MQB',
        displacement: '1.5L',
        gearbox: '7挡双离合',
        source: 'aliyun'
      };
    }
  }, extra);
  return { options, calls };
}

const CONTENT = JSON.stringify({
  reply: '行驶证、仪表盘与右前轮照片',
  details: [
    { label: '车架号', text: '已抄录 LSVAM4187C2184847' },
    { label: '仪表盘', text: '里程 42300 公里，油量半箱' },
    { label: '空白', text: '' }
  ],
  vehicle: {
    plate: { value: '浙A·12345', confidence: 'high', sourceIndex: 1 },
    vin: { value: 'lsvam4187c2184847', confidence: 'medium', sourceIndex: 1 },
    ownerName: { value: '所有人：张三', confidence: 'low', sourceIndex: 1 },
    mileage: { value: '42300', confidence: 'high', sourceIndex: 2 },
    fuelLevel: { value: '半箱油', confidence: 'medium', sourceIndex: 2 }
  },
  intake: { demand: '刹车时有异响', symptomCondition: '冷车启动时' },
  items: [
    { checklistKey: 'tire_tread', name: '胎纹深度、鼓包与偏磨', result: 'abnormal', bodyPart: '右前轮', note: '胎纹剩 1.5mm；建议尽快复查', confidence: 'high', sourceIndex: 3 },
    { name: '转向灯', result: 'normal', confidence: 'low', sourceIndex: 3 },
    { name: '自造项目', result: 'abnormal', confidence: 'high', sourceIndex: 3 },
    { name: '远近光', result: 'unknown', confidence: 'high', sourceIndex: 3 }
  ],
  custom: [
    { name: '发动机烧机油', result: 'abnormal', bodyPart: '发动机', note: '排气管有蓝烟；建议进一步检查', confidence: 'medium', sourceIndex: 3 }
  ]
});

const CONTEXT = {
  items: [
    { name: '胎纹深度、鼓包与偏磨', checklistKey: 'tire_tread', result: '', safety: true },
    { name: '转向灯', checklistKey: 'light_turn', result: '', safety: true },
    { name: '远近光', checklistKey: 'light_low_high', result: 'normal', safety: false },
    { name: '雨刮与玻璃水', checklistKey: 'wiper', result: '', safety: false }
  ]
};

function payload(overrides = {}) {
  return Object.assign({
    node: 'precheck',
    orderId: 'o1',
    text: '',
    images: [{ url: URL('a') }, { url: URL('b') }, { url: URL('c') }],
    context: CONTEXT,
    userMessageId: 'm_1797669028958_u1',
    replyMessageId: 'm_1797669028959_a1'
  }, overrides);
}

test('一次最多 9 张照片', () => {
  const base = { node: 'precheck', orderId: 'o1', text: '' };
  const images = (count) => Array.from({ length: count }, (unused, index) => ({ url: `storage://merchant-photos/s1/inspection/${index}.jpg` }));
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { images: images(9) })).success, true);
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { images: images(10) })).success, false);
});

test('对话记录编号格式固定，读取对话默认预检节点', () => {
  const base = { node: 'precheck', orderId: 'o1', images: [] };
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { userMessageId: 'm_1797669028958_ab12' })).success, true);
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { replyMessageId: 'abc' })).success, false);
  assert.equal(assistantMessagesQuerySchema.safeParse({ orderId: 'o1' }).data.node, 'precheck');
});

test('未配置视觉模型时降级提示，不发起调用', async () => {
  const { options, calls } = buildOptions('{}', { config: visionConfig({ enabled: false, apiKey: '' }) });
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.aiUsed, false);
  assert.equal(result.notice, assistant.NOTICE_UNAVAILABLE);
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.pending, []);
  assert.equal(calls.fetch, 0);
});

test('一次调用给出车辆信息、已检测项目建议与待检测项目', async () => {
  const { options, calls } = buildOptions(CONTENT);
  const result = await assistant.recognize(AUTH, payload(), options);

  assert.equal(result.aiUsed, true);
  assert.equal(result.applicable, true);
  assert.equal(result.model, 'qwen-vl-plus');
  assert.equal(result.notice, '');
  assert.equal(result.reply, '行驶证、仪表盘与右前轮照片');
  assert.deepEqual(result.details, [
    { label: '车架号', text: '已抄录 LSVAM4187C2184847' },
    { label: '仪表盘', text: '里程 42300 公里，油量半箱' }
  ]);
  assert.equal(calls.fetch, 1);
  assert.equal(calls.bodies[0].messages[0].content.filter((part) => part.type === 'image_url').length, 3);

  assert.equal(result.vehicle.plate.value, '浙A12345');
  assert.equal(result.vehicle.plate.sourceIndex, 1);
  assert.equal(result.vehicle.plate.confidence, 'high');
  assert.equal(result.vehicle.vin.value, 'LSVAM4187C2184847');
  assert.equal(result.vehicle.ownerName.value, '张三');
  assert.equal(result.vehicle.mileage.value, '42300 km');
  assert.equal(result.vehicle.fuelLevel.value, '半箱油');

  assert.deepEqual(calls.decode, ['LSVAM4187C2184847']);
  assert.equal(result.decoded.brand, '大众');
  assert.equal(result.decoded.model, '朗逸 2021款');
  assert.equal(result.decoded.source, 'aliyun');

  // 店员在对话框里说的诉求与故障条件也进结构化结果。
  assert.deepEqual(result.intake, { demand: '刹车时有异响', symptomCondition: '冷车启动时' });

  assert.deepEqual(result.checked.map((item) => item.name), ['胎纹深度、鼓包与偏磨', '转向灯']);
  assert.equal(result.checked[0].checklistKey, 'tire_tread');
  assert.equal(result.checked[0].existingResult, '');
  assert.equal(result.checked[0].conflict, false);
  assert.equal(result.checked[0].result, 'abnormal');
  assert.equal(result.checked[0].bodyPart, '右前轮');
  assert.equal(result.checked[0].sourceIndex, 3);
  assert.equal(result.checked[1].result, 'normal');
  assert.equal(result.checked[1].checklistKey, 'light_turn');
  // 安全项与把握较低的项目必须逐项确认。
  assert.equal(result.checked[0].requiresIndividualReview, true);
  assert.equal(result.checked[1].requiresIndividualReview, true);

  // 清单之外的发现不丢弃：模型自造的名称与 custom 里的发现都落到清单外发现。
  assert.deepEqual(result.custom.map((item) => item.name), ['自造项目', '发动机烧机油']);
  assert.equal(result.custom[1].result, 'abnormal');
  assert.equal(result.custom[1].bodyPart, '发动机');
  assert.equal(result.custom[1].requiresIndividualReview, true);

  assert.deepEqual(result.pending, ['雨刮与玻璃水']);

  // 这次问答保存在服务端，下次打开可以直接加载。
  assert.equal(calls.saved.length, 2);
  assert.deepEqual(calls.saved[0], {
    id: 'm_1797669028958_u1',
    orderId: 'o1',
    storeId: STORE,
    node: 'precheck',
    role: 'user',
    text: '',
    photos: [{ url: URL('a') }, { url: URL('b') }, { url: URL('c') }],
    payload: null,
    applied: null
  });
  assert.equal(calls.saved[1].id, 'm_1797669028959_a1');
  assert.equal(calls.saved[1].role, 'ai');
  assert.equal(calls.saved[1].text, '行驶证、仪表盘与右前轮照片');
  assert.deepEqual(calls.saved[1].payload, {
    applicable: true,
    notice: '',
    details: result.details
  });
});

test('上下文只取同一节点的最近几条对话，并压成短摘要', async () => {
  const historyRows = [];
  for (let index = 1; index <= 8; index += 1) {
    historyRows.push({ role: 'user', text: `第${index}次提问` });
    historyRows.push({ role: 'ai', text: `第${index}次回答的第一句。第二句不该带进上下文。` });
  }
  const { options, calls } = buildOptions(CONTENT, { historyRows });
  await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(calls.queries[0].where, { orderId: 'o1', node: 'precheck' });
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /之前的对话（同一节点/);
  assert.doesNotMatch(prompt, /第1次提问/);
  assert.doesNotMatch(prompt, /第5次提问/);
  assert.match(prompt, /店员：第6次提问/);
  assert.match(prompt, /助手：第8次回答的第一句。/);
  assert.doesNotMatch(prompt, /第二句不该带进上下文/);
  // 图片只送这一次消息里的，不重复送历史图片。
  assert.equal(calls.bodies[0].messages[0].content.filter((part) => part.type === 'image_url').length, 3);
});

test('模型没给分段时，把长回复拆成短句，前两句留在气泡里', () => {
  const split = assistant.segmentReply('铭牌和仪表盘都看清了。车架号已填入页面。里程 42300 公里也已填入。', null);
  // 第二句常常就是人话追问，不能一刀切掉，前两句合计不超过 60 字就都留在气泡里。
  assert.equal(split.reply, '铭牌和仪表盘都看清了。车架号已填入页面。');
  assert.deepEqual(split.details, [
    { label: '', text: '里程 42300 公里也已填入' }
  ]);
  const single = assistant.segmentReply('已填入页面。', []);
  assert.equal(single.reply, '已填入页面。');
  assert.deepEqual(single.details, []);
  // 两句话合计超长时只留第一句，第二句落到详情行里。
  const long = assistant.segmentReply('我把这三张照片里看到的右前轮胎扎钉、左前轮胎磨损和右后轮胎鼓包全都补进了页面里的检查清单。这几处轮胎上的问题是不是车主这次专门开过来想修的？', null);
  assert.equal(long.reply, '我把这三张照片里看到的右前轮胎扎钉、左前轮胎磨损和右后轮胎鼓包全都补进了页面里的检查清单。');
  assert.deepEqual(long.details, [{ label: '', text: '这几处轮胎上的问题是不是车主这次专门开过来想修的' }]);
});

test('清单之外的发现落到清单外结果，结果非法的项目不产出', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [
      { name: '发动机烧机油', result: 'abnormal', confidence: 'high', sourceIndex: 1 },
      { name: '雨刮与玻璃水', result: 'unknown', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.custom.map((item) => item.name), ['发动机烧机油']);
  assert.equal(result.custom[0].result, 'abnormal');
  assert.deepEqual(result.pending, ['胎纹深度、鼓包与偏磨', '转向灯', '雨刮与玻璃水']);
});

test('按清单编号归一：文字不一致但编号对得上就算同一项', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [
      { checklistKey: 'body_parts', name: '划痕', result: 'abnormal', bodyPart: '右前翼子板', note: '约 10cm 划痕', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload({
    context: {
      items: [
        { name: '车身划痕、漆面与外观件', checklistKey: 'body_parts', result: '', safety: false },
        { name: '雨刮与玻璃水', checklistKey: 'wiper', result: '', safety: false }
      ]
    }
  }), options);
  assert.deepEqual(result.checked.map((item) => item.name), ['车身划痕、漆面与外观件']);
  assert.equal(result.checked[0].checklistKey, 'body_parts');
  assert.deepEqual(result.custom, []);
  assert.deepEqual(result.pending, ['雨刮与玻璃水']);
});

test('清单里没有的编号不采信，按名称归一，仍对不上就落到清单外发现', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [
      { checklistKey: 'not_exist', name: '转向灯', result: 'normal', confidence: 'high', sourceIndex: 1 },
      { checklistKey: 'not_exist', name: '后备箱照明', result: 'abnormal', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.checked.map((item) => item.name), ['转向灯']);
  assert.deepEqual(result.custom.map((item) => item.name), ['后备箱照明']);
});

test('已经记录过结论的项目照常给出本次结论，并标记与页面不一致', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    items: [
      { checklistKey: 'light_low_high', name: '远近光', result: 'abnormal', bodyPart: '左前大灯', note: '近光不亮', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.checked.length, 1);
  assert.equal(result.checked[0].checklistKey, 'light_low_high');
  assert.equal(result.checked[0].existingResult, 'normal');
  assert.equal(result.checked[0].conflict, true);
  assert.equal(result.checked[0].requiresIndividualReview, true);
  // 已有结论的项目也要列进提示词，模型不能因为已有结论就跳过。
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /light_low_high｜远近光｜正常/);
});

test('这次一并给出的检测编排按现有口径归一，结论可以挂在编排出的项目上', async () => {
  const { options } = buildOptions(JSON.stringify({
    intake: { demand: '冷车启动时有异响' },
    plan: {
      checks: [
        { name: '冷车启动时检查发动机异响', purpose: '确认异响来源', beyondFixed: '固定项只查静止状态', method: 'visual', confidence: 'high' },
        {
          name: '拆检正时罩盖',
          purpose: '确认正时链条磨损',
          beyondFixed: '不拆看不到',
          method: 'teardown',
          part: '正时罩盖',
          teardownWhy: '异响来源在罩盖内部',
          lookFor: '链条与张紧器磨损',
          risks: '拆装后需更换密封件',
          confidence: 'medium'
        },
        { name: '再查一遍全车灯光', purpose: '确认灯光', method: 'visual' },
        {
          name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套',
          purpose: '确认启动瞬间球头是否产生旷量',
          beyondFixed: '固定项在举升静止状态下查不出启动瞬间的旷量',
          method: 'lift',
          confidence: 'medium'
        }
      ],
      hints: [{ fixedItemKey: 'brake_thickness', text: '冷车轻踩刹车听异响时重点复看', confidence: 'high' }],
      roadTest: { required: false, reason: '异响只在冷车启动时出现', confidence: 'high' }
    },
    items: [
      { name: '冷车启动时检查发动机异响', result: 'abnormal', bodyPart: '发动机舱', note: '启动瞬间有哒哒声', confidence: 'high', sourceIndex: 1 },
      { name: '拆检正时罩盖', result: 'abnormal', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  // 要素齐全的项落地，写不清「固定项为什么覆盖不了」的项不落地。
  assert.deepEqual(result.plan.checks.map((check) => check.name), ['冷车启动时检查发动机异响', '拆检正时罩盖']);
  assert.equal(result.plan.checks[1].method, 'teardown');
  // 固定项同部位的检查归入提示，只在固定项标题下方展示，不另开项目。
  assert.deepEqual(result.plan.hints.map((hint) => hint.fixedItemKey), ['brake_thickness', 'suspension']);
  assert.equal(result.plan.hints[0].fixedItemName, '刹车片/刹车盘厚度');
  assert.equal(result.plan.hints[0].text, '冷车轻踩刹车听异响时重点复看');
  assert.equal(result.plan.hints[1].fixedItemName, '悬挂、球头、摆臂胶套');
  assert.equal(result.plan.hints[1].text, '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套');
  assert.equal(result.plan.roadTest.required, false);
  assert.match(result.plan.roadTest.reason, /冷车启动/);
  // 结论挂到编排出来的项目上；需拆检的项未获车主授权前不记结果。
  assert.deepEqual(result.checked.map((item) => item.name), ['冷车启动时检查发动机异响']);
  assert.equal(result.checked[0].checklistKey, '');
  assert.deepEqual(result.custom, []);
});

test('编排草稿不合规时不产出编排，不影响其余结果', async () => {
  const { options } = buildOptions(JSON.stringify({
    plan: { checks: '不是数组', roadTest: '不是对象' },
    items: [{ name: '转向灯', result: 'normal', confidence: 'high', sourceIndex: 1 }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.plan, { checks: [], hints: [], roadTest: null });
  assert.deepEqual(result.checked.map((item) => item.name), ['转向灯']);
});

test('需要拆检才能确定的结论自动补出拆检项，并写明下一步', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{
      checklistKey: 'engine_leak',
      name: '发动机渗油',
      result: 'abnormal',
      bodyPart: '底盘/发动机区域',
      note: '底盘可见明显油液渗漏痕迹；需要拆检才能确定渗漏点',
      confidence: 'high',
      sourceIndex: 1,
      followUp: {
        kind: 'teardown',
        part: '发动机油底壳',
        teardownWhy: '渗漏点在油底壳内部，目视看不到',
        lookFor: '密封垫与螺栓处渗漏',
        risks: '拆装后需更换密封垫'
      }
    }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    context: { items: [{ name: '发动机渗油', checklistKey: 'engine_leak', result: '', safety: false }] }
  }), options);
  assert.equal(result.checked.length, 1);
  assert.equal(result.checked[0].followUp.kind, 'teardown');
  assert.equal(result.checked[0].unclear, false);
  assert.deepEqual(result.plan.checks.map((check) => check.method), ['teardown']);
  assert.equal(result.plan.checks[0].part, '发动机油底壳');
  assert.equal(result.nextSteps.length, 1);
  assert.equal(result.nextSteps[0].kind, 'teardown');
  assert.match(result.nextSteps[0].text, /需拆检才能确定：拆发动机油底壳/);
  assert.deepEqual(result.unclear, []);
});

test('只写「需要进一步检测」却没有下一步的结论被点名', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{
      name: '转向灯',
      result: 'abnormal',
      bodyPart: '左转向灯',
      note: '灯罩有裂纹；建议进一步检测',
      confidence: 'high',
      sourceIndex: 1
    }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.checked[0].unclear, true);
  assert.deepEqual(result.unclear, ['转向灯']);
  assert.deepEqual(result.nextSteps, []);
});

test('需要补拍照片的结论写明拍什么部位、什么角度', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{
      name: '转向灯',
      result: 'abnormal',
      bodyPart: '左转向灯',
      note: '照片反光，看不清灯罩',
      confidence: 'medium',
      sourceIndex: 1,
      followUp: { kind: 'photo', what: '左前转向灯灯罩', angle: '正对灯罩的近景' }
    }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.checked[0].unclear, false);
  assert.equal(result.nextSteps.length, 1);
  assert.equal(result.nextSteps[0].kind, 'photo');
  assert.match(result.nextSteps[0].text, /还需补拍照片：左前转向灯灯罩，正对灯罩的近景/);
});

test('只看到外观、没点亮灯时不记正常，只留下下一步补拍', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{
      checklistKey: 'light_low_high',
      name: '远近光',
      result: '',
      bodyPart: '左前大灯总成',
      note: '只看到灯罩外观完好，未通电无法确认点亮与光型',
      confidence: 'low',
      sourceIndex: 1,
      followUp: { kind: 'photo', what: '点亮后的左前大灯', angle: '车头正前方' }
    }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  // 没看到就不能记结论：既不产出 normal，也不当作已检测。
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.unclear, []);
  assert.equal(result.nextSteps.length, 1);
  assert.equal(result.nextSteps[0].kind, 'photo');
  assert.match(result.nextSteps[0].text, /还需补拍照片：点亮后的左前大灯/);
});

test('给了正常却要求补拍照片时不当正常，按结论待明确处理', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{
      checklistKey: 'light_low_high',
      name: '远近光',
      result: 'normal',
      bodyPart: '左前大灯总成',
      note: '灯罩外观完好',
      confidence: 'high',
      sourceIndex: 1,
      followUp: { kind: 'photo', what: '点亮后的远近光', angle: '车头正前方' }
    }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.unclear, []);
  assert.equal(result.nextSteps[0].kind, 'photo');
});

test('模型把清单里的标注一起抄回来时仍能对上项目', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{ name: '转向灯（安全项）', result: 'normal', confidence: 'high', sourceIndex: 1 }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.checked.map((item) => item.name), ['转向灯']);
  assert.equal(result.checked[0].checklistKey, 'light_turn');
  assert.deepEqual(result.pending, ['胎纹深度、鼓包与偏磨', '雨刮与玻璃水']);
});

test('车架号年份位存疑时不调用解析接口，并提示核对', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    vehicle: { vin: { value: 'LSVAM418702184847', confidence: 'medium', sourceIndex: 1 } }
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.vehicle.vin.value, 'LSVAM418702184847');
  assert.equal(result.decoded, null);
  assert.deepEqual(calls.decode, []);
  assert.match(result.notice, /核对/);
});

test('本单已有同一车架号与车型时不重复调用付费接口', async () => {
  const { options, calls } = buildOptions(CONTENT, {
    order: order({
      plateNumber: '浙A12345',
      vehicle: { vin: 'LSVAM4187C2184847', brand: '大众', model: '朗逸 2021款' }
    })
  });
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(calls.decode, []);
  assert.equal(result.decoded, null);
  assert.equal(result.notice, '');
});

test('车型解析失败不影响其余草稿', async () => {
  const { options } = buildOptions(CONTENT, {
    decodeVin: async () => { throw new Error('boom'); }
  });
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.aiUsed, true);
  assert.equal(result.decoded, null);
  assert.match(result.notice, /手工填写/);
  assert.equal(result.vehicle.plate.value, '浙A12345');
});

test('与修车流程无关时不在页面应用，只在对话里说明', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    applicable: false,
    reply: '这张是午饭照片，和修车流程无关，我没有填到页面上。',
    vehicle: { plate: { value: '浙A12345', confidence: 'high', sourceIndex: 1 } },
    items: [{ name: '转向灯', result: 'normal', confidence: 'high', sourceIndex: 1 }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.aiUsed, true);
  assert.equal(result.applicable, false);
  assert.match(result.reply, /无关/);
  assert.deepEqual(result.vehicle, {});
  assert.deepEqual(result.intake, {});
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.custom, []);
  assert.deepEqual(result.pending, []);
  assert.deepEqual(calls.decode, []);
});

test('模型返回无法解析时降级提示', async () => {
  const { options } = buildOptions('抱歉，我无法识别');
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.aiUsed, false);
  assert.equal(result.notice, assistant.NOTICE_UNAVAILABLE);
});

test('模型不可用或超时时降级提示，不抛出异常', async () => {
  const failed = buildOptions('{}', { fetchImpl: async () => ({ ok: false, status: 500 }) });
  const failedResult = await assistant.recognize(AUTH, payload(), failed.options);
  assert.equal(failedResult.aiUsed, false);

  const aborted = buildOptions('{}', {
    fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
  });
  const abortedResult = await assistant.recognize(AUTH, payload(), aborted.options);
  assert.equal(abortedResult.aiUsed, false);
  assert.equal(abortedResult.notice, assistant.NOTICE_UNAVAILABLE);
});

test('照片全部读取失败时降级提示', async () => {
  const { options, calls } = buildOptions(CONTENT, {
    readImageBuffer: async () => { throw new Error('read failed'); }
  });
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.aiUsed, false);
  assert.equal(calls.fetch, 0);
});

test('未开放的节点仍提示手工填写，不发起调用', async () => {
  const { options, calls } = buildOptions(CONTENT);
  const result = await assistant.recognize(AUTH, payload({ node: 'unknown' }), options);
  assert.equal(result.aiUsed, false);
  assert.equal(result.notice, assistant.NOTICE_NOT_OPEN);
  assert.equal(calls.fetch, 0);
});

test('施工节点：照片按类别归到项目，起草说明与工位旧件，忽略处理依据且不丢清单外发现', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    reply: '刹车片与旧件照片',
    details: [{ label: '右前轮', text: '刹车片已拆下，旧件明显磨薄' }],
    items: [{
      name: '更换前刹车片',
      note: '拆下右前轮，更换前刹车片，复紧扭矩后做了防松标记',
      actionBasis: 'replaced_recovered',
      actionBasisNote: '预检发现刹车片磨损到极限',
      station: '1号举升机',
      oldPartsStatus: 'take',
      oldPartsNote: '旧件已装袋交给车主',
      confidence: 'high',
      sourceIndex: 1
    }],
    photos: [
      { sourceIndex: 1, name: '更换前刹车片', kind: 'old_part' },
      { sourceIndex: 2, name: '更换前刹车片', kind: 'finish' },
      { sourceIndex: 3, name: '更换前刹车片', kind: 'unknown' }
    ],
    custom: [{ name: '右前减震器渗油', note: '减震器外壳有油迹，建议下次进店复查', confidence: 'medium', sourceIndex: 1 }],
    nextSteps: [{ name: '右前减震器渗油', text: '下次进店复查减震器是否继续渗油' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'work',
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'ql1', note: '已拆下前刹车片检查' },
        { name: '更换机油机滤', checklistKey: 'ql2' }
      ]
    }
  }), options);

  assert.equal(result.aiUsed, true);
  assert.equal(result.nodeLabel, '施工');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].key, 'ql1');
  assert.equal('actionBasis' in result.items[0], false);
  assert.equal('actionBasisNote' in result.items[0], false);
  assert.equal(result.items[0].station, '1号举升机');
  assert.equal(result.items[0].oldPartsStatus, 'take');
  // 非法照片类别不采信，合法的按项目挂上。
  assert.deepEqual(result.photos.map((photo) => `${photo.sourceIndex}:${photo.kind}`), ['1:old_part', '2:finish']);
  assert.equal(result.photos[0].name, '更换前刹车片');
  // 清单外发现与下一步都要有去处。
  assert.deepEqual(result.custom.map((item) => item.name), ['右前减震器渗油']);
  assert.equal(result.nextSteps.length, 1);
  assert.match(result.nextSteps[0].text, /复查减震器/);
  // 提示词带施工项目的当前记录，并要求按六类归照片。
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /ql1｜更换前刹车片｜未记录/);
  assert.match(prompt, /施工记录助手/);
  assert.match(prompt, /old_part（拆下的旧件）/);
});

test('质检节点：按项目给通过/有问题，非法取值不产出，结论与页面不一致要标记', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    items: [
      { name: '更换前刹车片', status: 'passed', note: '片厚均匀，无异响', confidence: 'high', sourceIndex: 1 },
      { name: '更换机油机滤', status: 'done', note: '随便写的', confidence: 'high', sourceIndex: 1 },
      { name: '四轮定位', status: 'issue', note: '方向盘偏左约 5 度', confidence: 'medium', sourceIndex: 2 }
    ],
    photos: [{ sourceIndex: 1, name: '更换前刹车片', kind: 'quality' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'quality',
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'ql1', status: 'issue', note: '右前轮有异响' },
        { name: '更换机油机滤', checklistKey: 'ql2', status: '', note: '' }
      ]
    }
  }), options);

  assert.deepEqual(result.items.map((item) => item.name), ['更换前刹车片']);
  assert.equal(result.items[0].status, 'passed');
  // 通过项不保留备注：模型写了备注也按页面口径清空。
  assert.equal(result.items[0].note, '');
  assert.equal(result.items[0].existingStatus, 'issue');
  assert.equal(result.items[0].conflict, true);
  assert.equal(result.photos.length, 1);
  assert.equal(result.photos[0].key, 'ql1');
  assert.equal(result.photos[0].name, '更换前刹车片');
  // 对不上清单项且本节点没有结论取值的项目落到清单外，不丢弃。
  assert.deepEqual(result.custom.map((item) => item.name), ['四轮定位']);
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /通过项不写备注/);
  assert.match(prompt, /passed 时 note 必须留空字符串/);
  assert.match(prompt, /name 写照片所属质检项目的名称/);
});

test('竣工节点：复验结论、路试与合格证字段一起给出，枚举外的值留空', async () => {
  const { options } = buildOptions(JSON.stringify({
    fields: {
      roadTestDistance: { value: '3.2 km', confidence: 'high', sourceIndex: 0 },
      roadTestResult: { value: '制动正常，无异响', confidence: 'high', sourceIndex: 0 },
      inspector: { value: '王师傅', confidence: 'medium', sourceIndex: 0 },
      certificateMode: { value: 'maybe', confidence: 'low', sourceIndex: 0 },
      certificateNote: { value: '本店暂未签发合格证', confidence: 'high', sourceIndex: 0 }
    },
    items: [
      { name: '扭矩复紧', status: 'pass', note: '四轮防松标记已核对', confidence: 'high', sourceIndex: 1 },
      { name: '更换前刹车片', status: 'fail', note: '左前轮防松标记缺失', confidence: 'medium', sourceIndex: 1 }
    ],
    photos: [{ sourceIndex: 1, kind: 'completion' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'completion',
    context: { items: [{ name: '更换前刹车片', checklistKey: 'ql1' }] }
  }), options);

  const keys = result.fields.map((field) => field.key);
  assert.deepEqual(keys, ['roadTestDistance', 'roadTestResult', 'inspector', 'certificateNote']);
  assert.equal(result.fields[0].value, '3.2');
  // 竣工固定三项不进项目列表，避免页面找不到对应项。
  assert.deepEqual(result.items.map((item) => item.name), ['更换前刹车片']);
  assert.equal(result.items[0].status, 'fail');
});

test('竣工节点：模型把编号写进 name 时仍能对回核验项，不落到清单外', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [
      { name: 'torque', status: 'pass', note: '防松标记已核对', confidence: 'high', sourceIndex: 1 },
      { name: 'ql1', status: 'pass', note: '近光复测正常', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'completion',
    context: {
      items: [
        { name: '扭矩复紧', checklistKey: 'torque' },
        { name: '路试', checklistKey: 'roadTest' },
        { name: '更换前刹车片', checklistKey: 'ql1' }
      ]
    }
  }), options);
  assert.deepEqual(result.items.map((item) => item.name), ['扭矩复紧', '更换前刹车片']);
  assert.deepEqual(result.items.map((item) => item.key), ['torque', 'ql1']);
  assert.deepEqual(result.custom, []);
});

test('交车节点：只协助填写质保、补充说明与里程油量，事实段和费用段不交给AI起草', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    fields: {
      warrantyNote: { value: '刹车片质保 6 个月或 1 万公里', confidence: 'high', sourceIndex: 0 },
      note: { value: '右后轮毂划痕车主已查看', confidence: 'high', sourceIndex: 0 },
      completedItems: { value: 'AI试图改已完成项目', confidence: 'high', sourceIndex: 0 },
      settlementNote: { value: '实收 0.01 元', confidence: 'high', sourceIndex: 0 },
      finalMileage: { value: '42,380', confidence: 'high', sourceIndex: 1 }
    },
    photos: [{ sourceIndex: 1, kind: 'delivery' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'delivery',
    context: { items: [], fields: [{ key: 'warrantyNote', value: '' }] }
  }), options);
  assert.deepEqual(result.fields.map((field) => field.key), ['warrantyNote', 'note', 'finalMileage']);
  assert.equal(result.fields[2].value, '42380');
  assert.equal(result.photos.length, 1);
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /由系统自动汇总/);
  assert.match(prompt, /不要写进 fields/);
});

test('案例节点：起草标题与各段内容，照片不接进案例图片', async () => {
  const { options } = buildOptions(JSON.stringify({
    fields: {
      title: { value: '朗逸刹车异响更换前刹车片', confidence: 'high', sourceIndex: 0 },
      'section.faq': { value: '刹车片多久换一次？\n一般 4 万公里检查。', confidence: 'medium', sourceIndex: 0 }
    },
    photos: [{ sourceIndex: 1, kind: 'delivery' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'case',
    context: { items: [{ name: '标题', checklistKey: 'title', text: '' }] }
  }), options);
  assert.deepEqual(result.fields.map((field) => field.key), ['title', 'section.faq']);
  assert.deepEqual(result.photos, []);
  assert.deepEqual(result.items, []);
});

test('拆检节点：只给已授权部位记结果，异常带出增项提示，新部位建议三要素齐全', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    reply: '前刹车分泵拆检发现异常',
    items: [
      { name: '前刹车分泵', status: 'abnormal', note: '活塞卡滞，回位不畅', confidence: 'high', sourceIndex: 1 },
      { name: '刹车盘', status: 'normal', note: '模型多写的备注应被清空', confidence: 'high', sourceIndex: 1 },
      { name: '刹车盘', status: 'done', note: '非法状态不产出', confidence: 'high', sourceIndex: 1 },
      { name: '后刹车分泵', status: 'normal', note: '', confidence: 'high', sourceIndex: 1 },
      { name: '转向拉杆', status: 'abnormal', note: '球头松旷', confidence: 'high', sourceIndex: 1 }
    ],
    photos: [
      { sourceIndex: 1, name: '前刹车分泵', kind: 'teardown' },
      { sourceIndex: 2, name: '前刹车分泵', kind: 'finish' },
      { sourceIndex: 2, name: '无对应部位', kind: 'teardown' }
    ],
    custom: [
      { name: '前轮轴承', reason: '前轮有异响', inspectTarget: '轴承是否磨损', confidence: 'medium', sourceIndex: 1 },
      { name: '平衡杆胶套', reason: '有异响', confidence: 'low', sourceIndex: 1 }
    ]
  }), { order: order({
    plateNumber: '浙A12345',
    inspectionItems: [{ name: '刹车片厚度', result: 'abnormal', note: '磨损接近极限' }]
  }) });
  const result = await assistant.recognize(AUTH, payload({
    node: 'teardown',
    images: [{ url: URL('a') }, { url: URL('b') }],
    context: {
      items: [
        { name: '前刹车分泵', checklistKey: 'ti1', reason: '预检发现刹车片磨损接近极限', inspectTarget: '分泵活塞是否卡滞', authorizationId: 'ta1', authorizationStatus: 'confirmed', recordable: true },
        { name: '刹车盘', checklistKey: 'ti2', reason: '边缘起槽', inspectTarget: '厚度与跳动', authorizationId: 'ta1', authorizationStatus: 'confirmed', recordable: true },
        { name: '后刹车分泵', checklistKey: 'ti3', reason: '渗油', inspectTarget: '是否漏油', authorizationId: 'ta2', authorizationStatus: 'pending', recordable: false },
        { name: '转向拉杆', checklistKey: 'ti4', reason: '松旷', inspectTarget: '球头间隙', authorizationStatus: '', recordable: false }
      ]
    }
  }), options);

  assert.equal(result.aiUsed, true);
  assert.equal(result.nodeLabel, '拆检');
  assert.deepEqual(result.items.map((item) => item.name), ['前刹车分泵', '刹车盘']);
  assert.equal(result.items[0].status, 'abnormal');
  assert.equal(result.items[0].note, '活塞卡滞，回位不畅');
  assert.equal(result.items[0].key, 'ti1');
  assert.equal(result.items[1].status, 'normal');
  assert.equal(result.items[1].note, '', '正常项不留备注');
  // 异常项自动带出增项提示；未授权与待确认的部位只给下一步，不在结果里。
  assert.ok(result.nextSteps.some((step) => step.name === '前刹车分泵' && /带出增项/.test(step.text)));
  assert.ok(result.nextSteps.some((step) => step.name === '后刹车分泵' && /等车主确认/.test(step.text)));
  assert.ok(result.nextSteps.some((step) => step.name === '转向拉杆' && /车主授权/.test(step.text)));
  assert.ok(result.nextSteps.some((step) => step.name === '平衡杆胶套' && /为什么必须拆、拆完看什么/.test(step.text)));
  assert.deepEqual(result.photos.map((photo) => `${photo.sourceIndex}:${photo.kind}:${photo.name}`), [
    '1:teardown:前刹车分泵',
    '2:teardown:无对应部位'
  ]);
  assert.equal(result.photos[0].key, 'ti1');
  assert.deepEqual(result.custom.map((item) => item.name), ['前轮轴承']);
  assert.equal(result.custom[0].reason, '前轮有异响');
  assert.equal(result.custom[0].inspectTarget, '轴承是否磨损');
  assert.equal(result.custom[0].requiresIndividualReview, true);
  assert.deepEqual(result.pending, []);

  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /预检异常项 刹车片厚度（磨损接近极限）/);
  assert.match(prompt, /ti1｜前刹车分泵｜已授权可记录｜未记录｜为什么必须拆：预检发现刹车片磨损接近极限｜拆完看什么：分泵活塞是否卡滞/);
  assert.match(prompt, /后刹车分泵｜待车主确认授权，不能记录/);
  assert.match(prompt, /转向拉杆｜未授权，不能记录/);
  assert.match(prompt, /normal 时 note 必须留空字符串/);
  assert.match(prompt, /拆检记录助手/);
});

test('拆检节点改判与删除：normal 清掉旧现象，跨状态改判缺新原因不产出，清单部位不能对话删除', async () => {
  const { options } = buildOptions(JSON.stringify({
    intent: 'correct',
    reply: '已按店员说明改判',
    corrections: [
      { kind: 'item', checklistKey: 'ti1', status: 'normal', note: '模型写的备注', reason: '复检确认无卡滞', confidence: 'high', sourceIndex: 1 },
      { kind: 'item', checklistKey: 'ti2', status: 'abnormal', note: '', reason: '改判异常', confidence: 'high', sourceIndex: 1 },
      { kind: 'item', checklistKey: 'ti3', status: 'unchecked', note: '车主不同意拆检', reason: '车主放弃拆检', confidence: 'high', sourceIndex: 1 },
      { kind: 'item', checklistKey: 'ti4', status: 'abnormal', note: '磨损', reason: '待授权', confidence: 'high', sourceIndex: 1 }
    ],
    removals: [{ kind: 'item', checklistKey: 'ti1', reason: '想删掉' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'teardown',
    context: {
      items: [
        { name: '前刹车分泵', checklistKey: 'ti1', status: 'abnormal', note: '活塞卡滞', authorizationStatus: 'confirmed', recordable: true },
        { name: '刹车盘', checklistKey: 'ti2', status: 'unchecked', finding: '车主没空', authorizationStatus: 'confirmed', recordable: true },
        { name: '刹车片', checklistKey: 'ti3', status: 'normal', authorizationStatus: 'confirmed', recordable: true },
        { name: '后刹车分泵', checklistKey: 'ti4', status: 'normal', authorizationStatus: 'pending', recordable: false }
      ]
    }
  }), options);

  assert.deepEqual(result.corrections.map((item) => item.checklistKey), ['ti1', 'ti3']);
  assert.equal(result.corrections[0].status, 'normal');
  assert.equal(result.corrections[0].note, '');
  assert.equal(result.corrections[0].previous.status, 'abnormal');
  assert.equal(result.corrections[0].previous.note, '活塞卡滞');
  assert.equal(result.corrections[1].status, 'unchecked');
  assert.equal(result.corrections[1].note, '车主不同意拆检');
  assert.equal(result.corrections[1].previous.status, 'normal');
  assert.deepEqual(result.removals, []);
  assert.ok(result.nextSteps.some((step) => step.name === '前刹车分泵' && /不能通过对话删除/.test(step.text)));
  assert.ok(result.nextSteps.some((step) => step.name === '后刹车分泵' && /等车主确认/.test(step.text)));
});

test('拆检节点：与页面已有结果不一致要标记冲突，页面提示店员选择', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [{ name: '刹车盘', status: 'normal', note: '', confidence: 'high', sourceIndex: 1 }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'teardown',
    context: {
      items: [{ name: '刹车盘', checklistKey: 'ti2', status: 'abnormal', result: 'abnormal', finding: '边缘起槽', authorizationStatus: 'confirmed', recordable: true }]
    }
  }), options);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].status, 'normal');
  assert.equal(result.items[0].existingStatus, 'abnormal');
  assert.equal(result.items[0].conflict, true);
  assert.equal(result.items[0].requiresReview, true);
  assert.deepEqual(result.pending, []);
});

test('与修车流程无关时各节点都不产出草稿', async () => {
  const { options } = buildOptions(JSON.stringify({
    applicable: false,
    reply: '这张照片和本次施工无关，没有填到页面上。',
    items: [{ name: '更换前刹车片', note: '随便写' }],
    photos: [{ sourceIndex: 1, kind: 'finish' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'work',
    context: { items: [{ name: '更换前刹车片', checklistKey: 'ql1' }] }
  }), options);
  assert.equal(result.applicable, false);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.photos, []);
});

test('没有照片也没有文字时直接拒绝', async () => {
  const { options, calls } = buildOptions(CONTENT);
  await assert.rejects(
    () => assistant.recognize(AUTH, payload({ images: [], text: '' }), options),
    (error) => error.status === 400
  );
  assert.equal(calls.fetch, 0);
});

test('他店照片、证件照片、重复照片与外链图片都不能进入识别', async () => {
  const { options } = buildOptions(CONTENT);
  await assert.rejects(
    () => assistant.recognize(AUTH, payload({ images: [{ url: 'storage://merchant-photos/s2/inspection/a.jpg' }] }), options),
    (error) => error.status === 404
  );
  await assert.rejects(
    () => assistant.recognize(AUTH, payload({ images: [{ url: `storage://merchant-photos/${STORE}/certification/a.jpg` }] }), options),
    (error) => error.status === 404
  );
  await assert.rejects(
    () => assistant.recognize(AUTH, payload({ images: [{ url: URL('a') }, { url: URL('a') }] }), options),
    (error) => error.status === 400
  );
  await assert.rejects(
    () => assistant.recognize(AUTH, payload({ images: [{ url: 'https://example.com/a.jpg' }] }), options),
    (error) => error.status === 400
  );
});

test('提示词限定只写可见事实、不猜、不下安全结论、不写价格，要求按部位分段，列出全部清单项及其当前结论、本单事实与之前的对话', () => {
  const prompt = assistant.buildPrompt({
    text: '仪表盘和行驶证',
    imageCount: 2,
    facts: { plate: '浙A12345', vin: '', brand: '大众', model: '朗逸', mileage: '', fuelLevel: '' },
    items: [
      { name: '转向灯', checklistKey: 'light_turn', result: '', safety: true },
      { name: '远近光', checklistKey: 'light_low_high', result: 'normal', safety: false },
      { name: '悬挂、球头、摆臂胶套', checklistKey: 'suspension', result: '', safety: true, liftRequired: true }
    ],
    liftDone: false,
    history: [{ role: 'user', text: '先看行驶证' }, { role: 'assistant', text: '车牌已填入' }]
  });
  assert.match(prompt, /不要猜测/);
  assert.match(prompt, /不下安全结论/);
  assert.match(prompt, /不写价格/);
  assert.match(prompt, /按实际意义判断，不要求文字一致/);
  assert.match(prompt, /无关时 applicable 填 false/);
  assert.match(prompt, /details 只列确实看到或明确说过的内容，按部位或问题逐条写/);
  // 没有历史档案时不占提示词。
  assert.doesNotMatch(prompt, /历史档案/);
  // 回复要像人话、缺口当面说，不再要求闭嘴不提；分不清诉求时用 ask 追问。
  assert.match(prompt, /像店里一起干活的师傅在说话/);
  assert.match(prompt, /还挡着往下走的缺口/);
  assert.match(prompt, /点名是哪一项、缺什么/);
  assert.match(prompt, /已经按口述记过正常时，reply 直说已经记好了，并用一句说清现在卡在哪/);
  assert.match(prompt, /"ask":\{"kind":"none","question":"","value":""/);
  assert.match(prompt, /ask 用来向店员追问一件影响记录的事/);
  assert.doesNotMatch(prompt, /不要提醒缺什么/);
  assert.match(prompt, /看不清或照片里没有的一律不写/);
  // 全部清单项都要列出来，编号与当前结论一起给模型。
  assert.match(prompt, /检查清单（编号｜名称｜当前结论）/);
  assert.match(prompt, /light_turn｜转向灯｜未记录/);
  assert.match(prompt, /light_low_high｜远近光｜正常/);
  assert.match(prompt, /suspension｜悬挂、球头、摆臂胶套｜未记录（需举升）/);
  assert.match(prompt, /当前页面举升状态：未举升/);
  assert.match(prompt, /直接说出某项具体检查发现/);
  assert.match(prompt, /店员明确说没举升.*举升组项目一律不给 result/);
  assert.match(prompt, /"liftState":"unknown"/);
  assert.match(prompt, /liftState 填车辆举升状态/);
  assert.match(prompt, /不要主动长篇罗列待做项/);
  assert.match(prompt, /不要输出 required=false/);
  assert.match(prompt, /不提举升状态或举升是否切换/);
  assert.match(prompt, /reply 不用提举升状态变化/);
  assert.match(prompt, /其中安全项：转向灯/);
  // 已有结论的项目也要照实给出本次结论；清单外的发现与诉求都要有去处。
  assert.match(prompt, /已经记录过结论的项目也要照实给出这次看到的结论/);
  assert.match(prompt, /清单之外确实看到的发现不能丢/);
  assert.match(prompt, /intake\.demand 是车主诉求/);
  assert.match(prompt, /intake\.symptomCondition 是故障出现的时间与条件/);
  // 编排规则与页面编排共用同一套口径，结论可以引用这次编排出来的项目。
  assert.match(prompt, /plan 是针对车主诉求的检测编排/);
  assert.match(prompt, /一个检测项目最多出现一次，按部位分/);
  assert.match(prompt, /固定项已有的部位不要写进 plan\.checks，需要加强检测时把具体检测方法写进 plan\.hints/);
  assert.match(prompt, /items 里可以引用你这次在 plan\.checks 里给出的检测项/);
  // 结论必须明确可执行：要么说清故障在哪，要么说清怎么才能确定。
  assert.match(prompt, /结论必须明确、可执行/);
  assert.match(prompt, /禁止只写「需要进一步检测」/);
  assert.match(prompt, /followUp 写这一项的下一步/);
  assert.match(prompt, /车牌 浙A12345/);
  assert.match(prompt, /仪表盘和行驶证/);
  assert.match(prompt, /之前的对话/);
  assert.match(prompt, /店员：先看行驶证/);
  assert.match(prompt, /助手：车牌已填入/);
});

test('举升上下文、举升回执与撤回快照都通过接口与留痕校验', () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const parsed = assistantRecognizeSchema.parse({
    node: 'precheck',
    orderId: 'o1',
    context: {
      liftDone: true,
      items: [{ name: '悬挂、球头、摆臂胶套', checklistKey: 'suspension', liftRequired: true }]
    }
  });
  assert.equal(parsed.context.liftDone, true);
  assert.equal(parsed.context.items[0].liftRequired, true);
  const trace = assistantTraceSchema.parse({
    orderId: 'o1',
    messageId: 'm_1797669028959_a1',
    summary: {
      liftText: '已勾选举升',
      undo: { fields: [], lift: { value: false }, items: [], extrasAdded: [], extrasRemoved: [], photoUrls: [] }
    }
  });
  assert.equal(trace.summary.liftText, '已勾选举升');
  assert.equal(trace.summary.undo.lift.value, false);
});

test('举升推断与过滤：举升组发现按已举升处理，明确没举升时不产出举升组结论和需举升下一步', async () => {
  const liftItem = {
    name: '悬挂、球头、摆臂胶套',
    checklistKey: 'suspension',
    result: 'unchecked',
    safety: true,
    liftRequired: true
  };
  const { options: liftedOptions, calls } = buildOptions(JSON.stringify({
    applicable: true,
    intent: 'record',
    liftState: 'unknown',
    reply: '底盘胶套松动已记',
    items: [{
      checklistKey: 'suspension',
      name: '悬挂、球头、摆臂胶套',
      result: 'abnormal',
      bodyPart: '左前下摆臂',
      note: '胶套松动',
      confidence: 'high',
      sourceIndex: 0,
      followUp: { kind: 'lift', what: '举升后复查' }
    }]
  }));
  const lifted = await assistant.recognize(
    AUTH,
    payload({ text: '底盘胶套有点松动', images: [{ url: URL('a') }], context: { liftDone: false, items: [liftItem] } }),
    liftedOptions
  );
  assert.equal(lifted.liftState, 'lifted');
  assert.equal(lifted.checked.length, 1);
  assert.equal(lifted.checked[0].result, 'abnormal');
  assert.equal(lifted.checked[0].liftRequired, true);
  assert.equal(lifted.nextSteps.some((step) => step.kind === 'lift'), false);
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /当前页面举升状态：未举升/);
  assert.match(prompt, /suspension｜悬挂、球头、摆臂胶套｜未检查（需举升）/);

  const { options: noLiftOptions } = buildOptions(JSON.stringify({
    applicable: true,
    intent: 'record',
    liftState: 'not_lifted',
    reply: '没举升就先不记胶套',
    items: [{
      checklistKey: 'suspension',
      name: '悬挂、球头、摆臂胶套',
      result: 'abnormal',
      bodyPart: '左前',
      note: '松动',
      confidence: 'high',
      sourceIndex: 0,
      followUp: { kind: 'lift', what: '举升' }
    }]
  }));
  const noLift = await assistant.recognize(
    AUTH,
    payload({
      text: '还没举升',
      images: [{ url: URL('a') }],
      context: {
        liftDone: true,
        items: [Object.assign({}, liftItem, { result: 'abnormal' })]
      }
    }),
    noLiftOptions
  );
  assert.equal(noLift.liftState, 'not_lifted');
  assert.deepEqual(noLift.checked, []);
  assert.deepEqual(noLift.nextSteps, []);
});

test('有历史档案时把摘要交给模型，并要求历史只作参考', () => {
  const prompt = assistant.buildPrompt({
    text: '右前轮再看看',
    imageCount: 1,
    facts: {},
    items: [],
    history: [],
    archive: '车辆：起亚 赛拉图。\n历次进店：\n- 2026-06-01 42300km 常规保养'
  });
  assert.match(prompt, /这台车的历史档案（门店记录，仅供参考）/);
  assert.match(prompt, /- 2026-06-01 42300km 常规保养/);
  assert.match(prompt, /不要把历史异常当成本次发现/);
  assert.match(prompt, /不相关就不要提历史/);
});

test('里程归一化只在有数字时给出，保留已有单位', () => {
  assert.equal(assistant.normalizeMileage('42300'), '42300 km');
  assert.equal(assistant.normalizeMileage(' 42,300 '), '42300 km');
  assert.equal(assistant.normalizeMileage('仪表显示 42300'), '42300 km');
  assert.equal(assistant.normalizeMileage('42300公里'), '42300公里');
  assert.equal(assistant.normalizeMileage('看不清'), '');
});

test('应用留痕记录 AI 自动填了什么，并把应用结果写回对应的回复', async () => {
  const rows = [];
  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => { rows.push(data); return data; } },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  const summary = {
    fieldsText: '车牌 浙A·12345',
    itemsText: '',
    customText: '',
    liftText: '',
    planText: '',
    nextText: '',
    unclearText: '',
    reviewText: '',
    evidenceText: '',
    skippedText: '',
    conflicts: []
  };
  await assistant.trace(AUTH, { orderId: 'o1', messageId: 'm_1797669028959_a1', fields: ['车牌', '车架号'], items: ['转向灯'], summary }, { db });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'ai.assistant_applied');
  assert.equal(rows[0].storeId, STORE);
  assert.match(rows[0].text, /字段 2 项（车牌、车架号）/);
  assert.match(rows[0].text, /条目 1 项（转向灯）/);
  assert.match(rows[0].text, /待店员确认/);
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0].where, { id: 'm_1797669028959_a1', orderId: 'o1', storeId: STORE });
  assert.deepEqual(updated[0].data.applied, Object.assign({
    plan: null,
    // 改判回执、未记录项协商与撤回快照：这次都没有，存空值。
    corrections: [],
    gaps: [],
    undoable: false,
    undoneText: '',
    undo: null
  }, summary));

  // 清单外新增与待选择的冲突一起留痕，冲突连同写回所需内容存下。
  await assistant.trace(AUTH, {
    orderId: 'o1',
    messageId: 'm_1797669028961_a3',
    fields: [],
    items: [],
    custom: ['发动机烧机油'],
    summary: {
      fieldsText: '',
      itemsText: '',
      customText: '发动机烧机油（发动机，异常）',
      liftText: '已取消举升，悬挂、球头、摆臂胶套已改回未检查',
      undo: { fields: [], lift: { value: true }, items: [], extrasAdded: [], extrasRemoved: [], photoUrls: [] },
      reviewText: '',
      evidenceText: '',
      skippedText: '',
      conflicts: [{
        id: 'c1',
        kind: 'item',
        label: '远近光',
        currentText: '正常',
        nextText: '异常 · 左前大灯',
        status: 'pending',
        checklistKey: 'light_low_high',
        name: '远近光',
        result: 'abnormal',
        bodyPart: '左前大灯',
        note: '近光不亮',
        photoUrl: 'storage://a',
        photoPreviewUrl: 'http://a'
      }]
    }
  }, { db });
  assert.equal(rows.length, 2);
  assert.match(rows[1].text, /清单外新增 1 项（发动机烧机油）/);
  assert.match(rows[1].text, /另有 1 项与页面结论不一致，待店员选择/);
  assert.equal(updated.length, 2);
  assert.equal(updated[1].data.applied.conflicts.length, 1);
  assert.equal(updated[1].data.applied.conflicts[0].checklistKey, 'light_low_high');
  assert.equal(updated[1].data.applied.conflicts[0].status, 'pending');
  assert.equal(updated[1].data.applied.liftText, '已取消举升，悬挂、球头、摆臂胶套已改回未检查');
  assert.equal(updated[1].data.applied.undo.lift.value, true);

  // 没有可应用内容时仍把结果写回回复，但不写审计。
  await assistant.trace(AUTH, {
    orderId: 'o1',
    messageId: 'm_1797669028960_a2',
    fields: [],
    items: [],
    summary: { fieldsText: '', itemsText: '', reviewText: '', evidenceText: '', skippedText: '刹车片/刹车盘厚度（未举升）' }
  }, { db });
  assert.equal(rows.length, 2);
  assert.equal(updated.length, 3);

  const missing = {
    repairOrder: { findFirst: async () => null },
    auditTrail: { create: async () => {} },
    assistantMessage: { updateMany: async () => ({ count: 0 }) }
  };
  await assert.rejects(
    () => assistant.trace(AUTH, { orderId: 'o2', fields: [], items: [] }, { db: missing }),
    (error) => error.status === 404
  );
});

test('下次打开时加载已保存的对话', async () => {
  const rows = [
    { id: 'm_1', role: 'user', text: '铭牌', photos: [{ url: URL('a') }], payload: null, applied: null, createdAt: new Date('2026-12-19T01:00:00Z') },
    {
      id: 'm_2',
      role: 'ai',
      text: '已填入页面。',
      photos: null,
      payload: { applicable: true, notice: '', details: [{ label: '车架号', text: '已抄录' }] },
      applied: { fieldsText: '车架号 LSVAM4187C2184847', itemsText: '', reviewText: '', evidenceText: '', skippedText: '' },
      createdAt: new Date('2026-12-19T01:00:01Z')
    },
    { id: 'm_3', role: 'ai', text: '和修车流程无关。', photos: null, payload: { applicable: false }, applied: null, createdAt: new Date('2026-12-19T01:00:02Z') }
  ];
  const queries = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    assistantMessage: { findMany: async (args) => { queries.push(args); return rows.slice().reverse(); } }
  };
  const result = await assistant.listMessages(AUTH, { orderId: 'o1', node: 'precheck' }, { db });
  assert.deepEqual(queries[0].where, { orderId: 'o1', node: 'precheck' });
  assert.deepEqual(result.messages.map((message) => message.id), ['m_1', 'm_2', 'm_3']);
  assert.equal(result.messages[0].role, 'user');
  assert.equal(result.messages[0].photos.length, 1);
  assert.match(result.messages[0].photos[0].previewUrl, /key=/);
  assert.equal(result.messages[1].applicable, true);
  assert.deepEqual(result.messages[1].details, [{ label: '车架号', text: '已抄录' }]);
  assert.equal(result.messages[1].applied.fieldsText, '车架号 LSVAM4187C2184847');
  assert.equal(result.messages[2].applicable, false);
  assert.equal(result.messages[2].applied, null);

  const missing = { repairOrder: { findFirst: async () => null } };
  await assert.rejects(
    () => assistant.listMessages(AUTH, { orderId: 'o2', node: 'precheck' }, { db: missing }),
    (error) => error.status === 404
  );
});

test('进度盘点、推荐报价与进入报价的按钮状态随应用结果存回，读取时补默认值', async () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const payload = {
    orderId: 'o1',
    messageId: 'm_1797669028959_a1',
    fields: [],
    items: [],
    summary: {
      fieldsText: '',
      itemsText: '',
      progressText: '这次填入 2 项接车与车辆资料。还缺：必检项未完成 3 项。还不能完成预检：必检项未完成 3 项',
      quoteText: '更换前刹车片（依据：预检异常 · 刹车片厚度；磨损接近极限）',
      advance: {
        status: 'blocked',
        choices: ['continue', 'force'],
        hint: '预检还没满足完成条件',
        quoteUrl: ''
      },
      conflicts: []
    }
  };
  // 入参校验保留这些新字段，不会被当成未知字段丢掉。
  assert.equal(assistantTraceSchema.parse(payload).summary.progressText, payload.summary.progressText);

  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => data },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  await assistant.trace(AUTH, payload, { db });
  const applied = updated[0].data.applied;
  assert.match(applied.progressText, /必检项未完成/);
  assert.match(applied.quoteText, /更换前刹车片/);
  assert.equal(applied.advance.status, 'blocked');
  assert.deepEqual(applied.advance.choices, ['continue', 'force']);
  assert.equal(applied.advance.hint, '预检还没满足完成条件');

  // 旧对话没有这些字段：读取时补默认值，页面渲染不必再判断。
  const rows = [{
    id: 'm_2',
    role: 'ai',
    text: '已填入页面。',
    photos: null,
    payload: { applicable: true },
    applied: { fieldsText: '车架号 LSVAM4187C2184847' },
    createdAt: new Date('2026-12-19T01:00:01Z')
  }];
  const readDb = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    assistantMessage: { findMany: async () => rows.slice().reverse() }
  };
  const result = await assistant.listMessages(AUTH, { orderId: 'o1', node: 'precheck' }, { db: readDb });
  assert.equal(result.messages[0].applied.progressText, '');
  assert.equal(result.messages[0].applied.quoteText, '');
  assert.equal(result.messages[0].applied.advance, null);
});

test('各节点的推进按钮与下一步入口随应用结果存回：进入下一步、按钮文案与竣工页入口都保留', async () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const payload = {
    orderId: 'o1',
    messageId: 'm_1797669028959_a2',
    fields: [],
    items: [],
    summary: {
      progressText: '这次确认 2 项核验。竣工已满足提交条件，可以提交并进入交车',
      advance: {
        status: 'done',
        choices: ['next'],
        nextLabel: '提交质检',
        nextUrl: '/pages/handover/index?id=o1',
        nextUrlLabel: '去交车页',
        hint: '竣工已完成，可以进入交车'
      }
    }
  };
  const parsed = assistantTraceSchema.parse(payload).summary.advance;
  assert.deepEqual(parsed.choices, ['next']);
  assert.equal(parsed.nextLabel, '提交质检');
  assert.equal(parsed.nextUrl, '/pages/handover/index?id=o1');
  assert.equal(parsed.nextUrlLabel, '去交车页');

  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => data },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  await assistant.trace(AUTH, payload, { db });
  const advance = updated[0].data.applied.advance;
  assert.deepEqual(advance.choices, ['next']);
  assert.equal(advance.nextLabel, '提交质检');
  assert.equal(advance.nextUrl, '/pages/handover/index?id=o1');
  assert.equal(advance.nextUrlLabel, '去交车页');
});

test('改判：店员纠正已有记录时产出更正与原值，同一项不重复记为新记录', async () => {
  const content = JSON.stringify({
    reply: '明白了，是泥渍不是划痕。',
    intent: 'correct',
    corrections: [{
      checklistKey: 'body_parts',
      name: '车身划痕、漆面与外观件',
      result: 'abnormal',
      bodyPart: '右前翼子板',
      note: '右前翼子板有泥渍，可清洗掉，不是划痕',
      reason: '店员说不是划痕，是泥渍',
      confidence: 'high',
      sourceIndex: 1
    }],
    items: [{
      checklistKey: 'body_parts',
      name: '车身划痕、漆面与外观件',
      result: 'abnormal',
      bodyPart: '右前翼子板',
      note: '右前翼子板有泥渍，可清洗掉，不是划痕',
      confidence: 'high',
      sourceIndex: 1
    }]
  });
  const { options } = buildOptions(content);
  const result = await assistant.recognize(AUTH, payload({
    text: '不是划痕，是泥渍',
    images: [{ url: URL('a') }],
    context: {
      items: [{
        name: '车身划痕、漆面与外观件',
        checklistKey: 'body_parts',
        result: 'abnormal',
        bodyPart: '右前翼子板',
        note: '右前翼子板有约 10cm 划痕'
      }]
    }
  }), options);

  assert.equal(result.intent, 'correct');
  assert.equal(result.corrections.length, 1);
  const fix = result.corrections[0];
  assert.equal(fix.checklistKey, 'body_parts');
  assert.equal(fix.previous.result, 'abnormal');
  assert.equal(fix.previous.note, '右前翼子板有约 10cm 划痕');
  assert.equal(fix.note, '右前翼子板有泥渍，可清洗掉，不是划痕');
  assert.match(fix.reason, /泥渍/);
  // 同一项已经在更正里处理过，不再当作这次的新记录重复落地。
  assert.deepEqual(result.checked.map((item) => item.name), []);
});

test('删除与「全部好了」如实带回：只清已有记录，不替店员补齐未记录项', async () => {
  const content = JSON.stringify({
    reply: '好，我先记下你已经检查完的部分。',
    intent: 'claim_complete',
    removals: [{ checklistKey: 'wiper', name: '雨刮与玻璃水', reason: '店员说不是雨刮的问题，删掉这条' }],
    claimComplete: { claimed: true, reason: '店员说预检全部好了' }
  });
  const { options } = buildOptions(content);
  const result = await assistant.recognize(AUTH, payload({
    text: '预检全部好了，刚才雨刮那条不是雨刮的问题，删掉',
    images: [],
    context: {
      items: [
        { name: '雨刮与玻璃水', checklistKey: 'wiper', result: 'abnormal', note: '喷水无力' },
        { name: '转向灯', checklistKey: 'light_turn', result: '' }
      ]
    }
  }), options);

  assert.equal(result.intent, 'claim_complete');
  assert.equal(result.claimComplete.claimed, true);
  assert.match(result.claimComplete.reason, /全部好了/);
  assert.equal(result.removals.length, 1);
  assert.equal(result.removals[0].checklistKey, 'wiper');
  assert.equal(result.removals[0].previous.result, 'abnormal');
  assert.equal(result.removals[0].previous.note, '喷水无力');
  // 没提到的项目保持未记录，不因为「全部好了」被自动填结论。
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.pending, ['转向灯']);
});

test('口述全部正常时模型逐条列出的纯正常项交回页面按口述补记，有照片依据与异常结论照常保留', async () => {
  const content = JSON.stringify({
    reply: '已按口述把未检项记为正常。',
    intent: 'claim_complete',
    claimComplete: { claimed: true, reason: '店员说其他全部正常，都检查完了' },
    items: [
      { checklistKey: 'light_turn', name: '转向灯', result: 'normal', note: '店员口述正常', confidence: 'high', sourceIndex: 0 },
      { checklistKey: 'tire_tread', name: '胎纹深度、鼓包与偏磨', result: 'normal', confidence: 'high', sourceIndex: 1 },
      { checklistKey: 'body_parts', name: '车身划痕、漆面与外观件', result: 'abnormal', bodyPart: '车身右侧', note: '一道划痕', confidence: 'high', sourceIndex: 0 }
    ]
  });
  const { options } = buildOptions(content);
  const result = await assistant.recognize(AUTH, payload({
    text: '其他全部正常，都检查完了',
    images: [{ url: URL('a') }],
    context: {
      items: [
        { name: '转向灯', checklistKey: 'light_turn', result: '', safety: true },
        { name: '胎纹深度、鼓包与偏磨', checklistKey: 'tire_tread', result: '', safety: true },
        { name: '车身划痕、漆面与外观件', checklistKey: 'body_parts', result: '' }
      ]
    }
  }), options);

  assert.equal(result.claimComplete.claimed, true);
  assert.deepEqual(result.checked.map((item) => item.checklistKey), ['tire_tread', 'body_parts']);
  assert.equal(result.checked[0].sourceIndex, 1);
  assert.equal(result.checked[1].result, 'abnormal');
  assert.equal(result.checked.some((item) => item.checklistKey === 'light_turn'), false);
});

test('改判回执、逐项协商与撤回快照随应用结果存回，旧对话补默认值', async () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const summary = {
    fieldsText: '',
    itemsText: '',
    corrections: [{
      id: 'f1',
      label: '车身划痕、漆面与外观件',
      currentText: '原来的检测结论是「异常」，说明「约 10cm 划痕」',
      nextText: '按照您上传的照片分析，结论是「异常」，说明「有泥渍，可清洗掉」',
      reason: '店员说不是划痕，是泥渍'
    }],
    gaps: [{ key: 'c_light_turn', checklistKey: 'light_turn', name: '转向灯' }],
    undoable: true,
    undo: {
      fields: [],
      items: [{
        checklistKey: 'body_parts',
        name: '车身划痕、漆面与外观件',
        result: 'abnormal',
        handling: 'now',
        bodyPart: '右前翼子板',
        note: '右前翼子板有约 10cm 划痕'
      }],
      extrasAdded: [],
      extrasRemoved: [],
      photoUrls: []
    },
    conflicts: []
  };
  const payload = { orderId: 'o1', messageId: 'm_1797669028959_a4', fields: [], items: [], summary };
  const parsed = assistantTraceSchema.parse(payload).summary;
  assert.equal(parsed.corrections[0].reason, '店员说不是划痕，是泥渍');
  assert.equal(parsed.gaps[0].checklistKey, 'light_turn');
  assert.equal(parsed.undo.items[0].note, '右前翼子板有约 10cm 划痕');

  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => data },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  await assistant.trace(AUTH, payload, { db });
  const applied = updated[0].data.applied;
  assert.equal(applied.corrections.length, 1);
  assert.equal(applied.gaps[0].name, '转向灯');
  assert.equal(applied.undoable, true);
  assert.equal(applied.undo.items[0].result, 'abnormal');

  // 旧对话没有这些字段：读取时补默认值，页面渲染不必再判断。
  const rows = [{
    id: 'm_2', role: 'ai', text: '已填入页面。', photos: null,
    payload: { applicable: true }, applied: { fieldsText: '车架号 LSVAM4187C2184847' },
    createdAt: new Date('2026-12-19T01:00:01Z')
  }];
  const readDb = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    assistantMessage: { findMany: async () => rows.slice().reverse() }
  };
  const read = await assistant.listMessages(AUTH, { orderId: 'o1', node: 'precheck' }, { db: readDb });
  assert.deepEqual(read.messages[0].applied.corrections, []);
  assert.deepEqual(read.messages[0].applied.gaps, []);
  assert.equal(read.messages[0].applied.undoable, false);
  assert.equal(read.messages[0].applied.undoneText, '');
});

test('施工节点改判与删除：只动被点名项目，未提到的字段保留原值，同一项不重复记为新记录', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    reply: '已把施工记录和工位改过来了。',
    intent: 'correct',
    corrections: [{
      checklistKey: 'ql1',
      name: '更换前刹车片',
      note: '已更换前轮刹车片并复紧',
      station: '2号举升机',
      reason: '刚才工位写错了'
    }, {
      checklistKey: 'ql1',
      name: '更换前刹车片',
      note: '重复一条',
      reason: '重复'
    }],
    removals: [{ checklistKey: 'ql2', name: '更换机油机滤', reason: '这项没有施工，误加了' }],
    items: [{
      checklistKey: 'ql1',
      name: '更换前刹车片',
      note: '改判时模型顺手写的 items 不应再当新记录',
      actionBasis: 'owner_request'
    }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'work',
    images: [{ url: URL('a') }],
    context: {
      items: [
        {
          name: '更换前刹车片',
          checklistKey: 'ql1',
          note: '旧说明',
          actionBasis: 'confirmed_fault',
          actionBasisNote: '拆检确认刹车片磨损到极限',
          station: '1号举升机',
          oldPartsStatus: 'take',
          oldPartsNote: '旧件交车主'
        },
        { name: '更换机油机滤', checklistKey: 'ql2', note: '换了机油机滤', actionBasis: 'owner_request' }
      ]
    }
  }), options);

  assert.equal(result.intent, 'correct');
  assert.equal(result.corrections.length, 1);
  const fix = result.corrections[0];
  assert.equal(fix.kind, 'item');
  assert.equal(fix.checklistKey, 'ql1');
  assert.equal(fix.note, '已更换前轮刹车片并复紧');
  assert.equal(fix.station, '2号举升机');
  // 没点名的字段沿用原值；处理依据不再参与改判。
  assert.equal('actionBasis' in fix, false);
  assert.equal(fix.oldPartsStatus, 'take');
  assert.equal(fix.oldPartsNote, '旧件交车主');
  assert.equal(fix.previous.note, '旧说明');
  assert.equal(fix.previous.station, '1号举升机');
  assert.equal('actionBasis' in fix.previous, false);
  assert.equal(result.removals.length, 1);
  assert.equal(result.removals[0].checklistKey, 'ql2');
  assert.equal(result.removals[0].previous.note, '换了机油机滤');
  assert.equal('actionBasis' in result.removals[0].previous, false);
  // 改判与删除不再产出新的草稿条目或照片。
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.photos, []);
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.doesNotMatch(prompt, /confirmed_fault|actionBasis/);
  assert.match(prompt, /改判/);
});

test('改判与删除不产出无变化的项：同一内容或本来没有记录都不算改判', async () => {
  const { options } = buildOptions(JSON.stringify({
    reply: '这条本来就是这样。',
    intent: 'correct',
    corrections: [{
      checklistKey: 'ql1',
      name: '更换前刹车片',
      note: '旧说明',
      station: '1号举升机',
      reason: '重复说法'
    }],
    removals: [{ checklistKey: 'ql2', name: '更换机油机滤', reason: '本来就没记' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'work',
    images: [{ url: URL('a') }],
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'ql1', note: '旧说明', station: '1号举升机' },
        { name: '更换机油机滤', checklistKey: 'ql2' }
      ]
    }
  }), options);
  assert.equal(result.intent, 'correct');
  assert.deepEqual(result.corrections, []);
  assert.deepEqual(result.removals, []);
  assert.deepEqual(result.items, []);
});

test('质检节点改判为通过时清掉旧问题描述，删除未记录项不产出', async () => {
  const { options, calls } = buildOptions(JSON.stringify({
    reply: '复检正常，已改回通过。',
    intent: 'correct',
    corrections: [{ name: '更换前刹车片', status: 'passed', note: '漆面复检平整', reason: '复检异响没了' }],
    removals: [{ checklistKey: 'ql2', name: '更换机油机滤', reason: '本来就没记' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'quality',
    images: [{ url: URL('a') }],
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'ql1', status: 'issue', note: '右前轮有异响' },
        { name: '更换机油机滤', checklistKey: 'ql2', status: '', note: '' }
      ]
    }
  }), options);
  assert.equal(result.corrections.length, 1);
  assert.equal(result.corrections[0].status, 'passed');
  assert.equal(result.corrections[0].result, 'passed');
  assert.equal(result.corrections[0].note, '');
  assert.equal(result.corrections[0].previous.status, 'issue');
  assert.equal(result.corrections[0].previous.note, '右前轮有异响');
  assert.deepEqual(result.removals, []);
  assert.deepEqual(result.items, []);
  const prompt = calls.bodies[0].messages[0].content[0].text;
  assert.match(prompt, /改判为 passed 时 note 必须留空字符串/);
  assert.match(prompt, /不要声称写入了备注/);
});

test('竣工节点改判字段与核验项、删除误填字段：字段与项目都只动被点名的', async () => {
  const { options } = buildOptions(JSON.stringify({
    reply: '路试里程改成 5.2 公里，核验结论也补上了。',
    intent: 'correct',
    corrections: [
      { kind: 'field', key: 'roadTestDistance', value: '5.2 km', reason: '里程写错' },
      { kind: 'item', checklistKey: 'ql1', name: '更换前刹车片', status: 'pass', note: '防松标记已复核', reason: '刚才漏了结论' }
    ],
    removals: [{ kind: 'field', key: 'inspector', reason: '核验人填错了，先清掉' }],
    fields: { inspector: { value: '不该再填' } },
    items: [{ name: '扭矩复紧', status: 'pass' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'completion',
    images: [{ url: URL('a') }],
    context: {
      fields: [
        { key: 'roadTestDistance', label: '路试里程', value: '3' },
        { key: 'inspector', label: '核验人', value: '王师傅' }
      ],
      items: [{ name: '更换前刹车片', checklistKey: 'ql1' }]
    }
  }), options);
  const fixField = result.corrections.find((item) => item.kind === 'field');
  const fixItem = result.corrections.find((item) => item.kind === 'item');
  assert.equal(fixField.key, 'roadTestDistance');
  assert.equal(fixField.value, '5.2');
  assert.equal(fixField.previous.value, '3');
  assert.equal(fixItem.checklistKey, 'ql1');
  assert.equal(fixItem.status, 'pass');
  assert.equal(fixItem.note, '防松标记已复核');
  assert.deepEqual(fixItem.previous, { status: '', note: '' });
  assert.equal(result.removals.length, 1);
  assert.equal(result.removals[0].kind, 'field');
  assert.equal(result.removals[0].key, 'inspector');
  assert.equal(result.removals[0].previous.value, '王师傅');
  // 改判/删除不带新的字段草稿与核验项。
  assert.deepEqual(result.fields, []);
  assert.deepEqual(result.items, []);
});

test('交车与案例节点按字段改判和删除，原值来自页面上下文', async () => {
  const deliveryOptions = buildOptions(JSON.stringify({
    reply: '质保说明已更正。',
    intent: 'correct',
    corrections: [{ kind: 'field', key: 'warrantyNote', value: '刹车片质保 6 个月或 1 万公里', reason: '期限写错了' }],
    removals: [{ kind: 'field', key: 'finalMileage', reason: '里程不用改' }]
  })).options;
  const delivery = await assistant.recognize(AUTH, payload({
    node: 'delivery',
    images: [{ url: URL('a') }],
    context: {
      items: [{ name: '质保与后续', checklistKey: 'warranty', text: '旧质保' }],
      fields: [
        { key: 'warrantyNote', label: '质保与后续', value: '旧质保' },
        { key: 'finalMileage', label: '交车里程', value: '42300' }
      ]
    }
  }), deliveryOptions);
  assert.equal(delivery.corrections.length, 1);
  assert.equal(delivery.corrections[0].key, 'warrantyNote');
  assert.equal(delivery.corrections[0].previous.value, '旧质保');
  assert.equal(delivery.removals.length, 1);
  assert.equal(delivery.removals[0].key, 'finalMileage');
  assert.equal(delivery.removals[0].previous.value, '42300');
  assert.deepEqual(delivery.fields, []);

  const caseOptions = buildOptions(JSON.stringify({
    reply: '标题和概述已经改好。',
    intent: 'correct',
    corrections: [{ kind: 'field', key: 'title', value: '朗逸右前轮异响更换刹车片实录', reason: '原标题太笼统' }],
    removals: [{ kind: 'field', key: 'section.faq', reason: '这一段是误加的' }]
  })).options;
  const caseResult = await assistant.recognize(AUTH, payload({
    node: 'case',
    images: [{ url: URL('a') }],
    context: {
      items: [{ name: '标题', checklistKey: 'title', text: '旧标题' }],
      fields: [
        { key: 'title', label: '标题', value: '旧标题' },
        { key: 'section.faq', label: '常见问题', value: '旧问答' }
      ]
    }
  }), caseOptions);
  assert.equal(caseResult.corrections.length, 1);
  assert.equal(caseResult.corrections[0].key, 'title');
  assert.equal(caseResult.corrections[0].previous.value, '旧标题');
  assert.equal(caseResult.removals.length, 1);
  assert.equal(caseResult.removals[0].key, 'section.faq');
  assert.equal(caseResult.removals[0].previous.value, '旧问答');
  assert.deepEqual(caseResult.fields, []);
});

test('撤回与询问意图不产出任何草稿，即使模型顺带写了字段或条目', async () => {
  const { options } = buildOptions(JSON.stringify({
    reply: '已经撤销上一次改动。',
    intent: 'undo',
    items: [{ checklistKey: 'ql1', name: '更换前刹车片', note: '不该落地' }],
    fields: { warrantyNote: { value: '不该落地' } },
    photos: [{ sourceIndex: 1, kind: 'finish' }],
    corrections: [{ checklistKey: 'ql1', name: '更换前刹车片', note: '不该落地', reason: '无' }],
    removals: [{ checklistKey: 'ql1', name: '更换前刹车片', reason: '无' }]
  }));
  const undoResult = await assistant.recognize(AUTH, payload({
    node: 'work',
    images: [{ url: URL('a') }],
    context: { items: [{ name: '更换前刹车片', checklistKey: 'ql1', note: '旧说明' }] }
  }), options);
  assert.equal(undoResult.intent, 'undo');
  assert.deepEqual(undoResult.items, []);
  assert.deepEqual(undoResult.fields, []);
  assert.deepEqual(undoResult.photos, []);
  assert.deepEqual(undoResult.corrections, []);
  assert.deepEqual(undoResult.removals, []);

  const askOptions = buildOptions(JSON.stringify({
    reply: '你想改哪一项？',
    intent: 'ask',
    items: [{ checklistKey: 'ql1', name: '更换前刹车片', status: 'pass' }]
  })).options;
  const askResult = await assistant.recognize(AUTH, payload({
    node: 'quality',
    images: [],
    text: '帮我改一下质检',
    context: { items: [{ name: '更换前刹车片', checklistKey: 'ql1' }] }
  }), askOptions);
  assert.equal(askResult.intent, 'ask');
  assert.deepEqual(askResult.items, []);
});

test('撤回快照与独立撤回留痕：新键逐字存回，改判/删除只记一次审计', async () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const rows = [];
  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => { rows.push(data); return data; } },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  const summary = {
    fieldsText: '',
    itemsText: '',
    corrections: [
      { id: 'c1', kind: 'correct', label: '更换前刹车片', currentText: '原来的施工说明是「旧说明」', nextText: '现在是「已更换」', reason: '工位写错' },
      { id: 'c2', kind: 'remove', label: '误加项目', currentText: '原来是「临时记录」', nextText: '已清空', reason: '误加' }
    ],
    undoable: true,
    undo: {
      fields: [
        { path: 'section.warranty', value: '第一行\n第二行', flag: 'confirmed' },
        { path: 'certificateNote', value: 'y'.repeat(2000) }
      ],
      items: [{
        checklistKey: 'ql1',
        name: '更换前刹车片',
        result: 'pass',
        note: '旧说明',
        actionBasis: 'confirmed_fault',
        actionBasisNote: '拆检确认磨损',
        station: '1号举升机',
        oldPartsStatus: 'take',
        oldPartsNote: '旧件交车主'
      }],
      extrasAdded: [],
      extrasRemoved: [],
      photoUrls: [`storage://merchant-photos/${STORE}/delivery/2026/12/19/a.jpg`]
    },
    conflicts: []
  };
  const payload = { orderId: 'o1', messageId: 'm_1797669028959_a6', fields: [], items: [], summary };
  const parsed = assistantTraceSchema.parse(payload);
  assert.equal(parsed.summary.undo.fields[0].flag, 'confirmed');
  assert.equal(parsed.event, 'apply');

  await assistant.trace(AUTH, payload, { db });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'ai.assistant_applied');
  assert.match(rows[0].text, /改判 1 项（更换前刹车片）/);
  assert.match(rows[0].text, /删除 1 项（误加项目）/);
  const applied = updated[0].data.applied;
  assert.equal(applied.corrections.length, 2);
  assert.equal(applied.undo.fields[0].value, '第一行\n第二行');
  assert.equal(applied.undo.fields[0].flag, 'confirmed');
  assert.equal(applied.undo.fields[1].value.length, 2000);
  assert.equal(applied.undo.items[0].result, 'pass');
  assert.equal('actionBasis' in applied.undo.items[0], false);
  assert.equal('actionBasisNote' in applied.undo.items[0], false);
  assert.equal(applied.undo.items[0].station, '1号举升机');
  assert.equal(applied.undo.items[0].oldPartsNote, '旧件交车主');
  assert.equal(applied.undo.photoUrls.length, 1);

  // 协商或推进沿用同一条回复：只写回状态，不重复记改判/删除审计。
  await assistant.trace(AUTH, Object.assign({}, payload, { event: 'update', fields: [], items: [], custom: [] }), { db });
  assert.equal(rows.length, 1);
  assert.equal(updated.length, 2);

  // 撤回是一次独立动作：单独留痕，同时把回复标成已撤回。
  await assistant.trace(AUTH, {
    orderId: 'o1',
    messageId: 'm_1797669028959_a7',
    event: 'undo',
    fields: [],
    items: [],
    summary: { fieldsText: '', itemsText: '', undoneText: '已撤回：更换前刹车片' }
  }, { db });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].action, 'ai.assistant_undone');
  assert.match(rows[1].text, /撤回改动：已撤回：更换前刹车片/);
  const undone = updated[updated.length - 1].data.applied;
  assert.equal(undone.undoable, false);
  assert.equal(undone.undoneText, '已撤回：更换前刹车片');
  // 长文本与换行不走 cleanText 的压平逻辑，撤回时逐字还原。
  assert.equal(applied.undo.fields[1].value.startsWith('yyy'), true);
  assert.equal(applied.undo.fields[1].value.length, 2000);
});

test('报价节点：加项只认店员说过的金额，没给金额的行标成要补价，问答齐全才算一条车主提问', async () => {
  const QUOTE_LINES = [
    { name: '更换前刹车片', checklistKey: 'L1', qty: '1', amountText: '680', supplyType: 'parts', note: '磨损到极限' }
  ];
  const { options } = buildOptions(JSON.stringify({
    intent: 'record',
    reply: '加了两项报价',
    lines: [
      { name: '更换前刹车片', existingLineKey: 'L1', amountText: '680元', qty: '1', note: '厚度剩 2mm', supplyType: 'parts', confidence: 'high', sourceIndex: 0 },
      { name: '工时：更换前刹车片', amountText: '', supplyType: 'service', note: '拆装与复位', confidence: 'medium', sourceIndex: 0 },
      { name: '空调滤芯', amountText: '', note: '', confidence: 'low', sourceIndex: 0 }
    ],
    questions: [
      { question: '为什么要换刹车片？', answer: '厚度已到磨损极限，预检照片可查' },
      { question: '只有问题没有答案' },
      { question: '为什么要换刹车片？', answer: '同一问不重复' }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'quote',
    images: [],
    text: '再加一项工时费，刹车片按 680',
    context: { items: QUOTE_LINES }
  }), options);

  assert.deepEqual(result.lines.map((line) => line.name), ['更换前刹车片', '工时：更换前刹车片']);
  // 同名行带编号回来：页面只补这条已有项目的空白，不再加一项。
  assert.equal(result.lines[0].lineKey, 'L1');
  assert.equal(result.lines[0].amountText, '680');
  assert.equal(result.lines[0].requiresAmount, false);
  // 店员没说过金额，AI 不估一个价：留空并要求门店补填后才能发报价。
  assert.equal(result.lines[1].lineKey, '');
  assert.equal(result.lines[1].amountText, '');
  assert.equal(result.lines[1].requiresAmount, true);
  assert.deepEqual(result.questions, [{ question: '为什么要换刹车片？', answer: '厚度已到磨损极限，预检照片可查' }]);
});

test('报价节点改价与删项：只动被点名的行，金额没变不算改判，改判带上原值', async () => {
  const { options } = buildOptions(JSON.stringify({
    intent: 'correct',
    reply: '刹车片降到 600',
    corrections: [
      { kind: 'quoteLine', lineKey: 'L1', amountText: '600', reason: '店长同意抹掉 80', confidence: 'high', sourceIndex: 0 },
      { kind: 'quoteLine', lineKey: 'L2', amountText: '120', reason: '金额其实没变' }
    ],
    removals: [{ kind: 'quoteLine', lineKey: 'L3', reason: '这项这次没做' }],
    lines: [{ name: '改判时不该再新增', amountText: '999' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'quote',
    images: [],
    text: '刹车片降到600，清洗节气门那项删掉',
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'L1', qty: '1', amountText: '680' },
        { name: '前轮动平衡', checklistKey: 'L2', qty: '2', amountText: '120' },
        { name: '清洗节气门', checklistKey: 'L3', qty: '1', amountText: '200' }
      ]
    }
  }), options);

  assert.deepEqual(result.lines, []);
  assert.equal(result.corrections.length, 1);
  assert.equal(result.corrections[0].kind, 'quoteLine');
  assert.equal(result.corrections[0].lineKey, 'L1');
  assert.equal(result.corrections[0].amountText, '600');
  assert.equal(result.corrections[0].previous.amountText, '680');
  assert.equal(result.corrections[0].reason, '店长同意抹掉 80');
  assert.deepEqual(result.removals.map((entry) => entry.lineKey), ['L3']);
  assert.equal(result.removals[0].previous.amountText, '200');
});

test('结算节点：金额去掉单位，收款方式中文归成页面枚举，结算页不接清单与照片', async () => {
  const { options } = buildOptions(JSON.stringify({
    intent: 'record',
    reply: '记下减免与收款',
    fields: {
      inspectionDiscountText: { value: '100元', confidence: 'high', sourceIndex: 0 },
      otherDiscountText: { value: '¥50', confidence: 'high', sourceIndex: 0 },
      paidText: { value: '1,250', confidence: 'medium', sourceIndex: 0 },
      paymentMethod: { value: '微信', confidence: 'high', sourceIndex: 0 },
      differenceReason: { value: '零头抹了 50', confidence: 'high', sourceIndex: 0 },
      note: { value: '车主当场付清', confidence: 'high', sourceIndex: 0 },
      discountReason: { value: '', confidence: 'low', sourceIndex: 0 },
      notAField: { value: '页面上没有的字段', confidence: 'high', sourceIndex: 0 }
    },
    items: [{ name: '结算页没有清单' }],
    custom: [{ name: '也不建清单外项' }],
    photos: [{ sourceIndex: 1, kind: 'settlement' }]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'settlement',
    images: [],
    text: '诊断费收100 减免50 实收1250 微信 备注当场付清',
    context: { items: [], fields: [{ key: 'paidText', label: '实收', value: '' }] }
  }), options);

  assert.deepEqual(result.fields.map((field) => field.key), [
    'inspectionDiscountText', 'otherDiscountText', 'paidText', 'differenceReason', 'paymentMethod', 'note'
  ]);
  assert.deepEqual(result.fields.map((field) => field.value), ['100', '50', '1250', '零头抹了 50', 'wechat', '车主当场付清']);
  assert.equal(result.fields[4].display, '微信');
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.custom, []);
  assert.deepEqual(result.photos, []);
});

test('结算节点改判与清空：字段按页面当前值给原值，没填的字段不产出', async () => {
  const { options } = buildOptions(JSON.stringify({
    intent: 'correct',
    reply: '实收改成 1200，减免原因清空',
    corrections: [
      { kind: 'field', key: 'paidText', value: '1200', reason: '店员说刚才少写 50', confidence: 'high', sourceIndex: 0 },
      { kind: 'field', key: 'paidText', value: '1250', reason: '与页面一致不算改判' },
      { kind: 'field', key: 'paymentMethod', value: '现金', reason: '收款方式说错了' }
    ],
    removals: [
      { kind: 'field', key: 'discountReason', reason: '这个理由不该写' },
      { kind: 'field', key: 'note', reason: '本来就没填' }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'settlement',
    images: [],
    text: '实收改成1200，是现金，减免原因删掉',
    context: {
      items: [],
      fields: [
        { key: 'paidText', label: '实收', value: '1250' },
        { key: 'discountReason', label: '减免原因', value: '老客户优惠' }
      ]
    }
  }), options);

  assert.deepEqual(result.corrections.map((entry) => [entry.key, entry.value]), [
    ['paidText', '1200'], ['paymentMethod', 'cash']
  ]);
  assert.equal(result.corrections[0].previous.value, '1250');
  assert.deepEqual(result.removals.map((entry) => entry.key), ['discountReason']);
  assert.equal(result.removals[0].previous.value, '老客户优惠');
});

test('接车信息口语补录：电话只认位数像号码的，随车物品照抄原话', async () => {
  const short = await assistant.recognize(AUTH, payload({
    text: '电话 12',
    context: CONTEXT
  }), buildOptions(JSON.stringify({
    intake: { demand: '查异响', ownerPhone: '12', belongings: '一箱工具' }
  })).options);
  assert.equal(short.intake.demand, '查异响');
  assert.equal(short.intake.ownerPhone, undefined);
  assert.equal(short.intake.belongings, '一箱工具');

  const { options } = buildOptions(JSON.stringify({
    intake: { ownerPhone: '+86 138-1234-5678', belongings: '行车记录仪、千斤顶' }
  }));
  const result = await assistant.recognize(AUTH, payload({
    text: '车主电话 138 1234 5678，随车还有行车记录仪和千斤顶',
    context: CONTEXT
  }), options);
  assert.equal(result.intake.ownerPhone, '13812345678');
  assert.equal(result.intake.belongings, '行车记录仪、千斤顶');
});

test('预检提示词带上页面上已填的接车信息，口头补录才接得下去', () => {
  const prompt = assistant.buildPrompt({
    text: '随车还有一个千斤顶',
    imageCount: 0,
    facts: { plate: '浙A12345', vin: '', brand: '', model: '', mileage: '', fuelLevel: '' },
    items: [{ name: '转向灯', checklistKey: 'light_turn', result: '', safety: true }],
    fields: [
      { key: 'intake.ownerPhone', label: '联系电话', value: '13812345678' },
      { key: 'belongings', label: '随车物品', value: '行车记录仪' }
    ],
    history: []
  });
  assert.match(prompt, /页面上已填的接车信息/);
  assert.match(prompt, /联系电话 13812345678/);
  assert.match(prompt, /随车物品 行车记录仪/);
  assert.match(prompt, /intake\.ownerPhone 是车主联系电话/);
  assert.match(prompt, /intake\.belongings 是随车物品/);

  const bare = assistant.buildPrompt({
    text: '看下刹车',
    imageCount: 0,
    facts: { plate: '', vin: '', brand: '', model: '', mileage: '', fuelLevel: '' },
    items: [],
    fields: [{ key: 'belongings', label: '随车物品', value: '' }],
    history: []
  });
  // 页面没填过就不占提示词。
  assert.doesNotMatch(bare, /页面上已填的接车信息/);
});

test('报价与结算节点已开放：节点标签与报价提示词的金额、提问口径一起给出', () => {
  assert.equal(assistant.NODE_LABELS.quote, '报价');
  assert.equal(assistant.NODE_LABELS.settlement, '结算');
  assert.equal(assistant.OPEN_NODES.has('quote'), true);
  assert.equal(assistant.OPEN_NODES.has('settlement'), true);

  const quotePrompt = assistantNode.buildPrompt({
    node: 'quote',
    text: '刹车片680',
    imageCount: 0,
    facts: {},
    items: [{ name: '更换前刹车片', checklistKey: 'L1', qty: '1', amountText: '680', supplyType: 'parts', note: '磨损到极限' }],
    fields: [],
    history: []
  });
  assert.match(quotePrompt, /报价项目（项目编号｜名称｜数量｜金额｜项目类型｜当前说明）/);
  assert.match(quotePrompt, /L1｜更换前刹车片｜数量 1｜金额 680 元｜含配件/);
  assert.match(quotePrompt, /绝对不能自己估一个价/);
  assert.match(quotePrompt, /要改金额或数量必须写进 corrections/);
  assert.match(quotePrompt, /车主可能问的问题/);
  assert.match(quotePrompt, /不会发给车主/);
  assert.match(quotePrompt, /车主端中立 AI 的角度/);
  assert.match(quotePrompt, /车主端 AI 会怎么判断/);
  assert.match(quotePrompt, /给门店的具体改法或应补的依据/);
  assert.match(quotePrompt, /按配件品牌\/档次对口径/);
  assert.match(quotePrompt, /大致合理的区间就不列为问题/);

  const settlePrompt = assistantNode.buildPrompt({
    node: 'settlement',
    text: '实收1250',
    imageCount: 0,
    facts: {},
    items: [],
    fields: [{ key: 'paidText', label: '实收', value: '1250' }],
    history: []
  });
  assert.match(settlePrompt, /paidText（实收）｜当前：1250/);
  assert.match(settlePrompt, /不要自己按应收推断/);
  assert.match(settlePrompt, /不要替门店编一个理由/);
});

test('留痕按节点写量词：报价节点记成「报价项目」，撤回留痕同样带上节点', async () => {
  const rows = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => { rows.push(data); return data; } },
    assistantMessage: { findFirst: async () => ({ node: 'quote' }), updateMany: async () => ({ count: 1 }) }
  };
  const summary = { fieldsText: '', itemsText: '', corrections: [], conflicts: [] };

  await assistant.trace(AUTH, {
    orderId: 'o1',
    messageId: 'm_1797669028959_b1',
    fields: [],
    items: ['更换前刹车片', '工时：更换前刹车片'],
    summary
  }, { db });
  assert.match(rows[0].text, /AI 助手自动填入（报价）：字段 0 项，报价项目 2 项/);

  await assistant.trace(AUTH, {
    orderId: 'o1',
    messageId: 'm_1797669028959_b2',
    event: 'undo',
    fields: [],
    items: [],
    summary: { fieldsText: '', itemsText: '', undoneText: '已撤回：更换前刹车片' }
  }, { db });
  assert.equal(rows[1].action, 'ai.assistant_undone');
  assert.match(rows[1].text, /AI 助手撤回改动（报价）/);
});

test('追问 ask 由模型给出：问句与诉求短语齐全才产出，标签缺省用默认文案', async () => {
  const { options } = buildOptions(JSON.stringify({
    reply: '车身划痕我看到了。划痕是车主来修的吗？',
    ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕' },
    items: [{ checklistKey: 'body_parts', name: '车身划痕、漆面与外观件', result: 'abnormal', bodyPart: '右前翼子板', note: '约 10cm 划痕', confidence: 'high', sourceIndex: 1 }]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.equal(result.ask.kind, 'demand');
  assert.equal(result.ask.question, '划痕是车主来修的吗？');
  assert.equal(result.ask.value, '车身划痕');
  assert.equal(result.ask.acceptLabel, '记为车主诉求');
  assert.equal(result.ask.rejectLabel, '只是检查发现');

  // 缺问句、缺诉求短语或 kind 不是 demand 时都不产出。
  const { options: none } = buildOptions(JSON.stringify({
    reply: '看到了车身划痕。',
    ask: { kind: 'none', question: '划痕是车主来修的吗？', value: '车身划痕' }
  }));
  assert.equal((await assistant.recognize(AUTH, payload(), none)).ask, null);
  const { options: half } = buildOptions(JSON.stringify({
    reply: '看到了车身划痕。',
    ask: { kind: 'demand', question: '划痕是车主来修的吗？', value: '' }
  }));
  assert.equal((await assistant.recognize(AUTH, payload(), half)).ask, null);
});

test('口述记正常与追问回执随应用结果存回，撤回快照带上口述标记', async () => {
  const { assistantTraceSchema } = require('../src/schemas/assistant');
  const updated = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => data },
    assistantMessage: { findFirst: async () => null, updateMany: async (args) => { updated.push(args); return { count: 1 }; } }
  };
  const summary = {
    fieldsText: '',
    itemsText: '',
    oralText: '其余 3 项按您说的记为正常：转向灯、雨刮与玻璃水、远近光（含 1 项安全项）',
    ask: { id: 'a1', kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕', acceptLabel: '记为车主诉求', rejectLabel: '只是检查发现', status: 'pending' },
    undoable: true,
    undo: {
      fields: [],
      items: [{ checklistKey: 'light_turn', name: '转向灯', result: '', oral: true }],
      extrasAdded: [],
      extrasRemoved: [],
      photoUrls: []
    },
    conflicts: []
  };
  const parsed = assistantTraceSchema.parse({ orderId: 'o1', messageId: 'm_1797669028959_a1', fields: [], items: ['转向灯'], summary });
  assert.equal(parsed.summary.ask.status, 'pending');
  assert.equal(parsed.summary.undo.items[0].oral, true);
  await assistant.trace(AUTH, parsed, { db });
  const applied = updated[0].data.applied;
  assert.match(applied.oralText, /其余 3 项按您说的记为正常/);
  assert.equal(applied.ask.status, 'pending');
  assert.equal(applied.ask.value, '车身划痕');
  assert.equal(applied.undo.items[0].oral, true);

  // 店员点完选项后状态更新写回同一条回复；问句与内容空着时不会误存。
  const updatedPayload = assistantTraceSchema.parse({
    orderId: 'o1',
    messageId: 'm_1797669028959_a1',
    event: 'update',
    fields: [],
    items: [],
    summary: { ask: { id: 'a1', kind: 'demand', question: '划痕是车主来修的吗？', value: '车身划痕', status: 'accepted', acceptedText: '已把「车身划痕」记进车主诉求' } }
  });
  await assistant.trace(AUTH, updatedPayload, { db });
  assert.equal(updated[1].data.applied.ask.status, 'accepted');
  assert.match(updated[1].data.applied.ask.acceptedText, /车身划痕/);

  const blankAsk = assistantTraceSchema.parse({
    orderId: 'o1',
    messageId: 'm_1797669028959_a1',
    event: 'update',
    fields: [],
    items: [],
    summary: { ask: { kind: 'demand', question: '', value: '' } }
  });
  await assistant.trace(AUTH, blankAsk, { db });
  assert.equal(updated[2].data.applied.ask, undefined);

  // 旧对话读取时补空值与 null。
  const readDb = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    assistantMessage: {
      findMany: async () => [{
        id: 'm_2',
        role: 'ai',
        text: '已填入页面。',
        photos: null,
        payload: { applicable: true },
        applied: { fieldsText: '车架号 LSVAM4187C2184847' },
        createdAt: new Date('2026-12-19T01:00:01Z')
      }]
    }
  };
  const read = await assistant.listMessages(AUTH, { orderId: 'o1', node: 'precheck' }, { db: readDb });
  assert.equal(read.messages[0].applied.oralText, '');
  assert.equal(read.messages[0].applied.ask, null);
});

test('跨节点对话记录：按固定节点顺序给出每个节点的条数，聚合失败时条数记 0', async () => {
  const groupArgs = [];
  const db = {
    repairOrder: { findFirst: async ({ where }) => (where.id === 'o1' ? { id: 'o1' } : null) },
    assistantMessage: {
      groupBy: async (args) => {
        groupArgs.push(args);
        return [
          { node: 'quote', _count: { _all: 2 }, _max: { createdAt: new Date('2026-12-22T02:00:00Z') } },
          { node: 'precheck', _count: { _all: 3 }, _max: { createdAt: new Date('2026-12-22T01:00:00Z') } }
        ];
      }
    }
  };
  const result = await assistant.listThreads(AUTH, { orderId: 'o1' }, { db });
  assert.deepEqual(groupArgs[0].where, { orderId: 'o1' });
  assert.deepEqual(result.threads.map((row) => row.node), ['precheck', 'teardown', 'quote', 'work', 'quality', 'completion', 'settlement', 'delivery', 'case']);
  const byNode = {};
  result.threads.forEach((row) => { byNode[row.node] = row; });
  assert.equal(byNode.precheck.count, 3);
  assert.equal(byNode.quote.label, '报价');
  assert.equal(byNode.quote.count, 2);
  assert.equal(byNode.quote.lastAt, new Date('2026-12-22T02:00:00Z').getTime());
  assert.equal(byNode.work.count, 0);

  await assert.rejects(
    () => assistant.listThreads(AUTH, { orderId: 'o2' }, { db }),
    (error) => error.status === 404
  );

  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const fallbackDb = {
      repairOrder: { findFirst: async () => ({ id: 'o1' }) },
      assistantMessage: { groupBy: async () => { throw Object.assign(new Error('nope'), { code: 'P2021' }); } }
    };
    const fallback = await assistant.listThreads(AUTH, { orderId: 'o1' }, { db: fallbackDb });
    assert.equal(fallback.threads.length, 9);
    assert.ok(fallback.threads.every((row) => row.count === 0));
  } finally {
    console.warn = originalWarn;
  }
});

test('预检提示词单独写明页面上的车主诉求，空着时写未填', () => {
  const base = {
    text: '车身划痕',
    imageCount: 0,
    facts: { plate: '', vin: '', brand: '', model: '', mileage: '', fuelLevel: '' },
    items: [],
    history: []
  };
  const filled = assistant.buildPrompt(Object.assign({}, base, {
    fields: [{ key: 'intake.demand', label: '车主诉求', value: '刹车异响' }]
  }));
  assert.match(filled, /车主诉求（当前页面）：刹车异响/);
  const blank = assistant.buildPrompt(Object.assign({}, base, {
    fields: [{ key: 'intake.demand', label: '车主诉求', value: '' }]
  }));
  assert.match(blank, /车主诉求（当前页面）：未填/);
  // 页面没传诉求字段时不占提示词。
  const none = assistant.buildPrompt(Object.assign({}, base, { fields: [] }));
  assert.doesNotMatch(none, /车主诉求（当前页面）/);
});

test('报价节点：检测/检查类项目不能列入报价行，也不能改名成检测项，检测费并入深度诊断/拆检费', async () => {
  const { options } = buildOptions(JSON.stringify({
    intent: 'record',
    reply: '已整理报价项目',
    lines: [
      { name: '灯光检查', amountText: '50', note: '检查大灯亮度', supplyType: 'service' },
      { name: '更换前刹车片', amountText: '680', qty: '1', supplyType: 'parts', note: '磨损到极限' },
      { name: '左前大灯检查与近光灯泡更换', amountText: '180', qty: '1', supplyType: 'parts', note: '灯罩老化' },
      { name: '左前大灯近光灯泡更换', amountText: '180', qty: '1', supplyType: 'parts', note: '灯罩老化' }
    ],
    questions: []
  }));
  const result = await assistant.recognize(AUTH, payload({
    node: 'quote',
    images: [],
    text: '灯光检查50，更换前刹车片680，左前大灯检查并换灯泡180，左前大灯换近光灯泡180',
    context: { items: [] }
  }), options);

  assert.deepEqual(result.lines.map((line) => line.name), ['更换前刹车片', '左前大灯近光灯泡更换']);
  assert.ok(result.nextSteps.some((step) => step.name === '灯光检查' && /深度诊断\/拆检费/.test(step.text)));
  assert.ok(result.nextSteps.some((step) => step.name === '左前大灯检查与近光灯泡更换' && /深度诊断\/拆检费/.test(step.text)));

  const { options: correctionOptions } = buildOptions(JSON.stringify({
    intent: 'correct',
    reply: '改好了',
    corrections: [
      { kind: 'quoteLine', lineKey: 'L1', name: '拆检正时罩盖', amountText: '700', reason: '改名并改价' },
      { kind: 'quoteLine', lineKey: 'L2', name: '检查是否需要更换刹车片', reason: '改个名' }
    ]
  }));
  const corrected = await assistant.recognize(AUTH, payload({
    node: 'quote',
    images: [],
    text: '把更换前刹车片改成拆检正时罩盖收700，四轮定位改成检查是否需要更换刹车片',
    context: {
      items: [
        { name: '更换前刹车片', checklistKey: 'L1', qty: '1', amountText: '680', supplyType: 'parts', note: '磨损到极限' },
        { name: '四轮定位（含道路测试）', checklistKey: 'L2', qty: '1', amountText: '200', supplyType: 'service', note: '跑偏' }
      ]
    }
  }), correctionOptions);

  assert.equal(corrected.corrections.length, 1, '纯检测改名不落地，改价仍照常落地');
  assert.equal(corrected.corrections[0].lineKey, 'L1');
  assert.equal(corrected.corrections[0].name, '更换前刹车片');
  assert.equal(corrected.corrections[0].nextName, '更换前刹车片');
  assert.equal(corrected.corrections[0].amountText, '700');
  assert.ok(corrected.nextSteps.some((step) => step.name === '更换前刹车片'
    && /不能改成「拆检正时罩盖」/.test(step.text) && /深度诊断\/拆检费/.test(step.text)));
  assert.ok(corrected.nextSteps.some((step) => step.name === '四轮定位（含道路测试）'
    && /不能改成「检查是否需要更换刹车片」/.test(step.text)));
});

test('报价提示词明确禁止检测/检查类项目作为报价行，并指向深度诊断/拆检费', () => {
  const quotePrompt = assistantNode.buildPrompt({
    node: 'quote',
    text: '灯光检查50',
    imageCount: 0,
    facts: {},
    items: [],
    fields: [],
    history: []
  });
  assert.match(quotePrompt, /检测\/检查类项目.*不能写进 lines/);
  assert.match(quotePrompt, /深度诊断\/拆检费/);
});
