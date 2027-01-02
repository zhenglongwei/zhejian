'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('../src/app');
const publicCases = require('../src/services/public-case-service');
const {
  createPublicCaseService,
  buildPublicCaseView,
  projectPublicCase,
  normalizePublicImageKey,
  publicDate
} = publicCases;

const PUBLISHED_AT = '2026-12-12T08:30:00.000Z';
const SENSITIVE = {
  ownerName: '车主张三',
  ownerPhone: '13800138000',
  plateNumber: '浙A12345',
  vin: 'LSVAA4180C2123456',
  address: '浙江省杭州市临平区幸福街道88号2幢301室',
  repairDate: '2026-12-01',
  internalNote: '内部备注：车主对价格不满，成本需要保密',
  costCents: 12345,
  employeeName: '李顾问',
  originalKey: 'merchant-photos/s1/intake/original.jpg',
  reviewDetail: '检测细节：证件区域置信度 0.91'
};

function makeCase(overrides = {}) {
  return {
    id: 'c1',
    orderId: 'o1',
    storeId: 's1',
    title: '测试车型：前刹车片更换',
    vehicle: '测试品牌 测试车型',
    symptom: '刹车时有异响',
    solution: '检查并更换前刹车片',
    priceCents: 58000,
    priceNote: '仅汇总本单已确认项目，不作为通用报价。',
    status: 'published',
    contentVersion: 3,
    publishedContentVersion: 3,
    publishedAt: new Date(PUBLISHED_AT),
    offlineAt: null,
    qualityScore: 92,
    privacyPassed: true,
    privacyBlockReasons: [],
    reviewStatus: 'passed',
    latestReviewBatchId: 'rb-internal-1',
    reviewedAt: new Date('2026-12-12T07:00:00Z'),
    lastEditedByName: SENSITIVE.employeeName,
    publishedByName: SENSITIVE.employeeName,
    publishConfirmedByName: SENSITIVE.employeeName,
    withdrawnByName: SENSITIVE.employeeName,
    mainQuoteCents: 48000,
    supplementCents: 10000,
    agreedItemCount: 3,
    amountSummary: {
      mainQuoteCents: 48000,
      supplementCents: 10000,
      totalCents: 58000,
      agreedItemCount: 3,
      repairItemCount: 2,
      currency: 'CNY',
      scope: 'confirmed_agreed_main_and_supplement',
      priceNote: '金额只含已同意项目。',
      quotes: [{ quoteId: 'q-main', totalCents: 48000, version: 7 }],
      excluded: { pending: 1, reject: 2, cents: 99900 },
      projects: [
        {
          quoteId: 'q-main',
          lineId: 'l1',
          name: '前刹车片更换',
          kind: 'main',
          quoteLineKind: 'repair',
          qty: 1,
          priceCents: 18000,
          amountCents: 18000,
          supplyType: 'parts',
          partSource: 'store',
          partBrand: '公开配件品牌',
          partModel: 'P-001',
          warranty: '3个月 / 5000公里',
          feeSplit: {
            partsFeeCents: 8000,
            laborFeeCents: 9000,
            otherFeeCents: 1000,
            note: '配件与工时分别列示',
            costCents: 7000,
            internalNote: SENSITIVE.internalNote
          },
          costCents: 8000,
          ownerPhone: SENSITIVE.ownerPhone
        },
        {
          name: '刹车油更换',
          kind: 'supplement',
          quoteLineKind: 'repair',
          qty: 1,
          amountCents: 10000
        }
      ],
      costCents: SENSITIVE.costCents,
      internalNote: SENSITIVE.internalNote
    },
    store: {
      id: 's1',
      status: 'active',
      name: '杭州临平测试门店',
      address: SENSITIVE.address,
      phone: '0571-88886666',
      contactName: SENSITIVE.ownerName,
      publicName: '',
      publicCity: '',
      creditCode: '91330110SECRET',
      legalPerson: SENSITIVE.ownerName,
      certification: {
        id: 'cert1',
        status: 'approved',
        licenseName: '杭州临平认证汽修有限公司',
        licenseKey: 'certification/s1/license.jpg',
        legalPerson: SENSITIVE.ownerName,
        idName: SENSITIVE.ownerName,
        rejectReason: ''
      }
    },
    sections: [
      {
        id: 'cs1',
        sectionKey: 'intake',
        title: '车主诉求',
        body: '刹车异响后到店检查。',
        sortOrder: 0,
        contentVersion: 3,
        source: 'manual',
        editedByName: SENSITIVE.employeeName
      },
      {
        id: 'cs2',
        sectionKey: 'finding',
        title: '检查发现',
        body: '前刹车片厚度不足。',
        sortOrder: 1,
        contentVersion: 3,
        reviewDetail: SENSITIVE.reviewDetail
      },
      {
        id: 'cs-internal',
        sectionKey: 'internal_note',
        title: '内部备注',
        body: SENSITIVE.internalNote,
        sortOrder: 2,
        editedByName: SENSITIVE.employeeName
      }
    ],
    images: [
      {
        id: 'ci1',
        caseId: 'c1',
        sourcePhotoId: 'p1',
        publicKey: 'public-cases/s1/c1/masked-1.jpg',
        publicUrl: 'https://oss.example.com/public-cases/s1/c1/masked-1.jpg',
        status: 'ready',
        excluded: false,
        sortOrder: 2,
        maskRegions: [{ x: 1, y: 2, width: 3, height: 4 }],
        reviewStatus: 'passed',
        latestReviewBatchId: 'rb-image-secret',
        contentVersion: 3
      },
      {
        id: 'ci2',
        caseId: 'c1',
        sourcePhotoId: 'p2',
        publicKey: 'public-cases/s1/c1/masked-2.jpg',
        excluded: false,
        sortOrder: 1
      },
      {
        id: 'ci-excluded',
        publicKey: 'public-cases/s1/c1/excluded.jpg',
        excluded: true,
        sortOrder: 0
      },
      {
        id: 'ci-original',
        publicKey: SENSITIVE.originalKey,
        excluded: false,
        sortOrder: 0
      }
    ],
    order: {
      id: 'o1',
      plateNumber: SENSITIVE.plateNumber,
      ownerName: SENSITIVE.ownerName,
      ownerPhone: SENSITIVE.ownerPhone,
      intakeMileage: 81234,
      deliveredAt: new Date('2026-12-01T10:00:00Z'),
      createdAt: new Date('2026-11-30T10:00:00Z'),
      internalNote: SENSITIVE.internalNote,
      vehicle: { vin: SENSITIVE.vin, plateNumber: SENSITIVE.plateNumber },
      photos: [{ id: 'p1', url: `storage://${SENSITIVE.originalKey}` }],
      quotes: [{ id: 'q-main', lines: [{ costCents: SENSITIVE.costCents }] }]
    },
    vehicleRecord: { vin: SENSITIVE.vin },
    owner: { name: SENSITIVE.ownerName, phone: SENSITIVE.ownerPhone },
    employees: [{ name: SENSITIVE.employeeName }],
    ...overrides
  };
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createDb(rows, image = null) {
  const state = {
    rows,
    image,
    listWhere: null,
    detailWhere: null,
    imageReads: [],
    imageSelect: null
  };
  function matchesId(row, where) {
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.storeId !== undefined && row.storeId !== where.storeId) return false;
    return true;
  }
  const db = {
    publicCase: {
      async findMany({ where }) {
        state.listWhere = where;
        return state.rows.filter((row) => matchesId(row, where)).map(clone);
      },
      async findFirst({ where }) {
        state.detailWhere = where;
        const row = state.rows.find((entry) => matchesId(entry, where));
        return row ? clone(row) : null;
      }
    },
    caseImage: {
      async findUnique({ where, select }) {
        state.imageSelect = select || null;
        if (!state.image || state.image.id !== where.id) return null;
        const row = state.rows.find((entry) => entry.id === state.image.caseId);
        return clone({ ...state.image, case: row || null });
      }
    }
  };
  const service = createPublicCaseService(db, {
    publicBaseUrl: 'https://api.example.com',
    imageReader: async (key, options) => {
      state.imageReads.push({ key, options });
      return { buffer: Buffer.from('masked-image'), contentType: 'image/jpeg' };
    }
  });
  return { db, state, service };
}

async function expectInvisible(service, id = 'c1') {
  await assert.rejects(service.getCase(id), (error) => {
    assert.equal(error.status, 404);
    assert.equal(error.code, 'PUBLIC_CASE_NOT_FOUND');
    return true;
  });
}

test('公开投影仅含白名单字段，图片只生成受控 URL，敏感值不出现在 JSON', async () => {
  const item = makeCase();
  const view = buildPublicCaseView(item, { publicBaseUrl: 'https://api.example.com' });

  // 公开投影只允许白名单字段；新增字段必须先在这里登记。
  const allowed = new Set([
    'id', 'title', 'vehicle', 'symptom', 'solution', 'priceNote', 'amountSummary',
    'sections', 'faq', 'publishedAt', 'store', 'images',
    'serviceMonth', 'durationText', 'templateVersion'
  ]);
  Object.keys(view).forEach((key) => {
    assert.ok(allowed.has(key), `公开 JSON 不应出现字段：${key}`);
  });
  ['id', 'title', 'amountSummary', 'sections', 'faq', 'store', 'images']
    .forEach((key) => assert.ok(Object.hasOwn(view, key), `公开 JSON 缺少字段：${key}`));
  assert.equal(view.templateVersion, 1);
  assert.equal(view.faq.length, 0);
  assert.deepEqual(view.store, { id: 's1', name: '杭州临平认证汽修有限公司', city: '' });
  assert.equal(view.publishedAt, '2026-12-12');
  assert.equal(view.publishedAt.includes('08:30'), false);
  assert.deepEqual(view.sections.map((section) => section.key), ['intake', 'finding']);
  assert.deepEqual(Object.keys(view.sections[0]).sort(), ['body', 'key', 'title']);

  assert.deepEqual(view.amountSummary.projects, [
    {
      name: '前刹车片更换', kind: 'main', quoteLineKind: 'repair',
      qty: 1, amountCents: 18000,
      supplyType: 'parts', partSource: 'store', partBrand: '公开配件品牌', partModel: 'P-001',
      warranty: '3个月 / 5000公里',
      feeSplit: { partsFeeCents: 8000, laborFeeCents: 9000, otherFeeCents: 1000, note: '配件与工时分别列示' }
    },
    {
      name: '刹车油更换', kind: 'supplement', quoteLineKind: 'repair',
      qty: 1, amountCents: 10000,
      supplyType: 'service', partSource: '', partBrand: '', partModel: '', warranty: '', feeSplit: null
    }
  ]);
  assert.equal(view.amountSummary.projects[0].feeSplit.costCents, undefined);
  assert.equal(view.amountSummary.projects[0].feeSplit.internalNote, undefined);
  assert.equal(view.amountSummary.totalCents, 58000);
  assert.equal(view.amountSummary.costCents, undefined);
  assert.equal(view.amountSummary.quotes, undefined);
  assert.equal(view.amountSummary.excluded, undefined);

  assert.deepEqual(view.images.map((image) => image.id), ['ci2', 'ci1']);
  // 公开图只给受控地址；caption/sectionKey/refType/refKey 用于把图片嵌到正文节点和具体项目下面。
  assert.deepEqual(view.images[0], {
    id: 'ci2',
    publicUrl: 'https://api.example.com/api/v1/public/case-images/ci2',
    caption: '',
    sectionKey: '',
    refType: '',
    refKey: '',
    sortOrder: 1
  });
  assert.equal(JSON.stringify(view).includes('storage://'), false);
  assert.equal(JSON.stringify(view).includes('masked-1.jpg'), false);
  const serialized = JSON.stringify(view);
  Object.values(SENSITIVE).forEach((secret) => {
    assert.equal(serialized.includes(secret), false, `公开 JSON 不应包含：${secret}`);
  });
  ['order', 'owner', 'employees', 'vin', 'plateNumber', 'costCents',
    'internalNote', 'reviewStatus', 'latestReviewBatchId', 'publicKey',
    'sourcePhotoId', 'maskRegions', 'publishedByName'].forEach((key) => {
    assert.equal(Object.hasOwn(view, key), false, `顶层不应返回 ${key}`);
  });
});

test('完整公开内容返回事实边界，FAQ 原样公开并标注适用边界', () => {
  const item = makeCase();
  item.questionSlug = 'headlight-dimness';
  item.sections.push({
    sectionKey: 'faq', title: '常见问题', sortOrder: 5,
    body: '问：大灯亮度不足一定是灯泡坏了吗？\n答：不一定，也可能与供电或灯罩有关。\n\n问：维修费用怎么看？\n答：不同车型有差异。 本单合计 180.00 元。'
  });
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.match(view.factBoundary, /未写明“正常”或“已排除”/);
  assert.equal(view.faq.length, 2);
  for (const faq of view.faq) {
    assert.equal(faq.scope, 'general_guidance');
    assert.match(faq.caseSpecificFacts, /本单/);
    assert.doesNotMatch(faq.answer, /^【通用说明】/);
  }
  const faqSection = view.sections.find((section) => section.key === 'faq');
  assert.equal((faqSection.body.match(/答：/g) || []).length, 2);
  assert.doesNotMatch(faqSection.body, /【通用说明】/);
});

test('车主关心的问题按原意公开，不加 FAQ 通用说明，也不混入 FAQ 列表', () => {
  const item = makeCase();
  item.sections.push(
    {
      sectionKey: 'ownerqa', title: '车主关心的问题', sortOrder: 5,
      body: '问：检测结果和报价对得上吗？\n答：前刹车片更换对应右前轮厚度不足。\n\n问：施工合不合理？\n答：已按确认报价更换并完成路试。'
    },
    {
      sectionKey: 'faq', title: '常见问题', sortOrder: 6,
      body: '问：刹车片多久换一次？\n答：看实际厚度。'
    }
  );
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.deepEqual(view.sections.map((section) => section.key), ['intake', 'finding', 'ownerqa', 'faq']);
  const ownerqa = view.sections.find((section) => section.key === 'ownerqa');
  assert.equal(ownerqa.title, '车主关心的问题');
  assert.equal(ownerqa.sortOrder, 5);
  assert.match(ownerqa.body, /问：检测结果和报价对得上吗？\n答：前刹车片更换对应右前轮厚度不足。/);
  assert.match(ownerqa.body, /问：施工合不合理？\n答：已按确认报价更换并完成路试。/);
  assert.doesNotMatch(ownerqa.body, /【通用说明】/);
  const faq = view.sections.find((section) => section.key === 'faq');
  assert.match(faq.body, /答：看实际厚度。/);
  assert.doesNotMatch(faq.body, /【通用说明】/);
  assert.equal(view.faq.length, 1);
  assert.equal(view.faq[0].question, '刹车片多久换一次？');
});

test('列表和详情只返回当前已发布版本且门店认证 approved 的案例', async () => {
  const variants = [
    makeCase({ id: 'draft', status: 'draft' }),
    makeCase({ id: 'reviewing', status: 'reviewing' }),
    makeCase({ id: 'withdrawn', status: 'withdrawn' }),
    makeCase({ id: 'offline', status: 'offline' }),
    makeCase({ id: 'version-old', contentVersion: 4, publishedContentVersion: 3 }),
    makeCase({ id: 'version-null', publishedContentVersion: null }),
    makeCase({ id: 'cert-pending', store: { ...makeCase().store, certification: { status: 'pending' } } }),
    makeCase({ id: 'cert-rejected', store: { ...makeCase().store, certification: { status: 'rejected' } } }),
    makeCase({ id: 'cert-none', store: { ...makeCase().store, certification: null } })
  ];
  const { service, state } = createDb([makeCase(), ...variants]);

  const list = await service.listCases();
  assert.deepEqual(list.map((item) => item.id), ['c1']);
  assert.equal(state.listWhere.status, 'published');
  assert.equal(state.listWhere.publishedContentVersion.not, null);
  assert.equal(state.listWhere.OR[0].store.is.certification.is.status, 'approved');
  assert.equal(state.listWhere.OR[1].reviewStatus, 'mvp_published');

  const detail = await service.getCase('c1');
  assert.equal(detail.id, 'c1');
  assert.equal(detail.amountSummary.totalCents, 58000);
  for (const invalid of variants) await expectInvisible(service, invalid.id);

  const shelf = await service.getShelf();
  assert.deepEqual(shelf, { hasPublicCases: true, total: 1 });
});

test('撤回、版本漂移和资质失效在每次读取时立即生效，列表同步移除', async () => {
  const item = makeCase();
  const { service } = createDb([item]);

  assert.equal((await service.listCases()).length, 1);
  item.status = 'withdrawn';
  await expectInvisible(service);
  assert.deepEqual(await service.listCases(), []);

  item.status = 'published';
  item.contentVersion = 4;
  await expectInvisible(service);
  item.contentVersion = 3;

  item.store.certification.status = 'rejected';
  await expectInvisible(service);
  assert.deepEqual(await service.listCases(), []);
  assert.deepEqual(await service.getShelf(), { hasPublicCases: false, total: 0 });

  item.store.certification.status = 'approved';
  assert.equal((await service.getCase('c1')).id, 'c1');
});

test('公开图片只读取 CaseImage.publicKey，并在撤回、版本或资质变化后拒绝', async () => {
  const item = makeCase();
  const image = {
    id: 'ci1',
    caseId: 'c1',
    publicKey: 'public-cases/s1/c1/masked-1.jpg',
    publicUrl: 'https://private.example.com/original-signature',
    excluded: false
  };
  const { service, state } = createDb([item], image);

  const result = await service.getPublicImage('ci1');
  assert.equal(result.contentType, 'image/jpeg');
  assert.equal(state.imageSelect.case.select.reviewStatus, true);
  assert.equal(state.imageSelect.case.select.store.select.publicProfile, true);
  assert.deepEqual(state.imageReads[0], {
    key: 'public-cases/s1/c1/masked-1.jpg',
    options: {
      storeId: 's1', caseId: 'c1',
      process: 'image/resize,w_1600/quality,q_90', redirect: false
    }
  });

  item.status = 'withdrawn';
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  assert.equal(state.imageReads.length, 1);

  item.status = 'published';
  item.contentVersion = 4;
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  item.contentVersion = 3;
  item.store.certification.status = 'expired';
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  item.store.certification.status = 'approved';

  image.excluded = true;
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  image.excluded = false;
  image.publicKey = SENSITIVE.originalKey;
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  image.publicKey = 'public-cases/../private/original.jpg';
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  image.publicKey = 'public-cases/s1/c1/masked-1.jpg';
  await service.getPublicImage('ci1');
  assert.equal(state.imageReads.length, 2);

  await assert.rejects(service.getPublicImage('missing'), (error) => error.status === 404);
});

test('匿名 HTTP 路由挂载于 /api/v1/public，列表/详情/货架/图片和 404 缓存行为正确', async (t) => {
  const originals = {
    listCases: publicCases.listCases,
    getCase: publicCases.getCase,
    getShelf: publicCases.getShelf,
    getPublicImage: publicCases.getPublicImage
  };
  const view = buildPublicCaseView(makeCase(), { publicBaseUrl: 'https://api.example.com' });
  publicCases.listCases = async () => [view];
  publicCases.getCase = async (id) => {
    if (id === 'c1') return view;
    const error = new Error('公开案例不存在或已下架');
    error.status = 404;
    error.code = 'PUBLIC_CASE_NOT_FOUND';
    throw error;
  };
  publicCases.getShelf = async () => ({ hasPublicCases: true, total: 1 });
  publicCases.getPublicImage = async () => ({
    buffer: Buffer.from('masked-image'),
    contentType: 'image/jpeg'
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    Object.assign(publicCases, originals);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const listResponse = await fetch(`${origin}/api/v1/public/cases`);
  assert.equal(listResponse.status, 200);
  assert.equal(listResponse.headers.get('cache-control'), 'no-store, max-age=0');
  const listBody = await listResponse.json();
  assert.equal(listBody.code, 0);
  assert.equal(listBody.data.total, 1);
  assert.equal(listBody.data.items[0].id, 'c1');

  const detailResponse = await fetch(`${origin}/api/v1/public/cases/c1`);
  assert.equal(detailResponse.status, 200);
  assert.equal((await detailResponse.json()).data.id, 'c1');

  const missingResponse = await fetch(`${origin}/api/v1/public/cases/gone`);
  assert.equal(missingResponse.status, 404);
  assert.equal((await missingResponse.json()).code, 'PUBLIC_CASE_NOT_FOUND');
  assert.equal(missingResponse.headers.get('cache-control'), 'no-store, max-age=0');

  const shelfResponse = await fetch(`${origin}/api/v1/public/h5/case-shelf`);
  assert.deepEqual((await shelfResponse.json()).data, { hasPublicCases: true, total: 1 });

  const imageResponse = await fetch(`${origin}/api/v1/public/case-images/ci1`);
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/jpeg');
  assert.equal(imageResponse.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(await imageResponse.text(), 'masked-image');
});

test('纯投影双导出一致；商家预览按 caseId+storeId 读当前稿但不绕过门店隔离', async () => {
  const item = makeCase({
    status: 'draft', contentVersion: 9, publishedContentVersion: null, publishedAt: null
  });
  assert.equal(projectPublicCase, buildPublicCaseView);
  const pure = buildPublicCaseView(item);
  assert.equal(pure.contentVersion, undefined);

  const { service } = createDb([item]);
  const preview = await service.getMerchantPreview('c1', 's1');
  assert.equal(preview.id, 'c1');
  assert.equal(preview.contentVersion, 9);
  assert.equal(preview.publishedAt, null);
  await assert.rejects(service.getMerchantPreview('c1', 'other-store'), (error) => error.status === 404);
  await assert.rejects(service.getMerchantPreview('c1', ''), (error) => error.status === 404);
  await assert.rejects(service.getCase('c1'), (error) => error.status === 404);

  const visible = await service.findVisiblePublicCase('c1');
  assert.equal(visible, null);
  assert.deepEqual(await service.findVisiblePublicCases(), []);
});

test('历史白名单文本命中手机/车牌/完整日期时，公开列表、详情和图片立即切断', async () => {
  const item = makeCase();
  const image = {
    id: 'ci1',
    caseId: 'c1',
    publicKey: 'public-cases/s1/c1/masked-1.jpg',
    excluded: false
  };
  const { service } = createDb([item], image);
  assert.equal((await service.getCase('c1')).id, 'c1');

  item.sections[1].body = '检查发现：联系 13800138000，车牌浙A12345，维修日期2026-12-01。';
  assert.deepEqual(await service.listCases(), []);
  await expectInvisible(service);
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);

  const preview = await service.getMerchantPreview('c1', 's1');
  assert.match(preview.sections.find((section) => section.key === 'finding').body, /13800138000/);
});

test('门店名称中的日期不被误认为维修日期，正文风险仍立即切断', async () => {
  const item = makeCase();
  item.store.name = '2026-12-12 开业测试店';
  item.amountSummary = {
    ...item.amountSummary,
    projects: [{ name: '灯光维修', kind: 'main', amountCents: 18000 }]
  };
  const { service } = createDb([item]);
  assert.equal((await service.getCase('c1')).id, 'c1');
  item.sections[0].body = '2026-12-12 完成维修';
  await expectInvisible(service);

  item.sections[0].body = '车主原始诉求';
  item.sections[0].title = '联系电话 13812345678';
  await expectInvisible(service);
});

test('商家预览图允许草稿/撤回稿，但签名绑定门店、案例、版本和图片', async () => {
  const item = makeCase({ status: 'withdrawn', publishedAt: null });
  const image = {
    id: 'ci1', caseId: 'c1', publicKey: 'public-cases/s1/c1/masked-1.jpg', excluded: false
  };
  const { service, state } = createDb([item], image);
  const preview = await service.getMerchantPreview('c1', 's1');
  const url = new URL(preview.images.find((entry) => entry.id === 'ci1').publicUrl);
  assert.match(url.pathname, /\/merchant\/case-preview-images\/ci1$/);
  assert.equal(url.pathname.includes('/public/case-images/'), false);
  const query = Object.fromEntries(url.searchParams.entries());

  const result = await service.getMerchantPreviewImage('ci1', query);
  assert.equal(result.contentType, 'image/jpeg');
  assert.equal(state.imageReads.length, 1);

  await assert.rejects(service.getMerchantPreviewImage('ci1', { ...query, storeId: 's2' }), (error) => error.status === 403);
  await assert.rejects(service.getMerchantPreviewImage('ci1', { ...query, caseId: 'c2' }), (error) => error.status === 403);
  await assert.rejects(service.getMerchantPreviewImage('ci1', { ...query, signature: 'bad' }), (error) => error.status === 403);
  await assert.rejects(service.getMerchantPreviewImage('ci1', { ...query, version: '4' }), (error) => error.status === 403);
  await assert.rejects(service.getMerchantPreviewImage('ci1', { ...query, expires: '1' }), (error) => error.status === 403);

  item.contentVersion = 4;
  await assert.rejects(service.getMerchantPreviewImage('ci1', query), (error) => error.status === 404);
  item.contentVersion = 3;
  item.store.status = 'inactive';
  await assert.rejects(service.getMerchantPreviewImage('ci1', query), (error) => error.status === 404);
  item.store.status = 'active';
  image.excluded = true;
  await assert.rejects(service.getMerchantPreviewImage('ci1', query), (error) => error.status === 404);
  assert.equal(state.imageReads.length, 1, '所有拒绝都发生在读取存储之前');
});

test('门店 inactive 但认证 approved 时，公开详情、列表、货架和图片立即不可见', async () => {
  const item = makeCase();
  const image = {
    id: 'ci1', caseId: 'c1', publicKey: 'public-cases/s1/c1/masked-1.jpg', excluded: false
  };
  const { service } = createDb([item], image);
  assert.equal((await service.getCase('c1')).id, 'c1');
  item.store.status = 'inactive';
  await expectInvisible(service);
  assert.deepEqual(await service.listCases(), []);
  assert.equal((await service.getShelf()).hasPublicCases, false);
  await assert.rejects(service.getPublicImage('ci1'), (error) => error.status === 404);
  item.store.status = 'active';
  assert.equal((await service.getCase('c1')).id, 'c1');
  assert.equal((await service.getShelf()).hasPublicCases, true);
  await service.getPublicImage('ci1');
});

test('公开店名只取认证名称，自由修改门店昵称不改变公开内容', () => {
  const item = makeCase();
  item.store.name = '门店联系13800138000';
  const view = buildPublicCaseView(item);
  assert.equal(view.store.name, '杭州临平认证汽修有限公司');
  assert.equal(JSON.stringify(view).includes('13800138000'), false);
  item.store.certification.licenseName = '';
  assert.equal(buildPublicCaseView(item).store.name, '');
});

test('极简案例门店未认证也可公开，公开页不展示认证栏目', async () => {
  const item = makeCase({
    reviewStatus: 'mvp_published',
    templateVersion: 2,
    sections: [{ sectionKey: 'body', title: '维修过程', body: '「故障现象」\n异响' }],
    faq: []
  });
  item.store.name = '临平辙见服务中心';
  item.store.certification = null;
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.equal(view.store.name, '临平辙见服务中心');
  assert.equal(view.store.verificationText, '');
  const { service } = createDb([item]);
  const listed = await service.listCases();
  assert.equal(listed.length, 1);
  const detail = await service.getCase('c1', {}, { fullContent: true });
  assert.equal(detail.store.verificationText, '');
});

test('公开城市只接受规范城市名称，不从详细地址或认证字段提取', () => {
  const item = makeCase();
  item.store.address = '浙江省车主姓名张三市幸福路88号2幢301室';
  item.store.city = '联系13800138000';
  item.store.publicCity = '';
  const view = buildPublicCaseView(item);
  assert.equal(view.store.city, '');
  assert.equal(JSON.stringify(view).includes('张三'), false);
  assert.equal(JSON.stringify(view).includes('13800138000'), false);
  item.store.publicCity = '杭州市';
  assert.equal(buildPublicCaseView(item).store.city, '');
  item.store.city = '杭州市';
  assert.equal(buildPublicCaseView(item).store.city, '杭州市');
});

test('门店状态缺失时拒绝公开，恢复明确 active 后才可读取', async () => {
  const item = makeCase();
  delete item.store.status;
  const { service } = createDb([item]);
  await expectInvisible(service);
  assert.deepEqual(await service.listCases(), []);
  item.store.status = 'active';
  assert.equal((await service.getCase('c1')).id, 'c1');
});

test('发布日期只保留中国时区日历日，不暴露时刻', () => {
  assert.equal(publicDate('2026-12-12T15:59:59.000Z'), '2026-12-12');
  assert.equal(publicDate('2026-12-12T16:00:00.000Z'), '2026-12-13');
  assert.equal(publicDate('not-a-date'), null);
});

test('公开 key 规范化拒绝原图、越界路径和 storage 直出', () => {
  assert.equal(
    normalizePublicImageKey('storage://public-cases/s1/a.jpg'),
    'public-cases/s1/a.jpg'
  );
  assert.equal(normalizePublicImageKey('merchant-photos/s1/a.jpg'), null);
  assert.equal(normalizePublicImageKey('storage://merchant-photos/s1/a.jpg'), null);
  assert.equal(normalizePublicImageKey('public-cases/a/../../secret.jpg'), null);
  assert.equal(normalizePublicImageKey('https://example.com/public-cases/a.jpg'), null);
});

test('公开投影里的报价确认只留项数与是否专属链接确认，内部字段和异常值不外泄', () => {
  const item = makeCase();
  item.templateVersion = 2;
  item.caseFacts = {
    quote: {
      totalCents: 1000, paidCents: 1000, dueCents: 1000, discountCents: 0,
      items: [{ name: '更换机油', amountCents: 1000 }],
      confirmation: {
        agreed: 2, deferred: 1, rejected: 1, ownerLink: true,
        decidedBy: '车主本人（专属链接）', decisionNote: '内部备注', decidedAt: '2026-12-01T10:00:00Z'
      }
    }
  };
  const view = buildPublicCaseView(item, { fullContent: true });
  assert.deepEqual(view.caseFacts.quote.confirmation, { agreed: 2, deferred: 1, rejected: 1, ownerLink: true });
  assert.equal(JSON.stringify(view).includes('内部备注'), false);

  item.caseFacts.quote.confirmation = { agreed: -3, deferred: 'x', rejected: null, ownerLink: 'yes' };
  assert.equal(buildPublicCaseView(item, { fullContent: true }).caseFacts.quote.confirmation, null, '没有有效项数时不写确认结果');

  item.caseFacts.quote.confirmation = { agreed: 1, deferred: 0, rejected: 0, ownerLink: false };
  assert.deepEqual(buildPublicCaseView(item, { fullContent: true }).caseFacts.quote.confirmation, { agreed: 1, deferred: 0, rejected: 0, ownerLink: false });
});

test('公开案例浏览计数按案例累加，非法或下架案例不累加', async () => {
  const updates = [];
  const service = createPublicCaseService({
    publicCase: {
      updateMany: async (args) => {
        updates.push(args);
        return { count: args.where.id === 'case-1' ? 1 : 0 };
      }
    }
  });
  assert.equal(await service.recordCaseView('case-1'), true);
  assert.deepEqual(updates[0], {
    where: { id: 'case-1', status: 'published' },
    data: { viewCount: { increment: 1 } }
  });
  assert.equal(await service.recordCaseView('bad/id'), false);
  assert.equal(updates.length, 1);
});
