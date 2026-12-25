const test = require('node:test');
const assert = require('node:assert/strict');
const { suggestQuickPrompts, localQuickPrompts, parseQuickPrompts } = require('../src/services/agent/quick-prompts-service');

const AUTH = { storeId: 's1', employeeId: 'e1' };
const AI = { enabled: true, baseUrl: 'http://ai.test/v1', apiKey: 'k', model: 'm', timeoutMs: 5000 };

test('猜你想问：首次打开把页面真实状态（诉求、异常、进度、焦点项）带给模型生成，label 清洗书名号与省略号', async () => {
  let received = null;
  const out = await suggestQuickPrompts(AUTH, {
    node: 'precheck',
    page: { node: 'precheck', focusItem: '机油压力检查', summary: '必检进度：2/13；异常 1 项：机油液位', demand: '怠速抖动' }
  }, {
    config: AI,
    requestModel: async ({ messages }) => {
      received = messages;
      return {
        content: '```json\n{"items":[{"label":"「怠速抖」怎么问诊","prompt":"怠速抖动怎么问清车主什么条件最明显"},{"label":"机油压力怎么测","prompt":"机油压力在店里怎么测正常值多少"}]}\n```'
      };
    }
  });
  assert.equal(out.source, 'ai');
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].label, '怠速抖怎么问诊');
  assert.equal(out.items[1].label, '机油压力怎么测');
  const userPrompt = received[1].content;
  assert.ok(userPrompt.includes('怠速抖动'), 'user prompt 带车主诉求');
  assert.ok(userPrompt.includes('必检进度：2/13'), 'user prompt 带预检进度');
  assert.ok(userPrompt.includes('机油压力检查'), 'user prompt 带当前关注检查项');
  assert.ok(userPrompt.includes('暂无对话'), '首轮明确告诉模型还没有对话');
});

test('猜你想问：多轮问答后把最近对话传给模型重新猜下一步，不重复固定模板', async () => {
  let received = null;
  const messages = [
    { role: 'user', text: '怠速抖动怎么查' },
    { role: 'ai', text: '可能是火花塞老化或机油压力偏低。建议先测机油压力（正常约 3 公斤），不用拆件。' }
  ];
  const out = await suggestQuickPrompts(AUTH, { node: 'precheck', messages, hasPendingConfirm: false }, {
    config: AI,
    requestModel: async ({ messages: reqMsgs }) => {
      received = reqMsgs;
      return { content: '{"items":[{"label":"机油压力怎么测","prompt":"机油压力表怎么接、着车测多少算正常"},{"label":"不拆件能排除吗","prompt":"不拆发动机怎么先排除机油压力问题"},{"label":"火花塞怎么看老化","prompt":"火花塞拆下来怎么看是不是老化"}]}' };
    }
  });
  assert.equal(out.source, 'ai');
  assert.equal(out.items[0].label, '机油压力怎么测');
  assert.ok(received[1].content.includes('机油压力（正常约 3 公斤）'), '把上一轮 AI 的具体回复内容传给模型猜追问');
});

test('猜你想问：模型不可用/超时/返回乱码时本地动态兜底，紧扣诉求或最近对话关键词', async () => {
  const first = await suggestQuickPrompts(AUTH, {
    node: 'precheck',
    page: { demand: '刹车异响', focusItem: '刹车片厚度检查', summary: '必检进度：1/13' }
  }, {
    config: AI,
    requestModel: async () => ({ content: '我没办法帮你生成' })
  });
  assert.equal(first.source, 'fallback');
  assert.equal(first.items.length, 4);
  assert.ok(first.items.some((it) => it.prompt.includes('刹车异响')), '首轮兜底紧扣当前工单诉求');

  const afterReply = await suggestQuickPrompts(AUTH, {
    node: 'precheck',
    messages: [
      { role: 'user', text: '怠速抖动可能啥原因' },
      { role: 'ai', text: '可能是火花塞间隙过大或喷油嘴雾化不良，另外机油压力低也要排查，拆开发动机前先用压力表测油压。' }
    ]
  }, {
    config: AI,
    requestModel: async () => { throw new Error('network down'); }
  });
  assert.equal(afterReply.source, 'fallback');
  assert.equal(afterReply.items.length, 4);
  assert.ok(afterReply.items.some((it) => it.prompt.includes('火花塞') || it.prompt.includes('机油压力') || it.prompt.includes('喷油嘴')), '对话后兜底围绕刚聊的部位生成，不是固定模板');

  // AI 未配置时也走本地兜底
  const noAi = await suggestQuickPrompts(AUTH, { node: 'precheck', page: { demand: '跑偏' } }, { config: { enabled: false } });
  assert.equal(noAi.source, 'fallback');
  assert.ok(noAi.items.length >= 3);
});

test('猜你想问解析器兼容裸数组、Markdown 代码块，过滤过短项与重复项', () => {
  assert.equal(parseQuickPrompts('').length, 0);
  const arr = parseQuickPrompts('[{"label":"球头间隙怎么测","prompt":"摆臂球头间隙怎么用撬杠测"},{"label":"球头间隙怎么测","prompt":"重复的label"},{"label":"短","prompt":"嗯"}]');
  assert.equal(arr.length, 1);
  assert.equal(arr[0].label, '球头间隙怎么测');
  const fromLocal = localQuickPrompts({ node: 'precheck', focusItem: '查发动机机脚胶…', demand: '怠速抖动' });
  assert.ok(fromLocal.every((it) => !/[「」…]/.test(it.label)), '本地 label 不带书名号省略号');
});