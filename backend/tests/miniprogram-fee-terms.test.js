const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const STANDARD_TERM = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费';
const RECENT_KEY = 'zj:quote_recent_fee_terms';

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function loadQuoteEditPage(store = {}) {
  let definition;
  global.Page = (config) => { definition = config; };
  const file = path.join(ROOT, 'pages/quote/edit/index.js');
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
  global.wx = {
    getStorageSync: (key) => (key in store ? store[key] : ''),
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
    showToast() {},
    showModal() {}
  };
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['advisor'] }, env: 'api', authMode: 'mock' }
  });
  return { page, store };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function readyForSubmit(page) {
  page.setData({
    orderId: 'o_terms',
    quoteKind: 'main',
    isSupplement: false,
    readOnly: false,
    submitting: false,
    detectionEnabled: true,
    detectionNote: '检查异响来源与范围',
    detectionPrice: 10000,
    selectedAuthorizationId: '',
    authorizations: [],
    changeReason: '',
    lines: [{
      name: '小保养', qty: 1, price: 60000, note: '', supplyType: 'service',
      partSource: '', partBrand: '', partModel: '', warranty: '', photoId: ''
    }]
  });
  page.draft = { clear() {}, flush() {}, schedule() {} };
}

test('标准约定文案逐字一致，并直接渲染在门店端勾选行', () => {
  const { page } = loadQuoteEditPage();
  assert.equal(page.data.detectionStandardTerm, STANDARD_TERM);
  assert.ok([...STANDARD_TERM].length <= 80, '标准约定需在后端 80 字上限内');

  const wxml = read('pages/quote/edit/index.wxml');
  assert.match(wxml, /\{\{detectionStandardTerm\}\}/);
  assert.match(wxml, /bindtap="toggleDetectionStandard"/);
  assert.match(wxml, /bindinput="onDetectionNoteInput"/);
  assert.match(wxml, /理由 \/ 范围 \/ 方法/);
  assert.match(wxml, /bindtap="openDetectionCustom">自定义约定/);
  assert.match(wxml, /wx:if="\{\{detectionCustomOpen\}\}"/);
  assert.match(wxml, /填写后以自定义为准/);
  assert.match(wxml, /最近用过/);
  assert.match(wxml, /placeholder="例如：本店维修则免收检测费"/);
  // 不再单独创建事前告知，约定与拆检说明随报价单一起发出
  assert.doesNotMatch(wxml, /先让车主确认拆检范围与费用/);
  assert.doesNotMatch(wxml, /auth-form/);
  assert.doesNotMatch(wxml, /bindtap="createAuthorization"/);
  assert.doesNotMatch(wxml, /toggleAuthStandard/);
  assert.doesNotMatch(wxml, /diagnosisLink/);
  // 不再有多选 chips 与「车主将看到」预览
  assert.doesNotMatch(wxml, /fee-term-preview/);
  assert.doesNotMatch(wxml, /detectionTermsOptions/);
  assert.doesNotMatch(read('pages/quote/edit/index.wxss'), /fee-term-preview/);
  assert.doesNotMatch(read('pages/quote/edit/index.js'), /utils\/fee-terms/);
  assert.equal(fs.existsSync(path.join(ROOT, 'utils/fee-terms.js')), false);
  // 「最近用过」改为门店级接口读写，不再保留本机存储
  const pageSource = read('pages/quote/edit/index.js');
  assert.doesNotMatch(pageSource, /quote_recent_fee_terms/);
  assert.doesNotMatch(pageSource, /readRecentTerms|rememberRecentTerm/);
  assert.match(pageSource, /api\.getRecentFeeTerms\(\)/);
  assert.match(pageSource, /api\.saveRecentFeeTerm\(/);
});

test('勾选标准约定或填写自定义才可提交，自定义优先于标准约定', async () => {
  const api = require('../../services/api');
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  let saved = null;
  api.saveQuote = (orderId, lines) => {
    saved = lines;
    return Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [] });
  };
  try {
    const { page } = loadQuoteEditPage();
    readyForSubmit(page);
    page.setData({ detectionPart: '发动机机舱' });
    assert.equal(page.data.detectionCustomOpen, false, '自定义约定默认收起');

    page.setData({ detectionNote: '' });
    page.submit();
    assert.equal(saved, null, '未填写理由/范围/方法时不得发请求');
    assert.equal(page.data.fieldErrors.detectionNote, '请填写诊断/拆检的理由、范围与方法');

    page.setData({ detectionNote: '检查异响来源与范围' });
    page.submit();
    assert.equal(saved, null, '两者都为空时不得发请求');
    assert.equal(page.data.fieldErrors.detectionFeeTerms, '请勾选标准约定或填写自定义约定');

    page.toggleDetectionStandard();
    assert.equal(page.data.detectionStandardChecked, true);
    page.submit();
    await flush();
    assert.equal(saved[0].kind, 'inspection');
    assert.equal(saved[0].feeTerms, STANDARD_TERM);
    assert.equal(saved[0].evidence.note, '检查异响来源与范围');

    saved = null;
    page.setData({ submitting: false });
    page.openDetectionCustom();
    assert.equal(page.data.detectionCustomOpen, true);
    page.onDetectionCustomInput({ detail: { value: '本店维修则免收检测费' } });
    page.submit();
    await flush();
    assert.equal(saved[0].feeTerms, '本店维修则免收检测费');
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('已关联已确认事前告知时锁定约定原文，提交不改动', async () => {
  const api = require('../../services/api');
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const locked = '卡扣老化损耗由车主承担';
  let saved = null;
  api.saveQuote = (orderId, lines) => {
    saved = lines;
    return Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [] });
  };
  try {
    const { page } = loadQuoteEditPage();
    readyForSubmit(page);
    page.setData({
      selectedAuthorizationId: 'da1',
      lockedAuthorizationTerms: locked,
      authorizations: [{ id: 'da1', status: 'confirmed', amount: 10000, feeTerms: locked }],
      detectionStandardChecked: true,
      detectionCustomTerms: '不应生效的改动'
    });
    page.submit();
    await flush();
    assert.equal(saved[0].feeTerms, locked);
  } finally {
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('最近用过改为门店级接口：加载读取、点击填入、提交保存', async () => {
  const api = require('../../services/api');
  const originalGet = api.getOrder;
  const originalSave = api.saveQuote;
  const originalScan = api.scanOrderAlerts;
  api.scanOrderAlerts = () => Promise.resolve({ orderId: '', scannedAt: '', aiUsed: false, alerts: [], history: [], counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 } });
  const originalTerms = api.getRecentFeeTerms;
  const originalSaveTerm = api.saveRecentFeeTerm;
  api.getOrder = () => Promise.resolve({
    id: 'o_terms', updatedAt: '2026-12-17T00:00:00Z', photos: [], findings: [], inspectionItems: [],
    mainQuote: null, quotes: [], supplements: [], diagnosticAuthorizations: []
  });
  api.saveQuote = () => Promise.resolve({ mainQuote: { id: 'q_new', status: 'sent' }, quotes: [], precheckReports: [] });
  api.getRecentFeeTerms = () => Promise.resolve({ terms: ['旧约定A', '旧约定B'] });
  const savedTerms = [];
  api.saveRecentFeeTerm = (term) => {
    savedTerms.push(term);
    return Promise.resolve({ terms: [term].concat(['旧约定A', '旧约定B'].filter((item) => item !== term)) });
  };
  try {
    const { page, store } = loadQuoteEditPage();
    page.onLoad({ id: 'o_terms' });
    await flush();
    assert.deepEqual(page.data.recentFeeTerms, ['旧约定A', '旧约定B']);

    // 点击「最近用过」即填入输入框
    page.applyRecentTerm({ currentTarget: { dataset: { target: 'detection', term: '旧约定B' } } });
    assert.equal(page.data.detectionCustomTerms, '旧约定B');
    assert.equal(page.data.detectionCustomOpen, true);

    page.setData({ detectionEnabled: true, detectionNote: '检查异响来源', detectionPart: '发动机机舱', detectionPrice: 10000, submitting: false });
    page.submit();
    await flush();
    assert.deepEqual(savedTerms, ['旧约定B'], '实际使用自定义约定时才调用保存接口');
    assert.deepEqual(page.data.recentFeeTerms, ['旧约定B', '旧约定A'], '保存后按接口返回的最近在前刷新');
    assert.equal(RECENT_KEY in store, false, '不再写入本机存储');

    // 只勾选标准约定时不保存自定义约定
    savedTerms.length = 0;
    page.setData({ submitting: false, detectionCustomTerms: '', detectionStandardChecked: true });
    page.submit();
    await flush();
    assert.deepEqual(savedTerms, []);
  } finally {
    api.getOrder = originalGet;
    api.saveQuote = originalSave;
    api.scanOrderAlerts = originalScan;
    api.getRecentFeeTerms = originalTerms;
    api.saveRecentFeeTerm = originalSaveTerm;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('读取最近约定失败时列表为空且不阻塞页面', async () => {
  const api = require('../../services/api');
  const originalGet = api.getOrder;
  const originalTerms = api.getRecentFeeTerms;
  api.getOrder = () => Promise.resolve({
    id: 'o_terms', updatedAt: '2026-12-17T00:00:00Z', photos: [], findings: [], inspectionItems: [],
    mainQuote: null, quotes: [], supplements: [], diagnosticAuthorizations: []
  });
  api.getRecentFeeTerms = () => Promise.reject(new Error('网络异常'));
  try {
    const { page } = loadQuoteEditPage();
    page.onLoad({ id: 'o_terms' });
    await flush();
    assert.deepEqual(page.data.recentFeeTerms, []);
    assert.equal(page.data.orderId, 'o_terms');
  } finally {
    api.getOrder = originalGet;
    api.getRecentFeeTerms = originalTerms;
    delete global.wx;
    delete global.getApp;
    delete global.Page;
  }
});

test('车主端三个页面直接展示约定原文，拆检费也可同意、暂缓或不做', () => {
  const quote = read('pages/owner/quote/index.wxml');
  assert.match(quote, /class="quote-fee-terms__label">费用约定/);
  assert.match(quote, /class="quote-fee-terms__text">\{\{item\.feeTerms\}\}/);
  // 诊断/拆检费与维修项一样可同意、暂缓或不做，车主反悔时可改选。
  assert.match(quote, /canDecide && !item\.preauthorized[\s\S]*?decision-btn--agree/);
  assert.match(quote, /canDecide && !item\.preauthorized[\s\S]*?decision-btn--defer/);
  assert.match(quote, /canDecide && !item\.preauthorized[\s\S]*?decision-btn--reject/);
  assert.doesNotMatch(quote, /item\.kind !== 'inspection'\}\}" class="decision-btn/);
  assert.doesNotMatch(quote, /这笔费用需要您明确同意/);
  assert.match(quote, /quote-commit/);
  assert.match(quote, /wx:if="\{\{hasInspection\}\}" class="owner-prequote">同意拆检费仅授权该行明确列出的部位；未列出的部位不在本次授权内，可先向门店确认拆检部位。/);

  const diagnosis = read('pages/owner/diagnosis/index.wxml');
  assert.match(diagnosis, /费用怎么收/);
  assert.match(diagnosis, /\{\{detail\.authorization\.feeTerms\}\}/);

  const settlement = read('pages/owner/settlement/index.wxml');
  assert.match(settlement, /item\.kind === 'inspection' && item\.feeTerms/);
  assert.match(settlement, /抵扣依据（诊断\/拆检费约定）/);

  ['pages/owner/quote/index.js', 'pages/owner/diagnosis/index.js', 'pages/owner/settlement/index.js']
    .forEach((file) => assert.doesNotMatch(read(file), /utils\/fee-terms/));
});
