const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');

function installWx() {
  const calls = { toasts: [], navigates: [] };
  global.wx = {
    showToast: (options) => calls.toasts.push(options),
    showModal: (options) => calls.toasts.push(Object.assign({ kind: 'modal' }, options)),
    showLoading: () => {},
    hideLoading: () => {},
    getStorageSync: () => '',
    setStorageSync: () => {},
    removeStorageSync: () => {},
    navigateTo: (options) => calls.navigates.push(options.url),
    redirectTo: (options) => calls.navigates.push(options.url),
    switchTab: (options) => calls.navigates.push(options.url),
    chooseMedia: () => {},
    createSelectorQuery: () => ({ in: () => ({ boundingClientRect: (cb) => cb && cb({}) }) })
  };
  return calls;
}

// 对话只写页面状态，落库仍走本页自己的提交接口：把这两个写路径拦下来看调用。
function installApi() {
  const calls = { trace: [], saveQuote: [], settleOrder: [] };
  const origin = {
    assistantTrace: api.assistantTrace,
    saveQuote: api.saveQuote,
    settleOrder: api.settleOrder
  };
  api.assistantTrace = (orderId, payload) => {
    calls.trace.push({ orderId, payload });
    return Promise.resolve({ ok: true });
  };
  api.saveQuote = (orderId, lines, options) => {
    calls.saveQuote.push({ orderId, lines, options });
    return Promise.resolve({ id: 'q_1', total: 0 });
  };
  api.settleOrder = (orderId, payload) => {
    calls.settleOrder.push({ orderId, payload });
    return Promise.resolve({ id: 'st_1' });
  };
  return {
    calls,
    restore() {
      Object.keys(origin).forEach((key) => { api[key] = origin[key]; });
    }
  };
}

function applyPatch(target, patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)]/g, '.$1').split('.');
    let node = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node[parts[i]] = node[parts[i]] || (Array.isArray(node[parts[i]]) ? node[parts[i]] : {});
      node = node[parts[i]];
    }
    node[parts[parts.length - 1]] = patch[key];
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
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  return page;
}

function installApp() {
  global.getApp = () => ({
    globalData: { user: { id: 'u_001', roles: ['manager'] }, store: { id: 's_001' }, authMode: 'mock' }
  });
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function order() {
  return {
    id: 'o_ai',
    plateNumber: '浙A12345',
    qualityStatus: 'passed',
    updatedAt: '2026-12-20T00:00:00Z',
    photos: [{ id: 'p1', caption: '前刹车片磨损到极限', captionStatus: 'confirmed', url: 'https://img/p1.jpg' }],
    findings: [],
    inspectionItems: [{ id: 'i1', name: '右前刹车片', result: 'abnormal', handling: 'now', note: '厚度不足', photoId: 'p1' }],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    teardown: { items: [] },
    settlement: { status: 'pending' }
  };
}

function quotePage(patch = {}) {
  installWx();
  installApp();
  const page = loadPage('pages/quote/edit/index.js');
  page.data.orderId = 'o_ai';
  page.data.order = order();
  page.data.canWrite = true;
  page.data.readOnly = false;
  page.data.quoteLocked = false;
  page.data.isSupplement = false;
  page.data.lines = [{
    key: 'L1',
    name: '更换前刹车片',
    qty: 1,
    price: 68000,
    priceText: '680.00',
    amountText: '¥680',
    note: '厚度不足 3mm',
    photoId: '',
    supplyType: 'parts',
    partSource: 'store',
    partBrand: '原厂',
    partModel: 'BP-1234'
  }];
  Object.assign(page.data, patch);
  page.recalc();
  return page;
}

function settlementPage(patch = {}) {
  installWx();
  installApp();
  const page = loadPage('pages/settlement/index.js');
  page.data.orderId = 'o_ai';
  page.data.order = order();
  page.data.canSettle = true;
  page.data.quoteTotal = 128000;
  page.data.quoteTotalText = '1280.00';
  page.data.supplementTotalText = '0.00';
  Object.assign(page.data, patch);
  if (Object.prototype.hasOwnProperty.call(patch, 'paidText') && patch.paidManual === undefined) {
    const due = Math.max(0, (Number(page.data.quoteTotal) || 0)
      - Math.round((Number(page.data.inspectionDiscountText) || 0) * 100)
      - Math.round((Number(page.data.otherDiscountText) || 0) * 100));
    page.data.paidManual = patch.paidText !== ''
      && Math.round((Number(patch.paidText) || 0) * 100) !== due;
  }
  page.recalc();
  return page;
}

// ---------- 报价对话 ----------

test('报价对话上下文带上每张报价行的编号、数量与金额，空白行不占位', () => {
  const page = quotePage();
  page.data.lines = page.data.lines.concat([
    { key: 'L2', name: '', qty: 1, price: 0, priceText: '', note: '', photoId: '', supplyType: '' }
  ]);
  const context = page.buildAssistantContext();
  assert.deepEqual(context.items.map((item) => item.checklistKey), ['L1']);
  assert.equal(context.items[0].qty, '1');
  assert.equal(context.items[0].amountText, '680.00');
  assert.equal(context.items[0].supplyType, 'parts');
  assert.equal(context.items[0].editable, true);
  assert.equal(context.plate, '浙A12345');
});

test('报价对话加项：说过的金额直接落地，没说金额的留空并逐项提示补价', async () => {
  const page = quotePage();
  const outcome = await page.applyAssistantDraft({
    intent: 'record',
    lines: [
      { key: 'name:工时', name: '工时：更换前刹车片', qty: '2', amountText: '120', supplyType: 'service' },
      { key: 'name:刹车片', name: '右前刹车片', qty: '1', amountText: '', supplyType: 'parts' },
      { key: 'name:滤芯', name: '更换空调滤芯', qty: '1', amountText: '', supplyType: '' }
    ],
    questions: [{ question: '为什么按 2 个工时算？', answer: '拆装与复位各一个工时' }]
  }, [], 'm_1_a');

  assert.deepEqual(page.data.lines.map((line) => line.name),
    ['更换前刹车片', '工时：更换前刹车片', '右前刹车片', '更换空调滤芯']);
  const added = page.data.lines[1];
  assert.equal(added.qty, 2);
  assert.equal(added.price, 12000);
  assert.equal(added.priceText, '120.00');
  assert.equal(added.amountText, '¥240');
  assert.equal(added.supplyType, 'service');

  const blank = page.data.lines[3];
  assert.equal(blank.price, 0);
  assert.equal(blank.priceText, '');
  // 证据照片只按同名的检测发现自动挂，金额一格绝不代填。
  assert.equal(page.data.lines[2].photoId, 'p1');
  assert.equal(added.photoId, '');
  assert.match(outcome.summary.reviewText, /更换空调滤芯：您没说过金额，已留空由门店填写/);
  assert.match(outcome.summary.reviewText, /更换空调滤芯：请选一下是否含配件\/材料/);
  assert.deepEqual(outcome.summary.questions, [{ question: '为什么按 2 个工时算？', answer: '拆装与复位各一个工时' }]);
  assert.match(outcome.summary.itemsText, /工时：更换前刹车片 120\.00 元/);
});

test('报价对话与页面上方的推荐草稿合并：同名项目带同一份依据、提示与证据照片', async () => {
  const page = quotePage({
    draftJudgments: [{
      judgmentId: 'j1',
      name: '更换空调滤芯',
      status: 'pending',
      basis: '滤芯脏堵',
      partAdvice: '原厂型号',
      laborAdvice: '0.5 工时',
      priceHintText: '本店历史 3 次：80–120，均价 100',
      photoId: 'p1'
    }]
  });
  const outcome = await page.applyAssistantDraft({
    intent: 'record',
    lines: [{ key: 'name:滤芯', name: '更换空调滤芯', qty: '1', amountText: '', supplyType: 'parts' }]
  }, [], 'm_1_b');
  const line = page.data.lines.find((entry) => entry.name === '更换空调滤芯');
  assert.equal(line.photoId, 'p1');
  assert.deepEqual(line.draftHint, {
    partAdvice: '原厂型号',
    laborAdvice: '0.5 工时',
    priceHintText: '本店历史 3 次：80–120，均价 100',
    basis: '滤芯脏堵'
  });
  assert.match(outcome.summary.reviewText, /草稿里有这一项的本店历史价可参考/);

  // 已否决的草稿不再当参考。
  page.data.draftJudgments = [{ judgmentId: 'j1', name: '更换空调滤芯', status: 'rejected' }];
  await page.applyAssistantDraft({ intent: 'record', lines: [{ name: '更换皮带', amountText: '' }] }, [], 'm_1_c');
  assert.equal(page.data.lines[2].draftHint, undefined);
});

test('报价对话改价改名：按点名的那一行直接写回，改动前后原值进回执', async () => {
  const page = quotePage();
  const outcome = await page.applyAssistantDraft({
    intent: 'correct',
    corrections: [
      {
        kind: 'quoteLine',
        lineKey: 'L1',
        name: '更换前刹车片',
        amountText: '600',
        qty: '2',
        nextName: '更换前刹车片（含工时）',
        reason: '车主只换两轮，降到 600'
      },
      { kind: 'quoteLine', lineKey: 'L9', name: '单上没有的项目', amountText: '50' }
    ]
  }, [], 'm_2_a');

  const line = page.data.lines[0];
  assert.equal(line.price, 60000);
  assert.equal(line.qty, 2);
  assert.equal(line.name, '更换前刹车片（含工时）');
  assert.equal(line.amountText, '¥1,200');
  assert.equal(page.data.totalText, '¥1,200');
  assert.equal(outcome.summary.corrections.length, 1);
  assert.match(outcome.summary.corrections[0].currentText, /金额原来是「680\.00」/);
  assert.match(outcome.summary.corrections[0].nextText, /现在是「600\.00」/);
  assert.match(outcome.summary.corrections[0].reason, /降到 600/);
  assert.match(outcome.summary.skippedText, /单上没有的项目（这张报价单上没有这一项，未改动）/);
});

test('报价对话把单上已有的项目当新项目加：金额数量留给店员选，删到只剩一行时拦住', async () => {
  const page = quotePage();
  page.data.lines = page.data.lines.concat([{
    key: 'L2', name: '更换刹车盘', qty: 1, price: 30000, priceText: '300.00', note: '', photoId: '', supplyType: 'parts'
  }]);
  const outcome = await page.applyAssistantDraft({
    intent: 'record',
    lines: [{ lineKey: 'L1', name: '更换前刹车片', amountText: '600', qty: '2' }],
    removals: [{ kind: 'quoteLine', lineKey: 'L1', name: '更换前刹车片' }, { kind: 'quoteLine', lineKey: 'L2', name: '更换刹车盘' }]
  }, [], 'm_2_b');

  // 没有重复加行，也没有悄悄改价；一次删两项时留最后一个收费项目。
  assert.deepEqual(page.data.lines.map((line) => line.key), ['L2']);
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].kind, 'quoteLine');
  assert.equal(outcome.conflicts[0].amountText, '600.00');
  assert.equal(outcome.conflicts[0].qty, '2');
  assert.match(outcome.conflicts[0].currentText, /这一项现在金额 680\.00 元、数量 1/);
  assert.match(outcome.conflicts[0].nextText, /金额 680\.00 元改成 600\.00 元、数量 1 改成 2/);
  // 删项回执也留原值，方便店员核对删了哪一项。
  assert.equal(outcome.summary.corrections.length, 1);
  assert.equal(outcome.summary.corrections[0].kind, 'remove');
  assert.match(outcome.summary.corrections[0].currentText, /原来是「更换前刹车片」 680\.00 元/);
  assert.match(outcome.summary.skippedText, /更换刹车盘（报价单至少要留一个收费项目，未删除）/);
  // 那条待选对应的行已经不在单上，采用时如实说失效，不凭空补一行。
  assert.equal(page.applyAssistantConflict(outcome.conflicts[0], 'm_2_b'), '这一项报价已不在单上');
  assert.equal(page.data.lines.length, 1);
});

test('报价对话待选采用后写回这一行，撤回时新建的整行删掉、改过的恢复原值', async () => {
  const apiStub = installApi();
  try {
    const page = quotePage();
    await page.onAssistantApply({
      detail: {
        messageId: 'm_3_a',
        result: {
          intent: 'record',
          lines: [
            { lineKey: 'L1', name: '更换前刹车片', amountText: '600' },
            { name: '更换空调滤芯', amountText: '100', supplyType: 'parts' }
          ]
        }
      }
    });
    await settle();
    assert.equal(page.data.lines.length, 2);
    assert.equal(page.data.lines[0].price, 68000);
    assert.equal(page.data.assistantApplied.undoable, true);

    // 走真实对话框的待选按钮：采用新内容才写金额，行已不在单上时如实说失效。
    await page.onAssistantResolve({
      detail: { messageId: 'm_3_a', conflictId: (page.assistantConflicts.m_3_a || [])[0].id, decision: 'accept' }
    });
    await settle();
    assert.equal(page.data.lines[0].price, 60000);
    assert.equal(page.data.lines[0].amountText, '¥600');

    const undone = await page.undoAssistantApply('m_3_a');
    assert.equal(undone.done, true);
    // 新建的行整行删除，改过价的那行回到 680。
    assert.deepEqual(page.data.lines.map((line) => line.name), ['更换前刹车片']);
    assert.equal(page.data.lines[0].price, 68000);
    assert.equal(page.assistantSummaries['m_3_a'].undoable, false);
    const undoTrace = apiStub.calls.trace.filter((call) => call.payload.event === 'undo');
    assert.equal(undoTrace.length, 1, '撤回单独留一条审计');
    assert.match(undoTrace[0].payload.summary.undoneText, /更换前刹车片恢复原样/);
  } finally {
    apiStub.restore();
  }
});

test('报价对话进度盘点与发报价前的校验同一口径：缺金额就说还缺什么，补齐后才给发送按钮', async () => {
  const apiStub = installApi();
  try {
    const page = quotePage();
    const outcome = await page.applyAssistantDraft({
      intent: 'record',
      lines: [{ name: '更换空调滤芯', amountText: '', supplyType: '' }]
    }, [], 'm_4_a');
    assert.equal(outcome.summary.advance.status, 'blocked');
    assert.match(outcome.summary.progressText, /还缺：项目 2 · 金额：请填写项目金额/);
    assert.match(outcome.summary.progressText, /项目 2 · 项目类型/);
    assert.equal(outcome.summary.advance.nextLabel, '发送给车主确认');
    // 缺口没补齐时，对话框里的发送按钮不会绕过校验。
    await page.onAssistantAdvance({ detail: { messageId: 'm_4_a', action: 'next' } });
    await settle();
    assert.equal(apiStub.calls.saveQuote.length, 0);
    assert.equal(page.assistantSummaries['m_4_a'].advance.status, 'blocked');

    // 按页面口径补齐金额与项目类型后才不再报缺口。
    page.data.lines.forEach((line) => {
      if (!Number(line.price)) line.price = 10000;
      if (!line.supplyType) line.supplyType = 'service';
    });
    const after = page.assistantProgress({ lines: 1, conflicts: 0, photos: 0 });
    assert.equal(after.advance.status, 'ready');
    assert.match(after.text, /报价单已齐全/);
  } finally {
    apiStub.restore();
  }
});

test('已确认的报价单不接受对话改动，也不能撤回', async () => {
  const locked = quotePage({ quoteLocked: true });
  locked.assistantSummaries = { 'm_5_a': { undoable: true, undoneText: '' } };
  locked.assistantUndo = { 'm_5_a': { lines: [{ key: 'L1', name: '更换前刹车片', priceText: '680.00' }] } };
  await locked.onAssistantApply({ detail: { messageId: 'm_5_a', result: { intent: 'record', lines: [{ name: '加一项', amountText: '1' }] } } });
  assert.equal(locked.data.lines.length, 1);
  assert.equal(locked.data.assistantApplied, null);
  assert.deepEqual(locked.assistantGaps(), []);
  await locked.onAssistantResolve({ detail: { messageId: 'm_5_a', conflictId: 'c1', decision: 'accept' } });
  assert.equal(locked.data.lines[0].price, 68000);

  const outcome = await locked.undoAssistantApply('m_5_a');
  assert.equal(outcome.done, false);
  assert.match(outcome.reason, /已经不能改/);
});

test('增项报价的对话口径：发送按钮改叫发送增项，缺口按补充报价规则要求增项原因', async () => {
  const page = quotePage({ isSupplement: true, quoteLocked: false, mainQuote: { id: 'q_1', status: 'confirmed' } });
  const progress = page.assistantProgress({ lines: 1, conflicts: 0, photos: 0 });
  assert.equal(progress.advance.nextLabel, '发送增项');
  assert.match(progress.text, /增项原因/);
  assert.match(progress.text, /增项现场照片/);
  assert.equal(progress.advance.status, 'blocked');
});

// ---------- 结算对话 ----------

test('结算对话上下文带当前 7 个表单值，模型据此判断往哪改', () => {
  const page = settlementPage({ paidText: '1250', discountReason: '老客户', paymentMethod: 'cash' });
  const context = page.buildAssistantContext();
  assert.deepEqual(context.items, []);
  assert.deepEqual(context.fields.map((field) => field.key), [
    'inspectionDiscountText', 'otherDiscountText', 'discountReason',
    'paidText', 'differenceReason', 'paymentMethod', 'note'
  ]);
  assert.equal(context.fields.find((field) => field.key === 'paidText').value, '1250');
  assert.equal(context.plate, '浙A12345');
});

test('结算对话填字段：金额归一后落地并同步应收差异，与页面一致的内容算未改动', async () => {
  const page = settlementPage();
  const outcome = await page.applyAssistantDraft({
    intent: 'record',
    fields: [
      { key: 'otherDiscountText', label: '其他减免', value: '50' },
      { key: 'discountReason', label: '减免原因', value: '老客户优惠' },
      { key: 'paymentMethod', label: '收款方式', value: 'wechat' },
      { key: 'note', label: '结算备注', value: '车主当场付清' }
    ]
  }, [], 'm_6_a');

  assert.equal(page.data.otherDiscountText, '50');
  assert.equal(page.data.discountReason, '老客户优惠');
  assert.equal(page.data.note, '车主当场付清');
  assert.match(outcome.summary.fieldsText, /其他减免 50/);
  // 收款方式还是页面默认值，按空白直填，不弹待选。
  assert.equal(outcome.conflicts.length, 0);
  // 实收没手动改过，跟着应收一起降下来，不需要另填差异说明。
  assert.equal(page.data.paidText, '1230.00');
  assert.equal(page.data.differenceReasonRequired, false);
  assert.equal(outcome.summary.advance.status, 'ready');

  // 与其余节点同一口径：页面已经写着同样内容的字段不再写第二遍，也不冒充这次填入。
  const again = await page.applyAssistantDraft({
    intent: 'record',
    fields: [{ key: 'note', label: '结算备注', value: '车主当场付清' }]
  }, [], 'm_6_b');
  assert.deepEqual(again.fields, []);
  assert.equal(page.data.note, '车主当场付清');
  assert.match(again.summary.progressText, /这次没有可填入的内容/);
});

test('结算对话改判与清空：只动被点名的字段，收款方式必须留一个', async () => {
  const page = settlementPage({ paidText: '1250', discountReason: '老客户优惠', paymentMethod: 'cash' });
  const outcome = await page.applyAssistantDraft({
    intent: 'correct',
    corrections: [
      { kind: 'field', key: 'paidText', label: '实收', value: '1200', reason: '少写 50' },
      { kind: 'field', key: 'unknownField', label: '页面没有的字段', value: '1' }
    ],
    removals: [
      { kind: 'field', key: 'discountReason', label: '减免原因', reason: '不该写理由' },
      { kind: 'field', key: 'paymentMethod', label: '收款方式', reason: '清空' },
      { kind: 'field', key: 'otherDiscountText', label: '其他减免', reason: '本来没填' }
    ]
  }, [], 'm_7_a');

  assert.equal(page.data.paidText, '1200');
  assert.equal(page.data.discountReason, '');
  assert.equal(page.data.paymentMethod, 'cash');
  assert.equal(outcome.summary.corrections.length, 2);
  assert.match(outcome.summary.corrections[0].currentText, /原来是「1250」/);
  assert.equal(outcome.summary.corrections[1].kind, 'remove');
  assert.match(outcome.summary.skippedText, /页面没有的字段（结算页没有这一项，未改判）/);
  assert.match(outcome.summary.skippedText, /收款方式必须留一个/);
  assert.match(outcome.summary.skippedText, /其他减免（页面本来就没有内容）/);

  const undone = await page.undoAssistantApply('m_7_a');
  assert.equal(undone.done, true);
  assert.equal(page.data.paidText, '1250');
  assert.equal(page.data.discountReason, '老客户优惠');
});

test('结算对话缺口与确认收款同一口径：差异说明补完仍要实收等于应收才放行', async () => {
  const apiStub = installApi();
  try {
    const page = settlementPage();
    const outcome = await page.applyAssistantDraft({
      intent: 'record',
      fields: [
        { key: 'otherDiscountText', label: '其他减免', value: '100' },
        { key: 'paidText', label: '实收', value: '1000' }
      ]
    }, [], 'm_8_a');
    assert.equal(page.data.differenceReasonRequired, true);
    assert.equal(outcome.summary.advance.status, 'blocked');
    assert.match(outcome.summary.progressText, /还缺：减免原因/);
    assert.match(outcome.summary.progressText, /实收差异说明/);

    await page.applyAssistantDraft({
      intent: 'record',
      fields: [
        { key: 'discountReason', label: '减免原因', value: '老客户优惠' },
        { key: 'differenceReason', label: '实收差异说明', value: '零头抹了 80' }
      ]
    }, [], 'm_8_b');
    // 说明齐了，但实收 1000 与应收 1180 不一致，仍不能确认收款。
    const still = page.assistantProgress({ fields: 2, conflicts: 0 });
    assert.equal(still.advance.status, 'blocked');
    assert.doesNotMatch(still.text, /还缺：减免原因/);
    assert.match(still.text, /实收金额：确认结清时实收必须等于应收/);

    await page.onAssistantAdvance({ detail: { messageId: 'm_8_b', action: 'next' } });
    await settle();
    assert.equal(apiStub.calls.settleOrder.length, 0, '缺口未清时对话框按不了确认收款');

    await page.applyAssistantDraft({
      intent: 'correct',
      corrections: [{ kind: 'field', key: 'paidText', label: '实收', value: '1180', reason: '刚才是我算错了' }]
    }, [], 'm_8_c');
    const ready = page.assistantProgress({ fields: 0, conflicts: 0 });
    assert.equal(ready.advance.status, 'ready');
    assert.match(ready.text, /可以确认收款/);
    assert.equal(ready.advance.nextLabel, '确认收款');
  } finally {
    apiStub.restore();
  }
});

test('结算金额输入框点进去直接清掉默认 0，离开仍为空时补回 0.00', () => {
  const page = settlementPage();
  page.onAmountFocus({ currentTarget: { dataset: { field: 'inspectionDiscountText' } } });
  assert.equal(page.data.inspectionDiscountText, '');
  page.onAmountBlur({ currentTarget: { dataset: { field: 'inspectionDiscountText' } } });
  assert.equal(page.data.inspectionDiscountText, '0.00');

  page.onAmountFocus({ currentTarget: { dataset: { field: 'otherDiscountText' } } });
  assert.equal(page.data.otherDiscountText, '');
  page.onAmountBlur({ currentTarget: { dataset: { field: 'otherDiscountText' } } });
  assert.equal(page.data.otherDiscountText, '0.00');

  // 已有金额不清空，避免误点把填好的数字弄丢。
  page.setData({ inspectionDiscountText: '120' });
  page.onAmountFocus({ currentTarget: { dataset: { field: 'inspectionDiscountText' } } });
  assert.equal(page.data.inspectionDiscountText, '120');
});

test('实收默认跟着应收走：改减免自动同步，手动改实收不一致才出现差异说明', () => {
  const page = settlementPage();
  assert.equal(page.data.paidText, '1280.00');
  assert.equal(page.data.differenceReasonRequired, false);
  global.getApp = () => ({ globalData: { user: { id: 'u_001', roles: ['owner'] } } });

  page.onInput({ currentTarget: { dataset: { field: 'inspectionDiscountText' } }, detail: { value: '120' } });
  assert.equal(page.data.dueText, '1160.00');
  assert.equal(page.data.paidText, '1160.00');
  assert.equal(page.data.differenceReasonRequired, false);

  // 点进实收直接清掉默认金额，没改就离开会补回应收。
  page.onAmountFocus({ currentTarget: { dataset: { field: 'paidText' } } });
  assert.equal(page.data.paidText, '');
  page.onAmountBlur({ currentTarget: { dataset: { field: 'paidText' } } });
  assert.equal(page.data.paidText, '1160.00');
  assert.equal(page.data.differenceReasonRequired, false);

  // 手动改成与应收不一致：差异说明才出现并必填。
  page.onAmountFocus({ currentTarget: { dataset: { field: 'paidText' } } });
  page.onInput({ currentTarget: { dataset: { field: 'paidText' } }, detail: { value: '1100' } });
  assert.equal(page.data.paidText, '1100');
  assert.equal(page.data.paidManual, true);
  assert.equal(page.data.differenceReasonRequired, true);

  // 改回等于应收：原因清掉，重新跟随应收。
  page.onInput({ currentTarget: { dataset: { field: 'differenceReason' } }, detail: { value: '抹零' } });
  page.onInput({ currentTarget: { dataset: { field: 'paidText' } }, detail: { value: '1160' } });
  assert.equal(page.data.differenceReasonRequired, false);
  assert.equal(page.data.differenceReason, '');
  page.onInput({ currentTarget: { dataset: { field: 'otherDiscountText' } }, detail: { value: '60' } });
  assert.equal(page.data.dueText, '1100.00');
  assert.equal(page.data.paidText, '1100.00');
});

test('结算页已结清或没有写入权限时对话不落地', async () => {
  const settled = settlementPage();
  settled.data.order.settlement = { status: 'settled' };
  assert.equal(settled.canAssistantEdit(), false);
  await settled.onAssistantApply({ detail: { messageId: 'm_9_a', result: { fields: [{ key: 'note', value: '补一句' }] } } });
  assert.equal(settled.data.note, '');
  assert.equal(settled.data.assistantApplied, null);
  const outcome = await settled.undoAssistantApply('m_9_a');
  assert.equal(outcome.done, false);
  assert.match(outcome.reason, /已经不能修改/);

  assert.equal(settlementPage({ canSettle: false }).canAssistantEdit(), false);

  const blocked = settlementPage({ settlementBlocked: true });
  const gaps = blocked.assistantGaps();
  assert.equal(gaps.length, 1);
  assert.match(gaps[0].text, /竣工检验/);
  assert.match(blocked.assistantProgress({}).advance.hint, /请先完成竣工检验/);
});

// ---------- 对话框渲染口径（五个节点共用一个组件） ----------

function assistantComponent(node, messages) {
  installWx();
  installApp();
  let definition;
  global.Component = (config) => { definition = config; };
  const file = path.join(ROOT, 'components/ai-assistant/index.js');
  delete require.cache[require.resolve(file)];
  require(file);
  const comp = Object.assign({}, definition.methods);
  comp.data = Object.assign({}, definition.data, { node, orderId: 'o_ai', messages: messages || [] });
  comp.setData = function setData(patch) { applyPatch(this.data, patch); };
  comp.triggerEvents = [];
  comp.triggerEvent = function triggerEvent(name, detail) { this.triggerEvents.push({ name, detail }); };
  return comp;
}

test('对话框只渲染问与答都齐全的问题，最多留四条', () => {
  const comp = assistantComponent('quote', [{ id: 'm_q', role: 'ai', applied: null }]);
  comp.attachApplied({
    messageId: 'm_q',
    questions: [
      { question: '为什么要连刹车盘一起换？', answer: '划痕深度超过极限' },
      { question: '只写了问题没写答案' },
      { answer: '只写了答案没问题' },
      { question: 'q2', answer: 'a2' },
      { question: 'q3', answer: 'a3' },
      { question: 'q4', answer: 'a4' },
      { question: 'q5', answer: 'a5' }
    ]
  });
  const applied = comp.data.messages[0].applied;
  assert.deepEqual(applied.questions.map((entry) => entry.question), ['为什么要连刹车盘一起换？', 'q2', 'q3', 'q4']);
});

test('推进按钮跟着页面的字走：报价页写发送、增项页写发送增项，缺口未清时只给继续补齐', () => {
  const blocked = assistantComponent('quote', [{ id: 'm_a', role: 'ai', applied: null }]);
  blocked.attachApplied({
    messageId: 'm_a',
    advance: { status: 'blocked', choices: ['continue'], nextLabel: '发送给车主确认', hint: '还缺金额' }
  });
  const first = blocked.data.messages[0].applied.advance;
  assert.equal(first.status, 'blocked');
  assert.deepEqual(first.choices.map((choice) => choice.action), ['continue']);
  assert.equal(first.choices[0].label, '继续补齐');

  const ready = assistantComponent('quote', [{ id: 'm_b', role: 'ai', applied: null }]);
  ready.attachApplied({ messageId: 'm_b', advance: { status: 'ready', choices: ['next'], nextLabel: '发送增项' } });
  const second = ready.data.messages[0].applied.advance;
  assert.equal(second.choices[0].label, '发送增项');
  assert.equal(second.choices[0].primary, true);

  // 店员点按钮只回传意图，发不发由页面自己判。
  ready.chooseAdvance({ currentTarget: { dataset: { messageId: 'm_b', action: 'next' } } });
  assert.deepEqual(ready.triggerEvents.map((event) => event), [{ name: 'advance', detail: { messageId: 'm_b', action: 'next' } }]);
});

test('车主可能问的问题只出现在门店端：车主端页面没有挂载对话框组件', () => {
  const fs = require('node:fs');
  const markup = fs.readFileSync(path.join(ROOT, 'components/ai-assistant/index.wxml'), 'utf8');
  assert.match(markup, /车主可能问的问题/);
  assert.match(markup, /仅门店可见/);
  const ownerDir = path.join(ROOT, 'pages/owner');
  const owners = fs.readdirSync(ownerDir)
    .map((entry) => path.join(ownerDir, entry))
    .filter((entry) => fs.statSync(entry).isDirectory());
  assert.equal(owners.length > 0, true);
  owners.forEach((dir) => {
    fs.readdirSync(dir)
      .filter((file) => /\.(js|json|wxml)$/.test(file))
      .forEach((file) => {
        const body = fs.readFileSync(path.join(dir, file), 'utf8');
        assert.equal(body.indexOf('ai-assistant') < 0, true, `车主端 ${file} 不应挂载门店对话框`);
      });
  });
});
