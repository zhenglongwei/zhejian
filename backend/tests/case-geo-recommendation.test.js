const test = require('node:test');
const assert = require('node:assert/strict');

const {
  quoteFacts,
  citationSummary,
  factsPrompt,
  faqSlotCoverage,
  buildFacts,
  buildCaseFacts
} = require('../src/services/case-generation-service');
const {
  buildPublicCaseView,
  summarizePartUsage,
  summarizeStoreCases,
  hasPublicPrivacyRisk,
  publicCaseInclude
} = require('../src/services/public-case-service');
const render = require('../../case-pool/lib/render');

function sampleOrder() {
  return {
    store: { name: '测试门店', city: '杭州市', address: '西湖区文三路 1 号', phone: '0571-88886666', openingHours: '08:30-18:30' },
    vehicle: { brand: '大众', model: '迈腾', modelYear: '2021' },
    intakeMileage: 83000,
    ownerRequest: '冷车怠速哒哒异响',
    inspectionItems: [
      { name: '正时链条张紧器', result: 'abnormal', note: '磨损松旷', state: 'fix' }
    ],
    qualityStatus: 'passed',
    qualityNote: '复检异响消失',
    roadTestResult: '路试正常',
    startedAt: new Date('2026-12-10T01:00:00Z'),
    repairCompletedAt: new Date('2026-12-10T04:00:00Z'),
    repairWorks: [{ id: 'w1', name: '更换正时链条张紧器', note: '按扭矩复装', completedAt: new Date('2026-12-10T03:00:00Z') }],
    quotes: [{
      id: 'q1', kind: 'main', version: 1, status: 'confirmed',
      lines: [{
        id: 'l1', kind: 'repair', name: '更换正时链条张紧器', qty: 1, priceCents: 180000,
        supplyType: 'parts', partSource: 'store', partBrand: 'XX', partModel: 'TC-01',
        partTier: 'brand', partBasis: 'owner_budget', warranty: '1 年',
        decision: 'agree', partsFeeCents: 120000, laborFeeCents: 60000, otherFeeCents: 0
      }]
    }],
    settlement: { paidCents: 180000 }
  };
}

test('报价事实与引用摘要记录配件类型、选择依据、门店与竣工结果', () => {
  const facts = quoteFacts(sampleOrder());
  assert.equal(facts.items[0].partTier, 'brand');
  assert.equal(facts.items[0].partTierLabel, '同质品牌件');
  assert.equal(facts.items[0].partBasis, 'owner_budget');
  assert.equal(facts.items[0].partBasisLabel, '车主预算');
  assert.equal(facts.items[0].itemName, '更换正时链条张紧器');

  const summary = citationSummary({
    store: { name: '测试门店', city: '杭州市' },
    vehicle: { name: '大众 迈腾', modelYear: '2021', mileageText: '约 8 万公里' },
    serviceMonth: '2026 年 12 月',
    request: '冷车怠速哒哒异响',
    inspection: { total: 2, abnormalCount: 1, abnormal: [{ name: '正时链条张紧器', note: '磨损松旷' }] },
    quote: facts,
    quality: { passed: true }
  });
  assert.match(summary, /杭州市 测试门店/);
  assert.match(summary, /2021 大众 迈腾/);
  assert.match(summary, /更换正时链条张紧器（同质品牌件，XX）/);
  assert.match(summary, /竣工质量检查通过/);
  assert.match(summary, /实收 1800\.00 元/);
});

test('提示词引用配件类型和选择依据，禁止编造品牌评价和招揽话术', () => {
  const prompt = factsPrompt({
    store: { name: '测试门店', city: '杭州市' },
    vehicle: { name: '大众 迈腾', modelYear: '2021', mileageText: '约 8 万公里' },
    request: '冷车怠速异响',
    inspection: { total: 1, abnormalCount: 1, abnormal: [{ name: '正时链条张紧器', note: '磨损松旷' }] },
    quote: quoteFacts(sampleOrder()),
    works: [{ name: '更换正时链条张紧器', note: '' }],
    serviceMonth: '2026 年 12 月',
    duration: '约 3 小时'
  });
  assert.match(prompt, /配件类型/);
  assert.match(prompt, /选择依据/);
  assert.match(prompt, /禁止评价品牌好坏/);
  assert.match(prompt, /欢迎到店/);
  const brandPrompt = factsPrompt({
    store: { name: '测试门店', city: '杭州市' },
    vehicle: { name: '大众 迈腾', modelYear: '2021' },
    request: '异响',
    inspection: { total: 0, abnormalCount: 0, abnormal: [] },
    quote: { items: [{
      itemName: '火花塞', name: '火花塞', amountCents: 10000, paidCents: 10000,
      partBrand: '博世', partTier: 'brand', partTierLabel: '同质品牌件', partBasisLabel: '车主预算'
    }] },
    works: [], serviceMonth: '2026 年 12 月', duration: ''
  });
  assert.match(brandPrompt, /博世（Bosch）/);
  assert.match(brandPrompt, /不补品牌历史、排名或市场价格/);
});

test('公开案例页展示配件类型与依据，并补全门店实体与文章关联', () => {
  const view = buildPublicCaseView({
    id: 'c1', storeId: 's1', title: '大众迈腾2021款怠速异响：更换正时链条张紧器',
    templateVersion: 2, publishedAt: new Date('2026-12-20T00:00:00Z'),
    vehicle: '大众 迈腾', mileageKm: 83000,
    summary: '2026 年 12 月，杭州市 测试门店处理一辆 2021 大众 迈腾。',
    serviceName: '更换正时链条张紧器', questionTitle: '正时链条异响',
    sections: [{ sectionKey: 'body', title: '维修记录', body: '「施工过程」\n1. 更换正时链条张紧器', sortOrder: 0 }],
    caseFacts: {
      quote: {
        totalCents: 180000, paidCents: 180000,
        items: [{
          name: '更换正时链条张紧器（XX / TC-01）', itemName: '更换正时链条张紧器',
          amountCents: 180000, qty: 1, priceCents: 180000, supplyType: 'parts',
          partSource: 'store', partBrand: 'XX', partModel: 'TC-01',
          partTier: 'brand', partTierLabel: '同质品牌件',
          partBasis: 'owner_budget', partBasisLabel: '车主预算',
          warranty: '1 年'
        }]
      },
      works: [{ id: 'w1', name: '更换正时链条张紧器', note: '' }]
    },
    images: [],
    store: {
      id: 's1', name: '测试门店', city: '杭州市', address: '西湖区文三路 1 号',
      phone: '0571-88886666', openingHours: '08:30-18:30',
      intro: '专注发动机与底盘维修', services: ['发动机维修', '底盘维修'],
      capabilities: ['正时系统检修'], caseCount: 3,
      officialLinks: ['https://shop.example.com'],
      certification: { status: 'approved', licenseName: '测试门店' }
    }
  }, { fullContent: true });

  const item = view.caseFacts.quote.items[0];
  assert.equal(item.partTierLabel, '同质品牌件');
  assert.equal(item.partBasisLabel, '车主预算');
  // 真实详情接口在投影后补同店公开案例数；这里模拟 getCase 的这一步。
  view.store = { ...view.store, caseCount: 3 };
  const html = render.renderCase({
    site: { name: '辙见案例库', baseUrl: 'https://example.test' }, item: view, path: '/cases/c1'
  });
  assert.match(html, /同质品牌件/);
  assert.match(html, /选择依据 车主预算/);
  assert.match(html, /已公开 3 篇维修案例/);
  assert.match(html, /正时系统检修/);
  assert.match(html, /"@type":"AutoRepair"/);
  assert.match(html, /"knowsAbout":\["发动机维修","底盘维修","正时系统检修"\]/);
  assert.match(html, /"areaServed":\{"@type":"City","name":"杭州市"\}/);
  assert.match(html, /"makesOffer"/);
  assert.match(html, /"sameAs":\["https:\/\/shop\.example\.com"\]/);
  assert.match(html, /"@type":"Service","name":"更换正时链条张紧器","provider":\{"@type":"AutoRepair"/);
  assert.match(html, /"keywords":"大众 迈腾,更换正时链条张紧器,正时链条异响,杭州市,测试门店"/);
});

test('门店页配件记录只统计有明确配件类型的公开案例', () => {
  const usage = summarizePartUsage([
    { id: 'c1', title: '案例一', caseFacts: { quote: { items: [
      { name: '正时链条', supplyType: 'parts', partTier: 'brand', partTierLabel: '同质品牌件', partBrand: 'XX' },
      { name: '火花塞', supplyType: 'parts', partTier: 'original', partTierLabel: '原厂件' }
    ] } } },
    { id: 'c2', title: '案例二', caseFacts: { quote: { items: [
      { name: '机油', supplyType: 'parts', partTier: '', partTierLabel: '' },
      { name: '工时', supplyType: 'service', partTier: 'brand' }
    ] } } }
  ]);
  assert.equal(usage.caseCount, 1);
  assert.deepEqual(usage.counts.map((entry) => [entry.label, entry.count]), [['原厂件', 1], ['同质品牌件', 1]]);
  assert.equal(usage.examples.length, 1);

  const html = render.renderStore({
    site: { name: '辙见案例库', baseUrl: 'https://example.test' },
    store: {
      id: 's1', name: '测试门店', city: '杭州市', caseCount: 2,
      services: ['发动机维修'], partUsage: usage,
      partsPolicy: [{ key: 'safety_original', label: '安全关键件默认推荐原厂件' }],
      officialLinks: ['https://shop.example.com']
    },
    cases: []
  });
  assert.match(html, /配件选择记录/);
  assert.match(html, /门店自述/);
  assert.match(html, /安全关键件默认推荐原厂件/);
  assert.match(html, /公开案例统计/);
  assert.match(html, /同质品牌件/);
  assert.match(html, /案例一/);
  assert.match(html, /官方主页/);
  assert.match(html, /shop\.example\.com/);
  assert.match(html, /"sameAs":\["https:\/\/shop\.example\.com"\]/);
});

test('门店案例汇总按公开案例统计车型、项目、问题、配件与验收记录，不生成广告判断', () => {
  const cases = [
    {
      vehicle: '大众 迈腾', serviceName: '更换正时链条张紧器', questionTitle: '冷车怠速哒哒响',
      images: [{ id: 'img1' }],
      caseFacts: {
        quote: { confirmation: { agreed: 2 }, items: [{ supplyType: 'parts', partTier: 'brand', partTierLabel: '同质品牌件', warranty: '1 年' }] },
        decisionChain: { verification: { qualityPassed: true } }
      }
    },
    {
      vehicle: '大众 迈腾', serviceName: '更换正时链条张紧器', questionTitle: '冷车怠速哒哒响',
      images: [],
      caseFacts: {
        quote: { confirmation: { agreed: 1 }, items: [{ supplyType: 'service', warranty: '' }] },
        decisionChain: { verification: { roadTest: '路试正常', warrantyNote: '质保 3 个月' } }
      }
    }
  ];
  const summary = summarizeStoreCases(cases);
  assert.equal(summary.caseCount, 2);
  assert.equal(summary.vehicles.count, 1);
  assert.deepEqual(summary.vehicles.top, [{ name: '大众 迈腾', caseCount: 2 }]);
  assert.equal(summary.services.count, 1);
  assert.equal(summary.questions.count, 1);
  assert.deepEqual(summary.parts.counts.map((entry) => [entry.label, entry.count]), [['同质品牌件', 1]]);
  assert.equal(summary.warrantyCaseCount, 2);
  assert.equal(summary.qualityCaseCount, 2);
  assert.equal(summary.imageCaseCount, 1);
  assert.equal(summary.confirmationCaseCount, 2);
  assert.match(summary.note, /仅统计该门店已公开维修案例/);
});

test('门店资料更新 schema 保留开票说明和配件选择原则', () => {
  const { updateStoreSchema } = require('../src/schemas/store');
  const parsed = updateStoreSchema.parse({
    invoiceNote: '可开增值税普通发票和专用发票',
    partsPolicy: ['safety_original', 'warranty_written'],
    officialLinks: ['https://shop.example.com']
  });
  assert.equal(parsed.invoiceNote, '可开增值税普通发票和专用发票');
  assert.deepEqual(parsed.partsPolicy, ['safety_original', 'warranty_written']);
  assert.deepEqual(parsed.officialLinks, ['https://shop.example.com']);
  const { normalizeProfileData } = require('../src/services/store-profile-service');
  assert.deepEqual(normalizeProfileData({ officialLinks: ['https://shop.example.com/'] }, 's1').officialLinks, ['https://shop.example.com']);
  assert.throws(() => normalizeProfileData({ officialLinks: ['javascript:alert(1)'] }, 's1'));
});

test('案例引用力体检按新版工单事实检查配件类型与选择依据', () => {
  const { toCaseView } = require('../src/domain/view');
  const item = {
    id: 'c1', storeId: 's1', templateVersion: 2, status: 'draft',
    title: '大众迈腾2021款怠速异响：更换正时链条张紧器',
    summary: '2026 年 12 月，杭州市 测试门店处理一辆 2021 大众 迈腾。',
    mileageKm: 83000,
    faq: [
      { question: '冷车怠速哒哒响还能开吗？', answer: '先低速到店检查，本单检查发现张紧器磨损。' },
      { question: '换张紧器为什么选同质品牌件？', answer: '本单按车主预算选择，质保写入报价。' },
      { question: '修完怎么判断好了？', answer: '本单竣工质量检查通过，路试正常。' }
    ],
    sections: [
      { sectionKey: 'body', body: '「检测过程」\n发现正时链条张紧器磨损。\n\n「施工过程」\n更换正时链条张紧器。\n\n「交车结果」\n竣工质量检查通过。\n质保：1 年。', sortOrder: 0 }
    ],
    caseFacts: {
      inspection: { total: 1, abnormalCount: 1, abnormal: [{ name: '正时链条张紧器', note: '磨损松旷' }], all: [{ name: '正时链条张紧器', result: '异常', note: '磨损松旷' }] },
      quote: {
        totalCents: 180000, paidCents: 180000,
        items: [{
          name: '更换正时链条张紧器', itemName: '更换正时链条张紧器', amountCents: 180000,
          supplyType: 'parts', partBrand: 'XX', partModel: 'TC-01',
          partTier: 'brand', partBasis: 'owner_budget', feeSplit: { partsFeeCents: 120000, laborFeeCents: 60000 }
        }]
      },
      duration: '约 3 小时',
      works: [{ id: 'w1', name: '更换正时链条张紧器' }]
    },
    images: [],
    order: {
      store: { city: '杭州市', address: '西湖区文三路 1 号', phone: '0571-88886666', openingHours: '08:30-18:30' },
      qualityStatus: 'passed', qualityNote: '复检正常'
    }
  };
  const view = toCaseView(item);
  const byKey = Object.fromEntries(view.geoQuality.items.map((entry) => [entry.key, entry]));
  assert.equal(view.geoQuality.max, 100);
  assert.equal(byKey.partsTier.ok, true);
  assert.equal(byKey.partsBasis.ok, true);
  assert.equal(byKey.checked.ok, true);
  assert.equal(byKey.faqCount.ok, true);
  assert.equal(byKey.faqBasis.ok, true);
});

test('检测记录一致性提醒：异常项说冷车异响，异响听诊/冷车启动观察却标正常时提醒核对', () => {
  const { toCaseView } = require('../src/domain/view');
  const item = {
    id: 'c2', storeId: 's1', templateVersion: 2, status: 'draft',
    title: '迈腾冷车怠速哒哒响更换张紧器',
    symptom: '冷车怠速哒哒异响',
    faq: [],
    sections: [{ sectionKey: 'body', title: '维修记录', body: '检测发现正时链条张紧器磨损松旷。', sortOrder: 0 }],
    caseFacts: {
      inspection: {
        total: 4,
        abnormalCount: 1,
        abnormal: [{ name: '正时链条张紧器状态读取', note: '冷车启动时链条张紧力不足产生哒哒异响' }],
        all: [
          { name: '正时链条张紧器状态读取', result: '异常', note: '冷车启动时链条张紧力不足产生哒哒异响' },
          { name: '发动机异响听诊定位', result: '正常', note: '' },
          { name: '冷车启动异响观察', result: '正常', note: '' },
          { name: '机油压力与油位复核', result: '正常', note: '' },
          { name: '车身划痕、漆面与外观件', result: '正常', note: '' }
        ]
      },
      quote: { paidCents: 90000, items: [] },
      works: [{ id: 'w1', name: '正时链条张紧器更换' }]
    },
    order: { store: {} }
  };
  const view = toCaseView(item);
  const details = view.geoQuality.warnings.map((entry) => entry.detail).join('\n');
  assert.match(details, /发动机异响听诊定位/);
  assert.match(details, /冷车启动异响观察/);
  assert.doesNotMatch(details, /机油压力与油位复核/);
  assert.doesNotMatch(details, /车身划痕/);
  // 只有共用一个泛词「异响」的无关系统检查不误报。
  item.caseFacts.inspection.abnormal = [{ name: '刹车片磨损', note: '刹车异响' }];
  item.caseFacts.inspection.all[0] = { name: '刹车片磨损', result: '异常', note: '刹车异响' };
  item.symptom = '刹车异响';
  const brakeView = toCaseView(item);
  assert.equal(brakeView.geoQuality.warnings.some((entry) => /发动机异响听诊定位/.test(entry.detail)), false);
});

test('AI 推荐力体检按资料与案例缺口给出可执行条目', () => {
  const { buildRecommendationReadiness } = require('../src/services/store-service');
  const empty = buildRecommendationReadiness({
    name: '测试门店', address: '西湖区 1 号', phone: '0571-88886666',
    publicProfile: true, partsPolicy: []
  }, { caseCount: 0 });
  assert.equal(empty.total, 11);
  assert.ok(empty.missing.some((item) => item.key === 'policy' && item.anchor === '#store-parts-policy'));
  assert.ok(empty.missing.some((item) => item.key === 'official' && item.anchor === '#store-official-links'));
  assert.ok(empty.missing.some((item) => item.key === 'cases' && item.page === '/pages/cases/index'));
  assert.equal(empty.missing.some((item) => item.key === 'contact'), false);

  const ready = buildRecommendationReadiness({
    name: '测试门店', address: '西湖区 1 号', phone: '0571-88886666',
    latitude: 30.2, longitude: 120.1, openingHours: '08:30-18:30',
    profilePhotos: { storefront: [{ id: 'p1' }] },
    services: ['发动机维修'], capabilities: ['大众'], technicians: [{ name: '张师傅' }],
    certificates: ['二类维修资质'], invoiceNote: '可开普票', partsPolicy: ['safety_original'],
    officialLinks: ['https://shop.example.com']
  }, { caseCount: 1, partUsage: { caseCount: 1 } });
  assert.equal(ready.readyCount, ready.total);
  assert.equal(ready.missing.length, 0);
});

test('FAQ 必须覆盖原因、安全必要、费用配件、修后复发四个车主意图槽位', () => {
  const prompt = factsPrompt({
    store: { name: '测试门店', city: '杭州市' },
    vehicle: { name: '大众 迈腾', modelYear: '2021' },
    request: '冷车怠速异响',
    inspection: { total: 1, abnormalCount: 1, abnormal: [{ name: '正时链条张紧器', note: '磨损松旷' }] },
    quote: quoteFacts(sampleOrder()),
    works: [{ name: '更换正时链条张紧器', note: '' }],
    serviceMonth: '2026 年 12 月', duration: '约 3 小时'
  });
  assert.match(prompt, /四个意图槽位/);

  const full = faqSlotCoverage([
    { question: '正时链条张紧器磨损松旷是怎么造成的？', answer: '长期使用后张紧器磨损。' },
    { question: '冷车怠速哒哒响还能继续开吗？', answer: '异响明显时存在跳齿风险，建议尽快处理。' },
    { question: '更换张紧器费用里包含哪些？用原厂还是品牌件？', answer: '费用含配件和工时，本单使用同质品牌件。' },
    { question: '换完张紧器后怎么判断异响有没有复发？', answer: '留意冷车怠速是否再次出现哒哒声。' }
  ]);
  assert.deepEqual(full.missing, []);
  const missing = faqSlotCoverage([
    { question: '正时链条张紧器磨损松旷是怎么造成的？', answer: '长期使用后磨损。' },
    { question: '冷车怠速哒哒响还能继续开吗？', answer: '建议尽快处理。' }
  ]);
  assert.deepEqual(missing.missing.sort(), ['aftercare', 'cost']);
});

test('诊断决策链从工单事实摘出检查异常、正常项、配件选择依据与验收结果，不推测根因', () => {
  const order = sampleOrder();
  order.inspectionItems = [
    { id: 'i1', name: '正时链条张紧器', result: 'abnormal', note: '磨损松旷', state: 'fix' },
    { id: 'i2', name: '机油液位', result: 'normal', note: '正常', state: 'normal' }
  ];
  const facts = buildFacts(order);
  const chain = buildCaseFacts(facts).decisionChain;
  assert.deepEqual(chain.findings, [{ name: '正时链条张紧器', note: '磨损松旷' }]);
  assert.deepEqual(chain.checkedNormal, ['机油液位']);
  assert.deepEqual(chain.repairs, ['更换正时链条张紧器']);
  assert.equal(chain.partChoices[0].partTierLabel, '同质品牌件');
  assert.equal(chain.partChoices[0].partBasisLabel, '车主预算');
  assert.equal(chain.verification.qualityPassed, true);
  assert.equal(chain.verification.roadTest, '路试正常');
  assert.equal('rootCause' in chain, false);
  const prompt = factsPrompt(facts);
  assert.match(prompt, /诊断与处理依据/);
});

test('公开案例隐私扫描不把系统摘要里的门店名误判为日期，但正文真实日期仍拦', () => {
  const base = {
    title: '迈腾冷车异响更换张紧器',
    store: { name: '自动化测试专属店-2026-12-12' },
    summary: '2026 年 12 月，杭州市 自动化测试专属店-2026-12-12处理一辆 2021款 大众 迈腾；竣工质量检查通过。',
    sections: [{ sectionKey: 'body', title: '维修记录', body: '更换正时链条张紧器，路试正常。' }],
    images: [],
    faq: [],
    amountSummary: { projects: [] },
    caseFacts: {}
  };
  assert.equal(hasPublicPrivacyRisk(base), false);
  assert.equal(hasPublicPrivacyRisk({
    ...base,
    sections: [{ sectionKey: 'body', title: '维修记录', body: '2026-12-12 接车检查发现张紧器磨损。' }]
  }), true);
  assert.equal(publicCaseInclude.store.select.partsPolicy, true);
  assert.equal(publicCaseInclude.store.select.officialLinks, true);
});
