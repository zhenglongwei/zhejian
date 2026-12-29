const test = require('node:test');
const assert = require('node:assert/strict');
const { toOrderView } = require('../src/domain/view');
const { createCaseData } = require('../src/services/delivery-service');
const storage = require('../src/services/storage-service');
const config = require('../src/config');

test('前端视图保留检测状态、诉求、照片说明和金额分', () => {
  const view = toOrderView({
    id: 'o1',
    plateNumber: '浙A·TEST1',
    ownerRequest: '刹车异响',
    inspectState: 'done',
    precheckCompletedAt: new Date('2026-12-06T08:00:00Z'),
    ownerName: '',
    ownerPhone: '',
    intakeMileage: 42300,
    intakeLocked: false,
    createdAt: new Date('2026-12-05T08:00:00Z'),
    vehicle: { brand: '宝马', model: '3系' },
    photos: [{ id: 'p1', url: 'mock://p1', caption: '磨损接近下限', captionStatus: 'confirmed', stage: 'inspect' }],
    inspectionItems: [{ id: 'i1', name: '前刹车片', state: 'fix', photoId: 'p1', note: '厚度不足' }],
    quotes: [],
    audits: [],
    cases: []
  });

  assert.equal(view.demand, '刹车异响');
  assert.equal(view.mileage, '42,300 km');
  assert.equal(view.inspectState, 'done');
  assert.equal(view.findings[0].photoId, 'p1');
  assert.equal(view.stage, 'quote');
  assert.equal(view.precheckCompleted, true);
  assert.equal(view.workflowStatus, 'quote_ready');
});

test('已授权拆检异常进入报价可带出的检测发现', () => {
  const view = toOrderView({
    id: 'o_teardown_findings',
    storeId: 's1',
    plateNumber: '浙A·T6B21',
    ownerRequest: '刹车异响',
    inspectState: 'done',
    createdAt: new Date(),
    vehicle: {},
    photos: [],
    inspectionItems: [],
    teardownItems: [
      { id: 't1', part: '刹车卡钳导向销及防尘套', result: 'abnormal', finding: '导向销锈蚀卡滞', photoId: 'p1', authorizationId: 'da1' },
      { id: 't2', part: '左前刹车分泵（卡钳总成）', result: 'unchecked', finding: '车主临时叫停', authorizationId: 'da1' },
      { id: 't3', part: '后轮刹车片', result: 'abnormal', finding: '磨损', authorizationId: 'da2' },
      { id: 't4', part: '前轮轴承', result: 'normal', finding: '', authorizationId: 'da1' }
    ],
    diagnosticAuthorizations: [
      { id: 'da1', kind: 'disassembly', status: 'confirmed', amountCents: 20000, feeTerms: '拆检费 200 元，维修时抵扣', risks: '拆装可能损伤螺纹' },
      { id: 'da2', kind: 'disassembly', status: 'pending', amountCents: 10000, feeTerms: '拆检费 100 元', risks: '拆装可能损伤螺纹' }
    ],
    quotes: [],
    audits: [],
    cases: []
  });

  assert.deepEqual(view.teardownFindings, [{
    id: 't1',
    source: 'teardown',
    title: '刹车卡钳导向销及防尘套',
    note: '导向销锈蚀卡滞',
    photoId: 'p1'
  }]);
});

test('受管照片保留稳定键，预览使用限时签名且不污染 url', () => {
  const key = 'merchant-photos/s1/intake/2026/12/06/photo.jpg';
  const view = toOrderView({
    id: 'o1',
    storeId: 's1',
    plateNumber: '浙A·TEST1',
    ownerRequest: '保养',
    inspectState: 'done',
    createdAt: new Date(),
    vehicle: {},
    photos: [{ id: 'p1', url: `storage://${key}`, caption: '外观', captionStatus: 'confirmed', stage: 'intake' }],
    inspectionItems: [],
    quotes: [],
    audits: [],
    cases: []
  });
  assert.equal(view.photos[0].url, `storage://${key}`);
  assert.match(view.photos[0].previewUrl, /signature=/);
  assert.notEqual(view.photos[0].previewUrl, view.photos[0].url);
  assert.equal(storage.isManagedKey(view.photos[0].url), true);
  assert.equal(storage.keyFromUrl(view.photos[0].url), key);
});

test('竣工完成但本单无需签发合格证时，视图仍标记已留档', () => {
  const view = toOrderView({
    id: 'o1',
    storeId: 's1',
    plateNumber: '浙A·TEST1',
    inspectState: 'done',
    createdAt: new Date(),
    vehicle: {},
    photos: [],
    inspectionItems: [],
    quotes: [],
    audits: [],
    cases: [],
    qualityStatus: 'passed',
    finalChecks: { torque: true, roadTest: true },
    roadTestDistanceKm: null,
    roadTestResult: '路试正常',
    completionDeclaredAt: new Date('2026-12-24T06:00:00Z'),
    certificateIssued: null,
    certificateNo: '',
    certificateNote: ''
  });
  assert.equal(view.finalInspection.declared, true);
  assert.equal(view.finalInspection.roadTestDistanceKm, null);
  assert.equal(view.finalInspection.certificateIssued, null);
  assert.equal(view.finalInspection.certificateNo, '');
  assert.equal(view.finalInspection.certificateNote, '');
});

test('存储键拒绝目录穿越和非图片路径字符', () => {
  assert.throws(() => storage.keyFromUrl('storage://merchant-photos/s1/../../.env'), /路径不正确/);
  assert.throws(() => storage.keyFromUrl('storage://merchant-photos/s1/a.jpg?x=1'), /路径不正确/);
});

test('OSS ECS 角色返回临时凭据，并在临近过期时重新获取', async () => {
  const original = { ...config.storage.oss };
  const originalNodeEnv = config.nodeEnv;
  try {
    config.storage.oss.accessKeyId = '';
    config.storage.oss.accessKeySecret = '';
    config.storage.oss.securityToken = '';
    config.storage.oss.ecsRamRoleName = 'test-role';
    let calls = 0;
    storage.__testing.resetCredentials();
    storage.__testing.setCredentialFactory((options) => {
      assert.equal(options.type, 'ecs_ram_role');
      assert.equal(options.roleName, 'test-role');
      return {
        async getCredential() {
          calls += 1;
          return {
            accessKeyId: `tmp-ak-${calls}`,
            accessKeySecret: `tmp-sk-${calls}`,
            securityToken: `tmp-token-${calls}`,
            expiration: new Date(Date.now() + 3600000).toISOString()
          };
        }
      };
    });
    const first = await storage.resolveOssCredentials();
    const cached = await storage.resolveOssCredentials();
    assert.equal(first.accessKeyId, 'tmp-ak-1');
    assert.equal(first.securityToken, 'tmp-token-1');
    assert.equal(cached.accessKeyId, 'tmp-ak-1');
    assert.equal(calls, 1);
    storage.__testing.expireCachedCredentials();
    const refreshed = await storage.resolveOssCredentials();
    assert.equal(refreshed.accessKeyId, 'tmp-ak-2');
    assert.equal(calls, 2);
  } finally {
    Object.assign(config.storage.oss, original);
    config.nodeEnv = originalNodeEnv;
    storage.__testing.resetCredentials();
  }
});

test('交车生成案例草稿：进入 AI 生成队列，不默认通过隐私审查', () => {
  const data = createCaseData({
    id: 'o1',
    storeId: 's1',
    plateNumber: '浙A·TEST1',
    ownerRequest: '冷车刹车异响',
    vehicle: { brand: '丰田', model: '凯美瑞' },
    inspectionItems: [{ name: '前刹车片', state: 'fix', note: '磨损接近下限' }],
    quotes: [{
      status: 'confirmed',
      kind: 'main',
      createdAt: new Date(),
      totalCents: 38000,
      lines: [{ id: 'l1', kind: 'repair', name: '前刹车片更换', supplyType: 'parts', partBrand: '博世', partModel: '0986AB1195' }]
    }, {
      status: 'confirmed',
      kind: 'supplement',
      createdAt: new Date(),
      totalCents: 12000,
      lines: [{ id: 'l2', kind: 'repair', name: '刹车油更换', supplyType: 'service' }]
    }],
    repairWorks: [{ name: '前刹车片更换', note: '已更换并完成路试', completedAt: new Date() }],
    qualityNote: '复检合格'
  }, 'c1', { warrantyNote: '按实际配件质保' });

  assert.equal(data.status, 'draft');
  assert.equal(Object.hasOwn(data, 'completenessTips'), false, '提示不是数据库字段，不能随案例创建写入');
  assert.equal(data.amountSummary.projects.length, 2);
  assert.equal(data.privacyPassed, false);
  assert.equal(data.summaryVersion, 7);
  assert.equal(data.priceCents, 50000);
  // 新模板：正文交给 AI 生成；质量分与「待机审」占位不再作为发布前提。
  assert.equal(data.templateVersion, 2);
  assert.equal(data.aiStatus, 'pending');
  assert.equal(data.qualityScore, 0);
  assert.deepEqual(data.privacyBlockReasons, []);
  assert.match(data.title, /前刹车片更换/);
  assert.doesNotMatch(data.title, /深度诊断/);
  // 交车时先落工单事实保底稿：车主诉求 + 检测 + 施工 + 交车 + FAQ，进入案例页不是空白。
  assert.equal(data.sections.create.length, 1);
  assert.equal(data.sections.create[0].sectionKey, 'body');
  assert.match(data.sections.create[0].body, /^「车主诉求」/);
  assert.match(data.sections.create[0].body, /「检测过程」/);
  assert.match(data.sections.create[0].body, /「施工过程」/);
  assert.doesNotMatch(data.sections.create[0].body, /「报价」/, '报价只走金额表，不写正文');
  assert.match(data.sections.create[0].body, /已更换并完成路试/);
  // 配件品牌保留在报价明细里，公开页金额表能看到。
  assert.ok(data.caseFacts.quote.items.some((entry) => /博世/.test(entry.name)));
  assert.equal(data.caseFacts.quote.totalCents, 50000);
  assert.ok(Array.isArray(data.faq) && data.faq.length > 0, '交车即有 FAQ，不必等 AI 生成');
  assert.equal(data.faq[data.faq.length - 1].question, '能不能开票？');
  assert.equal(data.faq[data.faq.length - 1].fixed, true);
});

test('案例草稿不再由车主问答自动生成「车主关心的问题」，常见问题回到第 5 位', () => {
  const data = createCaseData({
    id: 'o2',
    storeId: 's1',
    plateNumber: '浙A·TEST2',
    ownerName: '张三',
    ownerRequest: '冷车刹车异响',
    vehicle: { brand: '丰田', model: '凯美瑞' },
    inspectionItems: [{ name: '前刹车片', result: 'abnormal', note: '磨损接近下限' }],
    quotes: [{
      status: 'confirmed',
      kind: 'main',
      createdAt: new Date(),
      totalCents: 38000,
      lines: [{ id: 'l1', kind: 'repair', name: '前刹车片更换', supplyType: 'parts', priceCents: 38000, decision: 'agree' }]
    }],
    repairWorks: [{ name: '前刹车片更换', note: '已更换并完成路试', completedAt: new Date() }],
    qualityNote: '复检合格',
    ownerQuestions: [
      {
        id: 'q1', status: 'answered', question: '施工合不合理？',
        answer: '按确认报价更换前刹车片并完成路试，张先生可核对。',
        askedAt: new Date('2026-12-20T02:00:00Z')
      },
      {
        id: 'q2', status: 'pending_staff', question: '什么时候能取车？',
        answer: '已转交门店', askedAt: new Date('2026-12-20T03:00:00Z')
      }
    ]
  }, 'c2');
  assert.equal(data.sections.create.some((section) => section.sectionKey === 'ownerqa'), false);
  assert.equal(data.sections.create.length, 1);
  assert.equal(data.sections.create[0].sectionKey, 'body');
  // 旧案例也不再自动生成「车主关心的问题」段；FAQ 只回答开票等通用问题。
  assert.ok(data.faq.some((entry) => entry.question === '能不能开票？'));
});
