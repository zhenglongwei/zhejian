const test = require('node:test');
const assert = require('node:assert/strict');
const { agentRunSchema } = require('../src/schemas/agent');
const { applyPageChecklistToPrecheckState } = require('../src/services/agent/precheck-capability');
const { runToolLoop } = require('../src/services/agent/runtime');
const { defineTool } = require('../src/services/agent/registry');

test('AI 对话请求 schema 原样透传页面全部字段（预检清单、摘要等）', () => {
  const detail = '刹车油液位与状态（刹车油壶）：正常\n外部灯光（远近光/转向/刹车/倒车）与喇叭（灯光与喇叭）：异常';
  const parsed = agentRunSchema.parse({
    orderId: 'o_12345678-1234-1234-1234-123456789012',
    node: 'precheck',
    text: '现在预检做完了吗？',
    page: {
      node: 'precheck',
      summary: '必检进度：8/8',
      fields: {
        demand: '检查漏油',
        '页面检查清单全部项目当前值': detail,
        '举升状态': '已举升',
        '里程': 32680
      }
    }
  });
  assert.equal(parsed.page.fields['页面检查清单全部项目当前值'], detail);
  assert.equal(parsed.page.fields['举升状态'], '已举升');
  assert.equal(parsed.page.fields['里程'], 32680);
  assert.equal(parsed.page.fields.demand, '检查漏油');
});

test('read_precheck_state 页面清单覆盖：全部必检已勾选时不再报服务端旧缺口', () => {
  const state = {
    precheckCompleted: false,
    liftDone: false,
    recordedCount: 0,
    groups: [{
      items: [
        { name: '刹车油液位与状态', level: 'required', result: '' },
        { name: '气门室盖及正时罩渗油目视', level: 'required', result: '' },
        { name: '机油液位与品质', level: 'optional', result: '' },
        { name: '发动机渗油', level: 'required', result: 'abnormal' }
      ]
    }],
    custom: [],
    requiredLeft: ['刹车油液位与状态', '气门室盖及正时罩渗油目视'],
    gaps: [{ text: '未举升', blocking: true }],
    unchecked: []
  };
  const page = {
    fields: {
      '举升状态': '已举升',
      '页面检查清单全部项目当前值': [
        '刹车油液位与状态（刹车油壶）：正常',
        '气门室盖及正时罩渗油目视（发动机上部）：正常',
        '机油液位与品质（机油尺）：未记录',
        '发动机渗油（油底壳）：异常，处理：现在处理，说明：底盘有油渍'
      ].join('\n')
    }
  };
  applyPageChecklistToPrecheckState(state, page);
  assert.deepEqual(state.requiredLeft, []);
  assert.equal(state.liftDone, true);
  assert.equal(state.currentChecklistFromPage, true);
  assert.equal(state.groups[0].items[0].result, 'normal');
  assert.equal(state.groups[0].items[1].result, 'normal');
  assert.equal(state.groups[0].items[3].result, 'abnormal');
  assert.equal(state.groups[0].items[3].handling, 'now');
  assert.equal(state.gaps.length, 0);
  assert.equal(state.unchecked.length, 1);
});

test('状态核对问题下描述“已记录为异常/已绑定照片”不被假写入守卫拦成答非所问', async () => {
  const readTool = defineTool({
    name: 'read_teardown_state',
    title: '查看拆检状态',
    node: 'teardown',
    readOnly: true,
    description: '读',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ ok: true, data: { recorded: 1 } })
  });
  const answer = '只是查看，没有改动。授权：发动机已授权；结果：已记录为异常，已绑定照片；报告尚未发布。';
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '帮我核对一下现在拆检授权、结果记录和报告状态，下一步做什么？' }],
    tools: [readTool],
    ctx: { node: 'teardown', userText: '帮我核对一下现在拆检授权、结果记录和报告状态，下一步做什么？' },
    callModel: async () => ({ content: answer, toolCalls: [] })
  });
  assert.equal(result.reply, answer);
  assert.equal(result.reply.includes('刚才那次回复只是文字说明'), false);
});