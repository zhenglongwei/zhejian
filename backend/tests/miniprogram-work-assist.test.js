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
  global.wx = { showToast() {}, previewImage() {}, chooseMedia() {} };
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
    unassignedReason: ''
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

test('打开页面自动起草施工说明：初稿只展示待核对，不写入施工记录，也不重复起草', async () => {
  const api = require('../../services/api');
  const originals = {
    scanWorkAssist: api.scanWorkAssist,
    draftWorkNotes: api.draftWorkNotes,
    saveWorkEvidence: api.saveWorkEvidence
  };
  let draftCalls = 0;
  let saves = 0;
  api.scanWorkAssist = async () => assistView();
  api.draftWorkNotes = async () => {
    draftCalls += 1;
    return assistView({ drafted: 1, notes: [pendingNote()] });
  };
  api.saveWorkEvidence = async () => { saves += 1; };
  const page = loadPage();
  try {
    setup(page);
    await page.refreshAssist();
    assert.equal(page.data.assist.canAssist, true);
    assert.equal(page.data.assist.canDecide, true);
    await page.maybeAutoDraftNotes();
    assert.equal(draftCalls, 1);
    const item = page.data.items[0];
    assert.equal(item.note, '', '初稿不直接写进施工说明');
    assert.equal(item.noteDraft.judgmentId, 'aj1');
    assert.equal(item.noteDraft.status, 'pending');
    assert.equal(item.noteDraft.note, '按报价项目施工，施工内容待补充');
    assert.equal(saves, 0);

    // 再次刷新不会重复起草。
    await page.maybeAutoDraftNotes();
    assert.equal(draftCalls, 1);
  } finally {
    restore(api, originals);
  }
});

test('采用初稿只填输入框并确认判断，不调用保存接口；否决后不再展示初稿', async () => {
  const api = require('../../services/api');
  const originals = { decideWorkAssist: api.decideWorkAssist, saveWorkEvidence: api.saveWorkEvidence };
  let decided = null;
  let saves = 0;
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return {
      judgment: { id: judgmentId, status: payload.action === 'accept' ? 'accepted' : 'rejected' },
      assist: assistView({
        notes: [pendingNote({
          status: payload.action === 'accept' ? 'accepted' : 'rejected',
          statusLabel: payload.action === 'accept' ? '已确认' : '已否决',
          decidedByName: '陈师傅'
        })]
      })
    };
  };
  api.saveWorkEvidence = async () => { saves += 1; };
  const page = loadPage();
  try {
    setup(page);
    page.applyAssistView(assistView({ notes: [pendingNote()] }));
    page.decideNoteDraft({ currentTarget: { dataset: { index: 0, action: 'accept' } } });
    await flush();
    assert.equal(decided.judgmentId, 'aj1');
    assert.equal(decided.payload.action, 'accept');
    assert.equal(page.data.items[0].note, '按报价项目施工，施工内容待补充');
    assert.equal(page.data.items[0].noteDraft.status, 'accepted');
    assert.equal(page.data.items[0].noteDraft.decidedByName, '陈师傅');
    assert.equal(saves, 0, '确认判断不等于保存施工记录');

    page.applyAssistView(assistView({ notes: [pendingNote()] }));
    page.decideNoteDraft({ currentTarget: { dataset: { index: 0, action: 'reject' } } });
    await flush();
    assert.equal(decided.payload.action, 'reject');
    assert.equal(page.data.items[0].noteDraft.status, 'rejected');
    assert.equal(saves, 0);
  } finally {
    restore(api, originals);
  }
});

test('店员自己写了说明时改判留痕：以我写的为准，不覆盖店员内容', async () => {
  const api = require('../../services/api');
  const original = api.decideWorkAssist;
  let decided = null;
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'rejected' }, assist: assistView() };
  };
  const page = loadPage();
  try {
    setup(page);
    page.applyAssistView(assistView({ notes: [pendingNote()] }));
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '已更换前刹车片并复紧' } });
    page.decideNoteDraft({ currentTarget: { dataset: { index: 0, action: 'override' } } });
    await flush();
    assert.equal(decided.payload.action, 'override');
    assert.equal(decided.payload.draftNote, '已更换前刹车片并复紧');
    assert.equal(page.data.items[0].note, '已更换前刹车片并复紧');

    // 没有写说明时不能改判。
    page.setData({ 'items[0].note': '' });
    page.decideNoteDraft({ currentTarget: { dataset: { index: 0, action: 'override' } } });
    await flush();
    assert.equal(decided.payload.action, 'override');
  } finally {
    api.decideWorkAssist = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('AI 不可用时默认起草静默降级，手工填写不受影响', async () => {
  const api = require('../../services/api');
  const originals = { scanWorkAssist: api.scanWorkAssist, draftWorkNotes: api.draftWorkNotes };
  api.scanWorkAssist = async () => assistView();
  api.draftWorkNotes = async () => { throw new Error('AI 助手尚未配置，可继续手工填写和保存'); };
  const page = loadPage();
  try {
    setup(page);
    await page.refreshAssist();
    await page.maybeAutoDraftNotes();
    assert.match(page.data.assist.message, /手工填写/);
    assert.equal(page.data.items[0].noteDraft, null);
    assert.equal(page.data.assist.drafting, false);
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '手工施工记录' } });
    assert.equal(page.data.items[0].note, '手工施工记录');
  } finally {
    restore(api, originals);
  }
});

test('留证缺口提醒可见、可否决：处理后重新扫描并留痕', async () => {
  const api = require('../../services/api');
  const originals = { scanWorkAssist: api.scanWorkAssist, decideWorkAssist: api.decideWorkAssist };
  let scans = 0;
  let decided = null;
  api.scanWorkAssist = async () => {
    scans += 1;
    return scans === 1
      ? assistView({ gaps: [pendingGap()] })
      : assistView({ gaps: [pendingGap({ status: 'rejected', statusLabel: '已否决', decidedByName: '陈师傅' })] });
  };
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'rejected' }, assist: assistView() };
  };
  const page = loadPage();
  try {
    setup(page);
    await page.refreshAssist();
    assert.equal(page.data.assist.gaps.length, 1);
    assert.equal(page.data.assist.gaps[0].title, '「更换前刹车片」缺完工照');
    page.decideGap({ currentTarget: { dataset: { judgmentId: 'ag1', action: 'reject' } } });
    await flush();
    await flush();
    assert.equal(decided.judgmentId, 'ag1');
    assert.equal(decided.payload.action, 'reject');
    assert.equal(scans, 2, '处理后重新扫描');
    assert.equal(page.data.assist.gaps[0].status, 'rejected');
    assert.equal(page.data.assist.gaps[0].decidedByName, '陈师傅');
  } finally {
    restore(api, originals);
  }
});

test('照片自动归属：上传后给出项目与用途建议，确认后照片落到对应分组且仍未保存', async () => {
  const api = require('../../services/api');
  const originals = {
    attributeWorkPhotos: api.attributeWorkPhotos,
    decideWorkAssist: api.decideWorkAssist,
    scanWorkAssist: api.scanWorkAssist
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
        reason: '未启用内部视觉服务，按本单留证缺口顺序建议归入「更换前刹车片」的新件 / 配件身份；请逐张核对',
        confidenceLabel: '把握低',
        requiresIndividualReview: true
      }]
    });
  };
  api.decideWorkAssist = async (orderId, judgmentId, payload) => {
    decided = { judgmentId, payload };
    return { judgment: { id: judgmentId, status: 'accepted' }, assist: assistView() };
  };
  api.scanWorkAssist = async () => assistView();
  const page = loadPage();
  try {
    setup(page);
    page.setData({ 'attribution.tray': [trayPhoto()] });
    await page.requestAttribution();
    assert.equal(attributePayload.photos.length, 1);
    assert.equal(attributePayload.photos[0].clientId, 'attr_1');
    const tray = page.data.attribution.tray[0];
    assert.equal(tray.judgmentId, 'ap1');
    assert.equal(tray.proposal.evidenceKind, 'new_part');
    assert.equal(tray.confidenceLabel, '把握低');

    page.decideAttribution({ currentTarget: { dataset: { clientId: 'attr_1', action: 'accept' } } });
    await flush();
    await flush();
    assert.equal(decided.judgmentId, 'ap1');
    assert.equal(decided.payload.action, 'accept');
    const group = page.data.items[0].groups.find((entry) => entry.kind === 'new_part');
    assert.equal(group.photos.length, 1);
    assert.equal(group.photos[0].url, 'storage://merchant-photos/s1/repair/a.jpg');
    assert.equal(group.photos[0].saved, false, '确认判断不等于保存，照片仍待店员保存');
    assert.equal(page.data.attribution.tray.length, 0);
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
        trayPhoto({ clientId: 'attr_2', url: 'storage://merchant-photos/s1/repair/b.jpg', unassignedReason: '本单必留照片已齐' })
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
  api.attributeWorkPhotos = async () => { throw new Error('AI 助手尚未配置，可继续手工填写和保存'); };
  const page = loadPage();
  try {
    setup(page);
    page.setData({ 'attribution.tray': [trayPhoto()] });
    await page.requestAttribution();
    assert.match(page.data.attribution.message, /手工填写/);
    assert.equal(page.data.attribution.attributing, false);
    assert.equal(page.data.attribution.tray.length, 1, '照片留在待归属列表，店员可手动选择');
  } finally {
    api.attributeWorkPhotos = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('施工页模板包含缺口提醒、照片归属与说明初稿区域，标签配平', () => {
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
  assert.match(source, /bindtap="decideGap"/);
  assert.match(source, /bindtap="decideNoteDraft"/);
  assert.match(source, /bindtap="decideAttribution"/);
  assert.match(source, /bindtap="confirmOverride"/);
  assert.match(source, /assist\.gaps/);
  assert.match(source, /attribution\.tray/);
  assert.match(source, /item\.noteDraft/);
  assert.equal(/applyWorkNoteSuggestion/.test(source), false, '旧的点按钮起草入口已移除');
});
