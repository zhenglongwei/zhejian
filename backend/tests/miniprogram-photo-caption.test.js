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
  page.syncItemPhotos = () => {};
  page.schedulePersistDraft = () => {};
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

test('异常证据示例随预检项目变化', () => {
  const page = loadInspectPage();
  const built = page.buildChecklist([], true, false, false);
  const items = built.checklist.flatMap((group) => group.items);
  const light = items.find((item) => item.checklistKey === 'light_low_high');
  const brake = items.find((item) => item.checklistKey === 'brake_thickness');

  items.forEach((item) => {
    assert.match(item.bodyPartPlaceholder, /^如：\S/, item.checklistKey + ' 缺少部位示例');
    assert.match(item.notePlaceholder, /\S/, item.checklistKey + ' 缺少现象示例');
  });
  assert.equal(light.bodyPartPlaceholder, '如：左前大灯');
  assert.equal(light.notePlaceholder, '写清看到的情况和处理建议，如：左前近光灯不亮，远光正常');
  assert.equal(brake.bodyPartPlaceholder, '如：左前刹车片');
  assert.equal(brake.notePlaceholder, '写清看到的情况（带数值或档位）和处理建议，如：左前刹车片剩余约 3mm，磨损不均');
  delete global.Page;
});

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

test('AI 结果直接回填空白部位和现象说明，自动生成的说明默认已确认无需再点确认', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  let requestPayload;
  api.suggestPhotoCaption = async (orderId, payload) => {
    requestPayload = { orderId, payload };
    return {
      bodyPart: '左前大灯',
      note: '灯罩可见裂纹；建议尽快更换',
      caption: '左前大灯灯罩可见裂纹',
      unclear: false,
      cached: true
    };
  };
  const page = loadInspectPage();
  try {
    setup(page, { caption: '', captionSource: '' });
    page.data.checklist[0].items[0].bodyPart = '';
    page.data.checklist[0].items[0].note = '';
    page.recognizeItem({ currentTarget: { dataset: { itemKey: 'c_light' } } });
    assert.equal(page.data.checklist[0].items[0].aiState, 'loading');
    await flush();
    assert.equal(requestPayload.orderId, 'o1');
    assert.equal(requestPayload.payload.photos.length, 1);
    assert.equal(requestPayload.payload.photos[0].photoId, '');
    assert.equal(requestPayload.payload.context.itemName, '远近光灯');
    const item = page.data.checklist[0].items[0];
    assert.equal(item.bodyPart, '左前大灯');
    assert.equal(item.note, '灯罩可见裂纹；建议尽快更换');
    assert.equal(item.aiState, 'success');
    assert.equal(item.aiCached, true);
    assert.match(item.aiMessage, /填入/);
    assert.equal(page.data.photos[0].caption, '左前大灯 · 灯罩可见裂纹；建议尽快更换');
    assert.equal(page.data.photos[0].captionStatus, 'confirmed', 'AI 生成的说明默认已确认');
    assert.equal(page.data.photos[0].captionSource, 'auto');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('同一检查项的多张照片一起识别，输出综合意见', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  let requestPayload;
  api.suggestPhotoCaption = async (orderId, payload) => {
    requestPayload = { orderId, payload };
    return {
      bodyPart: '左前大灯',
      note: '灯罩裂纹并见插头氧化；建议更换灯罩并清洁插头',
      caption: '',
      unclear: false,
      cached: false
    };
  };
  const page = loadInspectPage();
  try {
    setup(page, { caption: '', captionSource: '' });
    page.data.photos.push(Object.assign({}, page.data.photos[0], {
      id: 'p_2',
      isNew: false,
      url: 'storage://merchant-photos/s_001/inspection/b.jpg'
    }));
    page.data.photos.push(Object.assign({}, page.data.photos[0], {
      id: 'p_3',
      isNew: false,
      itemKey: 'c_brake',
      url: 'storage://merchant-photos/s_001/inspection/c.jpg'
    }));
    page.data.checklist[0].items[0].bodyPart = '';
    page.data.checklist[0].items[0].note = '';
    page.recognizeItem({ currentTarget: { dataset: { itemKey: 'c_light' } } });
    assert.match(page.data.checklist[0].items[0].aiMessage, /综合识别 2 张照片/);
    await flush();
    assert.equal(requestPayload.payload.photos.length, 2, '只提交本检查项的照片');
    assert.deepEqual(requestPayload.payload.photos.map((entry) => entry.url), [
      'storage://merchant-photos/s_001/inspection/a.jpg',
      'storage://merchant-photos/s_001/inspection/b.jpg'
    ]);
    const item = page.data.checklist[0].items[0];
    assert.equal(item.note, '灯罩裂纹并见插头氧化；建议更换灯罩并清洁插头');
    const expectedCaption = '左前大灯 · 灯罩裂纹并见插头氧化；建议更换灯罩并清洁插头';
    assert.equal(page.data.photos[0].caption, expectedCaption);
    assert.equal(page.data.photos[0].captionStatus, 'confirmed');
    assert.equal(page.data.photos[1].caption, expectedCaption);
    assert.equal(page.data.photos[1].captionStatus, 'confirmed');
    assert.equal(page.data.photos[2].caption, '', '别的检查项照片不受影响');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('已有手填部位和现象也直接采用识别出的异常描述，不再出现采用建议/保留原文', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  api.suggestPhotoCaption = async () => ({
    bodyPart: '左前大灯下方',
    note: '插头松动，可见氧化；建议清洁并紧固插头',
    caption: '',
    unclear: false,
    cached: false
  });
  const page = loadInspectPage();
  try {
    setup(page, { caption: '人工核对：插头松动', captionSource: 'manual' });
    page.recognizeItem({ currentTarget: { dataset: { itemKey: 'c_light' } } });
    await flush();
    const item = page.data.checklist[0].items[0];
    assert.equal(item.bodyPart, '左前大灯下方', '识别出的部位直接写入');
    assert.equal(item.note, '插头松动，可见氧化；建议清洁并紧固插头', '识别出的现象描述直接写入');
    assert.equal(item.aiState, 'success');
    assert.equal(item.aiProposal, null, '不再走采用建议流程');
    assert.match(item.aiMessage, /已填入/);
    assert.equal(page.data.photos[0].caption, '人工核对：插头松动', '手填照片说明不覆盖');
    assert.equal(typeof page.applyAiProposal, 'undefined');
    assert.equal(typeof page.ignoreAiProposal, 'undefined');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('看不出异常只提示在 AI 卡片位置，不写入也不清空部位和现象说明', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  api.suggestPhotoCaption = async () => ({
    bodyPart: '',
    note: '',
    caption: '',
    unclear: true,
    message: '照片里看不出轮胎异常，请近距离拍清胎面后再试'
  });
  const page = loadInspectPage();
  try {
    setup(page, { caption: '原有说明', captionSource: 'manual' });
    page.data.checklist[0].items[0].bodyPart = '';
    page.data.checklist[0].items[0].note = '';
    page.recognizeItem({ currentTarget: { dataset: { itemKey: 'c_light' } } });
    await flush();
    const item = page.data.checklist[0].items[0];
    assert.equal(item.aiState, 'notice');
    assert.equal(item.aiMessage, '照片里看不出轮胎异常，请近距离拍清胎面后再试');
    assert.equal(item.bodyPart, '', '看不出异常不写入部位');
    assert.equal(item.note, '', '看不出异常不写入现象说明');
    assert.equal(page.data.photos[0].caption, '原有说明', '照片说明保持原样');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('识别失败保留已有填写，不清空照片说明', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  api.suggestPhotoCaption = async () => ({ caption: '', unclear: true, message: '照片模糊，请补拍或手工描述' });
  const page = loadInspectPage();
  try {
    setup(page, { caption: '原有说明', captionSource: 'manual' });
    page.recognizeItem({ currentTarget: { dataset: { itemKey: 'c_light' } } });
    await flush();
    const item = page.data.checklist[0].items[0];
    assert.equal(item.aiState, 'notice');
    assert.match(item.aiMessage, /补拍或手工/);
    assert.equal(item.bodyPart, '左前大灯');
    assert.equal(item.note, '左前大灯不亮');
    assert.equal(page.data.photos[0].caption, '原有说明');
  } finally {
    api.suggestPhotoCaption = original;
    delete global.Page;
  }
});

test('异常照片上传后不再自动识别（页面内嵌 AI 已移除，识别统一走 AI 助手对话框）', async () => {
  const api = require('../../services/api');
  const original = api.suggestPhotoCaption;
  const originalUpload = api.uploadImage;
  const originalWx = global.wx;
  global.wx = { showToast: () => {} };
  let calls = 0;
  api.suggestPhotoCaption = async () => {
    calls += 1;
    return { bodyPart: '左前大灯总成', note: '左前大灯不亮，插头松动', caption: '左前大灯' };
  };
  let uploadSeq = 0;
  api.uploadImage = async () => {
    uploadSeq += 1;
    return { url: `storage://uploaded/auto${uploadSeq}.jpg`, key: `auto${uploadSeq}`, previewUrl: `http://127.0.0.1/auto${uploadSeq}.jpg` };
  };
  const page = loadInspectPage();
  try {
    setup(page, { url: '', key: '', uploading: true });
    page.data.photos = [];
    page.itemRefByKey = () => ({ item: page.data.checklist[0].items[0], list: 'checklist', gi: 0, ii: 0, path: 'checklist[0].items[0]' });
    page.updateItemAi = (ref, patch) => {
      Object.keys(patch).forEach((k) => { page.data.checklist[0].items[0][k] = patch[k]; });
    };
    page.data.photos = [{
      id: 'new_1', itemKey: 'c_light', localPath: '/tmp/a.jpg', url: '', uploading: true, uploadError: false, locked: false
    }];
    page.startPhotoUpload('photos', page.data.photos[0]);
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.equal(calls, 0, '照片上传完成不后台自动调 vision 模型');
    assert.equal(page.data.checklist[0].items[0].note, '左前大灯不亮', '原有手工/预置说明不被自动识别覆盖');

    page.data.photos = [{
      id: 'new_2', itemKey: 'c_light', localPath: '/tmp/b.jpg', url: '', uploading: true, uploadError: false, locked: false
    }];
    page.startPhotoUpload('photos', page.data.photos[0]);
    await new Promise((resolve) => setTimeout(resolve, 750));
    assert.equal(calls, 0, '多次上传也不会触发自动识别');
  } finally {
    api.suggestPhotoCaption = original;
    api.uploadImage = originalUpload;
    if (originalWx === undefined) delete global.wx; else global.wx = originalWx;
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
  assert.match(source, /bindtap="recognizeItem"/, '异常项保留「AI 识别并填写部位 / 现象与建议」入口');
  assert.doesNotMatch(source, /bindtap="applyAiProposal"/, '不再出现手动采用建议入口');
  assert.doesNotMatch(source, /item\.aiProposal/, '不再展示 AI 建议冲突操作');
  assert.doesNotMatch(source, /采用建议/);
  assert.match(source, /item\.aiState === 'notice' \? 'is-notice'/, '看不出异常的提示展示在 AI 卡片内');
  assert.doesNotMatch(source, /识别本张/);
  assert.doesNotMatch(source, /添加照片说明/);
  assert.doesNotMatch(source, /captionEditor/);
  assert.doesNotMatch(source, /photo-caption-row/);
});

test('预检页不再保留人工照片说明弹层', () => {
  const page = loadInspectPage();
  try {
    setup(page, { caption: '原有说明' });
    assert.equal(typeof page.openCaptionEditor, 'undefined');
    assert.equal(typeof page.applySuggestedCaption, 'undefined');
    assert.equal(page.data.captionEditor, undefined);
    assert.equal(page.data.photos[0].caption, '原有说明');
  } finally {
    delete global.Page;
  }
});

test('检查项从异常改判为正常时撤掉它名下的现场照片，接车照与其他项照片保留', () => {
  const page = loadInspectPage();
  try {
    const { photo } = setup(page);
    const intake = { ...photo, id: 'p_intake', url: 'storage://merchant-photos/s_001/intake/a.jpg', stage: 'intake', itemKey: 'body_parts' };
    const other = { ...photo, id: 'p_other', url: 'storage://merchant-photos/s_001/inspection/b.jpg', itemKey: 'brake' };
    page.setData({ photos: [photo, intake, other] });
    page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0, result: 'normal' } } });
    assert.equal(page.data.checklist[0].items[0].result, 'normal');
    assert.deepEqual(page.data.photos.map((entry) => entry.itemKey), ['body_parts', 'brake']);
    // 再改回异常不会凭空恢复已撤掉的照片。
    page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0, result: 'abnormal' } } });
    assert.equal(page.data.checklist[0].items[0].result, 'abnormal');
    assert.deepEqual(page.data.photos.map((entry) => entry.itemKey), ['body_parts', 'brake']);
  } finally {
    delete global.Page;
  }
});

test('中途离开后本地草稿可恢复已勾选与填写内容', () => {
  const store = {};
  const originalWx = global.wx;
  global.wx = {
    getStorageSync: (key) => store[key],
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
    showToast: () => {}
  };
  try {
    // 第一次进入：空工单，勾选远近光异常并填写部位/现象后离开
    const page1 = loadInspectPage();
    page1.setData({
      orderId: 'o_draft',
      readOnly: false,
      recordsLocked: false,
      order: { updatedAt: '2024-01-01T00:00:00.000Z' }
    });
    const built1 = page1.buildChecklist([], true, false, false);
    page1.setData({ checklist: built1.checklist, extras: built1.extras, photos: [] });
    page1.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0, result: 'abnormal' } } });
    page1.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '左前大灯' } });
    page1.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '近光不亮' } });
    page1.flushDraft();

    // 第二次进入（模拟小程序被销毁后重进）：应从本地草稿恢复
    const page2 = loadInspectPage();
    page2.setData({ orderId: 'o_draft', readOnly: false, recordsLocked: false, order: { updatedAt: '2024-01-01T00:00:00.000Z', inspectState: 'doing' } });
    const draft = page2.readDraft();
    assert.ok(draft, '应读到本地草稿');
    const built2 = page2.buildChecklist([], true, false, false);
    page2.applyDraftToBuilt(built2, draft);
    const light = built2.checklist[0].items[0];
    assert.equal(light.checklistKey, 'light_low_high');
    assert.equal(light.result, 'abnormal', '应恢复勾选结果');
    assert.equal(light.handling, 'suggest', '应恢复默认处理结论');
    assert.equal(light.bodyPart, '左前大灯', '应恢复具体部位');
    assert.equal(light.note, '近光不亮', '应恢复现象说明');

    // 服务端 updatedAt 更新也不能整份丢弃本地未保存草稿（页面草稿是当前有效数据）
    assert.equal(page2.shouldUseDraft(draft, { updatedAt: '2099-01-01T00:00:00.000Z', inspectState: 'doing' }), true);
    // 已完成的工单不再恢复本地草稿
    assert.equal(page2.shouldUseDraft(draft, { updatedAt: '2024-01-01T00:00:00.000Z', inspectState: 'done', precheckCompletedAt: '2024-01-02' }), false);

    // 完成预检后清除草稿
    page2.clearDraft();
    assert.equal(page2.readDraft(), null, '清除后应读不到草稿');
  } finally {
    if (originalWx === undefined) delete global.wx; else global.wx = originalWx;
    delete global.Page;
  }
});
