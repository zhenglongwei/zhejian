const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/lib/prisma');
const {
  analyzeTeardownScopeOverlap,
  analyzeItemPoolOverlap,
  classifyFeeTermsNature
} = require('../src/domain/teardown-basis');
const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
const { buildSystemPrompt } = require('../src/services/agent/prompt');
const { sanitizeAssistantReply } = require('../src/services/agent/agent-service');

const AUTH = { storeId: 's1', employeeId: 'u_boss', roles: ['owner'] };

function realWorldOrder() {
  return {
    id: 'o_5c916d7b', storeId: 's1', plateNumber: '浙A测试', precheckCompletedAt: new Date(),
    precheckReports: [{ id: 'pr1' }], inspectionItems: [{ id: 'ic1', name: '刹车片厚度', result: 'abnormal', note: '2mm', handling: 'now' }],
    diagnosticAuthorizations: [],
    teardownItems: [
      { id: 'ti_1', part: '左前制动总成（含刹车片、刹车盘、卡钳本体、导向销、活塞防尘套）', inspectTarget: '刹车片背部报警片是否已磨出', reason: '异响' },
      { id: 'ti_2', part: '左前制动器', inspectTarget: '消音片是否完整粘接', reason: '异响' },
      { id: 'ti_3', part: '左前刹车分泵', inspectTarget: '检查卡钳导向销是否锈蚀卡滞、刹车片与刹车盘磨损情况、分泵是否渗漏', reason: '异响' }
    ],
    quotes: [{
      id: 'q_formal', kind: 'main', status: 'sent', version: 1, totalCents: 90000, diagnosticAuthorizationId: '',
      lines: [
        {
          id: 'l_fee', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 10000, decision: '',
          feeTerms: '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费',
          evidenceNote: '预检发现左前刹车片剩余约2mm且踩刹车有金属异响，需拆检确认卡钳导向销与刹车盘磨损情况。检查范围包括：左前刹车分泵、卡钳导向销是否锈蚀卡滞、刹车片与刹车盘磨损情况、分泵是否渗漏。',
          proposedScopeSnapshot: null
        },
        { id: 'l_pad', kind: 'repair', name: '更换左前刹车片', qty: 1, priceCents: 80000, decision: '', evidenceNote: '更换左前刹车片' }
      ]
    }]
  };
}

const STALE_DRAFT = {
  revision: 1,
  updatedAt: new Date(),
  data: {
    main: {
      lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 0, feeTerms: '', evidence: { note: '旧残留草稿说明', photoId: '' }, itemIds: [] }],
      changeReason: '', diagnosticAuthorizationId: ''
    },
    supplement: { lines: [], changeReason: '', diagnosticAuthorizationId: '' }
  }
};

function mockQuoteServices(order, draft) {
  return {
    db: {},
    orderService: { loadOrder: async () => order },
    draftStore: { readDraft: async () => draft }
  };
}

test.after(async () => {
  await prisma.$disconnect();
});

test('重叠审查：换左前刹车片已含导向销/刹车盘/分泵外部查看，条件抵扣不能当全额免费，候选池重叠部位识别出来', () => {
  const order = realWorldOrder();
  const feeLine = order.quotes[0].lines[0];
  const review = analyzeTeardownScopeOverlap({
    scopeItems: [],
    scopeText: feeLine.evidenceNote,
    feeTerms: feeLine.feeTerms,
    repairLines: [{ name: '更换左前刹车片', kind: 'repair' }]
  });
  assert.equal(review.hasRoutineOverlap, true);
  assert.ok(review.coveredClauseCount >= 2, `应识别出多个重叠要点，实际：${JSON.stringify(review)}`);
  assert.ok(review.repairOverlapNotes.some((note) => note.includes('更换左前刹车片') && note.includes('重复收费')));
  assert.equal(classifyFeeTermsNature(feeLine.feeTerms), '有条件抵扣（车主不做/拒绝后续维修仍须单独付这笔费用，不是无条件不收）');

  const poolNotes = analyzeItemPoolOverlap(order.teardownItems);
  assert.ok(poolNotes.length >= 1 && poolNotes[0].includes('左前刹车分泵'));

  // 超出换片自带范围的深拆疑点不被误算进常规重叠
  const deepReview = analyzeTeardownScopeOverlap({
    scopeText: '检查范围包括：变速箱阀体油压测试',
    feeTerms: '收200元',
    repairLines: [{ name: '更换左前刹车片', kind: 'repair' }]
  });
  assert.equal(deepReview.hasRoutineOverlap, false);
});

test('read_quote_state 给模型的事实结构：正式报价范围说明可见、草稿空关联不再被当成3部位、quoteReview 提供重叠证据', async () => {
  const order = realWorldOrder();
  const tools = createWorkflowTools({ orderId: order.id, auth: AUTH, services: mockQuoteServices(order, STALE_DRAFT) });
  const readTool = tools.find((tool) => tool.name === 'read_quote_state');
  const result = await readTool.execute({}, { orderId: order.id, auth: AUTH, services: mockQuoteServices(order, STALE_DRAFT) });
  assert.equal(result.ok, true);
  const data = result.data;
  const formalFee = data.mainQuote.lines.find((line) => line.kind === 'inspection');
  assert.ok(formalFee.note.includes('检查范围包括'), '正式报价行必须带范围说明文本');
  assert.equal(formalFee.priceYuan, 100);

  assert.equal(data.quoteReview.formalInspectionFee.priceYuan, 100);
  assert.match(data.quoteReview.formalInspectionFee.feeTermsNature, /有条件抵扣/);
  assert.equal(data.quoteReview.formalInspectionFee.scopeReview.hasRoutineOverlap, true);

  assert.equal(data.quoteReview.draftInspectionFee.priceYuan, 0, '草稿确实是0元残留，但单独标明是草稿');
  assert.equal(data.quoteReview.draftInspectionFee.linkedCount, 0, '草稿 itemIds 为空，明确给出未关联部位数量0');
  assert.match(data.drafts.main.inspectionFee.linkedScopeText, /未关联任何部位/);
  assert.ok(data.quoteReview.candidatePoolOverlapNotes.length >= 1);
  assert.match(data.quoteReview.basisRule, /不等于报价行或草稿已关联这些部位/);
});

test('报价 prompt 包含自带拆装重复收费尺子、先读状态规则、事实纪律与纯文本输出规则', () => {
  const quotePrompt = buildSystemPrompt({
    node: 'quote', page: { node: 'quote', summary: '' },
    summary: { plate: '浙A12345', demand: '刹车异响' }
  });
  assert.match(quotePrompt, /高度疑似重复收费/);
  assert.match(quotePrompt, /若本轮还没调用 read_quote_state，必须先调用它/);
  assert.match(quotePrompt, /「抵扣\/免收」不等于拆检合理/);
  assert.match(quotePrompt, /只是建议示例，绝不是本单已经设置的事实/);
  assert.match(quotePrompt, /聊天气泡只显示纯文本/);
});

test('回复清洗：剥掉 Markdown 加粗/标题/反引号、英文工具名与 itemIds 等内部字段名，保留编号结构', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  const raw = [
    '**【报价】不建议单独收拆检费**',
    '',
    '## 1. **疑似重复收费**',
    '根据 feeTerms 与 itemIds，您可以：',
    '- 调用 `remove_quote_line` 删除拆检费行',
    '* 参考 read_quote_state 核对金额'
  ].join('\n');
  const clean = sanitizeAssistantReply(raw, tools);
  assert.doesNotMatch(clean, /\*\*|`|^##|remove_quote_line|read_quote_state|\bitemIds\b|\bfeeTerms\b/);
  assert.match(clean, /删除拆检费行/);
  assert.match(clean, /关联部位/);
  assert.match(clean, /- /);
});
