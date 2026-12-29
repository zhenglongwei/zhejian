const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {
  workMissingEvidence,
  storedSharedFinishPhoto,
  normalizeSharedFinishPhotoId,
  assertAllWorkEvidence
} = require('../src/domain/evidence');
const workAssist = require('../src/services/work-assist-service');
const { workRequiresFinishPhoto } = require('../../constants/completion-checks');
const {
  cleanStation,
  effectiveFinishPhoto,
  shareableFinishPhoto,
  sharedWorks
} = require('../../constants/work-evidence');

const ROOT = path.resolve(__dirname, '../..');

function line(overrides = {}) {
  return Object.assign({
    id: 'l1', kind: 'repair', name: '更换空调滤芯', qty: 1,
    supplyType: 'parts', decision: 'agree'
  }, overrides);
}

function work(overrides = {}) {
  return Object.assign({
    id: 'w1', quoteLineId: 'l1', name: '更换空调滤芯', station: '1号举升机',
    completedAt: new Date('2026-12-19T01:00:00Z'), sharedFinishPhotoId: '',
    oldPartsStatus: 'not_applicable', note: '已更换'
  }, overrides);
}

function workPhoto(workId, kind, id, overrides = {}) {
  return Object.assign({
    id, workId, stage: 'repair', evidenceKind: kind,
    url: `storage://${id}.jpg`, captionStatus: 'confirmed'
  }, overrides);
}

function order(overrides = {}) {
  return Object.assign({
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', createdAt: new Date('2026-12-19T00:00:00Z'), lines: [] }],
    repairWorks: [],
    photos: []
  }, overrides);
}

function partsOrderWithShared() {
  const lines = [line(), line({ id: 'l2', name: '更换空气滤芯' })];
  const works = [
    work({ id: 'w1', quoteLineId: 'l1', name: '更换空调滤芯' }),
    work({ id: 'w2', quoteLineId: 'l2', name: '更换空气滤芯', completedAt: new Date('2026-12-19T02:00:00Z'), sharedFinishPhotoId: 'p_finish1' })
  ];
  const photos = [
    workPhoto('w1', 'finish', 'p_finish1'),
    workPhoto('w1', 'new_part', 'p_new1'),
    workPhoto('w2', 'new_part', 'p_new2')
  ];
  return order({ quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', createdAt: new Date('2026-12-19T00:00:00Z'), lines }], repairWorks: works, photos });
}

test('纯工时项目可免完工照；涉及安全部位的纯工时项目仍需完工照', () => {
  const labor = line({ id: 'l2', name: '清洗空调风道', supplyType: 'service' });
  const safety = line({ id: 'l3', name: '四轮定位', supplyType: 'service' });
  assert.equal(workRequiresFinishPhoto(labor), false);
  assert.equal(workRequiresFinishPhoto(safety), true, '转向与定位属于安全部位，不因纯工时而放宽');
  assert.equal(workRequiresFinishPhoto(line()), true, '含配件项目仍需完工照');

  const done = work({ id: 'w2', quoteLineId: 'l2', name: '清洗空调风道' });
  assert.deepEqual(workMissingEvidence(labor, done, []), [], '纯工时项目没有完工照也能完工');
  assert.deepEqual(workMissingEvidence(safety, work({ id: 'w3', quoteLineId: 'l3', name: '四轮定位' }), []), ['完工照']);
  assert.deepEqual(workMissingEvidence(line(), work(), []), ['完工 / 新件标识']);
});

test('同工位连续施工：只能沿用同一工位最近完工那一项的完工照', () => {
  const source = order({
    repairWorks: [
      work({ id: 'w1', quoteLineId: 'l1', completedAt: new Date('2026-12-19T01:00:00Z') }),
      work({ id: 'w2', quoteLineId: 'l2', name: '更换空气滤芯', completedAt: new Date('2026-12-19T02:00:00Z') }),
      work({ id: 'w3', quoteLineId: 'l3', name: '更换空调滤芯', completedAt: null })
    ],
    photos: [workPhoto('w1', 'finish', 'p_finish1'), workPhoto('w2', 'finish', 'p_finish2')]
  });
  const target = { workId: 'w3', station: '1号举升机' };
  const shareable = shareableFinishPhoto(source.photos, sharedWorks(source.repairWorks), target);
  assert.equal(shareable.source.id, 'w2', '只能取同一工位最近完工的那一项');
  assert.equal(shareable.photo.id, 'p_finish2');

  const pendingWork = source.repairWorks[2];
  assert.equal(normalizeSharedFinishPhotoId('p_finish2', source, pendingWork, '1号举升机'), 'p_finish2');
  assert.throws(() => normalizeSharedFinishPhotoId('p_finish1', source, pendingWork, '1号举升机'), /最近完工/);
  assert.throws(() => normalizeSharedFinishPhotoId('p_finish2', source, pendingWork, '2号举升机'), /同一工位/);
  assert.throws(() => normalizeSharedFinishPhotoId('p_finish2', source, pendingWork, ''), /请先填写本项工位/);
  assert.throws(() => normalizeSharedFinishPhotoId('p_missing', source, pendingWork, '1号举升机'), /已保存的完工照/);

  // 含配件项目的「完工 / 新件标识」合照同样可作为同工位共用完工照。
  const combined = order({
    repairWorks: source.repairWorks,
    photos: [workPhoto('w1', 'finish', 'p_finish1'), workPhoto('w2', 'work_result', 'p_result2')]
  });
  assert.equal(normalizeSharedFinishPhotoId('p_result2', combined, pendingWork, '1号举升机'), 'p_result2');

  const own = order({ repairWorks: [pendingWork], photos: [workPhoto('w3', 'finish', 'p_own')] });
  assert.throws(() => normalizeSharedFinishPhotoId('p_own', own, pendingWork, '1号举升机'), /不需要共用/);

  const unfinished = order({
    repairWorks: [work({ id: 'w9', quoteLineId: 'l9', name: '更换雨刮片', completedAt: null })],
    photos: [workPhoto('w9', 'finish', 'p_finish9')]
  });
  assert.throws(() => normalizeSharedFinishPhotoId('p_finish9', unfinished, pendingWork, '1号举升机'), /已完工项目/);
});

test('共用完工照只引用不复制；整单提交认可共用，引用失效则重新要求补拍', () => {
  const shared = partsOrderWithShared();
  assert.equal(storedSharedFinishPhoto(shared, shared.repairWorks[1]).id, 'p_finish1');
  assert.equal(shared.photos.filter((photo) => photo.id === 'p_finish1').length, 1, '原图只有一份，不复制');
  assert.equal(effectiveFinishPhoto(shared.photos, sharedWorks(shared.repairWorks), shared.repairWorks[1]).id, 'p_finish1');
  assert.doesNotThrow(() => assertAllWorkEvidence(shared));

  // 照片被否决或工位被改后，共用引用不再算留证。
  const rejected = partsOrderWithShared();
  rejected.photos[0].captionStatus = 'rejected';
  assert.equal(storedSharedFinishPhoto(rejected, rejected.repairWorks[1]), null);
  assert.throws(() => assertAllWorkEvidence(rejected), /完工照/);

  const moved = partsOrderWithShared();
  moved.repairWorks[1].station = '2号举升机';
  assert.equal(storedSharedFinishPhoto(moved, moved.repairWorks[1]), null);

  const cleared = partsOrderWithShared();
  cleared.repairWorks[1].sharedFinishPhotoId = '';
  assert.throws(() => assertAllWorkEvidence(cleared), /完工照/);
});

test('缺口提醒与放宽后的门槛一致：免拍项目和可共用的项目不再提示缺完工照', async () => {
  const db = { aiJudgment: { findMany: async () => [] } };
  const auth = { storeId: 's1', employeeId: 'u1' };
  const labor = line({ id: 'l2', name: '清洗空调风道', supplyType: 'service' });
  const parts = line();
  const base = order({
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', createdAt: new Date('2026-12-19T00:00:00Z'), lines: [parts, labor] }],
    repairWorks: [],
    photos: [],
    startedAt: new Date()
  });
  const view = await workAssist.getAssist('o1', auth, { client: db, order: base });
  const keys = view.gaps.map((gap) => `${gap.quoteLineId}:${gap.type}`).sort();
  assert.deepEqual(keys, ['l1:missing_finish', 'l1:missing_new_part', 'l1:missing_old_parts'],
    '纯工时项目不再提示缺完工照');

  // 同工位已有完工照可沿用时不再催促补拍。
  const shareable = partsOrderWithShared();
  shareable.startedAt = new Date();
  shareable.repairWorks[1].completedAt = null;
  const shareView = await workAssist.getAssist('o1', auth, { client: db, order: shareable });
  assert.deepEqual(shareView.gaps.filter((gap) => gap.quoteLineId === 'l2'), [],
    '可沿用同工位完工照的项目不再提示缺完工照');
});

function loadPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/work-evidence/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!target[parts[i]]) target[parts[i]] = {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['advisor'] }, env: 'api' } });
  global.wx = {
    showToast() {},
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectViewport() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(cb) { cb([null, null]); }
      };
      return query;
    },
    pageScrollTo() {}, previewImage() {}, navigateTo() {}
  };
  return page;
}

test('施工页：纯工时项目不再要求完工照，安全部位与配件项目照旧要求', () => {
  const page = loadPage();
  const labor = page.makeItem({ quotes: [], works: [], photos: [] }, line({ name: '清洗空调风道', supplyType: 'service' }), true);
  assert.equal(labor.requiresFinish, false);
  assert.equal(labor.missing.includes('完工照'), false);
  assert.equal(labor.groups.find((group) => group.kind === 'finish').required, false);
  labor.note = '已清洗空调风道';
  assert.deepEqual(page.computeLocalAudit(labor).missing, []);

  const safety = page.makeItem({ quotes: [], works: [], photos: [] }, line({ name: '四轮定位', supplyType: 'service' }), true);
  assert.equal(safety.requiresFinish, true);
  assert.ok(safety.missing.includes('完工照'));

  const parts = page.makeItem({ quotes: [], works: [], photos: [] }, line(), true);
  assert.equal(parts.requiresFinish, true);
  assert.ok(parts.missing.includes('完工 / 新件标识'));
  assert.equal(parts.groups.find((group) => group.kind === 'work_result').required, true);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /bindtap="useSharedFinish"/);
  assert.match(wxml, /onStationInput/);
  assert.match(wxml, /纯工时项目可免完工照/);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('施工页：填工位后出现可共用完工照，沿用只引用原图并可取消', async () => {
  const page = loadPage();
  const parts = line();
  const second = line({ id: 'l2', name: '更换空气滤芯' });
  const order = {
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', lines: [parts, second] }],
    works: [{ id: 'w1', quoteLineId: 'l1', name: '更换空调滤芯', station: '1号举升机', completedAt: Date.now() }],
    photos: [{
      id: 'p_finish1', workId: 'w1', evidenceKind: 'finish', url: 'storage://finish1.jpg',
      previewUrl: 'https://img.test/finish1.jpg', stage: 'repair', captionStatus: 'confirmed'
    }]
  };
  const item = page.makeItem(order, second, true);
  assert.equal(item.shareCandidate, null, '未填工位时不能共用');
  page.setData({ orderId: 'o1', order, items: [item], fieldErrors: {}, formErrors: [] });

  page.onStationInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: ' 1号举升机 ' } });
  assert.equal(page.data.items[0].station, '1号举升机');
  assert.equal(page.data.items[0].shareCandidate.photoId, 'p_finish1');
  assert.equal(page.data.items[0].shareCandidate.sourceName, '更换空调滤芯');

  const api = require('../../services/api');
  const originalSave = api.saveWorkEvidence;
  const originalScan = api.scanWorkAssist;
  const originalGet = api.getWorkAssist;
  let request = null;
  api.saveWorkEvidence = (orderId, payload) => {
    request = payload;
    return Promise.resolve({
      ...order,
      works: order.works.concat([{
        id: 'w2', quoteLineId: 'l2', name: '更换空气滤芯', station: payload.station,
        sharedFinishPhotoId: payload.sharedFinishPhotoId
      }])
    });
  };
  api.scanWorkAssist = () => Promise.resolve({ canAssist: false, gaps: [], notes: [], history: [] });
  api.getWorkAssist = () => Promise.resolve({ canAssist: false, gaps: [], notes: [], history: [] });
  try {
    page.useSharedFinish({ currentTarget: { dataset: { index: 0 } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(request.sharedFinishPhotoId, 'p_finish1');
    assert.equal(request.station, '1号举升机');
    assert.equal(request.complete, false);
    const refreshed = page.data.items[0];
    const finishGroup = refreshed.groups.find((group) => group.kind === 'work_result');
    assert.equal(finishGroup.photos.length, 1);
    assert.equal(finishGroup.photos[0].shared, true);
    assert.equal(refreshed.missing.includes('完工照'), false);
    assert.deepEqual(page.collectPhotos(refreshed), [], '共用引用不能当作新照片重复上传');

    page.clearSharedFinish({ currentTarget: { dataset: { index: 0 } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(request.sharedFinishPhotoId, '');
  } finally {
    api.saveWorkEvidence = originalSave;
    api.scanWorkAssist = originalScan;
    api.getWorkAssist = originalGet;
    delete global.Page; delete global.wx; delete global.getApp;
  }
});

test('工位口径：前后端共用同一套清洗与判定', () => {
  assert.equal(cleanStation('  1号 举升机 '), '1号 举升机');
  assert.equal(cleanStation(null), '');
  assert.equal(cleanStation('x'.repeat(80)).length, 40);
});
