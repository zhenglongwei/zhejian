const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

function loadPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../../pages/work-evidence/index.js');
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
  return page;
}

function setup(page) {
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['staff'] }, env: 'api' } });
  const store = {};
  const navigations = [];
  const toasts = [];
  global.wx = {
    showToast(options) { toasts.push(options && options.title); },
    previewImage() {},
    chooseMedia() {},
    getStorageSync(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ''; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
    navigateTo(options) { navigations.push(options && options.url); }
  };
  page._store = store;
  page._navigations = navigations;
  page._toasts = toasts;
  const order = { id: 'o1', startedAt: Date.now(), quotes: [], works: [], photos: [], qualityStatus: 'repairing' };
  const parts = page.makeItem(order, { id: 'l1', name: '更换前刹车片', qty: 1, supplyType: 'parts' }, true);
  const service = page.makeItem(order, { id: 'l2', name: '四轮定位', qty: 1, supplyType: 'service' }, true);
  page.setData({ orderId: 'o1', order, items: [parts, service], canWrite: true, locked: false });
  return page;
}

function assistView(overrides = {}) {
  return Object.assign({
    orderId: 'o1',
    canAssist: true,
    gaps: [],
    notes: [],
    photos: [],
    history: [],
    counts: {},
    drafted: 0,
    skipped: 0,
    failures: [],
    attributions: [],
    visionUsed: false
  }, overrides);
}

function pendingNote(overrides = {}) {
  return Object.assign({
    quoteLineId: 'l1',
    lineName: '更换前刹车片',
    note: '按报价项目施工，施工内容待补充',
    reason: '依据本单报价项目、配件信息与检测依据起草',
    confidenceLabel: '把握低',
    status: 'pending',
    statusLabel: '待确认',
    judgmentId: 'aj1'
  }, overrides);
}

function pendingGap(overrides = {}) {
  return Object.assign({
    judgmentId: 'ag1',
    type: 'missing_finish',
    typeLabel: '缺完工照',
    quoteLineId: 'l1',
    lineName: '更换前刹车片',
    title: '「更换前刹车片」缺完工照',
    reason: '该项目还没有上传完工照，完工确认前必须补齐',
    confidenceLabel: '把握高',
    status: 'pending',
    statusLabel: '待确认',
    requiresIndividualReview: false
  }, overrides);
}

function restore(api, originals) {
  Object.keys(originals).forEach((key) => { api[key] = originals[key]; });
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

test('留证页打开时不再自动起草施工说明，只刷新照片归属能力', async () => {
  const api = require('../../services/api');
  const originals = {
    getWorkAssist: api.getWorkAssist,
    draftWorkNotes: api.draftWorkNotes,
    saveWorkEvidence: api.saveWorkEvidence
  };
  let draftCalls = 0;
  let saves = 0;
  api.getWorkAssist = async () => assistView({ notes: [pendingNote()] });
  api.draftWorkNotes = async () => {
    draftCalls += 1;
    return assistView({ drafted: 1, notes: [pendingNote()] });
  };
  api.saveWorkEvidence = async () => { saves += 1; };
  const page = loadPage();
  try {
    setup(page);
    assert.equal(typeof page.maybeAutoDraftNotes, 'undefined');
    assert.equal(typeof page.decideNoteDraft, 'undefined');
    await page.refreshAssist();
    assert.equal(page.data.assist.canAssist, true);
    assert.equal(page.data.assist.notes, undefined, '不再接收说明初稿');
    assert.equal(page.data.items[0].note, '');
    assert.equal(page.data.items[0].noteDraft, undefined);
    assert.equal(draftCalls, 0);
    assert.equal(saves, 0);
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '手工施工记录' } });
    assert.equal(page.data.items[0].note, '手工施工记录');
  } finally {
    restore(api, originals);
  }
});

test('留证页不再展示顶部缺口提醒：不渲染缺口，也不扫描留痕', async () => {
  const api = require('../../services/api');
  const originals = { getWorkAssist: api.getWorkAssist, scanWorkAssist: api.scanWorkAssist };
  let scans = 0;
  api.getWorkAssist = async () => assistView({ gaps: [pendingGap()] });
  api.scanWorkAssist = async () => {
    scans += 1;
    return assistView({ gaps: [pendingGap()] });
  };
  const page = loadPage();
  try {
    setup(page);
    await page.refreshAssist();
    assert.equal(scans, 0, '打开页面不再扫描缺口');
    assert.equal(page.data.assist.gaps, undefined);
    assert.equal(page.data.assist.history, undefined);
    assert.equal(typeof page.decideGap, 'undefined');
    const file = path.resolve(__dirname, '../../pages/work-evidence/index.wxml');
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /AI 留证缺口提醒|assist-card|assist-gap|decideGap|assist\.gaps/);
  } finally {
    restore(api, originals);
  }
});

test('施工页保留逐项识图区域，AI 批量识别与顶部缺口提醒已移除，标签配平', () => {
  const file = path.resolve(__dirname, '../../pages/work-evidence/index.wxml');
  const source = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const pattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = pattern.exec(source))) {
    const token = match[0];
    if (token.endsWith('/>')) continue;
    if (token.startsWith('</')) assert.equal(stack.pop(), match[1]);
    else stack.push(match[1]);
  }
  assert.deepEqual(stack, []);
  assert.equal(/decideGap|assist-card|assist-gap|assist\.gaps|AI 留证缺口提醒/.test(source), false, '顶部缺口提醒已移除');
  assert.match(source, /bindtap="recognizeWorkNote"/);
  assert.match(source, /bindtap="applyNoteAiProposal"/);
  assert.match(source, /bindtap="ignoreNoteAiProposal"/);
  assert.match(source, /item\.noteAiProposal/);
  assert.equal(/AI 批量识别|让 AI 帮你识别图片，完成工单/.test(source), false, '留证页头部 AI 批量识别已删除');
  assert.equal(
    /chooseAttributionPhotos|decideAttribution|confirmOverride|attribution\.|newItems|goSupplementQuote|previewNewItemPhoto/.test(source),
    false,
    '批量识别与待报价新项目区域已移除'
  );
  assert.equal(/decideNoteDraft|item\.noteDraft|generateWorkNote/.test(source), false, '说明初稿入口已移除');
  assert.equal(/applyWorkNoteSuggestion/.test(source), false, '旧的点按钮起草入口已移除');
  assert.equal(/AI 照片归属|attribution-add|toggleAttributionPanel|上传照片，自动判断项目与用途/.test(source), false,
    '旧的 AI 照片归属入口与竖长上传按钮已重做');

  const js = fs.readFileSync(path.resolve(__dirname, '../../pages/work-evidence/index.js'), 'utf8');
  assert.equal(
    /chooseAttributionPhotos|requestAttribution|attributeWorkPhotos|createNewItemFromTray|onNewItemNameInput|removeNewItem|goSupplementQuote|previewNewItemPhoto/.test(js),
    false,
    '页面脚本不再保留批量识别与待报价新项目逻辑'
  );
  assert.equal(/work-pending-quote|workPendingQuote/.test(js), false, '施工页不再读写待报价新项目缓存');
});
