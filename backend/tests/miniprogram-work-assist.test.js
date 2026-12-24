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

function trayPhoto(overrides = {}) {
  return Object.assign({
    clientId: 'attr_1',
    url: 'storage://merchant-photos/s1/repair/a.jpg',
    previewUrl: 'https://img/a.jpg',
    localPath: '',
    uploading: false,
    uploadError: false,
    requested: false,
    proposal: null,
    judgmentId: '',
    status: '',
    statusLabel: '',
    reason: '',
    confidenceLabel: '',
    decidedByName: '',
    unassignedReason: '',
    description: '',
    outOfScope: false,
    suggestedName: ''
  }, overrides);
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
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

test('照片自动归属：匹配已有项目后直接落入对应分组，仍需店员保存', async () => {
  const api = require('../../services/api');
  const originals = {
    attributeWorkPhotos: api.attributeWorkPhotos,
    decideWorkAssist: api.decideWorkAssist,
    getWorkAssist: api.getWorkAssist
  };
  let attributePayload = null;
  let decided = null;
  api.attributeWorkPhotos = async (orderId, payload) => {
    attributePayload = payload;
    return assistView({
      attributions: [{
        clientId: 'attr_1',
        url: 'storage://merchant-photos/s1/repair/a.jpg',
        proposal: {
          quoteLineId: 'l1',
          lineName: '更换前刹车片',
          evidenceKind: 'new_part',
          kindLabel: '新件 / 配件身份'
        },
        unassignedReason: '',
        judgmentId: 'ap1',
        status: 'pending',
        statusLabel: '待确认',
        reason: '画面可见新件包装，属于更换前刹车片的新件 / 配件身份',
        confidenceLabel: '把握高',
        requiresIndividualReview: false
      }]
    });
  };
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'accepted' }, assist: assistView() };
  };
  api.getWorkAssist = async () => assistView();
  const page = loadPage();
  try {
    setup(page);
    page.setData({ 'attribution.tray': [trayPhoto()] });
    await page.requestAttribution();
    assert.equal(attributePayload.photos.length, 1);
    assert.equal(attributePayload.photos[0].clientId, 'attr_1');
    assert.equal(decided.judgmentId, 'ap1');
    assert.equal(decided.payload.action, 'accept');
    const group = page.data.items[0].groups.find((entry) => entry.kind === 'new_part');
    assert.equal(group.photos.length, 1);
    assert.equal(group.photos[0].url, 'storage://merchant-photos/s1/repair/a.jpg');
    assert.equal(group.photos[0].saved, false, '直接归入不等于保存，照片仍待店员保存');
    assert.equal(page.data.attribution.tray.length, 0, '匹配照片归入后不再留在待归属列表');
  } finally {
    restore(api, originals);
  }
});

test('改判与手动选择：改判写留痕判断；AI 未给出归属的照片由店员直接指定', async () => {
  const api = require('../../services/api');
  const originals = { decideWorkAssist: api.decideWorkAssist, scanWorkAssist: api.scanWorkAssist };
  let decideCalls = 0;
  let decided = null;
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decideCalls += 1;
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'rejected' }, assist: assistView() };
  };
  api.scanWorkAssist = async () => assistView();
  const page = loadPage();
  try {
    setup(page);
    page.setData({
      'attribution.tray': [
        trayPhoto({ judgmentId: 'ap1', status: 'pending', proposal: { quoteLineId: 'l1', lineName: '更换前刹车片', evidenceKind: 'finish', kindLabel: '完工效果' } }),
        trayPhoto({ clientId: 'attr_2', url: 'storage://merchant-photos/s1/repair/b.jpg', unassignedReason: 'AI 暂时无法识别图片内容：可加入已有项目，或新建项目后按需增项报价' })
      ]
    });

    page.openOverridePicker({ currentTarget: { dataset: { clientId: 'attr_1' } } });
    assert.equal(page.data.attribution.pickerLines.length, 2);
    page.pickOverrideLine({ currentTarget: { dataset: { lineId: 'l2' } } });
    assert.deepEqual(page.data.attribution.pickerKinds.map((option) => option.kind), ['before', 'assembly', 'torque', 'finish']);
    page.pickOverrideKind({ currentTarget: { dataset: { kind: 'finish' } } });
    page.confirmOverride();
    await flush();
    await flush();
    assert.equal(decideCalls, 1);
    assert.equal(decided.payload.action, 'override');
    assert.equal(decided.payload.quoteLineId, 'l2');
    assert.equal(decided.payload.evidenceKind, 'finish');
    const serviceGroup = page.data.items[1].groups.find((entry) => entry.kind === 'finish');
    assert.equal(serviceGroup.photos.length, 1);
    assert.equal(page.data.attribution.tray.length, 1);

    // AI 没有给出归属的照片：店员直接指定，不产生判断记录。
    page.openOverridePicker({ currentTarget: { dataset: { clientId: 'attr_2' } } });
    page.pickOverrideLine({ currentTarget: { dataset: { lineId: 'l1' } } });
    page.pickOverrideKind({ currentTarget: { dataset: { kind: 'old_part' } } });
    page.confirmOverride();
    await flush();
    await flush();
    assert.equal(decideCalls, 1, '没有 AI 判断的照片不写判断');
    const partsGroup = page.data.items[0].groups.find((entry) => entry.kind === 'old_part');
    assert.equal(partsGroup.photos.length, 1);
    assert.equal(page.data.attribution.tray.length, 0);
  } finally {
    restore(api, originals);
  }
});

test('归属失败时给出可理解提示，不影响手工上传与保存', async () => {
  const api = require('../../services/api');
  const original = api.attributeWorkPhotos;
  api.attributeWorkPhotos = async () => { throw new Error('AI 归属暂不可用'); };
  const page = loadPage();
  try {
    setup(page);
    page.setData({ 'attribution.tray': [trayPhoto()] });
    await page.requestAttribution();
    assert.match(page.data.attribution.message, /新建项目/);
    assert.equal(page.data.attribution.attributing, false);
    assert.equal(page.data.attribution.tray.length, 1, '照片留在待归属列表，店员可手动选择');
    assert.match(page.data.attribution.tray[0].unassignedReason, /新建项目/);
  } finally {
    api.attributeWorkPhotos = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('照片自动归属展示识别内容与范围外提醒；新建项目保存到本机并可跳增项报价', async () => {
  const api = require('../../services/api');
  const workPendingQuote = require('../../utils/work-pending-quote');
  const originals = {
    attributeWorkPhotos: api.attributeWorkPhotos,
    getWorkAssist: api.getWorkAssist,
    decideWorkAssist: api.decideWorkAssist
  };
  api.attributeWorkPhotos = async () => assistView({
    attributions: [
      {
        clientId: 'attr_1',
        url: 'storage://merchant-photos/s1/repair/a.jpg',
        proposal: {
          quoteLineId: 'l1', lineName: '更换前刹车片', evidenceKind: 'finish', kindLabel: '完工效果'
        },
        description: '装好的前刹车片与车轮',
        outOfScope: false,
        suggestedName: '',
        unassignedReason: '',
        judgmentId: 'ap1',
        status: 'pending',
        statusLabel: '待确认',
        reason: '画面是刹车片完工状态',
        confidenceLabel: '把握高'
      },
      {
        clientId: 'attr_2',
        url: 'storage://merchant-photos/s1/repair/b.jpg',
        proposal: null,
        description: '举升机旁准备更换的刹车油瓶',
        outOfScope: true,
        suggestedName: '更换刹车油',
        unassignedReason: '画面不属于本单施工项目：可能是识别有误，也可能是超出施工范围的项目',
        judgmentId: '',
        status: '',
        statusLabel: '',
        reason: '画面是刹车油瓶，不在已列项目里',
        confidenceLabel: '把握中'
      }
    ]
  });
  api.getWorkAssist = async () => assistView();
  let decided = null;
  let decideCalls = 0;
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decideCalls += 1;
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'rejected' }, assist: assistView() };
  };
  const page = loadPage();
  try {
    setup(page);
    page.setData({
      'attribution.tray': [
        trayPhoto(),
        trayPhoto({ clientId: 'attr_2', url: 'storage://merchant-photos/s1/repair/b.jpg', previewUrl: 'https://img/b.jpg' })
      ]
    });
    await page.requestAttribution();
    const outside = page.data.attribution.tray[0];
    assert.equal(outside.clientId, 'attr_2', '匹配照片直接归入项目，范围外照片留在待归属');
    assert.equal(outside.description, '举升机旁准备更换的刹车油瓶');
    assert.equal(outside.outOfScope, true);
    assert.equal(outside.suggestedName, '更换刹车油');
    assert.match(outside.unassignedReason, /不属于本单施工项目/);
    assert.equal(decided && decided.payload.action, 'accept');
    const matchedGroup = page.data.items[0].groups.find((entry) => entry.kind === 'finish');
    assert.equal(matchedGroup.photos.length, 1, '匹配照片已落到施工项待保存分组');

    page.createNewItemFromTray({ currentTarget: { dataset: { clientId: 'attr_2' } } });
    await flush();
    assert.equal(page.data.attribution.tray.length, 0, '范围外照片从待归属列表移到新项目');
    assert.equal(page.data.newItems.length, 1);
    const created = page.data.newItems[0];
    assert.ok(created.key.startsWith('wn_'));
    assert.equal(created.name, '更换刹车油');
    assert.equal(created.description, '举升机旁准备更换的刹车油瓶');
    assert.equal(created.photo.url, 'storage://merchant-photos/s1/repair/b.jpg');
    assert.equal(decideCalls, 1, '没有 AI 判断的照片新建项目时不写判断');
    assert.equal(workPendingQuote.list('o1').length, 1);
    assert.equal(workPendingQuote.list('o1')[0].key, created.key);

    page.onNewItemNameInput({
      currentTarget: { dataset: { key: created.key } },
      detail: { value: '更换刹车油 DOT4' }
    });
    assert.equal(page.data.newItems[0].name, '更换刹车油 DOT4');
    assert.equal(workPendingQuote.find('o1', created.key).name, '更换刹车油 DOT4');

    page.goSupplementQuote({ currentTarget: { dataset: { key: created.key } } });
    assert.equal(page._navigations.length, 1);
    assert.equal(
      page._navigations[0],
      '/pages/quote/edit/index?id=o1&kind=supplement&workKey=' + encodeURIComponent(created.key)
    );
    assert.equal(page._reloadOnShow, true);

    page.onNewItemNameInput({
      currentTarget: { dataset: { key: created.key } },
      detail: { value: '   ' }
    });
    page.goSupplementQuote({ currentTarget: { dataset: { key: created.key } } });
    assert.equal(page._navigations.length, 1, '名称为空时不跳转');
    assert.match(page._toasts[page._toasts.length - 1], /填写新项目名称/);

    page.removeNewItem({ currentTarget: { dataset: { key: created.key } } });
    assert.equal(page.data.newItems.length, 0);
    assert.equal(workPendingQuote.list('o1').length, 0, '移除后本地缓存也清掉');
  } finally {
    restore(api, originals);
  }
});

test('从已有匹配建议直接新建项目：否决原归属判断并保留照片', async () => {
  const api = require('../../services/api');
  const originals = {
    getWorkAssist: api.getWorkAssist,
    decideWorkAssist: api.decideWorkAssist
  };
  api.getWorkAssist = async () => assistView();
  let decided = null;
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'rejected' }, assist: assistView() };
  };
  const page = loadPage();
  try {
    setup(page);
    page.setData({
      'attribution.tray': [trayPhoto({
        judgmentId: 'ap1',
        status: 'pending',
        proposal: { quoteLineId: 'l1', lineName: '更换前刹车片', evidenceKind: 'finish', kindLabel: '完工效果' },
        description: '刹车油壶与油管',
        suggestedName: '更换刹车油'
      })]
    });
    page.createNewItemFromTray({ currentTarget: { dataset: { clientId: 'attr_1' } } });
    await flush();
    await flush();
    assert.equal(decided.judgmentId, 'ap1');
    assert.equal(decided.payload.action, 'reject');
    assert.equal(decided.payload.note, '按新项目处理');
    assert.equal(page.data.newItems.length, 1);
    assert.equal(page.data.newItems[0].name, '更换刹车油', '模型没给建议名时回退为空，由店员填写');
    assert.equal(page.data.attribution.tray.length, 0);
  } finally {
    restore(api, originals);
  }
});

test('施工页模板包含 AI 批量识别与逐项识图区域，顶部缺口提醒已移除，标签配平', () => {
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
  assert.match(source, /AI 批量识别/);
  assert.match(source, /让 AI 帮你识别图片，完成工单/);
  assert.match(source, /bindtap="chooseAttributionPhotos"/);
  assert.match(source, /bindtap="decideAttribution"/);
  assert.match(source, /bindtap="confirmOverride"/);
  assert.match(source, /attribution\.tray/);
  assert.match(source, /建议新增项目/);
  assert.equal(/decideNoteDraft|item\.noteDraft|generateWorkNote/.test(source), false, '说明初稿入口已移除');
  assert.equal(/applyWorkNoteSuggestion/.test(source), false, '旧的点按钮起草入口已移除');
  assert.equal(/AI 照片归属|attribution-add|toggleAttributionPanel|上传照片，自动判断项目与用途/.test(source), false,
    '旧的 AI 照片归属入口与竖长上传按钮已重做');
});
