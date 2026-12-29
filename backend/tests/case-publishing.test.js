const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const {
  caseGeneratedContent,
  caseAmountSummary,
  toCaseView,
  CASE_SUMMARY_VERSION
} = require('../src/domain/view');
const { createCaseService } = require('../src/services/case-service');
const caseService = require('../src/services/case-service');
const merchantRouter = require('../src/routes/merchant');
const { errorHandler } = require('../src/middleware/error');

const auth = {
  storeId: 's1',
  employeeId: 'e1',
  actorName: '测试顾问',
  roles: ['advisor']
};

function quote(id, kind, status, lines) {
  return { id, kind, status, version: 1, totalCents: 0, lines };
}

function line(id, name, priceCents, decision = 'agree', kind = 'repair') {
  return { id, name, priceCents, qty: 1, decision, kind, supplyType: 'service' };
}

function sampleOrder() {
  return {
    id: 'o1',
    storeId: 's1',
    plateNumber: '浙A12345',
    ownerRequest: '刹车异响并需要保养',
    vehicle: { brand: '测试品牌', model: '测试车型' },
    inspectionItems: [
      { id: 'i1', name: '前刹车片', bodyPart: '右前轮', state: 'fix', note: '厚度不足' },
      { id: 'i2', name: '刹车油', bodyPart: '发动机舱', state: 'watch', note: '含水量偏高' },
      { id: 'i3', name: '轮胎', bodyPart: '左后轮', result: 'abnormal', note: '扎钉' }
    ],
    quotes: [
      quote('q-main', 'main', 'confirmed', [
        line('l1', '前刹车片更换', 18000),
        line('l2', '机油机滤保养', 30000),
        line('l3', '暂缓项目', 99900, 'defer'),
        line('l4', '拒绝项目', 88800, 'reject')
      ]),
      quote('q-supp', 'supplement', 'confirmed', [
        line('l5', '刹车油更换', 10000)
      ]),
      quote('q-pending', 'supplement', 'sent', [
        line('l6', '未确认增项', 36000, '')
      ]),
      quote('q-rejected', 'main', 'rejected', [
        line('l7', '已拒绝报价', 70000, 'reject')
      ])
    ],
    repairWorks: [{ name: '前刹车片更换', note: '已完成', completedAt: new Date() }],
    photos: [
      { id: 'p1', stage: 'repair', evidenceKind: 'before', url: 'storage://private/p1.jpg' },
      { id: 'p2', stage: 'quality', evidenceKind: 'quality', url: 'storage://private/p2.jpg' },
      { id: 'p3', stage: 'intake', evidenceKind: '', url: 'storage://private/p3.jpg' },
      { id: 'p4', stage: 'delivery', evidenceKind: 'delivery', url: 'storage://private/p4.jpg' },
      { id: 'p5', stage: 'completion', evidenceKind: 'certificate', url: 'storage://private/p5.jpg' }
    ]
  };
}

function makeItem(order, overrides = {}) {
  return {
    id: 'c1',
    orderId: order.id,
    storeId: 's1',
    title: '旧标题',
    vehicle: '测试品牌 测试车型',
    symptom: '旧诉求',
    solution: '旧方案',
    priceCents: 0,
    status: 'draft',
    qualityScore: 80,
    privacyPassed: false,
    privacyBlockReasons: [],
    contentVersion: 1,
    summaryVersion: CASE_SUMMARY_VERSION,
    contentEdited: false,
    reviewStatus: 'unreviewed',
    latestReviewBatchId: null,
    mainQuoteCents: 0,
    supplementCents: 0,
    agreedItemCount: 0,
    amountSummary: null,
    sections: [
      { id: 'cs1', sectionKey: 'intake', title: '车主诉求', body: '旧诉求', sortOrder: 0, contentVersion: 1 },
      { id: 'cs2', sectionKey: 'finding', title: '检查发现', body: '旧发现', sortOrder: 1, contentVersion: 1 },
      { id: 'cs3', sectionKey: 'quote', title: '费用', body: '旧费用', sortOrder: 2, contentVersion: 1 }
    ],
    images: [],
    order,
    ...overrides
  };
}

function fakeDb(item, options = {}) {
  const state = {
    item,
    audits: [],
    batches: options.batches || [],
    confirmations: 0
  };
  function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
  }
  const tx = {
    $queryRaw: async () => 1,
    publicCase: {
      async findFirst({ where }) {
        if (where.id !== state.item.id || where.storeId !== state.item.storeId) return null;
        return clone(state.item);
      },
      async update({ data }) {
        Object.assign(state.item, clone(data));
        return clone(state.item);
      }
    },
    caseSection: {
      async updateMany({ data }) {
        state.item.sections.forEach((section) => Object.assign(section, clone(data)));
        return { count: state.item.sections.length };
      },
      async upsert({ where, update, create }) {
        let section = state.item.sections.find((entry) => entry.sectionKey === where.caseId_sectionKey.sectionKey);
        if (section) Object.assign(section, clone(update));
        else {
          section = { id: `cs-${state.item.sections.length + 1}`, ...clone(create) };
          state.item.sections.push(section);
        }
        return clone(section);
      }
    },
    caseImage: {
      async updateMany({ data }) {
        state.item.images.forEach((image) => Object.assign(image, clone(data)));
        return { count: state.item.images.length };
      },
      async upsert({ where, update, create }) {
        let image = state.item.images.find((entry) => entry.sourcePhotoId === where.caseId_sourcePhotoId.sourcePhotoId);
        if (image) Object.assign(image, clone(update));
        else {
          image = { id: `ci-${state.item.images.length + 1}`, ...clone(create) };
          state.item.images.push(image);
        }
        return clone(image);
      }
    },
    caseReviewBatch: {
      async findFirst() {
        const sorted = state.batches.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        return clone(sorted[0] || null);
      }
    },
    store: {
      async findUnique() {
        return { certification: { status: options.certificationStatus || 'approved' } };
      }
    },
    auditTrail: {
      async create({ data }) {
        state.audits.push(clone(data));
        return clone(data);
      }
    }
  };
  const db = {
    ...tx,
    async $transaction(fn) {
      return fn(tx);
    }
  };
  return { db, state, service: createCaseService(db) };
}

function passedBatch(version = 1, extra = {}) {
  return {
    id: `rb-passed-v${version}`,
    caseId: 'c1',
    contentVersion: version,
    scope: 'all',
    status: 'passed',
    completedAt: new Date(),
    createdAt: new Date(),
    results: {
      items: [],
      text: {
        status: 'passed', passed: true, complete: true, semanticStatus: 'passed', issues: []
      },
      images: []
    },
    ...extra
  };
}

test('GEO 六条落地：标题带城市、故障描述转述、施工时长、FAQ 带依据、质量分可解释', () => {
  const order = sampleOrder();
  order.store = { name: '测试门店', city: '杭州', address: '某路 1 号', phone: '0571-00000000', openingHours: '9:00-18:00' };
  order.symptomCondition = '冷车起步时';
  order.intakeMileage = 86000;
  order.startedAt = new Date('2026-12-10T09:00:00Z');
  order.repairCompletedAt = new Date('2026-12-10T11:30:00Z');
  order.ownerRequest = '车主原话：刹车有声音，帮我看看';

  const content = caseGeneratedContent(order, {});
  assert.ok(content.title.length <= 60);
  assert.match(content.title, /测试品牌 测试车型/);
  assert.match(content.title, /杭州/);
  assert.doesNotMatch(content.title, /什么时候需要更换/);

  const intake = content.sections.find((section) => section.sectionKey === 'intake');
  assert.equal(intake.title, '故障描述');
  assert.match(intake.body, /现象：/);
  assert.match(intake.body, /出现条件：冷车起步时/);
  assert.match(intake.body, /接车里程：约 8\.6 万 km/);
  assert.doesNotMatch(intake.body, /车主原话/);

  const repair = content.sections.find((section) => section.sectionKey === 'repair');
  assert.match(repair.body, /施工时间：2026 年 12 月；工期：约 2\.5 小时/);

  const faq = content.sections.find((section) => section.sectionKey === 'faq');
  assert.equal(faq.title, '常见问法');
  const faqCount = (faq.body.match(/^问：/gm) || []).length;
  assert.ok(faqCount >= 3 && faqCount <= 6, `FAQ 条数 ${faqCount}`);
  assert.match(faq.body, /^依据：报价与确认$/m);
  assert.match(faq.body, /^依据：通用说明$/m);

  // 缺开工或完工时间时不编时长。
  const noTime = caseGeneratedContent(Object.assign({}, order, { startedAt: null }), {});
  assert.doesNotMatch(noTime.sections.find((section) => section.sectionKey === 'repair').body, /工期：/);

  const item = makeItem(order, {
    title: content.title,
    summary: content.summary,
    sections: content.sections.map((section, index) => ({
      id: `cs-${index}`, sectionKey: section.sectionKey, title: section.title, body: section.body,
      sortOrder: section.sortOrder, contentVersion: 1, source: 'generated'
    })),
    images: [
      { id: 'i1', sourcePhotoId: 'p1', publicKey: 'k1', excluded: false, sectionKey: 'finding' },
      { id: 'i2', sourcePhotoId: 'p2', publicKey: 'k2', excluded: false, sectionKey: 'repair' },
      { id: 'i3', sourcePhotoId: 'p4', publicKey: 'k3', excluded: false, sectionKey: 'delivery' }
    ],
    mileageKm: 86000,
    amountSummary: caseAmountSummary(order)
  });
  const view = toCaseView(item);
  assert.equal(view.serviceMonth, '2026 年 12 月');
  assert.equal(view.durationText, '约 2.5 小时');
  assert.equal(view.storeProfile.city, '杭州');
  assert.equal(view.geoQuality.max, 100);
  assert.ok(view.geoQuality.score > 0 && view.geoQuality.score <= 100);
  assert.ok(view.geoQuality.items.some((entry) => entry.key === 'duration' && entry.ok));
  assert.ok(view.geoQuality.items.every((entry) => typeof entry.fix === 'string' && entry.fix));
});

test('案例汇总覆盖全部已同意项目、异常和主报价+增项，排除暂缓/拒绝/未确认', () => {
  const order = sampleOrder();
  const amounts = caseAmountSummary(order);
  assert.equal(amounts.mainQuoteCents, 48000);
  assert.equal(amounts.supplementCents, 10000);
  assert.equal(amounts.totalCents, 58000);
  assert.equal(amounts.agreedItemCount, 3);
  assert.equal(amounts.excluded.defer, 1);
  assert.equal(amounts.excluded.reject, 2);

  const content = caseGeneratedContent(order);
  assert.equal(content.priceCents, 58000);
  assert.match(content.title, /前刹车片更换/);
  assert.match(content.title, /机油机滤保养/);
  assert.doesNotMatch(content.title, /暂缓|拒绝|未确认/);
  const finding = content.sections.find((section) => section.sectionKey === 'finding');
  assert.match(finding.body, /前刹车片/);
  assert.match(finding.body, /刹车油/);
  assert.match(finding.body, /轮胎/);
  assert.match(finding.title, /3 项/);
  const quote = content.sections.find((section) => section.sectionKey === 'quote');
  assert.match(quote.body, /前刹车片更换 180.00 元/);
  assert.match(quote.body, /刹车油更换（增项） 100.00 元/);
  assert.match(quote.body, /报价合计 580.00 元/);
  assert.doesNotMatch(quote.body, /999|888|360.00/);
  assert.match(quote.body, /机油机滤保养 300.00 元/);
  const faq = content.sections.find((section) => section.sectionKey === 'faq');
  assert.match(faq.body, /问：刹车片多久换一次/);
  assert.match(faq.body, /先看实际摩擦材料厚度|实际厚度/);
  assert.doesNotMatch(faq.body, /这次维修具体做了哪些项目/);
  assert.match(content.sections.find((section) => section.sectionKey === 'delivery').body, /质保：没有登记/);
});

test('灯光异常可归入问题指南并生成4条相关问答，标题不重复项目', () => {
  const order = sampleOrder();
  order.vehicle = { brand: '大众', model: '朗逸' };
  order.inspectionItems = [{ id: 'light-1', name: '远近光', bodyPart: '左前大灯', result: 'abnormal', note: '近光亮度不足，灯罩轻微发黄' }];
  order.quotes = [quote('q-light', 'main', 'confirmed', [line('l-light', '左前大灯检查与近光灯泡更换', 18000)])];
  order.repairWorks = [{ name: '左前大灯检查与近光灯泡更换', note: '更换近光灯泡并复测远近光', completedAt: new Date() }];
  const content = caseGeneratedContent(order);
  assert.equal(content.questionSlug, 'headlight-dimness');
  assert.match(content.title, /大众 朗逸 左前大灯检查与近光灯泡更换/);
  assert.doesNotMatch(content.title, /汽车大灯亮度不足/);
  assert.equal((content.title.match(/左前大灯检查与近光灯泡更换/g) || []).length, 1);
  const faq = content.sections.find((section) => section.sectionKey === 'faq').body;
  assert.match(faq, /大灯亮度不足一定是灯泡坏了吗/);
  assert.match(faq, /灯罩发黄会影响灯光亮度吗/);
  assert.match(faq, /合计 180.00 元/);
  assert.doesNotMatch(faq, /这次维修具体做了哪些项目/);
});

test('公开案例不再自动汇总车主 AI 问答进「车主关心的问题」，防止隐私外泄与 AI 误判外溢', () => {
  const plain = caseGeneratedContent(sampleOrder());
  assert.equal(plain.sections.length, 6, '没有手工问答段时不新增空章节');
  assert.equal(plain.sections.some((section) => section.sectionKey === 'ownerqa'), false);
  assert.equal(plain.sections.find((section) => section.sectionKey === 'faq').sortOrder, 5);

  const order = sampleOrder();
  order.ownerName = '张三';
  order.ownerPhone = '13800000000';
  order.vehicle = { ...order.vehicle, vin: 'LSVAA4180C2123456' };
  order.ownerQuestions = [
    {
      id: 'q2', status: 'answered',
      question: '检测结果和报价对得上吗？',
      answer: '报价存在不合理项（误判示例），联系电话13800000000。',
      askedAt: new Date('2026-12-20T00:01:00Z')
    },
    {
      id: 'q4', status: 'answered_by_staff',
      question: '施工合不合理？',
      answer: '已按确认报价更换前刹车片并完成路试。',
      askedAt: new Date('2026-12-20T00:03:00Z')
    }
  ];
  const content = caseGeneratedContent(order);
  assert.equal(content.sections.some((section) => section.sectionKey === 'ownerqa'), false, 'AI 问答与答复记录均不再自动生成 ownerqa');
  const faq = content.sections.find((section) => section.sectionKey === 'faq');
  assert.equal(faq.sortOrder, 5);
  assert.doesNotMatch(JSON.stringify(content.sections), /13800000000|报价存在不合理项/);
});

test('已保存的旧稿不因问题库升级被静默改写；早期自动草稿仍可刷新汇总', async () => {
  const order = sampleOrder();
  const saved = makeItem(order, {
    title: '店员确认过的标题', summaryVersion: 4, contentEdited: true,
    questionSlug: 'manual-slug', questionTitle: '人工归类',
    sections: [
      ...makeItem(order).sections,
      { id: 'cs-faq-manual', sectionKey: 'faq', title: '常见问题', body: '问：门店保留问题\n答：人工答案', sortOrder: 5, source: 'manual' }
    ]
  });
  const savedService = fakeDb(saved);
  const kept = await savedService.service.getCase('c1', 's1');
  assert.equal(kept.title, '店员确认过的标题');
  assert.equal(kept.questionSlug, 'manual-slug');
  assert.match(kept.sections.find((section) => section.key === 'faq').body, /门店保留问题/);

  const early = makeItem(order, { summaryVersion: 0, contentEdited: false });
  const earlyService = fakeDb(early);
  const refreshed = await earlyService.service.getCase('c1', 's1');
  assert.match(refreshed.title, /前刹车片更换/);
  assert.match(refreshed.sections.find((section) => section.key === 'faq').body, /刹车片多久换一次/);
});

test('公开案例以已确认报价和项目复验为准，不再生成处理依据段落或缺口提示', () => {
  const order = sampleOrder();
  order.repairWorks = [{
    name: '前刹车片更换', note: '更换后制动恢复', completedAt: new Date(),
    actionBasis: 'replaced_recovered', oldPartsStatus: 'take'
  }];
  order.qualityNote = '制动复测正常';
  order.roadTestResult = '路试制动正常，无异响';
  order.qualityChecks = {
    projectResults: [{ quoteLineId: 'l1', name: '前刹车片更换', result: 'passed', note: '制动与紧固正常' }]
  };
  const content = caseGeneratedContent(order, {});
  const delivery = content.sections.find((section) => section.sectionKey === 'delivery').body;
  assert.doesNotMatch(delivery, /处理依据/);
  assert.match(delivery, /前刹车片更换：竣工检验通过；记录：制动与紧固正常/);
  assert.match(delivery, /路试：路试制动正常，无异响/);
  assert.match(delivery, /旧件去向/);
  assert.ok(!content.completenessTips.some((tip) => /处理依据/.test(tip)));

  order.repairWorks[0].actionBasis = '';
  const legacy = caseGeneratedContent(order, {});
  const legacyDelivery = legacy.sections.find((section) => section.sectionKey === 'delivery').body;
  assert.doesNotMatch(legacyDelivery, /处理依据|未单独记录故障件鉴定或更换原因/);
});

test('自动施工汇总在案例中明确标注，不伪写成店员逐字填写', () => {
  const order = sampleOrder();
  order.repairWorks = [{
    name: '前刹车片更换',
    note: '已按确认项目完成：前刹车片更换',
    completedAt: new Date(),
    actionBasis: 'confirmed_fault',
    oldPartsStatus: 'not_applicable'
  }];
  const content = caseGeneratedContent(order, {});
  const repair = content.sections.find((section) => section.sectionKey === 'repair').body;
  const delivery = content.sections.find((section) => section.sectionKey === 'delivery').body;
  assert.match(repair, /前刹车片更换：已按确认项目完成：前刹车片更换（自动汇总）/);
  assert.match(delivery, /前刹车片更换旧件去向：无旧件 \/ 不适用/);
});

test('编辑保存标题、正文和图片后版本递增，旧检测与公开确认失效；发布态只读', async () => {
  const order = sampleOrder();
  const item = makeItem(order, {
    title: '正确标题',
    publishConfirmedAt: new Date(),
    confirmedContentVersion: 1,
    reviewStatus: 'passed'
  });
  const { service, state } = fakeDb(item, { batches: [passedBatch()] });
  const view = await service.edit('c1', auth, {
    expectedVersion: 1,
    title: '修订后的案例',
    sections: { finding: { body: '两处异常均已核对' } },
    images: [{ sourcePhotoId: 'p1' }, { sourcePhotoId: 'p2', excluded: true }]
  });
  assert.equal(view.title, '修订后的案例');
  assert.equal(view.contentVersion, 2);
  assert.equal(view.reviewStatus, 'stale');
  assert.equal(view.latestReviewBatchId, '');
  assert.equal(view.publishConfirmed, false);
  assert.equal(view.images.length, 2);
  assert.equal(view.images[0].contentVersion, 2);
  assert.equal(state.item.privacyPassed, false);
  assert.equal(state.audits.filter((entry) => entry.action === 'case.updated').length, 1);

  await assert.rejects(
    service.edit('c1', auth, { expectedVersion: 1, title: '旧版本覆盖' }),
    (error) => error.status === 409 && error.code === 'CASE_VERSION_CONFLICT'
  );

  state.item.status = 'published';
  await assert.rejects(
    service.edit('c1', auth, { expectedVersion: 2, title: '发布后改写' }),
    (error) => error.status === 409 && error.code === 'CASE_PUBLISHED_READ_ONLY'
  );
});

test('跨单、接车、交车、合格证照片不能进入公开图片集', async () => {
  const order = sampleOrder();
  const { service } = fakeDb(makeItem(order));
  for (const photoId of ['p3', 'p4', 'p5', 'photo-other-order']) {
    await assert.rejects(
      service.edit('c1', auth, { expectedVersion: 1, images: [{ sourcePhotoId: photoId }] }),
      (error) => error.status === 400
    );
  }
});

test('旧草稿视图默认未检测：发布仍需先保存，再确认当前版本', async () => {
  const order = sampleOrder();
  const legacy = makeItem(order, {
    title: '旧草稿',
    priceCents: 1,
    summaryVersion: 0,
    privacyPassed: true
  });
  const { service, db, state } = fakeDb(legacy);
  const view = await service.getCase('c1', 's1');
  assert.equal(view.reviewStatus, 'unreviewed');
  assert.equal(view.privacyPassed, false);
  assert.equal(view.amounts.totalCents, 58000);
  assert.match(view.sections.find((section) => section.key === 'finding').body, /轮胎/);
  assert.equal(state.item.priceCents, 1, '只读详情不隐式写库');

  await assert.rejects(
    service.publish('c1', auth, { expectedVersion: 1 }),
    (error) => error.status === 409 && error.code === 'CASE_SUMMARY_REFRESH_REQUIRED'
  );
  assert.equal(state.item.status, 'draft');
  assert.equal(state.audits.length, 0);
  assert.ok(db);

  await service.edit('c1', auth, { expectedVersion: 1, title: '保存后的案例' });
  assert.equal(state.item.summaryVersion, CASE_SUMMARY_VERSION);
  assert.equal(state.item.contentVersion, 2);
  await assert.rejects(
    service.publish('c1', auth, { expectedVersion: 2 }),
    (error) => error.status === 409 && error.code === 'CASE_PUBLISH_CONFIRMATION_REQUIRED'
  );
  const published = await service.publish('c1', auth, { expectedVersion: 2, confirmed: true });
  assert.equal(published.status, 'published');
});

test('确认绑定版本；缺公开副本阻止发布，打码与质量分、旧批次不再拦发布', async () => {
  const order = sampleOrder();
  const base = () => makeItem(order, {
    title: '可发布案例', reviewStatus: 'passed', latestReviewBatchId: 'rb-passed-v1'
  });

  const confirmed = fakeDb(base(), { batches: [passedBatch()] });
  await confirmed.service.confirmPublication('c1', auth, { expectedVersion: 1 });
  assert.equal(confirmed.state.item.confirmedContentVersion, 1);
  await confirmed.service.confirmPublication('c1', auth, { expectedVersion: 1 });
  assert.equal(confirmed.state.audits.filter((entry) => entry.action === 'case.publish_confirmed').length, 1);
  await confirmed.service.edit('c1', auth, { expectedVersion: 1, symptom: '新的故障描述' });
  await assert.rejects(
    confirmed.service.publish('c1', auth, { expectedVersion: 2 }),
    (error) => error.code === 'CASE_PUBLISH_CONFIRMATION_REQUIRED'
  );

  // 检测批次与质量分不再作为发布门槛：过期批次、低分案例都能直接发布。
  const staleBatch = fakeDb(base(), { batches: [passedBatch(1)] });
  staleBatch.state.item.contentVersion = 2;
  staleBatch.state.item.qualityScore = 10;
  staleBatch.state.item.confirmedContentVersion = 2;
  staleBatch.state.item.publishConfirmedAt = new Date();
  const published = await staleBatch.service.publish('c1', auth, { expectedVersion: 2 });
  assert.equal(published.status, 'published');

  const noImageCopy = fakeDb(base());
  noImageCopy.state.item.confirmedContentVersion = 1;
  noImageCopy.state.item.publishConfirmedAt = new Date();
  noImageCopy.state.item.images = [{
    id: 'ci1', sourcePhotoId: 'p1', excluded: false, contentVersion: 1, publicKey: null
  }];
  await assert.rejects(
    noImageCopy.service.publish('c1', auth, {}),
    (error) => error.code === 'CASE_PUBLIC_IMAGE_NOT_READY'
  );

  const needsMask = fakeDb(base());
  needsMask.state.item.confirmedContentVersion = 1;
  needsMask.state.item.publishConfirmedAt = new Date();
  needsMask.state.item.images = [{
    id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: true,
    contentVersion: 1, publicKey: 'public-cases/s1/c1/ci1.jpg'
  }];
  // 未打码只提醒不硬拦：车牌能自动打，人脸/单据没法自动框，由店员确认后自行发布。
  const publishedWithMask = await needsMask.service.publish('c1', auth, {});
  assert.equal(publishedWithMask.status, 'published');
});

test('未打码图片也能发布，打码不再是硬门槛', async () => {
  const order = sampleOrder();
  const item = makeItem(order, { latestReviewBatchId: 'rb-project-risk' });
  const { service, state } = fakeDb(item, { batches: [] });
  state.item.confirmedContentVersion = 1;
  state.item.publishConfirmedAt = new Date();
  state.item.images = [{
    id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: true,
    contentVersion: 1, publicKey: 'public-cases/s1/c1/ci1.jpg'
  }];
  const published = await service.publish('c1', auth, {});
  assert.equal(published.status, 'published');
});

test('发布、重复发布、撤回和重复撤回保持幂等且审计不重复', async () => {
  const order = sampleOrder();
  const item = makeItem(order, { title: '可发布案例', latestReviewBatchId: 'rb-passed-v1' });
  const { service, state } = fakeDb(item, { batches: [passedBatch()] });
  const payload = { expectedVersion: 1, confirmed: true };
  const published = await service.publish('c1', auth, payload);
  assert.equal(published.status, 'published');
  assert.equal(published.publishedContentVersion, 1);
  assert.equal(state.item.publishedAt instanceof Date, true);
  assert.equal(state.item.publishConfirmedByName, '测试顾问');

  await service.publish('c1', auth, payload);
  assert.equal(state.audits.filter((entry) => entry.action === 'case.published').length, 1);
  assert.equal(state.audits.filter((entry) => entry.action === 'case.publish_confirmed').length, 1);

  const withdrawn = await service.withdraw('c1', auth, { expectedVersion: 1 });
  assert.equal(withdrawn.status, 'withdrawn');
  assert.equal(withdrawn.displayStatus, 'withdrawn');
  assert.ok(withdrawn.offlineAt);
  await service.withdraw('c1', auth, { expectedVersion: 1 });
  assert.equal(state.audits.filter((entry) => entry.action === 'case.withdrawn').length, 1);

  await assert.rejects(
    service.edit('c1', auth, { expectedVersion: 99, title: '版本不匹配' }),
    (error) => error.code === 'CASE_VERSION_CONFLICT'
  );
});

test('发布前提示只补充信息缺口，不改变金额，也不作为发布阻断条件', async () => {
  const order = sampleOrder();
  order.quotes[0].lines[0].partsFeeCents = 8000;
  order.quotes[0].lines[0].laborFeeCents = 10000;
  order.quotes[0].lines[0].otherFeeCents = 0;
  order.quotes[0].lines[0].feeSplitNote = '刹车片与工时分别列示';
  order.quotes[0].lines[0].warranty = '3个月 / 5000公里';
  const generated = caseGeneratedContent(order);
  const firstProject = generated.amountSummary.projects.find((project) => project.name === '前刹车片更换');
  assert.deepEqual(firstProject.feeSplit, {
    partsFeeCents: 8000,
    laborFeeCents: 10000,
    otherFeeCents: 0,
    note: '刹车片与工时分别列示'
  });
  assert.equal(firstProject.warranty, '3个月 / 5000公里');
  assert.match(generated.sections.find((section) => section.sectionKey === 'delivery').body, /前刹车片更换：3个月 \/ 5000公里/);
  assert.match(generated.completenessTips.join('\n'), /部分维修项目为打包价/);
  assert.doesNotMatch(generated.completenessTips.join('\n'), /未登记项目质保/);
  assert.equal(generated.amountSummary.totalCents, 58000, '费用拆分不改变已确认项目总价');

  const simple = caseGeneratedContent(sampleOrder());
  assert.match(simple.completenessTips.join('\n'), /简单工单可保持现状/);
  const view = toCaseView(makeItem(order, { completenessTips: generated.completenessTips }));
  assert.deepEqual(view.completenessTips, generated.completenessTips);
  const { service } = fakeDb(makeItem(order, { summaryVersion: 4, contentEdited: true }));
  const live = await service.getCase('c1', auth.storeId);
  assert.match(live.completenessTips.join('\n'), /部分维修项目为打包价/);
  assert.deepEqual(toCaseView(makeItem(order, {
    status: 'published', completenessTips: generated.completenessTips
  })).completenessTips, []);
});

test('商家案例视图统一状态并保留兼容字段', () => {
  const base = makeItem(sampleOrder(), { reviewStatus: 'failed', privacyBlockReasons: ['图片有车牌'] });
  const view = toCaseView(base);
  assert.equal(view.status, 'draft');
  assert.equal(view.displayStatus, 'review_failed');
  assert.equal(view.reviewStatusText, '检测未通过');
  assert.equal(view.qualityThreshold, 70);
  assert.equal(view.publishConfirmed, false);
  assert.ok(Array.isArray(view.images));
  assert.ok(Array.isArray(view.sections));
});

test('重新生成汇总只覆盖自动段落，人工段落保留；顶部字段只在 fields=true 时覆盖', async () => {
  const order = sampleOrder();
  const item = makeItem(order, {
    title: '手写标题',
    summary: '手写结论',
    contentEdited: true,
    summaryVersion: 6,
    reviewStatus: 'passed',
    latestReviewBatchId: 'rb-passed-v1',
    publishConfirmedAt: new Date(),
    confirmedContentVersion: 1,
    sections: [
      { id: 'cs1', sectionKey: 'finding', title: '检测发现', body: '旧发现文案', sortOrder: 1, contentVersion: 1, source: 'generated' },
      { id: 'cs2', sectionKey: 'repair', title: '施工过程', body: '店员手写的施工记录', sortOrder: 3, contentVersion: 1, source: 'manual' },
      { id: 'cs3', sectionKey: 'quote', title: '项目与费用', body: '旧费用文案', sortOrder: 2, contentVersion: 1, source: 'generated' }
    ]
  });
  const { service, state } = fakeDb(item);

  const view = await service.regenerateSummary('c1', auth, { expectedVersion: 1 });
  assert.equal(state.item.contentVersion, 2);
  assert.equal(state.item.summaryVersion, CASE_SUMMARY_VERSION);
  assert.equal(state.item.reviewStatus, 'stale');
  assert.equal(state.item.latestReviewBatchId, null);
  assert.equal(state.item.publishConfirmedAt, null);
  assert.equal(state.item.confirmedContentVersion, null);
  assert.equal(state.item.title, '手写标题', 'fields 未开启时不动顶部字段');
  assert.equal(state.item.summary, '手写结论');
  const finding = state.item.sections.find((section) => section.sectionKey === 'finding');
  const repair = state.item.sections.find((section) => section.sectionKey === 'repair');
  const quote = state.item.sections.find((section) => section.sectionKey === 'quote');
  assert.match(finding.body, /检查了 \d+ 项/);
  assert.equal(repair.body, '店员手写的施工记录', '人工段落不被覆盖');
  assert.equal(repair.source, 'manual');
  assert.match(quote.body, /报价合计 580\.00 元/);
  assert.ok(view.sections.some((section) => section.key === 'delivery'), '缺失的自动段落会补建');
  assert.equal(state.item.priceCents, 58000, '金额按工单事实刷新');
  assert.ok(state.audits.some((entry) => entry.action === 'case.regenerated'));

  const withFields = fakeDb(makeItem(order, {
    title: '手写标题', summary: '手写结论', contentEdited: true, summaryVersion: 6,
    sections: [{ id: 'cs1', sectionKey: 'finding', title: '检测发现', body: '旧发现文案', sortOrder: 1, contentVersion: 1, source: 'generated' }]
  }));
  await withFields.service.regenerateSummary('c1', auth, { expectedVersion: 1, fields: true });
  assert.match(withFields.state.item.title, /前刹车片更换/);
  assert.doesNotMatch(withFields.state.item.title, /什么时候需要更换/);
  assert.doesNotMatch(withFields.state.item.summary, /车主确认|车主已同意/);

  const published = fakeDb(makeItem(order, { status: 'published' }));
  await assert.rejects(
    published.service.regenerateSummary('c1', auth, { expectedVersion: 1 }),
    (error) => error.status === 409 && error.code === 'CASE_PUBLISHED_READ_ONLY'
  );
});

test('案例编辑/确认/发布/撤回路由对无发布权限角色 403，员工与老板可进入；无需数据库', async (t) => {
  const original = {
    edit: caseService.edit,
    confirmPublication: caseService.confirmPublication,
    publish: caseService.publish,
    withdraw: caseService.withdraw
  };
  const calls = [];
  for (const name of Object.keys(original)) {
    caseService[name] = async (id, requestAuth, payload) => {
      calls.push({ name, id, roles: requestAuth.roles, payload });
      return { id, operation: name };
    };
  }
  t.after(() => Object.assign(caseService, original));

  const app = express();
  app.use(express.json());
  app.use('/api/v1/merchant', (req, res, next) => {
    req.requestId = 'case-test';
    req.auth = {
      storeId: 's1',
      employeeId: req.headers['x-test-employee'] || 'e1',
      actorName: '路由测试',
      roles: req.headers['x-test-role'] || 'staff'
    };
    next();
  }, merchantRouter);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/merchant`;

  async function request(method, path, role = 'staff', body = {}) {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-test-role': role,
        'x-test-employee': role === 'unknown' ? 'unknown1' : 'staff1'
      },
      body: method === 'GET' ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }

  const routes = [
    ['PATCH', '/cases/c1', 'edit'],
    ['PUT', '/cases/c1', 'edit'],
    ['POST', '/cases/c1/confirm', 'confirmPublication'],
    ['POST', '/cases/c1/publish', 'publish'],
    ['POST', '/cases/c1/withdraw', 'withdraw']
  ];
  for (const [method, path] of routes) {
    const denied = await request(method, path, 'unknown', { expectedVersion: 1 });
    assert.equal(denied.status, 403, `${method} ${path}: ${JSON.stringify(denied.body)}`);
    const allowed = await request(method, path, 'staff', { expectedVersion: 1 });
    assert.equal(allowed.status, 200, `${method} ${path}: ${JSON.stringify(allowed.body)}`);
  }
  assert.deepEqual(calls.map((entry) => entry.name), [
    'edit', 'edit', 'confirmPublication', 'publish', 'withdraw'
  ]);
  assert.ok(calls.every((entry) => entry.id === 'c1'));
});

test('施工时间与耗时：门店可以改，传空串恢复系统值；格式不对或晚于当前月会被拦下', async () => {
  const order = sampleOrder();
  order.startedAt = new Date('2026-12-10T09:00:00Z');
  order.repairCompletedAt = new Date('2026-12-10T11:30:00Z');
  const item = makeItem(order, {
    title: '时间可改案例',
    templateVersion: 2,
    caseFacts: { serviceMonth: '2026 年 12 月', duration: '约 2.5 小时' },
    sections: [{ id: 'cs-body', sectionKey: 'body', title: '维修记录', body: '「施工过程」\n1. 前刹车片更换', sortOrder: 0, contentVersion: 1 }]
  });
  const { service, state } = fakeDb(item);
  const before = await service.getCase('c1', 's1');
  assert.equal(before.serviceMonth, '2026 年 12 月', '不填时按工单时间戳算');
  assert.equal(before.durationText, '约 2.5 小时');
  assert.equal(before.serviceMonthOverridden, false);

  const edited = await service.edit('c1', auth, {
    expectedVersion: before.contentVersion,
    serviceMonth: '2026 年 3 月',
    durationText: '约 1 天'
  });
  assert.equal(edited.serviceMonth, '2026 年 3 月');
  assert.equal(edited.durationText, '约 1 天');
  assert.equal(edited.serviceMonthOverridden, true);
  assert.equal(edited.durationOverridden, true);
  assert.equal(edited.serviceMonthSystem, '2026 年 12 月', '系统值仍保留，方便恢复');
  assert.equal(edited.durationSystem, '约 2.5 小时');

  const reset = await service.edit('c1', auth, {
    expectedVersion: edited.contentVersion,
    serviceMonth: '',
    durationText: ''
  });
  assert.equal(reset.serviceMonth, '2026 年 12 月');
  assert.equal(reset.durationText, '约 2.5 小时');
  assert.equal(reset.serviceMonthOverridden, false);
  assert.equal(reset.durationOverridden, false);
  assert.equal(state.item.serviceMonthOverride, null);

  for (const bad of ['2026-03', '2026 年 13 月', '2999 年 1 月', '三月']) {
    await assert.rejects(
      service.edit('c1', auth, { expectedVersion: reset.contentVersion, serviceMonth: bad }),
      (error) => error.status === 400
    );
  }
  await assert.rejects(
    service.edit('c1', auth, { expectedVersion: reset.contentVersion, durationText: '一'.repeat(21) }),
    (error) => error.status === 400
  );
});
