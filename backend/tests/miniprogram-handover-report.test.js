const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

function loadPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.resolve(__dirname, '../../pages/handover/index.js');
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

function setup(page, diagnosisOnly = false) {
  global.getApp = () => ({ globalData: { user: { id: 'u1', roles: ['advisor'] }, env: 'api' } });
  global.wx = { showToast() {}, navigateBack() {} };
  const order = {
    id: 'o1', plate: '浙A12345', model: '大众朗逸', mileage: '42000',
    settlement: diagnosisOnly ? { kind: 'diagnosis_only' } : { kind: 'repair' },
    inspectionItems: [], supplements: [], quotes: [], works: []
  };
  const sections = page.buildReportSections(order, null, diagnosisOnly);
  page.setData({
    orderId: 'o1', order, diagnosisOnly, report: null, delivered: false,
    reportSections: sections, reportRequiredCount: sections.length,
    finalMileage: '42680', cleaned: true, settled: true, ownerConfirmed: true,
    formUnlocked: true, activeGroup: 'vehicle',
    pendingConfirmed: true, warrantyConfirmed: false, warrantyNote: '',
    photos: [{ clientId: 'd1', url: 'storage://delivery.jpg', previewUrl: '', evidenceKind: 'delivery', uploading: false, uploadError: false }]
  });
  return sections;
}

function fillAll(page) {
  page.data.reportSections.forEach((section, index) => {
    page.updateReportSection(index, { value: `${section.title}已核对内容`, confirmed: true });
    if (section.key === 'warranty') page.setData({ warrantyNote: `${section.title}已核对内容` });
  });
  page.setData({ warrantyConfirmed: true });
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('维修单显示五段，诊断单只显示费用结算段', () => {
  const page = loadPage();
  try {
    assert.equal(setup(page).length, 5);
    const diagnosisPage = loadPage();
    assert.equal(setup(diagnosisPage, true).length, 1);
    assert.equal(diagnosisPage.data.reportSections[0].key, 'settlement');
    delete global.Page;
  } finally {
    delete global.wx;
    delete global.getApp;
  }
});

test('AI 草稿独立展示，采用后才进入正文并标记该段已核对', async () => {
  const api = require('../../services/api');
  const original = api.suggestDeliveryReport;
  let request;
  api.suggestDeliveryReport = async (id, payload) => {
    request = payload;
    return { text: '已完成前刹车片更换，施工记录已归档。', reason: '依据施工记录', local: false };
  };
  const page = loadPage();
  try {
    setup(page);
    const before = page.data.reportSections[0].value;
    page.generateReportSection({ currentTarget: { dataset: { index: 0 } } });
    await flush();
    assert.equal(request.section, 'completed');
    assert.equal(page.data.reportSections[0].value, before);
    assert.equal(page.data.reportSections[0].confirmed, false);
    assert.match(page.data.reportSections[0].draft, /前刹车片/);

    page.adoptReportSection({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.reportSections[0].value, '已完成前刹车片更换，施工记录已归档。');
    assert.equal(page.data.reportSections[0].confirmed, true);
    assert.deepEqual(page.data.aiUsedSections, []);
    assert.ok(page.data.reportSections[0].usedAi);
    assert.equal(page.data.reportConfirmedCount, 0, '已完成段为可自动整理段，不计入强制质保确认数');
  } finally {
    api.suggestDeliveryReport = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('手工修改已确认段落后必须重新核对，质保修改同时取消已告知状态', () => {
  const page = loadPage();
  try {
    setup(page);
    fillAll(page);
    assert.equal(page.data.reportConfirmedCount, 1);
    page.onReportSectionInput({ currentTarget: { dataset: { index: 3 } }, detail: { value: '修改后的质保内容' } });
    assert.equal(page.data.reportSections[3].confirmed, false);
    assert.equal(page.data.warrantyConfirmed, false);
    assert.equal(page.data.reportConfirmedCount, 0);
    assert.equal(page.data.warrantyNote, '修改后的质保内容');
  } finally {
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('可选段落留空可由后端整理；质保未填写或未告知时不能提交', async () => {
  const api = require('../../services/api');
  const original = api.handover;
  let payload = null;
  api.handover = async (id, data) => {
    payload = data;
    return { report: {}, photos: [], caseDraftId: 'c1' };
  };
  const page = loadPage();
  try {
    setup(page);
    page.submit();
    assert.equal(payload, null, '质保为空时阻止提交');

    // 可选的四段不填、不确认，也不应阻塞；只完成质保和其他必做项。
    page.updateReportSection(3, { value: '质保以本单登记为准', confirmed: true });
    page.setData({ warrantyNote: '质保以本单登记为准', warrantyConfirmed: true });
    page.requestSubmit();
    assert.equal(page.data.showSubmitConfirm, true, '信息齐全后先显示最终核对，不直接提交');
    assert.equal(payload, null);
    page.confirmSubmit();
    await flush();
    assert.equal(payload.sectionsConfirmed, true);
    assert.equal(payload.completedItems, '');
    assert.equal(payload.unprocessed, '');
    assert.equal(payload.settlementNote, '');
    assert.equal(payload.warrantyNote, '质保以本单登记为准');
    assert.deepEqual(payload.aiSectionsUsed, []);
  } finally {
    api.handover = original;
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('历史报告缺段只读展示，不自动补写', () => {
  const page = loadPage();
  try {
    setup(page);
    const sections = page.buildReportSections({}, {
      completedItems: '历史完成内容', warrantyNote: '历史质保', aiSectionsUsed: []
    }, false);
    assert.equal(sections[0].value, '历史完成内容');
    assert.equal(sections[0].confirmed, true);
    assert.equal(sections[1].historicalMissing, true);
    assert.equal(sections[1].value, '');
    assert.equal(sections[3].value, '历史质保');
  } finally {
    delete global.Page;
    delete global.wx;
    delete global.getApp;
  }
});

test('交车模板逐段独立操作，无一键全采纳且标签配平', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../pages/handover/index.wxml'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const pattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = pattern.exec(source))) {
    if (match[0].endsWith('/>')) continue;
    if (match[0].startsWith('</')) assert.equal(stack.pop(), match[1]);
    else stack.push(match[1]);
  }
  assert.deepEqual(stack, []);
  assert.match(source, /wx:for="{{reportSections}}"/);
  assert.match(source, /bindtap="generateReportSection"/);
  assert.match(source, /bindtap="adoptReportSection"/);
  assert.match(source, /bindtap="confirmReportSection"/);
  const bindings = [...source.matchAll(/bindtap="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(!bindings.some((name) => /(?:adoptAll|generateAll|acceptAll|confirmAll)/i.test(name)));
  assert.doesNotMatch(source, />[^<]*(?:一键采纳|全部采纳)[^<]*</);
});
