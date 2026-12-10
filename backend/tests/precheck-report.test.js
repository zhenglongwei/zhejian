const test = require('node:test');
const assert = require('node:assert/strict');
const { HANDLING_META, handlingLabel } = require('../../constants/precheck-report');
const { adviceHashOf, isItemLockedByQuoteReport, buildOwnerAdviceDraft } = require('../src/domain/precheck-advice');
const reportService = require('../src/services/precheck-report-service');
const { buildSnapshot, assertCanPublish, adviceState } = reportService;
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');
const ownerService = require('../src/services/owner-service');

function item(overrides = {}) {
  const base = {
    id: 'i1', name: '刹车片/刹车盘厚度', groupName: '举升底盘', checklistKey: 'brake_thickness',
    result: 'abnormal', handling: 'now', bodyPart: '左前刹车片', note: '剩余约 3mm',
    ownerAdvice: '建议本次检查并确认维修方案，处理后复检制动效果。',
    ownerAdviceStatus: 'confirmed', ownerAdviceHash: '', photos: []
  };
  base.ownerAdviceHash = adviceHashOf(base);
  return { ...base, ...overrides };
}

function order(items) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', intakeMileage: 32000,
    ownerRequest: '刹车有异响', precheckMode: 'quick', precheckCompletedAt: new Date('2026-12-09T02:00:00Z'),
    createdAt: new Date('2026-12-09T01:00:00Z'), updatedAt: new Date('2026-12-09T02:00:00Z'),
    store: { name: '测试门店', phone: '0571-12345678' }, vehicle: { brand: '测试', model: '车型' },
    inspectionItems: items, photos: []
  };
}

test('三类处理结论使用直白中文且存储 key 不变', () => {
  assert.equal(handlingLabel('now'), '现在必须做');
  assert.equal(handlingLabel('suggest'), '可以再等等');
  assert.equal(handlingLabel('observe'), '暂时不用管');
  assert.deepEqual(Object.keys(HANDLING_META), ['now', 'suggest', 'observe']);
});

test('理由随部位、现象或结论变化而需要重新核对', () => {
  const current = item();
  assert.equal(adviceState(current).confirmed, true);
  const changedNote = { ...current, note: '剩余约 1mm' };
  assert.equal(adviceState(changedNote).needsReview, true);
  const changedHandling = { ...current, handling: 'observe' };
  assert.equal(adviceState(changedHandling).needsReview, true);
  const changedPart = { ...current, bodyPart: '右前刹车片' };
  assert.equal(adviceState(changedPart).needsReview, true);
});

test('草稿不覆盖已确认理由，并按项目和结论生成有边界的建议', () => {
  const current = item();
  const draft = buildOwnerAdviceDraft(current);
  assert.match(draft, /制动系统/);
  assert.match(draft, /本次/);
  assert.ok(draft.length <= 300);
  const observe = buildOwnerAdviceDraft({ ...current, handling: 'observe' });
  assert.match(observe, /暂不要求立即施工|先观察/);
  assert.notEqual(draft, observe);
});

test('发布必须完成预检且所有异常理由与当前事实匹配', () => {
  assert.throws(() => assertCanPublish({ ...order([item()]), precheckCompletedAt: null }), /请先完成预检/);
  assert.throws(() => assertCanPublish(order([item({ ownerAdviceStatus: 'draft' })])), /请先核对异常项/);
  assert.throws(() => assertCanPublish(order([item({ handling: '' })])), /请先核对异常项/);
  assert.throws(() => assertCanPublish(order([item({ note: '现象已改变' })])), /请先核对异常项/);
  assert.doesNotThrow(() => assertCanPublish(order([item()])));
});

test('报告保留三类问题、正常、未检查和不适用，不把未检查算作正常', () => {
  const items = [
    item(),
    item({ id: 'i2', name: '电瓶状态', checklistKey: 'battery', handling: 'suggest', ownerAdviceHash: '' }),
    item({ id: 'i3', name: '排气管', checklistKey: 'exhaust', handling: 'observe', ownerAdviceHash: '' }),
    { id: 'i4', name: '远近光', groupName: '车外环检', result: 'normal', handling: '' },
    { id: 'i5', name: '变速箱渗油', groupName: '举升底盘', result: '', handling: '' },
    { id: 'i6', name: '传动轴护套', groupName: '举升底盘', result: 'na', handling: '', note: '未举升' }
  ];
  items.slice(1, 3).forEach((entry) => { entry.ownerAdviceHash = adviceHashOf(entry); });
  const snapshot = buildSnapshot(order(items));
  const missingHandling = buildSnapshot(order([item({ handling: '' })]));
  assert.equal(missingHandling.groups.some((group) => group.key === 'unclassified' && group.items.length === 1), true);
  assert.equal(snapshot.summary.abnormal, 3);
  assert.equal(snapshot.summary.now, 1);
  assert.equal(snapshot.summary.suggest, 1);
  assert.equal(snapshot.summary.observe, 1);
  assert.equal(snapshot.summary.normal, 1);
  assert.equal(snapshot.summary.unchecked, 2);
  assert.equal(snapshot.groups.length, 3);
  const names = snapshot.unchecked.map((entry) => entry.name);
  assert.ok(names.includes('变速箱渗油'));
  assert.ok(names.includes('传动轴护套'));
  assert.ok(!snapshot.normal.some((entry) => entry.name === '变速箱渗油'));
  assert.match(snapshot.notice, /不替代必要的拆检/);
  assert.equal(snapshot.store.phone, '0571-12345678');
});

test('只有进入已报价报告版本的原异常项被锁定，新发现仍可补理由', () => {
  const original = item();
  const added = item({ id: 'i-new', name: '新发现', checklistKey: '' });
  const snapshot = buildSnapshot(order([original]));
  const orderWithQuote = {
    quotes: [{ precheckReportId: 'pr1' }],
    precheckReports: [{ id: 'pr1', snapshot }]
  };
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, original), true);
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, added), false);
  orderWithQuote.quotes = [{ precheckReportId: '' }];
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, original), false);
});

test('precheck 车主链接使用独立 scope，不能改作报价或交车报告凭证', async () => {
  const link = createOwnerToken({ id: 'o1', storeId: 's1' }, 'precheck');
  const payload = verifyOwnerToken(link.token);
  assert.equal(payload.scope, 'precheck');
  assert.match(link.path, /^\/pages\/owner\/precheck\/index\?token=/);
  await assert.rejects(() => ownerService.getQuote(link.token, ''), (error) => error.status === 403 && error.code === 'OWNER_SCOPE_FORBIDDEN');
  await assert.rejects(() => ownerService.getReport(link.token), (error) => error.status === 403 && error.code === 'OWNER_SCOPE_FORBIDDEN');
});

test('旧报告照片使用快照稳定定位，不随当前照片替换而串图，输出剔除内部 key', async () => {
  const current = item();
  const raw = buildSnapshot(order([current]), {}, { signedPhotos: false });
  raw.groups[0].items[0].photos = [{ id: 'p1', stableKey: 'merchant-photos/s1/original.jpg', caption: '原始证据' }];
  const orderWithReport = {
    storeId: 's1', photos: [{ id: 'p1', url: 'merchant-photos/s1/replacement.jpg' }],
    precheckReports: [{ id: 'pr1', version: 1, publishedAt: new Date(), snapshot: raw }]
  };
  const result = await reportService.getReportForOwner(orderWithReport, 'pr1');
  const photo = result.groups[0].items[0].photos[0];
  assert.match(photo.url, /original\.jpg|signature=|sign=/);
  assert.equal(photo.url.includes('replacement.jpg'), false);
  assert.equal(JSON.stringify(result).includes('stableKey'), false);
  assert.equal(JSON.stringify(result).includes('storage://'), false);
});

test('报告快照不包含内部员工、openid、成本或存储 key', () => {
  const snapshot = buildSnapshot(order([item()]));
  const serialized = JSON.stringify(snapshot);
  for (const forbidden of ['openid', 'employeeId', 'costCents', 'storage://', 'ownerAdviceHash']) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});
