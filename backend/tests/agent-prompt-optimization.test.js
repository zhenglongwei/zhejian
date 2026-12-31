// 商家端悬浮 AI 助手优化回归：运行时假写入守卫漏洞、参数口径单一来源、按节点工具目录与 prompt 分层、预检状态投影。
const test = require('node:test');
const assert = require('node:assert/strict');

const { defineTool, selectToolsForNode, toProviderTools } = require('../src/services/agent/registry');
const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
const { runToolLoop } = require('../src/services/agent/runtime');
const { buildSystemPrompt } = require('../src/services/agent/prompt');

function makeConfirmTool(name, node, extra = {}) {
  return defineTool(Object.assign({
    name,
    title: name,
    node: node || 'precheck',
    description: name,
    requiresConfirmation: true,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ ok: true, receipt: `${name} 已执行` })
  }, extra));
}

function confirmCtx(eventsLog) {
  return {
    node: 'precheck',
    createConfirmation: async (tool) => ({ token: `tok_${tool.name}_${Date.now()}`, preview: tool.title }),
    authorizeTool: () => ''
  };
}

test('守卫漏洞 1：最后一步触发假写入重试也补足预算，重试仍假声明时返回诚实兜底而非原假声明', async () => {
  let calls = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '把刹车片记为正常' }],
    tools: [makeConfirmTool('write_item', 'precheck', { requiresConfirmation: false })],
    maxSteps: 1,
    ctx: confirmCtx(),
    callModel: async () => {
      calls += 1;
      return { content: '已经记录好了。', toolCalls: [] };
    }
  });
  assert.equal(calls, 2, 'maxSteps=1 时假写入守卫仍应争取到一次真实模型重试');
  assert.equal(result.events.length, 0);
  assert.equal(result.stopped, 'final');
  assert.equal(result.reply.includes('已经记录好了'), false, '绝不把未兑现的写入声明原样返回给店员');
  assert.match(result.reply, /没有执行写入|没有改动/);
});

test('守卫漏洞 2：生成待确认卡后谎称已执行会被拦，如实说明确认卡待确认后放行', async () => {
  let calls = 0;
  const seenMessages = [];
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '帮我完成预检' }],
    tools: [makeConfirmTool('complete_precheck', 'precheck')],
    ctx: confirmCtx(),
    callModel: async ({ messages }) => {
      calls += 1;
      seenMessages.push(messages.slice());
      if (calls === 1) {
        return { content: '', toolCalls: [{ id: 'c1', function: { name: 'complete_precheck', arguments: '{}' } }] };
      }
      if (calls === 2) return { content: '已完成预检，可以报价了。', toolCalls: [] };
      return { content: '完成预检的确认卡已生成，你点确认后才会正式完成预检。', toolCalls: [] };
    }
  });
  assert.equal(calls, 3, '出确认卡却说已完成预检，应触发一次纠正重试');
  assert.equal(result.reply, '完成预检的确认卡已生成，你点确认后才会正式完成预检。');
  assert.equal(result.confirmations.length, 1);
  assert.ok(seenMessages[2].some((m) => m.role === 'user' && /尚未真正执行完成/.test(m.content)));
});

test('部分真实写入 + 另一工具待确认卡：不会因为前面写过别的就放行后面的假完成声明', async () => {
  let calls = 0;
  const tools = [
    defineTool({
      name: 'update_intake',
      title: '记诉求',
      node: 'precheck',
      description: '记诉求',
      parameters: { type: 'object', properties: { demand: { type: 'string' } }, required: ['demand'] },
      execute: async () => ({ ok: true, receipt: '已写入诉求：刹车异响' })
    }),
    makeConfirmTool('complete_precheck', 'precheck')
  ];
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '记诉求并完成预检' }],
    tools,
    ctx: confirmCtx(),
    callModel: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'w1', function: { name: 'update_intake', arguments: JSON.stringify({ demand: '刹车异响' }) } },
            { id: 'c1', function: { name: 'complete_precheck', arguments: '{}' } }
          ]
        };
      }
      if (calls === 2) return { content: '诉求已写入，已完成预检。', toolCalls: [] };
      return { content: '诉求已记好；预检还需要你在确认卡上点确认才会生效。', toolCalls: [] };
    }
  });
  assert.equal(calls, 3, '前面有过任意一次成功写入不能豁免后续“已完成预检”假声明');
  assert.equal(result.reply, '诉求已记好；预检还需要你在确认卡上点确认才会生效。');
});

test('低误报校验：基于状态直接说“预检已完成”以及有诊断依据的“已生成诊断分析”不误触发重试', async () => {
  let stateCalls = 0;
  const stateResult = await runToolLoop({
    messages: [{ role: 'user', content: '现在能报价吗' }],
    tools: [],
    ctx: confirmCtx(),
    callModel: async () => {
      stateCalls += 1;
      return { content: '预检已完成，现在可以报价了。', toolCalls: [] };
    }
  });
  assert.equal(stateCalls, 1, '“预检已完成”属于状态陈述，不应当作假写入');
  assert.equal(stateResult.reply, '预检已完成，现在可以报价了。');

  let diagCalls = 0;
  const diagTool = defineTool({
    name: 'diagnose_precheck',
    title: '诊断',
    node: 'precheck',
    readOnly: true,
    description: '诊断',
    execute: async () => ({ ok: true, data: { diagnosis: { symptomSummary: '异响' } } })
  });
  const diagResult = await runToolLoop({
    messages: [{ role: 'user', content: '帮我分析异响' }],
    tools: [diagTool],
    ctx: confirmCtx(),
    callModel: async () => {
      diagCalls += 1;
      if (diagCalls === 1) {
        return { content: '', toolCalls: [{ id: 'd1', function: { name: 'diagnose_precheck', arguments: '{}' } }] };
      }
      return { content: '已生成诊断分析，先看这张诊断卡。', toolCalls: [] };
    }
  });
  assert.equal(diagCalls, 2, '诊断工具是只读工具，成功生成诊断卡后正文说“已生成诊断分析”不应被拦');
  assert.equal(diagResult.reply, '已生成诊断分析，先看这张诊断卡。');
});

test('可见工具目录只收窄模型看到的工具，跨节点执行与 RBAC 权限仍走完整注册表', async () => {
  const tools = [
    defineTool({ name: 'update_precheck_item', title: '记预检', node: 'precheck', description: '记预检', execute: async () => ({ ok: true, receipt: '预检已记' }) }),
    defineTool({ name: 'add_quote_lines', title: '加报价', node: 'quote', permission: 'quote.write', description: '加报价', execute: async () => ({ ok: true, receipt: '报价已加' }) }),
    defineTool({ name: 'read_quote_state', title: '读报价', node: 'quote', readOnly: true, description: '读报价', execute: async () => ({ ok: true, data: {} }) }),
    defineTool({ name: 'diagnose_precheck', title: '诊断', node: 'precheck', readOnly: true, description: '诊断', execute: async () => ({ ok: true, data: {} }) })
  ];
  const advertised = selectToolsForNode(tools, 'precheck').map((t) => t.name);
  assert.ok(advertised.includes('update_precheck_item'));
  assert.ok(advertised.includes('read_quote_state'), '跨节点只读桥接保留');
  assert.equal(advertised.includes('add_quote_lines'), false, '其他节点写工具默认不占模型工具目录');
  assert.equal(selectToolsForNode(tools, 'quote').some((t) => t.name === 'diagnose_precheck'), false, '非预检节点不透出预检诊断卡工具');

  let receivedToolNames = null;
  let turn = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '顺便加一条报价' }],
    tools,
    advertisedTools: selectToolsForNode(tools, 'precheck'),
    ctx: { node: 'precheck', authorizeTool: () => '' },
    callModel: async ({ tools: modelTools }) => {
      turn += 1;
      receivedToolNames = modelTools.map((t) => t.name);
      if (turn === 1) return { content: '', toolCalls: [{ id: 'q1', function: { name: 'add_quote_lines', arguments: '{}' } }] };
      return { content: '已加报价行。', toolCalls: [] };
    }
  });
  assert.deepEqual(receivedToolNames, tools.filter((t) => advertised.includes(t.name)).map((t) => t.name));
  assert.equal(result.events[0].ok, true, '模型若明确调用注册表内跨节点工具，仍正常执行');
  assert.equal(result.events[0].receipt, '报价已加');

  // 权限拒绝时跨节点调用同样被拦
  const deniedResult = await runToolLoop({
    messages: [{ role: 'user', content: '加报价' }],
    tools,
    advertisedTools: selectToolsForNode(tools, 'precheck'),
    ctx: { node: 'precheck', authorizeTool: () => '当前账号无报价修改权限' },
    callModel: async () => ({ content: '', toolCalls: [{ id: 'q1', function: { name: 'add_quote_lines', arguments: '{}' } }] }),
    maxSteps: 1
  });
  assert.equal(deniedResult.events[0].ok, false);
  assert.match(deniedResult.events[0].error, /无报价修改权限/);
});

test('真实 42 工具目录：各节点可见工具与分层 prompt 固定开销显著下降且保留关键业务桥接', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: { storeId: 's1', roles: ['owner'] }, services: {} });
  const fullToolChars = JSON.stringify(toProviderTools(tools)).length;
  assert.equal(tools.length, 42);

  const expectedBridge = {
    precheck: ['update_precheck_item', 'diagnose_precheck', 'add_precheck_suggestions', 'read_quote_state'],
    quote: ['set_detection_fee', 'issue_quote', 'update_teardown_items', 'read_quote_state'],
    work: ['save_work_evidence', 'add_quote_lines', 'update_quote_line', 'read_quote_state'],
    teardown: ['update_teardown_items', 'create_teardown_authorization'],
    quality: ['quality_check'],
    completion: ['save_completion'],
    settlement: ['settle_order'],
    delivery: ['handover_order'],
    case: ['edit_case', 'publish_case']
  };
  for (const [node, names] of Object.entries(expectedBridge)) {
    const visible = selectToolsForNode(tools, node);
    const visibleNames = visible.map((t) => t.name);
    for (const name of names) assert.ok(visibleNames.includes(name), `${node} 应透出工具 ${name}`);
    if (node !== 'precheck') assert.equal(visibleNames.includes('diagnose_precheck'), false);

    const prompt = buildSystemPrompt({ node, page: { node }, summary: { plate: '浙A12345', demand: '刹车异响', workflowLabel: node } });
    const totalFixed = prompt.length + JSON.stringify(toProviderTools(visible)).length;
    assert.ok(totalFixed < fullToolChars * 0.6, `${node} 固定开销应比原全量工具+旧 prompt（约 44k）下降 40% 以上，实测 ${totalFixed}`);
  }
});

test('参数口径一致：加查建议条数只在 schema 定义，prompt 与运行时催办不再写 5/4 等冲突数字', async () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: { storeId: 's1', roles: ['owner'] }, services: {} });
  const suggestTool = tools.find((t) => t.name === 'add_precheck_suggestions');
  assert.equal(suggestTool.parameters.properties.checks.maxItems, 6);
  assert.match(suggestTool.parameters.properties.checks.description, /1 到 6 项/);

  const precheckPrompt = buildSystemPrompt({ node: 'precheck', page: { node: 'precheck' }, summary: { demand: '异响' } });
  assert.doesNotMatch(precheckPrompt, /1 到 [45] 项/);
  assert.match(precheckPrompt, /ask_owner[\s\S]*lift[\s\S]*instrument/, '诊断步骤顺序说明补上 lift');

  let turn = 0;
  let retryPromptText = '';
  await runToolLoop({
    messages: [{ role: 'user', content: '加查' }],
    tools: [
      makeConfirmTool('add_precheck_suggestions', 'precheck', { requiresConfirmation: false, parameters: { type: 'object', properties: { checks: { type: 'array' } }, required: ['checks'] } })
    ],
    ctx: { node: 'precheck' },
    callModel: async ({ messages }) => {
      turn += 1;
      if (turn === 1) return { content: '你可以点击「采用并加入清单」。', toolCalls: [] };
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      retryPromptText = lastUser ? lastUser.content : '';
      return { content: '好的。', toolCalls: [] };
    }
  });
  assert.ok(retryPromptText, '运行时应发出建议卡催补提示');
  assert.doesNotMatch(retryPromptText, /1 到 [45] 项/);
});

test('预检状态摘要投影：必检全名不截断、异常带结论与说明、自定义项不重复、非拆检引用给出真实检查 ID', () => {
  const precheck = {
    precheckCompleted: false,
    liftDone: false,
    recordedCount: 3,
    requiredLeft: ['项1', '项2', '项3', '项4', '项5', '项6', '项7全名'],
    groups: [{
      items: [
        { key: 'i1', name: '刹车片厚度', result: 'abnormal', handling: 'now', bodyPart: '左前', note: '剩 2mm' },
        { key: 'c1', name: '自定义轮胎检查', result: 'abnormal', handling: 'suggest', note: '胎压偏低' }
      ]
    }],
    custom: [{ key: 'c1', name: '自定义轮胎检查', result: 'abnormal', handling: 'suggest', note: '胎压偏低' }],
    gaps: [{ kind: 'required', blocking: true, text: '必检未完成' }]
  };
  const prompt = buildSystemPrompt({
    node: 'precheck',
    page: { node: 'precheck' },
    summary: { plate: '浙A12345', demand: '刹车异响', workflowLabel: '预检中' },
    precheck,
    inspectionRefs: [{ id: 'chk_real_1', name: '左前刹车片厚度', result: 'abnormal' }]
  });
  assert.match(prompt, /项7全名/, '超过 6 个必检未完成项也必须给出全名，不再截断为“等 N 项”');
  assert.equal(prompt.includes('等 7 项'), false);
  assert.match(prompt, /刹车片厚度.*左前.*现在处理.*剩 2mm/);
  assert.equal(prompt.split('自定义轮胎检查').length - 1, 1, '自定义项在分组和 custom 中只出现一次');
  assert.match(prompt, /chk_real_1/);
  assert.match(prompt, /inspectionItemId/);
});

test('prompt 分层隔离与确认口径一致：节点之间不混读大段规则，交车代录与核心确认规则不再打架', () => {
  const base = { summary: { plate: '浙A12345', demand: '异响', workflowLabel: '流程中' } };
  const precheckPrompt = buildSystemPrompt(Object.assign({}, base, { node: 'precheck', page: { node: 'precheck' } }));
  const quotePrompt = buildSystemPrompt(Object.assign({}, base, { node: 'quote', page: { node: 'quote' } }));
  const completionPrompt = buildSystemPrompt(Object.assign({}, base, { node: 'completion', page: { node: 'completion' } }));
  const deliveryPrompt = buildSystemPrompt(Object.assign({}, base, { node: 'delivery', page: { node: 'delivery' } }));

  assert.doesNotMatch(precheckPrompt, /报价提醒（站在车主端中立 AI 的角度）|施工说明必填|竣工出厂合格证/);
  assert.doesNotMatch(quotePrompt, /施工说明必填|竣工出厂合格证|必须先排除合理不拆检选项并传 nonTeardownBasis/);
  assert.match(completionPrompt, /竣工出厂合格证/);
  assert.equal(precheckPrompt.includes('必须先调 read_order 和 read_precheck_state'), false, '诊断不再被强制先串行读两次');
  assert.equal(precheckPrompt.includes('车主确认只走车主链接'), false, '移除与代录例外冲突的绝对句式');
  assert.match(deliveryPrompt, /ownerConfirmed=true/);
});

test('页面当前清单优先于服务端落库快照：页面已勾完但服务端还没保存时，不得照抄服务端未完成名单', () => {
  const prompt = buildSystemPrompt({
    node: 'precheck',
    page: {
      node: 'precheck',
      summary: '预检模式：快速；举升：已举升；必检进度：23/23；异常 1 项：启动瞬间异响路试复现（建议处理）；未完成：无',
      fields: { '页面检查清单全部项目当前值': '刹车油液位与状态：正常；启动瞬间异响路试复现：异常' }
    },
    summary: { plate: '浙A·TEST10', demand: '底盘启动时有异响', workflowLabel: '预检中' },
    precheck: {
      precheckCompleted: false,
      liftDone: false,
      recordedCount: 0,
      requiredLeft: ['刹车油液位与状态', '外部灯光与喇叭'],
      groups: [],
      custom: []
    }
  });
  assert.match(prompt, /「页面当前内容摘要」「页面当前各项信息」就是当前页面正在渲染的实时数据/);
  assert.match(prompt, /它们与页面当前信息冲突时，一律以页面当前信息为准/);
  assert.match(prompt, /服务端已落库预检快照（可能落后于页面未保存草稿/);
  assert.match(prompt, /仅当页面没有提供检查清单时才作为/);
  assert.match(prompt, /以页面为准，绝不能说页面已做的项没记录/);
  assert.equal(prompt.includes('必检未完成（2 项，全名照抄）'), false, '不再要求模型无条件照抄服务端未完成名单');
});

test('状态回答不误伤：只读查询后回答“检测已全部完成/均已记录结果”不被当成假写入', async () => {
  const readTool = defineTool({
    name: 'read_precheck_state',
    title: '查看预检状态',
    node: 'precheck',
    readOnly: true,
    description: '读',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ ok: true, data: { precheckCompleted: true, requiredLeft: [] } })
  });
  let calls = 0;
  const answer = '现在检测已经齐全了，所有项目均已记录结果，预检已完成，可以进入报价。';
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '你看看检测齐全没有' }],
    tools: [readTool],
    callModel: async () => {
      calls += 1;
      if (calls === 1) return { content: '', toolCalls: [{ id: 'r1', function: { name: 'read_precheck_state', arguments: '{}' } }] };
      return { content: answer, toolCalls: [] };
    }
  });
  assert.equal(calls, 2, '只读查询后的状态回答不应触发假写入重试');
  assert.equal(result.reply, answer);
  assert.equal(result.stopped, 'final');
});

test('假写入守卫保留动作性写入拦截：没有工具调用却称“已帮你记好/已写入/已发起”仍会被要求重试', async () => {
  for (const content of ['已经记录好了。', '我已经帮你把这项记为正常了。', '已为拆检发起授权，等待车主确认。']) {
    let calls = 0;
    const result = await runToolLoop({
      messages: [{ role: 'user', content: '处理一下' }],
      tools: [makeConfirmTool('write_item', 'precheck', { requiresConfirmation: false })],
      callModel: async () => {
        calls += 1;
        return { content, toolCalls: [] };
      }
    });
    assert.equal(calls, 2, `应触发一次重试：${content}`);
    assert.match(result.reply, /没有执行写入|没有改动|实际已完成/);
    assert.equal(result.reply.includes(content), false);
  }
});
