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
  assert.match(quote.body, /主报价 480.00 元/);
  assert.match(quote.body, /增项 100.00 元/);
  assert.match(quote.body, /合计 580.00 元/);
  assert.doesNotMatch(quote.body, /999|888|360.00/);
  assert.match(quote.body, /机油机滤保养 300.00 元/);
  const faq = content.sections.find((section) => section.sectionKey === 'faq');
  assert.match(faq.body, /问：刹车片多久换一次/);
  assert.match(faq.body, /先看实际摩擦材料厚度|实际厚度/);
  assert.doesNotMatch(faq.body, /这次维修具体做了哪些项目/);
  assert.match(content.sections.find((section) => section.sectionKey === 'delivery').body, /未登记统一质保期限/);
});

test('灯光异常可归入问题指南并生成4条相关问答，标题不重复项目', () => {
  const order = sampleOrder();
  order.vehicle = { brand: '大众', model: '朗逸' };
  order.inspectionItems = [{ id: 'light-1', name: '远近光', bodyPart: '左前大灯', result: 'abnormal', note: '近光亮度不足，灯罩轻微发黄' }];
  order.quotes = [quote('q-light', 'main', 'confirmed', [line('l-light', '左前大灯检查与近光灯泡更换', 18000)])];
  order.repairWorks = [{ name: '左前大灯检查与近光灯泡更换', note: '更换近光灯泡并复测远近光', completedAt: new Date() }];
  const content = caseGeneratedContent(order);
  assert.equal(content.questionSlug, 'headlight-dimness');
  assert.match(content.title, /大众 朗逸：汽车大灯亮度不足/);
  assert.equal((content.title.match(/左前大灯检查与近光灯泡更换/g) || []).length, 1);
  const faq = content.sections.find((section) => section.sectionKey === 'faq').body;
  assert.match(faq, /大灯亮度不足一定是灯泡坏了吗/);
  assert.match(faq, /灯罩发黄会影响灯光亮度吗/);
  assert.match(faq, /合计 180.00 元/);
  assert.doesNotMatch(faq, /这次维修具体做了哪些项目/);
});

test('公开案例汇总车主关心的问题：仅已答复、去重留最新、上限6条并脱敏隐私', () => {
  const plain = caseGeneratedContent(sampleOrder());
  assert.equal(plain.sections.length, 6, '没有问答时不新增空章节');
  assert.equal(plain.sections.some((section) => section.sectionKey === 'ownerqa'), false);
  assert.equal(plain.sections.find((section) => section.sectionKey === 'faq').sortOrder, 5);

  const order = sampleOrder();
  order.ownerName = '张三';
  order.ownerPhone = '13800000000';
  order.vehicle = { ...order.vehicle, vin: 'LSVAA4180C2123456' };
  const minute = (day, value) => new Date(Date.UTC(2026, 11, day, 0, value));
  order.ownerQuestions = [
    {
      id: 'q-pending',
      status: 'pending_staff',
      question: '什么时候能取车？',
      answer: '已转交门店；店员答复后会在这里显示。',
      askedAt: minute(19, 0)
    },
    {
      id: 'q1', status: 'answered',
      question: '最早的问题会超过上限吗？', answer: '最早一条应被上限截掉',
      askedAt: minute(20, 0)
    },
    {
      id: 'q2', status: 'answered',
      question: '检测结果和报价对得上吗？',
      answer: '前刹车片更换对应右前轮厚度不足；我的电话13800000000，车牌浙A12345，车架号LSVAA4180C2123456，2026-12-20 10:30 可交车。',
      askedAt: minute(20, 1)
    },
    {
      id: 'q3', status: 'answered',
      question: '施工合不合理？',
      answer: '旧答复：施工内容待确认。',
      askedAt: minute(20, 2)
    },
    {
      id: 'q4', status: 'answered_by_staff',
      question: '施工合不合理？',
      answer: '已按确认报价更换前刹车片并完成路试，联系张三，2026-12-21 复检，陈女士可随时联系。',
      askedAt: minute(20, 3)
    },
    {
      id: 'q5', status: 'answered',
      question: '项目质保怎么约定？', answer: '配件质保 12 个月。',
      askedAt: minute(20, 4)
    },
    {
      id: 'q6', status: 'answered',
      question: '交车时要核对什么？', answer: '核对旧件与随车物品。',
      askedAt: minute(20, 5)
    },
    {
      id: 'q7', status: 'answered',
      question: '检验结果正常吗？', answer: '检验记录显示正常。',
      askedAt: minute(20, 6)
    },
    {
      id: 'q8', status: 'answered',
      question: '实际施工和确认报价一致吗？', answer: '本单记录显示一致。',
      askedAt: minute(20, 7)
    }
  ];
  const content = caseGeneratedContent(order);
  const ownerqa = content.sections.find((section) => section.sectionKey === 'ownerqa');
  assert.ok(ownerqa, '有已答复问答时应生成车主关心的问题');
  assert.equal(ownerqa.title, '车主关心的问题');
  assert.equal(ownerqa.sortOrder, 5);
  const faq = content.sections.find((section) => section.sectionKey === 'faq');
  assert.equal(faq.sortOrder, 6);

  const blocks = ownerqa.body.split('\n\n');
  assert.equal(blocks.length, 6, '最多保留最近 6 条');
  assert.match(blocks[0], /^问：检测结果和报价对得上吗？\n答：/);
  assert.match(blocks[1], /^问：施工合不合理？\n答：已按确认报价更换前刹车片并完成路试/);
  assert.match(blocks[5], /^问：实际施工和确认报价一致吗？\n答：本单记录显示一致。$/);
  assert.doesNotMatch(ownerqa.body, /最早的问题会超过上限|最早一条应被上限截掉/);
  assert.doesNotMatch(ownerqa.body, /旧答复：施工内容待确认/);
  assert.doesNotMatch(ownerqa.body, /什么时候能取车|已转交门店/);

  assert.doesNotMatch(ownerqa.body, /13800000000|浙A12345|LSVAA4180C2123456|张三|陈女士|2026-12-20|2026-12-21|10:30/);
  assert.match(ownerqa.body, /\[联系方式已隐藏\]/);
  assert.match(ownerqa.body, /\[车牌已隐藏\]/);
  assert.match(ownerqa.body, /\[VIN已隐藏\]/);
  assert.match(ownerqa.body, /\[具体时间已隐藏\]/);
  assert.match(ownerqa.body, /\[具体日期已隐藏\]/);
  assert.match(ownerqa.body, /联系车主/);
  assert.match(ownerqa.body, /车主可随时联系/);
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
  assert.match(refreshed.title, /刹车片什么时候需要更换/);
  assert.match(refreshed.sections.find((section) => section.key === 'faq').body, /刹车片多久换一次/);
});

test('公开案例区分处理依据、项目复验和历史缺失，不把恢复写成确诊', () => {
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
  assert.match(delivery, /处理后恢复，未单独鉴定故障件/);
  assert.match(delivery, /前刹车片更换：检验正常；制动与紧固正常/);
  assert.match(delivery, /路试记录：路试制动正常，无异响/);
  assert.match(delivery, /旧件去向/);

  order.repairWorks[0].actionBasis = '';
  const legacy = caseGeneratedContent(order, {});
  const legacyDelivery = legacy.sections.find((section) => section.sectionKey === 'delivery').body;
  assert.match(legacyDelivery, /未单独记录故障件鉴定或更换原因/);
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
  assert.match(repair, /前刹车片更换：已按确认项目完成：前刹车片更换（按已确认项目自动汇总）/);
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

test('旧草稿视图默认未检测，旧 privacyPassed=true 也不能绕过发布闸门', async () => {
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
    (error) => error.status === 409 && error.code === 'CASE_REVIEW_REQUIRED'
  );
});

test('确认绑定版本；旧批次、旧确认、缺失公开副本和低质量分均阻止发布', async () => {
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
    (error) => error.code === 'CASE_REVIEW_REQUIRED'
  );

  const staleBatch = fakeDb(base(), { batches: [passedBatch(1)] });
  staleBatch.state.item.contentVersion = 2;
  staleBatch.state.item.confirmedContentVersion = 2;
  staleBatch.state.item.publishConfirmedAt = new Date();
  await assert.rejects(
    staleBatch.service.publish('c1', auth, { expectedVersion: 2 }),
    (error) => error.code === 'CASE_REVIEW_REQUIRED'
  );

  const pendingBatch = fakeDb(base(), { batches: [passedBatch(1, { status: 'failed', completedAt: new Date() })] });
  pendingBatch.state.item.confirmedContentVersion = 1;
  pendingBatch.state.item.publishConfirmedAt = new Date();
  await assert.rejects(pendingBatch.service.publish('c1', auth, {}), /检测|通过/);

  const noImageCopy = fakeDb(base(), {
    batches: [passedBatch()],
    item: undefined
  });
  noImageCopy.state.item.confirmedContentVersion = 1;
  noImageCopy.state.item.publishConfirmedAt = new Date();
  noImageCopy.state.item.images = [{
    id: 'ci1', sourcePhotoId: 'p1', excluded: false, contentVersion: 1, publicKey: null
  }];
  await assert.rejects(
    noImageCopy.service.publish('c1', auth, {}),
    (error) => ['CASE_PUBLIC_IMAGE_NOT_READY', 'CASE_REVIEW_REQUIRED'].includes(error.code)
  );

  const lowQuality = fakeDb(makeItem(order, {
    qualityScore: 60,
    confirmedContentVersion: 1,
    publishConfirmedAt: new Date()
  }), { batches: [passedBatch()] });
  await assert.rejects(
    lowQuality.service.publish('c1', auth, {}),
    (error) => error.code === 'CASE_QUALITY_NOT_PASSED'
  );
});

test('项目名语义风险进入最新批次后，确认和发布均被拒绝', async () => {
  const order = sampleOrder();
  const item = makeItem(order, { latestReviewBatchId: 'rb-project-risk' });
  const batch = passedBatch(1, {
    id: 'rb-project-risk',
    results: {
      items: [{
        type: 'text', status: 'risk', code: 'PERSONAL_IDENTIFICATION',
        fieldKey: 'fields.amounts.projects.0.name', reason: '项目名包含个人指向'
      }],
      text: { status: 'risk', passed: false, complete: true, semanticStatus: 'risk', issues: [] },
      images: []
    }
  });
  const { service } = fakeDb(item, { batches: [batch] });
  await assert.rejects(
    service.confirmPublication('c1', auth, { expectedVersion: 1 }),
    (error) => error.code === 'CASE_REVIEW_REQUIRED'
  );
  await assert.rejects(
    service.publish('c1', auth, { expectedVersion: 1, confirmed: true }),
    (error) => error.code === 'CASE_REVIEW_REQUIRED'
  );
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
