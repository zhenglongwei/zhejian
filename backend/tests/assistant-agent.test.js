const test = require('node:test');
const assert = require('node:assert/strict');

const { defineTool, validateArguments, toProviderTools } = require('../src/services/agent/registry');
const { runToolLoop } = require('../src/services/agent/runtime');
const { requestAgentModel } = require('../src/services/agent/model');
const { signConfirmation, verifyConfirmation, signAction, verifyAction, verifyUndo } = require('../src/services/agent/confirmation');
const precheck = require('../src/services/agent/precheck-capability');
const { runAgent, confirmAgentTool, executeAgentAction, undoAgentAction, listPending } = require('../src/services/agent/agent-service');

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
  assert.match(validateArguments(tool, { name: 'x', extra: 1 }), /不支持的参数 extra/);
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

test('预检记录：清单全名归一到固定项，举升组自动勾选举升并提示补照片', async () => {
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
  assert.deepEqual(result.data.missing, ['现场照片']);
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

test('确认执行后刷新同一条回复里剩余待执行动作的令牌并保留车主链接', async () => {
  const order = baseOrder({ updatedAt: '2026-12-22T10:00:00.000Z' });
  const fake = fakeServices(order);
  fake.services.orderService.updateInspection = async (orderId, payload) => {
    fake.calls.updateInspection.push({ orderId, payload });
    fake.state.order = baseOrder({ updatedAt: '2026-12-22T10:10:00.000Z' });
    return fake.state.order;
  };
  const store = fakeDb();
  const future = Date.now() + 60000;
  const confirmToken = signConfirmation({
    orderId: 'o1', storeId: STORE, tool: 'complete_precheck', args: {}, messageId: 'm_confirm', expiresAt: future
  }, { secret: 'sec' });
  const pendingToken = signAction({
    orderId: 'o1', storeId: STORE, tool: 'update_intake', args: { fuelLevel: '满箱' }, node: 'precheck',
    version: '2026-12-22T10:00:00.000Z', messageId: 'm_confirm', expiresAt: future
  }, { secret: 'sec' });
  await store.db.assistantMessage.create({
    data: {
      id: 'm_confirm',
      orderId: 'o1',
      storeId: STORE,
      node: 'precheck',
      role: 'ai',
      text: '',
      payload: {
        agent: true,
        actions: [],
        confirmations: [{
          tool: 'complete_precheck', title: '完成预检', node: 'precheck', preview: '完成预检并解锁报价',
          token: confirmToken, messageId: 'm_confirm', expiresAt: future
        }],
        pendingActions: [{
          tool: 'update_intake', title: '改接车信息', node: 'precheck', preview: '油量改成满箱',
          args: { fuelLevel: '满箱' }, token: pendingToken, messageId: 'm_confirm', expiresAt: future
        }]
      }
    }
  });
  const result = await confirmAgentTool(AUTH, { orderId: 'o1', token: confirmToken }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(result.ok, true);
  assert.equal(result.refreshedPending.length, 1);
  assert.equal(result.refreshedPending[0].previousToken, pendingToken);
  const verified = verifyAction(result.refreshedPending[0].token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(verified.u, '2026-12-22T10:10:00.000Z');
  const stored = store.byId.get('m_confirm').payload;
  assert.equal(stored.confirmations[0].status, 'done');
  assert.equal(stored.confirmations[0].token, undefined);
  assert.equal(stored.pendingActions[0].token, result.refreshedPending[0].token);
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
        }],
        pendingActions: []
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

test('跨页面动作令牌与确认单互不通用', () => {
  const action = signAction({
    orderId: 'o1',
    storeId: STORE,
    tool: 'update_precheck_item',
    args: { name: '远近光', result: 'normal' },
    node: 'precheck',
    version: '2026-12-22T10:00:00.000Z',
    messageId: 'm_1_abc'
  }, { secret: 'sec' });
  const verified = verifyAction(action, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(verified.t, 'update_precheck_item');
  assert.equal(verified.u, '2026-12-22T10:00:00.000Z');
  assert.equal(verified.n, 'precheck');
  assert.equal(verifyConfirmation(action, { orderId: 'o1', storeId: STORE, secret: 'sec' }), null);
  const confirm = signConfirmation({ orderId: 'o1', storeId: STORE, tool: 'complete_precheck', args: {} }, { secret: 'sec' });
  assert.equal(verifyAction(confirm, { orderId: 'o1', storeId: STORE, secret: 'sec' }), null);
});

test('对话内核把归属其他页面的写操作挂起并回传待执行动作', async () => {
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
    ctx: {
      node: 'precheck',
      nodeLabel: (target) => (target === 'quote' ? '报价' : target),
      shouldDeferAction: (tool) => tool.node !== 'any' && tool.node !== 'precheck',
      createDeferredAction: (tool) => ({ preview: tool.title })
    },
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
      return { content: '报价改动会带你到报价页执行。', toolCalls: [] };
    }
  });
  assert.deepEqual(executed, ['precheck']);
  assert.equal(result.deferredActions.length, 1);
  assert.equal(result.deferredActions[0].tool, 'write_quote_line');
  assert.equal(result.deferredActions[0].node, 'quote');
  assert.equal(result.events[0].deferred, true);
  assert.equal(result.events[0].ok, false);
  assert.equal(result.events[1].ok, true);
});

test('executeAgentAction 执行跨页面动作并拦截陈旧版本', async () => {
  const order = baseOrder({ updatedAt: '2026-12-22T10:00:00.000Z' });
  const fake = fakeServices(order);
  const store = fakeDb();
  const token = signAction({
    orderId: 'o1',
    storeId: STORE,
    tool: 'update_precheck_item',
    args: { name: '远近光', result: 'normal' },
    node: 'precheck',
    version: '2026-12-22T10:00:00.000Z',
    messageId: 'm_1734861600000_abc'
  }, { secret: 'sec' });

  const mismatch = await executeAgentAction(AUTH, { orderId: 'o1', token, node: 'quote' }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.nodeMismatch, true);
  assert.equal(fake.calls.updateInspection.length, 0);

  const result = await executeAgentAction(AUTH, { orderId: 'o1', token, node: 'precheck' }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(result.ok, true);
  assert.equal(result.tool, 'update_precheck_item');
  assert.equal(fake.calls.updateInspection.length, 1);
  assert.ok(result.cues.some((cue) => cue.type === 'focus'));

  fake.state.order = baseOrder({ updatedAt: '2026-12-22T10:05:00.000Z' });
  const stale = await executeAgentAction(AUTH, { orderId: 'o1', token, node: 'precheck' }, {
    db: store.db,
    services: fake.services,
    confirmSecret: 'sec'
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  assert.equal(fake.calls.updateInspection.length, 1);
  assert.match(stale.error, /页面内容已经变化/);
});

test('listPending 按归属节点取回仍有效的跨页面动作与确认单，过滤已处理和过期条目', async () => {
  const store = fakeDb();
  const future = Date.now() + 60000;
  await store.db.assistantMessage.create({
    data: {
      id: 'm_quote_reply',
      orderId: 'o1',
      storeId: STORE,
      node: 'quote',
      role: 'ai',
      text: '',
      payload: {
        agent: true,
        actions: [],
        pendingActions: [
          {
            tool: 'update_precheck_item', title: '记录预检项', node: 'precheck', preview: '记录远近光',
            args: { name: '远近光', result: 'normal' }, token: 'p_valid', messageId: 'm_quote_reply', expiresAt: future
          },
          {
            tool: 'update_precheck_item', title: '记录预检项', node: 'precheck', preview: '已执行',
            token: 'p_done', messageId: 'm_quote_reply', status: 'done', ok: true, receipt: '已记录', expiresAt: future
          },
          {
            tool: 'update_precheck_item', title: '记录预检项', node: 'precheck', preview: '过期',
            token: 'p_expired', messageId: 'm_quote_reply', expiresAt: Date.now() - 1000
          },
          {
            tool: 'issue_quote', title: '发送报价', node: 'quote', preview: '发送报价',
            token: 'p_other_node', messageId: 'm_quote_reply', expiresAt: future
          }
        ],
        confirmations: [
          {
            tool: 'complete_precheck', title: '完成预检', node: 'precheck', preview: '完成预检并解锁报价',
            token: 'c_valid', messageId: 'm_quote_reply', expiresAt: future
          },
          {
            tool: 'complete_precheck', title: '完成预检', node: 'precheck', preview: '已确认',
            token: 'c_done', messageId: 'm_quote_reply', status: 'done', ok: true, receipt: '预检完成', expiresAt: future
          }
        ]
      }
    }
  });
  const result = await listPending(AUTH, { orderId: 'o1', node: 'precheck' }, { db: store.db });
  assert.equal(result.pendingActions.length, 1);
  assert.equal(result.pendingActions[0].token, 'p_valid');
  assert.equal(result.pendingActions[0].messageId, 'm_quote_reply');
  assert.equal(result.pendingActions[0].originNode, 'quote');
  assert.equal(result.confirmations.length, 1);
  assert.equal(result.confirmations[0].token, 'c_valid');
  assert.equal(result.confirmations[0].messageId, 'm_quote_reply');
  await assert.rejects(
    () => listPending(AUTH, { orderId: 'o_missing', node: 'precheck' }, { db: store.db }),
    /维修单不存在/
  );
});

test('executeAgentAction 成功后把同一条回复里其余待执行动作的令牌刷新到新版本', async () => {
  const order = baseOrder({
    updatedAt: '2026-12-22T10:00:00.000Z',
    inspectionItems: [
      { id: 'i1', name: '远近光', checklistKey: 'light_low_high', groupName: '车外环检', result: 'unchecked', state: 'pending' }
    ]
  });
  const fake = fakeServices(order);
  fake.services.orderService.updateInspection = async (orderId, payload) => {
    fake.calls.updateInspection.push({ orderId, payload });
    fake.state.order = baseOrder({
      updatedAt: '2026-12-22T10:05:00.000Z',
      inspectionItems: order.inspectionItems
    });
    return fake.state.order;
  };
  const store = fakeDb();
  const future = Date.now() + 60000;
  const token1 = signAction({
    orderId: 'o1', storeId: STORE, tool: 'update_precheck_item',
    args: { name: '远近光', result: 'normal' }, node: 'precheck',
    version: '2026-12-22T10:00:00.000Z', messageId: 'm_batch', expiresAt: future
  }, { secret: 'sec' });
  const token2 = signAction({
    orderId: 'o1', storeId: STORE, tool: 'update_intake',
    args: { fuelLevel: '满箱' }, node: 'precheck',
    version: '2026-12-22T10:00:00.000Z', messageId: 'm_batch', expiresAt: future
  }, { secret: 'sec' });
  await store.db.assistantMessage.create({
    data: {
      id: 'm_batch',
      orderId: 'o1',
      storeId: STORE,
      node: 'quote',
      role: 'ai',
      text: '',
      payload: {
        agent: true,
        actions: [],
        confirmations: [],
        pendingActions: [
          {
            tool: 'update_precheck_item', title: '记录预检项', node: 'precheck', preview: '记录远近光正常',
            args: { name: '远近光', result: 'normal' }, token: token1, messageId: 'm_batch', expiresAt: future
          },
          {
            tool: 'update_intake', title: '改接车信息', node: 'precheck', preview: '油量改成满箱',
            args: { fuelLevel: '满箱' }, token: token2, messageId: 'm_batch', expiresAt: future
          },
          {
            tool: 'update_intake', title: '改接车信息', node: 'precheck', preview: '已过期',
            args: { fuelLevel: '半箱' }, token: 'expired_token', messageId: 'm_batch', expiresAt: Date.now() - 1000
          }
        ]
      }
    }
  });

  const first = await executeAgentAction(AUTH, { orderId: 'o1', token: token1, node: 'precheck' }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(first.ok, true);
  assert.equal(fake.calls.updateInspection.length, 1);
  assert.equal(first.refreshedPending.length, 1, '只刷新仍未执行且未过期的动作');
  const refreshed = first.refreshedPending[0];
  assert.equal(refreshed.tool, 'update_intake');
  assert.equal(refreshed.previousToken, token2);
  const verified = verifyAction(refreshed.token, { orderId: 'o1', storeId: STORE, secret: 'sec' });
  assert.equal(verified.u, '2026-12-22T10:05:00.000Z');
  assert.deepEqual(verified.a, { fuelLevel: '满箱' });
  assert.equal(verified.m, 'm_batch');
  assert.equal(verifyConfirmation(refreshed.token, { orderId: 'o1', storeId: STORE, secret: 'sec' }), null);

  const stored = store.byId.get('m_batch').payload.pendingActions;
  assert.equal(stored[0].status, 'done');
  assert.equal(stored[0].token, undefined);
  assert.equal(stored[0].receipt, '已把「远近光」记为正常');
  assert.equal(stored[1].token, refreshed.token);
  assert.equal(stored[2].token, 'expired_token', '过期令牌不被续期');

  const staleAttempt = await executeAgentAction(AUTH, { orderId: 'o1', token: token2, node: 'precheck' }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(staleAttempt.ok, false);
  assert.equal(staleAttempt.stale, true);
  assert.equal(fake.calls.updateIntake.length, 0);

  const second = await executeAgentAction(AUTH, { orderId: 'o1', token: refreshed.token, node: 'precheck' }, {
    db: store.db, services: fake.services, confirmSecret: 'sec'
  });
  assert.equal(second.ok, true);
  assert.equal(fake.calls.updateIntake.length, 1);
  assert.deepEqual(fake.calls.updateIntake[0].payload, { draft: true, fuelLevel: '满箱' });
  assert.equal(second.refreshedPending.length, 0);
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

test('发出报价先发布检查报告并清空草稿；主报价确认后只能走补充报价', async () => {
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
  for (const name of ['read_quote_state', 'add_quote_lines', 'update_quote_line', 'remove_quote_line', 'set_quote_meta', 'issue_quote']) {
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
  assert.match(issued.receipt, /检测报价单已发出（1 项，合计 480 元）/);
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

  // 主报价已确认：只能走补充报价，且需要增项原因与照片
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
  await assert.rejects(
    () => quote.issueQuote('o1', {}, AUTH, Object.assign({}, services2, {
      quoteService: { validateFeeSplits: realQuoteService.validateFeeSplits, saveAndIssue: async () => ({ quotes: [] }) },
      precheckReports: { publish: async () => ({}) }
    })),
    /增项原因/
  );
  await quote.setQuoteMeta('o1', { changeReason: '拆检发现刹车盘磨损超限' }, AUTH, services2);
  const supplementIssued = await quote.issueQuote('o1', {}, AUTH, Object.assign({}, services2, {
    quoteService: { validateFeeSplits: realQuoteService.validateFeeSplits, saveAndIssue: async (orderId, payload) => ({ quotes: [{ id: 'q_s', kind: payload.kind, status: 'sent', version: 1 }] }) },
    precheckReports: { publish: async () => ({}) }
  }));
  assert.equal(supplementIssued.ok, true);
  assert.match(supplementIssued.receipt, /补充报价已发出/);
  assert.equal(supplementIssued.data.kind, 'supplement');
});

test('确认单、跨页面动作、撤回三类令牌互不通用', () => {
  const { signUndo, verifyUndo } = require('../src/services/agent/confirmation');
  const confirm = signConfirmation({ orderId: 'o1', storeId: STORE, tool: 'issue_quote', args: {} }, { secret: 'sec' });
  const action = signAction({ orderId: 'o1', storeId: STORE, tool: 'update_intake', args: {}, node: 'precheck', version: 'v1', messageId: 'm_1' }, { secret: 'sec' });
  const undo = signUndo({ orderId: 'o1', storeId: STORE, node: 'quote', revision: 2, messageId: 'm_1' }, { secret: 'sec' });
  const opts = { orderId: 'o1', storeId: STORE, secret: 'sec' };
  assert.ok(verifyConfirmation(confirm, opts));
  assert.ok(verifyAction(action, opts));
  assert.ok(verifyUndo(undo, opts));
  assert.equal(verifyConfirmation(undo, opts), null);
  assert.equal(verifyAction(undo, opts), null);
  assert.equal(verifyUndo(confirm, opts), null);
  assert.equal(verifyUndo(action, opts), null);
});
