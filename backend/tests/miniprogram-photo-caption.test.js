const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

function loadInspectPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../../pages/inspect/index.js');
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
  page.refreshGroupSummaries = () => {};
  return page;
}

function setup(page, photoPatch = {}) {
  const item = {
    key: 'c_light',
    name: '远近光灯',
    result: 'abnormal',
    handling: 'now',
    note: '左前大灯不亮',
    bodyPart: '左前大灯',
    locked: false
  };
  const photo = {
    id: '',
    isNew: true,
    url: 'storage://merchant-photos/s_001/inspection/a.jpg',
    previewUrl: 'http://127.0.0.1/a.jpg',
    itemKey: 'c_light',
    bodyPart: '左前大灯',
    caption: '左前大灯 · 左前大灯不亮',
    captionStatus: 'confirmed',
    captionSource: 'auto',
    uploading: false,
    uploadError: false,
    locked: false,
    ...photoPatch
  };
  page.setData({
    orderId: 'o1',
    readOnly: false,
    recordsLocked: false,
    checklist: [{ items: [item] }],
    extras: [],
    photos: [photo]
  });
  return { item, photo };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('检查项后续输入只更新自动说明，不覆盖单独编辑或 AI 采用的说明', () => {
  const page = loadInspectPage();
  setup(page, { caption: '人工核对：插头松动', captionSource: 'manual' });
  page.onItemNoteInput({
    currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } },
    detail: { value: '左前大灯完全不亮，已检查灯泡' }
  });
  assert.equal(page.data.photos[0].caption, '人工核对：插头松动');
  assert.equal(page.data.photos[0].captionSource, 'manual');

  page.setData({ 'photos[0].captionSource': 'auto' });
  page.onItemNoteInput({
    currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } },
    detail: { value: '左前大灯完全不亮' }
  });
  assert.match(page.data.photos[0].caption, /左前大灯完全不亮/);
  assert.equal(page.data.photos[0].captionSource, 'auto');

  page.setData({ unboundPhotos: [{ photosIndex: 0, caption: page.data.photos[0].caption }] });
  page.onCaptionInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '独立照片说明' } });
  assert.equal(page.data.unboundPhotos[0].caption, '独立照片说明');
  assert.equal(page.data.unboundPhotos[0].captionSource, 'manual');
  delete global.Page;
});

test('AI 结果先进入可编辑草稿，点击保存说明才写回照片', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  let requestPayload;
  api.suggestPhotoCaption = async (orderId, payload) => {
    requestPayload = { orderId, payload };
    return { caption: '左前大灯外观可见，插头区域需人工核对', unclear: false };
  };
  const page = loadInspectPage();
  try {
    setup(page);
    page.openCaptionEditor({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.captionEditor.visible, true);
    const before = page.data.photos[0].caption;
    page.generateCaption();
    await flush();
    assert.equal(requestPayload.orderId, 'o1');
    assert.equal(requestPayload.payload.photoId, '');
    assert.equal(requestPayload.payload.context.itemName, '远近光灯');
    assert.equal(page.data.captionEditor.caption, '左前大灯外观可见，插头区域需人工核对');
    assert.equal(page.data.photos[0].caption, before, '生成阶段不得直接改写照片');

    page.onCaptionEditorInput({ detail: { value: '左前大灯插头可见，店员已重新插紧' } });
    page.applySuggestedCaption();
    assert.equal(page.data.photos[0].caption, '左前大灯插头可见，店员已重新插紧');
    assert.equal(page.data.photos[0].captionSource, 'manual');
    assert.equal(page.data.captionEditor.visible, false);
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('预检页 WXML 标签配平，说明面板包含人工编辑和失败提示', () => {
  const file = path.resolve(__dirname, '../../pages/inspect/index.wxml');
  const source = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const tagPattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = tagPattern.exec(source))) {
    const token = match[0];
    const name = match[1];
    if (token.startsWith('<!') || token.endsWith('/>')) continue;
    if (token.startsWith('</')) {
      assert.equal(stack.pop(), name, `闭合标签 ${name} 不匹配`);
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], '存在未闭合标签');
  assert.match(source, /captionEditor\.visible/);
  assert.match(source, /bindinput="onCaptionEditorInput"/);
  assert.match(source, /bindtap="generateCaption"/);
  assert.match(source, /captionEditor\.aiMessage/);
});

test('无法识别时保留原说明和手工输入入口，不清空已有内容', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  api.suggestPhotoCaption = async () => ({ caption: '', unclear: true, message: '照片模糊，请补拍或手工描述' });
  const page = loadInspectPage();
  try {
    setup(page, { caption: '原有说明' });
    page.openCaptionEditor({ currentTarget: { dataset: { index: 0 } } });
    page.generateCaption();
    await flush();
    assert.equal(page.data.captionEditor.aiLoading, false);
    assert.equal(page.data.captionEditor.aiError, true);
    assert.match(page.data.captionEditor.aiMessage, /补拍或手工/);
    assert.equal(page.data.captionEditor.caption, '原有说明');
    assert.equal(page.data.captionEditor.canEdit, true);
    assert.equal(page.data.photos[0].caption, '原有说明');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});
