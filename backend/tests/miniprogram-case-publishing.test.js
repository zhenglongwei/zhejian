const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');

function applyPatch(patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let target = this.data;
    for (let i = 0; i < parts.length - 1; i += 1) {
      target[parts[i]] = target[parts[i]] || {};
      target = target[parts[i]];
    }
    target[parts[parts.length - 1]] = patch[key];
  });
}

function loadPage(relativePath) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch.call(this, patch);
    if (callback) callback();
  };
  return page;
}

function installWx(role = 'owner') {
  const calls = {
    modals: [], toasts: [], navigations: [], previews: [], requests: [],
    clips: [], downloads: [], album: []
  };
  global.getApp = () => ({
    globalData: {
      user: { id: 'u1', roles: [role] },
      store: { id: 's1', certificationStatus: 'approved' },
      env: 'api',
      apiBase: 'https://example.test/api/v1',
      authMode: 'mock',
      environmentBlocked: false
    }
  });
  global.getCurrentPages = () => [];
  global.wx = {
    showToast(options) { calls.toasts.push(options); },
    showModal(options) { calls.modals.push(options); },
    pageScrollTo() {},
    nextTick(callback) { callback(); },
    navigateTo(options) { calls.navigations.push(options); },
    navigateBack() {},
    previewImage(options) { calls.previews.push(options); },
    getStorageSync() { return ''; },
    setClipboardData(options) {
      calls.clips.push(options);
      if (options.success) options.success({});
    },
    downloadFile(options) {
      calls.downloads.push(options);
      if (options.success) options.success({ statusCode: 200, tempFilePath: 'wxfile://tmp.jpg' });
    },
    saveImageToPhotosAlbum(options) {
      calls.album.push(options);
      if (options.success) options.success({});
    },
    request(options) {
      calls.requests.push(options);
      options.success({ statusCode: 200, data: { code: 0, data: { ok: true } } });
    },
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        boundingClientRect(callback) {
          query.rectCallback = callback;
          return query;
        },
        exec() {
          if (query.rectCallback) query.rectCallback({ left: 100, top: 50, width: 200, height: 400 });
        }
      };
      return query;
    }
  };
  return calls;
}

function cleanup(page) {
  if (page && page.onUnload) page.onUnload();
  delete global.Page;
  delete global.wx;
  delete global.getApp;
  delete global.getCurrentPages;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(page, predicate) {
  for (let i = 0; i < 30; i += 1) {
    if (predicate(page)) return;
    await flush();
  }
  throw new Error('页面状态等待超时');
}

function fixture(patch = {}) {
  return {
    id: 'c1',
    orderId: 'o1',
    status: 'draft',
    displayStatus: 'needs_edit',
    templateVersion: 2,
    title: '大众 朗逸 2021 前刹车片更换',
    vehicle: '大众 朗逸',
    modelYear: '2021',
    mileageText: '约 8 万公里',
    contentVersion: 3,
    aiStatus: 'ready',
    aiStep: '',
    aiError: '',
    aiFallback: false,
    bodyText: '「故障现象」\n冷车刹车异响。\n\n「检测过程」\n前刹车片厚度不足。',
    bodyNodes: [
      { key: 'symptom', title: '故障现象', text: '冷车刹车异响。' },
      { key: 'inspect', title: '检测过程', text: '前刹车片厚度不足。' }
    ],
    faq: [
      { key: 'faq_0', question: '这次换了什么？', answer: '前刹车片。', fixed: false },
      { key: 'faq_1', question: '能不能开票？', answer: '可以开票，票种以门店确认为准。', fixed: true }
    ],
    images: [
      {
        id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: false,
        caption: '旧片磨损', sortOrder: 0, hasPublicCopy: true, sectionKey: 'inspect',
        publicPreviewUrl: 'https://public.test/c1/ci1.jpg', maskRegions: []
      },
      {
        id: 'ci2', sourcePhotoId: 'p2', excluded: false, needsMask: true,
        caption: '', sortOrder: 1, hasPublicCopy: false, sectionKey: 'inspect',
        publicPreviewUrl: '', maskRegions: []
      }
    ],
    evidenceGroups: [{
      key: 'repair',
      title: '施工留证',
      photos: [
        { id: 'p1', previewUrl: 'https://internal.test/p1.jpg' },
        { id: 'p2', previewUrl: 'https://internal.test/p2.jpg' }
      ]
    }],
    storeProfile: { name: '测试门店', city: '杭州市' },
    publishBlockers: [],
    ...patch
  };
}

function stubApi(overrides) {
  const original = {};
  const names = [
    'getCase', 'updateCase', 'maskCaseImage', 'publishCase', 'withdrawCase',
    'detectCaseImagePlates', 'generateCaseContent', 'getCaseCopyPack', 'listCases'
  ];
  names.forEach((name) => { original[name] = api[name]; });
  Object.assign(api, overrides);
  return () => Object.assign(api, original);
}

async function loadedPage(item, role = 'owner') {
  const calls = installWx(role);
  const restore = stubApi({
    getCase: async () => item,
    detectCaseImagePlates: async () => ({ detected: false, regions: [], notice: '' })
  });
  const page = loadPage('pages/case/detail/index.js');
  page.onLoad({ id: 'c1' });
  await waitFor(page, (entry) => !!entry.data.item);
  return { page, calls, restore };
}

test('案例 API 使用约定的版本化路径、请求体和超时', async () => {
  const calls = installWx();
  try {
    await api.updateCase('c 1', { expectedVersion: 2, title: '新标题' });
    await api.maskCaseImage('c1', 'ci1', { expectedVersion: 2, regions: [] });
    await api.generateCaseContent('c1');
    await api.getCaseCopyPack('c1');
    await api.publishCase('c1', { expectedVersion: 2, confirmed: true });
    await api.withdrawCase('c1', 2);
    const request = (url) => calls.requests.find((entry) => entry.url.includes(url));
    assert.match(request('/merchant/cases/c%201').url, /c%201$/);
    assert.equal(request('/merchant/cases/c%201').method, 'PATCH');
    assert.match(request('/images/ci1/mask').url, /images\/ci1\/mask$/);
    assert.equal(request('/images/ci1/mask').method, 'POST');
    assert.match(request('/ai-generate').url, /ai-generate$/);
    assert.equal(request('/ai-generate').method, 'POST');
    assert.match(request('/copy-pack').url, /copy-pack$/);
    assert.deepEqual(request('/publish').data, { expectedVersion: 2, confirmed: true });
    assert.equal(request('/withdraw').method, 'POST');
  } finally {
    cleanup();
  }
});

test('标题可改、正文只读；固定开票问题不能删，答案可改', async () => {
  const { page, calls, restore } = await loadedPage(fixture());
  try {
    assert.equal(page.data.titleInput, '大众 朗逸 2021 前刹车片更换');
    assert.equal(page.data.bodyNodes.length, 2);
    assert.equal(page.data.bodyNodes[1].title, '检测过程');
    assert.equal(page.data.faq.length, 2);

    page.onTitleInput({ detail: { value: '朗逸前刹车片更换' } });
    assert.equal(page.data.dirty, true);
    assert.ok(page.data.blockers.includes('有修改还没保存'));

    page.removeFaq({ currentTarget: { dataset: { index: 1 } } });
    assert.equal(page.data.faq.length, 2, '固定开票问题不能删');
    assert.ok(calls.toasts.some((entry) => /开票/.test(entry.title)));

    page.removeFaq({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.faq.length, 1);

    page.addFaq();
    assert.equal(page.data.faq.length, 2);
    page.onFaqAnswerInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '可以开电子发票。' } });
    assert.equal(page.data.faq[0].answer, '可以开电子发票。', '固定问题的答案可以改');
    assert.equal(page.data.faq[0].fixed, true);
  } finally {
    restore();
    cleanup(page);
  }
});

test('保存只提交标题、FAQ 与图片排序，不提交正文', async () => {
  const item = fixture();
  const { page, restore } = await loadedPage(item);
  let payload = null;
  const original = api.updateCase;
  api.updateCase = async (id, body) => {
    payload = { id, body };
    return fixture({ contentVersion: 4, title: body.title });
  };
  try {
    page.onTitleInput({ detail: { value: '朗逸前刹车片更换' } });
    page.deleteImage({ currentTarget: { dataset: { index: 1 } } });
    await page.save();
    assert.equal(payload.id, 'c1');
    assert.equal(payload.body.expectedVersion, 3);
    assert.equal(payload.body.title, '朗逸前刹车片更换');
    assert.equal(payload.body.sections, undefined, '正文只读，不能提交 sections');
    assert.deepEqual(payload.body.faq, [
      { question: '这次换了什么？', answer: '前刹车片。' },
      { question: '能不能开票？', answer: '可以开票，票种以门店确认为准。' }
    ]);
    assert.equal(payload.body.images[1].excluded, true, '删除的图片不进入案例');
    assert.equal(payload.body.images[1].sectionKey, 'inspect', '删除后仍保留所属正文节点');
    assert.equal(page.data.item.contentVersion, 4);
    assert.equal(page.data.dirty, false);
  } finally {
    api.updateCase = original;
    restore();
    cleanup(page);
  }
});

test('未打码只提醒不拦发布：确认后照常发布并带上确认', async () => {
  const { page, calls, restore } = await loadedPage(fixture());
  let published = null;
  const original = api.publishCase;
  api.publishCase = async (id, body) => {
    published = { id, body };
    return fixture({ status: 'published', displayStatus: 'published', publishBlockers: [] });
  };
  try {
    assert.ok(!page.data.blockers.some((entry) => /打码/.test(entry)), '打码不再是拦截项');
    assert.match(page.data.maskWarning, /敏感信息/);
    await page.publish();
    assert.equal(calls.modals.length, 1, '仍会弹发布确认，并带上打码提醒');
    assert.match(calls.modals[0].content, /建议先打码/);
    assert.match(calls.modals[0].content, /公开页会显示车主逐项确认的项数（含暂缓、不做）/);
    await calls.modals[0].success({ confirm: true });
    await waitFor(page, () => !!published);
    assert.deepEqual(published.body, { expectedVersion: 3, confirmed: true });
    assert.equal(page.data.item.status, 'published');
    assert.equal(page.data.canEdit, false);
  } finally {
    api.publishCase = original;
    restore();
    cleanup(page);
  }
});

test('案例编辑页的报价块显示车主逐项确认的项数（与公开页同一句话），没有确认数据时不显示', async () => {
  const item = fixture({
    bodyNodes: [
      { key: 'inspect', title: '检测过程', text: '前刹车片厚度不足。' },
      { key: 'quote', title: '报价', text: '' }
    ],
    caseFacts: {
      quote: {
        totalCents: 28000, paidCents: 28000, dueCents: 28000, discountCents: 0,
        items: [{ name: '前刹车片更换', amountCents: 28000 }],
        confirmation: { agreed: 2, deferred: 1, rejected: 1, ownerLink: true }
      }
    }
  });
  const { page, restore } = await loadedPage(item);
  try {
    const quoteNode = page.data.nodes.find((node) => node.key === 'quote');
    assert.equal(quoteNode.quote.confirmationText, '车主本人经专属链接逐项确认：同意 2 项、暂缓 1 项、不做 1 项');

    page.setData({ item: { ...page.data.item, caseFacts: { quote: { ...item.caseFacts.quote, items: [{ name: '前刹车片更换', amountCents: 28000 }], confirmation: { agreed: 1, deferred: 0, rejected: 0, ownerLink: false } } } } });
    page.refreshDerived();
    assert.equal(page.data.nodes.find((node) => node.key === 'quote').quote.confirmationText, '车主逐项确认：同意 1 项');

    page.setData({ item: { ...page.data.item, caseFacts: { quote: { items: [{ name: '前刹车片更换', amountCents: 28000 }] } } } });
    page.refreshDerived();
    assert.equal(page.data.nodes.find((node) => node.key === 'quote').quote.confirmationText, '', '旧案例没有确认汇总时不显示');
  } finally {
    restore();
    cleanup(page);
  }
});

test('复制文案和图片：文案进剪贴板，图片逐张存相册', async () => {
  const { page, calls, restore } = await loadedPage(fixture());
  const original = api.getCaseCopyPack;
  api.getCaseCopyPack = async () => ({
    caseId: 'c1',
    title: '大众 朗逸 2021 前刹车片更换',
    text: '大众 朗逸 2021 前刹车片更换\n\n【故障现象】\n冷车刹车异响。',
    images: [
      { imageId: 'ci1', caption: '旧片磨损', url: 'https://example.test/api/v1/merchant/case-preview-images/ci1' },
      { imageId: 'ci2', caption: '', url: 'https://example.test/api/v1/merchant/case-preview-images/ci2' }
    ]
  });
  try {
    // 这张单有未打码的图时不弹提醒，直接复制（提醒逻辑另有按钮测试覆盖）。
    page.setData({ maskWarning: '' });
    await page.copyAll();
    assert.equal(calls.clips.length, 1);
    assert.match(calls.clips[0].data, /前刹车片更换/);
    assert.equal(calls.downloads.length, 2);
    assert.equal(calls.album.length, 2);
    const modal = calls.modals.find((entry) => /文案已复制/.test(entry.title));
    assert.ok(modal);
    assert.match(modal.content, /2 张/);
  } finally {
    api.getCaseCopyPack = original;
    restore();
    cleanup(page);
  }
});

test('生成中进入轮询，生成完成后不再轮询', async () => {
  const running = fixture({ aiStatus: 'running', aiStep: '生成正文', displayStatus: 'generating' });
  const calls = installWx();
  const restore = stubApi({ getCase: async () => running });
  const page = loadPage('pages/case/detail/index.js');
  let polls = 0;
  page.startPoll = () => { polls += 1; };
  try {
    page.onLoad({ id: 'c1' });
    await waitFor(page, (entry) => !!entry.data.item);
    assert.equal(page.data.generating, true);
    assert.equal(page.data.aiStep, '生成正文');
    assert.equal(polls, 1);
  } finally {
    restore();
    cleanup(page);
  }
  assert.ok(calls);
});

test('重新生成正文走 AI 生成接口并进入生成中', async () => {
  const { page, calls, restore } = await loadedPage(fixture());
  let generated = 0;
  const original = api.generateCaseContent;
  api.generateCaseContent = async () => {
    generated += 1;
    return { aiStatus: 'running', aiStep: '整理工单事实' };
  };
  try {
    page.startPoll = () => {};
    await page.regenerate();
    assert.equal(calls.modals.length, 1, '重新生成前要确认会覆盖手工修改');
    await calls.modals[0].success({ confirm: true });
    await waitFor(page, () => generated > 0);
    assert.equal(page.data.generating, true);
    assert.equal(page.data.aiStep, '整理工单事实');
  } finally {
    api.generateCaseContent = original;
    restore();
    cleanup(page);
  }
});

test('触摸框选输出归一化坐标；保存后清掉需打码标记', async () => {
  const loaded = fixture({
    images: [
      { id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: false, caption: '旧片磨损', sortOrder: 0, hasPublicCopy: true, publicPreviewUrl: 'https://public.test/c1/ci1.jpg', maskRegions: [] },
      { id: 'ci2', sourcePhotoId: 'p2', excluded: false, needsMask: true, caption: '', sortOrder: 1, hasPublicCopy: true, publicPreviewUrl: 'https://public.test/c1/ci2.jpg', maskRegions: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.1 }] }
    ],
    publishBlockers: []
  });
  const { page, restore } = await loadedPage(loaded);
  let maskPayload = null;
  const original = api.maskCaseImage;
  api.getCase = async () => fixture({
    images: [
      { id: 'ci1', sourcePhotoId: 'p1', excluded: false, needsMask: false, caption: '旧片磨损', sortOrder: 0, hasPublicCopy: true, publicPreviewUrl: 'https://public.test/c1/ci1.jpg', maskRegions: [] },
      { id: 'ci2', sourcePhotoId: 'p2', excluded: false, needsMask: false, caption: '', sortOrder: 1, hasPublicCopy: true, publicPreviewUrl: 'https://public.test/c1/ci2.jpg', maskRegions: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.25 }] }
    ],
    publishBlockers: []
  });
  api.maskCaseImage = async (id, imageId, payload) => {
    maskPayload = { id, imageId, payload };
    return {};
  };
  try {
    assert.match(page.data.maskWarning, /敏感信息/, '未打码时只提醒，不拦截');
    await page.openMask({ currentTarget: { dataset: { index: 1 } } });
    assert.equal(page.data.maskVisible, true);
    assert.equal(page.data.maskRegions.length, 1, '已有打码区域回填到弹窗');
    page.clearMaskRegions();
    page._maskRect = { left: 100, top: 50, width: 200, height: 400 };
    page.onMaskTouchStart({ touches: [{ clientX: 150, clientY: 150 }] });
    page.onMaskTouchMove({ touches: [{ clientX: 250, clientY: 250 }] });
    page.onMaskTouchEnd();
    assert.deepEqual(page.data.maskRegions[0], {
      x: 0.25, y: 0.25, width: 0.5, height: 0.25, type: 'solid', color: '#20242b'
    });
    await page.saveMaskRegions();
    assert.equal(maskPayload.imageId, 'ci2');
    assert.equal(maskPayload.payload.expectedVersion, 3);
    assert.equal(maskPayload.payload.regions.length, 1);
    assert.equal(page.data.maskVisible, false);
    assert.equal(page.data.needsMaskCount, 0);
  } finally {
    api.maskCaseImage = original;
    restore();
    cleanup(page);
  }
});

test('图片按正文节点分组：进入页面就能看到节点下的图，取消后回到未选列表', async () => {
  const { page, restore } = await loadedPage(fixture());
  try {
    assert.equal(page.data.nodes.length, 2);
    assert.equal(page.data.nodes[1].key, 'inspect');
    assert.equal(page.data.nodes[1].images.length, 2, '两张检测图挂在「检测过程」下面');
    assert.equal(page.data.unselectedImages.length, 0);

    page.toggleImage({ currentTarget: { dataset: { index: 1 } } });
    assert.equal(page.data.nodes[1].images.length, 1);
    assert.equal(page.data.unselectedImages.length, 1);
    assert.equal(page.data.unselectedImages[0].sectionKey, 'inspect');

    page.toggleImage({ currentTarget: { dataset: { index: 1 } } });
    assert.equal(page.data.nodes[1].images.length, 2);
  } finally {
    restore();
    cleanup(page);
  }
});

test('WXML 只保留标题、正文、FAQ 与图片；发布出口与拦截文案齐全', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/case/detail/index.wxml'), 'utf8');
  assert.match(wxml, /bindinput="onTitleInput"/);
  // 打码弹窗：遮罩层单独拦截滑动，弹窗内部 scroll-view 才能滚到图片底部看全貌。
  assert.match(wxml, /class="case-mask-backdrop" catchtouchmove="noop"/);
  assert.doesNotMatch(wxml, /class="case-mask-modal" catchtouchmove="noop"/);
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/case/detail/index.wxss'), 'utf8');
  assert.match(wxss, /\.case-mask-panel\s*\{[^}]*height: 90vh/, '弹窗高度确定，滚动区才有高度');
  assert.match(wxml, /case-node__text/);
  assert.match(wxml, /wx:for="\{\{item.images\}\}"/, '图片嵌在正文节点里');
  assert.match(wxml, /全部检查项目/);
  assert.match(wxml, /实收/);
  assert.doesNotMatch(wxml, /报价合计/, '报价只留项目行和实收');
  assert.doesNotMatch(wxml, /「能不能开票？」固定保留/, '常见问题下方说明已删掉');
  assert.doesNotMatch(wxml, /待打码/, '图片不再整张糊掉');
  assert.doesNotMatch(wxml, /已删除的图片/, '不在页面上展示已删除图片');
  assert.doesNotMatch(wxml, /bindtap="moveImage"/, '不再提供左右移图按钮');
  assert.match(wxml, /发布到辙见案例库/);
  assert.match(wxml, /复制文案和图片/);
  assert.match(wxml, /重新生成正文/);
  assert.match(wxml, /发布前还要处理/);
  assert.doesNotMatch(wxml, /质量分/);
  assert.doesNotMatch(wxml, /重新检测/);
  assert.doesNotMatch(wxml, /agent-chat/);
  assert.doesNotMatch(wxml, /预览公开稿/);

  const js = fs.readFileSync(path.join(ROOT, 'pages/case/detail/index.js'), 'utf8');
  assert.match(js, /能不能开票/, '开票问题仍由页面兜底补上');
  assert.doesNotMatch(js, /reviewCase|getCasePublicPreview|confirmCasePublication/);
  assert.doesNotMatch(js, /onSectionInput|markCaseSectionReviewed/);

  const json = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/case/detail/index.json'), 'utf8'));
  assert.equal(json.usingComponents, undefined);
});
