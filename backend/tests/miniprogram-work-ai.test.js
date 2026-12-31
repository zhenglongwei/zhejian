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
  const toasts = [];
  global.wx = {
    showToast(options) { toasts.push(options && options.title); },
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectViewport() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) { callback([{ top: 100, width: 200 }, { scrollTop: 200, width: 300 }, { top: 150 }]); }
      };
      return query;
    },
    pageScrollTo() {}
  };
  page._toasts = toasts;
  const line = { id: 'l1', name: '刹车片更换', qty: 1, supplyType: 'parts' };
  const item = page.makeItem({ quotes: [], works: [], photos: [], qualityStatus: 'repairing' }, line, true);
  item.groups = item.groups.map((group) => ({
    ...group,
    photos: group.kind === 'work_result' ? [{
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

function cleanup(page) {
  if (page && page.onUnload) page.onUnload();
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

test('AI 识图把照片和手写内容一起提交，空白说明直接填入，不保存', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  const originalSave = api.saveWorkEvidence;
  let request = null;
  let saves = 0;
  api.workAi = async (id, input) => {
    request = input;
    return { note: '已拆下旧刹车片并安装新刹车片，制动测试正常', unclear: false, message: '' };
  };
  api.saveWorkEvidence = async () => { saves += 1; };
  const page = loadPage();
  try {
    setup(page);
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.items[0].noteAiState, 'loading');
    await flush();
    assert.equal(request.action, 'recognize');
    assert.equal(request.quoteLineId, 'l1');
    assert.equal(request.note, '');
    assert.equal(request.photos.length, 1);
    assert.equal(request.photos[0].saved, undefined);
    assert.ok(request.photos[0].url.includes('new.jpg'));
    const item = page.data.items[0];
    assert.equal(item.note, '已拆下旧刹车片并安装新刹车片，制动测试正常');
    assert.equal(item.noteAiState, 'success');
    assert.match(item.noteAiMessage, /结合照片和手写内容/);
    assert.equal(item.noteAiProposal, '');
    assert.equal(item.noteAiApplied, true);
    assert.equal(item.saving, false);
    assert.equal(saves, 0);
  } finally {
    api.workAi = original;
    api.saveWorkEvidence = originalSave;
    cleanup(page);
  }
});

test('已有手写说明时与 AI 建议不同只展示建议，不覆盖；可选用或保留原文', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let suggestion = '已拆下旧刹车片并安装新刹车片，制动测试正常';
  let request = null;
  api.workAi = async (id, input) => {
    request = input;
    return { note: suggestion, unclear: false, message: '' };
  };
  const page = loadPage();
  try {
    setup(page);
    const written = '手写：旧片已拆，新片已装，未做路试';
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: written } });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(request.note, written, '手写内容必须随识别请求一并提交');
    let item = page.data.items[0];
    assert.equal(item.note, written, '冲突时不自动覆盖手写说明');
    assert.equal(item.noteAiState, 'review');
    assert.equal(item.noteAiProposal, suggestion);
    assert.match(item.noteAiMessage, /未覆盖/);

    page.applyNoteAiProposal({ currentTarget: { dataset: { index: 0 } } });
    item = page.data.items[0];
    assert.equal(item.note, suggestion);
    assert.equal(item.noteAiState, 'success');
    assert.equal(item.noteAiProposal, '');
    assert.match(item.noteAiMessage, /已采用 AI 建议/);

    suggestion = '更换了前刹车片并添加了刹车保养说明';
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: written } });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    item = page.data.items[0];
    assert.equal(item.noteAiProposal, suggestion);
    page.ignoreNoteAiProposal({ currentTarget: { dataset: { index: 0 } } });
    item = page.data.items[0];
    assert.equal(item.note, written, '保留原文时手写内容不变');
    assert.equal(item.noteAiState, 'success');
    assert.equal(item.noteAiMessage, '已保留手写内容');
    assert.equal(item.noteAiProposal, '');
  } finally {
    api.workAi = original;
    cleanup(page);
  }
});

test('识别不清或接口失败时不改说明并给出可读提示，手工填写不受影响', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let mode = 'unclear';
  api.workAi = async () => {
    if (mode === 'unclear') {
      return { note: '', unclear: true, message: '照片过暗，请补拍施工部位或直接手工填写' };
    }
    throw new Error('AI 识图尚未配置，请手工填写施工说明');
  };
  const page = loadPage();
  try {
    setup(page);
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    let item = page.data.items[0];
    assert.equal(item.note, '');
    assert.equal(item.noteAiState, 'error');
    assert.match(item.noteAiMessage, /照片过暗/);
    assert.equal(item.noteAiProposal, '');

    mode = 'fail';
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    item = page.data.items[0];
    assert.equal(item.note, '');
    assert.equal(item.noteAiState, 'error');
    assert.match(item.noteAiMessage, /尚未配置/);
    assert.equal(item.saving, false);

    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '手工施工记录' } });
    item = page.data.items[0];
    assert.equal(item.note, '手工施工记录');
    assert.equal(item.noteAiState, '');
    assert.equal(item.noteAiMessage, '');
    assert.equal(item.noteAiProposal, '');
  } finally {
    api.workAi = original;
    cleanup(page);
  }
});

test('AI 识图只提交本项目自己的照片，并拦截上传中、失败或无照片', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let requests = 0;
  let lastPhotos = [];
  api.workAi = async (id, input) => {
    requests += 1;
    lastPhotos = input.photos;
    return { note: '已按要求施工', unclear: false, message: '' };
  };
  const page = loadPage();
  try {
    const item = setup(page);
    const work_result = item.groups.find((group) => group.kind === 'work_result');
    work_result.photos = [
      {
        clientId: 'saved1', id: 'p_saved', url: 'storage://merchant-photos/s_001/repair/saved.jpg',
        saved: true, uploading: false, uploadError: false
      },
      {
        clientId: 'new1', id: '', photoId: 'p_pending_new', url: 'storage://merchant-photos/s_001/repair/new.jpg',
        saved: false, uploading: false, uploadError: false
      }
    ];
    const oldPart = item.groups.find((group) => group.kind === 'old_part');
    oldPart.photos = [
      {
        clientId: 'ref1', id: 'p_ref', url: 'storage://merchant-photos/s_001/inspect/ref.jpg',
        saved: true, referenced: true, uploading: false, uploadError: false
      },
      {
        clientId: 'shared1', id: 'p_shared', url: 'storage://merchant-photos/s_001/repair/shared.jpg',
        saved: true, shared: true, uploading: false, uploadError: false
      }
    ];
    page.setData({ items: [item] });
    const collected = page.collectOwnWorkAiPhotos(page.data.items[0]);
    assert.equal(collected.photos.length, 2, '检查图引用和同工位共用照不参与本项目识图');
    assert.equal(collected.photos.find((photo) => photo.id === 'p_saved').saved, true);
    assert.equal(collected.photos.find((photo) => photo.clientId === 'new1').saved, undefined);
    assert.equal(collected.photos.find((photo) => photo.clientId === 'new1').id, 'p_pending_new', '已上传未保存的照片带上服务器照片 id，供后端核验归属');
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(requests, 1);
    assert.equal(lastPhotos.length, 2);
    assert.deepEqual(lastPhotos.map((photo) => photo.evidenceKind).sort(), ['work_result', 'work_result']);

    const empty = setup(page);
    empty.groups = empty.groups.map((group) => ({ ...group, photos: [] }));
    page.setData({ items: [empty] });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    assert.match(page._toasts[page._toasts.length - 1], /请先上传施工照片/);

    const uploading = page.data.items[0];
    uploading.groups.find((group) => group.kind === 'work_result').photos = [
      { clientId: 'u1', id: '', url: '', saved: false, uploading: true, uploadError: false }
    ];
    page.setData({ items: [uploading] });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    assert.match(page._toasts[page._toasts.length - 1], /正在上传/);

    uploading.groups.find((group) => group.kind === 'work_result').photos = [
      {
        clientId: 'f1', id: '', url: 'storage://merchant-photos/s_001/repair/fail.jpg',
        saved: false, uploading: false, uploadError: true
      }
    ];
    page.setData({ items: [uploading] });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    assert.match(page._toasts[page._toasts.length - 1], /上传失败/);
    assert.equal(requests, 1, '上传中、失败或无照片时不调用识别接口');
  } finally {
    api.workAi = original;
    cleanup(page);
  }
});

test('迟到的识别结果不会覆盖识别期间新写的手写内容', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let resolveFirst;
  api.workAi = () => new Promise((resolve) => { resolveFirst = resolve; });
  const page = loadPage();
  try {
    setup(page);
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    page.onNoteInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '边等识别边手写的内容' } });
    resolveFirst({ note: '迟到的 AI 结果', unclear: false, message: '' });
    await flush();
    const item = page.data.items[0];
    assert.equal(item.note, '边等识别边手写的内容');
    assert.equal(item.noteAiState, '');
    assert.equal(item.noteAiProposal, '');
  } finally {
    api.workAi = original;
    cleanup(page);
  }
});

test('两项同时识图各自更新自己的项目，旧请求返回不覆盖另一项', async () => {
  const api = require('../../services/api');
  const original = api.workAi;
  let resolveFirst;
  let call = 0;
  api.workAi = (id, input) => {
    call += 1;
    if (call === 1) return new Promise((resolve) => { resolveFirst = resolve; });
    return Promise.resolve({ note: '第二项结果', unclear: false, message: '' });
  };
  const page = loadPage();
  try {
    const first = setup(page);
    const second = JSON.parse(JSON.stringify(first));
    second.quoteLineId = 'l2';
    second.name = '四轮定位';
    second.note = '第二项原说明';
    second.groups = second.groups.map((group) => ({
      ...group,
      photos: group.kind === 'work_result' ? [{
        clientId: 'new2', id: '', url: 'storage://merchant-photos/s_001/repair/new2.jpg',
        saved: false, uploading: false, uploadError: false
      }] : group.photos
    }));
    page.setData({ 'items[1]': second });
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    page.recognizeWorkNote({ currentTarget: { dataset: { index: 1 } } });
    await flush();
    assert.equal(page.data.items[1].noteAiState, 'review');
    assert.equal(page.data.items[1].note, '第二项原说明');
    assert.equal(page.data.items[1].noteAiProposal, '第二项结果');

    resolveFirst({ note: '第一项结果', unclear: false, message: '' });
    await flush();
    assert.equal(page.data.items[0].note, '第一项结果');
    assert.equal(page.data.items[0].noteAiState, 'success');
    assert.equal(page.data.items[1].note, '第二项原说明');
    assert.equal(page.data.items[1].noteAiProposal, '第二项结果');
  } finally {
    api.workAi = original;
    cleanup(page);
  }
});

test('施工页模板包含 AI 识图与独立检查结果区域，标签配平', () => {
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
  assert.match(source, /bindtap="recognizeWorkNote"/);
  assert.match(source, /bindtap="applyNoteAiProposal"/);
  assert.match(source, /bindtap="ignoreNoteAiProposal"/);
  assert.match(source, /item\.noteAiProposal/);
  assert.match(source, /bindtap="auditWorkEvidence"/);
  assert.match(source, /item\.auditMissing/);
  assert.match(source, /item\.photoChecks/);
  assert.equal((source.match(/<textarea/g) || []).length, 1, '施工说明只有一块输入框');
  assert.match(source, /placeholder="施工说明"/);
  assert.ok(source.indexOf('class="work-note-field') > source.indexOf('class="work-note-ai'), '施工说明输入框位于 AI 识图按钮下方');
  assert.doesNotMatch(source, /work-note-summary|noteExpanded|toggleNoteEditor/);
  assert.equal(/generateWorkNote/.test(source), false);
});
