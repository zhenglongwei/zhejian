const test = require('node:test');
const assert = require('node:assert/strict');

const assistant = require('../src/services/assistant-service');
const { assistantRecognizeSchema } = require('../src/schemas/assistant');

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
  const calls = { fetch: 0, decode: [], bodies: [] };
  const options = Object.assign({
    order: order(),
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
  vehicle: {
    plate: { value: '浙A·12345', confidence: 'high', sourceIndex: 1 },
    vin: { value: 'lsvam4187c2184847', confidence: 'medium', sourceIndex: 1 },
    ownerName: { value: '所有人：张三', confidence: 'low', sourceIndex: 1 },
    mileage: { value: '42300', confidence: 'high', sourceIndex: 2 },
    fuelLevel: { value: '半箱油', confidence: 'medium', sourceIndex: 2 }
  },
  items: [
    { name: '胎纹深度、鼓包与偏磨', result: 'abnormal', bodyPart: '右前轮', note: '胎纹剩 1.5mm；建议尽快复查', confidence: 'high', sourceIndex: 3 },
    { name: '转向灯', result: 'normal', confidence: 'low', sourceIndex: 3 },
    { name: '自造项目', result: 'abnormal', confidence: 'high', sourceIndex: 3 },
    { name: '远近光', result: 'unknown', confidence: 'high', sourceIndex: 3 }
  ],
  unclear: [{ index: 2, reason: '仪表反光' }, { index: 9, reason: '越界' }]
});

const CONTEXT = {
  items: [
    { name: '胎纹深度、鼓包与偏磨', result: '', safety: true },
    { name: '转向灯', result: '', safety: true },
    { name: '远近光', result: 'normal', safety: false },
    { name: '雨刮与玻璃水', result: '', safety: false }
  ]
};

function payload(overrides = {}) {
  return Object.assign({
    node: 'precheck',
    orderId: 'o1',
    text: '',
    images: [{ url: URL('a') }, { url: URL('b') }, { url: URL('c') }],
    context: CONTEXT
  }, overrides);
}

test('一次最多 9 张照片', () => {
  const base = { node: 'precheck', orderId: 'o1', text: '' };
  const images = (count) => Array.from({ length: count }, (unused, index) => ({ url: `storage://merchant-photos/s1/inspection/${index}.jpg` }));
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { images: images(9) })).success, true);
  assert.equal(assistantRecognizeSchema.safeParse(Object.assign({}, base, { images: images(10) })).success, false);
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

  assert.deepEqual(result.checked.map((item) => item.name), ['胎纹深度、鼓包与偏磨', '转向灯']);
  assert.equal(result.checked[0].result, 'abnormal');
  assert.equal(result.checked[0].bodyPart, '右前轮');
  assert.equal(result.checked[0].sourceIndex, 3);
  assert.equal(result.checked[1].result, 'normal');
  // 安全项与把握较低的项目必须逐项确认。
  assert.equal(result.checked[0].requiresIndividualReview, true);
  assert.equal(result.checked[1].requiresIndividualReview, true);

  assert.deepEqual(result.pending, ['雨刮与玻璃水']);
  assert.deepEqual(result.unclear, [{ index: 2, reason: '仪表反光' }]);
});

test('清单之外或结果非法的项目直接丢弃，不编造项目名', async () => {
  const { options } = buildOptions(JSON.stringify({
    items: [
      { name: '发动机烧机油', result: 'abnormal', confidence: 'high', sourceIndex: 1 },
      { name: '雨刮与玻璃水', result: 'unknown', confidence: 'high', sourceIndex: 1 }
    ]
  }));
  const result = await assistant.recognize(AUTH, payload(), options);
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.pending, ['胎纹深度、鼓包与偏磨', '转向灯', '雨刮与玻璃水']);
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
  assert.deepEqual(result.checked, []);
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

test('非预检节点暂不开放结构化草稿', async () => {
  const { options, calls } = buildOptions(CONTENT);
  const result = await assistant.recognize(AUTH, payload({ node: 'work' }), options);
  assert.equal(result.aiUsed, false);
  assert.equal(result.notice, assistant.NOTICE_NOT_OPEN);
  assert.equal(calls.fetch, 0);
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

test('提示词限定只写可见事实、不猜、不下安全结论、不写价格，先判断是否与修车流程有关，并带上清单、本单事实与之前的对话', () => {
  const prompt = assistant.buildPrompt({
    text: '仪表盘和行驶证',
    imageCount: 2,
    facts: { plate: '浙A12345', vin: '', brand: '大众', model: '朗逸', mileage: '', fuelLevel: '' },
    items: [{ name: '转向灯', result: '', safety: true }, { name: '远近光', result: 'normal', safety: false }],
    history: [{ role: 'user', text: '先看行驶证' }, { role: 'assistant', text: '车牌已填入' }]
  });
  assert.match(prompt, /不要猜测/);
  assert.match(prompt, /不下安全结论/);
  assert.match(prompt, /不写价格/);
  assert.match(prompt, /名称完全一致/);
  assert.match(prompt, /无关时 applicable 填 false/);
  assert.match(prompt, /预检清单/);
  assert.match(prompt, /转向灯（未检查）（安全项）/);
  assert.match(prompt, /远近光（已记录：正常）/);
  assert.match(prompt, /车牌 浙A12345/);
  assert.match(prompt, /仪表盘和行驶证/);
  assert.match(prompt, /之前的对话/);
  assert.match(prompt, /店员：先看行驶证/);
  assert.match(prompt, /助手：车牌已填入/);
});

test('里程归一化只在有数字时给出，保留已有单位', () => {
  assert.equal(assistant.normalizeMileage('42300'), '42300 km');
  assert.equal(assistant.normalizeMileage(' 42,300 '), '42300 km');
  assert.equal(assistant.normalizeMileage('仪表显示 42300'), '42300 km');
  assert.equal(assistant.normalizeMileage('42300公里'), '42300公里');
  assert.equal(assistant.normalizeMileage('看不清'), '');
});

test('应用留痕记录 AI 自动填了什么', async () => {
  const rows = [];
  const db = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    auditTrail: { create: async ({ data }) => { rows.push(data); return data; } }
  };
  await assistant.trace(AUTH, { orderId: 'o1', fields: ['车牌', '车架号'], items: ['转向灯'] }, { db });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'ai.assistant_applied');
  assert.equal(rows[0].storeId, STORE);
  assert.match(rows[0].text, /车辆信息 2 项（车牌、车架号）/);
  assert.match(rows[0].text, /检查项 1 项（转向灯）/);
  assert.match(rows[0].text, /待店员确认/);

  const missing = {
    repairOrder: { findFirst: async () => null },
    auditTrail: { create: async () => {} }
  };
  await assert.rejects(
    () => assistant.trace(AUTH, { orderId: 'o2', fields: [], items: [] }, { db: missing }),
    (error) => error.status === 404
  );
});
