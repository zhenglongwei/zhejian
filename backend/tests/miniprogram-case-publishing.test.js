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
  const calls = { modals: [], toasts: [], navigations: [], previews: [], requests: [] };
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
    previewImage(options) { calls.previews.push(options); },
    getStorageSync() { return ''; },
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
    title: '朗逸刹车检修',
    vehicle: '大众 朗逸',
    symptom: '制动异响',
    solution: '更换刹车片',
    status: 'draft',
    displayStatus: 'needs_review',
    reviewStatus: 'unreviewed',
    reviewStatusText: '待检测',
    latestReviewBatchId: '',
    contentVersion: 3,
    summarySaveRequired: false,
    editable: true,
    readOnly: false,
    qualityScore: 88,
    qualityThreshold: 70,
    qualityPassed: true,
    privacyPassed: false,
    privacyBlockReasons: [],
    publishConfirmed: false,
    confirmedContentVersion: null,
    amounts: {
      mainQuoteCents: 18000,
      supplementCents: 10000,
      totalCents: 28000,
      agreedItemCount: 3,
      priceNote: '仅含本单已确认项目'
    },
    price: 28000,
    priceNote: '仅含本单已确认项目',
    sections: [
      { key: 'intake', title: '车主诉求', body: '制动异响', sortOrder: 0 },
      { key: 'finding', title: '检查发现', body: '刹车片磨损', sortOrder: 1 },
      { key: 'quote', title: '项目与费用构成', body: '主报价与增项已确认', sortOrder: 2 }
    ],
    images: [{
      id: 'ci1',
      sourcePhotoId: 'p1',
      excluded: false,
      sortOrder: 0,
      hasPublicCopy: true,
      publicPreviewUrl: 'https://public.test/c1/ci1.jpg',
      maskRegions: [],
      reviewStatus: 'passed'
    }],
    evidenceGroups: [
      {
        key: 'repair', title: '施工留证',
        photos: [
          { id: 'p1', previewUrl: 'https://internal.test/p1.jpg' },
          { id: 'p2', previewUrl: 'https://internal.test/p2.jpg' }
        ]
      },
      {
        key: 'delivery', title: '交车车况（内部）',
        photos: [{ id: 'p3', previewUrl: 'https://internal.test/p3.jpg' }]
      }
    ],
    ...patch
  };
}

function stubApi(overrides) {
  const original = {};
  const names = [
    'getCase', 'getLatestCaseReview', 'updateCase', 'reviewCase', 'maskCaseImage',
    'getCasePublicPreview', 'confirmCasePublication', 'publishCase', 'withdrawCase', 'listCases'
  ];
  names.forEach((name) => { original[name] = api[name]; });
  Object.assign(api, overrides);
  return () => Object.assign(api, original);
}

async function loadedPage(item, role = 'owner') {
  const calls = installWx(role);
  const restore = stubApi({
    getCase: async () => item,
    getLatestCaseReview: async () => null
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
    await api.reviewCase('c1', 2);
    await api.getLatestCaseReview('c1');
    await api.maskCaseImage('c1', 'ci1', { expectedVersion: 2, regions: [] });
    await api.getCasePublicPreview('c1', 2);
    await api.confirmCasePublication('c1', 2);
    await api.publishCase('c1', { expectedVersion: 2, confirmed: true });
    await api.withdrawCase('c1', 2);
    const request = (url) => calls.requests.find((entry) => entry.url.includes(url));
    assert.match(request('/merchant/cases/c%201').url, /c%201$/);
    assert.equal(request('/merchant/cases/c%201').method, 'PATCH');
    assert.equal(request('/review').data.expectedVersion, 2);
    assert.match(request('/review/latest').url, /review\/latest$/);
    assert.match(request('/images/ci1/mask').url, /images\/ci1\/mask$/);
    assert.equal(request('/images/ci1/mask').method, 'POST');
    assert.match(request('/public-preview').url, /expectedVersion=2$/);
    assert.equal(request('/confirm').data.expectedVersion, 2);
    assert.deepEqual(request('/publish').data, { expectedVersion: 2, confirmed: true });
    assert.equal(request('/withdraw').method, 'POST');
  } finally {
    cleanup();
  }
});

test('旧草稿状态写入页面；保存成功后清除旧汇总标记并使用新版本', async () => {
  const item = fixture({ summarySaveRequired: true, contentVersion: 1 });
  const { page, restore } = await loadedPage(item);
  const originalUpdate = api.updateCase;
  api.updateCase = async () => fixture({ summarySaveRequired: false, contentVersion: 2 });
  try {
    assert.equal(page.data.summarySaveRequired, true);
    const saved = await page.saveCase();
    assert.equal(saved.contentVersion, 2);
    assert.equal(page.data.summarySaveRequired, false);
    assert.equal(page.data.primaryAction, 'review');
    const payload = page.buildUpdatePayload();
    assert.equal(payload.expectedVersion, 2);
  } finally {
    api.updateCase = originalUpdate;
    restore();
    cleanup(page);
  }
});

test('旧草稿主按钮更新汇总；保存失败保留文字、版本请求与具体原因', async () => {
  const item = fixture({ summarySaveRequired: true });
  let payload = null;
  const { page, restore } = await loadedPage(item);
  const originalUpdate = api.updateCase;
  api.updateCase = async (id, body) => {
    payload = { id, body };
    const error = new Error('保存失败');
    error.data = { reasons: ['finding：请补充全部异常'] };
    throw error;
  };
  try {
    assert.equal(page.data.primaryText, '保存并更新汇总');
    assert.equal(page.data.amountRows.length, 3);
    assert.ok(page.data.imageCandidates.some((image) => image.sourcePhotoId === 'p2' && !image.id));
    page.onFieldInput({ currentTarget: { dataset: { field: 'title' } }, detail: { value: '修改后的真实标题' } });
    await page.save();
    assert.equal(payload.id, 'c1');
    assert.equal(payload.body.expectedVersion, 3);
    assert.equal(payload.body.title, '修改后的真实标题');
    assert.equal(payload.body.sections.length, 3);
    assert.equal(page.data.form.title, '修改后的真实标题');
    assert.deepEqual(page.data.actionErrors, ['finding：请补充全部异常']);
    assert.equal(page.data.saving, false);
  } finally {
    api.updateCase = originalUpdate;
    restore();
    cleanup(page);
  }
});

test('无发布权限角色与已发布状态无编辑入口；只有有发布权限者可撤回', async () => {
  const noPublish = await loadedPage(fixture(), 'unknown');
  try {
    assert.equal(noPublish.page.data.canEdit, false);
    assert.equal(noPublish.page.data.primaryText, '');
    let updateCalls = 0;
    api.updateCase = async () => { updateCalls += 1; };
    await noPublish.page.save();
    assert.equal(updateCalls, 0);
    assert.match(noPublish.page.data.nextStep, /仅可查看/);
  } finally {
    noPublish.restore();
    cleanup(noPublish.page);
  }

  const staff = await loadedPage(fixture(), 'staff');
  try {
    assert.equal(staff.page.data.canEdit, true);
  } finally {
    staff.restore();
    cleanup(staff.page);
  }

  const published = await loadedPage(fixture({
    status: 'published', displayStatus: 'published', editable: false, readOnly: true,
    publishedContentVersion: 3, publishedAt: Date.now(), publishConfirmed: true
  }));
  try {
    assert.equal(published.page.data.canEdit, false);
    assert.equal(published.page.data.primaryAction, 'withdraw');
    assert.equal(published.page.data.primaryText, '撤回公开');
    assert.equal(published.page.data.formSections[0].body, '制动异响');
  } finally {
    published.restore();
    cleanup(published.page);
  }
});

test('触摸框选输出归一化坐标，支持撤销/清空；失败时区域不丢', async () => {
  const { page, restore } = await loadedPage(fixture());
  let maskPayload = null;
  api.maskCaseImage = async (id, imageId, payload) => {
    maskPayload = { id, imageId, payload };
    const error = new Error('图片处理失败');
    error.data = { reasons: ['原图读取失败，请重试'] };
    throw error;
  };
  try {
    await page.openMask({ currentTarget: { dataset: { source: 'p1' } } });
    assert.equal(page.data.maskVisible, true);
    page._maskRect = { left: 100, top: 50, width: 200, height: 400 };
    page.onMaskTouchStart({ touches: [{ clientX: 150, clientY: 150 }] });
    page.onMaskTouchMove({ touches: [{ clientX: 250, clientY: 250 }] });
    page.onMaskTouchEnd();
    assert.equal(page.data.maskRegions.length, 1);
    assert.deepEqual(page.data.maskRegions[0], {
      x: 0.25, y: 0.25, width: 0.5, height: 0.25, type: 'solid', color: '#20242b'
    });
    await page.saveMaskRegions();
    assert.equal(maskPayload.imageId, 'ci1');
    assert.equal(maskPayload.payload.expectedVersion, 3);
    assert.equal(maskPayload.payload.regions.length, 1);
    assert.match(page.data.maskError, /原图读取失败/);
    assert.equal(page.data.maskVisible, true);
    assert.equal(page.data.maskRegions.length, 1);

    page.undoMaskRegion();
    assert.equal(page.data.maskRegions.length, 0);
    page.setData({ maskRegions: [{ x: 0, y: 0, width: 0.2, height: 0.2 }] });
    page.clearMaskRegions();
    assert.equal(page.data.maskRegions.length, 0);
  } finally {
    restore();
    cleanup(page);
  }
});

test('检测失败展示逐项原因并保留输入；旧版本批次不能作为通过依据', async () => {
  const item = fixture({
    contentVersion: 4,
    latestReviewBatchId: 'b4',
    reviewStatus: 'passed',
    privacyPassed: true
  });
  const { page, restore } = await loadedPage(item);
  try {
    assert.equal(page.data.reviewPassed, false, '没有当前版本批次详情时不能仅凭旧状态通过');
    page.onFieldInput({ currentTarget: { dataset: { field: 'symptom' } }, detail: { value: '保留这段故障描述' } });
    assert.equal(page.data.primaryAction, 'save');
    await page.refresh();
    assert.equal(page.data.form.symptom, '保留这段故障描述', '静默刷新不能覆盖未保存输入');
    page.setData({ savedForm: page.formSignature(page.data.form, page.data.formSections) });
    page.refreshDirty();
    page.refreshDerived();
    const error = new Error('检测未通过');
    error.data = {
      items: [
        { field: '检查发现', reason: '疑似完整车牌', suggestion: '请遮挡或删除' },
        { imageId: 'ci1', reason: '图片检测超时，结果不确定' }
      ]
    };
    api.reviewCase = async () => { throw error; };
    await page.startReview();
    assert.equal(page.data.form.symptom, '保留这段故障描述');
    assert.equal(page.data.actionErrors.length, 2);
    assert.match(page.data.actionErrors[0], /检查发现：疑似完整车牌/);
    assert.match(page.data.actionErrors[1], /图片 1：图片检测超时/);
    assert.doesNotMatch(page.data.actionErrors[1], /ci1/);
    assert.equal(page.data.reviewing, false);
  } finally {
    restore();
    cleanup(page);
  }
});

test('文字编辑推进案例版本后，未变化图片的旧图片版本不阻止当前批次通过', async () => {
  const item = fixture({ contentVersion: 6, latestReviewBatchId: 'b6' });
  const { page, restore } = await loadedPage(item);
  const batch = {
    id: 'b6', contentVersion: 6, status: 'passed', completedAt: new Date().toISOString(),
    results: {
      items: [],
      text: { passed: true, complete: true, status: 'passed', semanticStatus: 'passed' },
      images: [{ imageId: 'ci1', sourcePhotoId: 'p1', passed: true, complete: true, status: 'passed' }]
    }
  };
  try {
    page.setData({ reviewBatch: batch });
    page.refreshDerived();
    assert.equal(page.data.reviewPassed, true);
    assert.equal(page.data.primaryAction, 'preview');
  } finally {
    restore();
    cleanup(page);
  }
});

test('预览校验当前版本，确认文案准确，确认后才调用发布', async () => {
  const item = fixture({
    reviewStatus: 'passed',
    latestReviewBatchId: 'b3',
    privacyPassed: true,
    publishConfirmed: false
  });
  const { page, calls, restore } = await loadedPage(item);
  const batch = {
    id: 'b3', contentVersion: 3, status: 'passed', completedAt: new Date().toISOString(),
    results: {
      items: [],
      text: { passed: true, complete: true, status: 'passed', semanticStatus: 'passed' },
      images: [{ imageId: 'ci1', sourcePhotoId: 'p1', passed: true, complete: true, status: 'passed' }]
    }
  };
  api.reviewCase = async () => batch;
  await page.startReview();
  assert.equal(page.data.reviewPassed, true);
  assert.equal(page.data.primaryAction, 'preview');
  let confirmedVersion = null;
  let publishedPayload = null;
  api.getCasePublicPreview = async (id, version) => ({
    contentVersion: version,
    title: item.title,
    symptom: item.symptom,
    solution: item.solution,
    amounts: item.amounts,
    priceNote: item.priceNote,
    sections: item.sections,
    images: [{ id: 'ci1', publicUrl: 'https://public.test/ci1.jpg' }],
    store: { name: '测试门店', city: '杭州' }
  });
  api.confirmCasePublication = async (id, version) => {
    confirmedVersion = version;
    return item;
  };
  api.publishCase = async (id, payload) => {
    publishedPayload = payload;
    return Object.assign({}, item, { status: 'published', publishConfirmed: true });
  };
  try {
    await page.openPreview({ forPublish: true });
    assert.equal(page.data.previewData.contentVersion, 3);
    assert.equal(page.data.previewCanPublish, true);
    await page.confirmPreviewPublish();
    assert.match(calls.modals[0].content, /公开后任何人可见，撤回不能保证已转载内容消失/);
    calls.modals[0].success({ confirm: true });
    await waitFor(page, () => !!publishedPayload);
    assert.equal(confirmedVersion, 3);
    assert.deepEqual(publishedPayload, { expectedVersion: 3, confirmed: true });

    page.setData({ previewVisible: true, previewData: { contentVersion: 2 }, previewVersion: 2 });
    let publishCalls = 0;
    api.publishCase = async () => { publishCalls += 1; };
    await page.confirmPreviewPublish();
    assert.equal(publishCalls, 0);
  } finally {
    restore();
    cleanup(page);
  }
});

test('撤回提交 expectedVersion；列表进入详情而不直接绕过预览发布', async () => {
  const item = fixture({ status: 'published', displayStatus: 'published', editable: false });
  const { page, calls, restore } = await loadedPage(item);
  let withdrawVersion = null;
  api.withdrawCase = async (id, version) => {
    withdrawVersion = version;
    return Object.assign({}, item, { status: 'withdrawn', displayStatus: 'withdrawn' });
  };
  try {
    const pending = page.withdraw();
    assert.match(calls.modals[0].content, /公开详情和列表立即不可见/);
    calls.modals[0].success({ confirm: true });
    await pending;
    await waitFor(page, () => withdrawVersion === 3);
    assert.equal(page.data.item.status, 'withdrawn');
  } finally {
    restore();
    cleanup(page);
  }

  const listCalls = installWx();
  const restoreList = stubApi({ listCases: async () => [fixture({ displayStatus: 'ready' })] });
  const list = loadPage('pages/cases/index.js');
  list.onShow();
  await waitFor(list, (entry) => entry.data.cases.length === 1);
  try {
    assert.equal(list.data.cases[0].statusText, '可预览');
    list.goCase({ currentTarget: { dataset: { id: 'c1' } } });
    assert.match(listCalls.navigations[0].url, /pages\/case\/detail\/index\?id=c1/);
  } finally {
    restoreList();
    cleanup(list);
  }
});

test('全新草稿默认选入代表图且需保存后才生效；生成公开副本后自动进入下一张', async () => {
  const evidenceGroups = [
    { key: 'finding', title: '检测依据', photos: [{ id: 'f1', previewUrl: 'https://internal.test/f1.jpg' }] },
    {
      key: 'repair', title: '施工留证',
      photos: [{ id: 'r1', previewUrl: 'https://internal.test/r1.jpg' }, { id: 'r2', previewUrl: 'https://internal.test/r2.jpg' }]
    },
    { key: 'quality', title: '质检', photos: [{ id: 'q1', previewUrl: 'https://internal.test/q1.jpg' }] }
  ];
  const selectedImages = (publicCopyId) => ['f1', 'r1', 'q1'].map((source) => ({
    id: `ci_${source}`,
    sourcePhotoId: source,
    excluded: false,
    sortOrder: 0,
    hasPublicCopy: source === publicCopyId,
    publicPreviewUrl: source === publicCopyId ? `https://public.test/${source}.jpg` : '',
    maskRegions: [],
    reviewStatus: 'unreviewed'
  }));
  const { page, restore } = await loadedPage(fixture({ images: [], evidenceGroups }));
  const originalUpdate = api.updateCase;
  const originalMask = api.maskCaseImage;
  try {
    assert.deepEqual(
      page.data.imageCandidates.filter((image) => !image.excluded).map((image) => image.sourcePhotoId),
      ['f1', 'r1', 'q1'],
      '检测依据、施工过程、验证结果各默认选入 1 张'
    );
    assert.equal(page.data.imageCandidates.find((image) => image.sourcePhotoId === 'r2').excluded, true);
    assert.equal(page.data.dirty, true, '默认选择需保存后才生效');
    assert.equal(page.data.primaryAction, 'save');
    assert.equal(page.data.missingCopyCount, 3);

    api.updateCase = async () => fixture({ contentVersion: 4, images: selectedImages(''), evidenceGroups });
    api.maskCaseImage = async () => ({
      item: fixture({ contentVersion: 5, images: selectedImages('f1'), evidenceGroups })
    });
    await page.openMask({ currentTarget: { dataset: { source: 'f1' } } });
    assert.equal(page.data.maskVisible, true);
    assert.equal(page.data.maskImage.id, 'ci_f1');
    await page.saveMaskRegions();
    assert.equal(page.data.maskVisible, true, '还有入选图片待处理时保持弹窗');
    assert.equal(page.data.maskImage.sourcePhotoId, 'r1', '自动进入下一张待处理图片');
    assert.equal(page.data.maskPendingText, '第 1 张 / 共 2 张');
  } finally {
    api.updateCase = originalUpdate;
    api.maskCaseImage = originalMask;
    restore();
    cleanup(page);
  }
});

test('WXML 保留分区、原图/副本区分、触摸框选与确认文案；字号和标签合规', () => {
  const file = path.join(ROOT, 'pages/case/detail/index.wxml');
  const source = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  [
    '公开文字', '费用构成', '公开图片', '检测与公开条件', '公开预览',
    'bindinput="onFieldInput"', 'bindinput="onSectionInput"',
    'bindtouchstart="onMaskTouchStart"', 'catchtouchmove="onMaskTouchMove"',
    'bindtouchend="onMaskTouchEnd"', 'undoMaskRegion', 'clearMaskRegions',
    'saveMaskRegions', '内部原图', '公开副本', 'previewData', 'reviewIssues',
    '人物只框面部', '手臂、身体、腿部或背影无需遮挡',
    '公开后任何人可见，撤回不能保证已转载内容消失'
  ].forEach((token) => assert.ok(source.includes(token), `缺少 ${token}`));

  const stack = [];
  const tagPattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = tagPattern.exec(source))) {
    const token = match[0];
    const name = match[1];
    if (token.startsWith('<!') || token.endsWith('/>')) continue;
    if (token.startsWith('</')) assert.equal(stack.pop(), name, `闭合标签 ${name} 不匹配`);
    else stack.push(name);
  }
  assert.deepEqual(stack, []);

  const wxss = fs.readFileSync(path.join(ROOT, 'pages/case/detail/index.wxss'), 'utf8');
  const sizes = [...wxss.matchAll(/font-size:\s*([0-9.]+)(rpx|px)/g)];
  sizes.forEach((size) => {
    const value = Number(size[1]);
    const rpx = size[2] === 'px' ? value * 2 : value;
    assert.ok(rpx >= 20, `字号低于 20rpx: ${size[0]}`);
  });
  assert.match(wxss, /@media \(max-width: 340px\)/);
  assert.match(wxss, /overflow-wrap:\s*anywhere/);
  assert.match(wxss, /max-width:\s*100%/);
});
