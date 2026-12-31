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
  const calls = { forbiddenAiDraft: 0, saves: [] };
  const forbidden = () => {
    calls.forbiddenAiDraft += 1;
    return Promise.resolve(draftView());
  };
  api.getOrder = () => Promise.resolve(handlers.order || order());
  api.getQuoteDraft = forbidden;
  api.generateQuoteDraft = forbidden;
  api.decideQuoteDraftItem = forbidden;
  api.saveQuote = (orderId, lines) => {
    calls.saves.push({ orderId, lines });
    return Promise.resolve(order());
  };
  return {
    calls,
    restore() {
      Object.assign(api, original);
      if (!original.getQuoteDraft) delete api.getQuoteDraft;
      if (!original.generateQuoteDraft) delete api.generateQuoteDraft;
      if (!original.decideQuoteDraftItem) delete api.decideQuoteDraftItem;
    }
  };
}

test('报价页不再自动 AI 补报价行：进页为干净手工清单，手工加项与填价直接可用', async () => {
  installWx();
  installApp();
  const api = withDraftApi();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.onLoad({ id: 'o_redesign' });
    await settle();

    assert.equal(api.calls.forbiddenAiDraft, 0, '进页不请求任何 AI 报价草稿接口');
    assert.deepEqual(page.data.lines, [], '新主报价不自动铺 AI 推荐行');
    assert.equal(page.data.missingFindingsCount, 1, '本地直接提示可手工带入的检测发现');

    page.addLine();
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'name' } }, detail: { value: '更换前刹车片' } });
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'price' } }, detail: { value: '460' } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });

    assert.equal(page.data.lines[0].name, '更换前刹车片');
    assert.equal(page.data.lines[0].price, 46000);
    assert.equal(page.data.lines[0].priceText, '460');
    assert.equal(page.data.lines[0].ai, undefined, '报价行不再携带 AI 推荐元数据');
    assert.equal(page.data.lines[0].draftHint, undefined);
    assert.equal(typeof page.loadDraft, 'undefined');
    assert.equal(typeof page.requestDraft, 'undefined');
    assert.equal(typeof page.toggleAiReason, 'undefined');
    assert.equal(typeof page.submitAiDecisions, 'undefined');
  } finally {
    api.restore();
    cleanup();
  }
});

test('报价行明细默认收起；含配件只在行上露出配件来源、不再整块展开明细，切换回来不丢已填信息', () => {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.addLine();
    assert.equal(page.data.lines.length, 1);
    assert.equal(page.data.lines[0].detailOpen, false, '新行默认只露核心字段');

    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].detailOpen, true);
    page.toggleLineDetail({ currentTarget: { dataset: { index: 9 } } });
    assert.equal(page.data.lines[0].detailOpen, true, '无效下标不改变状态');
    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].detailOpen, false);

    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'partBrand' } }, detail: { value: '博世' } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'parts' } } });
    assert.equal(page.data.lines[0].supplyType, 'parts');
    assert.equal(page.data.lines[0].detailOpen, false, '含配件来源直接露在行上，不再整块展开明细');

    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    assert.equal(page.data.lines[0].detailOpen, true);
    page.toggleLineDetail({ currentTarget: { dataset: { index: 0 } } });
    page.setLineSupply({ currentTarget: { dataset: { index: 0, value: 'service' } } });
    assert.equal(page.data.lines[0].detailOpen, false, '切回纯工时不会再次自动展开');
    assert.equal(page.data.lines[0].partSource, 'store');
    assert.equal(page.data.lines[0].partBrand, '博世', '切回纯工时保留已填配件信息');
  } finally {
    cleanup();
  }
});

test('校验失败写入错误面板与字段提示；核心字段出错时不强行展开明细', async () => {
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
      detailOpen: false
    });
    page.setData({ lines: [line] });

    assert.equal(page.submit(), false);
    assert.equal(page.data.formErrorVisible, true, '错误面板同步出现');
    assert.equal(page.data.lines[0].detailOpen, false, '缺配件来源在行上直接露出来源，不展开明细');
    assert.ok(page.data.fieldErrors[`line_${line.key}_partSource`]);
    assert.equal(page.data.fieldErrors[`line_${line.key}_partBrand`], undefined, '配件品牌选填，不拦截');
    assert.equal(page.data.fieldErrors[`line_${line.key}_partModel`], undefined, '型号规格选填，不拦截');
    assert.equal(api.calls.saves.length, 0, '校验没过不发起提交');

    const serviceLine = Object.assign({}, page.data.lines[0], {
      key: line.key + '_svc',
      name: '更换灯泡',
      price: 18000,
      priceText: '180',
      supplyType: 'service',
      partSource: 'store',
      detailOpen: false
    });
    page.setData({ lines: [serviceLine], formErrorVisible: false });
    page.onLineInput({ currentTarget: { dataset: { index: 0, field: 'qty' } }, detail: { value: '' } });
    assert.equal(page.submit(), false);
    assert.equal(page.data.lines[0].detailOpen, false, '核心字段出错不强行展开明细');
    assert.equal(page.data.fieldErrors[`line_${serviceLine.key}_qty`], '项目数量需大于 0，最多两位小数');

    const partsOnlySourceLine = Object.assign({}, page.data.lines[0], {
      key: line.key + '_src',
      name: '更换前刹车片',
      qty: 1,
      price: 18000,
      priceText: '180',
      supplyType: 'parts',
      partSource: '',
      detailOpen: false
    });
    page.setData({ lines: [partsOnlySourceLine], formErrorVisible: false, fieldErrors: {} });
    assert.equal(page.submit(), false);
    assert.equal(page.data.lines[0].detailOpen, false, '缺配件来源时不再展开明细，来源直接露在行上');
    assert.ok(page.data.fieldErrors[`line_${partsOnlySourceLine.key}_partSource`]);
  } finally {
    api.restore();
    cleanup();
  }
});

test('增项报价不要求现场照片：无照片也能通过校验，定位错误不展开已删除的明细字段', () => {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_redesign';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.isSupplement = true;
    page.data.changeReason = '施工复核发现灯罩发黄';
    page.data.order = order();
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

    const state = page.buildQuoteValidation();
    assert.equal(state.rules.some((rule) => rule.key === 'supplementPhoto'), false, '增项报价不再要求关联现场照片');
    assert.equal(page.data.lines[0].detailOpen, false);

    page.locateFormError({
      detail: {
        key: `line_${line.key}_partSource`,
        target: `quote-line-${line.key}-partSource`
      }
    });
    assert.equal(page.data.lines[0].detailOpen, false, '配件来源在行上直接显示，定位错误时不展开明细');

    page.locateFormError({
      detail: {
        key: `line_${line.key}_feeSplit`,
        target: `quote-line-${line.key}-feeSplit`
      }
    });
    assert.equal(page.data.lines[0].detailOpen, false, '费用组成已从报价行移除，不存在可定位字段');
  } finally {
    cleanup();
  }
});

test('补充报价任何情况都不要求关联增项现场照片', () => {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  try {
    page.data.orderId = 'o_redesign';
    page.data.readOnly = false;
    page.data.canWrite = true;
    page.data.isSupplement = true;
    page.data.changeReason = '拆检发现异常，按需新增项目';
    page.data.order = order({
      inspectionItems: [],
      findings: [],
      diagnosticAuthorizations: [{ id: 'da_q', kind: 'disassembly', status: 'confirmed' }],
      teardownItems: [{ id: 't1', authorizationId: 'da_q', result: 'abnormal', finding: '活塞卡滞' }]
    });
    const line = Object.assign({}, page.data.lines[0], {
      key: 'l_redesign_clean',
      name: '更换刹车油',
      qty: 1,
      price: 12000,
      priceText: '120',
      supplyType: 'service',
      partSource: 'store',
      note: '',
      photoId: '',
      detailOpen: false
    });
    page.setData({ lines: [line] });

    const state = page.buildQuoteValidation();
    assert.equal(state.values.supplementPhoto, undefined);
    assert.equal(state.rules.some((rule) => rule.key === 'supplementPhoto'), false, '有异常项时也不要求关联照片');
  } finally {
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

test('拆检部位手填与已登记部位勾选互斥，避免两套范围同时生效', () => {
  const page = loadPage('pages/quote/edit/index.js');
  page.recalc = () => {};
  page.setData({
    teardownScopeItems: [{ id: 'ti1', part: '前刹车分泵', checked: true }],
    selectedScopeItemIds: ['ti1'],
    detectionPart: ''
  });
  page.onDetectionPartInput({ detail: { value: '发动机机舱' } });
  assert.equal(page.data.detectionPart, '发动机机舱');
  assert.deepEqual(page.data.selectedScopeItemIds, []);
  assert.equal(page.data.teardownScopeItems[0].checked, false);

  page.toggleScopeItem({ currentTarget: { dataset: { id: 'ti1' } } });
  assert.deepEqual(page.data.selectedScopeItemIds, ['ti1']);
  assert.equal(page.data.detectionPart, '');
  assert.equal(page.data.teardownScopeItems[0].checked, true);
});

test('报价页按操作顺序排版：报价项目手工维护（无内嵌 AI 推荐），附加费用在内，底部固定合计与发送', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/quote/edit/index.wxss'), 'utf8');

  const alertsAt = wxml.indexOf('<ai-alerts');
  const linesAt = wxml.indexOf('id="quote-lines"');
  const additionalAt = wxml.indexOf('class="quote-additional"');
  const detectionAt = wxml.indexOf('class="card detection-fee"');
  const submitAt = wxml.indexOf('class="quote-submit-bar"');
  assert.ok(alertsAt > linesAt, '预警面板默认收起，不占报价项目上方空间');
  assert.match(wxml, /slot="right" class="ai-alert-entry[^"]*"[^>]*bindtap="openAiAlerts"/);
  assert.ok(linesAt < additionalAt && detectionAt > additionalAt, '附加费用排在报价项目之后');
  assert.ok(detectionAt < submitAt, '底部固定栏在最后');

  assert.match(wxml, /纯工时/);
  assert.match(wxml, /含配件/);
  assert.match(wxml, /bindtap="toggleLineDetail"/);
  assert.match(wxml, /wx:if="\{\{item\.detailOpen\}\}"/);
  assert.match(wxml, /明细 ▾/);
  assert.match(wxml, /wx:if="\{\{item\.qty !== 1\}\}"/);
  const partSourceAt = wxml.indexOf('id="quote-line-{{item.key}}-partSource"');
  const detailAt = wxml.indexOf('wx:if="{{item.detailOpen}}"');
  assert.ok(partSourceAt > 0 && partSourceAt < detailAt, '含配件来源直接露在行上，不藏在明细里');
  assert.match(wxss, /\.line__price-box\b/, '金额输入自成一组，作为行内主数字');
  assert.match(wxml, /附加费用/);
  assert.match(wxml, /bindinput="onDetectionNoteInput"/);
  assert.match(wxml, /bindinput="onDetectionPartInput"/);
  assert.match(wxml, /value="\{\{detectionPart\}\}"/);
  assert.match(wxml, /id="quote-detection-part"/);
  assert.match(wxml, /bindtap="openDetectionCustom"/);
  const detectionPartAt = wxml.indexOf('id="quote-detection-part"');
  const detectionNoteAt = wxml.indexOf('id="quote-detection-note"');
  const detectionPriceAt = wxml.indexOf('id="quote-detection-price"');
  const feeTermsAt = wxml.indexOf('id="quote-fee-terms"');
  assert.ok(detectionPartAt > 0 && detectionPartAt < detectionNoteAt && detectionNoteAt < detectionPriceAt && detectionPriceAt < feeTermsAt, '拆检部位、拆检说明、金额、约定按顺序排列');
  assert.match(wxml, /class="quote-bar-total"/);
  assert.match(wxml, /发给车主确认/);
  assert.doesNotMatch(wxml, /发送增项给车主确认/);

  assert.doesNotMatch(wxml, /依据照片/, '主报价不再展示依据照片选择');
  assert.doesNotMatch(wxml, /增项现场照片|evidence-photos/, '增项报价也不再展示或要求增项现场照片');
  assert.match(wxml, /<text class="form-label">说明<\/text>/, '只保留项目说明输入');

  assert.doesNotMatch(wxml, /新建事前告知|先让车主确认拆检范围与费用|auth-form/, '不再在报价页单独发起拆检事前告知');
  assert.doesNotMatch(wxml, /AI 建议/);
  assert.doesNotMatch(wxml, /采纳加入报价单/);
  assert.doesNotMatch(wxml, /onDraftPriceInput/);
  assert.doesNotMatch(wxml, /toggleDraftDetail/);
  assert.doesNotMatch(wxml, /sugg-card|sugg-override/);
  assert.doesNotMatch(wxml, /draftJudgments/);
  assert.doesNotMatch(wxml, /AI 推荐|toggleAiReason|line__ai-|重新起草|regenerateDraft/);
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

  assert.doesNotMatch(wxss, /\.line__ai-|\.quote-notice/);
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
      '「灯光检查」属于检测/检查项目，不能作为正式报价项目；如需收费请合并在「深度诊断/拆检费」中（已确诊项目请写纯维修动作名称，未确诊检查或“视情况更换”请写入拆检费范围说明）'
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
      '「检查是否需要更换刹车片」属于检测/检查项目，不能作为正式报价项目；新增报价不能包含「深度诊断/拆检费」'
    );
    assert.equal(api.calls.saves.length, 0, '增项检测项同样拦在提交前');
  } finally {
    api.restore();
    cleanup();
  }
});
