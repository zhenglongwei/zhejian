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

test('划痕项目不展示扭矩和施工前分组，只平铺完工照与折叠过程照', () => {
  const page = loadPage();
  const item = page.makeItem({ quotes: [], works: [], photos: [] }, line('service'), true);
  const primary = item.groups.filter((group) => group.primary);
  assert.deepEqual(primary.map((group) => group.kind), ['finish']);
  assert.deepEqual(item.groups.map((group) => group.kind), ['finish', 'assembly']);
  assert.equal(item.groups.find((group) => group.kind === 'assembly').optional, true);
  assert.equal(item.groups.some((group) => group.kind === 'torque'), false, '划痕项目不显示扭矩照');
  assert.equal(item.groups.some((group) => group.kind === 'before'), false, '不再单列施工前状态');
  assert.equal(item.showExtraPhotos, false);

  const brake = page.makeItem({ quotes: [], works: [], photos: [] }, { ...line('parts'), name: '更换前刹车片' }, true);
  const torque = brake.groups.find((group) => group.kind === 'torque');
  assert.equal(torque.optional, true);
  assert.equal(torque.label, '扭矩复紧 / 标记');

  const history = page.makeItem({
    works: [{ id: 'w1', quoteLineId: 'l1' }],
    photos: [{ id: 'p_torque', workId: 'w1', evidenceKind: 'torque', url: 'torque.jpg' }]
  }, line('service'), true);
  assert.equal(history.groups.find((group) => group.kind === 'torque').photos.length, 1, '历史扭矩照仍展示，不丢数据');
  delete global.Page; delete global.wx; delete global.getApp;
});

test('含配件项目合并为完工/新件标识与旧件两个主照片位；无旧件时不要求独立原因输入', async () => {
  const page = loadPage();
  const item = page.makeItem({ quotes: [], works: [], photos: [] }, line('parts'), true);
  assert.deepEqual(item.groups.filter((group) => group.primary).map((group) => group.kind), ['work_result', 'old_part']);
  const combined = item.groups.find((group) => group.kind === 'work_result');
  assert.equal(combined.label, '完工 / 新件标识');
  assert.equal(combined.actionText, '拍装好后的新件和标识');
  assert.equal(item.missing.includes('完工 / 新件标识'), true);
  assert.equal('noteExpanded' in item, false);
  assert.equal('moreToolsExpanded' in item, false);
  page.setData({ items: [item], fieldErrors: {}, formErrors: [] });
  item.oldPartsStatus = 'not_applicable';
  item.note = '';
  assert.equal(page.validateWorkItem(0, true), false, '空白施工说明必须填写');
  item.note = '待补充实际结果';
  assert.equal(page.validateWorkItem(0, true), false, '占位草稿仍需处理');
  item.note = '划痕修复，未更换配件，无旧件';
  assert.equal(page.validateWorkItem(0, true), true, '填好施工说明即可完工，不需要处理依据');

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

test('施工页头部按完工情况显示已完工数量，全部完工才出下一步', () => {
  const page = loadPage();
  page.setData({
    order: { qualityStatus: '' },
    locked: false,
    canWrite: true,
    items: [{ completedAt: 1 }, { completedAt: 0 }]
  });
  page.refreshNextStep();
  assert.equal(page.data.completedCount, 1);
  assert.equal(page.data.workProgressStyle, 'width: 50%;');
  assert.equal(page.data.showNextStep, false);
  page.setData({ items: [{ completedAt: 1 }, { completedAt: 2 }] });
  page.refreshNextStep();
  assert.equal(page.data.completedCount, 2);
  assert.equal(page.data.workProgressStyle, 'width: 100%;');
  assert.equal(page.data.showNextStep, true);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('整单施工工位只填一次并自动带入各项目，单项可单独换工位后恢复', () => {
  const page = loadPage();
  const first = page.makeItem({ quotes: [], works: [], photos: [] }, { ...line('parts'), id: 'l1' }, true);
  const second = page.makeItem({ quotes: [], works: [], photos: [] }, { ...line('parts'), id: 'l2' }, true);
  page.setData({ items: [first, second], canWrite: true, locked: false, workStation: '' });

  page.onWorkStationInput({ detail: { value: ' 1 号举升机 ' } });
  assert.equal(page.data.workStation, '1 号举升机');
  assert.deepEqual(page.data.items.map((item) => item.station), ['1 号举升机', '1 号举升机']);
  assert.deepEqual(page.data.items.map((item) => item.stationOverride), [false, false]);

  page.openStationOverride({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.items[0].stationOverride, true);
  page.onStationInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: ' 2 号举升机 ' } });
  assert.deepEqual(page.data.items.map((item) => item.station), ['2 号举升机', '1 号举升机']);

  page.clearStationOverride({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(page.data.items[0].station, '1 号举升机');
  assert.equal(page.data.items[0].stationOverride, false);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /bindinput="onWorkStationInput"/);
  assert.match(wxml, /bindtap="openStationOverride"/);
  assert.match(wxml, /bindtap="clearStationOverride"/);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('含配件项目兼容历史完工照+新件照，新上传一张完工/新件标识照即可同时满足两项', () => {
  const page = loadPage();
  const repairLine = line('parts');
  const legacyOrder = {
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', lines: [repairLine] }],
    works: [{ id: 'w1', quoteLineId: 'l1', note: '已更换刹车片', oldPartsStatus: 'not_applicable', completedAt: 1 }],
    photos: [
      { id: 'p_finish', workId: 'w1', stage: 'repair', evidenceKind: 'finish', url: 'storage://finish.jpg', captionStatus: 'confirmed' },
      { id: 'p_new', workId: 'w1', stage: 'repair', evidenceKind: 'new_part', url: 'storage://new.jpg', captionStatus: 'confirmed' }
    ]
  };
  legacyOrder.quotes[0].lines[0].id = 'l1';
  legacyOrder.works[0].quoteLineId = 'l1';
  const legacy = page.makeItem(legacyOrder, repairLine, true);
  const combined = legacy.groups.find((group) => group.kind === 'work_result');
  assert.deepEqual(combined.photos.map((photo) => photo.evidenceKind), ['finish', 'new_part']);
  assert.equal(legacy.missing.includes('完工 / 新件标识'), false);
  assert.equal(legacy.missing.includes('完工照'), false);
  assert.equal(legacy.missing.includes('新件标识'), false);

  const fresh = page.makeItem({ quotes: [], works: [], photos: [] }, repairLine, true);
  fresh.note = '已更换刹车片，复检无异常';
  fresh.oldPartsStatus = 'not_applicable';
  fresh.completedAt = 1;
  fresh.groups = fresh.groups.map((group) => group.kind === 'work_result' ? {
    ...group,
    photos: [{
      clientId: 'new1', evidenceKind: 'work_result', url: 'storage://result.jpg',
      saved: false, uploading: false, uploadError: false
    }]
  } : group);
  assert.deepEqual(page.computeLocalAudit(fresh).missing, []);
  assert.deepEqual(page.collectPhotos(fresh).map((photo) => photo.evidenceKind), ['work_result']);
  delete global.Page; delete global.wx; delete global.getApp;
});

test('施工页配件信息按标签、来源品牌型号、质保分段渲染', () => {
  const page = loadPage();
  const item = page.makeItem({ quotes: [], works: [], photos: [] }, {
    ...line('parts'),
    name: '更换机油',
    partSource: 'store',
    partBrand: '美孚',
    partModel: '5W-30',
    warranty: '1年/20000公里'
  }, true);
  assert.ok(item.partMeta, '含配件项目生成结构化配件信息');
  assert.match(item.partMeta.detail, /门店提供/);
  assert.match(item.partMeta.detail, /美孚/);
  assert.match(item.partMeta.warranty, /^质保 /);
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /class="work-part-meta__tag">含配件</);
  assert.doesNotMatch(wxml, /work-part-text/, '不再整行平铺配件文本');
  delete global.Page; delete global.wx; delete global.getApp;
});

test('施工页整体移除处理依据：不带字段、不进草稿、AI 草稿不写入', async () => {
  const page = loadPage();
  const repairLine = { ...line('parts'), name: '更换刹车片' };
  const order = {
    quotes: [],
    works: [{ quoteLineId: 'l1', actionBasis: 'owner_request', actionBasisNote: '历史说明' }],
    photos: [],
    inspectionItems: [{
      id: 'i_brake', name: '刹车片/刹车盘厚度', bodyPart: '左前刹车片',
      result: 'abnormal', handling: 'now', photoId: 'p_brake'
    }]
  };
  const item = page.makeItem(order, repairLine, true);
  for (const key of Object.keys(item)) assert.equal(/actionBasis/i.test(key), false, `不应保留字段 ${key}`);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxss'), 'utf8');
  assert.doesNotMatch(wxml, /处理依据|action-basis/);
  assert.doesNotMatch(wxss, /action-basis/);
  assert.match(wxml, /AI 检查留证/);
  assert.equal(typeof page.toggleActionBasis, 'undefined');
  assert.equal(typeof page.setActionBasis, 'undefined');

  const ready = noItemForPage(item);
  ready.note = '按报价更换前刹车片，路试正常';
  ready.oldPartsStatus = 'not_applicable';
  page.setData({ items: [ready], fieldErrors: {}, formErrors: [] });
  assert.equal(page.validateWorkItem(0, true), true);
  assert.equal(page.computeLocalAudit(ready).missing.includes('本次处理依据'), false);
  const draft = page.serializeDraftItems();
  assert.equal(JSON.stringify(draft).includes('actionBasis'), false, '本地草稿不再写入处理依据');

  const applied = await page.applyAssistantDraft({
    items: [{ checklistKey: 'l1', name: '更换刹车片', note: 'AI 施工说明', actionBasis: 'confirmed_fault', actionBasisNote: 'AI 依据' }]
  }, [], 'm_no_basis');
  assert.ok(applied.conflicts.length > 0, '已有施工说明时生成待选冲突');
  for (const conflict of applied.conflicts) assert.equal(/actionBasis/.test(conflict.field || ''), false);
  const reason = page.applyAssistantConflict(applied.conflicts[0], 'm_no_basis');
  assert.equal(reason, '');
  assert.equal(page.data.items[0].note, 'AI 施工说明');
  assert.equal('actionBasis' in page.data.items[0], false, 'AI 草稿携带的处理依据被忽略');
  assert.equal('actionBasisNote' in page.data.items[0], false);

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

test('两项以上含配件未完工项目可整单统一旧件去向，请求保留各自说明和引用', async () => {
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
    assert.equal('actionBasis' in firstRequest, false);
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
  assert.equal(item.groups.some((group) => group.kind === 'before'), false);
  assert.deepEqual(item.groups.find((group) => group.kind === 'assembly').photos.map((photo) => photo.id), ['p_work_before']);
  assert.deepEqual(item.groups.reduce((result, group) => result.concat(group.photos.map((photo) => photo.id)), []), ['p_work_before']);
  assert.equal(item.beforePhotos.some((photo) => photo.id === 'p_work_before'), false);
  assert.deepEqual(page.collectPhotos(item), []);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/work-evidence/index.wxml'), 'utf8');
  assert.match(wxml, /item\.beforePhotos\.length/);
  assert.match(wxml, /bindtap="goInspectionEvidence"/);
  assert.match(wxml, /bindtap="previewBeforePhoto"/);
  delete global.Page; delete global.wx; delete global.getApp;
});
