const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  invoiceFaq,
  normalizeFaq,
  privacyRisks,
  fallbackContent,
  INVOICE_FAQ
} = require('../src/services/case-generation-service');
const { buildPublicCaseView } = require('../src/services/public-case-service');
const render = require(path.resolve(__dirname, '../../case-pool/lib/render'));
const caseContent = require(path.resolve(__dirname, '../../case-pool/lib/content'));

function sampleOrder() {
  return {
    id: 'o1',
    storeId: 's1',
    intakeMileage: 82600,
    symptomCondition: '冷车起步时出现',
    vehicle: { brand: '大众', model: '朗逸', modelYear: '2021' },
    store: { name: '测试门店', city: '杭州市' },
    inspectionItems: [
      { id: 'i1', name: '前刹车片', bodyPart: '右前轮', state: 'fix', result: 'abnormal', note: '厚度不足' }
    ],
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed', version: 1,
      lines: [{ id: 'l1', name: '前刹车片更换', priceCents: 28000, qty: 1, decision: 'agree', kind: 'repair', supplyType: 'service', warranty: '3 个月' }]
    }],
    repairWorks: [{ id: 'w1', name: '前刹车片更换', note: '已完成', completedAt: new Date() }],
    qualityChecks: { projectResults: [{ name: '前刹车片更换', result: 'passed', note: '路试无异响' }] },
    settlement: { paidCents: 28000, dueCents: 28000, inspectionDiscountCents: 0, otherDiscountCents: 0 },
    report: { warrantyNote: '', unprocessed: '' },
    startedAt: new Date('2026-12-01T01:00:00Z'),
    repairCompletedAt: new Date('2026-12-01T04:00:00Z')
  };
}

test('开票问题固定保留：门店填了开票口径就直接引用，没填就明确提示提前向门店确认', () => {
  const faq = invoiceFaq({ amounts: { paidCents: 28000 } });
  assert.equal(faq.question, INVOICE_FAQ);
  assert.equal(faq.fixed, true);
  assert.match(faq.answer, /^可以开票/);
  assert.match(faq.answer, /本单实收 280\.00 元可开票/);
  assert.match(faq.answer, /请提前跟门店确认/);

  const withNote = invoiceFaq({
    amounts: { paidCents: 28000 },
    store: { invoiceNote: '可开增值税普通发票和专用发票，税率 6%。' }
  });
  assert.equal(withNote.answer, '可以开票。可开增值税普通发票和专用发票，税率 6%。本单实收 280.00 元可开票。');
  assert.doesNotMatch(withNote.answer, /以门店确认为准/);

  const zero = invoiceFaq({ amounts: { paidCents: 0 } });
  assert.match(zero.answer, /本单金额可开票/);
  assert.doesNotMatch(zero.answer, /结算记录为准/);
});

test('FAQ 归一化：丢掉「这例」模板问句、重复开票问题和重复问题，固定开票排最后', () => {
  const list = normalizeFaq([
    { question: '大众朗逸 刹车异响 这例换了什么？', answer: '这例公开档案里，换的是前刹车片。' },
    { question: INVOICE_FAQ, answer: '模型自己写的开票答案' },
    { question: '刹车有异响还能继续开吗？', answer: '短时间低速开到店里检查通常可以，但别急刹或跑高速。' },
    { question: '这个问题不处理会怎样？', answer: '模糊指代问句应丢弃。' },
    { question: '刹车有异响还能继续开吗', answer: '重复问题应合并。' },
    { question: '', answer: '没有问题的答案' }
  ], { amounts: { paidCents: 28000 } });
  assert.deepEqual(list.map((entry) => entry.question), ['刹车有异响还能继续开吗？', INVOICE_FAQ]);
  assert.equal(list[1].fixed, true);
  assert.match(list[1].answer, /本单实收/);
});

test('隐私兜底：车牌、电话、VIN 命中本地规则；干净文案不误报', () => {
  const risky = privacyRisks({
    title: '朗逸 前刹车片更换',
    bodyText: '「故障现象」\n车主电话 13800001111，车牌 浙A12345。',
    faq: [{ question: '能不能开票？', answer: '可以开票。', fixed: true }]
  });
  assert.ok(risky.includes('TEXT_PLATE'));
  assert.ok(risky.includes('TEXT_PHONE'));

  const clean = privacyRisks({
    title: '大众 朗逸 2021 前刹车片更换',
    bodyText: '「故障现象」\n冷车起步时右前轮有异响。\n\n「施工过程」\n更换前刹车片，总费用 280.00 元。',
    faq: [{ question: '能不能开票？', answer: '可以开票。', fixed: true }]
  });
  assert.deepEqual(clean, []);
});

test('模型不可用时用本单工单事实保底：正文有节点，FAQ 含固定开票', () => {
  const content = fallbackContent({ order: sampleOrder() });
  assert.ok(content.title);
  assert.match(content.bodyText, /^「/);
  assert.ok(content.body.length >= 2);
  assert.equal(content.faq[content.faq.length - 1].question, INVOICE_FAQ);
  assert.equal(content.faq[content.faq.length - 1].fixed, true);
});

test('保底正文按工单流程排：诉求引用、检测只写统计与异常、施工逐项排列，报价只进金额表', () => {
  const content = fallbackContent({ order: sampleOrder() });
  assert.deepEqual(content.body.map((node) => node.title), ['车主诉求', '检测过程', '施工过程', '交车结果']);
  const request = content.body.find((node) => node.key === 'symptom');
  assert.equal(request.text, '冷车起步时出现', '诉求正文直接引用原话，不再重复「车主诉求」四个字');
  const inspect = content.body.find((node) => node.key === 'inspect');
  assert.match(inspect.text, /共检查 1 项，发现 1 项异常/);
  assert.match(inspect.text, /前刹车片：厚度不足/);
  const repair = content.body.find((node) => node.key === 'repair');
  assert.match(repair.text, /^1\. 前刹车片更换/, '施工按项排列');
  assert.doesNotMatch(content.bodyText, /报价合计/, '正文不重复报价文字');
  assert.equal(content.caseFacts.inspection.total, 1);
  assert.equal(content.caseFacts.inspection.all[0].result, '异常');
  assert.equal(content.caseFacts.quote.totalCents, 28000);
  assert.equal(content.caseFacts.quote.dueCents, 28000);
});

test('公开页：检测清单折叠展示全部项目，报价节点渲染金额明细', () => {
  const item = {
    id: 'c1',
    storeId: 's1',
    title: '大众 朗逸 2021 前刹车片更换',
    templateVersion: 2,
    vehicle: '大众 朗逸',
    mileageKm: 83000,
    faq: [{ question: INVOICE_FAQ, answer: '可以开票。', fixed: true }],
    sections: [{
      sectionKey: 'body',
      title: '维修记录',
      body: [
        '「车主诉求」\n冷车异响。',
        '「检测过程」\n共检查 2 项，发现 1 项异常。\n前刹车片：厚度不足',
        '「施工过程」\n更换前刹车片。',
        '「交车结果」\n复检合格。'
      ].join('\n\n'),
      sortOrder: 0
    }],
    caseFacts: {
      inspection: {
        total: 2,
        abnormalCount: 1,
        abnormal: [{ name: '前刹车片', note: '厚度不足' }],
        all: [
          { name: '前刹车片', result: '异常', note: '厚度不足' },
          { name: '刹车油', result: '正常', note: '' }
        ]
      },
      quote: {
        totalCents: 22000,
        discountCents: 12000,
        dueCents: 10000,
        paidCents: 10000,
        items: [
          { name: '深度诊断/拆检费', amountCents: 10000, discounted: true },
          { name: '清理异物', amountCents: 12000, discounted: false }
        ]
      }
    },
    images: [],
    store: { id: 's1', name: '测试门店', city: '杭州市', certification: { status: 'approved', licenseName: '测试门店' } },
    publishedAt: new Date('2026-12-20T00:00:00Z')
  };
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.equal(view.caseFacts.inspection.total, 2);
  const html = render.renderCase({ site: { name: '辙见案例库' }, item: view, path: '/cases/c1' });
  assert.match(html, /<details class="case-inspect-all">/);
  assert.match(html, /全部检查项目（2）/);
  // 报价只留项目行（拆检费标减免）和实收，不再出现合计/应收等中间行。
  assert.match(html, /深度诊断\/拆检费<\/td><td>¥100\.00（减免）/);
  assert.match(html, /实收<\/td><td>¥100\.00/);
  assert.doesNotMatch(html, /报价合计/);
  assert.doesNotMatch(html, /应收/);
  const inspectAt = html.indexOf('检测过程');
  const quoteAt = html.indexOf('case-quote');
  const repairAt = html.indexOf('施工过程');
  assert.ok(inspectAt > -1 && quoteAt > inspectAt && repairAt > quoteAt, '节点按工单流程依次排列');
});

test('FAQ 按车主关切选题：不套「车型+项目+这例」公式，问句自然各异', () => {
  const { factsPrompt } = require('../src/services/case-generation-service');
  const prompt = factsPrompt({
    store: { name: '测试门店', city: '杭州市' },
    vehicle: { name: '大众 朗逸', modelYear: '2021', mileageText: '约 8 万公里' },
    request: '刹车有异响',
    inspection: { total: 2, abnormal: [{ name: '前刹车片', note: '厚度不足' }], all: [] },
    quote: {
      totalCents: 22000,
      paidCents: 10000,
      items: [
        { name: '深度诊断/拆检费', amountCents: 10000, discounted: true },
        { name: '清理异物', amountCents: 12000, discounted: false }
      ]
    },
    works: [{ name: '清理异物', note: '已拆卸车轮清理' }],
    quality: { passed: true, note: '', items: [] },
    roadTest: '正常',
    delivery: { warrantyNote: '3 个月' }
  });
  assert.doesNotMatch(prompt, /车型 \+ 本单诉求或项目 \+ 「这例」 \+ 问法/, '不再强制每题套车型+这例公式');
  assert.match(prompt, /禁止出现[\s\S]*「这例」/, '禁止模板化案例口吻');
  assert.doesNotMatch(prompt, /以「这例公开档案里，」开头/, '不再要求模板开头，答案要像人说话');
  assert.match(prompt, /模板腔/);
  assert.match(prompt, /大众 朗逸/);
  assert.match(prompt, /车主真实关切/, 'FAQ 从车主关切维度里挑，不是凭空问');
  assert.doesNotMatch(prompt, /这个问题不处理会怎样/, '不能提供可直接照抄的泛问句');
  assert.match(prompt, /把本单的故障现象、部件或维修项目写进问句/, '问句要写具体，不能是无主语指代');
  assert.match(prompt, /通用常识/, '答案是通用常识 + 本单事实');
  assert.match(prompt, /句式各不相同/);
  // 送模事实不带内部字段名，避免模型把字段抄进答案。
  assert.doesNotMatch(prompt, /inspectionDiscount/);
  assert.doesNotMatch(prompt, /总价|totalCents|paidCents|amountCents/);
  assert.match(prompt, /金额/);
});

test('车主真实提问只借来理解关切，带手机号/车牌/证件的会被剔除', () => {
  const { filterOwnerQuestionHints } = require('../src/services/case-generation-service');
  const hints = filterOwnerQuestionHints([
    { question: '刹车异响需要马上修吗？' },
    { question: '刹车异响需要马上修吗？' },
    { question: '我的电话 13800138000 能回我吗？' },
    { question: '浙A12345 这车还保修吗？' },
    { question: '加个微信聊可以吗？' },
    { question: '换个刹车片大概多少钱？' }
  ]);
  assert.deepEqual(hints, ['刹车异响需要马上修吗？', '换个刹车片大概多少钱？']);
});

test('FAQ 出现内部字段名或内部口吻的句子会被丢掉，问句保持车主口吻', () => {
  const { normalizeFaq } = require('../src/services/case-generation-service');
  const list = normalizeFaq([
    {
      question: '拆检费 100 元为什么减免了？',
      answer: '系统自动应用检测折扣，inspectionDiscountCents 为 12000 分（即 120 元）。这例公开档案里，拆检费已按检测减免 120 元，实收 100 元。'
    },
    {
      question: '大众朗逸 刹车异响 这例清理异物为什么收 120 元？',
      answer: '这例公开档案里，清理刹车片与轮胎间异物收费 120 元，属工单项内实际执行的操作。后续留意异响是否复发即可。'
    },
    {
      question: '清理刹车片和轮胎之间的异物为什么要收 120 元？',
      answer: '这例公开档案里，清理刹车片与轮胎间异物收费 120 元，属工单项内实际执行的操作。后续留意异响是否复发即可。'
    }
  ], { amounts: { paidCents: 10000 } });
  assert.deepEqual(list.map((entry) => entry.question), [
    '拆检费 100 元为什么减免了？',
    '清理刹车片和轮胎之间的异物为什么要收 120 元？',
    '能不能开票？'
  ]);
  assert.doesNotMatch(list[0].answer, /系统自动|inspectionDiscount|12000 分/);
  assert.doesNotMatch(list[1].answer, /这例公开档案里/, '模板开头会被抹掉，读起来不像 AI');
  assert.doesNotMatch(list[1].answer, /这例/, '答案里的「这例」改成自然说法');
  assert.match(list[1].answer, /^清理刹车片与轮胎间异物收费 120 元/);
  assert.equal(list.length, 3, '两条自然问句 + 固定开票；「这例」模板问句被剔除');
  assert.match(list[2].question, /能不能开票/);
});

test('没有公开副本的图不会出现在公开页，也不再要求打码', () => {
  const { toCaseView } = require('../src/domain/view');
  const item = {
    id: 'c1',
    storeId: 's1',
    title: 't',
    templateVersion: 2,
    status: 'draft',
    faq: [],
    sections: [{ sectionKey: 'body', body: '「车主诉求」\n异响。', sortOrder: 0 }],
    images: [
      { id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: true, publicKey: null, sectionKey: 'inspect', sortOrder: 0 },
      { id: 'ci2', sourcePhotoId: 'p2', excluded: false, needsMask: true, publicKey: 'public-cases/s1/c1/ci2.jpg', sectionKey: 'inspect', sortOrder: 1 }
    ],
    order: { photos: [], vehicle: {} },
    store: { id: 's1', name: '测试门店', city: '杭州市', certification: { status: 'approved', licenseName: '测试门店' } }
  };
  const view = toCaseView(item);
  assert.equal(view.images[0].needsMask, false, '没公开副本的图不该要求打码');
  assert.equal(view.images[1].needsMask, true, '会公开的图仍需按判断打码');
  assert.ok(view.publishBlockers.some((entry) => /公开副本/.test(entry)), '缺公开副本要拦住发布');
});

test('图片跟着具体项目：施工项、检查项各自挂自己的照片', () => {
  const { toCaseView } = require('../src/domain/view');
  const item = {
    id: 'c1',
    storeId: 's1',
    title: '大众 朗逸 2021 清理刹车片异物',
    templateVersion: 2,
    status: 'draft',
    faq: [{ question: INVOICE_FAQ, answer: '可以开票。', fixed: true }],
    sections: [{
      sectionKey: 'body',
      body: [
        '「车主诉求」\n车主诉求：刹车异响。',
        '「检测过程」\n共检查 2 项，发现 1 项异常。\n刹车片：卡异物',
        '「施工过程」\n1. 清理异物\n2. 复检',
        '「交车结果」\n复检合格。'
      ].join('\n\n'),
      sortOrder: 0
    }],
    caseFacts: {
      inspection: {
        total: 2,
        abnormalCount: 1,
        abnormal: [{ id: 'i1', name: '刹车片', note: '卡异物' }],
        all: [
          { id: 'i1', name: '刹车片', result: '异常', note: '卡异物' },
          { id: 'i2', name: '刹车油', result: '正常', note: '' }
        ]
      },
      quote: { totalCents: 22000, discountCents: 12000, dueCents: 10000, paidCents: 10000, items: [{ name: '拆检费', amountCents: 10000 }] },
      works: [
        { id: 'w1', name: '清理刹车片与轮胎间异物', note: '已拆卸车轮清理' },
        { id: 'w2', name: '复检制动效果', note: '路试正常' }
      ]
    },
    images: [
      { id: 'ci1', sourcePhotoId: 'p1', excluded: false, sectionKey: 'repair', refType: 'work', refKey: 'w1', publicKey: 'public-cases/s1/c1/ci1.jpg', publicUrl: 'https://cdn.test/ci1.jpg', caption: '清理异物', sortOrder: 0 },
      { id: 'ci2', sourcePhotoId: 'p2', excluded: false, sectionKey: 'inspect', refType: 'inspection', refKey: 'i1', publicKey: 'public-cases/s1/c1/ci2.jpg', publicUrl: 'https://cdn.test/ci2.jpg', caption: '卡住的异物', sortOrder: 1 },
      { id: 'ci3', sourcePhotoId: 'p3', excluded: false, sectionKey: 'repair', publicKey: 'public-cases/s1/c1/ci3.jpg', publicUrl: 'https://cdn.test/ci3.jpg', caption: '施工全景', sortOrder: 2 }
    ],
    order: { photos: [], vehicle: {} },
    store: { id: 's1', name: '测试门店', city: '杭州市', certification: { status: 'approved', licenseName: '测试门店' } }
  };
  const view = toCaseView(item);
  const repair = view.bodyNodes.find((node) => node.key === 'repair');
  const inspect = view.bodyNodes.find((node) => node.key === 'inspect');
  assert.equal(repair.items.length, 2);
  assert.deepEqual(repair.items[0].images.map((image) => image.id), ['ci1'], '施工项 1 带自己的图');
  assert.deepEqual(repair.items[1].images, [], '施工项 2 没有图');
  assert.deepEqual(repair.images.map((image) => image.id), ['ci3'], '没绑到具体项的照片仍挂节点');
  assert.deepEqual(inspect.items.find((entry) => entry.key === 'i1').images.map((image) => image.id), ['ci2']);

  const publicView = buildPublicCaseView(item, { fullContent: true });
  const html = render.renderCase({ site: { name: '辙见案例库' }, item: publicView, path: '/cases/c1' });
  const articleAt = html.indexOf('<article');
  const workAt = html.indexOf('清理刹车片与轮胎间异物', articleAt);
  const nextWorkAt = html.indexOf('复检制动效果', workAt);
  assert.ok(workAt > -1 && nextWorkAt > workAt);
  const workBlock = html.slice(workAt, nextWorkAt);
  assert.match(workBlock, /case-images\/ci1/, '施工项 1 的图挂在这一项下面');
  const repairSection = html.slice(html.indexOf('施工过程'));
  assert.equal((repairSection.match(/<img src="[^"]*ci1/g) || []).length, 1, '绑定到施工项的图片不在节点级重复出现');
  assert.match(html.split('施工过程')[1] || '', /case-images\/ci3/, '没绑到具体项的图片仍挂在施工段落下');
});

test('新版公开页把图片插到对应正文节点下面，而不是统一图集', () => {
  const item = {
    id: 'c1',
    storeId: 's1',
    title: '大众 朗逸 2021 前刹车片更换',
    templateVersion: 2,
    vehicle: '大众 朗逸',
    mileageKm: 83000,
    faq: [{ question: INVOICE_FAQ, answer: '可以开票。', fixed: true }],
    sections: [{
      sectionKey: 'body',
      title: '维修记录',
      body: '「故障现象」\n冷车异响。\n\n「检测过程」\n前刹车片厚度不足。\n\n「施工过程」\n更换前刹车片，实收 280.00 元。',
      sortOrder: 0
    }],
    images: [
      {
        id: 'i1', publicKey: 'public-cases/s1/c1/i1.jpg', publicUrl: 'https://cdn.test/i1.jpg',
        caption: '旧片厚度', sectionKey: 'inspect', sortOrder: 0
      },
      {
        id: 'i2', publicKey: 'public-cases/s1/c1/i2.jpg', publicUrl: 'https://cdn.test/i2.jpg',
        caption: '新片装车', sectionKey: 'repair', sortOrder: 1
      }
    ],
    store: { id: 's1', name: '测试门店', city: '杭州市', certification: { status: 'approved', licenseName: '测试门店' } },
    publishedAt: new Date('2026-12-20T00:00:00Z')
  };
  const view = buildPublicCaseView(item, { fullContent: true });
  const html = render.renderCase({ site: { name: '辙见案例库' }, item: view, path: '/cases/c1' });
  const inspectAt = html.indexOf('检测过程');
  const repairAt = html.indexOf('施工过程');
  // 只匹配 <img src>，避免命中页面顶部 JSON-LD 里的图片地址。
  const imgTags = Array.from(html.matchAll(/<img src="([^"]+)"/g))
    .map((match) => ({ url: match[1], index: match.index }));
  const firstImage = imgTags.find((tag) => tag.url.includes('/i1'));
  const secondImage = imgTags.find((tag) => tag.url.includes('/i2'));
  assert.ok(firstImage && secondImage);
  assert.ok(inspectAt > -1 && repairAt > inspectAt);
  assert.ok(firstImage.index > inspectAt && firstImage.index < repairAt, '检测图在检测过程段落下');
  assert.ok(secondImage.index > repairAt, '施工图在施工过程段落下');
  assert.doesNotMatch(html, /case-gallery/, '图片全部有归属时不再出统一图集');
});

test('新版公开投影列表只给门店名称城市，详情补充门店联系信息、摘要与问答', () => {
  const item = {
    id: 'c1',
    storeId: 's1',
    title: '大众 朗逸 2021 前刹车片更换',
    templateVersion: 2,
    vehicle: '大众 朗逸',
    mileageKm: 83000,
    summary: '冷车异响，检查为前刹车片磨损。',
    serviceName: '前刹车片更换',
    questionSlug: 'brake-pad-replacement',
    questionTitle: '刹车片什么时候需要更换？',
    amountSummary: { totalCents: 28000, projects: [{ name: '前刹车片更换', amountCents: 28000 }] },
    faq: [{ question: INVOICE_FAQ, answer: '可以开票。', fixed: true }],
    sections: [
      { sectionKey: 'body', title: '维修记录', body: '「故障现象」\n冷车异响。', sortOrder: 0 },
      { sectionKey: 'quote', title: '费用', body: '不该出现', sortOrder: 1 }
    ],
    images: [],
    store: {
      id: 's1', name: '测试门店', city: '杭州市', address: '详细地址', phone: '0571-00000000',
      openingHours: '08:30–18:30', services: ['制动系统'], capabilities: ['大众'],
      certification: { status: 'approved', licenseName: '测试门店' }
    },
    publishedAt: new Date('2026-12-20T00:00:00Z')
  };
  const listView = buildPublicCaseView(item, {});
  assert.deepEqual(listView.store, { id: 's1', name: '测试门店', city: '杭州市' });
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.equal(view.templateVersion, 2);
  assert.equal(view.amountSummary, undefined);
  assert.equal(view.symptom, undefined);
  assert.equal(view.summary, '冷车异响，检查为前刹车片磨损。');
  assert.equal(view.serviceName, '前刹车片更换');
  assert.equal(view.questionSlug, 'brake-pad-replacement');
  assert.deepEqual(view.sections.map((section) => section.key), ['body']);
  assert.equal(view.faq.length, 1);
  assert.equal(view.store.address, '详细地址');
  assert.equal(view.store.phone, '0571-00000000');
  assert.equal(view.store.openingHours, '08:30–18:30');

  const html = render.renderCase({ site: { name: '辙见案例库', canonicalBaseUrl: 'https://example.test' }, item: view, path: '/cases/c1' });
  for (const expected of ['前刹车片更换', '冷车异响', '能不能开票', '详细地址', '0571-00000000', '08:30–18:30',
    '案例事实与维修门店', '查看门店档案与全部案例', 'href="/stores/s1"', 'href="/questions/brake-pad-replacement"',
    'case-facts-heading', 'FAQPage', 'AutoRepair', '2026-12-20']) {
    assert.ok(html.includes(expected), `新版案例页应包含 ${expected}`);
  }
  assert.match(html, /"contentLocation":\{"@type":"AutoRepair"/);
  assert.match(html, /"author":\{"@type":"AutoRepair"/);
  assert.doesNotMatch(html, /档案事实/);
  assert.doesNotMatch(html, /本单费用构成/);
  assert.match(html, /rel="alternate" type="text\/markdown" href="\/cases\/c1\.md"/);

  const markdown = caseContent.caseMarkdown(caseContent.normalizeCase(view), { baseUrl: 'https://example.test' });
  for (const expected of ['- 门店：测试门店（https://example.test/stores/s1）', '- 地址：详细地址',
    '- 电话：0571-00000000', '- 营业时间：08:30–18:30', '原文链接：https://example.test/cases/c1']) {
    assert.ok(markdown.includes(expected), `新版 Markdown 应包含 ${expected}`);
  }
});

test('交车结果去模型化：模型多写的交车承诺不会进正文，交车段只由质检/路试/质保/未处理拼装', async () => {
  const { generateContent, deliveryText } = require('../src/services/case-generation-service');
  const facts = require('../src/services/case-generation-service').buildFacts(sampleOrder());
  facts.quality = { passed: true, note: '复检无异响', items: [] };
  facts.roadTest = '路试正常';
  facts.delivery = { warrantyNote: '3 个月或 5000 公里', unprocessed: '' };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            title: '大众 朗逸 2021 前刹车片更换',
            body: { delivery: '随车提供纸质保养记录，注明更换配件型号及质保期限。' },
            faq: [
              { question: '刹车片磨薄了还能继续开吗？', answer: '建议尽快更换，别跑高速或急刹。这辆车前刹车片厚度已经不足，换完再开更稳妥。' },
              { question: '刹车片为什么要成对换？', answer: '同一轴两侧磨损要一致，只换一边容易跑偏。这次前刹车片已按标准一起更换，并做了路试确认。' },
              { question: '换前刹车片费用里都包含什么？', answer: '主要包括配件和工时。这辆车报价已把配件和工时分开列明，车主逐项确认后施工。' },
              { question: '换完刹车片需要磨合吗？', answer: '新片和旧盘需要一段时间贴合，头几百公里别急刹。这辆车换完路试正常，后续留意异响是否复发即可。' }
            ]
          })
        }
      }]
    })
  });
  const content = await generateContent(facts, {
    textConfig: { enabled: true, apiKey: 'k', baseUrl: 'http://ai.test', model: 'm' },
    fetchImpl
  });
  const delivery = content.body.find((node) => node.key === 'delivery');
  assert.equal(delivery.text, deliveryText(facts));
  assert.match(delivery.text, /竣工质量检查通过：复检无异响/);
  assert.match(delivery.text, /路试：路试正常/);
  assert.match(delivery.text, /质保：3 个月或 5000 公里/);
  assert.doesNotMatch(content.bodyText, /纸质保养记录|质保期限/);
});

test('送模提示词只要标题和 FAQ，不再让模型写交车结果，并禁止编造市场价区间和保养周期', () => {
  const { factsPrompt } = require('../src/services/case-generation-service');
  const facts = require('../src/services/case-generation-service').buildFacts(sampleOrder());
  const prompt = factsPrompt(facts);
  assert.match(prompt, /只返回标题和 FAQ/);
  assert.match(prompt, /不要输出 body/);
  assert.doesNotMatch(prompt, /"body"/);
  assert.doesNotMatch(prompt, /交车:/);
  assert.match(prompt, /不编造具体市场价区间/);
  assert.match(prompt, /保养周期/);
  assert.match(prompt, /不要把整段定义抄进答案/);
  assert.match(prompt, /至少 2 个本单可核对事实/);
  assert.match(prompt, /每条答案都必须出现至少一个本单数字或具体部件\/配件\/质检结论/);
  assert.match(prompt, /不要大段科普/);
});

test('送模事实包含配件型号，避免模型误写「型号未记录」', () => {
  const { buildFacts, factsPrompt } = require('../src/services/case-generation-service');
  const order = sampleOrder();
  order.quotes[0].lines[0] = {
    ...order.quotes[0].lines[0],
    name: '前刹车片更换',
    supplyType: 'parts',
    partSource: 'store',
    partBrand: '博世',
    partModel: 'BP-1234',
    partTier: 'brand',
    partBasis: 'owner_budget',
    priceCents: 52000,
    feeSplit: { partsFeeCents: 40000, laborFeeCents: 12000, otherFeeCents: 0 }
  };
  const prompt = factsPrompt(buildFacts(order));
  assert.match(prompt, /"配件品牌":"博世"/);
  assert.match(prompt, /"配件型号":"BP-1234"/);
});

test('FAQ 禁止编造具体保养/检查周期，写明按保养手册执行', () => {
  const { FAQ_FABRICATED_CYCLE } = require('../src/services/case-generation-service');
  assert.equal(FAQ_FABRICATED_CYCLE.test('建议每1.5万公里检查一次正时系统张紧状态'), true);
  assert.equal(FAQ_FABRICATED_CYCLE.test('每 5000 公里更换机油即可'), true);
  assert.equal(FAQ_FABRICATED_CYCLE.test('质保 6 个月或 1 万公里，以先到为准'), false);
  assert.equal(FAQ_FABRICATED_CYCLE.test('后续按保养手册定期检查正时系统状态'), false);
});

test('图注禁用无法核实的断言：全新、已更换、已换新、修好、施工完成一律丢弃', () => {
  const { sanitizeCaption } = require('../src/services/case-generation-service');
  assert.equal(sanitizeCaption('全新刹车盘与刹车片特写'), '');
  assert.equal(sanitizeCaption('已更换下的旧机油滤清器'), '');
  assert.equal(sanitizeCaption('施工完成后的机舱'), '');
  assert.equal(sanitizeCaption('检测油液冰点或含水量'), '检测油液冰点或含水量');
  assert.equal(sanitizeCaption('  '), '');
});

test('照片必须落到本单真实项目：施工照没绑施工项或绑到不存在的项一律不进公开稿', () => {
  const { photoEligible, photoProjectContext } = require('../src/services/case-generation-service');
  const facts = require('../src/services/case-generation-service').buildFacts(sampleOrder());
  const workId = facts.works[0].id;
  assert.ok(workId, '完工施工项带 id');
  assert.equal(photoEligible({ stage: 'repair', workId }, facts), true);
  assert.equal(photoEligible({ stage: 'repair' }, facts), false, '施工照没绑具体施工项不让进');
  assert.equal(photoEligible({ stage: 'repair', workId: 'other-work' }, facts), false, '绑到别的工单的施工项不让进');
  assert.equal(photoEligible({ stage: 'inspect' }, facts), true, '检测照没绑具体项时仍可挂在检测过程');
  assert.equal(photoEligible({ stage: 'inspect', inspectionItemId: 'nope' }, facts), false, '绑到不存在的检查项不让进');
  assert.equal(photoEligible({ stage: 'inspect', inspectionItemId: 'i1' }, facts), true);
  const ctx = photoProjectContext(facts);
  assert.deepEqual(ctx.已完工施工项, ['前刹车片更换']);
  assert.ok(ctx.确认报价项目.includes('前刹车片更换'));
  assert.deepEqual(ctx.异常检查项, ['前刹车片']);
});

test('公开页展示施工时间与耗时：门店覆盖值优先，未改时用系统按工单时间算出的值', () => {
  const { buildPublicCaseView } = require('../src/services/public-case-service');
  const base = {
    id: 'c-v2-time', storeId: 's1', title: '大众 朗逸 2021 前刹车片更换', templateVersion: 2,
    vehicle: '大众 朗逸', mileageKm: 83000, publishedAt: new Date('2026-12-20T00:00:00Z'),
    faq: [{ question: INVOICE_FAQ, answer: '可以开票。', fixed: true }],
    sections: [{ sectionKey: 'body', title: '维修记录', body: '「施工过程」\n1. 前刹车片更换', sortOrder: 0 }],
    caseFacts: { serviceMonth: '2026 年 11 月', duration: '约 2 小时' },
    images: [],
    store: { id: 's1', name: '测试门店', city: '杭州市', certification: { status: 'approved', licenseName: '测试门店' } }
  };
  const systemView = buildPublicCaseView(base, { fullContent: true });
  assert.equal(systemView.serviceMonth, '2026 年 11 月');
  assert.equal(systemView.durationText, '约 2 小时');
  const systemHtml = render.renderCase({ site: { name: '辙见案例库' }, item: systemView, path: '/cases/c-v2-time' });
  assert.match(systemHtml, /2026 年 11 月施工/);
  assert.match(systemHtml, /耗时约 2 小时/);
  assert.match(systemHtml, /"name":"施工时间","value":"2026 年 11 月"/);

  const overrideView = buildPublicCaseView({ ...base, serviceMonthOverride: '2026 年 3 月', durationOverride: '约 1 天' }, { fullContent: true });
  assert.equal(overrideView.serviceMonth, '2026 年 3 月');
  assert.equal(overrideView.durationText, '约 1 天');
  const html = render.renderCase({ site: { name: '辙见案例库' }, item: overrideView, path: '/cases/c-v2-time' });
  assert.match(html, /2026 年 3 月施工/);
  assert.match(html, /耗时约 1 天/);
  assert.doesNotMatch(html, /2026 年 11 月/);
});

test('照片分析改为一张一请求：单张超时只影响这张图，其余无敏感信息的图不再被误标需打码', async () => {
  const storage = require('../src/services/storage-service');
  const { analyzePhotos } = require('../src/services/case-generation-service');
  const originals = {
    keyFromUrl: storage.keyFromUrl,
    signDownloadUrl: storage.signDownloadUrl,
    readImageBuffer: storage.readImageBuffer
  };
  storage.keyFromUrl = (url) => String(url || 'key');
  storage.signDownloadUrl = () => {};
  storage.readImageBuffer = async () => ({ buffer: Buffer.from('fake-photo') });
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    const payload = JSON.parse(init.body);
    const content = payload.messages[0].content;
    assert.equal(content.filter((part) => part.type === 'image_url').length, 1, '每张图单独请求，避免多图请求超时');
    const text = content.filter((part) => part.text).map((part) => part.text).join('\n');
    const photoId = (text.match(/photoId=([^\n]+)/) || [])[1];
    if (photoId === 'p2') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              photos: [{ photoId, useful: true, reason: '能看出项目', caption: '旧机油滤清器', needsMask: false }]
            })
          }
        }]
      })
    };
  };
  try {
    const photos = ['p1', 'p2', 'p3'].map((id) => ({ id, storeId: 's1', url: `private/${id}.jpg`, stage: 'inspect' }));
    const result = await analyzePhotos(photos, {
      visionConfig: { enabled: true, apiKey: 'k', baseUrl: 'http://ai.test', model: 'm' },
      fetchImpl,
      projectContext: {}
    });
    assert.equal(calls, 3, '三张图发三次请求');
    assert.deepEqual(result.map((entry) => entry.photo.id), ['p1', 'p2', 'p3']);
    assert.deepEqual(result.map((entry) => entry.needsMask), [false, true, false], '只有失败的那张按不确定处理');
  } finally {
    Object.assign(storage, originals);
  }
});

test('报价确认：车主逐项决定（同意 / 暂缓 / 不做）记进案例事实，只有全部走专属链接才算车主本人确认', () => {
  const order = sampleOrder();
  order.quotes = [
    {
      id: 'q1', kind: 'main', status: 'confirmed', version: 1, confirmChannel: 'owner_link',
      lines: [
        { id: 'l1', name: '前刹车片更换', priceCents: 28000, qty: 1, decision: 'agree', kind: 'repair', supplyType: 'service' },
        { id: 'l2', name: '刹车盘更换', priceCents: 40000, qty: 2, decision: 'defer', kind: 'repair', supplyType: 'service' },
        { id: 'l3', name: '刹车油更换', priceCents: 12000, qty: 1, decision: 'reject', kind: 'repair', supplyType: 'service' }
      ]
    },
    {
      id: 'q2', kind: 'supplement', status: 'confirmed', version: 1, confirmChannel: 'owner_link',
      lines: [{ id: 'l4', name: '刹车油更换', priceCents: 12000, qty: 1, decision: 'agree', kind: 'repair', supplyType: 'service' }]
    }
  ];
  const content = fallbackContent({ order });
  assert.deepEqual(content.caseFacts.quote.confirmation, { agreed: 2, deferred: 1, rejected: 1, ownerLink: true });
  assert.equal(content.caseFacts.quote.items.length, 2, '报价表只列车主同意的项目');
  assert.equal(content.caseFacts.quote.totalCents, 40000, '确认费用只算车主同意的项目');
});

test('报价确认：门店当面记录（或历史无逐项决定）不算专属链接确认；未确认的报价不计入项数', () => {
  const order = sampleOrder();
  order.quotes = [
    {
      id: 'q1', kind: 'main', status: 'confirmed', version: 1, confirmChannel: 'face',
      // 历史已确认报价没有逐项 decision，按全部同意兼容。
      lines: [{ id: 'l1', name: '前刹车片更换', priceCents: 28000, qty: 1, kind: 'repair', supplyType: 'service' }]
    },
    {
      id: 'q2', kind: 'supplement', status: 'rejected', version: 1,
      lines: [{ id: 'l2', name: '刹车盘更换', priceCents: 40000, qty: 1, decision: 'reject', kind: 'repair', supplyType: 'service' }]
    }
  ];
  const content = fallbackContent({ order });
  assert.deepEqual(content.caseFacts.quote.confirmation, { agreed: 1, deferred: 0, rejected: 0, ownerLink: false });

  const unconfirmed = sampleOrder();
  unconfirmed.quotes = [{
    id: 'q1', kind: 'main', status: 'sent', version: 1,
    lines: [{ id: 'l1', name: '前刹车片更换', priceCents: 28000, qty: 1, decision: 'agree', kind: 'repair', supplyType: 'service' }]
  }];
  assert.equal(fallbackContent({ order: unconfirmed }).caseFacts.quote.confirmation, null, '没有已确认报价时不写确认结果');
});
