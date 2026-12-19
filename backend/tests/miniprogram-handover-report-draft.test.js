const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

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

function installWx(storageSeed = {}) {
  const store = Object.assign({}, storageSeed);
  global.wx = {
    showToast() {},
    showModal() {},
    showLoading() {},
    hideLoading() {},
    navigateBack() {},
    navigateTo() {},
    getWindowInfo() { return { statusBarHeight: 20 }; },
    getStorageSync(key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ''; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
    createSelectorQuery() {
      const query = {
        in() { return query; },
        select() { return query; },
        selectAll() { return query; },
        boundingClientRect() { return query; },
        scrollOffset() { return query; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  };
  return store;
}

function allowPermissions() {
  global.getApp = () => ({
    globalData: { user: { id: 'u1', roles: ['owner'] }, store: { id: 's1' }, env: 'api' }
  });
}

function cleanup(page) {
  if (page && page.draft && page.draft.flush) page.draft.flush();
  delete global.Page;
  delete global.wx;
  delete global.getApp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

function handoverOrder() {
  return {
    id: 'o1',
    updatedAt: Date.now(),
    plate: '浙A12345',
    model: '朗逸',
    mileage: '52000 km',
    qualityStatus: 'passed',
    settlement: { kind: 'repair', status: 'settled' },
    quotes: [{
      id: 'q1',
      kind: 'main',
      status: 'confirmed',
      lines: [{ id: 'l1', kind: 'repair', name: '更换前刹车片', supplyType: 'parts', decision: 'agree', warranty: '1 年 / 2 万公里' }]
    }],
    supplements: [],
    inspectionItems: [],
    works: [],
    photos: [],
    finalInspection: { declared: true, cleaningConfirmed: true, checks: { cleaning: true } }
  };
}

function draftResult() {
  const section = (key, title, text) => ({ section: key, title, text, reason: '由本单已记录事实整理，未调用 AI', local: true });
  return {
    aiUsed: false,
    notice: '全文已起草，请逐段核对后确认；未确认的段落不会写入交车记录',
    sections: [
      section('completed', '已完成项目', '已完成：更换前刹车片。'),
      section('quality', '返工与质量记录', '本单质检合格，无返工记录。'),
      section('unprocessed', '本次未处理', '无已确认的暂缓或拒绝项目。'),
      section('warranty', '质保与后续', '前刹车片质保 1 年 / 2 万公里。'),
      section('settlement', '费用与结算说明', '应收 380.00 元，实收 380.00 元，微信支付。')
    ]
  };
}

function setupPage(options = {}) {
  const api = require('../../services/api');
  const originals = {
    getOrder: api.getOrder,
    handover: api.handover,
    draftDeliveryReport: api.draftDeliveryReport
  };
  const calls = { drafted: 0, submitted: [] };
  api.getOrder = () => Promise.resolve(options.order || handoverOrder());
  api.draftDeliveryReport = () => {
    calls.drafted += 1;
    if (options.draftError) return Promise.reject(new Error('起草失败'));
    return Promise.resolve(options.draftResult || draftResult());
  };
  api.handover = (orderId, payload) => {
    calls.submitted.push(payload);
    return Promise.resolve(handoverOrder());
  };
  const store = installWx(options.storageSeed || {});
  allowPermissions();
  const page = loadPage('pages/handover/index.js');
  return { page, calls, store, restore: () => Object.assign(api, originals) };
}

function sectionByKey(page, key) {
  return page.data.reportSections.find((section) => section.key === key);
}

function sectionErrors(page) {
  return page.collectSubmitErrors().filter((error) => String(error.key).startsWith('section_'));
}

test('交车页：打开即起草全文，段落标为自动起草且必须逐段核对确认', async () => {
  const { page, calls, restore } = setupPage();
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(calls.drafted, 1, '全文只起草一次');
    assert.equal(page.data.reportDrafting, false);
    assert.equal(page.data.reportDraftNotice, '全文已起草，请逐段核对后确认；未确认的段落不会写入交车记录');

    // 质保段落由页面按报价质保信息预填，其余段落由全文起草带出；全部都要店员逐段核对。
    page.data.reportSections.filter((section) => section.key !== 'warranty').forEach((section) => {
      assert.ok(String(section.value).trim(), `${section.key} 已起草`);
      assert.equal(section.autoDrafted, true);
      assert.equal(section.confirmed, false);
      assert.equal(section.message, '已按本单事实起草初稿，请核对后确认本段');
    });
    const warranty = sectionByKey(page, 'warranty');
    assert.ok(String(warranty.value).trim(), '质保段落已预填');
    assert.equal(warranty.autoDrafted, false);
    assert.equal(warranty.confirmed, false);
    assert.equal(page.data.warrantyNote, warranty.value);

    const before = sectionErrors(page).map((error) => error.key).sort();
    assert.deepEqual(before, [
      'section_completed', 'section_quality', 'section_settlement', 'section_unprocessed', 'section_warranty'
    ]);

    const index = page.data.reportSections.findIndex((section) => section.key === 'completed');
    page.confirmReportSection({ currentTarget: { dataset: { index } } });
    assert.equal(sectionByKey(page, 'completed').confirmed, true);
    assert.equal(sectionErrors(page).some((error) => error.key === 'section_completed'), false);
    assert.equal(sectionErrors(page).length, 4);
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：已有内容不覆盖，本地草稿保留且不标为自动起草', async () => {
  const draft = {
    version: 2,
    savedAt: Date.now(),
    serverUpdatedAt: Date.now() + 5000,
    payload: {
      sections: [{
        key: 'completed',
        value: '店员自己写的已完成项目说明',
        confirmed: true,
        usedAi: false,
        autoDrafted: false,
        autoReason: ''
      }]
    }
  };
  const { page, calls, restore } = setupPage({
    storageSeed: { 'zj:order_draft_handover_o1': draft }
  });
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(calls.drafted, 1);
    assert.equal(sectionByKey(page, 'completed').value, '店员自己写的已完成项目说明');
    assert.equal(sectionByKey(page, 'completed').autoDrafted, false);
    assert.equal(sectionByKey(page, 'completed').confirmed, true);
    assert.equal(sectionByKey(page, 'quality').autoDrafted, true);
    assert.equal(sectionErrors(page).some((error) => error.key === 'section_completed'), false);
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：起草失败不阻塞交车，段落保持原样可手工填写', async () => {
  const { page, calls, restore } = setupPage({ draftError: true });
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(calls.drafted, 1);
    assert.equal(page.data.reportDrafting, false);
    assert.equal(page.data.reportSections.some((section) => section.autoDrafted), false);
    assert.equal(
      page.data.reportSections.filter((section) => section.key !== 'warranty').every((section) => !String(section.value || '').trim()),
      true,
      '除页面预填的质保段外，其余段落保持留空'
    );
    // 必填的质保段落仍然拦提交；其余段落留空由系统整理。
    assert.deepEqual(sectionErrors(page).map((error) => error.key), ['section_warranty']);
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：起草内容改动后需重新核对，未重新确认不能提交', async () => {
  const { page, restore } = setupPage();
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    const index = page.data.reportSections.findIndex((section) => section.key === 'quality');
    page.confirmReportSection({ currentTarget: { dataset: { index } } });
    assert.equal(sectionByKey(page, 'quality').confirmed, true);

    page.onReportSectionInput({ currentTarget: { dataset: { index } }, detail: { value: '本单返工 1 次，已复检合格。' } });
    const section = sectionByKey(page, 'quality');
    assert.equal(section.confirmed, false);
    assert.equal(section.autoDrafted, true);
    assert.equal(section.message, '内容已修改，请重新核对后确认本段');
    assert.equal(sectionErrors(page).some((error) => error.key === 'section_quality'), true);
  } finally {
    restore();
    cleanup(page);
  }
});

test('交车页：已交车工单不再起草，报告段落保持归档内容', async () => {
  const deliveredOrder = Object.assign(handoverOrder(), {
    deliveredAt: new Date().toISOString(),
    report: {
      completedItems: '已归档：更换前刹车片。',
      reworkQuality: '',
      unprocessed: '',
      warrantyNote: '已归档质保',
      settlementNote: '',
      cleaned: true,
      settled: true,
      oldParts: 'keep',
      finalMileage: 52000,
      ownerConfirmed: true,
      aiSectionsUsed: []
    }
  });
  const { page, calls, restore } = setupPage({ order: deliveredOrder });
  try {
    page.onLoad({ id: 'o1' });
    await flush();
    assert.equal(calls.drafted, 0);
    assert.equal(sectionByKey(page, 'completed').value, '已归档：更换前刹车片。');
    assert.equal(sectionByKey(page, 'completed').confirmed, true);
    assert.equal(sectionByKey(page, 'completed').autoDrafted, false);
  } finally {
    restore();
    cleanup(page);
  }
});
