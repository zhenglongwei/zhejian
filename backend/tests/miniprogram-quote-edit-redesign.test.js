const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');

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
      const parts = key.replace(/\[(\d+)]/g, '.$1').split('.');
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

function installWx() {
  const calls = { toasts: [], scrolls: [] };
  global.wx = {
    showToast: (options) => calls.toasts.push(options),
    showModal() {},
    showLoading() {},
    hideLoading() {},
    pageScrollTo: (options) => calls.scrolls.push(options),
    createSelectorQuery() {
      const query = {
        in() { return this; },
        select(selector) { this.selected = selector; return this; },
        boundingClientRect() { return this; },
        selectOffset() { return this; },
        selectViewport() { return this; },
        scrollOffset() { return this; },
        exec(callback) { callback([{ top: 120 }, { scrollTop: 300 }]); }
      };
      return query;
    }
  };
  return calls;
}

function installApp(roles = ['owner']) {
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles }, store: { id: 's_001' }, env: 'api', authMode: 'mock' }
  });
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function cleanup() {
  delete global.wx;
  delete global.getApp;
  delete global.Page;
}

function order(patch = {}) {
  return Object.assign({
    id: 'o_redesign',
    updatedAt: '2026-12-18T00:00:00Z',
    photos: [{ id: 'p1', caption: '前刹车片磨损', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [
      { id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: 'p1' }
    ],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] }
  }, patch);
}

function judgment(overrides = {}) {
  return Object.assign({
    judgmentId: 'aj1',
    name: '更换前刹车片',
    partAdvice: '品牌件，规格以门店常用件为准',
    laborAdvice: '拆卸更换并调整',
    source: 'precheck',
    sourceLabel: '预检异常项',
    sourceItemName: '右前刹车片',
    basis: '预检发现磨损接近极限',
    confidence: 'high',
    confidenceLabel: '把握高',
    risk: 'price',
    riskLabel: '涉及价格',
    status: 'pending',
    statusLabel: '待确认',
    requiresIndividualReview: true,
    overridden: false,
    override: null,
    decidedByName: '',
    decidedAt: '',
    decisionNote: '',
    photoId: 'p1',
    priceHint: { minCents: 38000, maxCents: 42000, avgCents: 40000, lastCents: 42000, sampleCount: 2 }
  }, overrides);
}

function draftView(overrides = {}) {
  return Object.assign({
    orderId: 'o_redesign',
    canDraft: true,
    generated: true,
    stale: false,
    judgments: [judgment()],
    findings: [{ id: 'i1', source: 'precheck', sourceLabel: '预检异常项', name: '右前刹车片', note: '厚度不足', photoId: 'p1' }],
    counts: { total: 1, pending: 1, accepted: 0, rejected: 0 }
  }, overrides);
}

function withDraftApi(handlers = {}) {
  const api = require('../../services/api');
  const original = {
    getOrder: api.getOrder,
    getQuoteDraft: api.getQuoteDraft,
    generateQuoteDraft: api.generateQuoteDraft,
    decideQuoteDraftItem: api.decideQuoteDraftItem,
    saveQuote: api.saveQuote
  };
  const calls = { decides: [], saves: [] };
  api.getOrder = () => Promise.resolve(handlers.order || order());
  api.getQuoteDraft = () => Promise.resolve(draftView({ generated: false, judgments: [] }));
  api.generateQuoteDraft = () => Promise.resolve(handlers.draft || draftView());
  api.decideQuoteDraftItem = (orderId, judgmentId, payload) => {
    calls.decides.push({ judgmentId, payload });
    return handlers.decide
      ? handlers.decide(judgmentId, payload)
      : Promise.resolve({ judgment: null, draft: draftView() });
  };
  api.saveQuote = (orderId, lines) => {
    calls.saves.push({ orderId, lines });
    return Promise.resolve(order());
  };
  return {
    calls,
    restore() {
      Object.assign(api, original);
    }
  };
}

test('AI 推荐直接显示为报价行：默认只露核心字段，点 AI 推荐才展开推荐理由', async () => {
  installWx();
  installApp();
  const api = withDraftApi({
    draft: draftView({
      judgments: [
        judgment(),
        judgment({
          judgmentId: 'aj2',
          name: '四轮定位',
          partAdvice: '仅前轮定位',
          laborAdvice: '',
          basis: '方向盘跑偏',
          photoId: '',
          priceHint: null
        })
      ]
    })
  });
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_redesign' });
    await settle();

    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片', '四轮定位'], 'AI 推荐直接进入报价单');
    assert.equal(page.data.draftJudgments.length, 2);
    assert.equal(page.data.draftPendingCount, 2);
    const first = page.data.lines[0];
    const second = page.data.lines[1];
    assert.equal(first.ai.status, 'pending');
    assert.equal(first.ai.open, false, '推荐理由默认收起');
    assert.equal(first.ai.partAdvice, '品牌件，规格以门店常用件为准');
    assert.equal(first.ai.laborAdvice, '拆卸更换并调整');
    assert.equal(first.ai.basis, '预检发现磨损接近极限');
    assert.match(first.ai.priceHintText, /本店历史 2 次/);
    assert.equal(first.price, 0, 'AI 不预填金额');
    assert.equal(first.priceText, '');
    assert.equal(first.photoId, 'p1');
    assert.equal(second.price, 0);
    assert.equal(second.priceText, '');
    assert.equal(second.ai.priceHintText, '', '没有历史价就不显示这一行理由');

    page.toggleAiReason({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].ai.open, true, '点 AI 推荐才展开');
    assert.equal(page.data.lines[1].ai.open, false, '只展开点中的那条');
    page.toggleAiReason({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].ai.open, false);
    page.toggleAiReason({ currentTarget: { dataset: { index: 9 } } });
    assert.equal(page.data.lines[0].ai.open, false, '无效下标不改变状态');

    page.onLineInput({
      currentTarget: { dataset: { index: 0, field: 'price' } },
      detail: { value: '460' }
    });
    assert.equal(page.data.lines[0].price, 46000);
    assert.equal(page.data.lines[0].priceText, '460');
    assert.equal(page.data.lines[0].amountText, '¥460');
    assert.equal(page.data.lines[0].ai.status, 'pending', '发出前才逐项记录确认或改判');
    assert.equal(api.calls.decides.length, 0, '填金额不调用 AI 判定');
    assert.equal(typeof page.decideDraft, 'undefined');
    assert.equal(typeof page.toggleDraftDetail, 'undefined');
  } finally {
    api.restore();
    cleanup();
  }
});

test('报价行明细默认收起；切成含配件自动展开，切换回来不丢已填信息', () => {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.addLine();
    assert.equal(page.data.lines.length, 1);
    assert.equal(page.data.lines[0].detailOpen, false, '新行默认只露核心字段');

    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].detailOpen, true);
    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].detailOpen, false);

    page.toggleLineDetail({ currentTarget: { dataset: { index: 9 } } });
    assert.equal(page.data.lines[0].detailOpen, false, '无效下标不改变状态');

    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'partBrand' } }, detail: { value: '博世' } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'parts' } } });
    assert.equal(page.data.lines[0].supplyType, 'parts');
    assert.equal(page.data.lines[0].detailOpen, true, '必须填配件时自动展开明细');

    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    assert.equal(page.data.lines[0].detailOpen, false, '切回纯工时不会再次自动展开');
    assert.equal(page.data.lines[0].partSource, 'store');
    assert.equal(page.data.lines[0].partBrand, '博世', '切回纯工时保留已填配件信息');
  } finally {
    cleanup();
  }
});

test('校验失败自动展开出错行的明细与费用组成，并把错误面板与字段提示同步写入', async () => {
  installWx();
  installApp();
  const api = withDraftApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_redesign';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.order = order();
    page.draft = { schedule() {}, clear() {} };
    const line = Object.assign({}, page.data.lines[0], {
      key: 'l_redesign_split',
      name: '更换前刹车片',
      qty: 1,
      price: 18000,
      priceText: '180.00',
      supplyType: 'parts',
      partSource: '',
      partBrand: '',
      partModel: '',
      detailOpen: false,
      feeSplitEnabled: true,
      feeSplitExpanded: false,
      splitMatched: false,
      partsFeeText: '100.00',
      laborFeeText: '0.00',
      otherFeeText: '0.00'
    });
    page.setData({ lines: [line] });

    assert.equal(page.submit(), false);
    assert.equal(page.data.formErrorVisible, true, '错误面板同步出现');
    assert.equal(page.data.lines[0].detailOpen, true, '明细里有必填未填时自动展开');
    assert.equal(page.data.lines[0].feeSplitExpanded, true, '费用组成有差额时展开到字段');
    assert.ok(page.data.fieldErrors[`line_${line.key}_partSource`]);
    assert.equal(page.data.fieldErrors[`line_${line.key}_partBrand`], undefined, '配件品牌选填，不拦截');
    assert.equal(page.data.fieldErrors[`line_${line.key}_partModel`], undefined, '型号规格选填，不拦截');
    assert.ok(page.data.fieldErrors[`line_${line.key}_feeSplitTotal`]);
    assert.equal(api.calls.saves.length, 0, '校验没过不发起提交');

    const serviceLine = Object.assign({}, page.data.lines[0], {
      key: line.key + '_svc',
      name: '更换灯泡',
      price: 18000,
      priceText: '180',
      supplyType: 'service',
      partSource: 'store',
      detailOpen: false,
      feeSplitEnabled: false,
      feeSplitExpanded: false,
      splitMatched: false
    });
    page.setData({ lines: [serviceLine], formErrorVisible: false });
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'qty' } }, detail: { value: '' } });
    assert.equal(page.submit(), false);
    assert.equal(page.data.lines[0].detailOpen, false, '核心字段出错不强行展开明细');
    assert.equal(page.data.fieldErrors[`line_${serviceLine.key}_qty`], '项目数量需大于 0');
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项缺照片时自动展开对应行的明细；面板定位也会展开出错字段所在明细', async () => {
  installWx();
  installApp();
  const api = withDraftApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_redesign';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.isSupplement = true;
    page.data.changeReason = '施工复核发现灯罩发黄';
    page.data.order = order();
    page.draft = { schedule() {}, clear() {} };
    const line = Object.assign({}, page.data.lines[0], {
      key: 'l_redesign_photo',
      name: '左前大灯灯罩抛光修复',
      qty: 1,
      price: 10000,
      priceText: '100',
      supplyType: 'service',
      partSource: 'store',
      note: '',
      photoId: '',
      detailOpen: false
    });
    page.setData({ lines: [line] });

    assert.equal(page.submit(), false);
    assert.equal(page.data.supplementPhotoLineKey, line.key);
    assert.equal(page.data.lines[0].detailOpen, true, '缺增项照片时自动展开照片所在明细');
    assert.ok(page.data.fieldErrors.supplementPhoto);

    page.setData({ lines: [Object.assign({}, line, { detailOpen: false })], formErrorVisible: false });
    page.locateFormError({
      detail: {
        key: `line_${line.key}_partSource`,
        target: `quote-line-${line.key}-partSource`
      }
    });
    assert.equal(page.data.lines[0].detailOpen, true, '错误面板点条目也能展开明细');
    await new Promise((resolve) => setTimeout(resolve, 120));
  } finally {
    api.restore();
    cleanup();
  }
});

test('配件品牌、型号规格与质保均为选填；新行不再预填“按门店质保政策执行”', () => {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.addLine();
    assert.equal(page.data.lines[0].partBrand, '');
    assert.equal(page.data.lines[0].partModel, '');
    assert.equal(page.data.lines[0].warranty, '', '质保默认留空，不预填没有信息量的空话');
  } finally {
    cleanup();
  }

  const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  assert.match(wxml, /配件品牌<text class="form-label__optional">选填<\/text>/);
  assert.match(wxml, /型号 \/ 规格<text class="form-label__optional">选填<\/text>/);
  assert.match(wxml, /质保<text class="form-label__optional">选填<\/text>/);
  assert.doesNotMatch(wxml, /无品牌填/);
  assert.doesNotMatch(wxml, /按门店质保政策执行/);
});

test('报价页按操作顺序排版：报价项目含 AI 推荐，附加费用在内，底部固定合计与发送', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxss'), 'utf8');

  const alertsAt = wxml.indexOf('<ai-alerts');
  const linesAt = wxml.indexOf('id="quote-lines"');
  const additionalAt = wxml.indexOf('class="quote-additional"');
  const detectionAt = wxml.indexOf('class="card detection-fee"');
  const submitAt = wxml.indexOf('class="quote-submit-bar"');
  assert.ok(alertsAt > 0 && alertsAt < linesAt, '预警在报价项目之前');
  assert.ok(linesAt < additionalAt && detectionAt > additionalAt, '附加费用排在报价项目之后');
  assert.ok(detectionAt < submitAt, '底部固定栏在最后');

  assert.match(wxml, /AI 推荐/);
  assert.match(wxml, /bindtap="toggleAiReason"/);
  assert.match(wxml, /class="line__ai-tag[^"]*"[^>]*bindtap="toggleAiReason"/);
  assert.match(wxml, /wx:if="\{\{item\.ai && item\.ai\.open\}\}"/);
  assert.match(wxml, /class="line__ai-reason"/);
  assert.match(wxml, /class="line__ai-row"/);
  assert.match(wxml, /line__ai-label">来自</);
  assert.match(wxml, /line__ai-label">依据</);
  assert.match(wxml, /line__ai-label">配件</);
  assert.match(wxml, /line__ai-label">工时</);
  assert.match(wxml, /line__ai-label">历史价</);
  assert.match(wxml, /纯工时/);
  assert.match(wxml, /含配件/);
  assert.match(wxml, /bindtap="toggleLineDetail"/);
  assert.match(wxml, /wx:if="\{\{item\.detailOpen\}\}"/);
  assert.match(wxml, /明细 ▾/);
  assert.match(wxml, /wx:if="\{\{item\.qty > 1\}\}"/);
  assert.match(wxml, /附加费用/);
  assert.match(wxml, /bindinput="onDetectionNoteInput"/);
  assert.match(wxml, /bindtap="openDetectionCustom"/);
  const detectionNoteAt = wxml.indexOf('id="quote-detection-note"');
  const detectionPriceAt = wxml.indexOf('id="quote-detection-price"');
  const feeTermsAt = wxml.indexOf('id="quote-fee-terms"');
  assert.ok(detectionNoteAt > 0 && detectionNoteAt < detectionPriceAt && detectionPriceAt < feeTermsAt, '拆检说明、金额、约定按顺序排列');
  assert.match(wxml, /class="quote-bar-total"/);
  assert.match(wxml, /发给车主确认/);
  assert.match(wxml, /发送增项给车主确认/);

  const evidenceAt = wxml.indexOf('id="quote-line-{{item.key}}-photo"');
  const evidenceBlock = wxml.slice(evidenceAt, wxml.indexOf('class="add-line"', evidenceAt));
  assert.ok(evidenceAt > 0);
  assert.doesNotMatch(wxml, /依据照片/, '主报价不再展示依据照片选择');
  assert.match(evidenceBlock, /<block wx:if="\{\{isSupplement\}\}">/);
  assert.ok(
    evidenceBlock.indexOf('<block wx:if="{{isSupplement}}">') < evidenceBlock.indexOf('class="evidence-photos"'),
    '增项现场照片仍只在增项明细里要求选择'
  );
  assert.match(evidenceBlock, /增项现场照片/);

  assert.doesNotMatch(wxml, /新建事前告知|先让车主确认拆检范围与费用|auth-form/, '不再在报价页单独发起拆检事前告知');
  assert.doesNotMatch(wxml, /AI 建议/, 'AI 推荐不再单独成块');
  assert.doesNotMatch(wxml, /采纳加入报价单/);
  assert.doesNotMatch(wxml, /onDraftPriceInput/);
  assert.doesNotMatch(wxml, /toggleDraftDetail/);
  assert.doesNotMatch(wxml, /sugg-card|sugg-override/);
  assert.doesNotMatch(wxml, /draftJudgments/, '页面不再渲染独立的 AI 建议列表');
  assert.doesNotMatch(wxml, /line__draft-hint|line__ai-note/, '推荐理由只在点 AI 推荐后出现在固定位置');
  assert.doesNotMatch(wxml, /warranty-presets|selectWarranty/, '质保预设整排已从明细里删掉');
  assert.doesNotMatch(wxml, /自动匹配/);
  assert.doesNotMatch(wxml, /型号 \/ 规格 \/ 零件号/);
  assert.doesNotMatch(wxml, /打包价 \/ 未拆分/);
  assert.doesNotMatch(wxml, /检查情况或施工说明/);
  assert.doesNotMatch(wxml, /草稿不含价格/);
  assert.doesNotMatch(wxml, /本店暂无同项目历史价格/);
  assert.doesNotMatch(wxml, /随报价发出，由车主逐项确认/);
  assert.doesNotMatch(wxml, /这笔费用会作为报价单里的一条项目/);
  assert.doesNotMatch(wxml, /确认采纳/);
  assert.doesNotMatch(wxml, /改判：/);
  assert.doesNotMatch(wxml, /提交改判/);
  assert.doesNotMatch(wxml, /一键补入/);
  assert.doesNotMatch(wxml, /金额由门店填写/);
  assert.doesNotMatch(wxml, /quote-draft__/);
  assert.doesNotMatch(wxml, /quote-submit-note/);
  assert.doesNotMatch(wxml, /line__parts/);

  assert.match(wxss, /\.line__ai-tag\b/);
  assert.match(wxss, /\.line__ai-reason\b/);
  assert.match(wxss, /\.line__ai-row\b/);
  assert.match(wxss, /\.line__core\b/);
  assert.match(wxss, /\.line__detail\b/);
  assert.match(wxss, /\.quote-bar-total\b/);
  assert.match(wxss, /\.quote-section-title\b/);
  assert.doesNotMatch(wxss, /sugg-card|sugg-override/);
  assert.doesNotMatch(wxss, /line__draft-hint|line__ai-note/);
  assert.doesNotMatch(wxss, /warranty-preset/);
  assert.doesNotMatch(wxss, /quote-draft/);
  assert.doesNotMatch(wxss, /quote-lines-card/);
  assert.doesNotMatch(wxss, /quote-submit-note/);
  assert.doesNotMatch(wxss, /line__parts/);
  assert.doesNotMatch(wxss, /detection-fee__alt-btn/);
  assert.doesNotMatch(wxss, /auth-form|detection-fee__alt|auth-custom-terms/);
});

test('报价行名称校验：检测/检查类不能作为正式项目，增项提示合并到深度诊断/拆检费', () => {
  installWx();
  installApp();
  const api = withDraftApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_redesign';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.quoteLocked = false;
    page.data.order = order();
    page.draft = { schedule() {}, clear() {} };
    const base = {
      key: 'l_check',
      name: '灯光检查',
      qty: 1,
      price: 5000,
      priceText: '50',
      amountText: '¥50',
      detailOpen: false,
      note: '大灯偏暗',
      photoId: '',
      supplyType: 'service',
      partSource: '',
      partBrand: '',
      partModel: '',
      warranty: '',
      feeSplitEnabled: false,
      feeSplitExpanded: false,
      partsFeeText: '',
      laborFeeText: '',
      otherFeeText: '',
      feeSplitNote: '',
      splitTotalText: '',
      splitDiffText: '',
      splitMatched: false
    };
    page.setData({ lines: [base], formErrorVisible: false, fieldErrors: {} });
    assert.equal(page.submit(), false);
    assert.equal(
      page.data.fieldErrors[`line_${base.key}_name`],
      '「灯光检查」属于检测/检查项目，不能作为正式报价项目；如需收费请合并在「深度诊断/拆检费」中'
    );
    assert.equal(page.data.formErrorVisible, true);
    assert.equal(api.calls.saves.length, 0, '校验没过不发起提交');

    const supplementLine = Object.assign({}, base, {
      key: 'l_check_sup',
      name: '检查是否需要更换刹车片',
      photoId: 'p1'
    });
    page.setData({
      isSupplement: true,
      quoteKind: 'supplement',
      changeReason: '施工复核发现灯罩发黄',
      lines: [supplementLine],
      formErrorVisible: false,
      fieldErrors: {}
    });
    assert.equal(page.submit(), false);
    assert.equal(
      page.data.fieldErrors[`line_${supplementLine.key}_name`],
      '「检查是否需要更换刹车片」属于检测/检查项目，不能作为正式报价项目；增项报价不能新增「深度诊断/拆检费」'
    );
    assert.equal(api.calls.saves.length, 0, '增项检测项同样拦在提交前');
  } finally {
    api.restore();
    cleanup();
  }
});
