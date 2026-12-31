const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

function installWx(options = {}) {
  const calls = { toasts: [], modals: [], preview: [], phones: [] };
  global.wx = {
    showToast(item) { calls.toasts.push(item); },
    showLoading() {},
    hideLoading() {},
    showModal(item) {
      calls.modals.push(item);
      if (item.success) item.success({ confirm: options.confirm !== false });
    },
    previewImage(item) { calls.preview.push(item); },
    makePhoneCall(item) { calls.phones.push(item); },
    setClipboardData() {},
    navigateBack() {},
    pageScrollTo() {},
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select() { return this; },
        selectViewport() { return this; },
        boundingClientRect() { return this; },
        scrollOffset() { return this; },
        exec(callback) { callback([{ top: 0 }, { scrollTop: 0 }]); }
      };
      return query;
    }
  };
  return calls;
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

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function packageDetail(overrides = {}) {
  return Object.assign({
    orderId: 'o1',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    storeName: '测试店',
    storePhone: '0571-88888888',
    authorization: {
      id: 'da1',
      kind: 'disassembly',
      kindLabel: '拆检授权',
      amount: 20000,
      feeTerms: '拆检费 200 元，维修时抵扣',
      scopeReason: '拆检部位：前刹车分泵',
      risks: '拆装可能损坏卡扣',
      status: 'pending',
      confirmedAt: null,
      confirmedByName: '',
      confirmChannel: 'pending',
      channelLabel: '待车主阅读确认'
    },
    items: [{
      part: '前刹车分泵',
      reason: '预检发现刹车片磨损接近极限',
      inspectTarget: '分泵活塞是否卡滞',
      sourceLabel: '预检异常项',
      sourceItemName: '刹车片厚度'
    }],
    precheckReport: {
      id: 'r_pre',
      scope: 'precheck',
      scopeLabel: '预检报告',
      publishedAt: '2026-12-18T01:00:00.000Z',
      store: { name: '测试店', phone: '0571-88888888' },
      vehicle: { plate: '浙A12345', brand: '大众', model: '朗逸', mileage: 68000 },
      demand: '刹车异响',
      summary: { total: 1, checked: 1, abnormal: 1, now: 1, suggest: 0, observe: 0, unchecked: 0 },
      groups: [{
        key: 'now', title: '现在必须做', description: '', tone: 'danger',
        items: [{ id: 'i1', name: '刹车片厚度', handlingLabel: '现在必须做', bodyPart: '前轮', note: '磨损接近极限', photos: [] }]
      }],
      unchecked: [],
      notice: '本报告记录本次到店检查所能看到的情况。'
    },
    teardownHistory: [{
      id: 'ti0', part: '发动机', result: 'abnormal', resultLabel: '发现异常',
      finding: '皮带弹力不足老化', photos: [{ id: 'p_hist', url: 'https://img/hist.jpg', caption: '发动机皮带' }]
    }],
    canConfirm: true,
    notice: '本次确认只针对上述检查报告、拆检范围、费用及可预见风险。',
    confirmationStatement: '我已阅读本次车辆检查报告、拆检方案与拆检费用，明确同意按上述内容拆检，并按上述费用约定承担 200.00 元费用。'
  }, overrides);
}

test('合并包页面已注册，接口已导出，门店端拆检页发送的是合并包链接', () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const routes = app.pages.concat(
    (app.subpackages || app.subPackages || []).flatMap((pkg) => pkg.pages.map((page) => `${pkg.root}/${page}`))
  );
  assert.ok(routes.includes('pages/owner/package/index'));

  const source = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  ['getOwnerPackage', 'confirmOwnerPackage'].forEach((name) => {
    assert.match(source, new RegExp('function ' + name + '\\b'), `缺少 ${name}`);
    assert.match(source, new RegExp('\\n  ' + name + ','), `未导出 ${name}`);
  });

  const teardownPage = fs.readFileSync(path.join(ROOT, 'pages/teardown/index.js'), 'utf8');
  assert.match(teardownPage, /createOwnerLink\(this\.data\.orderId, 'package'/);
  assert.match(teardownPage, /\/pages\/owner\/package\/index\?token=/);

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/package/index.wxml'), 'utf8');
  assert.match(wxml, /本次拆检范围/);
  assert.match(wxml, /预检结果/);
  assert.match(wxml, /历史拆检结果/);
  assert.match(wxml, /detail\.confirmationStatement/);
  assert.match(wxml, /<form-error-panel/);
  assert.match(wxml, /确认授权 · \{\{amountText\}\}/);
  const formAt = wxml.indexOf('本次拆检范围');
  const precheckTagAt = wxml.indexOf('>预检结果<');
  const historyTagAt = wxml.indexOf('历史拆检结果 {{teardownHistory.length}}');
  assert.ok(formAt > 0 && precheckTagAt > formAt && historyTagAt > precheckTagAt, '当前授权表单位于最前，预检与历史结果标签排在其后');
  assert.doesNotMatch(wxml, /package-hero/);
  assert.doesNotMatch(wxml, /请您留意/);
});

test('车主端合并包一次呈现报告、拆检方案与拆检报价；未勾选不能确认', async () => {
  const calls = installWx();
  const api = require('../../services/api');
  const page = loadPage('pages/owner/package/index.js');
  const originalGet = api.getOwnerPackage;
  const originalConfirm = api.confirmOwnerPackage;
  let loads = 0;
  const confirmed = [];
  api.getOwnerPackage = async (token) => {
    loads += 1;
    assert.equal(token, 'tk_package');
    return packageDetail(loads > 1 ? {
      authorization: Object.assign({}, packageDetail().authorization, {
        status: 'confirmed', confirmChannel: 'owner_link', channelLabel: '车主通过专属链接确认',
        confirmedAt: '2026-12-18T02:00:00.000Z', confirmedByName: '车主本人（专属链接）'
      }),
      canConfirm: false
    } : {});
  };
  api.confirmOwnerPackage = async (token, payload) => {
    confirmed.push({ token, payload });
    return packageDetail();
  };
  try {
    page.setData({ token: 'tk_package' });
    page.load();
    await flush();
    assert.equal(page.data.detail.plate, '浙A12345');
    assert.equal(page.data.amountText, '¥200');
    assert.equal(page.data.precheckReport.issues.length, 1);
    assert.equal(page.data.precheckReport.scopeLabel, '预检报告');
    assert.equal(page.data.detail.items.length, 1);
    assert.equal(page.data.teardownHistory.length, 1);
    assert.equal(page.data.reportExpanded, false, '预检结果默认收起');
    assert.equal(page.data.historyExpanded, false, '历史拆检结果默认收起');
    page.toggleHistory();
    assert.equal(page.data.historyExpanded, true);
    page.toggleReport();
    assert.equal(page.data.reportExpanded, true);

    // 没有勾选确认声明：不能提交。
    page.confirm();
    await flush();
    assert.equal(confirmed.length, 0);
    assert.equal(page.data.formErrorVisible, true);
    assert.match(page.data.fieldErrors.agreed, /拆检方案与费用/);

    page.toggleAgree();
    assert.equal(page.data.agreed, true);
    page.confirm();
    await flush();
    assert.deepEqual(confirmed, [{ token: 'tk_package', payload: { confirmed: true } }]);
    assert.equal(calls.modals.length, 0, '勾选并点按钮后直接提交，不再二次弹窗');
    assert.equal(loads, 2, '确认后重新读取合并包');
    assert.equal(page.data.detail.authorization.status, 'confirmed');
    assert.equal(page.data.agreed, false, '确认后勾选状态复位');
    assert.equal(page.data.detail.canConfirm, false);
  } finally {
    api.getOwnerPackage = originalGet;
    api.confirmOwnerPackage = originalConfirm;
    delete global.wx;
    delete global.Page;
  }
});

test('报价确认页同时展示拆检报告，可展开查看现象与照片', async () => {
  const calls = installWx();
  const api = require('../../services/api');
  const page = loadPage('pages/owner/quote/index.js');
  const originalGet = api.getOwnerQuote;
  api.getOwnerQuote = async () => ({
    orderId: 'o1',
    plate: '浙A12345',
    vehicle: '大众 朗逸',
    storeName: '测试店',
    quote: {
      id: 'q1', kind: 'main', status: 'sent', version: 1, total: 20000,
      lines: [{ id: 'l1', kind: 'repair', name: '更换刹车片', qty: 1, price: 20000, amount: 20000 }]
    },
    canDecide: true,
    precheckReport: null,
    teardownReport: {
      id: 'tr1',
      publishedAt: '2026-12-18T03:00:00.000Z',
      findings: [{
        id: 'ti1', part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限',
        inspectTarget: '分泵活塞是否卡滞', result: 'abnormal', resultLabel: '拆检发现异常',
        finding: '活塞卡滞', photos: [{ id: 'p1', url: 'https://img/1.jpg', caption: '分泵活塞' }]
      }],
      unchecked: [{ id: 'ti2', part: '后刹车分泵', reason: '车主暂不处理' }],
      summary: { total: 2, abnormal: 1, normal: 0, unchecked: 1 }
    }
  });
  try {
    page.setData({ token: 'tk_quote', quoteId: 'q1' });
    page.load();
    await flush();
    assert.equal(page.data.teardownReport.id, 'tr1');
    assert.equal(page.data.teardownReport.findings.length, 1);
    assert.equal(page.data.teardownExpanded, false);

    page.toggleTeardownReport();
    assert.equal(page.data.teardownExpanded, true);

    page.previewTeardownPhoto({ currentTarget: { dataset: { url: 'https://img/1.jpg' } } });
    assert.equal(calls.preview.length, 1);
    assert.deepEqual(calls.preview[0].urls, ['https://img/1.jpg']);
  } finally {
    api.getOwnerQuote = originalGet;
    delete global.wx;
    delete global.Page;
  }

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
  assert.match(wxml, /teardownReport\.findings/);
  assert.match(wxml, /拆检报告/);
  assert.match(wxml, /拆检现象/);
  assert.match(wxml, /teardownReport\.unchecked/);
});

test('车主端存在深度诊断/拆检费时提示本次只是预报价，没有拆检费不提示', async () => {
  const api = require('../../services/api');
  installWx();
  const originalGet = api.getOwnerQuote;
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxss'), 'utf8');
  assert.match(wxml, /wx:if="\{\{hasInspection\}\}" class="owner-prequote">同意拆检费仅授权该行明确列出的部位；未列出的部位不在本次授权内，可先向门店确认拆检部位。/);
  assert.match(wxml, /\{\{item\.scopePart\}\}/);
  assert.match(wxss, /\.owner-prequote\b/);

  api.getOwnerQuote = async () => ({
    quote: {
      id: 'q_prequote', kind: 'main', status: 'sent', version: 1, total: 10000,
      lines: [{
        id: 'l_diag', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, amount: 10000,
        feeTerms: '检测费可抵扣后续维修费', evidenceNote: '拆检异响来源',
        proposedScopeSnapshot: { items: [], scopePart: '发动机机舱、底盘', risks: '拆装风险' }
      }]
    },
    canDecide: true,
    precheckReport: null
  });
  try {
    const withInspection = loadPage('pages/owner/quote/index.js');
    withInspection.setData({ token: 'tk_quote', quoteId: 'q_prequote' });
    withInspection.load();
    await flush();
    assert.equal(withInspection.data.hasInspection, true);
    assert.equal(withInspection.data.lines[0].scopePart, '发动机机舱、底盘');

    api.getOwnerQuote = async () => ({
      quote: {
        id: 'q_plain', kind: 'main', status: 'sent', version: 1, total: 20000,
        lines: [{ id: 'l_repair', kind: 'repair', name: '更换刹车片', qty: 1, price: 20000, amount: 20000 }]
      },
      canDecide: true,
      precheckReport: null
    });
    const withoutInspection = loadPage('pages/owner/quote/index.js');
    withoutInspection.setData({ token: 'tk_quote', quoteId: 'q_plain' });
    withoutInspection.load();
    await flush();
    assert.equal(withoutInspection.data.hasInspection, false);
  } finally {
    api.getOwnerQuote = originalGet;
    delete global.wx;
    delete global.Page;
  }
});

test('报价确认页内嵌检查报告隐藏通用报告说明，照片说明改为左图右文宽栏展示', () => {
  const quoteWxml = fs.readFileSync(path.join(ROOT, 'pages/owner/quote/index.wxml'), 'utf8');
  assert.match(quoteWxml, /show-notice="\{\{false\}\}"/);
  assert.doesNotMatch(quoteWxml, /以下为您当时的逐项选择/);

  const reportJs = fs.readFileSync(path.join(ROOT, 'components/precheck-report/index.js'), 'utf8');
  assert.match(reportJs, /showNotice:\s*\{\s*type:\s*Boolean,\s*value:\s*true/);
  const reportWxml = fs.readFileSync(path.join(ROOT, 'components/precheck-report/index.wxml'), 'utf8');
  assert.match(reportWxml, /wx:if="\{\{showNotice\}\}" class="pcr-notice"/);
  assert.match(reportWxml, /pcr-photo--caption/);
  const reportWxss = fs.readFileSync(path.join(ROOT, 'components/precheck-report/index.wxss'), 'utf8');
  assert.match(reportWxss, /\.pcr-photo--caption\s*\{[\s\S]*?display:\s*flex/);
  assert.match(reportWxss, /\.pcr-fact__label\s*\{[\s\S]*?white-space:\s*nowrap/);
});
