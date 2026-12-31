const test = require('node:test');
const assert = require('node:assert/strict');

const {
  recognizeVehicleImage,
  recognizeDashboardWithVision,
  normalizeRecognizedMileage,
  hasSupportedImageSignature
} = require('../src/services/vehicle-ocr.service');
const {
  VEHICLE_PROMPT_VERSION,
  missingIntakeEvidencePhotos
} = require('../../constants/vehicle-precheck');
const { assertPrecheckComplete } = require('../src/domain/precheck');
const { intakeReadiness } = require('../src/domain/intake-confirmation');
const { assertMainQuoteIntakeEvidence } = require('../src/services/quote-service');
const { ringChecklistItems } = require('../../constants/vehicle-precheck');
const {
  generateVehicleDetection
} = require('../src/services/vehicle-detection-service');

function makeJpeg() {
  return Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(512, 0x11)]);
}

function visionFetchReturning(payload, capture = []) {
  return async (url, init) => {
    capture.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: JSON.stringify(payload) } }] };
      }
    };
  };
}

const VISION_CFG = { enabled: true, baseUrl: 'https://dashscope.example/v1', apiKey: 'sk-test', model: 'qwen-vl-plus', timeoutMs: 30000 };

test('里程数值清洗：支持万公里、逗号分隔与纯数字，越界与乱码一律丢弃不猜数', () => {
  assert.equal(normalizeRecognizedMileage('6.8万公里'), 68000);
  assert.equal(normalizeRecognizedMileage('68,500 km'), 68500);
  assert.equal(normalizeRecognizedMileage(12345), 12345);
  assert.equal(normalizeRecognizedMileage(0), null);
  assert.equal(normalizeRecognizedMileage('看不清'), null);
  assert.equal(normalizeRecognizedMileage(99999999), null);
});

test('仪表 OCR：支持 dashboard / odometer / fuel_level 类型，返回里程与清洗后的油量描述；图片格式与识别失败仍严格拦截', async () => {
  assert.ok(hasSupportedImageSignature(makeJpeg()));
  const capture = [];
  const res = await recognizeVehicleImage('dashboard', makeJpeg(), {
    visionConfig: VISION_CFG,
    visionFetch: visionFetchReturning({ mileage: '6.85万公里', fuelLevel: '油量：3/4箱' }, capture)
  });
  assert.equal(res.mileage, 68500);
  assert.equal(res.fuelLevel, '3/4箱');
  assert.equal(capture.length, 1);
  assert.equal(capture[0].body.enable_thinking, false, '识别请求必须关闭思考模式，避免慢模型超时');
  assert.ok(capture[0].body.messages[0].content.some((part) => part.type === 'image_url'));

  const fuelOnly = await recognizeDashboardWithVision(makeJpeg(), 'fuel_level', {
    config: VISION_CFG,
    fetchImpl: visionFetchReturning({ mileage: null, fuelLevel: '65%' })
  });
  assert.deepEqual(fuelOnly, { mileage: null, fuelLevel: '65%' });

  await assert.rejects(
    recognizeVehicleImage('odometer', makeJpeg(), {
      visionConfig: VISION_CFG,
      visionFetch: visionFetchReturning({ mileage: null, fuelLevel: '' })
    }),
    (err) => err.status === 422 && err.code === 'OCR_NOT_RECOGNIZED'
  );
  await assert.rejects(
    recognizeVehicleImage('dashboard', Buffer.from('not-an-image'), { visionConfig: VISION_CFG }),
    (err) => err.status === 400
  );
  await assert.rejects(
    recognizeVehicleImage('hacker_type', makeJpeg(), { visionConfig: VISION_CFG }),
    (err) => err.status === 400 && err.code === 'INVALID_OCR_TYPE'
  );
});

test('仪表 OCR 按需只识别缺失字段：只请求油量时不返回里程，提示词也只要求该字段', async () => {
  const capture = [];
  const res = await recognizeVehicleImage('fuel_level', makeJpeg(), {
    visionConfig: VISION_CFG,
    visionFetch: visionFetchReturning({ mileage: 70000, fuelLevel: '半箱油' }, capture),
    fields: ['fuelLevel']
  });
  assert.equal(res.fuelLevel, '半箱油');
  assert.equal(res.mileage, undefined, '未请求的里程不返回');
  const instruction = capture[0].body.messages[0].content.find((part) => part.type === 'text').text;
  assert.ok(instruction.includes('fuelLevel'));
  assert.ok(!instruction.includes('mileage'), '提示词不再要求识别里程');

  const capture2 = [];
  const res2 = await recognizeVehicleImage('odometer', makeJpeg(), {
    visionConfig: VISION_CFG,
    visionFetch: visionFetchReturning({ mileage: 69000, fuelLevel: '满箱' }, capture2),
    fields: ['mileage']
  });
  assert.equal(res2.mileage, 69000);
  assert.equal(res2.fuelLevel, undefined, '未请求的油量不返回');
  const instruction2 = capture2[0].body.messages[0].content.find((part) => part.type === 'text').text;
  assert.ok(!instruction2.includes('fuelLevel'), '提示词不再要求识别油量');

  await assert.rejects(
    recognizeVehicleImage('fuel_level', makeJpeg(), {
      visionConfig: VISION_CFG,
      visionFetch: visionFetchReturning({ mileage: 69000, fuelLevel: '' }),
      fields: ['fuelLevel']
    }),
    (err) => err.status === 422 && err.code === 'OCR_NOT_RECOGNIZED',
    '只请求的字段没读出仍按未识别处理'
  );
  await assert.rejects(
    recognizeVehicleImage('fuel_level', makeJpeg(), { visionConfig: VISION_CFG, fields: ['bogus'] }),
    (err) => err.status === 400 && err.code === 'INVALID_OCR_FIELDS'
  );
});

test('v2 只卡仪表双照已上传成功，不再卡油量文字；上传中/失败/挂单照片不算有效留证', () => {
  const photos = [{ id: 'p1', url: 'intake/dash.jpg', stage: 'intake', evidenceKind: 'dashboard' }];
  const ring = ringChecklistItems().map((it) => ({ name: it.name, checklistKey: it.key, result: 'normal', note: '' }));
  const baseOrder = {
    id: 'o_v2_photo', precheckSchemaVersion: 2, plateNumber: '浙A12345', intakeMileage: 68500,
    ownerRequest: '例行保养', fuelLevel: '', liftDone: false, inspectionItems: [], photos,
    diagnosticAuthorizations: [], teardownItems: []
  };
  const payload = {
    precheckSchemaVersion: 2, fuelLevel: '', liftDone: false, photos, items: ring
  };
  assert.doesNotThrow(() => assertPrecheckComplete(baseOrder, payload, { roadTestRequired: false }), '油量文字为空但照片齐全应通过');
  assert.equal(intakeReadiness(baseOrder).ready, true);
  assertMainQuoteIntakeEvidence(baseOrder);

  // 反过来：只填了油量文字、没有照片照样拦截
  assert.throws(() => assertPrecheckComplete(baseOrder, { ...payload, fuelLevel: '满箱油', photos: [] }, { roadTestRequired: false }), /照片/);
  assert.throws(() => assertMainQuoteIntakeEvidence({ ...baseOrder, fuelLevel: '满箱油', photos: [] }), (err) => err.status === 400);

  // 已写 url 但仍在 uploading 或 uploadError 也不算完成上传
  assert.deepEqual(missingIntakeEvidencePhotos([{ url: 'a.jpg', uploading: true, stage: 'intake', evidenceKind: 'dashboard' }]).map((m) => m.kind).sort(), ['fuel_level', 'odometer']);
  assert.throws(() => assertPrecheckComplete(baseOrder, {
    ...payload, photos: [{ url: 'a.jpg', uploadError: true, stage: 'intake', evidenceKind: 'dashboard' }]
  }, { roadTestRequired: false }));

  // v2 连里程数字也为 0（OCR 未读出、店员不手填）：缺口、接车确认、完成预检全部只认照片放行
  const zeroMileageOrder = { ...baseOrder, intakeMileage: 0 };
  const { precheckGaps } = require('../src/domain/precheck');
  assert.ok(!precheckGaps(zeroMileageOrder).some((g) => g.kind === 'intake' && g.text.includes('进店里程')));
  assert.equal(intakeReadiness(zeroMileageOrder).ready, true);
  assert.doesNotThrow(() => assertPrecheckComplete(zeroMileageOrder, payload, { roadTestRequired: false }));
  // v1 无里程数字仍照常列入缺口
  assert.ok(precheckGaps({ ...baseOrder, precheckSchemaVersion: 1, intakeMileage: 0 }).some((g) => g.text.includes('进店里程')));
});

function cand(name, extra = {}) {
  return Object.assign({
    name, part: name, group: 'engine_bay', method: 'visual',
    guideText: '原地怠速目视观察外观与管路连接状态，全程不拆件', purpose: '确认部件状态正常',
    reason: '结合车型与里程重点排查', core: false
  }, extra);
}

test('能源类型不强制手填：输入 unknown 时由模型返回 fuelType 推断并经物理护栏约束（bev 推断后机油项仍被拦截）', async () => {
  for (const [inferredFuel, shouldKeepOil] of [['bev', false], ['petrol', true]]) {
    const order = {
      id: 'o_infer_' + inferredFuel,
      precheckSchemaVersion: 2,
      ownerRequest: '冷车抖动',
      intakeMileage: 60000,
      plateNumber: '浙A99999',
      vehicle: { id: 'veh_infer', brand: '某品牌', model: 'M系列', modelYear: '2022', fuelType: 'unknown' },
      inspectionItems: [],
      photos: [],
      diagnosticAuthorizations: [],
      teardownItems: []
    };
    const judgments = [];
    const db = {
      aiJudgment: {
        async findFirst() { return null; },
        async create({ data }) { const row = Object.assign({ id: 'aj_i1', createdAt: new Date() }, data); judgments.push(row); return row; },
        async update({ data }) { Object.assign(judgments[0], data); return judgments[0]; },
        async updateMany() { return { count: 0 }; }
      },
      inspectionItem: { async create() {}, async update() {}, async deleteMany() { return { count: 0 }; } },
      vehicle: { async update() {} },
      async $transaction(fn) { return fn(this); }
    };
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                mode: 'fault',
                fuelType: inferredFuel,
                analysis: '根据车型代号判断动力系统类型并定向排查抖动诱因，优先做不拆件外观与数据流检查。',
                items: [cand('点火或高压系统外观检查'), cand('机油液位与油尺检查', { part: '发动机机油尺' })]
              })
            }
          }]
        };
      }
    });
    const session = await generateVehicleDetection(order.id, {
      facts: { fuelType: 'unknown', brand: '某品牌', model: 'M系列', mileage: 60000, demand: '冷车抖动' }
    }, { userId: 'u1', storeId: 's1' }, {
      db,
      primaryConfig: { enabled: true, baseUrl: 'https://model.example/v1', apiKey: 'k', model: 'qwen-plus', timeoutMs: 30000 },
      reviewConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' },
      fetchImpl,
      loadOrder: async () => order
    });
    assert.equal(session.facts.fuelType, inferredFuel, `模型推断 ${inferredFuel} 后应回写 session.facts.fuelType`);
    assert.equal(session.items.some((it) => /机油/.test(it.name)), shouldKeepOil, inferredFuel + ' 下机油项保留与否应符合物理兼容');
  }
});
