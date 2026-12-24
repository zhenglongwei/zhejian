const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

function setupWx() {
  const store = {};
  let writes = 0;
  global.wx = {
    getStorageSync(key) {
      return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : '';
    },
    setStorageSync(key, value) {
      store[key] = value;
      writes += 1;
    },
    removeStorageSync(key) {
      delete store[key];
    },
    showToast() {}
  };
  return { store, get writes() { return writes; } };
}

function makePage(orderId, data) {
  return {
    data: Object.assign({ orderId }, data || {}),
    setData(patch, callback) {
      Object.keys(patch).forEach((key) => {
        const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
        let target = this.data;
        for (let i = 0; i < parts.length - 1; i += 1) {
          target[parts[i]] = target[parts[i]] || {};
          target = target[parts[i]];
        }
        target[parts[parts.length - 1]] = patch[key];
      });
      if (callback) callback();
    }
  };
}

// 加载小程序 Page 定义为可调用的普通对象（与现有 caption 测试同模式）
function loadPage(relPath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, relPath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        target[parts[i]] = target[parts[i]] || {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  delete global.Page;
  return page;
}

function fakeDraft() {
  return { markApplied() {}, schedule() {}, flush() {}, clear() {}, read() { return null; } };
}

const orderDraft = require('../../utils/order-draft');

test('flush 写入草稿，key 按节点+工单隔离，含版本与服务端时间戳', () => {
  setupWx();
  const order = { updatedAt: '2024-01-01T00:00:00Z' };
  const page = makePage('o1', { note: 'hello', amount: 10 });
  const draft = orderDraft.create(page, {
    node: 'quote', keys: ['note', 'amount'], getOrder: () => order, isLocked: () => false
  });
  draft.flush();
  const stored = global.wx.getStorageSync('zj:order_draft_quote_o1');
  assert.ok(stored, '应写入 storage');
  assert.equal(stored.version, orderDraft.VERSION);
  assert.equal(stored.payload.note, 'hello');
  assert.equal(stored.payload.amount, 10);
  assert.equal(stored.serverUpdatedAt, '2024-01-01T00:00:00Z');
  // 另一节点/工单互不干扰
  assert.equal(global.wx.getStorageSync('zj:order_draft_completion_o1'), '');
  assert.equal(global.wx.getStorageSync('zj:order_draft_quote_o2'), '');
});

test('schedule 防抖：300ms 内多次变更只落盘最后一次', async () => {
  const wx = setupWx();
  const page = makePage('o2', { note: 'a' });
  const draft = orderDraft.create(page, { node: 'quote', keys: ['note'], getOrder: () => null, isLocked: () => false });
  draft.schedule();
  page.data.note = 'b'; draft.schedule();
  page.data.note = 'c'; draft.schedule();
  assert.equal(wx.writes, 0, '防抖窗口内不应立即写入');
  await new Promise((resolve) => setTimeout(resolve, 380));
  assert.equal(wx.writes, 1, '防抖后只写入一次');
  assert.equal(global.wx.getStorageSync('zj:order_draft_quote_o2').payload.note, 'c');
});

test('相同内容重复 flush 不重复写入（签名去重）', () => {
  const wx = setupWx();
  const page = makePage('o3', { note: 'x' });
  const draft = orderDraft.create(page, { node: 'quote', keys: ['note'], getOrder: () => null, isLocked: () => false });
  draft.flush();
  draft.flush();
  assert.equal(wx.writes, 1, '同内容不应重写');
  page.data.note = 'y';
  draft.flush();
  assert.equal(wx.writes, 2);
  assert.equal(global.wx.getStorageSync('zj:order_draft_quote_o3').payload.note, 'y');
});

test('clear 移除草稿', () => {
  const wx = setupWx();
  const page = makePage('o4', { note: 'x' });
  const draft = orderDraft.create(page, { node: 'quote', keys: ['note'], getOrder: () => null, isLocked: () => false });
  draft.flush();
  assert.ok(wx.store['zj:order_draft_quote_o4']);
  draft.clear();
  assert.equal(wx.store['zj:order_draft_quote_o4'], undefined);
});

test('锁定时不写入也不恢复', () => {
  const wx = setupWx();
  const page = makePage('o5', { note: 'x' });
  const draft = orderDraft.create(page, { node: 'quote', keys: ['note'], getOrder: () => null, isLocked: () => true });
  draft.flush();
  draft.schedule();
  assert.equal(wx.writes, 0, '锁定时 schedule/flush 都不应写');
  assert.equal(draft.apply(), false);
});

test('read 忽略版本不匹配的旧草稿', () => {
  const wx = setupWx();
  wx.store['zj:order_draft_quote_old'] = { version: 1, payload: { note: 'legacy' } };
  const page = makePage('old', { note: '' });
  const draft = orderDraft.create(page, { node: 'quote', keys: ['note'], getOrder: () => null, isLocked: () => false });
  assert.equal(draft.read(), null, '版本 1 的旧草稿应被忽略');
});

test('shouldUseDraft 判定各分支', () => {
  const draft = { version: 2, serverUpdatedAt: '2024-06-01T00:00:00Z', payload: {} };
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: '2024-06-01T00:00:00Z' }, false), true, '同时间应采用');
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: '2024-06-01T00:00:00Z' }, true), false, '锁定不采用');
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: 'x', deliveredAt: 'x' }, false), false, '已交车不采用');
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: 'x', cancelledAt: 'x' }, false), false, '已取消不采用');
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: '2024-06-02T00:00:00Z' }, false), false, '服务端更新不采用');
  assert.equal(orderDraft.shouldUseDraft(draft, { updatedAt: '2024-05-31T00:00:00Z' }, false), true, '服务端更旧应采用');
  assert.equal(orderDraft.shouldUseDraft(null, { updatedAt: 'x' }, false), false, '无草稿不采用');
  assert.equal(orderDraft.shouldUseDraft(draft, null, false), false, '无工单不采用');
});

test('apply 把草稿 payload 覆盖回新页面实例的 data', () => {
  const wx = setupWx();
  const order = { updatedAt: '2024-01-01T00:00:00Z' };
  const page1 = makePage('o6', { note: '', amount: 0 });
  const d1 = orderDraft.create(page1, { node: 'quote', keys: ['note', 'amount'], getOrder: () => order, isLocked: () => false });
  page1.data.note = 'recovered';
  page1.data.amount = 99;
  d1.flush();

  // 模拟退出后重进：新实例 data 为空
  const page2 = makePage('o6', { note: '', amount: 0 });
  const d2 = orderDraft.create(page2, { node: 'quote', keys: ['note', 'amount'], getOrder: () => order, isLocked: () => false });
  assert.equal(d2.apply(), true);
  assert.equal(page2.data.note, 'recovered');
  assert.equal(page2.data.amount, 99);
  // 恢复后同内容不应再触发写入
  const writesBefore = wx.writes;
  d2.flush();
  assert.equal(wx.writes, writesBefore, '恢复后签名同步，flush 不重写');
});

test('apply 在服务端已更新时不覆盖（防多端冲突）', () => {
  setupWx();
  const page1 = makePage('o7', { note: 'old' });
  const d1 = orderDraft.create(page1, { node: 'quote', keys: ['note'], getOrder: () => ({ updatedAt: '2024-01-01T00:00:00Z' }), isLocked: () => false });
  d1.flush();
  // 另一设备更新了工单，updatedAt 变新
  const page2 = makePage('o7', { note: 'server-new' });
  const d2 = orderDraft.create(page2, { node: 'quote', keys: ['note'], getOrder: () => ({ updatedAt: '2024-02-01T00:00:00Z' }), isLocked: () => false });
  assert.equal(d2.apply(), false, '服务端更新时不应恢复旧草稿');
  assert.equal(page2.data.note, 'server-new');
});

test('customSnapshot 替代 keys 生成自定义载荷', () => {
  setupWx();
  const page = makePage('o8', { items: [{ note: 'a' }, { note: 'b' }] });
  const draft = orderDraft.create(page, {
    node: 'work',
    getOrder: () => null,
    isLocked: () => false,
    customSnapshot: () => ({ items: page.data.items.map((item) => ({ note: item.note })) })
  });
  draft.flush();
  assert.deepEqual(global.wx.getStorageSync('zj:order_draft_work_o8').payload, { items: [{ note: 'a' }, { note: 'b' }] });
});

test('施工凭证：serializeDraftItems 仅序列化未保存内容', () => {
  setupWx();
  const page = loadPage('../../pages/work-evidence/index.js');
  page.draft = fakeDraft();
  page.data.orderId = 'w1';
  page.data.items = [
    {
      quoteLineId: 'L1', note: '换了机油', oldPartsStatus: 'take', oldPartsNote: '',
      groups: [
        { kind: 'old_part', photos: [
          { clientId: 'p1', url: 'http://x/a.jpg', previewUrl: 'http://x/a.jpg', saved: false, uploadError: false },
          { clientId: 'p2', url: '', saved: false, uploading: true } // 上传中无 url 不缓存
        ] },
        { kind: 'process', photos: [] }
      ]
    },
    // 完全空的项不序列化
    { quoteLineId: 'L2', note: '', oldPartsStatus: '', oldPartsNote: '', groups: [{ kind: 'old_part', photos: [] }] }
  ];
  const snap = page.serializeDraftItems();
  assert.equal(snap.items.length, 1, '空内容项不应序列化');
  assert.equal(snap.items[0].note, '换了机油');
  assert.equal(snap.items[0].oldPartsStatus, 'take');
  assert.equal(snap.items[0].photos.length, 1, '上传中无 url 的照片不缓存');
  assert.equal(snap.items[0].photos[0].url, 'http://x/a.jpg');
});

test('施工凭证：applyDraftItems 按 quoteLineId 恢复，相同 url 照片去重', () => {
  setupWx();
  const page = loadPage('../../pages/work-evidence/index.js');
  page.draft = fakeDraft();
  page.data.orderId = 'w2';
  const snap = {
    items: [{
      quoteLineId: 'L1', note: '换了机油', oldPartsStatus: 'take', oldPartsNote: '旧件给车主',
      photos: [{ kind: 'old_part', url: 'http://x/a.jpg', previewUrl: 'http://x/a.jpg', clientId: 'p1' }]
    }]
  };
  // 重进：服务端返回该项无 note，且已有一张同 url 已存照片
  page.data.items = [
    {
      quoteLineId: 'L1', note: '', oldPartsStatus: '', oldPartsNote: '',
      groups: [{ kind: 'old_part', photos: [{ clientId: 'srv1', url: 'http://x/a.jpg', saved: true }] }]
    },
    { quoteLineId: 'L2', note: '', oldPartsStatus: '', oldPartsNote: '', groups: [{ kind: 'old_part', photos: [] }] }
  ];
  const changed = page.applyDraftItems({ version: 2, payload: snap });
  assert.equal(changed, true);
  assert.equal(page.data.items[0].note, '换了机油');
  assert.equal(page.data.items[0].oldPartsNote, '旧件给车主');
  assert.equal(page.data.items[0].groups[0].photos.length, 1, '相同 url 的已存照片不应重复添加');
  assert.equal(page.data.items[1].note, '', '无草稿的项不受影响');
});

test('施工凭证：applyDraftItems 恢复未保存照片后同步刷新可见列表', () => {
  setupWx();
  const page = loadPage('../../pages/work-evidence/index.js');
  page.draft = fakeDraft();
  page.data.orderId = 'w3';
  page.data.order = { works: [], photos: [] };
  global.wx.getFileSystemManager = () => ({ accessSync() {} });
  page.data.items = [{
    quoteLineId: 'L1', note: '', oldPartsStatus: '', oldPartsNote: '',
    groups: [
      { kind: 'finish', photos: [], visiblePhotos: [], hiddenPhotoCount: 0, expanded: false },
      { kind: 'assembly', photos: [], visiblePhotos: [], hiddenPhotoCount: 0, expanded: false }
    ]
  }];
  const changed = page.applyDraftItems({
    version: 2,
    payload: {
      items: [{
        quoteLineId: 'L1',
        photos: Array.from({ length: 4 }, (_, index) => ({
          kind: 'finish',
          url: `storage://f${index}.jpg`,
          previewUrl: `https://img.test/f${index}.jpg`,
          clientId: `p${index}`
        })),
        pendingPhotos: [{
          kind: 'assembly',
          localPath: 'wxfile://tmp/pending.jpg',
          previewUrl: 'wxfile://tmp/pending.jpg',
          clientId: 'pend1'
        }]
      }]
    }
  });
  assert.equal(changed, true);
  const finish = page.data.items[0].groups.find((group) => group.kind === 'finish');
  assert.equal(finish.photos.length, 4);
  assert.equal(finish.visiblePhotos.length, 3, '默认只显示前三张');
  assert.equal(finish.visiblePhotos[0].clientId, 'p0', '恢复的照片不用等再次上传就能显示');
  assert.equal(finish.hiddenPhotoCount, 1);
  const assembly = page.data.items[0].groups.find((group) => group.kind === 'assembly');
  assert.equal(assembly.photos.length, 1);
  assert.equal(assembly.visiblePhotos.length, 1, '待上传照片恢复后也要进入可见列表');
  assert.equal(assembly.visiblePhotos[0].clientId, 'pend1');
});

test('交车：serializeDraftData 序列化表单字段、报告段落与未保存照片', () => {
  setupWx();
  const page = loadPage('../../pages/handover/index.js');
  page.draft = fakeDraft();
  page.data.orderId = 'h1';
  page.data.delivered = false;
  page.data.reportSections = [
    { key: 'completed', value: '已完成保养', confirmed: true, usedAi: false, draft: '', draftReason: '', draftIsLocal: false },
    { key: 'warranty', value: '', confirmed: false, usedAi: true, draft: 'AI 草稿', draftReason: '请核对', draftIsLocal: false }
  ];
  page.data.photos = [
    { clientId: 'ph1', url: 'http://x/d.jpg', previewUrl: 'http://x/d.jpg', evidenceKind: 'delivery', saved: false, uploadError: false },
    { clientId: 'ph2', url: '', saved: false, uploading: true } // 无 url 不缓存
  ];
  page.data.oldParts = 'keep';
  page.data.cleaned = true;
  page.data.warrantyNote = '三月质保';
  page.data.finalMileage = '12345';
  page.data.note = '车主已接车';

  const snap = page.serializeDraftData();
  assert.equal(snap.oldParts, 'keep');
  assert.equal(snap.cleaned, true);
  assert.equal(snap.warrantyNote, '三月质保');
  assert.equal(snap.finalMileage, '12345');
  assert.equal(snap.sections.length, 2);
  assert.equal(snap.sections[0].value, '已完成保养');
  assert.equal(snap.sections[1].draft, 'AI 草稿');
  assert.equal(snap.photos.length, 1);
  assert.equal(snap.photos[0].url, 'http://x/d.jpg');
});

test('交车：applyDraftData 恢复表单、段落与照片，不重复追加已存在照片', () => {
  setupWx();
  const page = loadPage('../../pages/handover/index.js');
  page.draft = fakeDraft();
  page.data.orderId = 'h2';
  page.data.delivered = false;
  const snap = {
    oldParts: 'keep', cleaned: true, settled: true, pendingConfirmed: true,
    warrantyConfirmed: true, ownerConfirmed: true, warrantyNote: '三月质保',
    finalMileage: '12345', fuelLevel: '半箱', note: '车主已接车',
    sections: [
      { key: 'completed', value: '已完成保养', confirmed: true, usedAi: false, draft: '', draftReason: '', draftIsLocal: false },
      { key: 'warranty', value: '质保内容', confirmed: true, usedAi: false, draft: '', draftReason: '', draftIsLocal: false }
    ],
    photos: [{ kind: undefined, url: 'http://x/d.jpg', previewUrl: 'http://x/d.jpg', evidenceKind: 'delivery', clientId: 'ph1' }]
  };
  // 重进：服务端已存一张同 url 照片
  page.data.reportSections = [
    { key: 'completed', field: 'completedItems', required: false, value: '', confirmed: false, usedAi: false, draft: '', draftReason: '', draftIsLocal: false },
    { key: 'warranty', field: 'warrantyNote', required: true, value: '', confirmed: false, usedAi: false, draft: '', draftReason: '', draftIsLocal: false }
  ];
  page.data.photos = [{ clientId: 'srv', url: 'http://x/d.jpg', previewUrl: 'http://x/d.jpg', saved: true }];
  page.data.oldParts = 'take'; page.data.cleaned = false; page.data.warrantyNote = '';
  page.data.finalMileage = ''; page.data.fuelLevel = ''; page.data.note = '';

  const changed = page.applyDraftData({ version: 2, payload: snap });
  assert.equal(changed, true);
  assert.equal(page.data.oldParts, 'keep');
  assert.equal(page.data.cleaned, true);
  assert.equal(page.data.warrantyNote, '三月质保');
  assert.equal(page.data.finalMileage, '12345');
  assert.equal(page.data.reportSections[0].value, '已完成保养');
  assert.equal(page.data.reportConfirmedCount, 1, '恢复后只统计强制质保段；可选完成段不计入');
  assert.equal(page.data.photos.length, 1, '相同 url 照片不重复追加');
});
