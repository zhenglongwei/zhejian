// 全生命周期对话回归：覆盖预检→拆检→报价→施工→竣工→结算→交车→案例的跨节点语言指令路由、
// 当前节点默认工具包、按需扩域工具与分层提示词；防止页面流程改动后 AI 对话框悄悄失效。
const test = require('node:test');
const assert = require('node:assert/strict');

const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
const { selectToolsForNode } = require('../src/services/agent/registry');
const { detectCrossNodeTargets } = require('../src/services/agent/cross-node-router');
const { buildSystemPrompt } = require('../src/services/agent/prompt');
const { NODE_PROFILES } = require('../src/services/agent/node-profiles');

const AUTH = { storeId: 's1', employeeId: 'u1', roles: ['owner'] };
const tools = createWorkflowTools({ orderId: 'o_life', auth: AUTH });

function namesFor(node, expandNodes) {
  return selectToolsForNode(tools, node, { expandNodes }).map((tool) => tool.name);
}

const TRANSITIONS = [
  { from: 'precheck', text: '帮我发起拆检授权，部位是启动机', to: 'teardown', tool: 'create_teardown_authorization' },
  { from: 'teardown', text: '把启动机异常直接做个增项报价', to: 'quote', tool: 'create_supplement_from_teardown' },
  { from: 'quote', text: '帮我派工给王师傅', to: 'work', tool: 'assign_repair' },
  { from: 'work', text: '帮我提交竣工检验', to: 'completion', tool: 'save_completion' },
  { from: 'completion', text: '帮我确认收款', to: 'settlement', tool: 'settle_order' },
  { from: 'settlement', text: '直接交车', to: 'delivery', tool: 'handover_order' },
  { from: 'delivery', text: '帮我发布案例', to: 'case', tool: 'publish_case' }
];

test('全生命周期：相邻节点明确语言指令可路由并临时开放对应写工具，默认节点包不常驻全量工具', () => {
  TRANSITIONS.forEach((step) => {
    const routed = detectCrossNodeTargets(step.text, step.from);
    assert.ok(routed.nodes.includes(step.to), `${step.from}「${step.text}」应路由到 ${step.to}，实际 ${routed.nodes.join(',')}`);
    const currentOnly = namesFor(step.from);
    const expanded = namesFor(step.from, routed.nodes);
    assert.ok(expanded.includes(step.tool), `${step.from} 明确指令后应开放 ${step.tool}`);
    if (step.from !== 'teardown' || step.tool !== 'create_supplement_from_teardown') {
      assert.equal(currentOnly.includes(step.tool), false, `${step.tool} 不应常驻在 ${step.from}`);
    }
  });
});

test('全生命周期：每个节点默认都有本节点核心工具、只读状态工具和通用分享入口', () => {
  const required = {
    precheck: ['read_precheck_state', 'update_intake', 'update_precheck_item', 'complete_precheck'],
    teardown: ['read_teardown_state', 'create_teardown_authorization', 'save_teardown_results', 'publish_teardown_report', 'create_supplement_from_teardown'],
    quote: ['read_quote_state', 'add_quote_lines', 'update_quote_line', 'issue_quote', 'create_supplement_from_teardown'],
    work: ['read_work_state', 'assign_repair', 'save_work_evidence', 'complete_repair'],
    quality: ['read_quality_state', 'quality_check'],
    completion: ['read_completion_state', 'save_completion'],
    settlement: ['read_settlement_state', 'settle_order'],
    delivery: ['read_delivery_state', 'handover_order'],
    case: ['read_case_state', 'edit_case', 'publish_case']
  };
  Object.keys(required).forEach((node) => {
    const names = namesFor(node);
    assert.ok(names.includes('read_order'), `${node} 应带通用 read_order`);
    assert.ok(names.includes('create_owner_share_link'), `${node} 应带通用分享链接入口`);
    required[node].forEach((tool) => {
      assert.ok(names.includes(tool), `${node} 默认工具包缺少 ${tool}`);
    });
    assert.ok(names.length < tools.length, `${node} 不应常驻全量 ${tools.length} 个工具`);
  });
});

test('全生命周期：各节点系统提示带当前节点规则和老师傅人设，且不暴露未扩域节点写工具', () => {
  Object.keys(NODE_PROFILES).forEach((node) => {
    const prompt = buildSystemPrompt({
      node,
      summary: { plate: '浙A12345', demand: '异响', workflowLabel: '流程中', stage: node },
      page: { node, summary: '页面当前状态', fields: {} }
    });
    assert.match(prompt, /经验丰富的老师傅/);
    assert.match(prompt, new RegExp(NODE_PROFILES[node].label));
    assert.match(prompt, /页面/);
  });
  const defaultTeardown = namesFor('teardown');
  assert.equal(defaultTeardown.includes('add_quote_lines'), false);
  assert.ok(namesFor('teardown', ['quote']).includes('add_quote_lines'));
  const defaultPrecheck = namesFor('precheck');
  assert.equal(defaultPrecheck.includes('issue_quote'), false);
  assert.ok(namesFor('precheck', ['quote']).includes('issue_quote'));
});

test('全生命周期：纯咨询不扩域，当前节点常规答复不误开放其他节点写工具', () => {
  const questions = [
    ['quote', '要不要拆检'],
    ['precheck', '预检做完还有哪几项没做'],
    ['work', '怎么留证才合格'],
    ['completion', '竣工检验要拍照片吗'],
    ['delivery', '交车需要注意什么']
  ];
  questions.forEach(([node, text]) => {
    const routed = detectCrossNodeTargets(text, node);
    assert.deepEqual(routed.nodes, [], `咨询「${text}」不应扩域`);
  });
});