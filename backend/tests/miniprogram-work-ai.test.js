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
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['technician'] }, env: 'api' } });
  global.wx = { showToast() {} };
  const line = { id: 'l1', name: '刹车片更换', qty: 1, supplyType: 'parts' };
  const item = page.makeItem({ quotes: [], works: [], photos: [], qualityStatus: 'repairing' }, line, true);
  item.groups = item.groups.map((group) => ({
    ...group,
    photos: group.kind === 'finish' ? [{
      clientId: 'new1', id: '', url: 'storage://merchant-photos/s_001/repair/new.jpg',
      saved: false, uploading: false, uploadError: false
    }] : group.photos
  }));
  page.setData({ orderId: 'o1', order: {}, items: [item], canWrite: true });
  return item;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('重新起草只更新待核对的初稿，不写施工记录也不调用保存接口', async () => {
  const api = require('../../services/api');
  const original = api.draftWorkNotes;
  const originalSave = api.saveWorkEvidence;
  let request = null;
  let saves = 0;
  api.draftWorkNotes = async (id, payload) => {
    request = payload;
    return {
      orderId: 'o1', canAssist: true, gaps: [], history: [], photos: [],
      notes: [{
        quoteLineId: 'l1', lineName: '刹车片更换', note: '已拆旧片并安装新片，验证结果待补充',
        reason: '依据本单报价起草', confidenceLabel: '把握低', status: 'pending', statusLabel: '待确认', judgmentId: 'aj1'
      }]
    };
  };
  api.saveWorkEvidence = async () => { saves += 1; };
  const page = loadPage();
  try {
    setup(page);
    page.generateWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(request.quoteLineId, 'l1');
    assert.equal(page.data.items[0].note, '');
    assert.equal(page.data.items[0].noteDraft.judgmentId, 'aj1');
    assert.equal(page.data.items[0].noteDraft.note, '已拆旧片并安装新片，验证结果待补充');
    assert.equal(page.data.items[0].saving, false);
    assert.equal(saves, 0);
  } finally {
    api.draftWorkNotes = original;
    api.saveWorkEvidence = originalSave;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('留证检查合并新上传和已保存图片，并展示缺项与画面建议', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let payload = null;
  api.workAi = async (id, input) => {
    payload = input;
    return {
      missing: ['新件照'], completionPending: true,
      photoChecks: [{ clientId: 'new1', kind: 'finish', label: '完工效果', clear: false, advice: '主体被遮挡，请补拍', statusText: '建议补拍' }],
      visionMessage: ''
    };
  };
  const page = loadPage();
  try {
    setup(page);
    page.auditWorkEvidence({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(payload.action, 'audit');
    assert.equal(payload.photos.length, 1);
    assert.equal(payload.photos[0].saved, undefined);
    assert.ok(payload.photos[0].url.includes('new.jpg'));
    assert.ok(page.data.items[0].auditMissing.includes('新件照'));
    assert.equal(page.data.items[0].auditMissing.includes('施工说明'), false, '空白说明不再算硬性缺项');
    assert.equal(page.data.items[0].photoChecks[0].statusText, '建议补拍');
    assert.match(page.data.items[0].photoChecks[0].advice, /补拍/);
  } finally {
    api.workAi = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('旧请求返回不会覆盖切换后的另一个项目', async () => {
  const api = require('../../services/api');
  const original = api.draftWorkNotes;
  let resolveFirst;
  let call = 0;
  const viewFor = (quoteLineId, note) => ({
    orderId: 'o1', canAssist: true, gaps: [], history: [], photos: [],
    notes: [{
      quoteLineId, lineName: quoteLineId, note, reason: '依据本单报价起草',
      confidenceLabel: '把握低', status: 'pending', statusLabel: '待确认', judgmentId: 'aj_' + quoteLineId
    }]
  });
  api.draftWorkNotes = (id, payload) => {
    call += 1;
    if (call === 1) return new Promise((resolve) => { resolveFirst = resolve; });
    return Promise.resolve(viewFor(payload.quoteLineId, '第二项建议'));
  };
  const page = loadPage();
  try {
    const first = setup(page);
    const second = { ...JSON.parse(JSON.stringify(first)), quoteLineId: 'l2', note: '第二项原说明' };
    page.setData({ 'items[1]': second });
    page.generateWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    page.generateWorkNote({ currentTarget: { dataset: { index: 1 } } });
    await flush();
    await flush();
    assert.equal(page.data.items[1].noteDraft.note, '第二项建议');
    resolveFirst(viewFor('l1', '第一项结果'));
    await flush();
    assert.equal(page.data.items[0].noteDraft.note, '第一项结果');
    assert.equal(page.data.items[0].note, '');
    assert.equal(page.data.items[1].note, '第二项原说明');
    assert.equal(page.data.items[1].noteDraft.note, '第二项建议');
  } finally {
    page.onUnload();
    api.draftWorkNotes = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('AI 失败显示可理解提示，不改变说明且不阻止手工保存', async () => {
  const api = require('../../services/api');
  const original = api.draftWorkNotes;
  api.draftWorkNotes = async () => { throw new Error('AI 助手尚未配置，可继续手工填写和保存'); };
  const page = loadPage();
  try {
    setup(page);
    page.generateWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(page.data.items[0].aiLoading, undefined);
    assert.equal(page.data.items[0].aiNoteLoading, false);
    assert.equal(page.data.items[0].aiError, true);
    assert.match(page.data.items[0].aiMessage, /手工填写/);
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '手工施工记录' } });
    assert.equal(page.data.items[0].note, '手工施工记录');
    assert.equal(page.data.items[0].aiError, false);
  } finally {
    api.draftWorkNotes = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('施工页模板包含 AI 操作和独立检查结果区域，标签配平', () => {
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
  assert.match(source, /bindtap="generateWorkNote"/);
  assert.match(source, /bindtap="auditWorkEvidence"/);
  assert.match(source, /item\.auditMissing/);
  assert.match(source, /item\.photoChecks/);
});
