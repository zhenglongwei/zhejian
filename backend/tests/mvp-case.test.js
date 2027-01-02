'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../src/services/mvp-case-service');

const auth = { storeId: 'store_1', employeeId: 'emp_1', name: '王师傅' };
const completeArticle = {
  title: '大众朗逸空调不制冷检修',
  vehicle: '大众朗逸 2021 款 1.4T 自动，约 6 万公里',
  serviceName: '空调系统检修',
  summary: '检测确认冷凝器脏堵导致散热不足，清洗后制冷恢复。',
  symptom: '车主反馈空调出风不凉。',
  inspection: '检查制冷剂压力与冷凝器表面，发现冷凝器脏堵。',
  repair: '清洗冷凝器并复测空调出风温度。',
  result: '交车时出风温度恢复正常，车主确认。',
  costNote: '清洗与加注工时合计 300 元',
  warranty: '',
  faq: [{ question: '多久需要清洗一次冷凝器？', answer: '建议每次换季检查，视用车环境清洗。' }]
};

function fakeDb(store, events) {
  return {
    store: { findUnique: async () => store },
    $transaction: async (fn) => fn({
      vehicle: {
        create: async ({ data }) => {
          events.push(['vehicle.create', data]);
          return { id: 'vehicle_1', ...data };
        }
      },
      repairOrder: {
        create: async ({ data }) => {
          events.push(['repairOrder.create', data]);
          return { id: 'order_1', ...data };
        }
      },
      publicCase: {
        create: async ({ data }) => {
          events.push(['publicCase.create', data]);
          return { id: 'case_1', ...data };
        }
      }
    })
  };
}

function mockStorage() {
  return {
    AI_INPUT_PROCESS: 'ai-input',
    signDownloadUrl: () => 'https://example.test/signed.jpg',
    readImageBuffer: async () => ({ buffer: Buffer.from('fake-image'), contentType: 'image/jpeg' })
  };
}

test('normalizeArticle 去掉手机号、车牌，并补齐缺失字段为空串', () => {
  const article = service.normalizeArticle({
    title: '  测试  ',
    symptom: '车牌浙A12345，手机号 13812345678，空调不凉',
    vehicle: '  大众朗逸  '
  });
  assert.equal(article.title, '测试');
  assert.equal(article.vehicle, '大众朗逸');
  assert.ok(!article.symptom.includes('138'));
  assert.ok(!article.symptom.includes('浙A'));
  assert.equal(article.repair, '');
  assert.deepEqual(article.faq, []);
});

test('diagnosisFor 只提示缺失字段，并区分必补和建议', () => {
  const diagnosis = service.diagnosisFor({
    vehicle: '大众朗逸',
    symptom: '空调不凉',
    inspection: '检查了冷凝器',
    repair: '',
    result: '',
    costNote: '',
    warranty: ''
  });
  assert.deepEqual(diagnosis.map((item) => item.key), ['repair', 'result', 'costNote', 'warranty']);
  assert.equal(diagnosis.find((item) => item.key === 'repair').required, true);
  assert.equal(diagnosis.find((item) => item.key === 'costNote').required, true);
  assert.equal(diagnosis.find((item) => item.key === 'warranty').required, false);
  assert.equal(diagnosis.find((item) => item.key === 'faq'), undefined);
});

test('generate 带图调用视觉模型并返回文章与诊断', async () => {
  const captured = [];
  const result = await service.generate({
    images: { inspection: [{ key: 'orders/1/a.jpg' }], quote: [], work: [] },
    vehicleDetails: { engineModel: 'EA211', displacement: '1.4T', gearbox: '自动' },
    answers: { vehicle: '大众朗逸 2021 款，约 6 万公里' }
  }, auth, {
    storage: mockStorage(),
    store: { name: '西湖辙见', intro: '只用原厂件，能修不换，按车主需求推荐最具性价比的方案', partsPolicy: ['safety_original', 'no_salvage'] },
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test/v1', apiKey: 'test-key', model: 'vision', timeoutMs: 5000 } },
    fetchImpl: async (url, options) => {
      captured.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                title: '朗逸空调不制冷',
                vehicle: '大众朗逸 2021 款',
                symptom: '出风不凉',
                inspection: '检查冷凝器脏堵',
                repair: '清洗冷凝器',
                notDone: '建议下次更换雨刮',
                result: '制冷恢复',
                costNote: '清洗与工时 300 元',
                warranty: ''
              })
            }
          }]
        })
      };
    }
  });
  const capturedArticle = captured.find((item) => item.body.messages[0] && item.body.messages[0].role === 'system');
  const capturedFindings = captured.find((item) => Array.isArray(item.body.messages[0].content));
  assert.ok(capturedArticle.url.endsWith('/chat/completions'));
  assert.equal(capturedArticle.body.model, 'vision');
  assert.equal(capturedArticle.body.enable_thinking, false);
  const userParts = capturedArticle.body.messages[1].content;
  const imageParts = userParts.filter((part) => part.type === 'image_url');
  assert.equal(imageParts.length, 1);
  assert.equal(imageParts[0].image_url.url.startsWith('data:image/jpeg;base64,'), true);
  assert.ok(userParts.some((part) => part.type === 'text' && part.text.includes('检测照片')));
  assert.ok(capturedArticle.body.messages[0].content.includes('大众朗逸 2021 款，约 6 万公里'));
  assert.ok(capturedArticle.body.messages[0].content.includes('排量 1.4T'));
  assert.ok(capturedArticle.body.messages[0].content.includes('变速箱 自动'));
  assert.ok(capturedArticle.body.messages[0].content.includes('发动机型号 EA211'));
  assert.ok(capturedArticle.body.messages[0].content.includes('报价单或费用资料不仅用于费用'));
  assert.ok(capturedArticle.body.messages[0].content.includes('案例不是把工单压缩成摘要，而是把工单重新用消费者关心的顺序写一遍'));
  assert.ok(capturedArticle.body.messages[0].content.includes('处理过程(repair)：按实际顺序完整写清“检测→报价→施工”三个环节'));
  assert.ok(capturedArticle.body.messages[0].content.includes('总结性的故障分析'));
  assert.ok(capturedArticle.body.messages[0].content.includes('检测记录'));
  assert.ok(capturedArticle.body.messages[0].content.includes('质保资料照片'));
  assert.ok(capturedArticle.body.messages[0].content.includes('faq 必须由你自动生成 2 到 3 条'));
  assert.ok(capturedArticle.body.messages[0].content.includes('只用原厂件，能修不换，按车主需求推荐最具性价比的方案'));
  assert.ok(capturedArticle.body.messages[0].content.includes('配件选择原则'));
  assert.ok(capturedArticle.body.messages[0].content.includes('不要编造'));
  assert.ok(capturedFindings.body.messages[0].content[0].text.includes('inspectionFindings'));
  assert.equal(capturedFindings.body.messages[0].content.filter((part) => part.type === 'image_url').length, 1);
  assert.equal(result.article.title, '朗逸空调不制冷');
  assert.equal(result.article.vehicle, '大众朗逸 2021 款，排量 1.4T，变速箱 自动，发动机型号 EA211');
  assert.equal(result.workOrderRecord.symptom, '出风不凉');
  assert.equal(result.workOrderRecord.inspection, '检查冷凝器脏堵');
  assert.equal(result.workOrderRecord.repair, '清洗冷凝器');
  assert.equal(result.workOrderRecord.notDone, '建议下次更换雨刮');
  assert.equal(result.workOrderRecord.result, '制冷恢复');
  assert.equal(result.complete, true);
  assert.deepEqual(result.diagnosis.map((item) => item.key), ['warranty']);
  assert.equal(result.geo.total, 10);
  assert.equal(result.geo.checks.find((item) => item.key === 'vehicleDetail').passed, true);
  assert.equal(result.geo.checks.find((item) => item.key === 'costNote').passed, true);
  assert.equal(result.geo.checks.find((item) => item.key === 'faq').passed, false);
  assert.equal(result.geo.checks.find((item) => item.key === 'title').passed, true);
  assert.equal(result.vehicleDetails.engineModel, 'EA211');
  assert.equal(result.vehicleDetails.displacement, '1.4T');
  assert.equal(result.vehicleDetails.gearbox, '自动');
});

test('geoDiagnosisFor 按 AI 引用要素给出评分与缺项', () => {
  const geoReady = Object.assign({}, completeArticle, {
    inspection: '检查制冷剂高低压压力，检查冷凝器表面、散热风扇与管路接头，确认冷凝器脏堵导致散热不足。',
    repair: '拆前杠清洗冷凝器表面，吹干后复装，补充制冷剂并复测出风温度与压力。',
    costNote: '清洗与加注工时合计 300 元',
    warranty: '施工质保 3 个月或 5000 公里'
  });
  const full = service.geoDiagnosisFor(geoReady);
  assert.equal(full.total, 10);
  assert.equal(full.passed, 10);
  assert.equal(full.missingCount, 0);
  assert.equal(full.score, 100);
  assert.equal(full.level, '易被引用');
  assert.equal(full.checks.find((item) => item.key === 'vehicleDetail').passed, true);
  assert.equal(full.checks.find((item) => item.key === 'faq').passed, true);
  assert.equal(full.checks.find((item) => item.key === 'title').passed, true);

  const partial = service.geoDiagnosisFor(Object.assign({}, geoReady, { warranty: '', faq: [] }));
  assert.equal(partial.passed, 8);
  assert.deepEqual(partial.checks.filter((item) => !item.passed).map((item) => item.key), ['warranty', 'faq']);
  assert.equal(partial.level, '基础完整');

  const noConfig = service.geoDiagnosisFor(Object.assign({}, geoReady, { vehicle: '大众朗逸 2021 款，约 6 万公里' }));
  assert.equal(noConfig.checks.find((item) => item.key === 'vehicleDetail').passed, false);
  assert.equal(noConfig.score, 90);
  assert.equal(service.geoDiagnosisFor({ title: '维修案例', vehicle: '大众朗逸 1.4T 自动' }).checks.find((item) => item.key === 'vehicleDetail').passed, true);

  const bare = service.geoDiagnosisFor({ title: '维修案例', vehicle: '', symptom: '', inspection: '', repair: '', result: '', faq: [] });
  assert.equal(bare.passed, 0);
  assert.equal(bare.level, '待补充');
  assert.equal(bare.checks.filter((item) => !item.passed).length, 10);
});

test('generate 对模型夹带的车牌手机号做二次清洗', async () => {
  const result = await service.generate({ images: { inspection: [{ key: 'a.jpg' }] } }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              title: '测试',
              symptom: '车主电话 13900001111，车牌浙A88888',
              inspection: '检查',
              repair: '维修',
              result: '完成',
              vehicle: '车型'
            })
          }
        }]
      })
    })
  });
  assert.ok(!result.article.symptom.includes('13900001111'));
  assert.ok(!result.article.symptom.includes('浙A88888'));
});

test('generate 按分组最多 18 张图片，超过 18 张直接拒绝，分组上限生效', async () => {
  let capturedContent = null;
  const makeImages = (prefix, count) => Array.from({ length: count }, (_, index) => ({ key: `${prefix}/${index}.jpg` }));
  const groups = {
    intake: makeImages('intake', 1),
    inspection: makeImages('inspection', 9),
    quote: makeImages('quote', 4),
    work: makeImages('work', 3),
    chat: makeImages('chat', 1)
  };
  const result = await service.generate({ images: groups }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (Array.isArray(body.messages[0].content)) return { ok: false };
      capturedContent = body.messages[1].content;
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                title: '18 张图案例',
                vehicle: '车型',
                symptom: '现象',
                inspection: '检查',
                repair: '施工',
                result: '结果'
              })
            }
          }]
        })
      };
    }
  });
  const imagePartCount = capturedContent.filter((part) => part.type === 'image_url').length;
  const groupLabels = capturedContent.filter((part) => part.type === 'text').map((part) => part.text);
  assert.equal(imagePartCount, 18);
  assert.ok(groupLabels.some((label) => label.includes('客户需求')));
  assert.ok(groupLabels.some((label) => label.includes('检测照片')));
  assert.ok(groupLabels.some((label) => label.includes('报价单')));
  assert.ok(groupLabels.some((label) => label.includes('施工照片')));
  assert.ok(groupLabels.some((label) => label.includes('微信聊天截图')));
  assert.equal(result.article.title, '18 张图案例');

  const overTotal = {
    intake: makeImages('intake', 1),
    inspection: makeImages('inspection', 9),
    quote: makeImages('quote', 4),
    work: makeImages('work', 5)
  };
  await assert.rejects(
    () => service.generate({ images: overTotal }, auth, { storage: mockStorage() }),
    (error) => error.status === 400 && error.code === 'MVP_IMAGES_TOO_MANY'
  );
  const { generateSchema } = require('../src/schemas/mvp-case');
  assert.throws(() => generateSchema.parse({ images: overTotal }));
  assert.equal(generateSchema.parse({ images: groups }).images.inspection.length, 9);
  assert.throws(() => generateSchema.parse({ images: { inspection: makeImages('inspection', 10) } }));
  assert.throws(() => generateSchema.parse({ images: { quote: makeImages('quote', 5) } }));
  assert.throws(() => generateSchema.parse({ images: { intake: makeImages('intake', 5) } }));
  assert.throws(() => generateSchema.parse({ images: { warranty: makeImages('warranty', 5) } }));
  assert.equal(generateSchema.parse({ images: { chat: makeImages('chat', 9) } }).images.chat.length, 9);
  assert.throws(() => generateSchema.parse({ images: { chat: makeImages('chat', 10) } }));
  assert.throws(() => generateSchema.parse({ images: {} }));
});

test('generate 把车架号带出的车型和里程合并进车辆信息，且不把 VIN 发给模型', async () => {
  let capturedBody = null;
  await service.generate({
    vin: 'LSVAM4187C2184847',
    vehicle: '大众 朗逸 2024款',
    mileage: '68000',
    images: { work: [{ key: 'work/1.jpg' }] },
    answers: {}
  }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async (url, options) => {
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({ title: '车型与里程案例', vehicle: '大众 朗逸 2024款，里程 68000 公里', symptom: '现象', inspection: '检查', repair: '施工', result: '结果' })
            }
          }]
        })
      };
    }
  });
  const systemPrompt = capturedBody.messages[0].content;
  assert.ok(systemPrompt.includes('大众 朗逸 2024款，里程 68000 公里'));
  assert.ok(!JSON.stringify(capturedBody).includes('LSVAM4187C2184847'));
});

test('generate 支持只填文字不上图，并用门店填写内容兜底模型漏写字段', async () => {
  let capturedBody = null;
  const result = await service.generate({
    images: { intake: [], inspection: [], quote: [], work: [] },
    answers: {
      symptom: '车主反馈冷车启动时发动机舱有异响',
      repair: '更换正时链条张紧器并复测',
      result: '冷车启动异响消失',
      costNote: '配件与工时合计 1200 元',
      warranty: '质保 6 个月或 1 万公里',
      faq: '问：多久复查？\n答：一个月后回店复查'
    }
  }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async (url, options) => {
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                title: '冷车启动异响检修',
                vehicle: '大众朗逸',
                symptom: '冷车启动异响',
                inspection: '检查正时链条张紧器',
                repair: '',
                result: '',
                costNote: '',
                warranty: '',
                faq: []
              })
            }
          }]
        })
      };
    }
  });
  const userParts = capturedBody.messages[1].content;
  assert.equal(userParts.filter((part) => part.type === 'image_url').length, 0);
  assert.ok(result.article.repair.includes('报价：配件与工时合计 1200 元'));
  assert.ok(result.article.repair.includes('施工：更换正时链条张紧器并复测'));
  assert.equal(result.article.costNote, '配件与工时合计 1200 元');
  assert.equal(result.article.warranty, '质保 6 个月或 1 万公里');
  assert.equal(result.article.faq.length, 1);
  assert.equal(result.article.faq[0].answer, '一个月后回店复查');
  assert.equal(result.diagnosis.some((item) => item.key === 'repair'), false);
  assert.equal(result.diagnosis.some((item) => item.key === 'costNote'), false);

  const { generateSchema } = require('../src/schemas/mvp-case');
  assert.doesNotThrow(() => generateSchema.parse({
    images: {},
    answers: { symptom: '冷车启动异响' }
  }));
  await assert.rejects(
    () => service.generate({ images: {}, answers: {} }, auth, { storage: mockStorage() }),
    (error) => error.status === 400 && error.code === 'MVP_INPUT_REQUIRED'
  );
});

test('generate 用检测发现匹配本地标准规则表，厂家标准/国家标准/经验判定都可引用', async () => {
  const capturedBodies = [];
  const result = await service.generate({
    vehicle: '大众 朗逸 2011款',
    mileage: '68000',
    images: { inspection: [{ key: 'inspection/1.jpg' }] }
  }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async (url, options) => {
      capturedBodies.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                title: '朗逸制动与轮胎检查案例',
                vehicle: '大众 朗逸 2011款，里程 68000 公里',
                symptom: '车主反馈制动异响',
                inspection: '检查前轮制动摩擦片、轮胎胎纹和雨刮片，制动片偏薄、胎纹偏浅、雨刮刮后有水痕',
                repair: '更换制动摩擦片、轮胎和雨刮片',
                result: '路试制动正常，雨天刮水清晰',
                costNote: '配件与工时合计 2600 元',
                inspectionFindings: [
                  { name: '制动摩擦片', bodyPart: '前轮', value: 2.2, unit: 'mm', note: '厚度约2.2mm' },
                  { name: '轮胎', bodyPart: '前轮', value: 1.2, unit: 'mm', note: '胎纹深度约1.2mm' },
                  { name: '雨刮片', bodyPart: '', value: null, unit: '', note: '刮后有水痕和异响' }
                ]
              })
            }
          }]
        })
      };
    }
  });
  assert.ok(capturedBodies.some((body) => body.messages[0].role === 'system' && body.messages[0].content.includes('inspectionFindings')));
  assert.ok(capturedBodies.some((body) => Array.isArray(body.messages[0].content) && body.messages[0].content[0].text.includes('inspectionFindings')));
  assert.deepEqual(result.standards.map((item) => item.ruleId), [
    'brake_pad_oem_benz_vw',
    'tire_national_mandatory',
    'wiper_experience_qualitative'
  ]);
  assert.equal(result.standards[0].levelLabel, '厂家标准');
  assert.equal(result.standards[1].levelLabel, '国家标准');
  assert.equal(result.standards[2].levelLabel, '经验判定');
  assert.ok(result.article.repair.includes('检测依据（制动摩擦片）：厂家标准'));
  assert.ok(result.article.repair.includes('磨损极限 <3 mm'));
  assert.ok(result.article.repair.includes('检测依据（轮胎）：国家标准'));
  assert.ok(result.article.repair.includes('检测依据（雨刮片）：经验判定'));

  const noMatch = await service.generate({
    vehicle: '大众 朗逸 2011款',
    images: { inspection: [{ key: 'inspection/2.jpg' }] }
  }, auth, {
    storage: mockStorage(),
    store: {},
    config: { photoCaption: { enabled: true, baseUrl: 'https://ai.test', apiKey: 'k', model: 'm' } },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              title: '外观检查案例',
              inspection: '检查了车辆外观和灯光外观状态，未见明显异常',
              inspectionFindings: []
            })
          }
        }]
      })
    })
  });
  assert.deepEqual(noMatch.standards, []);
  assert.equal(noMatch.article.inspection, '检查了车辆外观和灯光外观状态，未见明显异常');
});

test('generate 图片读取失败时抛出 400', async () => {
  await assert.rejects(
    () => service.generate({ images: { inspection: [{ key: 'bad.jpg' }] } }, auth, {
      storage: Object.assign(mockStorage(), { readImageBuffer: async () => { throw new Error('missing'); } })
    }),
    (error) => error.status === 400 && error.code === 'MVP_IMAGE_READ_FAILED'
  );
});

test('publish 要求企业信息完整但不要求资质认证', async () => {
  const events = [];
  const store = {
    id: 'store_1',
    name: '西湖辙见汽修',
    address: '杭州市西湖区文三路 88 号',
    contactName: '张师傅',
    phone: '13800138000',
    status: 'active',
    publicProfile: true,
    certification: null
  };
  const result = await service.publish({ article: completeArticle }, auth, { db: fakeDb(store, events) });
  const data = events.find(([name]) => name === 'publicCase.create')[1];
  assert.equal(data.reviewStatus, 'mvp_published');
  assert.equal(result.id, data.id);
  assert.ok(result.id.startsWith('c_'));

  await assert.rejects(
    () => service.publish({ article: completeArticle }, auth, {
      store: { id: 'store_1', name: '西湖辙见汽修', status: 'active', publicProfile: true }
    }),
    (error) => error.status === 409
      && error.code === 'ENTERPRISE_INFO_REQUIRED'
      && error.data.missing.map((item) => item.key).join(',') === 'address,contactName,phone'
  );
});

test('publish 拒绝停用或关闭公开主页的门店', async () => {
  await assert.rejects(
    () => service.publish({ article: completeArticle }, auth, {
      store: { id: 'store_1', status: 'inactive', publicProfile: true }
    }),
    (error) => error.status === 409 && error.code === 'STORE_INACTIVE'
  );
  await assert.rejects(
    () => service.publish({ article: completeArticle }, auth, {
      store: { id: 'store_1', status: 'active', publicProfile: false }
    }),
    (error) => error.status === 409 && error.code === 'STORE_PUBLIC_PROFILE_OFF'
  );
});

test('publish 必补字段为空时返回诊断清单', async () => {
  const article = Object.assign({}, completeArticle, { repair: '', result: '' });
  await assert.rejects(
    () => service.publish({ article }, auth, {
      store: { id: 'store_1', status: 'active', publicProfile: true, certification: { status: 'approved', licenseName: '测试门店' } }
    }),
    (error) => error.status === 400
      && error.code === 'ARTICLE_INCOMPLETE'
      && error.data.diagnosis.filter((item) => item.required).map((item) => item.key).join(',') === 'repair,result'
  );
});

test('publish 创建隐藏车辆、工单和可公开的新版案例正文', async () => {
  const events = [];
  const store = {
    id: 'store_1',
    name: '杭州西湖辙见汽修',
    address: '杭州市西湖区文三路 88 号',
    contactName: '张师傅',
    phone: '13800138000',
    status: 'active',
    publicProfile: true,
    certification: { status: 'approved', licenseName: '杭州西湖辙见汽修' }
  };
  const previous = process.env.CASE_SITE_CANONICAL_URL;
  process.env.CASE_SITE_CANONICAL_URL = 'https://staging.zhejian.simplewin.cn';
  try {
    const result = await service.publish({ article: completeArticle }, auth, { db: fakeDb(store, events) });
    const caseEvent = events.find(([name]) => name === 'publicCase.create');
    assert.ok(caseEvent);
    const data = caseEvent[1];
    assert.equal(data.status, 'published');
    assert.equal(data.templateVersion, 2);
    assert.equal(data.publishedContentVersion, 1);
    assert.equal(data.privacyPassed, true);
    assert.equal(data.sections.create[0].sectionKey, 'body');
    assert.equal(data.sections.create[0].body.includes('「客户需求」'), true);
    assert.equal(data.sections.create[0].body.includes('「处理思路」'), true);
    assert.equal(data.sections.create[0].body.includes('「处理过程」'), true);
    assert.equal(data.sections.create[0].body.includes('「修后结果」'), true);
    assert.equal(data.sections.create[0].body.includes('「费用」'), true);
    assert.equal(data.sections.create[0].body.includes('「质保说明」'), false);
    assert.equal(result.imageCount, 0);
    assert.equal(result.url, `https://staging.zhejian.simplewin.cn/cases/${data.id}`);
  } finally {
    if (previous === undefined) delete process.env.CASE_SITE_CANONICAL_URL;
    else process.env.CASE_SITE_CANONICAL_URL = previous;
  }
});

test('publish 为选中的图片生成公开副本并写入 CaseImage', async () => {
  const events = [];
  const savedCalls = [];
  const store = {
    id: 'store_1',
    name: '杭州西湖辙见汽修',
    address: '杭州市西湖区文三路 88 号',
    contactName: '张师傅',
    phone: '13800138000',
    status: 'active',
    publicProfile: true,
    certification: { status: 'approved', licenseName: '杭州西湖辙见汽修' }
  };
  const publicStorage = {
    signDownloadUrl: (key, storeId) => {
      assert.equal(storeId, 'store_1');
      assert.ok(key.startsWith('merchant-photos/store_1/'));
      return 'https://example.test/signed.jpg';
    },
    readImageBuffer: async () => ({ buffer: Buffer.from('fake-image'), contentType: 'image/jpeg' }),
    savePublicCaseImage: async ({ storeId, caseId, contentType }) => {
      savedCalls.push({ storeId, caseId, contentType });
      return { key: `public-cases/${storeId}/${caseId}/hash-${savedCalls.length}.jpg` };
    }
  };
  const result = await service.publish({
    article: completeArticle,
    images: [
      { key: 'merchant-photos/store_1/a.jpg', sectionKey: 'inspect', caption: '检测照片 13812345678' },
      { key: 'merchant-photos/store_1/a.jpg', sectionKey: 'work' },
      { key: 'merchant-photos/store_1/b.jpg', sectionKey: 'invalid-section' }
    ]
  }, auth, { db: fakeDb(store, events), storage: publicStorage });
  const caseEvent = events.find(([name]) => name === 'publicCase.create');
  assert.ok(caseEvent);
  const createdImages = caseEvent[1].images.create;
  assert.equal(savedCalls.length, 2);
  assert.equal(createdImages.length, 2);
  assert.equal(createdImages[0].publicKey.startsWith('public-cases/store_1/'), true);
  assert.equal(createdImages[0].sectionKey, 'inspect');
  assert.ok(createdImages[0].caption.includes('检测照片'));
  assert.ok(!createdImages[0].caption.includes('13812345678'));
  assert.equal(createdImages[0].reviewStatus, 'mvp_published');
  assert.equal(createdImages[0].needsMask, false);
  assert.equal(createdImages[1].sectionKey, '');
  assert.notEqual(createdImages[0].sourcePhotoId, createdImages[1].sourcePhotoId);
  assert.equal(result.imageCount, 2);

  const tooMany = Array.from({ length: 13 }, (_, i) => ({ key: `merchant-photos/store_1/${i}.jpg` }));
  await assert.rejects(
    () => service.publish({ article: completeArticle, images: tooMany }, auth, { db: fakeDb(store, []), storage: publicStorage }),
    (error) => error.status === 400 && error.code === 'PUBLIC_IMAGES_TOO_MANY'
  );
});

test('publishSchema 保留公开图片的 sectionKey 和 caption', () => {
  const { publishSchema } = require('../src/schemas/mvp-case');
  const parsed = publishSchema.parse({
    article: { title: '案例' },
    images: [{ key: 'merchant-photos/store_1/a.jpg', sectionKey: 'inspect', caption: '检测图' }]
  });
  assert.equal(parsed.images[0].sectionKey, 'inspect');
  assert.equal(parsed.images[0].caption, '检测图');
});

test('listPublishedCases 只读取本店已发布的极简案例，并汇总浏览与点击', async () => {
  let captured = null;
  const db = {
    publicCase: {
      findMany: async (args) => {
        captured = args;
        return [
          { id: 'c1', title: '空调检修', vehicle: '大众朗逸', serviceName: '空调系统检修', publishedAt: new Date('2026-12-20T02:00:00.000Z'), createdAt: new Date('2026-12-20T01:00:00.000Z'), viewCount: 12, clickCount: 3 },
          { id: 'c2', title: '刹车保养', vehicle: '丰田凯美瑞', serviceName: '制动保养', publishedAt: new Date('2026-12-18T02:00:00.000Z'), createdAt: new Date('2026-12-18T01:00:00.000Z'), viewCount: 5, clickCount: 0 }
        ];
      }
    }
  };
  const previous = process.env.CASE_SITE_CANONICAL_URL;
  process.env.CASE_SITE_CANONICAL_URL = 'https://staging.zhejian.simplewin.cn';
  try {
    const result = await service.listPublishedCases(auth, { db });
    assert.deepEqual(captured.where, { storeId: 'store_1', reviewStatus: 'mvp_published', status: 'published' });
    assert.equal(result.total, 2);
    assert.equal(result.items[0].url, 'https://staging.zhejian.simplewin.cn/cases/c1');
    assert.equal(result.items[0].viewCount, 12);
    assert.equal(result.items[0].clickCount, 3);
    assert.deepEqual(result.stats, { published: 2, views: 17, clicks: 3 });
    await assert.rejects(() => service.listPublishedCases({ storeId: 'store_1' }, { db }), (error) => error.status === 401);
  } finally {
    if (previous === undefined) delete process.env.CASE_SITE_CANONICAL_URL;
    else process.env.CASE_SITE_CANONICAL_URL = previous;
  }
});

test('buildDocxPayload 返回可打开的 docx 压缩包', () => {
  const payload = service.buildDocxPayload({ article: completeArticle });
  assert.match(payload.fileName, /\.docx$/);
  const buffer = Buffer.from(payload.base64, 'base64');
  assert.equal(buffer.slice(0, 4).toString('hex'), '504b0304');
  assert.ok(buffer.length > 500);
  assert.equal(payload.complete, true);
});
