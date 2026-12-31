// AI 对话框长期一致性守卫：节点语义只在后端节点档案维护，前端对话壳不内置节点业务内容；
// 页面流程/内容变化后，只要节点档案与页面快照更新，对话壳/快捷提问/标签/工具目录就不会各自漂移。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '../..');
const profiles = require('../src/services/agent/node-profiles');
const { buildSystemPrompt, NODE_LABELS } = require('../src/services/agent/prompt');
const { localQuickPrompts, suggestQuickPrompts } = require('../src/services/agent/quick-prompts-service');
const { defineTool, selectToolsForNode } = require('../src/services/agent/registry');
const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
const assistant = require('../src/services/assistant-service');
const agentExecutor = require('../../utils/agent-executor');

test('节点档案是唯一节点名称来源：后端提示词/助手/前端执行器标签一致', () => {
  assert.deepEqual(NODE_LABELS, profiles.NODE_LABELS);
  assert.deepEqual(assistant.NODE_LABELS, profiles.NODE_LABELS);
  assert.deepEqual(agentExecutor.NODE_META.quality.label, profiles.NODE_LABELS.quality);
  Object.keys(profiles.NODE_PROFILES).forEach((node) => {
    assert.equal(agentExecutor.nodeLabel(node), profiles.NODE_LABELS[node], `前端节点标签应与节点档案一致：${node}`);
    assert.ok(profiles.NODE_PROFILES[node].label, `${node} 应有节点名称`);
    assert.ok(Array.isArray(profiles.rulesOf(node)) && profiles.rulesOf(node).length > 0, `${node} 应有节点规则`);
  });
  assert.equal(profiles.resolveNode('handover'), 'delivery');
  assert.equal(profiles.labelOf('handover'), '交车');
});

test('所有工具归属节点都在节点档案里有定义，跨节点写桥接从档案派生', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: { storeId: 's1', roles: ['owner'] }, services: {} });
  tools.forEach((tool) => {
    if (tool.node === 'any') return;
    assert.ok(profiles.profileOf(tool.node), `工具 ${tool.name} 的归属节点 ${tool.node} 缺少节点档案`);
  });
  const synthetic = [
    defineTool({ name: 'update_intake', title: '记诉求', node: 'precheck', description: '记诉求', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'update_teardown_items', title: '登记拆检', node: 'teardown', description: '登记拆检', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'add_quote_lines', title: '加报价', node: 'quote', description: '加报价', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'update_quote_line', title: '改报价', node: 'quote', description: '改报价', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'save_teardown_results', title: '记结果', node: 'teardown', description: '记结果', execute: async () => ({ ok: true }) }),
    defineTool({ name: 'read_quote_state', title: '读报价', node: 'quote', readOnly: true, description: '读报价', execute: async () => ({ ok: true }) })
  ];
  const names = (node) => selectToolsForNode(synthetic, node).map((t) => t.name);
  assert.ok(names('work').includes('update_intake'), '任何节点都可补记接车资料');
  assert.ok(names('work').includes('add_quote_lines') && names('work').includes('update_quote_line'), '施工节点保留增项写桥接');
  assert.equal(names('work').includes('update_teardown_items'), false);
  assert.ok(names('quote').includes('update_teardown_items'), '报价节点保留拆检部位写桥接');
  assert.equal(names('teardown').includes('add_quote_lines'), false);
  assert.ok(names('teardown').includes('save_teardown_results'));
  assert.ok(names('case').includes('read_quote_state'), '只读跨节点桥接保留');
});

test('改版后的节点规则覆盖当前流程：拆检三页签、施工合并留证、竣工/交车职责拆分、旧版质检兼容', () => {
  const base = { summary: { plate: '浙A12345', demand: '保养', workflowLabel: '流程中' } };
  const promptOf = (node) => buildSystemPrompt(Object.assign({}, base, { node, page: { node } }));

  const teardownPrompt = promptOf('teardown');
  assert.match(teardownPrompt, /save_teardown_results/);
  assert.match(teardownPrompt, /publish_teardown_report/);
  assert.match(teardownPrompt, /normal（未见异常）、abnormal/);
  assert.match(teardownPrompt, /unchecked（未拆检/);
  assert.match(teardownPrompt, /三页签|「授权 \/ 拆检 \/ 报告」|授权.*拆检.*报告/);
  assert.match(teardownPrompt, /页面已没有 AI 拆检清单草稿/);

  const workPrompt = promptOf('work');
  assert.match(workPrompt, /work_result/);
  assert.match(workPrompt, /整单统一设置/);

  const qualityPrompt = promptOf('quality');
  assert.match(qualityPrompt, /历史工单/);
  assert.match(qualityPrompt, /read_completion_state/);

  const completionPrompt = promptOf('completion');
  assert.match(completionPrompt, /竣工出厂合格证/);
  assert.match(completionPrompt, /竣工检验不包含车容清洁/);

  const deliveryPrompt = promptOf('delivery');
  assert.match(deliveryPrompt, /cleaningDone/);
  assert.match(deliveryPrompt, /ownerConfirmed=true/);
});

test('本地兜底快捷提问全部来自节点档案：每个节点都有 2–4 个不重复问题，且贴合当前页面流程', () => {
  Object.keys(profiles.NODE_PROFILES).forEach((node) => {
    const items = localQuickPrompts({ node });
    assert.ok(items.length >= 2 && items.length <= 4, `${node} 应返回 2–4 个兜底问题，实际 ${items.length}`);
    assert.equal(new Set(items.map((it) => it.label)).size, items.length, `${node} 快捷问题不应重复`);
    assert.ok(items.every((it) => !/[「」…]/.test(it.label)), `${node} label 不带书名号省略号`);
  });
  const teardownLabels = localQuickPrompts({ node: 'teardown' }).map((it) => `${it.label}${it.prompt}`).join('|');
  assert.match(teardownLabels, /拆检结论|拆检结果/);
  assert.match(teardownLabels, /报告|授权/);
  const workLabels = localQuickPrompts({ node: 'work' }).map((it) => `${it.label}${it.prompt}`).join('|');
  assert.match(workLabels, /留证|施工说明/);
  const completionLabels = localQuickPrompts({ node: 'completion' }).map((it) => `${it.label}${it.prompt}`).join('|');
  assert.match(completionLabels, /竣工/);
  assert.match(completionLabels, /路试|合格证/);
  const deliveryLabels = localQuickPrompts({ node: 'delivery' }).map((it) => `${it.label}${it.prompt}`).join('|');
  assert.match(deliveryLabels, /交车/);
  assert.ok(localQuickPrompts({ node: 'unknown_node' }).length >= 2, '未知节点回落通用兜底');
});

test('猜你想问把节点要点带给模型：拆检三页签/施工合并留证/竣工职责等随节点档案下发', async () => {
  const AI = { enabled: true, baseUrl: 'http://ai.test/v1', apiKey: 'k', model: 'm', timeoutMs: 5000 };
  let received = null;
  await suggestQuickPrompts({ storeId: 's1' }, { node: 'teardown', page: { node: 'teardown', summary: '拆检记录 0/1' } }, {
    config: AI,
    requestModel: async ({ messages }) => {
      received = messages;
      return { content: '{"items":[{"label":"拆检结果怎么写","prompt":"拆检看到异常怎么写结论"},{"label":"报告还差啥","prompt":"发布拆检报告还差什么"}]}' };
    }
  });
  assert.ok(received && received[1].content.includes('当前环节：拆检'));
  assert.ok(received[1].content.includes('拆检页分「授权 / 拆检 / 报告」三页签'), '节点要点应进入猜你想问 prompt');
});

test('前端对话壳已去节点业务化：不再硬编码其他节点快捷问题/诊断步骤标签/预检专属文案', () => {
  const component = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.js'), 'utf8');
  const wxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  ['OTHER_NODE_PROMPTS', '拟报价草稿', '写拆检费说明', '写施工说明', '写交车叮嘱', 'DIAGNOSIS_STEP_LABELS', 'LOCAL_PART_WORDS'].forEach((token) => {
    assert.equal(component.includes(token), false, `对话壳不应再包含节点业务内容：${token}`);
  });
  assert.equal(wxml.includes('能帮你分析故障原因'), false, '空状态提示不应写死预检业务说明');
  assert.match(component, /agentQuickPrompts/, '快捷问题统一从后端节点档案生成接口获取');
});
