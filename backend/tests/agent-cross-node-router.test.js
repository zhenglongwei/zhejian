// 跨节点按需扩域：默认节点包不变；店员明确要求跨节点办理时，只开放目标业务域写工具。
const test = require('node:test');
const assert = require('node:assert/strict');

const { detectCrossNodeTargets } = require('../src/services/agent/cross-node-router');
const { defineTool, selectToolsForNode } = require('../src/services/agent/registry');
const { buildSystemPrompt } = require('../src/services/agent/prompt');

test('跨节点意图路由：明确办理指令才扩域，并排除当前节点与纯咨询', () => {
  assert.deepEqual(detectCrossNodeTargets('帮我发起拆检授权，部位是启动机', 'precheck').nodes, ['teardown']);
  assert.deepEqual(detectCrossNodeTargets('把刚才发现的异常直接做个增项报价', 'teardown').nodes, ['quote']);
  assert.deepEqual(detectCrossNodeTargets('帮我派工给王师傅', 'quote').nodes, ['work']);
  assert.deepEqual(detectCrossNodeTargets('帮我确认收款', 'completion').nodes, ['settlement']);
  assert.deepEqual(detectCrossNodeTargets('直接交车', 'settlement').nodes, ['delivery']);

  assert.deepEqual(detectCrossNodeTargets('要不要拆检', 'quote').nodes, [], '纯疑问不扩域');
  assert.deepEqual(detectCrossNodeTargets('这份报价单合理吗', 'precheck').nodes, [], '咨询不扩域');
  assert.deepEqual(detectCrossNodeTargets('拆检费改成 500', 'quote').nodes, [], '拆检费属于报价域，不应误开放拆检工具');
  assert.deepEqual(detectCrossNodeTargets('把检查项写入页面', 'precheck').nodes, [], '当前节点请求不重复扩域');
});

test('工具目录：默认按节点裁剪不变，expandNodes 才临时加入目标节点写工具', () => {
  const tools = [
    defineTool({ name: 'read_order', title: '读工单', node: 'any', readOnly: true, description: '读', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'update_intake', title: '记接车', node: 'precheck', description: '记', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'create_teardown_authorization', title: '发起拆检授权', node: 'teardown', description: '授权', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'add_quote_lines', title: '加报价项', node: 'quote', description: '报价', execute: async () => ({ ok: true }) })
  ];
  const defaultNames = selectToolsForNode(tools, 'precheck').map((t) => t.name);
  assert.ok(defaultNames.includes('update_intake'));
  assert.equal(defaultNames.includes('create_teardown_authorization'), false);

  const expanded = selectToolsForNode(tools, 'precheck', { expandNodes: ['teardown'] }).map((t) => t.name);
  assert.ok(expanded.includes('create_teardown_authorization'), '明确跨节点意图应临时开放目标写工具');
  assert.equal(expanded.includes('add_quote_lines'), false, '只开放命中的目标域，不扩成全量工具');
});

test('跨节点能力：拆检页默认带拆检异常转增项工具，通用车主分享链接所有节点可见', () => {
  const tools = [
    defineTool({ name: 'create_supplement_from_teardown', title: '拆检异常转增项', node: 'quote', description: '增项', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'add_quote_lines', title: '加报价项', node: 'quote', description: '报价', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'create_owner_share_link', title: '生成车主分享链接', node: 'any', description: '链接', execute: async () => ({ ok: true }) })
  ];
  const teardownNames = selectToolsForNode(tools, 'teardown').map((tool) => tool.name);
  assert.ok(teardownNames.includes('create_supplement_from_teardown'), '拆检页可直接把异常转补充报价草稿');
  assert.equal(teardownNames.includes('add_quote_lines'), false, '其余报价写工具仍需明确跨节点指令才扩域');
  assert.ok(teardownNames.includes('create_owner_share_link'));
  const deliveryNames = selectToolsForNode(tools, 'delivery').map((tool) => tool.name);
  assert.ok(deliveryNames.includes('create_owner_share_link'), '交车页可生成/重发交车报告链接');
});

test('系统提示：本轮扩域时明确列出临时开放的节点，避免模型误称跨节点做不到', () => {
  const prompt = buildSystemPrompt({
    node: 'precheck',
    summary: { plate: '浙A12345', demand: '异响', workflowLabel: '流程中' },
    page: { node: 'precheck' },
    expandedLabels: ['拆检']
  });
  assert.match(prompt, /经验丰富的老师傅/);
  assert.match(prompt, /本轮跨节点办理已临时开放写工具：拆检/);
  assert.match(prompt, /文字类字段.*页面.*当前值为准/);
  assert.match(prompt, /图片类.*服务器地址/);
});
