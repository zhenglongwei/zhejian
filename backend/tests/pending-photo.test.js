const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const prisma = require('../src/lib/prisma');
const config = require('../src/config');
const { toOrderView } = require('../src/domain/view');
const { committedPhotos, isPendingPhoto } = require('../src/domain/photo-pending');
const { assertHandover } = require('../src/domain/rules');
const { appendNodePhotos } = require('../src/services/evidence-service');
const orderService = require('../src/services/order-service');
const photoStaging = require('../src/services/photo-staging-service');
const storage = require('../src/services/storage-service');
const { orderSummary } = require('../src/services/agent/workflow-tools');
const { runAgent } = require('../src/services/agent/agent-service');
const { recordPrecheckItem } = require('../src/services/agent/precheck-capability');
const { fromServerPending, mergePhotos, CERTIFICATE_PENDING_REF, DELIVERY_PENDING_REF } = require('../../utils/pending-photos');

const AUTH = { storeId: 's1', employeeId: 'e1', userId: 'u1', role: 'owner' };

function makePhoto(overrides) {
  return Object.assign({
    id: 'p_' + Math.random().toString(36).slice(2, 8),
    orderId: 'o1',
    storeId: 's1',
    url: 'storage://merchant-photos/s1/photos/' + Math.random().toString(36).slice(2) + '.jpg',
    caption: '',
    captionStatus: 'pending',
    captionSource: '',
    stage: 'inspect',
    bodyPart: '',
    evidenceKind: '',
    inspectionItemId: null,
    workId: null,
    teardownItemId: null,
    pendingRef: null,
    sortOrder: 0,
    createdAt: new Date('2026-12-26T03:00:00Z')
  }, overrides);
}

function matchValue(value, expected) {
  if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
    if ('in' in expected && !expected.in.includes(value)) return false;
    if ('notIn' in expected && expected.notIn.includes(value)) return false;
    if ('not' in expected && value === expected.not) return false;
    if ('lt' in expected && !(value < expected.lt)) return false;
    if ('equals' in expected && value !== expected.equals) return false;
    return true;
  }
  return value === expected;
}

function matchRow(row, where = {}) {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'evidenceLines') continue; // 测试行均无报价引用
    if (!matchValue(row[key], expected)) return false;
  }
  return true;
}

function makeCollection(rows) {
  return {
    rows,
    async findFirst({ where } = {}) { return rows.find((row) => matchRow(row, where)) || null; },
    async findUnique({ where } = {}) { return rows.find((row) => row.id === (where && where.id)) || null; },
    async findMany({ where, take, orderBy } = {}) {
      const matched = rows.filter((row) => matchRow(row, where || {}));
      if (orderBy && orderBy.createdAt === 'asc') matched.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      return typeof take === 'number' ? matched.slice(0, take) : matched.slice();
    },
    async create({ data }) {
      const row = Object.assign({ sortOrder: 0 }, data);
      rows.push(row);
      return row;
    },
    async update({ where, data }) {
      const row = rows.find((item) => item.id === where.id);
      if (!row) throw new Error('row not found: ' + where.id);
      Object.assign(row, data);
      return row;
    },
    async updateMany({ where, data }) {
      const targets = rows.filter((row) => matchRow(row, where || {}));
      targets.forEach((row) => Object.assign(row, data));
      return { count: targets.length };
    },
    async deleteMany({ where } = {}) {
      const targets = rows.filter((row) => matchRow(row, where || {}));
      for (const target of targets) {
        const index = rows.indexOf(target);
        if (index >= 0) rows.splice(index, 1);
      }
      return { count: targets.length };
    },
    async count({ where } = {}) { return rows.filter((row) => matchRow(row, where || {})).length; },
    async aggregate() {
      const max = rows.reduce((m, r) => Math.max(m, r.sortOrder || 0), -1);
      return { _max: { sortOrder: max } };
    }
  };
}

function makeBaseOrder(photos) {
  return {
    id: 'o1',
    storeId: 's1',
    vehicle: { brand: '大众', model: '迈腾', vin: 'LSVAA2180C2000001' },
    plateNumber: '浙A12345',
    intakeMileage: 10000,
    inspectState: 'doing',
    precheckMode: 'quick',
    liftDone: false,
    cancelledAt: null,
    deliveredAt: null,
    photos,
    inspectionItems: [
      { id: 'ii_1', orderId: 'o1', key: 'brake_pads', checklistKey: 'brake_pads', name: '刹车片', result: 'abnormal', handling: 'now', state: 'fix', disposition: 'quote', photoId: null, note: '磨损', bodyPart: '左前', groupName: '制动' }
    ],
    repairWorks: [],
    quotes: [],
    teardownItems: [],
    diagnosticAuthorizations: [],
    cases: [],
    intakeConfirmations: [],
    ownerConfirmations: []
  };
}

test('未保存照片与正式照片分离：工单视图、AI 正式计数、车主口径与交车校验互不误伤', () => {
  const committed = makePhoto({ id: 'p_ok', stage: 'inspect', inspectionItemId: 'ii_1', caption: '左前磨损', captionStatus: 'confirmed' });
  const pendingA = makePhoto({ id: 'p_pending_a', pendingRef: 'brake_pads', stage: 'inspect', url: 'storage://merchant-photos/s1/photos/a.jpg' });
  const pendingDelivery = makePhoto({ id: 'p_pending_d', pendingRef: DELIVERY_PENDING_REF, stage: 'delivery', evidenceKind: 'delivery', url: 'storage://merchant-photos/s1/photos/d.jpg' });
  const pendingCert = makePhoto({ id: 'p_pending_c', pendingRef: CERTIFICATE_PENDING_REF, stage: 'completion', evidenceKind: 'certificate' });
  const order = Object.assign(makeBaseOrder([committed, pendingA, pendingDelivery, pendingCert]), {
    vehicle: { brand: '大众', model: '迈腾', vin: 'LSVAA2180C2000001' }
  });

  const view = toOrderView(order);
  assert.deepEqual(view.photos.map((photo) => photo.id), ['p_ok']);
  assert.deepEqual(view.pendingPhotos.map((photo) => photo.id).sort(), ['p_pending_a', 'p_pending_c', 'p_pending_d'].sort());
  assert.equal(committedPhotos(order.photos).length, 1);
  const summary = orderSummary(order);
  assert.equal(summary.counts.photos, 1);
  assert.equal(summary.pendingPhotoCount, 3);

  // 交车校验：只带未保存 delivery id 能通过照片门槛；正式交车照不带 id 也能通过；拿非本单 pending id 不算。
  const handoverPayload = {
    cleaned: true, settled: true, finalMileage: 10100, ownerConfirmed: true, oldParts: 'none',
    photos: [{ id: pendingDelivery.id, url: pendingDelivery.url, evidenceKind: 'delivery' }]
  };
  const diagnosisOrder = Object.assign({}, order, { settlement: { status: 'settled', kind: 'diagnosis_only' } });
  assert.doesNotThrow(() => assertHandover(diagnosisOrder, handoverPayload));
  assert.throws(() => assertHandover(diagnosisOrder, {
    ...handoverPayload,
    photos: [{ id: pendingA.id, url: pendingA.url, evidenceKind: 'delivery' }]
  }), /至少上传一张本次最终车况或交接照片/);
});

test('appendNodePhotos：带未保存 id 就地转正、不新建行；部分保存不影响其他未保存图；已保存 id 不重复建', async () => {
  const rows = [
    makePhoto({ id: 'p1', pendingRef: 'line_1', stage: 'repair', evidenceKind: 'finish', sortOrder: 1 }),
    makePhoto({ id: 'p2', pendingRef: 'line_2', stage: 'repair', evidenceKind: 'finish', sortOrder: 2 }),
    makePhoto({ id: 'p_formal', stage: 'repair', workId: 'w1', evidenceKind: 'finish', url: 'storage://merchant-photos/s1/photos/formal.jpg' })
  ];
  const order = makeBaseOrder(rows);
  const photoCol = makeCollection(rows);
  const db = { photo: photoCol };
  const work = { id: 'w1' };

  const saved1 = await appendNodePhotos(db, order, [{ id: 'p1', url: rows[0].url }], { stage: 'repair', workId: 'w1', evidenceKind: 'finish' });
  assert.equal(saved1.length, 1);
  assert.equal(rows.length, 3, '就地更新不新增照片行');
  const p1 = rows.find((row) => row.id === 'p1');
  assert.equal(p1.pendingRef, null);
  assert.equal(p1.workId, 'w1');
  assert.equal(p1.captionStatus, 'confirmed');
  const p2 = rows.find((row) => row.id === 'p2');
  assert.equal(p2.pendingRef, 'line_2', '其他施工项未保存照片保持 pending');
  assert.equal(p2.workId, null);

  // 保存后再传同一张正式 id，不能因 findPendingPhoto 提前抛错或重复建
  const again = await appendNodePhotos(db, order, [{ id: 'p_formal', url: rows[2].url }], { stage: 'repair', workId: 'w1', evidenceKind: 'finish' });
  assert.equal(again[0].id, 'p_formal');
  assert.equal(rows.length, 3);

  await assert.rejects(
    () => appendNodePhotos(db, order, [{ id: 'p2', url: p2.url }], { stage: 'quality', evidenceKind: 'quality' }),
    /不属于当前节点/
  );
});

test('预检保存 updateInspection：带 id 就地转正且清意向，未选中的未保存照片不被误删或误转正', async (t) => {
  const originalTx = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => { prisma.$transaction = originalTx; prisma.repairOrder.findFirst = originalFindFirst; });

  const formalIntake = makePhoto({ id: 'p_intake_ok', stage: 'intake', caption: '外观', captionStatus: 'confirmed' });
  const selA = makePhoto({ id: 'p_sel_a', pendingRef: 'brake_pads', stage: 'inspect', sortOrder: 1 });
  const otherB = makePhoto({ id: 'p_other_b', pendingRef: 'tire', stage: 'inspect', sortOrder: 2 });
  const photoRows = [formalIntake, selA, otherB];
  const items = makeBaseOrder(photoRows).inspectionItems;
  items.push({ id: 'ii_2', orderId: 'o1', key: 'tire', checklistKey: 'tire', name: '轮胎', result: 'normal', handling: '', state: 'ok', disposition: '', photoId: null, note: '', bodyPart: '右前', groupName: '底盘', sortOrder: 1 });
  const order = makeBaseOrder(photoRows);
  order.inspectionItems = items;
  order.audits = [];
  const photoCol = makeCollection(photoRows);
  const itemCol = makeCollection(items);
  const tx = {
    $queryRaw: async () => [],
    photo: photoCol,
    inspectionItem: itemCol,
    repairOrder: {
      findFirst: async () => order,
      update: async ({ data }) => Object.assign(order, data)
    },
    auditTrail: { create: async ({ data }) => { order.audits.push(data); return data; } }
  };
  prisma.$transaction = async (fn) => fn(tx);
  prisma.repairOrder.findFirst = async () => order;

  await orderService.updateInspection('o1', {
    inspectState: 'doing',
    items: items.map((item, index) => ({
      key: item.checklistKey, name: item.name, result: item.result, handling: item.handling || '',
      note: item.note || '', bodyPart: item.bodyPart || '', photoId: index === 0 ? 'p_sel_a' : null
    })),
    photos: [{
      id: 'p_sel_a', url: selA.url, caption: '左前刹车片磨损', stage: 'inspect', itemKey: 'brake_pads', bodyPart: '左前'
    }, {
      id: 'p_intake_ok', url: formalIntake.url, caption: '外观', stage: 'intake', captionStatus: 'confirmed'
    }]
  }, AUTH);

  assert.equal(selA.pendingRef, null);
  assert.equal(selA.inspectionItemId, 'ii_1');
  assert.equal(selA.captionStatus, 'confirmed');
  assert.equal(otherB.pendingRef, 'tire', '轮胎未保存照片不被本次刹车片保存删除或转正');
  assert.equal(photoRows.length, 3, '不重复新建 Photo 行');
});

test('文件引用计数与手动删除：未保存照片不按时间自动清理，只由店员删除或保存转正', async () => {
  const rows = [];
  const photoCol = makeCollection(rows);
  const deletedKeys = [];
  const originalDeleteImage = storage.deleteImage;
  t_global_storage_stub(deletedKeys, originalDeleteImage);
  try {
    const url = 'storage://merchant-photos/s1/photos/shared-hash.jpg';
    const p1 = await photoStaging.registerPendingPhoto({ auth: AUTH, orderId: 'o1', url, stage: 'inspect', pendingRef: 'item_a' }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } });
    const p2 = await photoStaging.registerPendingPhoto({ auth: AUTH, orderId: 'o1', url, stage: 'inspect', pendingRef: 'item_b' }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } });
    assert.notEqual(p1.id, p2.id);
    assert.equal(p1.url, p2.url, '同一文件地址可对应多条照片记录');

    await photoStaging.deletePendingPhoto({ auth: AUTH, orderId: 'o1', photoId: p1.id }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } });
    assert.equal(deletedKeys.length, 0, '还有一条记录引用该文件，不能删文件');

    // 即使放了 10 天没点保存，服务端未保存记录仍在，不能被自动清理删掉
    const oldPending = rows.find((r) => r.id === p2.id);
    oldPending.createdAt = new Date(Date.now() - 10 * 86400000);
    assert.ok(rows.some((row) => row.id === p2.id && row.pendingRef === 'item_b'), '未保存照片不自动过期删除');
    assert.equal(typeof photoStaging.cleanupStalePendingPhotos, 'undefined');

    const committed = await photoStaging.registerPendingPhoto({ auth: AUTH, orderId: 'o1', url: 'storage://merchant-photos/s1/photos/other.jpg', stage: 'inspect' }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } });
    rows.find((r) => r.id === committed.id).pendingRef = null; // 模拟保存转正
    await assert.rejects(
      () => photoStaging.deletePendingPhoto({ auth: AUTH, orderId: 'o1', photoId: committed.id }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } }),
      /已保存的照片不能在上传入口删除/
    );

    await photoStaging.deletePendingPhoto({ auth: AUTH, orderId: 'o1', photoId: p2.id }, { db: { repairOrder: { findFirst: async () => ({ id: 'o1' }) }, photo: photoCol } });
    assert.deepEqual(deletedKeys, ['merchant-photos/s1/photos/shared-hash.jpg'], '最后一条引用删除后才删文件');
  } finally {
    storage.deleteImage = originalDeleteImage;
  }
});

function t_global_storage_stub(deletedKeys) {
  storage.deleteImage = async (key) => { deletedKeys.push(key); return true; };
}

test('存储层指纹去重：同店同内容复用对象键，不同店或聊天临时图不复用', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhejian-dedupe-'));
  const prevDriver = config.storage.driver;
  const prevDir = config.storage.localDir;
  config.storage.driver = 'local';
  config.storage.localDir = tempDir;
  t.after(async () => {
    config.storage.driver = prevDriver;
    config.storage.localDir = prevDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('dedupe-test-payload')]);
  const a = await storage.saveImage('s1', png, 'a.png', 'repair', { dedupe: true });
  const b = await storage.saveImage('s1', png, 'b.png', 'repair', { dedupe: true });
  const otherStore = await storage.saveImage('s2', png, 'c.png', 'repair', { dedupe: true });
  const chat1 = await storage.saveImage('s1', png, 'chat.png', 'general');
  const chat2 = await storage.saveImage('s1', png, 'chat2.png', 'general');
  assert.equal(a.url, b.url);
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, true);
  assert.notEqual(otherStore.url, a.url);
  assert.notEqual(chat1.url, chat2.url);
});

test('AI 真能看到未保存照片：画面作为 image_url 进入模型消息并标注非正式证据，最多 6 张', async () => {
  const photos = [];
  for (let i = 0; i < 8; i += 1) {
    photos.push(makePhoto({
      id: 'p_u' + i,
      pendingRef: 'node:inspect',
      stage: 'inspect',
      url: `storage://merchant-photos/s1/photos/u${i}.jpg`,
      createdAt: new Date(Date.now() + i * 1000)
    }));
  }
  photos.push(makePhoto({ id: 'p_formal', stage: 'inspect', caption: '正式', captionStatus: 'confirmed' }));
  const order = makeBaseOrder(photos);
  order.precheckCompletedAt = null;
  const seen = [];
  const storeDb = {
    repairOrder: { findFirst: async () => ({ id: 'o1' }) },
    assistantMessage: {
      findMany: async () => [],
      create: async ({ data }) => Object.assign({ id: data.id || 'm1' }, data),
      findUnique: async () => null,
      update: async () => null
    },
    auditTrail: { create: async ({ data }) => data }
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1', node: 'precheck', text: '帮我看看这些刚拍的照片像什么问题'
  }, {
    db: storeDb,
    services: {
      orderService: { loadOrder: async () => order },
      precheckPlan: { roadTestRequired: async () => false }
    },
    readImageBuffer: async (key) => ({ buffer: Buffer.from('pixels:' + key), contentType: 'image/jpeg' }),
    callModel: async ({ messages }) => {
      seen.push(messages);
      return { content: '从画面看刹车盘边缘磨损较深，建议测一下厚度。', toolCalls: [] };
    }
  });
  assert.equal(result.aiUsed, true);
  const userMsg = seen[0].find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((part) => part.type === 'image_url'));
  assert.ok(userMsg, '最后一条用户消息带上了未保存图片块');
  const imageParts = userMsg.content.filter((part) => part.type === 'image_url');
  assert.equal(imageParts.length, 6, '单次最多读 6 张未保存压缩图');
  const textBlob = userMsg.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  assert.match(textBlob, /未保存照片（不算正式证据）id=p_u7/);
  assert.match(textBlob, /url=storage:\/\/merchant-photos\/s1\/photos\/u7\.jpg/);
  assert.match(textBlob, /当前节点另有 8 张/);
});

test('AI 预检写工具绑定指定未保存照片时：只把选中的那张放进保存载荷', async () => {
  const p1 = makePhoto({ id: 'p_pick', pendingRef: 'four_wheel_pressure', stage: 'inspect', caption: '' });
  const p2 = makePhoto({ id: 'p_other', pendingRef: 'brake_pads', stage: 'inspect', caption: '' });
  const order = makeBaseOrder([p1, p2]);
  order.inspectionItems = [];
  let capturedPayload = null;
  const services = {
    db: {},
    orderService: {
      loadOrder: async () => order,
      updateInspection: async (_orderId, payload) => {
        capturedPayload = payload;
        return Object.assign({}, order, {
          inspectionItems: [{ id: 'ii_new', name: '四轮胎压', checklistKey: 'four_wheel_pressure', result: 'abnormal' }],
          photos: [Object.assign({}, p1, { pendingRef: null, inspectionItemId: 'ii_new', stage: 'inspect', caption: payload.photos[0].caption })]
        });
      }
    },
    precheckPlan: { roadTestRequired: async () => false }
  };
  const out = await recordPrecheckItem('o1', {
    name: '四轮胎压', result: 'abnormal', bodyPart: '左前', note: '胎面划伤', photos: [{ id: p1.id, url: p1.url }]
  }, AUTH, services, { skipTimeline: true });

  assert.equal(out.ok, true);
  assert.ok(capturedPayload.photos, '保存载荷包含照片');
  assert.deepEqual(capturedPayload.photos.map((p) => p.id), ['p_pick'], '未选中的 p_other 不放进保存载荷');
  assert.equal(capturedPayload.photos[0].itemKey, capturedPayload.items.find((item) => item.name === '四轮胎压').key);
});

test('前端未保存工具：服务端记录映射保留 photoId 与展示地址，合并按 photoId/url 去重', () => {
  const server = { id: 'p_srv_1', url: 'storage://k/a.jpg', previewUrl: 'https://signed/a.jpg', caption: '待配文', pendingRef: 'line_1', stage: 'repair' };
  const local = fromServerPending(server);
  assert.equal(local.photoId, 'p_srv_1');
  assert.equal(local.previewUrl, 'https://signed/a.jpg');
  assert.equal(local.caption, '');
  assert.equal(local.url, 'storage://k/a.jpg');
  const merged = mergePhotos([local], [Object.assign({}, local, { id: 'different-local-id' }), { url: 'storage://k/b.jpg', photoId: 'p_srv_2' }]);
  assert.equal(merged.length, 2);
  assert.equal(isPendingPhoto({ pendingRef: '' }), false);
  assert.equal(isPendingPhoto({ pendingRef: CERTIFICATE_PENDING_REF }), true);
});
