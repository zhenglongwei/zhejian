'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeLocalText,
  normalizeTextFields,
  validChineseId
} = require('../src/services/case-review-rules');
const {
  analyzeText,
  analyzeImage,
  aggregateReview,
  reviewCase,
  assertBatchUsable,
  contentFingerprint
} = require('../src/services/case-review');
const { reviewTextView } = require('../src/services/case-review-service');
const {
  VISION_CATEGORIES,
  normalizeVisionResult,
  normalizeRegions,
  createHttpVisionProvider,
  createHttpSemanticProvider,
  buildSemanticPrompt,
  buildVisionPrompt
} = require('../src/services/case-review-providers');

// 确定性测试替身仅存在于测试文件，生产入口没有 fake-pass 默认实现。
function createFakeVisionProvider(handler) {
  const calls = [];
  return {
    name: 'fake-vision-test-only',
    promptVersion: 'fake-vision-v1',
    calls,
    async analyze(image, options) {
      calls.push({ image, options });
      if (handler) return handler(image, options);
      return { complete: true, checks: [] };
    }
  };
}

function createFakeSemanticProvider(handler) {
  const calls = [];
  return {
    name: 'fake-semantic-test-only',
    promptVersion: 'fake-semantic-v1',
    calls,
    async review(payload) {
      calls.push(payload);
      if (handler) return handler(payload);
      return { complete: true, findings: [] };
    }
  };
}

const VIN = 'LSVAM4187C2184847';
const ANOTHER_VIN = 'LFV2A21K7D3012345';
const VALID_ID = '11010519491231002X';

function local(input) {
  return analyzeLocalText(input);
}

function codes(result, fieldKey) {
  return result.issues
    .filter((issue) => !fieldKey || issue.fieldKey === fieldKey)
    .map((issue) => issue.riskCode);
}

function fieldMap(result) {
  return new Map(result.checks.map((check) => [check.fieldKey, check]));
}

function safeVisionPayload(overrides = {}) {
  return {
    complete: true,
    checks: VISION_CATEGORIES.map((category) => ({
      category,
      present: false,
      certain: true,
      confidence: 0.96,
      reason: `未见${category}`,
      suggestion: '',
      regions: []
    })),
    ...overrides
  };
}

function fakeResponse(body, ok = true, status = 200) {
  return {
    ok,
    status,
    async text() { return JSON.stringify(body); },
    async json() { return body; }
  };
}

test('文本硬规则逐字段返回风险码、原因、建议和行号', () => {
  const input = {
    title: '真实案例',
    sections: {
      symptom: { title: '故障描述', body: `车主王建国，手机号13812345678，微信abc12345。\n车牌浙A·12345，VIN ${VIN}。` },
      solution: {
        title: '处理方案',
        body: `身份证 ${VALID_ID}，住在广州市天河区中山大道123号2栋301室。\n2026年12月12日 14:30 交车，保证修好，绝对安全。`
      }
    }
  };
  const result = local(input);
  assert.equal(result.status, 'risk');
  assert.equal(result.passed, false);
  const byField = fieldMap(result);
  const symptomCodes = codes(result, 'sections.symptom.body');
  const solutionCodes = codes(result, 'sections.solution.body');
  for (const code of ['TEXT_OWNER_NAME', 'TEXT_PHONE', 'TEXT_WECHAT', 'TEXT_PLATE', 'TEXT_VIN']) {
    assert.ok(symptomCodes.includes(code), `missing ${code}: ${symptomCodes.join(',')}`);
  }
  for (const code of ['TEXT_ID_CARD', 'TEXT_ADDRESS', 'TEXT_EXACT_DATETIME', 'TEXT_EFFICACY_PROMISE', 'TEXT_ABSOLUTE_CLAIM']) {
    assert.ok(solutionCodes.includes(code), `missing ${code}: ${solutionCodes.join(',')}`);
  }
  assert.equal(byField.get('sections.symptom.body').field, '故障描述');
  const plate = result.issues.find((issue) => issue.riskCode === 'TEXT_PLATE');
  assert.match(plate.reason, /车牌/);
  assert.match(plate.suggestion, /删除|打码/);
  assert.deepEqual(plate.lines, [2]);
  assert.ok(result.issues.every((issue) => issue.blocking && issue.fieldKey && issue.reason && issue.suggestion));
});

test('车牌、电话、VIN、身份证打码变体仍被识别', () => {
  const samples = [
    ['TEXT_PLATE', '车牌为浙A***45'],
    ['TEXT_PLATE', '车牌浙A12●●5'],
    ['TEXT_PHONE', '联系电话138****5678'],
    ['TEXT_VIN', `车架号 LSVAM4187C******${VIN.slice(-2)}`],
    ['TEXT_ID_CARD', `身份证 110105********${VALID_ID.slice(-4)}`]
  ];
  for (const [code, text] of samples) {
    const result = local({ symptom: text });
    assert.ok(codes(result).includes(code), `${code} missed: ${text}; ${codes(result)}`);
  }
});

test('正常维修文本、年份车型和否定承诺不误伤', () => {
  const text = [
    '2023款大众迈腾，行驶里程 86000 公里，早上启动后偶发异响。',
    '检查发现右前刹车片厚度不足，未见制动液渗漏；未发现车架号改动。',
    '更换前刹车片并路试，制动异响消失。本次仅描述已完成的施工，不保证以后不再出现异响。',
    '车主拒绝更换刹车油，选择暂缓该项目；门店地址可在公开主页查看。',
    '交车后建议 5000 公里复查，具体质保范围以本次门店凭证为准。'
  ].join('\n');
  const result = local({ title: '刹车异响维修记录', symptom: text, solution: '更换前刹车片', priceNote: '配件及工时以已确认报价为准' });
  assert.deepEqual(result.issues.map((issue) => issue.riskCode), [], JSON.stringify(result.issues, null, 2));
  assert.equal(result.status, 'passed');
  assert.equal(validChineseId(VALID_ID), true);
  assert.equal(validChineseId('110105194912310021'), false);
});

test('无文字字段和空字符串不会默认通过', () => {
  for (const input of [{}, { title: '', sections: [] }, []]) {
    const result = local(input);
    assert.equal(result.status, 'review_incomplete');
    assert.equal(result.passed, false);
    assert.ok(result.issues.length);
  }
  const fields = normalizeTextFields({ title: '标题', sections: [{ sectionKey: 'finding', body: '发现' }] });
  assert.equal(fields.length, 2);
});

test('车型和全部公开项目名进入审核文本与内容指纹，不能绕过语义审核', async () => {
  const item = {
    title: '灯光维修', vehicle: '大众 朗逸', symptom: '灯光异常', solution: '更换灯泡', priceNote: '',
    amountSummary: { projects: [{ name: '远近光' }, { name: '灯罩抛光' }] },
    sections: [{ sectionKey: 'intake', title: '车主诉求', body: '灯光异常' }]
  };
  const text = reviewTextView(item);
  const fields = normalizeTextFields(text);
  assert.ok(fields.some((field) => field.fieldKey === 'vehicle' && field.text === '大众 朗逸'));
  assert.ok(fields.some((field) => field.fieldKey === 'priceNote' && field.text === ''));
  assert.ok(fields.some((field) => field.fieldKey === 'fields.amounts.projects.0.name' && field.text === '远近光'));
  assert.ok(fields.some((field) => field.fieldKey === 'fields.amounts.projects.1.name' && field.text === '灯罩抛光'));

  const fingerprint = contentFingerprint(text, []);
  const changed = reviewTextView({ ...item, amountSummary: { projects: [{ name: '张三诊断费' }, { name: '灯罩抛光' }] } });
  assert.notEqual(contentFingerprint(changed, []), fingerprint);
  const legacyPriceNote = reviewTextView({
    ...item, priceNote: '', amountSummary: { ...item.amountSummary, priceNote: '联系 13812345678' }
  });
  const priceFields = normalizeTextFields(legacyPriceNote);
  assert.ok(priceFields.some((field) => field.fieldKey === 'priceNote' && field.text.includes('13812345678')));
  assert.notEqual(contentFingerprint(legacyPriceNote, []), fingerprint);

  let reviewedPayload = null;
  const semanticProvider = createFakeSemanticProvider(async (payload) => {
    reviewedPayload = payload;
    return {
      complete: true,
      findings: [{
        code: 'PERSONAL_IDENTIFICATION', fieldKey: 'fields.amounts.projects.0.name',
        reason: '项目名包含个人指向', suggestion: '改为服务项目名称',
        certain: true, confidence: 0.95
      }]
    };
  });
  const result = await analyzeText(changed, { semanticProvider });
  assert.equal(result.passed, false);
  assert.ok(reviewedPayload.fields.some((field) => field.fieldKey === 'fields.amounts.projects.0.name'));
  assert.ok(result.issues.some((issue) => issue.fieldKey === 'fields.amounts.projects.0.name'));
});

test('语义提示明确已确认金额与实际进度可作为事实依据', () => {
  const prompt = buildSemanticPrompt(
    [{ fieldKey: 'quote.body', field: '费用构成', text: '合计 280 元；施工已完成并质检合格。' }],
    {
      amounts: { totalCents: 28000, scope: 'confirmed_agreed_main_and_supplement' },
      repairCompleted: true,
      qualityPassed: true,
      works: [{ name: '灯泡更换', completed: true }]
    }
  );
  assert.match(prompt, /amounts/);
  assert.match(prompt, /repairCompleted/);
  assert.match(prompt, /28000/);
  assert.match(prompt, /100 分=1 元/);
});

test('语义提供方可以注入，事实冲突与低置信结果均阻断', async () => {
  const semanticProvider = createFakeSemanticProvider(async () => ({
    complete: true,
    findings: [
      {
        code: 'FACT_CONFLICT',
        fieldKey: 'solution',
        reason: '工单仅更换前刹车片，文案却写更换四个减震器',
        suggestion: '按已确认项目修改处理方案',
        certain: true,
        confidence: 0.95
      },
      {
        code: 'PERSONAL_IDENTIFICATION',
        fieldKey: 'title',
        reason: '标题可能通过小区和车型指向具体车主',
        suggestion: '删除身份线索',
        certain: false,
        confidence: 0.4
      }
    ]
  }));
  const result = await analyzeText(
    { title: '维修案例', solution: '更换前刹车片' },
    { localOnly: false, semanticProvider, facts: { lines: ['前刹车片更换'] } }
  );
  assert.equal(result.status, 'risk');
  assert.ok(result.riskCodes.includes('FACT_CONFLICT'));
  assert.ok(result.riskCodes.includes('SEMANTIC_UNCERTAIN'));
  assert.equal(semanticProvider.calls.length, 1);
  assert.deepEqual(semanticProvider.calls[0].facts, { lines: ['前刹车片更换'] });

  const safeProvider = createFakeSemanticProvider(() => ({ complete: true, findings: [] }));
  const passed = await analyzeText(
    { title: '维修案例', solution: '更换前刹车片' },
    { semanticProvider: safeProvider }
  );
  assert.equal(passed.status, 'passed');
  assert.equal(passed.passed, true);
});

test('语义 HTTP 失败、超时、无效 JSON、缺字段均为未完成，不能当作安全', async () => {
  const config = {
    enabled: true,
    baseUrl: 'https://review.invalid/v1',
    apiKey: 'test-only',
    model: 'text-test',
    timeoutMs: 5000
  };
  const inputs = { title: '正常维修标题' };

  const httpFailure = await analyzeText(inputs, {
    semanticConfig: config,
    semanticFetch: async () => fakeResponse({}, false, 500)
  });
  assert.equal(httpFailure.status, 'review_incomplete');
  assert.ok(httpFailure.riskCodes.includes('PROVIDER_HTTP_ERROR'));

  const invalidJson = await analyzeText(inputs, {
    semanticConfig: config,
    semanticFetch: async () => ({ ok: true, status: 200, text: async () => 'not-json' })
  });
  assert.equal(invalidJson.status, 'review_incomplete');
  assert.ok(invalidJson.riskCodes.includes('PROVIDER_INVALID_JSON'));

  const missingFields = await analyzeText(inputs, {
    semanticProvider: createFakeSemanticProvider(() => ({
      complete: true,
      findings: [{ code: 'FACT_CONFLICT', fieldKey: 'title' }]
    }))
  });
  assert.equal(missingFields.status, 'review_incomplete');
  assert.ok(missingFields.riskCodes.includes('SEMANTIC_RESULT_INCOMPLETE'));

  const timeout = await analyzeText(inputs, {
    semanticConfig: { ...config, timeoutMs: 1 },
    semanticFetch: () => new Promise((resolve, reject) => {
      setTimeout(() => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, 10);
    })
  });
  assert.equal(timeout.status, 'review_incomplete');
  assert.ok(timeout.riskCodes.includes('PROVIDER_TIMEOUT'));
});

test('仅本地规则或跳过语义时，完整文字审核不会伪装通过', async () => {
  const localPass = await analyzeText({ title: '正常维修记录' }, { localOnly: true, semantic: false });
  assert.equal(localPass.status, 'review_incomplete');
  assert.equal(localPass.localPassed, true);
  assert.equal(localPass.passed, false);
  assert.equal(localPass.complete, false);

  const skipped = await analyzeText({ title: '正常维修记录' }, { semantic: false });
  assert.equal(skipped.status, 'review_incomplete');
  assert.equal(skipped.passed, false);
});

test('视觉确定风险输出类别、原因、建议和合法归一化坐标', async () => {
  const provider = createFakeVisionProvider(() => safeVisionPayload({
    checks: VISION_CATEGORIES.map((category) => ({
      category,
      present: category === 'plate',
      certain: true,
      confidence: 0.97,
      reason: category === 'plate' ? '车头车牌清晰可见' : `未见${category}`,
      suggestion: category === 'plate' ? '覆盖车牌或排除图片' : '',
      regions: category === 'plate' ? [{ x: 0.1, y: 0.2, width: 0.3, height: 0.15 }] : []
    }))
  }));
  const result = await analyzeImage(
    { imageId: 'ci1', sourcePhotoId: 'p1', buffer: Buffer.from('fake-image') },
    { visionProvider: provider }
  );
  assert.equal(result.status, 'risk');
  assert.equal(result.passed, false);
  assert.equal(result.issues[0].category, 'plate');
  assert.equal(result.issues[0].imageId, 'ci1');
  assert.equal(result.issues[0].sourcePhotoId, 'p1');
  assert.deepEqual(result.issues[0].regions, [{ x: 0.1, y: 0.2, width: 0.3, height: 0.15 }]);
  assert.match(result.issues[0].reason, /车牌/);
  assert.ok(result.issues[0].suggestion);
});

test('六类图片风险均可归一化；整车外观和单据不会被忽略', () => {
  for (const [category, code] of [
    ['plate', 'IMAGE_PLATE'],
    ['vin_document', 'IMAGE_VIN_DOCUMENT'],
    ['person', 'IMAGE_PERSON'],
    ['vehicle_exterior', 'IMAGE_VEHICLE_EXTERIOR'],
    ['time_watermark', 'IMAGE_TIME_WATERMARK'],
    ['contact_info', 'IMAGE_CONTACT_INFO']
  ]) {
    const payload = safeVisionPayload({
      checks: VISION_CATEGORIES.map((entry) => ({
        category: entry,
        present: entry === category,
        certain: true,
        confidence: 0.95,
        reason: entry === category ? `发现${entry}` : `未见${entry}`,
        regions: []
      }))
    });
    const result = normalizeVisionResult(payload, { imageId: 'i1' });
    assert.equal(result.status, 'risk', category);
    assert.ok(result.riskCodes.includes(code), `${category}: ${result.riskCodes}`);
  }
});

test('人物只审核可识别人脸，手臂、躯干和腿部入镜不要求打码', () => {
  function personResult(personRow) {
    return normalizeVisionResult(safeVisionPayload({
      checks: VISION_CATEGORIES.map((category) => category === 'person'
        ? {
          category,
          present: false,
          certain: true,
          confidence: 0.96,
          reason: '未见人脸',
          suggestion: '',
          regions: [],
          ...personRow
        }
        : {
          category,
          present: false,
          certain: true,
          confidence: 0.96,
          reason: `未见${category}`,
          suggestion: '',
          regions: []
        })
    }), { imageId: 'i1' });
  }

  for (const reason of [
    '画面右侧可见人物手臂及躯干主体',
    '技师穿工作服，仅见腿部和背影',
    '画面中有人物身体，但未见可识别人脸'
  ]) {
    const result = personResult({
      present: true,
      certain: true,
      reason,
      regions: [{ x: 0.4, y: 0, width: 0.6, height: 1 }]
    });
    assert.equal(result.status, 'passed', reason);
    assert.equal(result.categories.find((entry) => entry.category === 'person').present, false);
    assert.ok(!result.riskCodes.includes('IMAGE_PERSON'));
  }

  const face = personResult({
    present: true,
    certain: true,
    reason: '画面中人脸清晰可识别',
    regions: [{ x: 0.55, y: 0.08, width: 0.12, height: 0.16 }]
  });
  assert.equal(face.status, 'risk');
  assert.ok(face.riskCodes.includes('IMAGE_PERSON'));
  assert.deepEqual(face.issues.find((issue) => issue.code === 'IMAGE_PERSON').regions, [
    { x: 0.55, y: 0.08, width: 0.12, height: 0.16 }
  ]);

  const uncertainFace = personResult({
    present: true,
    certain: false,
    confidence: 0.6,
    reason: '人物转头，疑似可见面部但无法确认是否可识别',
    regions: []
  });
  assert.equal(uncertainFace.status, 'review_incomplete');
  assert.ok(uncertainFace.riskCodes.includes('IMAGE_UNCERTAIN'));
  assert.ok(buildVisionPrompt({ imageId: 'i1' }).includes('person 只判断人脸'));
});

test('视觉超时、HTTP、无效 JSON、缺类别、缺必检项、低置信均不可通过', async () => {
  const image = { imageId: 'i1', buffer: Buffer.from('fake') };
  const failure = await analyzeImage(image, {
    visionProvider: {
      name: 'fake-failure',
      async analyze() {
        const error = new Error('timeout');
        error.name = 'AbortError';
        throw error;
      }
    }
  });
  assert.equal(failure.status, 'review_incomplete');
  assert.equal(failure.passed, false);
  assert.ok(failure.riskCodes.includes('PROVIDER_TIMEOUT'));

  const missingCategory = normalizeVisionResult({
    complete: true,
    checks: safeVisionPayload().checks.slice(1)
  }, image);
  assert.equal(missingCategory.status, 'review_incomplete');
  assert.ok(missingCategory.riskCodes.includes('IMAGE_RESULT_INCOMPLETE'));

  const lowConfidence = normalizeVisionResult(safeVisionPayload({
    checks: VISION_CATEGORIES.map((category, index) => ({
      category,
      present: index === 0,
      certain: false,
      confidence: 0.4,
      reason: index === 0 ? '疑似车牌但看不清' : `未见${category}`,
      regions: []
    }))
  }), image);
  assert.equal(lowConfidence.status, 'review_incomplete');
  assert.ok(lowConfidence.riskCodes.includes('IMAGE_UNCERTAIN'));

  const absentUncertain = normalizeVisionResult(safeVisionPayload({
    checks: VISION_CATEGORIES.map((category) => ({
      category, present: false, certain: category !== 'person', confidence: 0.9, reason: '', regions: []
    }))
  }), image);
  assert.equal(absentUncertain.status, 'review_incomplete');
  assert.ok(absentUncertain.issues.some((issue) => issue.category === 'person'));

  const invalidCoordinates = normalizeVisionResult(safeVisionPayload({
    checks: safeVisionPayload().checks.map((row, index) => index === 0
      ? { ...row, regions: [{ x: 0.8, y: 0.1, width: 0.5, height: 0.1 }] } : row)
  }), image);
  assert.equal(invalidCoordinates.status, 'review_incomplete');
  assert.ok(invalidCoordinates.riskCodes.includes('IMAGE_COORDINATES_INVALID'));
  assert.deepEqual(normalizeRegions([-1, 0, 0.2, 0.2]).regions, []);
});

test('视觉坐标兼容 0-1000、像素、xyxy 和多边形，但越界值仍拒绝', () => {
  const expected = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
  const thousand = normalizeRegions([
    { x: 100, y: 200, width: 300, height: 400, coordinate_space: 'normalized_1000' }
  ]);
  assert.equal(thousand.invalid, false);
  assert.deepEqual(thousand.regions, [expected]);

  const pixels = normalizeRegions([
    { x: 100, y: 200, width: 300, height: 400, coordinate_space: 'pixel' }
  ], { imageWidth: 1000, imageHeight: 1000 });
  assert.equal(pixels.invalid, false);
  assert.deepEqual(pixels.regions, [expected]);

  const corners = normalizeRegions([{ x1: 0.1, y1: 0.2, x2: 0.4, y2: 0.6 }]);
  assert.equal(corners.invalid, false);
  assert.deepEqual(corners.regions, [expected]);

  const polygon = normalizeRegions([[100, 200, 400, 200, 400, 600, 100, 600]], {
    imageWidth: 1000, imageHeight: 1000
  });
  assert.equal(polygon.invalid, false);
  assert.deepEqual(polygon.regions, [expected]);

  const inferredIntegers = normalizeRegions([{ x: 100, y: 200, width: 300, height: 400 }]);
  assert.deepEqual(inferredIntegers.regions, [expected]);

  for (const invalid of [
    [{ x: 0.8, y: 0.1, width: 0.5, height: 0.1 }],
    [{ x: -0.1, y: 0.1, width: 0.2, height: 0.2 }],
    [{ x: 900, y: 100, width: 200, height: 100, coordinate_space: 'normalized_1000' }],
    [{ x: 900, y: 100, width: 200, height: 100, coordinate_space: 'pixel' }]
  ]) {
    const result = normalizeRegions(invalid, { imageWidth: 1000, imageHeight: 1000 });
    assert.equal(result.invalid, true);
    assert.equal(result.regions.length, 0);
    assert.ok(result.invalidRegions.length > 0);
  }
  assert.equal(normalizeRegions([
    { x: 100, y: 200, width: 300, height: 400, coordinate_space: 'pixel' }
  ]).invalid, true);

  const partial = normalizeRegions([
    { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    { x: 0.8, y: 0.1, width: 0.5, height: 0.1 }
  ]);
  assert.equal(partial.invalid, true);
  assert.deepEqual(partial.regions, [expected]);
  assert.equal(partial.invalidRegions.length, 1);
});

test('视觉原因和建议脱敏，提示词要求归一化坐标且不复述敏感内容', () => {
  const payload = safeVisionPayload({
    checks: VISION_CATEGORIES.map((category, index) => ({
      category,
      present: index === 0,
      certain: true,
      confidence: 0.96,
      reason: index === 0 ? '车头车牌浙E·D099B清晰可见，手机号13812345678' : `未见${category}`,
      suggestion: index === 0 ? '遮盖浙ED099B' : '',
      regions: []
    }))
  });
  const result = normalizeVisionResult(payload, { imageId: 'i1' });
  const plateIssue = result.issues.find((issue) => issue.code === 'IMAGE_PLATE');
  assert.ok(plateIssue);
  assert.ok(!plateIssue.reason.includes('D099B'));
  assert.ok(!plateIssue.reason.includes('13812345678'));
  assert.ok(!plateIssue.suggestion.includes('D099B'));
  assert.ok(plateIssue.reason.includes('[车牌已隐藏]'));
  assert.ok(buildVisionPrompt({ imageId: 'i1' }).includes('禁止返回像素值'));
});

test('视觉 HTTP 失败与不响应信号的传输层都会超时失败', async () => {
  const image = { imageId: 'i1', buffer: Buffer.from('fake') };
  const config = {
    enabled: true,
    baseUrl: 'https://vision.invalid/v1',
    apiKey: 'test-only',
    model: 'vision-test',
    timeoutMs: 5
  };
  const httpFailure = await analyzeImage(image, {
    visionConfig: config,
    fetchImpl: async () => fakeResponse({}, false, 503)
  });
  assert.equal(httpFailure.status, 'review_incomplete');
  assert.ok(httpFailure.riskCodes.includes('PROVIDER_HTTP_ERROR'));

  const timeout = await analyzeImage(image, {
    visionConfig: config,
    fetchImpl: () => new Promise(() => {})
  });
  assert.equal(timeout.status, 'review_incomplete');
  assert.ok(timeout.riskCodes.includes('PROVIDER_TIMEOUT'));
});

test('视觉 HTTP 适配器要求结构化 JSON，并把响应模型版本带回', async () => {
  const provider = createHttpVisionProvider({
    config: {
      enabled: true,
      baseUrl: 'https://vision.invalid/v1',
      apiKey: 'test-only',
      model: 'vision-test',
      timeoutMs: 5000
    },
    fetchImpl: async () => fakeResponse({ model: 'vision-test-2', choices: [{ message: { content: JSON.stringify(safeVisionPayload()) } }] })
  });
  const parsed = await provider.analyze({ imageId: 'i1', buffer: Buffer.from('fake') });
  assert.equal(parsed.complete, true);
  assert.equal(parsed.__model, 'vision-test-2');

  const badProvider = createHttpVisionProvider({
    config: { enabled: true, baseUrl: 'https://vision.invalid/v1', apiKey: 'x', model: 'm', timeoutMs: 5000 },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'plain text' })
  });
  await assert.rejects(() => badProvider.analyze({ buffer: Buffer.from('fake') }), (error) => {
    return error.code === 'PROVIDER_INVALID_JSON';
  });

  const semantic = createHttpSemanticProvider({
    config: { enabled: true, baseUrl: 'https://text.invalid/v1', apiKey: 'x', model: 'm', timeoutMs: 5000 },
    fetchImpl: async () => fakeResponse({ choices: [{ message: { content: '```json\n{"complete":true,"findings":[]}\n```' } }] })
  });
  const result = await semantic.review({ fields: [{ fieldKey: 'title', text: '正常' }], facts: {} });
  assert.equal(result.complete, true);
});

test('聚合批次包含版本、逐项原因和主服务更新数据；全部通过才 passed', async () => {
  const semanticProvider = createFakeSemanticProvider(() => ({ complete: true, findings: [] }));
  const visionProvider = createFakeVisionProvider(() => safeVisionPayload());
  const batch = await reviewCase({
    caseId: 'c1',
    contentVersion: 3,
    text: { title: '正常维修记录', solution: '更换刹车片并验证' },
    images: [
      { imageId: 'ci1', sourcePhotoId: 'p1', buffer: Buffer.from('1') },
      { imageId: 'ci2', sourcePhotoId: 'p2', buffer: Buffer.from('2') }
    ],
    facts: { agreedLines: ['前刹车片更换'] },
    semanticProvider,
    visionProvider,
    createdById: 'u1',
    createdByName: '测试顾问'
  });
  assert.equal(batch.scope, 'all');
  assert.equal(batch.contentVersion, 3);
  assert.equal(batch.status, 'passed');
  assert.equal(batch.passed, true);
  assert.ok(batch.completedAt);
  assert.equal(batch.results.items.length, 0);
  assert.equal(batch.results.summary.images.expected, 2);
  assert.equal(batch.caseUpdate.privacyPassed, true);
  assert.equal(batch.imageUpdates.length, 2);
  assert.ok(batch.ruleVersion);
  assert.ok(batch.modelVersion);
  assert.ok(batch.results.contentFingerprint);

  const usable = assertBatchUsable(batch, {
    contentVersion: 3,
    latestReviewBatchId: batch.id || '',
    images: [
      { id: 'ci1', contentVersion: 3 },
      { id: 'ci2', contentVersion: 3 }
    ]
  });
  assert.equal(usable.usable, true);

  const oldVersion = assertBatchUsable(batch, { contentVersion: 4 });
  assert.equal(oldVersion.usable, false);
  assert.equal(oldVersion.status, 'stale');
  const oldLatest = assertBatchUsable({ ...batch, id: 'rb-old' }, { contentVersion: 3, latestReviewBatchId: 'rb-new' });
  assert.equal(oldLatest.usable, false);
  const missingImage = assertBatchUsable(batch, {
    contentVersion: 3,
    images: [{ id: 'ci1' }, { id: 'ci2' }, { id: 'ci3' }]
  });
  assert.equal(missingImage.usable, false);
});

test('风险、未完成、图片数量不一致和内容指纹变化均阻止批次使用', async () => {
  const riskText = await analyzeText(
    { title: '正常', symptom: '手机号13812345678' },
    { semanticProvider: createFakeSemanticProvider(() => ({ complete: true, findings: [] })) }
  );
  const safeImage = normalizeVisionResult(safeVisionPayload(), { imageId: 'ci1' });
  const riskBatch = aggregateReview({ contentVersion: 1, textResult: riskText, imageResults: [safeImage] });
  assert.equal(riskBatch.status, 'risk');
  assert.equal(riskBatch.canPublish, false);
  assert.ok(riskBatch.errorMessage.includes('手机号'));
  assert.equal(riskBatch.caseUpdate.privacyPassed, false);

  const incompleteBatch = aggregateReview({
    contentVersion: 1,
    textResult: { passed: true, status: 'passed', issues: [] },
    imageResults: [safeImage],
    expectedImageCount: 2
  });
  assert.equal(incompleteBatch.status, 'review_incomplete');
  assert.ok(incompleteBatch.riskCodes === undefined);
  assert.ok(incompleteBatch.results.items.some((issue) => issue.code === 'IMAGE_COUNT_MISMATCH'));

  const fingerprintA = contentFingerprint({ title: '版本一' }, [{ sourcePhotoId: 'p1', maskRegions: [] }]);
  const fingerprintB = contentFingerprint({ title: '版本二' }, [{ sourcePhotoId: 'p1', maskRegions: [] }]);
  assert.notEqual(fingerprintA, fingerprintB);
  const passedBatch = {
    ...aggregateReview({ contentVersion: 1, textResult: { passed: true, issues: [] }, imageResults: [safeImage] }),
    id: 'rb1',
    status: 'passed',
    completedAt: new Date(),
    results: { contentFingerprint: fingerprintA, images: [safeImage] }
  };
  assert.equal(assertBatchUsable(passedBatch, { contentVersion: 1, contentFingerprint: fingerprintB }).usable, false);
});

test('生产模块不导出默认 fake provider，未配置视觉时返回未完成', async () => {
  const result = await analyzeImage(
    { imageId: 'i1', buffer: Buffer.from('x') },
    { visionConfig: { enabled: false } }
  );
  assert.equal(result.status, 'review_incomplete');
  assert.equal(result.passed, false);
  assert.ok(result.riskCodes.includes('REVIEW_NOT_CONFIGURED'));
});

test('图片结果缺少逐项结构时聚合为未完成而不是异常通过', () => {
  const batch = aggregateReview({
    textResult: { passed: true, status: 'passed', issues: [] },
    imageResults: [{ imageId: 'broken', status: 'passed' }]
  });
  assert.equal(batch.status, 'review_incomplete');
  assert.equal(batch.passed, false);
});

test('文本字段输入兼容 sections 对象和 fields 数组', () => {
  const fields = normalizeTextFields({
    title: '标题',
    sections: { finding: { title: '检查发现', body: '检查正常' } },
    fields: [{ key: 'priceNote', label: '费用说明', value: '以确认报价为准' }]
  });
  const keys = fields.map((field) => field.fieldKey);
  assert.ok(keys.includes('title'));
  assert.ok(keys.includes('sections.finding.body'));
  assert.ok(keys.includes('fields.priceNote'));
});

test('VIN 校验拒绝非法字符，但正常零件号和里程不被误伤', () => {
  const result = local({
    symptom: '更换机油滤芯，零件号 W712/95，里程 86000 公里。',
    solution: '检查悬挂螺丝并按标准扭矩复紧，未发现异常。'
  });
  assert.equal(result.status, 'passed');
  const vin = local({ symptom: `VIN: ${ANOTHER_VIN}` });
  assert.ok(codes(vin).includes('TEXT_VIN'));
});

test('门店地址、常规保养建议、未填写地址和泛称不被误报', () => {
  const result = local({
    symptom: '车主反馈怠速抖动，车主同意检查；服务顾问建议先读取故障码。',
    solution: '最好定期检查刹车片，交车日期未填写。门店地址：河源市源城区建设大道 1 号。',
    priceNote: '车主地址：未提供；联系人：暂无。'
  });
  assert.deepEqual(result.issues.map((issue) => issue.riskCode), [], JSON.stringify(result.issues, null, 2));
  const exactDate = local({ symptom: '12月12日完成交车并告知复查事项。' });
  assert.ok(codes(exactDate).includes('TEXT_EXACT_DATE'));
  const named = local({ symptom: '车主王先生反馈抖动，联系人为李女士。' });
  assert.ok(codes(named).includes('TEXT_OWNER_NAME'));
  const headings = local({
    sections: [
      { sectionKey: 'intake', title: '车主诉求', body: '车主希望检查制动系统。' },
      { sectionKey: 'finding', title: '检查发现', body: '车主描述近光亮度不足。' },
      { sectionKey: 'quote', title: '项目与费用构成', body: '服务顾问已确认项目。' }
    ]
  });
  assert.deepEqual(codes(headings), [], JSON.stringify(headings.issues));
  const realNames = local({ symptom: '车主王建国反馈抖动，联系人李女士陪同到店。' });
  assert.ok(codes(realNames).includes('TEXT_OWNER_NAME'));
});

test('技师/车主的正常施工叙述不被误判为姓名，真实姓名仍拦截', () => {
  const prose = local({
    symptom: '车主高速行驶时出现抖动。',
    solution: '技师顺便检测了轮胎状况，技师使用扭力扳手按照原厂规定扭矩紧固螺栓。'
  });
  assert.deepEqual(codes(prose).filter((code) => code === 'TEXT_OWNER_NAME'), [], JSON.stringify(prose.issues, null, 2));
  for (const line of ['技师张师傅负责本次施工。', '技师李明负责本次施工。', '车主王先生反馈抖动。']) {
    const flagged = local({ solution: line });
    assert.ok(codes(flagged).includes('TEXT_OWNER_NAME'), line);
  }
  const explicitNickname = local({ ownerName: '阿强' });
  assert.ok(codes(explicitNickname).includes('TEXT_OWNER_NAME'));
});

test('内部元数据不扫描，独立车主字段与全角打码可识别', () => {
  const metadata = local({
    id: 'c1',
    caseId: 'c1',
    orderId: 'o1',
    contentVersion: 12,
    status: 'draft',
    reviewStatus: 'failed',
    priceCents: 18000,
    publishedAt: '2026-12-12T10:00:00.000Z',
    publicKey: 'public-cases/c1/secret.jpg',
    ownerRequest: '刹车异响',
    solution: '更换刹车片'
  });
  assert.equal(metadata.status, 'passed');
  const direct = local({ ownerName: '王建国', ownerPhone: '13812345678', address: '天河区某小区3栋201室' });
  assert.ok(codes(direct).includes('TEXT_OWNER_NAME'));
  assert.ok(codes(direct).includes('TEXT_PHONE'));
  assert.ok(codes(direct).includes('TEXT_ADDRESS'));
  const fullWidth = local({ title: '车牌 浙Ａ１２３４５' });
  assert.ok(codes(fullWidth).includes('TEXT_PLATE'));
});

test('排除图片不调用视觉提供方，非数组图片结果只产生未完成', async () => {
  const visionProvider = createFakeVisionProvider(() => safeVisionPayload());
  const batch = await reviewCase({
    contentVersion: 1,
    text: { title: '正常维修记录' },
    images: [
      { imageId: 'selected', buffer: Buffer.from('1') },
      { imageId: 'excluded', excluded: true, buffer: Buffer.from('2') }
    ],
    semanticProvider: createFakeSemanticProvider(() => ({ complete: true, findings: [] })),
    visionProvider
  });
  assert.equal(visionProvider.calls.length, 1);
  assert.equal(batch.results.images.length, 1);
  assert.equal(batch.status, 'passed');

  const malformed = aggregateReview({ textResult: { passed: true, complete: true, status: 'passed', issues: [] }, imageResults: {} });
  assert.equal(malformed.status, 'review_incomplete');
  assert.ok(malformed.results.items.some((issue) => issue.code === 'IMAGE_RESULT_INCOMPLETE'));
});

test('对象型文本字段与失败但空明细的结果均不能放行', () => {
  const invalidField = local({ title: '正常', solution: { unexpected: '不是有效正文结构' } });
  assert.equal(invalidField.status, 'review_incomplete');
  assert.ok(codes(invalidField).includes('TEXT_FIELD_INVALID'));

  const batch = aggregateReview({
    textResult: { status: 'review_incomplete', passed: false, complete: false, issues: [] },
    imageResults: [{
      imageId: 'i1', status: 'review_incomplete', passed: false, complete: false, issues: []
    }]
  });
  assert.equal(batch.status, 'review_incomplete');
  assert.ok(batch.results.items.some((issue) => issue.code === 'TEXT_REVIEW_INCOMPLETE'));
  assert.ok(batch.results.items.some((issue) => issue.code === 'IMAGE_RESULT_INCOMPLETE'));
});
