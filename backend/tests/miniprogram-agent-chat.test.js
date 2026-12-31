const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '../..');
const api = require('../../services/api');
const agentExecutor = require('../../utils/agent-executor');

function installWx(overrides = {}) {
  const store = {};
  const calls = { toasts: [], navigateTo: [], redirectTo: [], scrolls: [] };
  global.wx = Object.assign({
    getStorageSync(key) { return store[key]; },
    setStorageSync(key, value) { store[key] = value; },
    removeStorageSync(key) { delete store[key]; },
    showToast(options) { calls.toasts.push(options); },
    chooseMedia(options) { calls.media = options; },
    navigateTo(options) {
      calls.navigateTo.push(options.url);
      if (calls.navigateTo.length && calls.failNavigate) options.fail && options.fail({ errMsg: 'fail' });
      else options.success && options.success({});
    },
    redirectTo(options) {
      calls.redirectTo.push(options.url);
      options.success && options.success({});
    },
    createSelectorQuery() {
      const query = {
        select() { return query; },
        boundingClientRect() { return query; },
        selectViewport() { return query; },
        scrollOffset() { return query; },
        exec(callback) { if (callback) callback([{ top: 200 }, { scrollTop: 0 }]); }
      };
      return query;
    },
    pageScrollTo(options) { calls.scrolls.push(options); }
  }, overrides);
  return { calls, store };
}

function applyPatch(target, patch) {
  Object.keys(patch).forEach((key) => {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let node = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node[parts[i]] = node[parts[i]] || {};
      node = node[parts[i]];
    }
    node[parts[parts.length - 1]] = patch[key];
  });
}

function loadDefinition(relativePath, globalName) {
  let definition;
  global[globalName] = (config) => { definition = config; };
  const file = path.join(ROOT, relativePath);
  delete require.cache[require.resolve(file)];
  require(file);
  return definition;
}

function setupComponent(options = {}) {
  const wxState = installWx(options.wx);
  const definition = loadDefinition('components/agent-chat/index.js', 'Component');
  const comp = Object.assign({}, definition.methods);
  comp.data = JSON.parse(JSON.stringify(definition.data));
  comp.data.orderId = options.orderId || 'o_chat';
  comp.data.scene = options.scene || { node: 'precheck', focusItem: '', focusField: '', summary: '', ready: true };
  comp.properties = {};
  comp.events = [];
  comp.wxCalls = wxState.calls;
  comp.triggerEvent = function triggerEvent(name, detail) { comp.events.push({ name, detail }); };
  comp.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  comp._attached = true;
  comp._unloaded = false;
  return comp;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('动作回执带回的车主链接可在对话里复制路径', () => {
  const copied = [];
  const comp = setupComponent({
    orderId: 'o_chat_link',
    wx: {
      setClipboardData(options) {
        copied.push(options.data);
        if (options.success) options.success();
      }
    },
    scene: { node: 'quote', ready: true }
  });
  comp.setData({
    messages: [{ id: 'm_ai', role: 'ai', status: 'sending', text: '' }]
  });
  comp.finishMessage('m_ai', {
    aiUsed: true,
    reply: '报价单已生成，还没发给车主',
    changed: false,
    actions: [{
      tool: 'issue_quote',
      title: '生成报价单',
      node: 'quote',
      ok: true,
      receipt: '检测报价单已生成（1 项，合计 480 元），还没发给车主',
      data: { ownerLink: { scope: 'quote', path: '/pages/owner/quote/index?token=q1', expiresIn: 604800 } }
    }],
    confirmations: []
  }, 'quote');
  const action = comp.data.messages[0].agent.actions[0];
  assert.equal(action.ownerLink.scope, 'quote');
  assert.equal(action.ownerLink.path, '/pages/owner/quote/index?token=q1');
  comp.copyOwnerLink({ currentTarget: { dataset: { messageId: 'm_ai', kind: 'actions', index: 0 } } });
  assert.deepEqual(copied, ['/pages/owner/quote/index?token=q1']);
  assert.equal(comp.data.messages[0].agent.actions[0].ownerLinkCopied, true);
});

test('确认单在任意节点直接执行并显示车主链接，不跳转页面', async () => {
  const copied = [];
  const comp = setupComponent({
    orderId: 'o_chat_confirm_link',
    wx: {
      setClipboardData(options) {
        copied.push(options.data);
        if (options.success) options.success();
      }
    },
    scene: { node: 'precheck', ready: true }
  });
  const originalConfirm = api.agentConfirm;
  const confirmCalls = [];
  api.agentConfirm = async (orderId, token) => {
    confirmCalls.push({ orderId, token });
    return {
      ok: true,
      receipt: '诊断费已确认收款',
      data: { ownerLink: { scope: 'settlement', path: '/pages/owner/settlement/index?token=s1', expiresIn: 2592000 } }
    };
  };
  try {
    comp.setData({
      messages: [{
        id: 'm_ai',
        role: 'ai',
        status: 'done',
        text: '要确认收款吗？',
        agent: {
          actions: [],
          confirmations: [{
            tool: 'settle_order',
            title: '收款结算',
            node: 'settlement',
            nodeLabel: '结算',
            preview: '实收 200 元',
            token: 'confirm_1',
            status: 'waiting',
            statusText: '待执行',
            busy: false,
            receipt: '',
            error: ''
          }]
        }
      }]
    });
    comp.confirmAction({ currentTarget: { dataset: { messageId: 'm_ai', index: 0 } } });
    await flush();
    assert.equal(copied.length, 0);
    assert.deepEqual(confirmCalls, [{ orderId: 'o_chat_confirm_link', token: 'confirm_1' }]);
    assert.deepEqual(comp.wxCalls.navigateTo, [], '确认单在其他节点也直接执行，不跳转页面');
    assert.equal(comp.data.messages[0].agent.confirmations[0].status, 'done');
    assert.equal(comp.data.messages[0].agent.confirmations[0].ownerLink.path, '/pages/owner/settlement/index?token=s1');
    comp.copyOwnerLink({ currentTarget: { dataset: { messageId: 'm_ai', kind: 'confirmations', index: 0 } } });
    assert.deepEqual(copied, ['/pages/owner/settlement/index?token=s1']);
    assert.equal(comp.data.messages[0].agent.confirmations[0].ownerLinkCopied, true);
  } finally {
    api.agentConfirm = originalConfirm;
  }
});
test('统一对话壳发送消息带上页面场景，回执只回放非只读动作且不跳转页面', async () => {
  const comp = setupComponent({
    orderId: 'o_chat_send',
    scene: { node: 'precheck', focusItem: '刹车片', focusField: 'note', summary: '正在录入刹车片检查', ready: true }
  });
  const runCalls = [];
  const originalRun = api.agentRun;
  api.agentRun = async (orderId, payload) => {
    runCalls.push({ orderId, payload });
    return {
      node: 'precheck',
      aiUsed: true,
      reply: '已记下刹车片异常，记得补一张现场照片。',
      changed: true,
      actions: [
        {
          tool: 'update_precheck_item',
          title: '记录预检项',
          node: 'precheck',
          ok: true,
          receipt: '已记录：刹车片/刹车盘厚度（异常）',
          missing: ['补一张现场照片']
        },
        {
          tool: 'read_precheck_state',
          title: '查看预检状态',
          node: 'precheck',
          ok: true,
          readOnly: true,
          receipt: '已读取'
        }
      ],
      confirmations: []
    };
  };
  try {
    comp.onTextInput({ detail: { value: '左前刹车片只剩3毫米了' } });
    comp.send();
    assert.equal(comp.data.sending, true);
    assert.equal(comp.data.text, '');
    await flush();
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].orderId, 'o_chat_send');
    assert.equal(runCalls[0].payload.node, 'precheck');
    assert.equal(runCalls[0].payload.text, '左前刹车片只剩3毫米了');
    assert.deepEqual(runCalls[0].payload.page, {
      node: 'precheck',
      focusItem: '刹车片',
      focusField: 'note',
      summary: '正在录入刹车片检查'
    });
    assert.ok(runCalls[0].payload.userMessageId);
    assert.ok(runCalls[0].payload.replyMessageId);
    const aiMessage = comp.data.messages.find((message) => message.id === runCalls[0].payload.replyMessageId);
    assert.equal(aiMessage.status, 'done');
    assert.match(aiMessage.text, /刹车片异常/);
    assert.equal(aiMessage.agent.actions.length, 1, '只读动作不进入回执卡片');
    assert.equal(aiMessage.agent.actions[0].receipt, '已记录：刹车片/刹车盘厚度（异常）');
    assert.equal(aiMessage.agent.actions[0].missingText, '补一张现场照片');
    const actionEvent = comp.events.find((event) => event.name === 'agentactions');
    assert.ok(actionEvent, '应触发页面静默刷新事件');
    assert.equal(actionEvent.detail.results.length, 1);
    assert.equal(actionEvent.detail.results[0].ok, true);
    assert.equal(actionEvent.detail.changed, true);
    assert.deepEqual(comp.wxCalls.navigateTo, []);
    assert.deepEqual(comp.wxCalls.scrolls, []);
    assert.equal(comp.data.sending, false);
  } finally {
    api.agentRun = originalRun;
  }
});
test('AI 不可用或请求失败时展示失败提示，不触发成功动作回放', async () => {
  const comp = setupComponent({ orderId: 'o_chat_fail' });
  const originalRun = api.agentRun;
  api.agentRun = async () => ({
    node: 'precheck',
    aiUsed: false,
    notice: 'AI 暂不可用，请手工填写',
    reply: '',
    actions: [],
    confirmations: []
  });
  try {
    comp.onTextInput({ detail: { value: '记一下胎压不足' } });
    comp.send();
    await flush();
    const aiMessage = comp.data.messages.find((message) => message.role === 'ai');
    assert.equal(aiMessage.status, 'error');
    assert.equal(aiMessage.text, 'AI 暂不可用，请手工填写');
    assert.equal(comp.events.some((event) => event.name === 'agentactions'), false);
    assert.equal(comp.data.sending, false);

    api.agentRun = async () => { throw new Error('网络开小差了'); };
    comp.onTextInput({ detail: { value: '再试一次' } });
    comp.send();
    await flush();
    const failed = comp.data.messages[comp.data.messages.length - 1];
    assert.equal(failed.status, 'error');
    assert.equal(failed.text, '网络开小差了');
    assert.equal(comp.events.some((event) => event.name === 'agentactions'), false);
  } finally {
    api.agentRun = originalRun;
  }
});

test('AI 助手次数用完时展示提示并锁住输入区，再点发送不再请求', async () => {
  const comp = setupComponent({ orderId: 'o_chat_quota' });
  const originalRun = api.agentRun;
  let runCount = 0;
  api.agentRun = async () => {
    runCount += 1;
    return {
      node: 'precheck',
      aiUsed: false,
      quotaExceeded: true,
      notice: '本月 AI 助手次数已用完，下月 1 日恢复',
      reply: '',
      actions: [],
      confirmations: []
    };
  };
  try {
    comp.onTextInput({ detail: { value: '帮我看下这个故障' } });
    comp.send();
    await flush();
    const aiMessage = comp.data.messages.find((message) => message.role === 'ai');
    assert.equal(aiMessage.status, 'error');
    assert.equal(aiMessage.text, '本月 AI 助手次数已用完，下月 1 日恢复');
    assert.equal(comp.data.quotaExhausted, true);
    assert.equal(runCount, 1);

    comp.onTextInput({ detail: { value: '再试一次' } });
    comp.send();
    await flush();
    assert.equal(runCount, 1, '次数用完后不再发起请求');
    assert.equal(comp.wxCalls.toasts.length, 1);
    assert.equal(comp.wxCalls.toasts[0].title, '本月 AI 助手次数已用完，下月 1 日恢复');
  } finally {
    api.agentRun = originalRun;
  }
});

test('重进对话时恢复历史消息、卡片状态与过期令牌', async () => {
  const comp = setupComponent({ orderId: 'o_chat_history' });
  const originalMessages = api.assistantMessages;
  api.assistantMessages = async () => ({
    messages: [
      { id: 'm_user', role: 'user', text: '帮我完成预检', createdAt: '2026-12-22T09:00:00.000Z', photos: [] },
      {
        id: 'm_ai',
        role: 'ai',
        text: '还有两项没录，先补齐。',
        createdAt: '2026-12-22T09:00:02.000Z',
        photos: [],
        agent: {
          actions: [
            { tool: 'read_order', readOnly: true, ok: true, receipt: '已读取' },
            { tool: 'update_precheck_item', title: '记录预检项', node: 'precheck', ok: true, receipt: '已记录：远近光（异常）' }
          ],
          confirmations: [
            { tool: 'complete_precheck', title: '完成预检', node: 'precheck', preview: '完成预检并解锁报价', token: 'c_done', ok: true, receipt: '预检完成，可进入报价' },
            { tool: 'complete_precheck', title: '完成预检', node: 'precheck', preview: '完成预检并解锁报价', token: 'c_expired', expiresAt: Date.now() - 1000 }
          ]
        }
      }
    ]
  });
  try {
    await comp.loadMessages();
    assert.equal(comp.data.messages.length, 2);
    const ai = comp.data.messages[1];
    assert.equal(ai.agent.actions.length, 1);
    assert.equal(ai.agent.actions[0].readOnly, false);
    const confirmations = ai.agent.confirmations;
    assert.equal(confirmations[0].status, 'done');
    assert.equal(confirmations[0].statusText, '已执行');
    assert.equal(confirmations[0].token, '');
    assert.equal(confirmations[0].receipt, '预检完成，可进入报价');
    assert.equal(confirmations[1].status, 'expired');
    assert.equal(confirmations[1].statusText, '已过期');
    assert.equal(confirmations[1].token, '', '过期确认单不能再点');
    assert.equal(comp.collectWaitingPending, undefined);
  } finally {
    api.assistantMessages = originalMessages;
  }
});
test('确认卡片点确认后直接执行工具并更新状态，失败不显示已执行', async () => {
  const comp = setupComponent({ orderId: 'o_chat_confirm', scene: { node: 'precheck', ready: true } });
  const originalConfirm = api.agentConfirm;
  const confirmCalls = [];
  let response = {
    ok: true,
    tool: 'complete_precheck',
    receipt: '预检完成，可进入报价'
  };
  api.agentConfirm = async (orderId, token) => {
    confirmCalls.push({ orderId, token });
    return response;
  };
  try {
    comp.setData({
      messages: [{
        id: 'm_ai',
        role: 'ai',
        status: 'done',
        text: '要完成预检吗？',
        agent: {
          actions: [],
          confirmations: [{
            tool: 'complete_precheck',
            title: '完成预检',
            node: 'precheck',
            nodeLabel: '预检',
            preview: '完成预检并解锁报价',
            token: 'token_1',
            status: 'waiting',
            statusText: '待执行',
            busy: false,
            receipt: '',
            error: ''
          }]
        }
      }]
    });
    comp.confirmAction({ currentTarget: { dataset: { messageId: 'm_ai', index: 0 } } });
    assert.equal(comp.data.messages[0].agent.confirmations[0].busy, true);
    await flush();
    assert.deepEqual(confirmCalls, [{ orderId: 'o_chat_confirm', token: 'token_1' }]);
    assert.deepEqual(comp.wxCalls.navigateTo, []);
    const done = comp.data.messages[0].agent.confirmations[0];
    assert.equal(done.status, 'done');
    assert.equal(done.statusText, '已执行');
    assert.equal(done.busy, false);
    assert.equal(done.token, '');
    assert.equal(done.receipt, '预检完成，可进入报价');
    const event = comp.events.filter((row) => row.name === 'agentactions').pop();
    assert.equal(event.detail.changed, true);
    assert.equal(event.detail.results[0].ok, true);

    comp.setData({
      'messages[0].agent.confirmations': [{
        tool: 'complete_precheck',
        title: '完成预检',
        node: 'precheck',
        nodeLabel: '预检',
        preview: '完成预检并解锁报价',
        token: 'token_2',
        status: 'waiting',
        statusText: '待执行',
        busy: false,
        receipt: '',
        error: ''
      }]
    });
    response = { ok: false, error: '还有必检项未完成' };
    comp.confirmAction({ currentTarget: { dataset: { messageId: 'm_ai', index: 0 } } });
    await flush();
    const failed = comp.data.messages[0].agent.confirmations[0];
    assert.equal(failed.status, 'error');
    assert.equal(failed.statusText, '未执行');
    assert.equal(failed.error, '还有必检项未完成');
    assert.equal(failed.busy, false);
    const failedEvent = comp.events.filter((row) => row.name === 'agentactions').pop();
    assert.equal(failedEvent.detail.changed, false);
    assert.equal(failedEvent.detail.results[0].ok, false);
  } finally {
    api.agentConfirm = originalConfirm;
  }
});
test('新页面挂载时对话弹层默认收起（不自动盖住详情页），未发送文字跨组件重建仍保留', () => {
  const first = setupComponent({ orderId: 'o_chat_session' });
  const definition = loadDefinition('components/agent-chat/index.js', 'Component');
  // 复用已挂载的组件方法，重新走 attached 读取会话。
  first._attached = false;
  first.data.open = false;
  first.open = definition.methods.open;
  first.close = definition.methods.close;
  first.onTextInput = definition.methods.onTextInput;
  const originalMessages = api.assistantMessages;
  api.assistantMessages = async () => ({ messages: [] });
  try {
    first.data.scene = { node: 'precheck', ready: false };
    first.onTextInput({ detail: { value: '先记一笔' } });
    first.open();
    // 模拟上次在别的页面开着 AI 助手没关（storage 里 open:true），进入详情页重新挂载：
    definition.lifetimes.attached.call(first);
    assert.equal(first.data.open, false, '进入新页面弹层必须默认收起，绝不自动弹出盖住详情页');
    assert.equal(first.data.text, '先记一笔', '未发送草稿文字保留');
    first.open();
    assert.equal(first.data.open, true, '店员主动点击悬浮按钮才打开');
    first.close();
    assert.equal(first.data.open, false);
  } finally {
    api.assistantMessages = originalMessages;
  }
});

test('scene observer 防死循环回归：onSceneChange 绝不 setData 回写 scene property，只更新标题', () => {
  const comp = setupComponent({ orderId: 'o_chat_loop' });
  comp._lastNode = 'precheck';
  comp.loadMessages = async () => {};
  const writtenKeys = [];
  const originalSetData = comp.setData;
  comp.setData = function trackedSetData(patch, cb) {
    writtenKeys.push(...Object.keys(patch || {}));
    originalSetData.call(this, patch, cb);
  };
  for (let i = 0; i < 5; i += 1) {
    comp.onSceneChange({
      node: 'precheck',
      focusItem: i % 2 ? '' : '机油液位/油质',
      focusField: '',
      summary: `预检模式：快速；必检进度：${i}/13；异常：暂无`,
      fields: { demand: i % 2 ? '怠速抖动' : '' },
      ready: true
    });
  }
  assert.equal(writtenKeys.includes('scene'), false, 'observer 内 setData 不得包含 key scene，否则死循环卡死页面');
  assert.equal(comp.data.nodeLabel, '预检');
  assert.equal(comp.data.quickPrompts.length, 0, '对话壳不再本地内置节点快捷提问，统一由后端节点档案下发');
});

test('页面执行器按工单阶段推导对话节点，只保留节点标签映射', () => {
  assert.equal(agentExecutor.nodeLabel('quote'), '报价');
  assert.equal(agentExecutor.nodeLabel('delivery'), '交车');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'prechecking' }), 'precheck');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'quote_pending' }), 'quote');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'quote_rejected' }), 'quote');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'quote_ready' }), 'quote');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'supplement_ready' }), 'quote');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'supplement_pending' }), 'quote');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'assignment_pending' }), 'work');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'ready_to_start' }), 'work');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'repairing' }), 'work');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'rework' }), 'work');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'quality_pending' }), 'completion');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'completion_pending' }), 'completion');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'settlement_pending' }), 'settlement');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'paid' }), 'delivery');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'archived' }), 'delivery');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'diagnosis_delivery' }), 'delivery');
  assert.equal(agentExecutor.nodeForOrder({ workflowStatus: 'ended' }), 'delivery');
  assert.equal(agentExecutor.nodeForOrder({ precheckCompletedAt: null }), 'precheck');
  assert.equal(agentExecutor.nodeForOrder({ precheckCompletedAt: '2026-12-22T09:00:00.000Z' }), 'completion');
  assert.equal(agentExecutor.routeFor, undefined);
  assert.equal(agentExecutor.navigateToNode, undefined);
  assert.equal(agentExecutor.cuesFromResults, undefined);
});
test('预检页把页面状态与焦点同步进对话场景', () => {
  installWx();
  const definition = loadDefinition('pages/inspect/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.refreshGroupSummaries = () => {};
  page.syncItemPhotos = () => {};
  page.schedulePersistDraft = () => {};
  const built = page.buildChecklist([], true, false, false);
  page.setData({
    orderId: 'o1',
    order: { id: 'o1', updatedAt: '2026-12-22T10:00:00.000Z' },
    readOnly: false,
    checklist: built.checklist,
    extras: built.extras,
    photos: [],
    intake: { plate: '浙A12345', mileage: '42300 km', demand: '刹车异响' }
  });
  const light = page.allItems().find((item) => item.checklistKey === 'light_low_high');
  page.setResult({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: page.data.checklist[0].items.indexOf(light), result: 'abnormal' } } });
  const brake = page.allItems().find((item) => item.checklistKey === 'brake_thickness');
  const brakeGroup = page.data.checklist.findIndex((group) => group.items.includes(brake));
  page.setHandling({ currentTarget: { dataset: { list: 'checklist', gi: brakeGroup, ii: page.data.checklist[brakeGroup].items.indexOf(brake), handling: 'now' } } });
  const scene = page.buildAgentScene();
  assert.equal(scene.node, 'precheck');
  assert.equal(scene.ready, true);
  assert.match(scene.summary, /车牌 浙A12345/);
  assert.match(scene.summary, /异常 1 项：远近光/);
  assert.match(scene.summary, /举升：已举升/);
  assert.equal(scene.focusItem, '刹车片/刹车盘厚度');
  assert.equal(scene.focusField, 'handling');

  page.onFieldInput({
    currentTarget: { dataset: { field: 'intake.demand' } },
    detail: { value: '刹车异响，冷车明显' }
  });
  assert.equal(page.data.agentScene.focusField, '车主诉求');
  assert.match(page.data.agentScene.summary, /诉求 刹车异响，冷车明显/);
  assert.equal(page.data.agentScene.fields.demand, '刹车异响，冷车明显');
  delete global.Page;
});

test('对话壳透传页面诉求字段，后端 schema 保留 fields', async () => {
  const { agentRunSchema } = require('../src/schemas/agent');
  const parsed = agentRunSchema.parse({
    orderId: 'o1',
    text: '把预检项目全部标记为正常',
    page: { node: 'precheck', fields: { demand: '刹车有异响' } }
  });
  assert.equal(parsed.page.fields.demand, '刹车有异响');

  const comp = setupComponent({
    orderId: 'o_chat_fields',
    scene: {
      node: 'precheck',
      focusItem: '',
      focusField: '',
      summary: '接车：诉求 刹车有异响',
      fields: { demand: '刹车有异响' },
      ready: true
    }
  });
  const runCalls = [];
  const originalRun = api.agentRun;
  api.agentRun = async (orderId, payload) => {
    runCalls.push({ orderId, payload });
    return { node: 'precheck', aiUsed: true, reply: '收到', changed: false, actions: [], confirmations: [] };
  };
  try {
    comp.onTextInput({ detail: { value: '把预检项目全部标记为正常' } });
    comp.send();
    await flush();
    assert.equal(runCalls.length, 1);
    assert.deepEqual(runCalls[0].payload.page, {
      node: 'precheck',
      focusItem: '',
      focusField: '',
      summary: '接车：诉求 刹车有异响',
      fields: { demand: '刹车有异响' }
    });
  } finally {
    api.agentRun = originalRun;
  }
});

test('预检页收到动作回执静默刷新服务端结果，保留本地草稿只合并服务端改动，失败只提示原因', async () => {
  const wxState = installWx();
  const definition = loadDefinition('pages/inspect/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.refreshGroupSummaries = () => {};
  page.syncItemPhotos = () => {};
  page.schedulePersistDraft = () => {};
  page.reloadCalls = [];
  page.loadOrder = async (orderId, options) => {
    page.reloadCalls.push({ orderId, hasOnReady: !!(options && options.onReady), options: options || {} });
    if (options && options.onReady) options.onReady();
  };
  page.clearDraft = () => { page.draftCleared = true; };
  page.applyServerPrecheckChanges = () => { page.merged = true; };
  page.data.orderId = 'o1';
  try {
    await page.onAgentActions({
      detail: {
        results: [{ ok: false, stale: true, error: '页面内容已经变化，请重新告诉我你要做什么' }]
      }
    });
    assert.equal(page.draftCleared, undefined);
    assert.equal(page.reloadCalls.length, 0);
    assert.equal(page.playAgentCues, undefined);
    assert.match(wxState.calls.toasts[0].title, /重新告诉我/);
    assert.equal(wxState.calls.scrolls.length, 0);

    await page.onAgentActions({
      detail: {
        results: [{ ok: true, receipt: '已记录' }]
      }
    });
    assert.equal(page.draftCleared, undefined, '未完成预检时不能整份清掉页面未保存草稿');
    assert.equal(page.merged, true, '只把服务端真正改动的字段合并回页面变量');
    assert.equal(page.reloadCalls.length, 1);
    assert.equal(page.reloadCalls[0].hasOnReady, false);
    assert.equal(page.reloadCalls[0].options.keepLocalDraft, true);
    assert.equal(wxState.calls.scrolls.length, 0);
    assert.deepEqual(wxState.calls.navigateTo, []);
  } finally {
    delete global.Page;
  }
});
test('统一对话组件 WXML 标签配平并包含确认与动作回执卡片', () => {
  const file = path.join(ROOT, 'components/agent-chat/index.wxml');
  const source = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  const tagPattern = /<\/?([a-zA-Z][\w-]*)(?:\s[^<>]*?)?\/?>/g;
  let match;
  while ((match = tagPattern.exec(source))) {
    const token = match[0];
    const name = match[1];
    if (token.startsWith('<!') || token.endsWith('/>')) continue;
    if (token.startsWith('</')) {
      assert.equal(stack.pop(), name, '闭合标签 ' + name + ' 不匹配');
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], '存在未闭合标签');
  assert.match(source, /catchtap="confirmAction"/);
  assert.match(source, /采用并加入清单/, '加查建议确认卡主按钮文案为采用并加入清单');
  assert.match(source, /catchtap="cancelConfirm"/);
  assert.match(source, /agent-confirm/);
  assert.match(source, /copyOwnerLink/);
  assert.match(source, /historyView/);
  assert.equal(source.includes('agent-pending'), false, '待执行卡片已随跨页机制删除');
  assert.equal(source.includes('pendingActions'), false);
});

test('工单总览页按流程阶段给对话定节点：预检中不再落到质检', () => {
  installWx();
  const definition = loadDefinition('pages/order/detail/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.orderId = 'o1';
  page.setData({
    order: {
      id: 'o1', workflowStatus: 'prechecking', workflowLabel: '预检中',
      precheckCompletedAt: null, liftDone: false, demand: ''
    },
    inspectSummary: { total: 10, unchecked: 4, abnormal: 1 },
    quoteStatusText: '未报价',
    loading: false
  });
  const precheckScene = page.buildAgentScene();
  assert.equal(precheckScene.node, 'precheck');
  assert.equal(precheckScene.ready, true);
  assert.match(precheckScene.summary, /当前阶段：预检中/);
  assert.match(precheckScene.summary, /预检未完成/);
  assert.match(precheckScene.summary, /检查项已记 6\/10，异常 1/);
  assert.match(precheckScene.summary, /诉求未登记/);
  assert.equal(precheckScene.summary.includes('质检待提交'), false);

  page.setData({
    order: {
      id: 'o1', workflowStatus: 'prechecking', workflowLabel: '预检中',
      precheckCompletedAt: null, liftDone: false, demand: '底盘漏油'
    }
  });
  const precheckWithDemand = page.buildAgentScene();
  assert.equal(precheckWithDemand.node, 'precheck');
  assert.match(precheckWithDemand.summary, /诉求：底盘漏油/);

  page.setData({
    order: {
      id: 'o1', workflowStatus: 'quote_pending', workflowLabel: '报价待车主确认',
      mainQuote: { status: 'sent' }, demand: '底盘漏油'
    },
    quoteStatusText: '待车主确认'
  });
  const quoteScene = page.buildAgentScene();
  assert.equal(quoteScene.node, 'quote');
  assert.match(quoteScene.summary, /报价单状态：待车主确认/);
  assert.match(quoteScene.summary, /诉求：底盘漏油/);

  page.setData({
    order: {
      id: 'o1', workflowStatus: 'quality_pending', workflowLabel: '待质检',
      assignedToName: '李师傅', qualityStatus: 'rework', reworkReason: '刹车异响未解决'
    },
    workSummary: { total: 3, completed: 3 }
  });
  const qualityScene = page.buildAgentScene();
  assert.equal(qualityScene.node, 'completion');
  assert.match(qualityScene.summary, /施工人员：李师傅/);
  assert.match(qualityScene.summary, /竣工检验打回返工：刹车异响未解决/);
  assert.match(qualityScene.summary, /施工项 3\/3 已完工/);
  delete global.Page;
});

test('总览页收到动作回执只静默刷新，不把对话壳挤掉', async () => {
  const wxState = installWx();
  const definition = loadDefinition('pages/order/detail/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.orderId = 'o1';
  page.setData({ loading: false });
  page.refreshCalls = [];
  page.refresh = async (options) => { page.refreshCalls.push(options || {}); };
  try {
    await page.onAgentActions({ detail: { results: [{ ok: true }] } });
    assert.deepEqual(page.refreshCalls, [{ silent: true }]);
    assert.equal(page.data.loading, false);
    assert.deepEqual(wxState.calls.scrolls, []);
    assert.deepEqual(wxState.calls.navigateTo, []);
    await page.onAgentActions({ detail: { results: [{ ok: false, error: '还有必检项未完成' }] } });
    assert.equal(page.refreshCalls.length, 1);
    assert.equal(wxState.calls.toasts[0].title, '还有必检项未完成');
  } finally {
    delete global.Page;
  }
});

test('总览页静默刷新期间不进入加载态', async () => {
  installWx();
  const definition = loadDefinition('pages/order/detail/index.js', 'Page');
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    applyPatch(this.data, patch);
    if (callback) callback();
  };
  page.orderId = 'o1';
  page.setData({ loading: false });
  page.applyOrder = () => {};
  let resolveOrder;
  const originalGetOrder = api.getOrder;
  api.getOrder = () => new Promise((resolve) => { resolveOrder = resolve; });
  try {
    const pending = page.refresh({ silent: true });
    assert.equal(page.data.loading, false, '静默刷新不能卸载对话组件');
    resolveOrder({ id: 'o1' });
    await pending;
    assert.equal(page.data.loading, false);
  } finally {
    api.getOrder = originalGetOrder;
    delete global.Page;
  }
});
test('快捷提问：对话壳不内置节点业务问题，后端下发的快捷问题点一下直接发给 AI', () => {
  const comp = setupComponent({
    scene: { node: 'precheck', focusItem: '', focusField: '', summary: '必检进度：0/13；接车：诉求 未填', fields: { demand: '' }, ready: true }
  });
  const source = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.js'), 'utf8');
  assert.equal(source.includes('拟报价草稿'), false, '前端对话壳不得内置某个节点的快捷问题文案');
  assert.equal(source.includes('怎么问车主症状'), false, '预检业务问题也由后端节点档案下发');
  assert.equal(comp.data.quickPrompts.length, 0, '打开前不本地猜测业务问题');

  comp.data.quickPrompts = [{ label: '怎么问车主症状', prompt: '车主诉求还没写清楚，教我用三句大白话问清具体症状。' }];
  let sentText = '';
  comp.send = function send() { sentText = this.data.text; };
  comp.onQuickPrompt({ currentTarget: { dataset: { prompt: comp.data.quickPrompts[0].prompt } } });
  assert.equal(sentText, comp.data.quickPrompts[0].prompt, '点击 chip 直接把完整 prompt 走 send 发送');
  assert.equal(comp.data.text, comp.data.quickPrompts[0].prompt);

  // 正在回复时不重复发送并提示
  comp.data.sending = true;
  sentText = '';
  comp.onQuickPrompt({ currentTarget: { dataset: { prompt: '另一个问题' } } });
  assert.equal(sentText, '', 'sending 中不重复发送');
  assert.ok(comp.wxCalls.toasts.some((t) => /稍等/.test(t.title)));
});

test('快捷提问：对话壳模板节点去业务化，各节点兜底问题由后端节点档案统一提供', () => {
  const comp = setupComponent({ scene: { node: 'quote', focusItem: '', focusField: '', summary: '', ready: true } });
  assert.equal(typeof comp.refreshQuickPrompts, 'undefined', '不再保留前端本地节点问题生成器');

  const wxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  assert.match(wxml, /agent-quick-grid/);
  assert.match(wxml, /agent-quick-bar/);
  assert.match(wxml, /catchtap="onQuickPrompt"/);
});

test('快捷提问随上下文变化：打开对话框拉取贴合页面状态的提问，每轮回复后重新猜并替换', async () => {
  const comp = setupComponent({
    orderId: 'o_qp_live',
    scene: { node: 'precheck', focusItem: '', focusField: '', summary: '必检进度：2/13；异常：暂无；接车：诉求 怠速抖动', fields: { demand: '怠速抖动' }, ready: true }
  });
  const originalApi = api.agentQuickPrompts;
  const calls = [];
  let replyBatch = 0;
  api.agentQuickPrompts = async (orderId, payload) => {
    calls.push({ orderId, payload });
    replyBatch += 1;
    if (replyBatch === 1) {
      return { source: 'ai', items: [
        { label: '怠速抖怎么问诊', prompt: '怠速抖动怎么问清车主什么条件最明显' },
        { label: '机脚胶怎么查', prompt: '发动机机脚胶怎么检查坏没坏' },
        { label: '先查点火还是油压', prompt: '怠速抖动先查点火线圈还是机油压力' }
      ] };
    }
    return { source: 'ai', items: [
      { label: '火花塞怎么拆看', prompt: '火花塞拆下来怎么看积碳和间隙' },
      { label: '点火线圈怎么测', prompt: '点火线圈不拆怎么先测好坏' },
      { label: '换火花塞贵吗', prompt: '换一组火花塞大概多少钱工时多少' }
    ] };
  };
  try {
    comp.loadMessages = () => Promise.resolve();
    comp.open();
    await flush();
    await flush();
    assert.equal(comp.data.quickPrompts[0].label, '怠速抖怎么问诊', '打开后替换为贴合当前诉求的 AI 猜测');
    assert.equal(calls.length, 1, '首次打开只拉一次，不被历史加载重复触发');
    assert.equal(calls[0].payload.page.demand, '怠速抖动');

    // 发完一轮问答：AI 回复写进消息后立刻触发新一轮猜测
    comp.setData({ messages: [
      { id: 'u1', role: 'user', text: '怠速抖动怎么查', status: 'done' },
      { id: 'a1', role: 'ai', text: '', status: 'sending' }
    ] });
    comp.finishMessage('a1', { aiUsed: true, reply: '可能是火花塞间隙大或点火线圈漏电，建议先看火花塞。' }, 'precheck');
    assert.equal(comp.data.quickPrompts[0].label, '怠速抖怎么问诊', '对话壳不再本地拼装业务追问，先保留上一轮按钮等后端节点档案返回');
    await flush();
    await flush();
    assert.equal(calls.length, 2, '每轮问答结束重新拉取一次追问');
    assert.ok(calls[1].payload.messages.some((m) => m.text.includes('怠速抖动怎么查')), '第二次请求带上了本轮对话记录');
    assert.equal(comp.data.quickPrompts[0].label, '火花塞怎么拆看', 'AI 新猜测返回后替换按钮');
  } finally {
    api.agentQuickPrompts = originalApi;
  }
});

test('诊断分析随回复渲染成诊断卡：症状归纳、可能原因、排查方案、还缺信息都在', () => {
  const comp = setupComponent({ orderId: 'o_diag', scene: { node: 'precheck', ready: true } });
  comp.setData({ messages: [{ id: 'm_diag', role: 'ai', status: 'sending', text: '' }] });
  comp.finishMessage('m_diag', {
    aiUsed: true,
    reply: '先看诊断卡，重点怀疑机脚胶。',
    actions: [],
    confirmations: [],
    diagnosis: {
      symptomSummary: '启动时底盘嗡嗡异响，路试异响项已记异常',
      causes: [{
        title: '发动机机脚胶老化',
        basis: '启动瞬间发动机抖动会通过机脚传到车身',
        confirm: '原地启动用听诊器听机脚附近',
        ruleOut: '机脚无裂纹且异响与转速无关'
      }],
      steps: [
        { type: 'ask_owner', label: '补问车主', text: '冷热车启动都有吗' },
        { type: 'teardown', label: '拆检 · 需车主授权', text: '前面都排除了再拆检机脚' }
      ],
      missingInfo: '还没确认冷热车差异'
    }
  }, 'precheck');

  const diagnosis = comp.data.messages[0].agent.diagnosis;
  assert.ok(diagnosis, '诊断卡必须渲染出来');
  assert.equal(diagnosis.symptomSummary, '启动时底盘嗡嗡异响，路试异响项已记异常');
  assert.equal(diagnosis.causes.length, 1);
  assert.equal(diagnosis.causes[0].confirm, '原地启动用听诊器听机脚附近');
  assert.equal(diagnosis.steps.length, 2);
  assert.equal(diagnosis.steps[0].label, '补问车主');
  assert.equal(diagnosis.steps[1].type, 'teardown');
  assert.equal(diagnosis.missingInfo, '还没确认冷热车差异');

  const wxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  assert.match(wxml, /AI 诊断分析/);
  assert.match(wxml, /症状归纳/);
  assert.match(wxml, /可能原因/);
  assert.match(wxml, /排查方案/);
  assert.match(wxml, /还缺信息/);
  assert.match(wxml, /怎么算确认/);
  assert.match(wxml, /怎么算排除/);
});

test('没有诊断输出时不渲染诊断卡，旧的对话记录照常显示', () => {
  const comp = setupComponent({ orderId: 'o_nodiag', scene: { node: 'precheck', ready: true } });
  comp.setData({ messages: [{ id: 'm_plain', role: 'ai', status: 'sending', text: '' }] });
  comp.finishMessage('m_plain', { aiUsed: true, reply: '已记录。', actions: [], confirmations: [] }, 'precheck');
  assert.equal(comp.data.messages[0].agent, null, '既无动作也无诊断时不渲染结果区');
});

function attachFloatingComp(options = {}) {
  const comp = setupComponent(Object.assign({
    wx: Object.assign({
      getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, safeAreaInsets: { bottom: 0 } })
    }, options.wx || {}),
    orderId: options.orderId || 'o_fab'
  }, { orderId: options.orderId || 'o_fab' }));
  comp.data.fabBottom = options.fabBottom || '';
  comp.openCount = 0;
  comp.open = function openStub() { comp.openCount += 1; comp.setData({ open: true }); };
  return comp;
}

test('AI 悬浮球可拖动并吸附左右边缘、记住位置，拖动后不触发打开且拦截页面滚动', () => {
  const store = {};
  const wxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  assert.match(wxml, /catchtouchmove="onFabTouchMove"/);
  assert.match(wxml, /bindtouchstart="onFabTouchStart"/);
  assert.match(wxml, /bindtouchend="onFabTouchEnd"/);
  assert.match(wxml, /bindtap="onFabTap"/);
  assert.match(wxml, /fabStyle/);

  const comp = attachFloatingComp({
    wx: {
      getStorageSync: (key) => store[key],
      setStorageSync: (key, value) => { store[key] = value; }
    }
  });
  assert.equal(comp.data.fabStyle, '', '未拖动前保持 CSS 右下默认位置');

  // 默认起点：left=307, top=491（375-16-52，667-124-52），拖到左侧中部。
  comp.onFabTouchStart({ touches: [{ clientX: 333, clientY: 517 }] });
  comp.onFabTouchMove({ touches: [{ clientX: 60, clientY: 320 }] });
  assert.equal(comp.data.fabDragging, true);
  assert.match(comp.data.fabStyle, /left: 34px; top: 294px;/);
  comp.onFabTouchEnd();

  assert.equal(comp.data.fabDragging, false);
  assert.match(comp.data.fabStyle, /left: 12px; top: 294px;/, '左半边松手吸附左边缘 12px');
  assert.ok(store.agent_fab_dock_v1 && store.agent_fab_dock_v1.side === 'left', '位置已写入本地缓存');

  comp.onFabTap();
  assert.equal(comp.openCount, 0, '拖动结束后的 tap 不打开对话窗');
  assert.equal(comp.data.open, false);

  // 新页面实例恢复记忆位置在左边缘。
  const nextPageComp = attachFloatingComp({
    orderId: 'o_fab_next',
    wx: {
      getStorageSync: (key) => store[key],
      setStorageSync: (key, value) => { store[key] = value; }
    }
  });
  nextPageComp.restoreFabPosition();
  assert.match(nextPageComp.data.fabStyle, /left: 12px; top: 294px;/);
});

test('AI 悬浮球拖到右侧吸附右边缘并做上下边界保护，微小幅度的手抖仍视为点按', () => {
  const store = {};
  const comp = attachFloatingComp({
    fabBottom: 'calc(24px + env(safe-area-inset-bottom))',
    wx: {
      getStorageSync: (key) => store[key],
      setStorageSync: (key, value) => { store[key] = value; }
    }
  });
  // fabBottom 24px -> 默认 left=307, top=667-24-52=591；向下猛拖被限制在安全区内。
  comp.onFabTouchStart({ touches: [{ clientX: 330, clientY: 610 }] });
  comp.onFabTouchMove({ touches: [{ clientX: 330, clientY: 1200 }] });
  comp.onFabTouchEnd();
  comp.onFabTap(); // 真机 touchend 后微信会紧跟派发一次 tap，应被拦截掉
  assert.equal(comp.openCount, 0, '第一次拖动后的 tap 被拦截');
  assert.match(comp.data.fabStyle, /left: 311px; top: 595px;/, '吸附右边缘 12px，底部不贴死安全区');

  // 向上猛拖被限制在顶部安全线 64px 以下。
  comp.onFabTouchStart({ touches: [{ clientX: 330, clientY: 560 }] });
  comp.onFabTouchMove({ touches: [{ clientX: 100, clientY: -500 }] });
  comp.onFabTouchEnd();
  comp.onFabTap();
  assert.equal(comp.openCount, 0, '第二次拖动后的 tap 同样被拦截');
  assert.match(comp.data.fabStyle, /top: 64px;/, '顶部不越过导航栏安全线');
  assert.match(comp.data.fabStyle, /left: 12px;/);

  // 3px 以内手抖不当作拖动，点按正常打开。
  comp.onFabTouchStart({ touches: [{ clientX: 40, clientY: 80 }] });
  comp.onFabTouchMove({ touches: [{ clientX: 42, clientY: 81 }] });
  comp.onFabTouchEnd();
  comp.onFabTap();
  assert.equal(comp.openCount, 1, '未构成拖动的点按正常打开 AI 助手');
});

test('诊断卡拆检步骤的依据徽标独占正文下方一行，不被长正文挤成竖排', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(ROOT, 'components/agent-chat/index.wxss'), 'utf8');
  assert.match(wxml, /class="agent-diagnosis__body"[\s\S]*?agent-diagnosis__line[\s\S]*?agent-diagnosis__basis-tag/);
  assert.match(wxss, /\.agent-diagnosis__basis-tag\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(wxss, /\.agent-diagnosis__body\s*\{[^}]*min-width:\s*0/);
});