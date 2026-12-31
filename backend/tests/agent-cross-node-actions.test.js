const test = require('node:test');
const assert = require('node:assert/strict');
const quote = require('../src/services/agent/quote-capability');
const delivery = require('../src/services/agent/delivery-capability');
const { createWorkflowTools } = require('../src/services/agent/workflow-tools');

const AUTH = { storeId: 's1', employeeId: 'u1', actorName: '测试员工', roles: ['owner'] };

function draftStore() {
  const map = new Map();
  return {
    map,
    async readDraft(_db, where) {
      const row = map.get(where.orderId);
      return row ? JSON.parse(JSON.stringify(row)) : { data: {}, revision: 0, updatedAt: null };
    },
    async saveDraft(_db, where) {
      const prev = map.get(where.orderId);
      const revision = (prev ? prev.revision : 0) + 1;
      const row = { data: JSON.parse(JSON.stringify(where.data)), revision, updatedAt: new Date() };
      map.set(where.orderId, row);
      return row;
    },
    async clearDraft(_db, where) {
      map.delete(where.orderId);
    }
  };
}

function servicesFor(order, extra = {}) {
  const saved = [];
  return {
    saved,
    fake: Object.assign({
      orderService: { loadOrder: async () => order },
      draftStore: draftStore(),
      precheckReports: { list: async () => order.precheckReports || [], publish: async () => ({}) },
      ownerAccess: { createOwnerToken: (o, scope, quoteId) => ({ scope, path: `/pages/owner/${scope}/index?token=t&quoteId=${quoteId || ''}`, expiresIn: 100 }) },
      quoteService: {
        resolveInspectionAuthorization: () => null,
        validateFeeSplits: () => {},
        saveAndIssue: async (_orderId, payload) => {
          saved.push(payload);
          const next = JSON.parse(JSON.stringify(order));
          next.quotes = (next.quotes || []).concat([{
            id: 'q_new', kind: payload.kind, status: 'sent', version: 2, totalCents: 52000,
            lines: (payload.lines || []).map((line, index) => ({
              id: `l_${index}`, kind: line.kind || 'repair', name: line.name, qty: line.qty,
              priceCents: line.price, evidencePhotoId: line.evidence && line.evidence.photoId
            }))
          }]);
          return next;
        }
      }
    }, extra)
  };
}

test('报价已发出待确认：草稿为空时自动载入原报价，改一行后重发保留其它行', async () => {
  const order = {
    id: 'o1', storeId: 's1', plateNumber: '浙A1', precheckCompletedAt: new Date(), precheckReports: [{}],
    quotes: [{
      id: 'q1', kind: 'main', status: 'sent', version: 1, totalCents: 68000,
      lines: [
        { id: 'l1', kind: 'repair', name: '更换后刹车片', qty: 1, priceCents: 48000, unit: '套', supplyType: 'parts', partSource: 'store', partsFeeCents: 32000, laborFeeCents: 16000 },
        { id: 'l2', kind: 'repair', name: '更换前刹车油', qty: 1, priceCents: 20000, supplyType: 'service', partSource: '' }
      ]
    }]
  };
  const { fake } = servicesFor(order);
  const changed = await quote.updateQuoteLine('o1', { target: '更换后刹车片', priceYuan: 520, clearFeeSplit: true }, AUTH, { quoteService: fake.quoteService, orderService: fake.orderService, draftStore: fake.draftStore, ownerAccess: fake.ownerAccess, precheckReports: fake.precheckReports });
  assert.equal(changed.ok, true);
  assert.equal(changed.data.kind, 'main');
  assert.equal(changed.data.seededFromQuoteVersion, 1);
  assert.equal(changed.data.count, 2, '原报价两行都应载入草稿');
  const edited = changed.data.lines.find((line) => line.name === '更换后刹车片');
  assert.equal(edited.priceYuan, 520);
  assert.equal(changed.data.lines.some((line) => line.name === '更换前刹车油'), true, '未修改的行保留');

  const issued = await quote.issueQuote('o1', {}, AUTH, { quoteService: fake.quoteService, orderService: fake.orderService, draftStore: fake.draftStore, ownerAccess: fake.ownerAccess, precheckReports: fake.precheckReports });
  assert.equal(issued.ok, true);
  assert.equal(issued.data.reissuedFromVersion, 1);
  assert.equal(issued.data.ownerLink.path.includes('quoteId=q_new') || issued.data.ownerLink.path.includes('quoteId=q1'), true);
});

test('拆检异常一步转补充报价：自动带异常部位、发现与拆检照片，只写草稿不发出', async () => {
  const order = {
    id: 'o1', storeId: 's1', plateNumber: '浙A1', precheckCompletedAt: new Date(), precheckReports: [{}],
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', version: 1, lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', priceCents: 48000 }] }],
    diagnosticAuthorizations: [{ id: 'a1', status: 'confirmed' }],
    teardownItems: [{
      id: 't1', part: '启动机', authorizationId: 'a1', result: 'abnormal', finding: '碳刷磨损严重，启动无力',
      photos: [{ id: 'ph_t1', url: 'storage://teardown/start.jpg', caption: '启动机碳刷磨损' }]
    }],
    teardownFindings: [{ id: 't1', source: 'teardown', title: '启动机', note: '碳刷磨损严重，启动无力', photoId: 'ph_t1' }]
  };
  const { fake, saved } = servicesFor(order);
  const result = await quote.createSupplementFromTeardown('o1', {
    finding: '启动机', name: '更换启动机', priceYuan: 600
  }, AUTH, { quoteService: fake.quoteService, orderService: fake.orderService, draftStore: fake.draftStore, ownerAccess: fake.ownerAccess, precheckReports: fake.precheckReports });
  assert.equal(result.ok, true);
  assert.equal(result.data.kind, 'supplement');
  assert.equal(result.data.count, 1);
  assert.equal(result.data.lines[0].name, '更换启动机');
  assert.equal(result.data.lines[0].priceYuan, 600);
  assert.equal(result.data.lines[0].photoId, 'ph_t1', '自动引用拆检异常的依据照片');
  assert.equal(result.data.changeReason, '', '拆检转报价不再自动生成增项原因');
  assert.equal(saved.length, 0, '只生成草稿，不直接向车主发出');
  const stored = fake.draftStore.map.get('o1');
  assert.equal(stored.data.supplement.lines.length, 1);
  assert.equal(stored.data.supplement.changeReason, '');
});

test('拆检异常没有照片且未补依据照片时如实拒绝', async () => {
  const order = {
    id: 'o1', storeId: 's1', plateNumber: '浙A1', precheckCompletedAt: new Date(), precheckReports: [{}],
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', version: 1, lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', priceCents: 48000 }] }],
    diagnosticAuthorizations: [{ id: 'a1', status: 'confirmed' }],
    teardownItems: [{ id: 't1', part: '启动机', authorizationId: 'a1', result: 'abnormal', finding: '碳刷磨损严重', photos: [] }],
    teardownFindings: [{ id: 't1', source: 'teardown', title: '启动机', note: '碳刷磨损严重', photoId: '' }]
  };
  const { fake } = servicesFor(order);
  await assert.rejects(
    () => quote.createSupplementFromTeardown('o1', { finding: '启动机', name: '更换启动机', priceYuan: 600 }, AUTH, {
      quoteService: fake.quoteService, orderService: fake.orderService, draftStore: fake.draftStore,
      ownerAccess: fake.ownerAccess, precheckReports: fake.precheckReports
    }),
    /依据照片/
  );
});

test('交车完成回执返回交车报告车主链接', async () => {
  const storage = require('../src/services/storage-service');
  const originSign = storage.signDownloadUrl;
  const originAssert = storage.assertNonCertificationKey;
  storage.signDownloadUrl = () => 'http://example.test/a.jpg';
  storage.assertNonCertificationKey = () => {};
  try {
    const order = {
      id: 'o1', storeId: 's1', plateNumber: '浙A1', deliveredAt: null,
      settlement: { status: 'settled' }, qualityStatus: 'passed', completionDeclaredAt: new Date(),
      quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', lines: [] }],
      cases: [{ id: 'c1' }]
    };
    const result = await delivery.handover('o1', {
      finalMileage: 53000, cleaned: true, pendingConfirmed: true, warrantyConfirmed: true,
      warrantyNote: '三月质保', photos: [{ url: 'storage://delivery/a.jpg', caption: '交车车况' }]
    }, AUTH, {
      orderService: { loadOrder: async () => order },
      deliveryService: { handover: async () => Object.assign({}, order, { deliveredAt: Date.now(), caseDraftId: 'c1' }) }
    });
    assert.equal(result.ok, true);
    assert.equal(result.data.ownerLink.scope, 'report');
    assert.match(result.data.ownerLink.path, /owner\/report/);
  } finally {
    storage.signDownloadUrl = originSign;
    storage.assertNonCertificationKey = originAssert;
  }
});

test('通用车主分享链接工具：交车报告需已交车；拆检报告需已发布', async () => {
  const base = {
    id: 'o1', storeId: 's1', plateNumber: '浙A1', deliveredAt: null, quotes: [], precheckReports: [], teardownReports: [], photos: []
  };
  const tools = createWorkflowTools({
    orderId: 'o1', auth: AUTH,
    services: { orderService: { loadOrder: async () => base } }
  });
  const tool = tools.find((item) => item.name === 'create_owner_share_link');
  assert.ok(tool);
  await assert.rejects(() => tool.execute({ scope: 'report' }, { orderId: 'o1', auth: AUTH, services: { orderService: { loadOrder: async () => base } } }), /交车完成后/);
  const delivered = Object.assign({}, base, { deliveredAt: Date.now() });
  const result = await tool.execute({ scope: 'report' }, { orderId: 'o1', auth: AUTH, services: { orderService: { loadOrder: async () => delivered } } });
  assert.equal(result.ok, true);
  assert.equal(result.data.ownerLink.scope, 'report');
});
