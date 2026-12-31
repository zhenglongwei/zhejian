const test = require('node:test');
const assert = require('node:assert/strict');

const { defineTool, validateArguments, toProviderTools } = require('../src/services/agent/registry');
const { runToolLoop, publicActions } = require('../src/services/agent/runtime');
const { requestAgentModel } = require('../src/services/agent/model');
const { signConfirmation, verifyConfirmation, signUndo, verifyUndo } = require('../src/services/agent/confirmation');
const precheck = require('../src/services/agent/precheck-capability');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { runAgent, confirmAgentTool, undoAgentAction, NOTICE_QUOTA_EXHAUSTED } = require('../src/services/agent/agent-service');

const STORE = 's1';
const AUTH = { storeId: STORE, employeeId: 'u1', actorName: '测试员工', roles: ['owner'] };

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1',
    storeId: STORE,
    plateNumber: '浙A12345',
    ownerName: '张三',
    ownerPhone: '13800000000',
    ownerRequest: '刹车异响',
    intakeMileage: 52000,
    fuelLevel: '半箱',
    belongings: '无贵重物品',
    symptomCondition: '低速刹车时响',
    precheckMode: 'quick',
    liftDone: false,
    precheckCompletedAt: null,
    inspectState: 'doing',
    intakeLocked: false,
    deliveredAt: null,
    cancelledAt: null,
    quotes: [],
    repairWorks: [],
    inspectionItems: [],
    photos: [],
    diagnosticAuthorizations: [],
    teardownItems: [],
    precheckReports: [],
    teardownReports: [],
    cases: [],
    settlement: null,
    vehicle: { brand: '大众', model: '朗逸' }
  }, overrides);
}

function fakeServices(initialOrder) {
  const state = { order: initialOrder || baseOrder() };
  const calls = { updateInspection: [], updateIntake: [], loadOrder: 0 };
  return {
    state,
    calls,
    services: {
      roadTestRequired: () => false,
      orderService: {
        loadOrder: async () => {
          calls.loadOrder += 1;
          return state.order;
        },
        updateInspection: async (orderId, payload) => {
          calls.updateInspection.push({ orderId, payload });
          return state.order;
        },
        updateIntake: async (orderId, payload) => {
          calls.updateIntake.push({ orderId, payload });
          return state.order;
        }
      }
    }
  };
}

function statefulServices(initialOrder) {
  const state = { order: initialOrder || baseOrder() };
  const calls = { updateInspection: [], updateIntake: [] };
  let nextId = 1;
  const services = {
    roadTestRequired: () => false,
    orderService: {
      loadOrder: async () => state.order,
      updateInspection: async (orderId, payload) => {
        calls.updateInspection.push({ orderId, payload });
        const next = JSON.parse(JSON.stringify(state.order));
        if (payload.liftDone !== undefined) next.liftDone = !!payload.liftDone;
        if (Array.isArray(payload.items)) {
          next.inspectionItems = payload.items.map((raw, index) => {
            const item = Object.assign({}, raw);
            if (!item.id) item.id = `new_${nextId++}`;
            item.sortOrder = index;
            return item;
          });
        }
        if (Array.isArray(payload.photos)) {
          next.photos = payload.photos.map((photo) => Object.assign({}, photo));
        }
        state.order = next;
        return next;
      },
      updateIntake: async (orderId, payload) => {
        calls.updateIntake.push({ orderId, payload });
        const next = JSON.parse(JSON.stringify(state.order));
        const map = {
          plate: 'plateNumber',
          ownerName: 'ownerName',
          ownerPhone: 'ownerPhone',
          demand: 'ownerRequest',
          mileage: 'intakeMileage',
          fuelLevel: 'fuelLevel',
          belongings: 'belongings',
          symptomCondition: 'symptomCondition'
        };
        Object.keys(map).forEach((key) => {
          if (payload[key] === undefined) return;
          if (key === 'mileage') {
            const digits = String(payload[key]).replace(/[^0-9]/g, '');
            if (digits) next[map[key]] = Number(digits);
            return;
          }
          next[map[key]] = String(payload[key]);
        });
        const vehicleFields = ['brand', 'model', 'modelYear', 'vin', 'engineModel', 'chassisCode', 'displacement', 'gearbox'];
        vehicleFields.forEach((key) => {
          if (payload[key] === undefined) return;
          next.vehicle = Object.assign({}, next.vehicle || {}, { [key]: String(payload[key]) });
        });
        state.order = next;
        return next;
      }
    }
  };
  return { state, calls, services };
}

test('工具注册表校验必填、枚举与多余参数', () => {
  const tool = defineTool({
    name: 'demo_tool',
    title: '演示',
    description: '演示工具',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 10 },
        mode: { type: 'string', enum: ['a', 'b'] },
        flag: { type: 'boolean' }
      },
      required: ['name'],
      additionalProperties: false
    },
    execute: async () => ({ ok: true })
  });
  assert.equal(validateArguments(tool, { name: 'x', mode: 'a' }), '');
  assert.match(validateArguments(tool, {}), /缺少必填参数 name/);
  assert.match(validateArguments(tool, { name: 'x', mode: 'c' }), /mode 只能是 a\/b/);
  assert.match(validateArguments(tool, { name: 'x', extra: 1 }), /不支持的参数 extra；可用参数：name、mode、flag/);
  assert.equal(toProviderTools([tool])[0].function.name, 'demo_tool');
});

test('对话内核多步执行、回执与错误回传', async () => {
  const writes = [];
  const tools = [
    defineTool({
      name: 'read_thing',
      title: '读一下',
      readOnly: true,
      description: '读',
      execute: async () => ({ ok: true, data: { value: 3 } })
    }),
    defineTool({
      name: 'write_thing',
      title: '写一下',
      description: '写',
      parameters: {
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
        additionalProperties: false
      },
      execute: async (args) => {
        writes.push(args.value);
        return { ok: true, receipt: `已写入 ${args.value}`, cues: [{ type: 'fill', value: args.value }] };
      }
    })
  ];
  const seen = [];
  let turn = 0;
  const callModel = async ({ messages, tools: exposed }) => {
    seen.push({ messages: messages.slice(), exposed: exposed.map((item) => item.name) });
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [
          { id: 'c1', function: { name: 'read_thing', arguments: '{}' } },
          { id: 'c2', function: { name: 'write_thing', arguments: JSON.stringify({ value: 7 }) } },
          { id: 'c3', function: { name: 'write_thing', arguments: '{"value":"bad"}' } },
          { id: 'c4', function: { name: 'missing_tool', arguments: '{}' } }
        ]
      };
    }
    return { content: '都办好了。', toolCalls: [] };
  };
  const result = await runToolLoop({
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '做两件事' }],
    tools,
    callModel
  });
  assert.equal(result.stopped, 'final');
  assert.equal(result.reply, '都办好了。');
  assert.deepEqual(writes, [7]);
  assert.equal(result.events.length, 4);
  assert.equal(result.events[0].ok, true);
  assert.equal(result.events[1].receipt, '已写入 7');
  assert.equal(result.events[1].cues[0].type, 'fill');
  assert.match(result.events[2].error, /必须是数字/);
  assert.match(result.events[3].error, /没有这个操作/);
  const secondCallMessages = seen[1].messages;
  const toolMessages = secondCallMessages.filter((message) => message.role === 'tool');
  assert.equal(toolMessages.length, 4);
  assert.match(toolMessages[0].content, /"value":3/);
  assert.deepEqual(seen[0].exposed, ['read_thing', 'write_thing']);
});

test('对话内核达到步数上限会停止并保留回执', async () => {
  const tools = [defineTool({
    name: 'step_tool',
    title: '一步步来',
    description: '演示',
    execute: async () => ({ ok: true, receipt: '到一步' })
  })];
  let calls = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '一直做' }],
    tools,
    maxSteps: 2,
    callModel: async () => {
      calls += 1;
      return { content: '', toolCalls: [{ id: `c${calls}`, function: { name: 'step_tool', arguments: '{}' } }] };
    }
  });
  assert.equal(result.stopped, 'max_steps');
  assert.equal(calls, 2);
  assert.equal(result.events.length, 2);
  assert.ok(result.events.every((event) => event.receipt === '到一步'));
});

test('模型只回复文字声称已完成改动时，内核要求实际调用工具', async () => {
  const writes = [];
  let calls = 0;
  const tools = [defineTool({
    name: 'write_note',
    title: '记录事项',
    description: '写一条记录',
    parameters: {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
      additionalProperties: false
    },
    execute: async (args) => {
      writes.push(args.note);
      return { ok: true, receipt: `已写入：${args.note}` };
    }
  })];
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '把刹车片记为异常' }],
    tools,
    callModel: async ({ messages }) => {
      calls += 1;
      if (calls === 1) return { content: '已将刹车片记为异常。', toolCalls: [] };
      if (calls === 2) {
        assert.ok(messages.some((message) => message.role === 'user' && /没有任何工具调用/.test(message.content)));
        return {
          content: '',
          toolCalls: [{ id: 'c1', function: { name: 'write_note', arguments: JSON.stringify({ note: '刹车片异常' }) } }]
        };
      }
      return { content: '已把刹车片记为异常。', toolCalls: [] };
    }
  });
  assert.equal(calls, 3);
  assert.deepEqual(writes, ['刹车片异常']);
  assert.equal(result.events.length, 1);
  assert.equal(result.reply, '已把刹车片记为异常。');
  assert.equal(result.stopped, 'final');
});

test('模型只回复文字声称已完成改动但重试后仍无工具调用时不死循环', async () => {
  let calls = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '记一下' }],
    tools: [defineTool({
      name: 'write_note',
      title: '记录事项',
      description: '写一条记录',
      execute: async () => ({ ok: true })
    })],
    callModel: async () => {
      calls += 1;
      return { content: '已经记录好了。', toolCalls: [] };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.stopped, 'final');
  assert.equal(result.events.length, 0);
});

test('模型只调用只读工具后用长句声称已批量写入时仍要求实际调用写工具', async () => {
  const writes = [];
  let calls = 0;
  const tools = [
    defineTool({
      name: 'read_state',
      title: '查看状态',
      readOnly: true,
      description: '读取当前状态',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true, data: { pending: ['远近光', '转向灯', '刹车灯'] } })
    }),
    defineTool({
      name: 'write_note',
      title: '记录事项',
      readOnly: false,
      description: '写一条记录',
      parameters: {
        type: 'object',
        properties: { note: { type: 'string' } },
        required: ['note'],
        additionalProperties: false
      },
      execute: async (args) => {
        writes.push(args.note);
        return { ok: true, receipt: `已写入：${args.note}` };
      }
    })
  ];
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '把远近光、转向灯、刹车灯记为正常' }],
    tools,
    callModel: async ({ messages }) => {
      calls += 1;
      if (calls === 1) {
        return { content: '', toolCalls: [{ id: 'r1', function: { name: 'read_state', arguments: '{}' } }] };
      }
      if (calls === 2) {
        return { content: '已将「远近光」、「转向灯」、「刹车灯」记录为正常。', toolCalls: [] };
      }
      assert.ok(messages.some((message) => message.role === 'user' && /只读查询不算改动/.test(message.content)), '只读查询后谎称已写入时，重试提示应准确说明只读不算写入');
      if (calls === 3) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', function: { name: 'write_note', arguments: JSON.stringify({ note: '远近光正常' }) } }]
        };
      }
      return { content: '已把远近光记为正常。', toolCalls: [] };
    }
  });
  assert.equal(calls, 4);
  assert.deepEqual(writes, ['远近光正常']);
  assert.equal(result.events.length, 2);
  assert.equal(result.stopped, 'final');
});

test('只读查询后如实说明尚未完成不会误判为已完成改动', async () => {
  let calls = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '现在还剩什么没记' }],
    tools: [defineTool({
      name: 'read_state',
      title: '查看状态',
      readOnly: true,
      description: '读取当前状态',
      execute: async () => ({ ok: true, data: { remaining: 2 } })
    })],
    callModel: async () => {
      calls += 1;
      if (calls === 1) {
        return { content: '', toolCalls: [{ id: 'r1', function: { name: 'read_state', arguments: '{}' } }] };
      }
      return { content: '已经检查过当前状态，还有 2 项未完成。', toolCalls: [] };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.stopped, 'final');
});

test('参数名写错时校验提示可用参数，文字假称已发起也会被要求改成真实调用', async () => {
  let calls = 0;
  const confirmations = [];
  const tool = defineTool({
    name: 'create_auth',
    title: '发起授权',
    description: '发起授权',
    requiresConfirmation: true,
    preview: (args) => `授权 ${args.amount} 元`,
    parameters: {
      type: 'object',
      properties: {
        amount: { type: 'number' },
        channel: { type: 'string', enum: ['pending', 'staff'] }
      },
      required: ['amount'],
      additionalProperties: false
    },
    execute: async () => ({ ok: true })
  });
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '发起 200 元授权' }],
    tools: [tool],
    ctx: {
      createConfirmation: (target, args) => {
        const created = { token: 't1', tool: target.name, args, preview: target.preview(args) };
        confirmations.push(created);
        return created;
      }
    },
    callModel: async ({ messages }) => {
      calls += 1;
      if (calls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'c1', function: { name: 'create_auth', arguments: JSON.stringify({ amount: 200, confirmAuthor: 'pending' }) } }]
        };
      }
      if (calls === 2) {
        const last = messages[messages.length - 1];
        assert.equal(last.role, 'tool');
        assert.match(last.content, /不支持的参数 confirmAuthor；可用参数：amount、channel/);
        return { content: '已为拆检发起授权，等待车主确认。', toolCalls: [] };
      }
      assert.ok(messages.some((message) => message.role === 'user' && /没有任何工具调用/.test(message.content)));
      if (calls === 3) {
        return {
          content: '',
          toolCalls: [{ id: 'c2', function: { name: 'create_auth', arguments: JSON.stringify({ amount: 200, channel: 'pending' }) } }]
        };
      }
      return { content: '已生成授权确认卡，请在界面确认。', toolCalls: [] };
    }
  });
  assert.equal(calls, 4);
  assert.equal(confirmations.length, 1);
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.stopped, 'final');
});

test('需确认工具被内核拦截并生成确认单，不直接执行', async () => {
  let executed = 0;
  const tools = [defineTool({
    name: 'danger_tool',
    title: '危险操作',
    description: '需要确认',
    requiresConfirmation: true,
    preview: () => '确认后才能做',
    execute: async () => {
      executed += 1;
      return { ok: true, receipt: '做了' };
    }
  })];
  let turn = 0;
  const confirmations = [];
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '做吧' }],
    tools,
    ctx: {
      createConfirmation: (tool, args) => {
        const token = `token_${confirmations.length + 1}`;
        confirmations.push({ tool: tool.name, args });
        return { token, preview: tool.preview(args) };
      }
    },
    callModel: async () => {
      turn += 1;
      if (turn === 1) {
        return { content: '', toolCalls: [{ id: 'c1', function: { name: 'danger_tool', arguments: '{}' } }] };
      }
      return { content: '需要你确认一下。', toolCalls: [] };
    }
  });
  assert.equal(executed, 0);
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.confirmations[0].token, 'token_1');
  assert.equal(result.confirmations[0].preview, '确认后才能做');
  assert.equal(result.events[0].pendingConfirmation, true);
  assert.equal(result.events[0].ok, false);
  assert.equal(result.reply, '需要你确认一下。');
});

test('模型适配器读取 tool_calls 并带上工具定义', async () => {
  let sentBody = null;
  const response = await requestAgentModel({
    config: { enabled: true, apiKey: 'k', baseUrl: 'https://model.test/v1', model: 'm1', timeoutMs: 1000 },
    messages: [{ role: 'user', content: '你好' }],
    tools: [{ type: 'function', function: { name: 'read_order', description: '读', parameters: { type: 'object', properties: {} } } }],
    fetchImpl: async (url, init) => {
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_order', arguments: '{}' } }]
            }
          }]
        })
      };
    }
  });
  assert.equal(sentBody.model, 'm1');
  assert.equal(sentBody.tools[0].function.name, 'read_order');
  assert.equal(sentBody.tool_choice, 'auto');
  assert.equal(response.toolCalls[0].function.name, 'read_order');
  assert.equal(response.content, '');
});

test('预检状态盘点：未举升时举升组不计必检缺口，必检项如实列出', async () => {
  const fake = fakeServices();
  const state = await precheck.readPrecheckState('o1', AUTH, fake.services);
  assert.equal(state.liftDone, false);
  assert.equal(state.precheckCompleted, false);
  assert.ok(state.requiredLeft.includes('远近光'));
  assert.ok(!state.requiredLeft.includes('刹车片/刹车盘厚度'));
  assert.equal(state.requiredLeft.length, 12);
  assert.ok(state.groups.some((group) => group.group === 'lift' && group.items.every((item) => item.liftBlocked)));
  assert.ok(state.gaps.some((gap) => gap.kind === 'lift' && !gap.blocking));
  assert.equal(state.canComplete, false);
  assert.ok(Array.isArray(state.unchecked));
});

test('预检记录：清单全名归一到固定项，举升组自动勾选举升，照片选拍不再提示缺口', async () => {
  const fake = fakeServices();
  const result = await precheck.recordPrecheckItem('o1', {
    name: '刹车片',
    result: 'abnormal',
    bodyPart: '左前刹车片',
    note: '剩余约 3mm'
  }, AUTH, fake.services);
  assert.equal(result.ok, true);
  assert.equal(result.data.item.name, '刹车片/刹车盘厚度');
  assert.equal(result.data.item.handling, 'now');
  assert.equal(result.data.autoLifted, true);
  assert.deepEqual(result.data.missing, []);
  assert.match(result.receipt, /已把「刹车片\/刹车盘厚度」记为异常/);
  assert.match(result.receipt, /已勾选举升/);
  assert.ok(result.cues.some((cue) => cue.type === 'toggle' && cue.field === 'liftDone' && cue.value === true));
  assert.ok(result.cues.some((cue) => cue.type === 'focus' && cue.item === '刹车片/刹车盘厚度'));
  assert.equal(fake.calls.updateInspection.length, 1);
  const payload = fake.calls.updateInspection[0].payload;
  assert.equal(payload.liftDone, true);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].name, '刹车片/刹车盘厚度');
  assert.equal(payload.items[0].checklistKey, 'brake_thickness');
  assert.equal(payload.items[0].groupName, '举升底盘');
  assert.equal(payload.items[0].result, 'abnormal');
  assert.equal(payload.items[0].handling, 'now');
  assert.equal(result.undo.liftDone, false);
  assert.equal(result.undo.created, true);
});

test('预检记录：新增选检项口语叫法归入固定项，不生成自定义重复项', async () => {
  const fake = fakeServices();
  const cases = [
    ['空调格脏堵', '空调滤芯', 'cabin_filter'],
    ['前挡玻璃有裂纹', '玻璃裂痕与外观', 'glass_damage'],
    ['左后车窗升不动', '车窗升降与中控锁', 'window_lock'],
    ['充电电压偏低', '发电机充电状态', 'alternator_charge']
  ];
  for (const [inputName, expectedName, expectedKey] of cases) {
    const result = await precheck.recordPrecheckItem('o1', { name: inputName, result: 'normal' }, AUTH, fake.services);
    assert.equal(result.receipt, `已把「${expectedName}」记为正常`);
    const lastItem = fake.calls.updateInspection.at(-1).payload.items.at(-1);
    assert.equal(lastItem.checklistKey, expectedKey);
    assert.equal(lastItem.name, expectedName);
  }
  const custom = await precheck.recordPrecheckItem('o1', { name: '启动机紧固', result: 'normal' }, AUTH, fake.services);
  assert.equal(custom.receipt, '已把「启动机紧固」记为正常', '机械启动机紧固仍作为独立检查发现');
});

test('预检记录：非举升组正常不碰举升，不适用必须写原因', async () => {
  const fake = fakeServices();
  const normal = await precheck.recordPrecheckItem('o1', { name: '远近光', result: 'normal' }, AUTH, fake.services);
  assert.equal(normal.ok, true);
  assert.equal(normal.receipt, '已把「远近光」记为正常');
  const payload = fake.calls.updateInspection[0].payload;
  assert.equal(payload.liftDone, undefined);
  assert.equal(payload.items[0].checklistKey, 'light_low_high');
  await assert.rejects(
    () => precheck.recordPrecheckItem('o1', { name: '远近光', result: 'na' }, AUTH, fake.services),
    /请写明原因/
  );
});

test('取消举升：举升组已下结论回退为未检查，保留手动不适用与非举升项', async () => {
  const order = baseOrder({
    liftDone: true,
    inspectionItems: [
      { id: 'i1', name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', groupName: '举升底盘', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' },
      { id: 'i2', name: '悬挂、球头、摆臂胶套', checklistKey: 'suspension', groupName: '举升底盘', result: 'abnormal', handling: 'now', state: 'fix', disposition: 'quote', bodyPart: '左前', note: '松动' },
      { id: 'i3', name: '排气管', checklistKey: 'exhaust', groupName: '举升底盘', result: 'na', handling: '', state: '', disposition: '', bodyPart: '', note: '锈死拆不下' },
      { id: 'i4', name: '机油液位', checklistKey: 'fluid_oil', groupName: '舱内/机舱', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' }
    ]
  });
  const fake = fakeServices(order);
  const result = await precheck.setLift('o1', false, AUTH, fake.services);
  assert.equal(result.ok, true);
  assert.match(result.receipt, /已取消举升，刹车片\/刹车盘厚度、悬挂、球头、摆臂胶套已改回未检查/);
  assert.ok(result.cues.some((cue) => cue.type === 'uncheck' && cue.items.length === 2));
  const payload = fake.calls.updateInspection[0].payload;
  assert.equal(payload.liftDone, false);
  const byId = new Map(payload.items.map((item) => [item.id, item]));
  assert.equal(byId.get('i1').result, 'unchecked');
  assert.equal(byId.get('i1').handling, '');
  assert.equal(byId.get('i1').note, '');
  assert.equal(byId.get('i2').result, 'unchecked');
  assert.equal(byId.get('i2').bodyPart, '');
  assert.equal(byId.get('i3').result, 'na');
  assert.equal(byId.get('i3').note, '锈死拆不下');
  assert.equal(byId.get('i4').result, 'normal');
  assert.equal(result.undo.liftDone, true);
});

test('接车信息按字段更新，只传改动项', async () => {
  const fake = fakeServices();
  const result = await precheck.updateIntake('o1', { fuelLevel: '满箱', mileage: 52100 }, AUTH, fake.services);
  assert.equal(result.ok, true);
  assert.equal(result.receipt, '已更新接车信息：进店里程、油量/电量');
  assert.deepEqual(fake.calls.updateIntake[0].payload, { draft: true, fuelLevel: '满箱', mileage: '52100' });
  assert.ok(result.cues.some((cue) => cue.type === 'fill'));
});

test('完成预检走同一更新接口并带完成标记', async () => {
  const fake = fakeServices(baseOrder({
    liftDone: false,
    inspectionItems: []
  }));
  const result = await precheck.completePrecheck('o1', AUTH, fake.services);
  assert.equal(result.ok, true);
  assert.equal(result.receipt, '预检完成，可进入报价');
  const payload = fake.calls.updateInspection[0].payload;
  assert.equal(payload.complete, true);
  assert.equal(payload.inspectState, 'done');
  assert.equal(payload.precheckMode, 'quick');
});

test('预检记录返回签名撤回令牌，撤回恢复原结论与举升，后来被改过则拒绝', async () => {
  const order = baseOrder({
    liftDone: false,
    inspectionItems: [
      { id: 'i1', name: '机油液位', checklistKey: 'fluid_oil', groupName: '舱内/机舱', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' }
    ]
  });
  const fake = statefulServices(order);
  const store = fakeDb();
  const recorded = await precheck.recordPrecheckItem('o1', {
    name: '刹车片', result: 'abnormal', handling: 'now', bodyPart: '左前刹车片', note: '剩 3mm'
  }, AUTH, fake.services, { messageId: 'm_pre_1', secret: 'sec' });
  assert.ok(recorded.undo.token);
  const tokenPayload = verifyUndo(recorded.undo.token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(tokenPayload.n, 'precheck');
  assert.equal(tokenPayload.m, 'm_pre_1');
  assert.equal(tokenPayload.p.kind, 'precheck_item');
  assert.equal(fake.state.order.liftDone, true);
  assert.equal(fake.state.order.inspectionItems.length, 2);
  assert.equal(fake.state.order.inspectionItems[1].name, '刹车片/刹车盘厚度');

  const undone = await undoAgentAction(AUTH, { orderId: 'o1', token: recorded.undo.token }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(undone.ok, true);
  assert.match(undone.receipt, /已撤回：记录「刹车片\/刹车盘厚度」/);
  assert.equal(fake.state.order.liftDone, false);
  assert.equal(fake.state.order.inspectionItems.length, 1);
  assert.equal(fake.state.order.inspectionItems[0].name, '机油液位');
  assert.equal(fake.state.order.inspectionItems[0].result, 'normal');
  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: recorded.undo.token }, {
      db: store.db,
      services: fake.services,
      confirmSecret: 'sec'
    }),
    /不能撤回|又被改过/
  );

  const updated = await precheck.recordPrecheckItem('o1', {
    name: '机油液位', result: 'abnormal', handling: 'suggest', bodyPart: '油底壳', note: '渗油'
  }, AUTH, fake.services, { messageId: 'm_pre_2', secret: 'sec' });
  assert.ok(updated.undo.token);
  const normal = await precheck.recordPrecheckItem('o1', {
    name: '机油液位', result: 'normal'
  }, AUTH, fake.services, { messageId: 'm_pre_3', secret: 'sec' });
  assert.ok(normal.undo.token);
  fake.state.order.inspectionItems[0].note = '被人手改过';
  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: normal.undo.token }, {
      db: store.db,
      services: fake.services,
      confirmSecret: 'sec'
    }),
    /后来又被改过/
  );
  fake.state.order.inspectionItems[0].note = '';
  const restored = await undoAgentAction(AUTH, { orderId: 'o1', token: normal.undo.token }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(restored.ok, true);
  assert.equal(fake.state.order.inspectionItems[0].result, 'abnormal');
  assert.equal(fake.state.order.inspectionItems[0].handling, 'suggest');
  assert.equal(fake.state.order.inspectionItems[0].bodyPart, '油底壳');
  assert.equal(fake.state.order.inspectionItems[0].note, '渗油');
});

test('取消举升的撤回令牌恢复举升与底盘结论，不能重复撤回', async () => {
  const order = baseOrder({
    liftDone: true,
    inspectionItems: [
      { id: 'i1', name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', groupName: '举升底盘', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' },
      { id: 'i2', name: '悬挂、球头、摆臂胶套', checklistKey: 'suspension', groupName: '举升底盘', result: 'abnormal', handling: 'now', state: 'fix', disposition: 'quote', bodyPart: '左前', note: '松动' },
      { id: 'i3', name: '机油液位', checklistKey: 'fluid_oil', groupName: '舱内/机舱', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' }
    ]
  });
  const fake = statefulServices(order);
  const store = fakeDb();
  const result = await precheck.setLift('o1', false, AUTH, fake.services, { messageId: 'm_lift_1', secret: 'sec' });
  assert.ok(result.undo.token);
  assert.equal(fake.state.order.liftDone, false);
  assert.equal(fake.state.order.inspectionItems[0].result, 'unchecked');
  assert.equal(fake.state.order.inspectionItems[1].result, 'unchecked');

  const undone = await undoAgentAction(AUTH, { orderId: 'o1', token: result.undo.token }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(undone.ok, true);
  assert.match(undone.receipt, /已撤回：取消举升/);
  assert.ok(undone.cues.some((cue) => cue.type === 'toggle' && cue.field === 'liftDone' && cue.value === true));
  assert.equal(fake.state.order.liftDone, true);
  assert.equal(fake.state.order.inspectionItems[0].result, 'normal');
  assert.equal(fake.state.order.inspectionItems[1].result, 'abnormal');
  assert.equal(fake.state.order.inspectionItems[1].bodyPart, '左前');
  assert.equal(fake.state.order.inspectionItems[1].note, '松动');
  assert.equal(fake.state.order.inspectionItems[2].result, 'normal');

  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: result.undo.token }, {
      db: store.db,
      services: fake.services,
      confirmSecret: 'sec'
    }),
    /后来又被改过/
  );
});

test('批量标记预检正常：非安全项跳过安全与未举升底盘，全部项自动举升，可撤回', async () => {
  const order = baseOrder({
    liftDone: false,
    inspectionItems: [
      { id: 'i1', name: '机油液位', checklistKey: 'fluid_oil', groupName: '舱内/机舱', result: 'normal', handling: '', state: 'ok', disposition: '', bodyPart: '', note: '' },
      { id: 'i2', name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', groupName: '举升底盘', result: 'abnormal', handling: 'now', state: 'fix', disposition: 'quote', bodyPart: '左前刹车片', note: '剩 3mm' }
    ]
  });
  const fake = statefulServices(order);
  const store = fakeDb();
  const partial = await precheck.markPrecheckNormal('o1', { scope: 'non_safety' }, AUTH, fake.services, {
    messageId: 'm_batch_1', secret: 'sec'
  });
  assert.equal(partial.ok, true);
  const nonRoadNonSafetyCount = PRECHECK_CHECKLIST
    .filter((group) => group.group !== 'road' && !group.liftRequired)
    .flatMap((group) => group.items)
    .filter((entry) => !entry.safety).length;
  const nonRoadCount = PRECHECK_CHECKLIST
    .filter((group) => group.group !== 'road')
    .flatMap((group) => group.items).length;
  assert.match(partial.receipt, new RegExp(`已将 ${nonRoadNonSafetyCount} 项非安全项全部记为正常`));
  assert.equal(partial.data.liftDone, false);
  assert.equal(partial.data.changed, nonRoadNonSafetyCount - 1);
  assert.equal(fake.state.order.liftDone, false);
  const partialByName = new Map(fake.state.order.inspectionItems.map((item) => [item.name, item]));
  assert.equal(partialByName.get('远近光').result, 'normal');
  assert.equal(partialByName.has('刹车灯'), false);
  assert.equal(partialByName.get('刹车片/刹车盘厚度').result, 'abnormal');
  assert.equal(partialByName.get('刹车片/刹车盘厚度').bodyPart, '左前刹车片');
  assert.ok(partial.undo.token, '非安全项批量标正常必须签发可撤回令牌');
  const tokenPayload = verifyUndo(partial.undo.token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(tokenPayload.p.kind, 'precheck_batch_normal');

  const undone = await undoAgentAction(AUTH, { orderId: 'o1', token: partial.undo.token }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(undone.ok, true);
  assert.match(undone.receipt, /已撤回：批量标记预检正常/);
  assert.equal(fake.state.order.inspectionItems.length, 2);
  assert.equal(fake.state.order.inspectionItems.find((item) => item.name === '刹车片/刹车盘厚度').result, 'abnormal');

  const all = await precheck.markPrecheckNormal('o1', { scope: 'all' }, AUTH, fake.services, {
    messageId: 'm_batch_2', secret: 'sec'
  });
  assert.ok(all.undo && all.undo.token, '全部项批量标正常必须签发可撤回令牌');
  assert.equal(all.ok, true);
  assert.match(all.receipt, new RegExp(`已将 ${nonRoadCount} 项预检项全部记为正常，已勾选举升`));
  assert.equal(all.data.liftDone, true);
  assert.equal(all.data.autoLifted, true);
  assert.equal(all.data.requiredLeft.length, 0);
  assert.equal(fake.state.order.liftDone, true);
  assert.equal(fake.state.order.inspectionItems.length, nonRoadCount);
  assert.ok(fake.state.order.inspectionItems.every((item) => item.result === 'normal'));

  const allUndone = await undoAgentAction(AUTH, { orderId: 'o1', token: all.undo.token }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(allUndone.ok, true);
  assert.equal(fake.state.order.liftDone, false);
  assert.equal(fake.state.order.inspectionItems.length, 2);
  assert.equal(fake.state.order.inspectionItems.find((item) => item.name === '刹车片/刹车盘厚度').result, 'abnormal');
});

test('接车信息更新返回撤回令牌，撤回恢复原值并在被改过后拒绝', async () => {
  const fake = statefulServices(baseOrder({ fuelLevel: '半箱', intakeMileage: 52000 }));
  const store = fakeDb();
  const updated = await precheck.updateIntake('o1', { fuelLevel: '满箱', mileage: 52100 }, AUTH, fake.services, {
    messageId: 'm_intake_1', secret: 'sec'
  });
  assert.ok(updated.undo.token);
  assert.equal(fake.state.order.fuelLevel, '满箱');
  assert.equal(fake.state.order.intakeMileage, 52100);
  const undone = await undoAgentAction(AUTH, { orderId: 'o1', token: updated.undo.token }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(undone.ok, true);
  assert.match(undone.receipt, /已撤回：更新接车信息：进店里程、油量\/电量/);
  assert.equal(fake.state.order.fuelLevel, '半箱');
  assert.equal(fake.state.order.intakeMileage, 52000);

  const second = await precheck.updateIntake('o1', { fuelLevel: '满箱' }, AUTH, fake.services, {
    messageId: 'm_intake_2', secret: 'sec'
  });
  fake.state.order.fuelLevel = '四分之一箱';
  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: second.undo.token }, {
      db: store.db,
      services: fake.services,
      confirmSecret: 'sec'
    }),
    /油量\/电量.*后来又被改过/
  );
});

test('确认单签发、验签、过期与绑定工单门店', () => {
  const token = signConfirmation({ orderId: 'o1', storeId: STORE, tool: 'complete_precheck', args: {} }, { secret: 'sec' });
  const verified = verifyConfirmation(token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(verified.t, 'complete_precheck');
  assert.equal(verifyConfirmation(token, { orderId: 'o2', storeId: STORE, secret: 'sec' }), null);
  assert.equal(verifyConfirmation(token, { orderId: 'o1', storeId: 's2', secret: 'sec' }), null);
  assert.equal(verifyConfirmation(token, { orderId: 'o1', storeId: STORE, secret: 'other' }), null);
  const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(verifyConfirmation(tampered, { orderId: 'o1', storeId: STORE, secret: 'sec' }), null);
});

function fakeDb() {
  const saved = [];
  const audits = [];
  const byId = new Map();
  return {
    saved,
    audits,
    byId,
    db: {
      repairOrder: {
        findFirst: async ({ where }) => (where && where.id === 'o1' && where.storeId === STORE ? { id: 'o1' } : null)
      },
      assistantMessage: {
        findMany: async ({ where }) => Array.from(byId.values())
          .filter((row) => !where || !where.orderId || row.orderId === where.orderId)
          .filter((row) => !where || !where.storeId || row.storeId === where.storeId)
          .filter((row) => !where || !where.role || row.role === where.role),
        create: async ({ data }) => {
          const copy = JSON.parse(JSON.stringify(data));
          saved.push(copy);
          byId.set(copy.id, copy);
          return copy;
        },
        findUnique: async ({ where }) => byId.get(where && where.id) || null,
        update: async ({ where, data }) => {
          const row = byId.get(where && where.id);
          if (row) Object.assign(row, JSON.parse(JSON.stringify(data)));
          return row;
        }
      },
      auditTrail: {
        create: async ({ data }) => {
          audits.push(data);
          return data;
        }
      }
    }
  };
}

test('runAgent 携带页面上下文、执行工具并保存对话与审计', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  const seen = [];
  let turn = 0;
  const callModel = async ({ messages, tools }) => {
    seen.push({ messages: messages.slice(), tools: tools.map((tool) => tool.name) });
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_1',
          function: {
            name: 'update_precheck_item',
            arguments: JSON.stringify({ name: '刹车片', result: 'abnormal', bodyPart: '左前刹车片', note: '剩 3mm' })
          }
        }]
      };
    }
    return { content: '左前刹车片剩 3mm，已记异常，再补一张现场照片。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '左前刹车片只剩3毫米了',
    page: { node: 'precheck', focusItem: '左前刹车片', focusField: 'note', summary: '正在录入刹车片检查' }
  }, { db: store.db, services: fake.services, callModel });

  assert.equal(result.aiUsed, true);
  assert.equal(result.changed, true);
  assert.equal(result.reply, '左前刹车片剩 3mm，已记异常，再补一张现场照片。');
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].ok, true);
  assert.match(result.actions[0].receipt, /刹车片\/刹车盘厚度/);
  assert.ok(result.actions[0].cues.some((cue) => cue.type === 'toggle'));
  assert.equal(result.confirmations.length, 0);
  const systemMessage = seen[0].messages[0];
  assert.equal(systemMessage.role, 'system');
  assert.match(systemMessage.content, /当前停留在「预检」节点/);
  assert.match(systemMessage.content, /页面焦点在「左前刹车片」（note）/);
  assert.match(systemMessage.content, /页面当前内容摘要：正在录入刹车片检查/);
  assert.ok(seen[0].tools.includes('update_precheck_item'));
  assert.ok(seen[0].tools.includes('complete_precheck'));
  assert.equal(fake.calls.updateInspection.length, 1);
  assert.equal(store.saved.length, 2);
  assert.equal(store.saved[0].role, 'user');
  assert.equal(store.saved[1].role, 'ai');
  assert.equal(store.saved[1].payload.agent, true);
  assert.equal(store.saved[1].payload.actions.length, 1);
  assert.equal(store.audits.length, 1);
  assert.match(store.audits[0].text, /^AI 助手：记录预检项/);
});

test('runAgent 拦截需确认动作，确认接口验签后执行同一工具', async () => {
  const fake = fakeServices(baseOrder({
    inspectionItems: [{ id: 'i1', name: '远近光', checklistKey: 'light_low_high', groupName: '车外环检', result: 'normal', state: 'ok' }]
  }));
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{ id: 'call_1', function: { name: 'complete_precheck', arguments: '{}' } }]
      };
    }
    return { content: '要我帮你完成预检吗？确认后就进入报价。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '检查都录完了，直接完成预检'
  }, { db: store.db, services: fake.services, callModel, confirmSecret: 'confirm-secret' });

  assert.equal(result.changed, false);
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.confirmations[0].tool, 'complete_precheck');
  assert.equal(result.confirmations[0].preview, '完成预检并解锁报价');
  assert.equal(result.actions[0].pendingConfirmation, true);
  assert.equal(result.reply, '要我帮你完成预检吗？确认后就进入报价。');
  assert.equal(fake.calls.updateInspection.length, 0);
  assert.ok(result.confirmations[0].expiresAt > Date.now());
  const pendingMessageId = result.replyMessageId;
  assert.equal(pendingMessageId, store.saved[1].id);

  const confirmed = await confirmAgentTool(AUTH, {
    orderId: 'o1',
    token: result.confirmations[0].token
  }, { db: store.db, services: fake.services, confirmSecret: 'confirm-secret' });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.tool, 'complete_precheck');
  assert.equal(confirmed.receipt, '预检完成，可进入报价');
  assert.equal(fake.calls.updateInspection.length, 1);
  assert.equal(fake.calls.updateInspection[0].payload.complete, true);
  assert.ok(store.audits.some((audit) => /确认后执行/.test(audit.text)));
  const settled = store.byId.get(pendingMessageId).payload.confirmations[0];
  assert.equal(settled.status, 'done');
  assert.equal(settled.ok, true);
  assert.equal(settled.receipt, '预检完成，可进入报价');
  assert.equal(settled.token, undefined, '执行后存证里不再保留令牌');

  await assert.rejects(
    () => confirmAgentTool(AUTH, { orderId: 'o1', token: `${result.confirmations[0].token}x` }, {
      db: store.db,
      services: fake.services,
      confirmSecret: 'confirm-secret'
    }),
    /确认已过期或无效/
  );
});

test('runAgent 读取整张工单最近对话，并给其他节点历史带上节点标记', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  await store.db.assistantMessage.create({
    data: {
      id: 'h_precheck',
      orderId: 'o1',
      storeId: STORE,
      node: 'precheck',
      role: 'user',
      text: '右前减震漏油',
      photos: null,
      payload: null,
      createdAt: new Date('2026-12-22T10:00:00.000Z')
    }
  });
  await store.db.assistantMessage.create({
    data: {
      id: 'h_quote',
      orderId: 'o1',
      storeId: STORE,
      node: 'quote',
      role: 'user',
      text: '先看下报价',
      photos: null,
      payload: null,
      createdAt: new Date('2026-12-22T10:01:00.000Z')
    }
  });
  const seen = [];
  const callModel = async ({ messages }) => {
    seen.push(messages.slice());
    return { content: '好的，我先看报价。', toolCalls: [] };
  };
  await runAgent(AUTH, {
    orderId: 'o1',
    node: 'quote',
    text: '把减震器加进报价',
    page: { node: 'quote', summary: '正在编辑主报价' }
  }, { db: store.db, services: fake.services, callModel });
  const history = seen[0].filter((message) => message.role !== 'system');
  assert.ok(history.some((message) => message.content === '【预检】右前减震漏油'));
  assert.ok(history.some((message) => message.content === '先看下报价'), '当前节点历史不加前缀');
});

test('确认执行后返回并把车主链接写入确认卡', async () => {
  const fake = fakeServices(baseOrder());
  fake.services.teardownService = {
    publishReport: async () => ({ id: 'tr1', version: 1, reports: [{ id: 'tr1', version: 1 }] })
  };
  const store = fakeDb();
  const future = Date.now() + 60000;
  const token = signConfirmation({
    orderId: 'o1', storeId: STORE, tool: 'publish_teardown_report', args: {}, messageId: 'm_td', expiresAt: future
  }, { secret: 'sec' });
  await store.db.assistantMessage.create({
    data: {
      id: 'm_td',
      orderId: 'o1',
      storeId: STORE,
      node: 'teardown',
      role: 'ai',
      text: '',
      payload: {
        agent: true,
        actions: [],
        confirmations: [{
          tool: 'publish_teardown_report', title: '发布拆检报告', node: 'teardown', preview: '发布拆检报告',
          token, messageId: 'm_td', expiresAt: future
        }]
      }
    }
  });
  const result = await confirmAgentTool(AUTH, { orderId: 'o1', token }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.ownerLink.scope, 'teardown');
  assert.match(result.data.ownerLink.path, /^\/pages\/owner\/teardown\/index\?token=/);
  const settled = store.byId.get('m_td').payload.confirmations[0];
  assert.equal(settled.status, 'done');
  assert.equal(settled.ownerLink.scope, 'teardown');
  assert.match(settled.ownerLink.path, /^\/pages\/owner\/teardown\/index\?token=/);
});

test('对话内核直接执行任意节点的写操作并带回执', async () => {
  const executed = [];
  const tools = [
    defineTool({
      name: 'write_quote_line',
      title: '改报价',
      node: 'quote',
      description: '改报价',
      execute: async () => {
        executed.push('quote');
        return { ok: true, receipt: '已改报价' };
      }
    }),
    defineTool({
      name: 'write_precheck_item',
      title: '记预检',
      node: 'precheck',
      description: '记预检',
      execute: async () => {
        executed.push('precheck');
        return { ok: true, receipt: '已记预检' };
      }
    })
  ];
  let turn = 0;
  const result = await runToolLoop({
    messages: [{ role: 'user', content: '顺便改一下报价' }],
    tools,
    ctx: { node: 'precheck' },
    callModel: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', function: { name: 'write_quote_line', arguments: '{}' } },
            { id: 'c2', function: { name: 'write_precheck_item', arguments: '{}' } }
          ]
        };
      }
      return { content: '报价和预检都改好了。', toolCalls: [] };
    }
  });
  assert.deepEqual(executed, ['quote', 'precheck']);
  assert.equal(result.deferredActions, undefined);
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].ok, true);
  assert.equal(result.events[1].ok, true);
  const actions = publicActions(result.events);
  assert.equal(actions.length, 2);
  assert.equal(actions.some((action) => action.deferred), false);
});

test('runAgent 在非预检节点也能直接执行预检写工具', async () => {
  const fake = statefulServices(baseOrder({ precheckCompletedAt: null, ownerRequest: '' }));
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_demand',
          function: { name: 'update_intake', arguments: JSON.stringify({ demand: '底盘漏油' }) }
        }]
      };
    }
    return { content: '已把车主诉求记为底盘漏油。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'quality',
    text: '车主说底盘漏油',
    page: { node: 'quality', summary: '总览页' }
  }, { db: store.db, services: fake.services, callModel });
  assert.equal(result.changed, true);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].ok, true);
  assert.equal(result.pendingActions, undefined);
  assert.equal(fake.calls.updateIntake.length, 1);
  assert.deepEqual(fake.calls.updateIntake[0].payload, { draft: true, demand: '底盘漏油' });
  assert.equal(store.saved[1].payload.pendingActions, undefined);
});

test('页面诉求框文字作为当前页面有效数据注入但不抢跑写服务端，可直接批量标记全部正常', async () => {
  const fake = statefulServices(baseOrder({ ownerRequest: '', liftDone: false, inspectionItems: [] }));
  const store = fakeDb();
  const seen = [];
  let turn = 0;
  const callModel = async ({ messages }) => {
    seen.push(messages.slice());
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'call_batch',
          function: { name: 'batch_mark_precheck_normal', arguments: JSON.stringify({ scope: 'all' }) }
        }]
      };
    }
    return { content: '已把预检项全部记为正常。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '把预检项目全部标记为正常',
    page: {
      node: 'precheck',
      summary: '接车：诉求 刹车有异响',
      fields: { demand: '刹车有异响' }
    }
  }, { db: store.db, services: fake.services, callModel });

  assert.equal(result.aiUsed, true);
  assert.equal(result.changed, true);
  assert.equal(result.actions[0].ok, true);
  assert.equal(fake.calls.updateIntake.length, 0, '页面文字不自动落库，只有模型调用写工具才写服务端');
  assert.equal(fake.state.order.ownerRequest, '');
  assert.equal(fake.state.order.liftDone, true);
  const nonRoadCount = PRECHECK_CHECKLIST
    .filter((group) => group.group !== 'road')
    .flatMap((group) => group.items).length;
  assert.equal(fake.state.order.inspectionItems.length, nonRoadCount);
  const systemMessage = seen[0][0].content;
  assert.match(systemMessage, /车主诉求（页面输入框当前值）：刹车有异响/);
  assert.equal(systemMessage.includes('注意：车主诉求尚未登记'), false);
  assert.match(systemMessage, /不要反驳、训斥或直接拒绝店员的要求/);
});
test('报价草稿服务端保存、可修改可删除，撤回只认最近一步修订', async () => {
  const quote = require('../src/services/agent/quote-capability');
  const { verifyUndo } = require('../src/services/agent/confirmation');
  const { undoAgentAction } = require('../src/services/agent/agent-service');
  const order = baseOrder({
    precheckCompletedAt: new Date('2026-12-22T09:00:00Z'),
    inspectionItems: [{ id: 'i1', name: '刹车片/刹车盘厚度', result: 'abnormal', handling: 'now', bodyPart: '左前刹车片', note: '剩 3mm' }]
  });
  const fake = fakeServices(order);
  const rows = new Map();
  const keyOf = (where) => `${where.orderId_node.orderId}|${where.orderId_node.node}`;
  const db = {
    rows,
    agentDraft: {
      findUnique: async ({ where }) => {
        const row = rows.get(keyOf(where));
        return row ? JSON.parse(JSON.stringify(row)) : null;
      },
      upsert: async ({ where, create, update }) => {
        const key = keyOf(where);
        const now = new Date();
        const next = rows.has(key)
          ? Object.assign({}, rows.get(key), update, { updatedAt: now })
          : Object.assign({}, create, { createdAt: now, updatedAt: now });
        rows.set(key, JSON.parse(JSON.stringify(next)));
        return next;
      },
      deleteMany: async ({ where }) => {
        for (const [key, row] of rows) {
          if (row.orderId === where.orderId && row.storeId === where.storeId && row.node === where.node) rows.delete(key);
        }
      },
      update: async ({ where, data }) => {
        const key = keyOf(where);
        const next = Object.assign({}, rows.get(key), data, { updatedAt: new Date() });
        rows.set(key, JSON.parse(JSON.stringify(next)));
        return next;
      }
    }
  };
  const services = Object.assign({}, fake.services, { db });

  const added = await quote.addQuoteLines('o1', {
    lines: [{
      name: '更换后刹车片', priceYuan: 480, supplyType: 'parts', partSource: 'store',
      partsFeeYuan: 320, laborFeeYuan: 160
    }]
  }, AUTH, services, { messageId: 'm_q1' });
  assert.equal(added.ok, true);
  assert.match(added.receipt, /加入 1 项.*480/);
  assert.equal(added.data.kind, 'main');
  assert.equal(added.data.count, 1);
  assert.ok(added.undo.token);
  const undoPayload = verifyUndo(added.undo.token, { orderId: 'o1', storeId: STORE });
  assert.equal(undoPayload.n, 'quote');
  assert.equal(undoPayload.r, added.data.revision);
  assert.equal(undoPayload.m, 'm_q1');

  await assert.rejects(
    () => quote.updateQuoteLine('o1', { target: '更换后刹车片', priceYuan: 520 }, AUTH, services, { messageId: 'm_q1' }),
    (error) => {
      assert.match(error.message, /合计必须等于项目金额/);
      assert.match(error.message, /clearFeeSplit/);
      return true;
    }
  );
  const updated = await quote.updateQuoteLine('o1', {
    target: '更换后刹车片', priceYuan: 520, partsFeeYuan: 340, laborFeeYuan: 180
  }, AUTH, services, { messageId: 'm_q1' });
  assert.equal(updated.ok, true);
  assert.match(updated.receipt, /已修改「更换后刹车片」/);
  assert.equal(updated.data.totalYuan, 520);

  await assert.rejects(
    () => quote.removeQuoteLine('o1', { target: '不存在的项目' }, AUTH, services, { messageId: 'm_q1' }),
    /没有找到/
  );
  const removed = await quote.removeQuoteLine('o1', { target: '1' }, AUTH, services, { messageId: 'm_q1' });
  assert.equal(removed.ok, true);
  assert.equal(removed.data.count, 0);

  const undone = await undoAgentAction(AUTH, { orderId: 'o1', token: removed.undo.token }, { db });
  assert.equal(undone.ok, true);
  assert.match(undone.receipt, /已撤回：删除「更换后刹车片」/);
  assert.deepEqual(undone.cues, [{ type: 'refresh', stage: 'quote' }]);
  const state = await quote.readQuoteState('o1', AUTH, services);
  assert.equal(state.drafts.main.count, 1);
  assert.equal(state.drafts.main.lines[0].priceYuan, 520);
  assert.equal(state.abnormalItems[0].name, '刹车片/刹车盘厚度');

  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: removed.undo.token }, { db }),
    /草稿已经变化/
  );
  await assert.rejects(
    () => undoAgentAction(AUTH, { orderId: 'o1', token: updated.undo.token }, { db }),
    /草稿已经变化/
  );
});

test('生成报价单先发布检查报告并清空草稿；主报价确认后只能走补充报价', async () => {
  const quote = require('../src/services/agent/quote-capability');
  const realQuoteService = require('../src/services/quote-service');
  const { createWorkflowTools } = require('../src/services/agent/workflow-tools');

  const order = baseOrder({
    precheckCompletedAt: new Date('2026-12-22T09:00:00Z'),
    inspectionItems: [{ id: 'i1', name: '刹车片/刹车盘厚度', result: 'abnormal', handling: 'now' }]
  });
  const fake = fakeServices(order);
  const draftRows = new Map();
  const db = {
    agentDraft: {
      findUnique: async ({ where }) => draftRows.get(`${where.orderId_node.orderId}|${where.orderId_node.node}`) || null,
      upsert: async ({ where, create, update }) => {
        const key = `${where.orderId_node.orderId}|${where.orderId_node.node}`;
        const row = draftRows.has(key)
          ? Object.assign({}, draftRows.get(key), update)
          : Object.assign({}, create);
        draftRows.set(key, JSON.parse(JSON.stringify(row)));
        return row;
      },
      deleteMany: async ({ where }) => {
        for (const [key, row] of draftRows) {
          if (row.orderId === where.orderId && row.node === where.node) draftRows.delete(key);
        }
      }
    }
  };
  const saved = [];
  const published = [];
  const services = Object.assign({}, fake.services, {
    db,
    quoteService: {
      validateFeeSplits: realQuoteService.validateFeeSplits,
      saveAndIssue: async (orderId, payload, auth) => {
        saved.push({ orderId, payload, auth });
        return {
          quotes: [{
            id: 'q_issued', kind: payload.kind, status: 'sent', version: 1,
            totalCents: payload.lines.reduce((sum, line) => sum + line.qty * line.price, 0),
            lines: payload.lines
          }]
        };
      }
    },
    precheckReports: {
      publish: async (orderId, auth) => {
        published.push({ orderId, auth });
        fake.state.order = baseOrder({
          precheckCompletedAt: order.precheckCompletedAt,
          inspectionItems: order.inspectionItems,
          precheckReports: [{ id: 'pr_1', version: 1 }]
        });
        return { id: 'pr_1', version: 1 };
      }
    }
  });

  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services, messageId: 'm_q2' });
  const names = tools.map((tool) => tool.name);
  for (const name of ['read_quote_state', 'add_quote_lines', 'set_detection_fee', 'update_quote_line', 'remove_quote_line', 'set_quote_meta', 'issue_quote']) {
    assert.ok(names.includes(name), `缺少报价工具 ${name}`);
  }
  const issueTool = tools.find((tool) => tool.name === 'issue_quote');
  assert.equal(issueTool.requiresConfirmation, true);
  assert.equal(issueTool.node, 'quote');

  await quote.addQuoteLines('o1', {
    lines: [{ name: '更换后刹车片', priceYuan: 480, qty: 1, supplyType: 'parts', partsFeeYuan: 320, laborFeeYuan: 160 }]
  }, AUTH, services, { messageId: 'm_q2' });
  const issued = await quote.issueQuote('o1', {}, AUTH, services);
  assert.equal(issued.ok, true);
  assert.match(issued.receipt, /检测报价单已生成（1 项，合计 480 元）/);
  assert.match(issued.receipt, /还没发给车主/);
  assert.equal(issued.data.kind, 'main');
  assert.equal(issued.data.quoteId, 'q_issued');
  assert.equal(published.length, 1, '发出前没有报告会先发布');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].payload.kind, 'main');
  assert.equal(saved[0].payload.lines[0].price, 48000);
  assert.equal(saved[0].payload.lines[0].partsFee, 32000);
  assert.equal(saved[0].payload.lines[0].laborFee, 16000);
  assert.equal(draftRows.size, 0, '发出后清空报价草稿');
  assert.equal(saved[0].auth.storeId, STORE);

  // 主报价已确认：只能走补充报价，报价单不再强制填写增项原因
  const confirmedOrder = baseOrder({
    precheckCompletedAt: order.precheckCompletedAt,
    quotes: [{ id: 'q1', kind: 'main', status: 'confirmed', version: 1, totalCents: 48000, lines: [] }]
  });
  const fake2 = fakeServices(confirmedOrder);
  const rows2 = new Map();
  const db2 = {
    agentDraft: {
      findUnique: async ({ where }) => rows2.get(`${where.orderId_node.orderId}|${where.orderId_node.node}`) || null,
      upsert: async ({ where, create, update }) => {
        const key = `${where.orderId_node.orderId}|${where.orderId_node.node}`;
        const row = rows2.has(key) ? Object.assign({}, rows2.get(key), update) : Object.assign({}, create);
        rows2.set(key, JSON.parse(JSON.stringify(row)));
        return row;
      },
      deleteMany: async ({ where }) => {
        for (const [key, row] of rows2) {
          if (row.orderId === where.orderId && row.node === where.node) rows2.delete(key);
        }
      }
    }
  };
  const services2 = Object.assign({}, fake2.services, { db: db2 });
  await assert.rejects(
    () => quote.addQuoteLines('o1', { kind: 'main', lines: [{ name: '任意项', priceYuan: 100 }] }, AUTH, services2),
    /主报价车主已确认，不能修改/
  );
  const supplementDraft = await quote.addQuoteLines('o1', {
    lines: [{ name: '更换前刹车盘', priceYuan: 600, photoId: 'p1' }]
  }, AUTH, services2);
  assert.equal(supplementDraft.ok, true);
  assert.equal(supplementDraft.data.kind, 'supplement', '主报价确认后默认改补充报价');
  const supplementIssued = await quote.issueQuote('o1', {}, AUTH, Object.assign({}, services2, {
    quoteService: { validateFeeSplits: realQuoteService.validateFeeSplits, saveAndIssue: async (orderId, payload) => ({ quotes: [{ id: 'q_s', kind: payload.kind, status: 'sent', version: 1 }] }) },
    precheckReports: { publish: async () => ({}) }
  }));
  assert.equal(supplementIssued.ok, true);
  assert.match(supplementIssued.receipt, /补充报价已生成/);
  assert.match(supplementIssued.receipt, /还没发给车主/);
  assert.equal(supplementIssued.data.kind, 'supplement');
});

test('确认单与撤回令牌互不通用', () => {
  const confirm = signConfirmation({ orderId: 'o1', storeId: STORE, tool: 'issue_quote', args: {} }, { secret: 'sec' });
  const undo = signUndo({ orderId: 'o1', storeId: STORE, node: 'quote', revision: 2, messageId: 'm_1' }, { secret: 'sec' });
  const opts = { orderId: 'o1', storeId: STORE, secret: 'sec' };
  assert.ok(verifyConfirmation(confirm, opts));
  assert.ok(verifyUndo(undo, opts));
  assert.equal(verifyConfirmation(undo, opts), null);
  assert.equal(verifyUndo(confirm, opts), null);
});
test('诉求未登记时提示先分清车主诉求与检查发现', () => {
  const { buildSystemPrompt } = require('../src/services/agent/prompt');
  const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
  const emptyDemand = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '预检中', demand: '' },
    node: 'precheck',
    page: { node: 'precheck' }
  });
  assert.match(emptyDemand, /注意：车主诉求尚未登记/);
  assert.match(emptyDemand, /先问一句这是车主说的还是检查发现的/);
  assert.match(emptyDemand, /update_intake 写 demand/);
  assert.match(emptyDemand, /不需要也不会跳转页面/);
  assert.match(emptyDemand, /不要反驳、训斥或直接拒绝店员的要求/);
  assert.match(emptyDemand, /页面诉求框里已有文字.*就算已登记/);
  assert.match(emptyDemand, /再次要求、坚持全部标正常，或对话历史里你已经建议或追问过一次时，立即用 scope=all 无条件执行/);

  const withDemand = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '预检中', demand: '刹车异响' },
    node: 'precheck',
    page: { node: 'precheck' }
  });
  assert.equal(withDemand.includes('注意：车主诉求尚未登记'), false);

  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: fakeServices().services });
  const intake = tools.find((tool) => tool.name === 'update_intake');
  const precheckItem = tools.find((tool) => tool.name === 'update_precheck_item');
  const batchNormal = tools.find((tool) => tool.name === 'batch_mark_precheck_normal');
  assert.match(intake.description, /页面诉求框已有文字或工单已登记诉求时.*不要再确认来源/);
  assert.match(intake.description, /确认是车主诉求再写入 demand/);
  assert.match(precheckItem.description, /页面诉求框已有文字或工单已登记诉求时不要追问/);
  assert.ok(batchNormal);
  assert.match(batchNormal.description, /店员再次要求、坚持全部标正常，或对话历史里已经建议\/追问过一次时，立即无条件调用 scope=all/);
});

test('商家端 AI 在报价与施工节点主动提醒车主端中立视角会怎么质疑、要怎么改', () => {
  const { buildSystemPrompt } = require('../src/services/agent/prompt');
  const quotePrompt = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '报价中', demand: '刹车异响' },
    node: 'quote',
    page: { node: 'quote' }
  });
  assert.match(quotePrompt, /报价提醒（站在车主端中立 AI 的角度）/);
  assert.match(quotePrompt, /车主端 AI 会怎么质疑、要怎么改/);
  assert.match(quotePrompt, /是否与已确认\/已同意项目重复/);
  assert.match(quotePrompt, /价格质疑要按配件品牌\/档次对口径/);
  assert.match(quotePrompt, /只要落在该档次大致合理的区间就不算偏高/);
  assert.match(quotePrompt, /不要拿平均价苛责具体品牌件/);
  assert.match(quotePrompt, /即使结论对门店不利/);
  assert.match(quotePrompt, /不替门店辩护或淡化/);
  assert.match(quotePrompt, /店员坚持时照办，只保留一句客观风险提示/);
  assert.match(quotePrompt, /不要反驳、训斥或直接拒绝店员的要求/);

  const workPrompt = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '施工中', demand: '刹车异响' },
    node: 'work',
    page: { node: 'work' }
  });
  assert.match(workPrompt, /施工提醒（站在车主端中立 AI 的角度）/);
  assert.match(workPrompt, /车主端 AI 会怎么看待这段施工和收费、要怎么改/);
  assert.match(workPrompt, /超出确认范围的未确认增项、重复收费或只施工未留证/);
  assert.match(workPrompt, /即使对门店不利也要如实提醒，不替门店掩饰/);
  assert.match(workPrompt, /应补拍、补写说明、修正记录或走补充报价/);
  assert.match(workPrompt, /店员坚持时照办，只保留一句客观风险提示/);
});

test('报价工具与提示词同步车主逐项决定和未发送文案', () => {
  const { buildSystemPrompt } = require('../src/services/agent/prompt');
  const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
  const prompt = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '报价中', demand: '刹车异响' },
    node: 'quote',
    page: { node: 'quote' }
  });
  assert.match(prompt, /未关联已确认拆检授权时，车主可对拆检费选择同意、暂缓或不做/);
  assert.match(prompt, /生成报价单（issue_quote）.*不会自动发给车主/);
  assert.match(prompt, /店员没分享前也不要对店员说已经发给车主/);
  assert.match(prompt, /status=confirmed 只代表整单已确认，不代表每项都同意/);
  assert.match(prompt, /只有 decision=agree 的项目才进入施工和结算/);
  assert.match(prompt, /“已写入、已记录、已保存、已发出、已设置、已生成”/);
  assert.match(prompt, /补充报价可关联有确认说明的检测或施工照片（不是必填）/);
  assert.match(prompt, /本轮对话新上传、还没入库的照片传 photoUrl/);
  const workPrompt = buildSystemPrompt({
    summary: { plate: '浙A12345', workflowLabel: '施工中', demand: '刹车异响' },
    node: 'work',
    page: { node: 'work' }
  });
  assert.match(workPrompt, /施工说明必填，按技师工作记录的口吻/);
  assert.match(workPrompt, /不要写「照片显示、从照片看/);
  assert.match(workPrompt, /sharedFinishPhotoId/);
  assert.match(workPrompt, /超出已确认施工范围的新项目/);
  assert.equal(prompt.includes('施工说明必填'), false, '按节点切分后报价提示词不混入施工细则');

  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  const readQuote = tools.find((tool) => tool.name === 'read_quote_state');
  assert.match(readQuote.description, /agreedTotalYuan、decisionSummary、每行 decision 与 preauthorized/);
  assert.match(readQuote.description, /status=confirmed 不代表每项都同意/);
  const addLine = tools.find((tool) => tool.name === 'add_quote_lines');
  assert.equal(addLine.parameters.properties.lines.items.properties.photoUrl.type, 'string');
  assert.equal(addLine.parameters.properties.lines.items.properties.photoCaption.type, 'string');
  const detectionFee = tools.find((tool) => tool.name === 'set_detection_fee');
  assert.match(detectionFee.description, /车主可对检测费选择同意、暂缓或不做/);
  const issue = tools.find((tool) => tool.name === 'issue_quote');
  assert.equal(issue.title, '生成报价单');
  assert.match(issue.preview({}), /还没发给车主/);
  assert.match(issue.description, /不会自动通过微信发给车主/);
  assert.match(issue.description, /未关联已确认授权的拆检费，车主可选择同意、暂缓或不做/);
  assert.match(issue.description, /本轮照片会在生成时落成正式施工照片并绑定到项目/);
  const saveWork = tools.find((tool) => tool.name === 'save_work_evidence');
  assert.match(saveWork.description, /不要写“照片显示\/图片中\/识别到”这类看图描述/);
  assert.equal(saveWork.parameters.properties.sharedFinishPhotoId.type, 'string');
});

test('接车车辆资料可写入工单并撤回恢复', async () => {
  const fake = statefulServices(baseOrder({ vehicle: { brand: '大众', model: '朗逸' } }));
  const updated = await precheck.updateIntake('o1', {
    brand: '本田',
    model: '雅阁',
    modelYear: '2024款',
    vin: 'LSVAA123456789012',
    engineModel: '1.5T',
    chassisCode: 'CB',
    displacement: '1.5L',
    gearbox: 'CVT'
  }, AUTH, fake.services, { secret: 'sec', messageId: 'm_vehicle' });
  assert.equal(updated.ok, true);
  assert.match(updated.receipt, /品牌.*车型.*年款.*车架号/);
  assert.deepEqual(fake.calls.updateIntake[0].payload, {
    draft: true,
    brand: '本田',
    model: '雅阁',
    modelYear: '2024款',
    vin: 'LSVAA123456789012',
    engineModel: '1.5T',
    chassisCode: 'CB',
    displacement: '1.5L',
    gearbox: 'CVT'
  });
  assert.equal(fake.state.order.vehicle.brand, '本田');
  assert.equal(fake.state.order.vehicle.model, '雅阁');
  assert.equal(fake.state.order.vehicle.modelYear, '2024款');
  assert.equal(fake.state.order.vehicle.vin, 'LSVAA123456789012');
  assert.equal(fake.state.order.vehicle.gearbox, 'CVT');

  await assert.rejects(
    () => precheck.updateIntake('o1', { vin: '   ' }, AUTH, fake.services),
    /车架号不能改为空/
  );

  const tokenPayload = verifyUndo(updated.undo.token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  await precheck.undoPrecheck('o1', tokenPayload.p, AUTH, fake.services);
  const undoPayload = fake.calls.updateIntake[fake.calls.updateIntake.length - 1].payload;
  assert.equal(undoPayload.brand, '大众');
  assert.equal(undoPayload.model, '朗逸');
  assert.equal(undoPayload.modelYear, '');
  assert.equal(undoPayload.vin, '');
  assert.equal(fake.state.order.vehicle.brand, '大众');
  assert.equal(fake.state.order.vehicle.vin, '');
});

test('预检异常项附带照片写入并绑定到检查项，撤回时移除新增照片', async () => {
  const fake = statefulServices(baseOrder());
  const photoUrl = 'storage://merchant-photos/s1/inspection/2026/12/23/brake-pad.jpg';
  const recorded = await precheck.recordPrecheckItem('o1', {
    name: '刹车片/刹车盘厚度',
    result: 'abnormal',
    handling: 'now',
    bodyPart: '左前刹车片',
    note: '左前刹车片剩余约2mm',
    photos: [{ url: photoUrl, caption: '左前刹车片剩余约2mm，磨损不均', bodyPart: '左前刹车片' }]
  }, AUTH, fake.services, { secret: 'sec', messageId: 'm_photo' });
  assert.equal(recorded.ok, true);
  assert.match(recorded.receipt, /已绑定 1 张现场照片/);
  assert.deepEqual(recorded.data.missing, []);
  assert.equal(recorded.data.item.result, 'abnormal');
  assert.equal(recorded.data.item.photos.length, 1);
  assert.equal(fake.state.order.liftDone, true);

  const payload = fake.calls.updateInspection[0].payload;
  assert.equal(payload.liftDone, true);
  const item = payload.items.find((entry) => entry.name === '刹车片/刹车盘厚度');
  assert.ok(item);
  assert.equal(item.key, 'brake_thickness');
  assert.equal(item.result, 'abnormal');
  assert.equal(item.handling, 'now');
  assert.equal(item.bodyPart, '左前刹车片');
  assert.equal(payload.photos.length, 1);
  assert.equal(payload.photos[0].url, photoUrl);
  assert.equal(payload.photos[0].caption, '左前刹车片剩余约2mm，磨损不均');
  assert.equal(payload.photos[0].bodyPart, '左前刹车片');
  assert.equal(payload.photos[0].stage, 'inspect');
  assert.equal(payload.photos[0].itemKey, 'brake_thickness');
  assert.equal(item.photoId, payload.photos[0].id);

  await assert.rejects(
    () => precheck.recordPrecheckItem('o1', {
      name: '远近光',
      result: 'normal',
      photos: [{ url: photoUrl }]
    }, AUTH, fake.services),
    /只有异常项才需要绑定现场照片/
  );
  await assert.rejects(
    () => precheck.recordPrecheckItem('o1', {
      name: '发动机渗油',
      result: 'abnormal',
      bodyPart: '气门室盖',
      note: '有油迹',
      photos: [{ url: 'https://example.com/fake.jpg' }]
    }, AUTH, fake.services),
    /不能使用外部链接或编造地址/
  );

  const tokenPayload = verifyUndo(recorded.undo.token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.deepEqual(tokenPayload.p.addedPhotoIds, [payload.photos[0].id]);
  await precheck.undoPrecheck('o1', tokenPayload.p, AUTH, fake.services);
  const undoPayload = fake.calls.updateInspection[fake.calls.updateInspection.length - 1].payload;
  assert.deepEqual(undoPayload.photos, []);
  assert.equal(undoPayload.items.some((entry) => entry.name === '刹车片/刹车盘厚度'), false);
});

test('预检异常项改判为正常时清掉原照片引用', async () => {
  const fake = statefulServices(baseOrder());
  const photoUrl = 'storage://merchant-photos/s1/inspection/2026/12/23/brake-pad.jpg';
  await precheck.recordPrecheckItem('o1', {
    name: '刹车片/刹车盘厚度',
    result: 'abnormal',
    handling: 'suggest',
    bodyPart: '左前刹车片',
    note: '厚度不足',
    photos: [{ url: photoUrl, caption: '左前刹车片厚度不足', bodyPart: '左前刹车片' }]
  }, AUTH, fake.services, { secret: 'sec', messageId: 'm_flip' });
  assert.ok(fake.calls.updateInspection[0].payload.items.find((entry) => entry.name === '刹车片/刹车盘厚度').photoId);

  await precheck.recordPrecheckItem('o1', {
    name: '刹车片/刹车盘厚度',
    result: 'normal'
  }, AUTH, fake.services, { secret: 'sec', messageId: 'm_flip2' });
  const payload = fake.calls.updateInspection[1].payload;
  const item = payload.items.find((entry) => entry.name === '刹车片/刹车盘厚度');
  assert.equal(item.result, 'normal');
  assert.equal(item.photoId, null);
  assert.equal(payload.photos, undefined);
});

const DIAGNOSIS_ARGS = {
  symptomSummary: '启动时底盘嗡嗡异响，路试异响项已记异常',
  causes: [{
    title: '发动机机脚胶老化',
    basis: '启动瞬间发动机抖动会通过机脚传到车身',
    confirm: '原地启动用听诊器听机脚附近，看异响是否随转速变化',
    ruleOut: '机脚无裂纹、怠速无抖动且异响与转速无关'
  }],
  steps: [
    { type: 'ask_owner', text: '冷车启动和热车启动都有这个声音吗' },
    { type: 'road_test', text: '路试重点听低速起步时异响是否重现' }
  ],
  missingInfo: '还没确认冷热车差异'
};

const SUGGESTION_ARGS = {
  checks: [{ name: '发动机机脚胶检查', part: '发动机支架', purpose: '验证机脚老化导致的共振异响', method: 'visual' }]
};

test('runAgent 诊断场景：先出结构化诊断再出加查建议卡，诊断随回复返回并保存', async () => {
  const fake = fakeServices(baseOrder({
    ownerRequest: '启动时底盘有异响',
    inspectionItems: [{ id: 'i1', name: '异响', checklistKey: 'road_noise', groupName: '路试', result: 'abnormal', note: '启动时有嗡嗡的异响' }]
  }));
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return { content: '', toolCalls: [{ id: 'call_1', function: { name: 'diagnose_precheck', arguments: JSON.stringify(DIAGNOSIS_ARGS) } }] };
    }
    if (turn === 2) {
      return { content: '', toolCalls: [{ id: 'call_2', function: { name: 'add_precheck_suggestions', arguments: JSON.stringify(SUGGESTION_ARGS) } }] };
    }
    return { content: '先看诊断卡，重点怀疑机脚胶。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '帮我诊断一下'
  }, { db: store.db, services: fake.services, callModel, confirmSecret: 'sec' });

  assert.equal(result.diagnosis.symptomSummary, DIAGNOSIS_ARGS.symptomSummary);
  assert.equal(result.diagnosis.causes.length, 1);
  assert.equal(result.diagnosis.causes[0].ruleOut, DIAGNOSIS_ARGS.causes[0].ruleOut);
  assert.equal(result.diagnosis.steps.length, 2);
  result.diagnosis.steps.forEach((step) => assert.ok(step.label, '诊断步骤展示文案由服务端统一给出，前端对话壳只渲染'));
  assert.equal(result.diagnosis.missingInfo, DIAGNOSIS_ARGS.missingInfo);
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.confirmations[0].tool, 'add_precheck_suggestions');
  assert.match(result.confirmations[0].preview, /怎么查：目视/);
  assert.equal(fake.calls.updateInspection.length, 0, '店员未确认前不加查、不写清单');

  const saved = store.saved.find((row) => row.role === 'ai');
  assert.equal(saved.payload.diagnosis.symptomSummary, DIAGNOSIS_ARGS.symptomSummary);
});

test('runAgent 只出加查建议卡时自动要求补齐诊断，不允许只回执式回复', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  const injected = [];
  let turn = 0;
  const callModel = async ({ messages }) => {
    turn += 1;
    const last = messages[messages.length - 1];
    if (last && last.role === 'user' && /diagnose_precheck/.test(String(last.content))) injected.push(String(last.content));
    if (turn === 1) {
      return { content: '', toolCalls: [{ id: 'call_1', function: { name: 'add_precheck_suggestions', arguments: JSON.stringify(SUGGESTION_ARGS) } }] };
    }
    if (turn === 2) return { content: '已在对话框生成建议卡，请点采用并加入清单。', toolCalls: [] };
    if (turn === 3) {
      return { content: '', toolCalls: [{ id: 'call_3', function: { name: 'diagnose_precheck', arguments: JSON.stringify(DIAGNOSIS_ARGS) } }] };
    }
    return { content: '先看诊断卡。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '帮我诊断一下'
  }, { db: store.db, services: fake.services, callModel, confirmSecret: 'sec' });

  assert.ok(injected.length >= 1, '缺诊断时必须要求模型补齐');
  assert.equal(result.diagnosis.symptomSummary, DIAGNOSIS_ARGS.symptomSummary);
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.reply, '先看诊断卡。');
});

test('runAgent 模型在调用工具那轮写的分析文字不会被丢掉', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '症状归纳：启动时底盘嗡嗡异响。可能是机脚胶老化，也可能是排气管干涉。',
        toolCalls: [{ id: 'call_1', function: { name: 'read_order', arguments: '{}' } }]
      };
    }
    return { content: '', toolCalls: [] };
  };
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '帮我诊断一下'
  }, { db: store.db, services: fake.services, callModel });

  assert.match(result.reply, /机脚胶老化/);
  assert.match(result.reply, /排气管干涉/);
});

test('diagnose_precheck 排查步骤支持 lift（举升检查），不再因枚举不符报错', () => {
  const fake = fakeServices(baseOrder());
  const tools = require('../src/services/agent/workflow-tools').createWorkflowTools({
    orderId: 'o1', auth: AUTH, services: fake.services, messageId: 'm1'
  });
  const tool = tools.find((t) => t.name === 'diagnose_precheck');
  const args = {
    symptomSummary: '启动时底盘异响',
    causes: [{ title: '发动机机脚胶老化', basis: '启动瞬间响', confirm: '举升检查机脚胶', ruleOut: '机脚完好' }],
    steps: [{ type: 'lift', text: '举升车辆检查发动机机脚胶及排气管吊耳' }]
  };
  assert.equal(validateArguments(tool, args), '');
});

test('回复提到采用并加入清单但未生成确认卡时：运行时先催模型补调工具', async () => {
  const fake = fakeServices(baseOrder());
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'c1',
          function: {
            name: 'diagnose_precheck',
            arguments: JSON.stringify({
              symptomSummary: '车主反馈启动时底盘异响',
              causes: [{ title: '发动机机脚胶老化或损坏', basis: '启动扭矩大', confirm: '举升检查机脚胶裂纹', ruleOut: '机脚胶完好' }],
              steps: [{ type: 'lift', text: '举升检查发动机机脚胶' }]
            })
          }
        }]
      };
    }
    if (turn === 2) {
      return { content: '已生成诊断分析。若需加入清单，请点击对话框中的「采用并加入清单」。', toolCalls: [] };
    }
    if (turn === 3) {
      return {
        content: '',
        toolCalls: [{
          id: 'c2',
          function: {
            name: 'add_precheck_suggestions',
            arguments: JSON.stringify({
              checks: [{ name: '发动机机脚胶检查', part: '发动机机脚', purpose: '排查机脚胶老化', method: 'lift' }]
            })
          }
        }]
      };
    }
    return { content: '建议补充 1 项检查，点下方「采用并加入清单」才会加进清单。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '重新诊断' }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'confirm-secret'
  });
  assert.equal(result.confirmations.length, 1, '最终只有一张确认卡');
  assert.equal(result.confirmations[0].tool, 'add_precheck_suggestions');
  assert.equal(result.confirmations[0].args.checks[0].name, '发动机机脚胶检查');
  assert.equal(result.diagnosis.steps[0].type, 'lift');
  assert.equal(result.changed, false, '未确认前不落库');
});

test('模型反复只说不调工具时：服务端兜底补一张真实可验签的待确认卡，绝不落库', async () => {
  const fake = fakeServices(baseOrder());
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        toolCalls: [{
          id: 'c1',
          function: {
            name: 'diagnose_precheck',
            arguments: JSON.stringify({
              symptomSummary: '车主反馈启动时底盘异响',
              causes: [
                { title: '发动机机脚胶老化或损坏', basis: '启动扭矩大', confirm: '举升检查机脚胶裂纹、塌陷或漏油', ruleOut: '机脚胶完好' },
                { title: '底盘悬挂衬套或连接件松动', basis: '震动异响', confirm: '举升用撬棍检查衬套旷量', ruleOut: '连接紧固' }
              ],
              steps: [
                { type: 'lift', text: '举升检查发动机机脚胶' },
                { type: 'lift', text: '举升检查底盘悬挂衬套' },
                { type: 'teardown', text: '拆下油底壳检查内部' }
              ]
            })
          }
        }]
      };
    }
    return { content: '已生成诊断分析，建议重点排查机脚胶。若需加入清单，请点击对话框中的「采用并加入清单」。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '重新诊断' }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'confirm-secret'
  });
  assert.equal(result.confirmations.length, 1);
  const card = result.confirmations[0];
  assert.equal(card.tool, 'add_precheck_suggestions');
  const names = card.args.checks.map((c) => c.name);
  assert.deepEqual(names, ['发动机机脚胶检查', '底盘悬挂衬套检查']);
  assert.equal(card.args.checks[0].method, 'lift');
  assert.ok(card.args.checks.every((c) => !c.name.includes('油底壳')), '拆检内容不进普通加查');
  const verified = verifyConfirmation(card.token, { orderId: 'o1', storeId: STORE, secret: 'confirm-secret' });
  assert.ok(verified, '确认卡 token 可验签');
  assert.equal(verified.t, 'add_precheck_suggestions');
  assert.equal(result.changed, false, '兜底只出待确认卡，不改清单');
  assert.equal(store.saved[store.saved.length - 1].payload.confirmations.length, 1, '落库消息也带确认卡');
});

test('没有诊断卡可提炼时，虚假「采用并加入清单」引导文案会被清洗', async () => {
  const fake = fakeServices(baseOrder());
  const store = fakeDb();
  const callModel = async () => ({
    content: '建议先做排查。若需加入清单，请点击对话框中的「采用并加入清单」。',
    toolCalls: []
  });
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'quote', text: '怎么查' }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'confirm-secret'
  });
  assert.equal(result.confirmations.length, 0);
});

test('店员明确要求把检查项写入页面时：运行时强制催模型补调建议卡工具，不能只复述检查项', async () => {
  const fake = fakeServices(baseOrder({
    ownerRequest: '启动时底盘有异响',
    inspectionItems: [{ id: 'i1', name: '异响', checklistKey: 'road_noise', groupName: '路试', result: 'abnormal', note: '启动时有嗡嗡的异响' }]
  }));
  const store = fakeDb();
  const injected = [];
  let turn = 0;
  const callModel = async ({ messages }) => {
    turn += 1;
    const last = messages[messages.length - 1];
    if (last && last.role === 'user' && /明确要求把检查项写入页面/.test(String(last.content))) injected.push(String(last.content));
    if (turn === 1) {
      return { content: '', toolCalls: [{ id: 'call_1', function: { name: 'diagnose_precheck', arguments: JSON.stringify(DIAGNOSIS_ARGS) } }] };
    }
    if (turn === 2) {
      return { content: '可以补这两项：1. 机脚胶检查 2. 排气管吊耳检查。要不要我生成建议卡？', toolCalls: [] };
    }
    if (turn === 3) {
      return { content: '', toolCalls: [{ id: 'call_2', function: { name: 'add_precheck_suggestions', arguments: JSON.stringify(SUGGESTION_ARGS) } }] };
    }
    return { content: '已整理成建议卡，点下方「采用并加入清单」后才会加入预检清单。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '你帮我把检查项写到页面中' }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'sec'
  });
  assert.ok(injected.length >= 1, '明确写入意图必须触发补调工具，而不是停在复述检查项');
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.confirmations[0].tool, 'add_precheck_suggestions');
  assert.equal(result.changed, false, '确认卡未点击前不落库');
});

test('店员明确要求写入页面但模型反复只复述检查项时：服务端兜底补真实建议卡', async () => {
  const fake = fakeServices(baseOrder({
    ownerRequest: '启动时底盘有异响',
    inspectionItems: [{ id: 'i1', name: '异响', checklistKey: 'road_noise', groupName: '路试', result: 'abnormal', note: '启动时有嗡嗡的异响' }]
  }));
  const store = fakeDb();
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) {
      return { content: '', toolCalls: [{ id: 'call_1', function: { name: 'diagnose_precheck', arguments: JSON.stringify(DIAGNOSIS_ARGS) } }] };
    }
    return { content: '要补的检查项是：发动机机脚胶检查、排气管吊耳检查。', toolCalls: [] };
  };
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '把刚才生成的检查项写入页面' }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'sec'
  });
  assert.equal(result.confirmations.length, 1, '模型不调工具也必须出现真实建议卡');
  assert.equal(result.confirmations[0].tool, 'add_precheck_suggestions');
  assert.match(result.reply, /采用并加入清单/);
  assert.ok(result.confirmations[0].args.checks.length >= 1);
  assert.equal(result.changed, false);
});

test('通用明确改动意图守卫跨节点生效：报价节点只复述不调写工具也会被要求立即调用对应工具', async () => {
  const { runToolLoop } = require('../src/services/agent/runtime');
  const quoteTool = {
    name: 'set_quote_meta',
    title: '设置报价说明',
    node: 'quote',
    readOnly: false,
    parameters: { type: 'object', properties: { changeReason: { type: 'string' } }, required: ['changeReason'], additionalProperties: false },
    execute: async (args) => ({ ok: true, receipt: `已修改报价说明：${args.changeReason}` })
  };
  const injected = [];
  let turn = 0;
  const outcome = await runToolLoop({
    messages: [{ role: 'user', content: '帮我把报价说明改成含工时费' }],
    tools: [quoteTool],
    advertisedTools: [quoteTool],
    ctx: { node: 'quote', userText: '帮我把报价说明改成含工时费' },
    callModel: async ({ messages }) => {
      turn += 1;
      const last = messages[messages.length - 1];
      if (last && last.role === 'user' && /明确要求你实际改动/.test(String(last.content))) injected.push(String(last.content));
      if (turn === 1) return { content: '报价说明可以写成含工时费，这样表达更清楚。', toolCalls: [] };
      if (turn === 2) return { content: '', toolCalls: [{ id: 'c1', function: { name: 'set_quote_meta', arguments: JSON.stringify({ changeReason: '含工时费' }) } }] };
      return { content: '已改好报价说明。', toolCalls: [] };
    }
  });
  assert.ok(injected.length >= 1, '其他节点明确要求改动时必须催模型调用写工具');
  assert.ok(injected[0].includes('set_quote_meta'));
  assert.equal(outcome.events.length, 1);
  assert.equal(outcome.events[0].ok, true);
  assert.equal(outcome.events[0].readOnly, false);
});

test('对话入口不抢先把页面诉求写服务端；明确跨节点指令按需开放目标节点写工具', async () => {
  const fake = fakeServices(baseOrder({ ownerRequest: '刹车异响' }));
  const store = fakeDb();
  let seenTools = [];
  let seenPrompt = '';
  const callModel = async ({ messages, tools }) => {
    seenTools = (tools || []).map((tool) => tool.name);
    seenPrompt = String((messages && messages[0] && messages[0].content) || '');
    return { content: '好的，需要拆检授权时直接告诉我部位。', toolCalls: [] };
  };
  await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '帮我发起拆检授权，部位是启动机',
    page: { node: 'precheck', fields: { demand: '底盘启动时有异响（页面还没保存）' } }
  }, { db: store.db, services: fake.services, callModel, confirmSecret: 'sec' });

  assert.equal(fake.calls.updateIntake.length, 0, '页面文字只作为上下文，不得在对话入口自动写服务端');
  assert.ok(seenTools.includes('create_teardown_authorization'), '明确跨节点指令应临时开放拆检写工具');
  assert.equal(seenTools.includes('add_quote_lines'), false, '只开放命中的目标业务域');
  assert.match(seenPrompt, /本轮跨节点办理已临时开放写工具：拆检/);
});

test('跨节点纯咨询不扩域：报价页问要不要拆检，不开放拆检写工具', async () => {
  const fake = fakeServices(baseOrder({
    quotes: [{ id: 'q1', status: 'confirmed', totalYuan: 300, items: [] }]
  }));
  const store = fakeDb();
  let seenTools = [];
  const callModel = async ({ tools }) => {
    seenTools = (tools || []).map((tool) => tool.name);
    return { content: '先看现有非拆检依据，再决定要不要拆检。', toolCalls: [] };
  };
  await runAgent(AUTH, { orderId: 'o1', node: 'quote', text: '要不要拆检', page: { node: 'quote', summary: '报价页' } }, {
    db: store.db, services: fake.services, callModel, confirmSecret: 'sec'
  });
  assert.equal(seenTools.includes('create_teardown_authorization'), false);
});

test('AI 助手达到门店当月轮数上限后直接拦截，不调模型也不落对话', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  const countCalls = [];
  const db = Object.assign({}, store.db, {
    assistantMessage: Object.assign({}, store.db.assistantMessage, {
      count: async (args) => {
        countCalls.push(args);
        return 500;
      }
    })
  });
  let modelCalls = 0;
  const result = await runAgent(AUTH, {
    orderId: 'o1',
    node: 'precheck',
    text: '帮我看下这个故障'
  }, {
    db,
    services: fake.services,
    callModel: async () => { modelCalls += 1; return { content: '不该调用', toolCalls: [] }; },
    now: new Date('2026-12-15T04:00:00.000Z')
  });

  assert.equal(result.aiUsed, false);
  assert.equal(result.quotaExceeded, true);
  assert.equal(result.notice, NOTICE_QUOTA_EXHAUSTED);
  assert.equal(modelCalls, 0, '超限后不得调用模型');
  assert.equal(store.saved.length, 0, '超限的请求不记入对话');
  assert.equal(countCalls.length, 1);
  assert.equal(countCalls[0].where.storeId, STORE);
  assert.equal(countCalls[0].where.role, 'user');
  assert.equal(countCalls[0].where.createdAt.gte.toISOString(), '2026-11-30T16:00:00.000Z');
  assert.equal(countCalls[0].where.createdAt.lt.toISOString(), '2026-12-31T16:00:00.000Z');
});

test('AI 助手轮数按北京时间自然月统计：跨月清零，未达上限正常对话', async () => {
  const fake = fakeServices();
  const store = fakeDb();
  const rows = [];
  const db = Object.assign({}, store.db, {
    assistantMessage: Object.assign({}, store.db.assistantMessage, {
      count: async ({ where }) => rows.filter((row) => row.storeId === where.storeId
        && row.role === where.role
        && row.createdAt >= where.createdAt.gte
        && row.createdAt < where.createdAt.lt).length
    })
  });
  // 北京时间 2027-01-01 00:30，上月 12 月的 500 条不应计入新月份。
  const now = new Date('2026-12-31T16:30:00.000Z');
  for (let i = 0; i < 500; i += 1) {
    rows.push({ storeId: STORE, role: 'user', createdAt: new Date('2026-12-20T04:00:00.000Z') });
  }
  const result = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '新月份第一轮' }, {
    db,
    services: fake.services,
    callModel: async () => ({ content: '好的', toolCalls: [] }),
    now
  });
  assert.equal(result.aiUsed, true);
  assert.equal(store.saved.length, 2);

  // 本月（北京时间 1 月）已经用满 500 轮则拦截。
  for (let i = 0; i < 500; i += 1) {
    rows.push({ storeId: STORE, role: 'user', createdAt: new Date('2027-01-05T04:00:00.000Z') });
  }
  const blocked = await runAgent(AUTH, { orderId: 'o1', node: 'precheck', text: '第五零一轮' }, {
    db,
    services: fake.services,
    callModel: async () => ({ content: '不该调用', toolCalls: [] }),
    now
  });
  assert.equal(blocked.aiUsed, false);
  assert.equal(blocked.quotaExceeded, true);
  assert.equal(blocked.notice, NOTICE_QUOTA_EXHAUSTED);
});