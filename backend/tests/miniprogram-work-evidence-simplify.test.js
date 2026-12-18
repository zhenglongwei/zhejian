const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '../..');

function loadPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/work-evidence/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    Object.keys(patch).forEach((key) => {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!target[parts[i]]) target[parts[i]] = {};
        target = target[parts[i]];
      }
      target[parts[parts.length - 1]] = patch[key];
    });
    if (callback) callback();
  };
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['advisor'] }, env: 'api' } });
  global.wx = {
    showToast() {},
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectViewport() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(cb) { cb([null, null]); }
      };
      return query;
    },
    pageScrollTo() {}, previewImage() {}, navigateTo() {}
  };
  return page;
}

function line(supplyType = 'service') {
  return { id: 'l1', name: '车身划痕修复', qty: 1, supplyType, partBrand: '', partModel: '' };
}

test('纯工时项目只平铺完工照，过程/扭矩/施工前全部进入折叠补充区', () => {
  const page = loadPage();
  const item = page.makeItem({ quotes: [], works: [], photos: [] }, line('service'), true);
  const primary = item.groups.filter((group) => group.primary);
  assert.deepEqual(primary.map((group) => group.kind), ['finish']);
  assert.equal(item.groups.find((group) => group.kind === 'assembly').optional, true);
  assert.equal(item.groups.find((group) => group.kind === 'torque').optional, true);
  assert.equal(item.groups.find((group) => group.kind === 'before').hiddenUpload, true);
  assert.equal(item.groups.find((group) => group.kind === 'before').photos.length, 0);
  assert.equal(item.showExtraPhotos, false);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('含配件项目仅多新件和旧件两个主照片位；无旧件时不要求独立原因输入', async () => {
  const page = loadPage();
  const item = page.makeItem({ quotes: [], works: [], photos: [] }, line('parts'), true);
  assert.deepEqual(item.groups.filter((group) => group.primary).map((group) => group.kind), ['finish', 'new_part', 'old_part']);
  assert.equal(item.missing.includes('施工说明'), false, '空白说明可由系统生成，角标不再提示填写说明');
  assert.equal(item.noteExpanded, false);
  assert.equal(item.moreToolsExpanded, false);
  page.setData({ items: [item], fieldErrors: {}, formErrors: [] });
  item.oldPartsStatus = 'not_applicable';
  item.note = '';
  item.actionBasis = 'replaced_recovered';
  assert.equal(page.validateWorkItem(0, true), true, '无旧件和空白说明均不再重复要求文字');
  item.note = '待补充实际结果';
  assert.equal(page.validateWorkItem(0, true), false, '占位草稿仍需处理');
  item.note = '划痕修复，未更换配件，无旧件';
  assert.equal(page.validateWorkItem(0, true), true);
  item.actionBasis = '';
  assert.equal(page.validateWorkItem(0, true), false, '无法自动判断的处理依据仍需选择');
  page.setActionBasis({ currentTarget: { dataset: { index: 0, value: 'replaced_recovered' } } });
  assert.equal(page.validateWorkItem(0, true), true);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.doesNotMatch(wxml, /work-old-parts-note/);
  assert.doesNotMatch(wxml, /无旧件 \/ 不适用原因/);
  assert.match(wxml, /item\.showExtraPhotos/);
  assert.doesNotMatch(wxml, /检查照片可在工单预检中查看/);
  assert.match(wxml, /更多照片 \/ 检查依据/);
  assert.match(wxml, /wx:if="\{\{!group\.primary\}\}"/);
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxss'), 'utf8');
  assert.match(wxss, /\.work-photos\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*repeat\(4/s);
  assert.ok(wxml.includes('class="form-required">*</text>'));
  delete global.Page; delete global.wx; delete global.getApp;
});

test('有明确预检异常且本次处理时自动带出依据；其余情况带出默认值且不推定故障，手动选择可覆盖', () => {
  const page = loadPage();
  const repairLine = line('parts');
  repairLine.name = '更换刹车片';
  const order = {
    quotes: [],
    works: [],
    photos: [],
    inspectionItems: [{
      id: 'i_brake', name: '刹车片/刹车盘厚度', bodyPart: '左前刹车片',
      result: 'abnormal', handling: 'now', photoId: 'p_brake'
    }]
  };
  const automatic = page.makeItem(order, repairLine, true);
  assert.equal(automatic.actionBasis, 'confirmed_fault');
  assert.equal(automatic.actionBasisAuto, true);
  assert.equal(automatic.actionBasisDefault, false);
  assert.equal(automatic.actionBasisExpanded, false);
  assert.equal(automatic.actionBasisLabel, '检测确认故障');
  assert.match(automatic.actionBasisSourceName, /左前刹车片/);

  const linkedByPhoto = page.makeItem({
    ...order,
    photos: [{ id: 'p_quote', inspectionItemId: 'i_brake' }]
  }, { ...repairLine, name: '底盘检修作业', evidence: { photoId: 'p_quote' } }, true);
  assert.equal(linkedByPhoto.actionBasis, 'confirmed_fault', '名称不同也可通过报价依据照片定位检查项');

  const saved = page.makeItem({
    ...order,
    works: [{ quoteLineId: 'l1', actionBasis: 'replaced_recovered' }]
  }, repairLine, true);
  assert.equal(saved.actionBasis, 'replaced_recovered');
  assert.equal(saved.actionBasisAuto, false, '已保存的人工选择不能被预检建议覆盖');

  const historicalMissing = page.makeItem({
    ...order,
    works: [{ quoteLineId: 'l1', completedAt: new Date('2026-12-15T00:00:00Z') }]
  }, repairLine, true);
  assert.equal(historicalMissing.actionBasis, '', '已完工历史记录不能被补写自动建议');
  assert.equal(historicalMissing.actionBasisAuto, false);

  const ambiguous = page.makeItem({
    ...order,
    inspectionItems: [{ ...order.inspectionItems[0], handling: 'observe' }]
  }, repairLine, true);
  assert.equal(ambiguous.actionBasis, 'owner_request', '没有本次处理结论时不推定故障，只带出更换类默认值');
  assert.equal(ambiguous.actionBasisAuto, true);
  assert.equal(ambiguous.actionBasisDefault, true);
  assert.match(ambiguous.actionBasisAutoText, /默认带出/);

  const repairOnly = page.makeItem({ quotes: [], works: [], photos: [] }, { ...line('service'), name: '车身划痕修复' }, true);
  assert.equal(repairOnly.actionBasis, 'replaced_recovered', '修复类项目默认按处理后恢复带出');
  assert.equal(repairOnly.actionBasisDefault, true);

  const noItems = page.makeItem({ quotes: [], works: [], photos: [] }, repairLine, true);
  assert.equal(noItems.actionBasis, 'owner_request');
  assert.equal(noItems.actionBasisDefault, true);
  page.setData({ items: [noItemForPage(noItems)], fieldErrors: [], formErrors: [] });
  page.toggleActionBasis({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.items[0].actionBasisExpanded, true);
  page.setActionBasis({ currentTarget: { dataset: { index: 0, value: 'owner_request' } } });
  assert.equal(page.data.items[0].actionBasis, 'owner_request');
  assert.equal(page.data.items[0].actionBasisLabel, '车主要求更换 / 升级');
  assert.equal(page.data.items[0].actionBasisAuto, false);
  assert.equal(page.data.items[0].actionBasisExpanded, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /class="action-basis__bar"/);
  assert.match(wxml, /wx:if="\{\{item\.actionBasisExpanded && item\.editable\}\}"/);
  assert.match(wxml, /wx:for-index="basisIndex"/);
  assert.doesNotMatch(wxml, /basis\.hint/);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('旧件可勾选检查图并折叠多图；引用不重复上传，超过三张默认折叠', async () => {
  const page = loadPage();
  const repairLine = line('parts');
  const inspectionPhotos = [
    { id: 'p_i1', stage: 'inspect', url: 'storage://i1.jpg', previewUrl: 'https://img.test/i1.jpg', captionStatus: 'confirmed', inspectionItemId: 'i1' },
    { id: 'p_i2', stage: 'inspect', url: 'storage://i2.jpg', previewUrl: 'https://img.test/i2.jpg', captionStatus: 'confirmed', inspectionItemId: 'i1' }
  ];
  const order = {
    quotes: [], works: [], photos: inspectionPhotos,
    inspectionItems: [{ id: 'i1', name: '车身划痕、漆面与外观件', result: 'abnormal', handling: 'now', photoId: 'p_i1' }]
  };
  const item = page.makeItem(order, repairLine, true);
  assert.equal(item.oldPartCandidates.length, 2);
  const oldGroup = item.groups.find((group) => group.kind === 'old_part');
  assert.equal(oldGroup.photos.length, 0);
  assert.equal(oldGroup.visiblePhotos.length, 0);

  const manyPhotos = Array.from({ length: 5 }, (_, index) => ({
    id: `p_old_${index}`, clientId: `p_old_${index}`, saved: true, url: `storage://old-${index}.jpg`
  }));
  const crowded = {
    ...item,
    groups: item.groups.map((group) => group.kind === 'old_part'
      ? { ...group, photos: manyPhotos, visiblePhotos: manyPhotos.slice(0, 3), hiddenPhotoCount: 2 }
      : group)
  };
  page.setData({ items: [crowded], fieldErrors: {}, formErrors: [] });
  page.toggleGroupPhotos({ currentTarget: { dataset: { itemIndex: 0, kind: 'old_part' } } });
  assert.equal(page.data.items[0].groups.find((group) => group.kind === 'old_part').visiblePhotos.length, 5);
  page.toggleGroupPhotos({ currentTarget: { dataset: { itemIndex: 0, kind: 'old_part' } } });
  assert.equal(page.data.items[0].groups.find((group) => group.kind === 'old_part').visiblePhotos.length, 3);

  const referenced = {
    ...item,
    oldPartPhotoIds: ['p_i1'],
    groups: item.groups.map((group) => group.kind === 'old_part' ? {
      ...group,
      photos: [{ ...inspectionPhotos[0], clientId: 'p_i1', saved: true, referenced: true }]
    } : group)
  };
  page.setData({ items: [referenced], fieldErrors: {}, formErrors: [] });
  assert.deepEqual(page.collectPhotos(page.data.items[0]), [], '已保存的检查图引用不能作为新照片再次上传');

  let request = null;
  const api = require('../../services/api');
  const original = api.saveWorkEvidence;
  api.saveWorkEvidence = (orderId, payload) => {
    request = payload;
    return Promise.resolve({ ...order, works: [{ quoteLineId: 'l1', oldPartPhotoIds: payload.oldPartPhotoIds }] });
  };
  try {
    page.toggleOldPartCandidate({ currentTarget: { dataset: { index: 0, photoId: 'p_i2' } } });
    page.persistOldPartReferences(0, ['p_i1', 'p_i2']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(request.oldPartPhotoIds, ['p_i1', 'p_i2']);
    assert.equal(request.complete, false);
  } finally {
    api.saveWorkEvidence = original;
    delete global.Page; delete global.wx; delete global.getApp;
  }
});

test('两项以上含配件未完工项目可整单统一旧件去向，请求保留各自说明、依据和引用', async () => {
  const page = loadPage();
  const firstLine = { ...line('parts'), id: 'l1', name: '更换近光灯泡' };
  const secondLine = { ...line('parts'), id: 'l2', name: '更换雨刮片' };
  const order = {
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', lines: [firstLine, secondLine] }],
    works: [
      { id: 'w1', quoteLineId: 'l1', note: '已检查灯光', actionBasis: 'confirmed_fault', oldPartPhotoIds: ['p_old_1'] },
      { id: 'w2', quoteLineId: 'l2', note: '', actionBasis: 'owner_request', oldPartsStatus: 'keep' }
    ],
    photos: []
  };
  const first = page.makeItem(order, firstLine, true);
  const second = page.makeItem(order, secondLine, true);
  page.setData({ orderId: 'o1', order, items: [first, second] });
  page.refreshOldPartsBulk();
  assert.equal(page.data.oldPartsBulkText, '各项不同，可统一修改');

  const requests = [];
  const api = require('../../services/api');
  const original = api.saveWorkEvidence;
  api.saveWorkEvidence = (orderId, payload) => {
    requests.push({ orderId, payload: JSON.parse(JSON.stringify(payload)) });
    const quoteLineId = payload.quoteLineId;
    return Promise.resolve({
      ...order,
      works: order.works.map((work) => work.quoteLineId === quoteLineId
        ? { ...work, ...payload, id: work.id }
        : work)
    });
  };
  try {
    page.applyOldPartsToAll({ currentTarget: { dataset: { value: 'not_applicable' } } });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((entry) => entry.payload.quoteLineId).sort(), ['l1', 'l2']);
    assert.ok(requests.every((entry) => entry.orderId === 'o1' && entry.payload.complete === false));
    assert.ok(requests.every((entry) => entry.payload.oldPartsStatus === 'not_applicable'));
    assert.ok(requests.every((entry) => Array.isArray(entry.payload.photos) && entry.payload.photos.length === 0));
    const firstRequest = requests.find((entry) => entry.payload.quoteLineId === 'l1').payload;
    assert.equal(firstRequest.note, '已检查灯光');
    assert.equal(firstRequest.actionBasis, 'confirmed_fault');
    assert.deepEqual(firstRequest.oldPartPhotoIds, ['p_old_1']);
    assert.equal(page.data.items.every((item) => item.oldPartsStatus === 'not_applicable'), true);
    assert.equal(page.data.oldPartsBulkStatus, 'not_applicable');
    assert.match(fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8'), /bindtap="applyOldPartsToAll"/);
  } finally {
    api.saveWorkEvidence = original;
    delete global.Page; delete global.wx; delete global.getApp;
  }
});

function noItemForPage(item) {
  return {
    ...item,
    note: '已按车主要求更换，无旧件',
    oldPartsStatus: 'keep',
    groups: item.groups.map((group) => ({ ...group, photos: [{ url: 'https://example.com/p.jpg', saved: true }] }))
  };
}

test('施工前依据聚合报价、检查项和深度诊断/拆检照片，但不混入施工上传组', () => {
  const page = loadPage();
  const repairLine = line('service');
  repairLine.name = '车身划痕、漆面与外观件';
  repairLine.evidence = { photoId: 'p_quote', note: '' };
  const order = {
    quotes: [{
      id: 'q1',
      status: 'confirmed',
      lines: [
        repairLine,
        { id: 'l_diag', kind: 'repair', name: '深度检测费', evidence: { photoId: 'p_diag' } },
        { id: 'l_other', kind: 'repair', name: '刹车片更换', evidence: { photoId: 'p_other_quote' } }
      ]
    }],
    inspectionItems: [
      { id: 'i_body', name: '车身划痕', groupName: '外观检查', photoId: 'p_item' },
      { id: 'i_teardown', name: '拆检检查', groupName: '深度检测 / 拆检', photoId: 'p_teardown' },
      { id: 'i_brake', name: '刹车片', groupName: '底盘检查', photoId: 'p_other_item' }
    ],
    works: [{ id: 'w1', quoteLineId: 'l1' }],
    photos: [
      { id: 'p_quote', stage: 'inspect', url: 'quote.jpg', caption: '报价时的划痕' },
      { id: 'p_item', stage: 'inspect', url: 'item.jpg', inspectionItemId: 'i_body' },
      { id: 'p_later', stage: 'inspect', url: 'later.jpg', inspectionItemId: 'i_body' },
      { id: 'p_diag', stage: 'inspect', url: 'diag.jpg' },
      { id: 'p_teardown', stage: 'inspect', url: 'teardown.jpg' },
      { id: 'p_other_quote', stage: 'inspect', url: 'other-quote.jpg' },
      { id: 'p_other_item', stage: 'inspect', url: 'other-item.jpg', inspectionItemId: 'i_brake' },
      { id: 'p_unrelated', stage: 'inspect', url: 'unrelated.jpg' },
      { id: 'p_work_before', stage: 'repair', workId: 'w1', evidenceKind: 'before', url: 'work-before.jpg' }
    ]
  };
  const item = page.makeItem(order, repairLine, true);
  assert.deepEqual(item.beforePhotos.map((photo) => photo.id), [
    'p_quote', 'p_diag', 'p_item', 'p_teardown', 'p_later'
  ]);
  assert.equal(item.showBeforeEvidence, false);
  assert.deepEqual(item.groups.reduce((result, group) => result.concat(group.photos.map((photo) => photo.id)), []), ['p_work_before']);
  assert.equal(item.beforePhotos.some((photo) => photo.id === 'p_work_before'), false);
  assert.deepEqual(page.collectPhotos(item), []);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /item\.beforePhotos\.length/);
  assert.match(wxml, /bindtap="goInspectionEvidence"/);
  assert.match(wxml, /bindtap="previewBeforePhoto"/);
  delete global.Page; delete global.wx; delete global.getApp;
});
