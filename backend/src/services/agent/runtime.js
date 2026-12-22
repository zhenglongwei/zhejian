// 统一对话内核：不绑定节点、不绑定供应商。
// 模型可连续调用注册表里的工具；草稿类工具立即执行并带回执，
// 需确认的动作只生成确认单交回界面，由确认接口执行，模型不能自行放行。
const { findTool, validateArguments } = require('./registry');

const DEFAULT_MAX_STEPS = 8;
const MAX_TOOL_RESULT_CHARS = 6000;

function normalizeCall(call, step, index, usedIds) {
  const raw = call && typeof call === 'object' ? call : {};
  const fn = raw.function && typeof raw.function === 'object' ? raw.function : {};
  const name = String(raw.name || fn.name || '').trim();
  let id = String(raw.id || '').trim();
  if (!id) id = `call_${step + 1}_${index + 1}`;
  let suffix = 1;
  let uniqueId = id;
  while (usedIds.has(uniqueId)) {
    uniqueId = `${id}_${suffix}`;
    suffix += 1;
  }
  usedIds.add(uniqueId);
  return {
    id: uniqueId,
    name,
    rawArguments: raw.arguments !== undefined ? raw.arguments : fn.arguments
  };
}

function parseArguments(rawArguments) {
  if (rawArguments === undefined || rawArguments === null || rawArguments === '') {
    return { ok: true, value: {} };
  }
  if (typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return { ok: true, value: rawArguments };
  }
  if (typeof rawArguments !== 'string') {
    return { ok: false, error: '工具参数格式不正确' };
  }
  try {
    const parsed = JSON.parse(rawArguments);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '工具参数必须是对象' };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, error: '工具参数不是合法 JSON' };
  }
}

function assistantToolMessage(content, calls) {
  return {
    role: 'assistant',
    content: content || '',
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: typeof call.rawArguments === 'string'
          ? call.rawArguments
          : JSON.stringify(call.rawArguments || {})
      }
    }))
  };
}

function stringifyResult(result) {
  let text;
  try {
    text = JSON.stringify(result);
  } catch (error) {
    text = JSON.stringify({ ok: false, error: '操作结果无法序列化' });
  }
  if (typeof text !== 'string') return JSON.stringify({ ok: false, error: '操作结果为空' });
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  return JSON.stringify({
    ok: !!(result && result.ok),
    receipt: result && result.receipt ? result.receipt : '',
    error: result && result.error ? result.error : '',
    truncated: true
  });
}

function eventOf(step, tool, args, result) {
  const event = {
    step,
    name: tool ? tool.name : args.name,
    title: tool ? tool.title : '',
    node: tool ? tool.node : '',
    readOnly: tool ? tool.readOnly : false,
    ok: !!(result && result.ok),
    receipt: result && result.receipt ? result.receipt : '',
    error: result && result.error ? result.error : '',
    cues: result && Array.isArray(result.cues) ? result.cues : []
  };
  if (args && args.args) event.args = args.args;
  if (result && result.data && typeof result.data === 'object') event.data = result.data;
  if (result && result.undo) event.undo = result.undo;
  if (result && result.missing && result.missing.length) event.missing = result.missing;
  if (result && result.needsConfirmation) event.pendingConfirmation = true;
  if (result && result.deferred) event.deferred = true;
  return event;
}

/**
 * @param {object} options
 * @param {Array} options.messages 供应商格式的消息列表（system/user/history）
 * @param {Array} options.tools defineTool 生成的工具列表
 * @param {Function} options.callModel ({ messages, tools }) => { content, toolCalls }
 * @param {object} options.ctx 工具与确认回调上下文
 */
async function runToolLoop(options = {}) {
  const messages = Array.isArray(options.messages) ? options.messages.slice() : [];
  const tools = Array.isArray(options.tools) ? options.tools : [];
  const callModel = options.callModel;
  const ctx = options.ctx || {};
  const maxSteps = Math.max(1, Math.min(Number(options.maxSteps) || DEFAULT_MAX_STEPS, 20));
  if (typeof callModel !== 'function') throw new Error('runToolLoop 需要 callModel');

  const events = [];
  const confirmations = [];
  const deferredActions = [];
  const usedIds = new Set();
  let lastContent = '';
  let stepCount = 0;

  for (let step = 0; step < maxSteps; step += 1) {
    stepCount = step + 1;
    const response = await callModel({ messages, tools }) || {};
    const content = typeof response.content === 'string' ? response.content : '';
    const rawCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    lastContent = content;

    if (!rawCalls.length) {
      return {
        reply: content,
        events,
        confirmations,
        deferredActions,
        steps: stepCount,
        stopped: 'final'
      };
    }

    const calls = rawCalls.map((call, index) => normalizeCall(call, step, index, usedIds));
    messages.push(assistantToolMessage(content, calls));

    for (const call of calls) {
      const tool = findTool(tools, call.name);
      const parsed = parseArguments(call.rawArguments);
      let result;
      let eventArgs = {};

      if (!tool) {
        result = { ok: false, error: `没有这个操作：${call.name}` };
      } else if (!parsed.ok) {
        result = { ok: false, error: parsed.error };
      } else {
        eventArgs = parsed.value;
        const validationError = validateArguments(tool, parsed.value);
        const denied = !validationError && tool.permission && typeof ctx.authorizeTool === 'function'
          ? ctx.authorizeTool(tool)
          : '';
        if (validationError) {
          result = { ok: false, error: validationError };
        } else if (denied) {
          result = { ok: false, error: denied };
        } else if (tool.requiresConfirmation) {
          const created = typeof ctx.createConfirmation === 'function'
            ? await ctx.createConfirmation(tool, parsed.value, ctx)
            : null;
          const token = created && typeof created === 'object' ? created.token : (created || '');
          const preview = created && typeof created === 'object' && created.preview
            ? created.preview
            : (tool.preview ? tool.preview(parsed.value) : tool.title);
          const confirmation = {
            token: token || '',
            tool: tool.name,
            title: tool.title,
            node: tool.node,
            preview,
            args: parsed.value
          };
          if (created && typeof created === 'object' && created.expiresAt) confirmation.expiresAt = created.expiresAt;
          confirmations.push(confirmation);
          result = {
            ok: false,
            needsConfirmation: true,
            preview,
            message: '该操作需要店员在界面上确认后才会执行，请先向店员说明并等待确认，不能当作已完成。'
          };
        } else if (typeof ctx.shouldDeferAction === 'function' && ctx.shouldDeferAction(tool, parsed.value, ctx)) {
          const created = typeof ctx.createDeferredAction === 'function'
            ? await ctx.createDeferredAction(tool, parsed.value, ctx)
            : {};
          const detail = created && typeof created === 'object' ? created : {};
          const label = typeof ctx.nodeLabel === 'function' ? ctx.nodeLabel(tool.node) : tool.node;
          deferredActions.push({
            tool: tool.name,
            title: tool.title,
            node: tool.node,
            preview: detail.preview || (tool.preview ? tool.preview(parsed.value) : tool.title),
            args: parsed.value,
            eventIndex: events.length
          });
          result = {
            ok: false,
            deferred: true,
            node: tool.node,
            message: `该操作归属于「${label || tool.node}」页面，已安排跳转到该页面后再执行；执行完成前不能当作已完成。`
          };
        } else {
          try {
            result = await tool.execute(parsed.value, ctx);
          } catch (error) {
            result = { ok: false, error: (error && error.message) || '操作失败' };
          }
          if (!result || typeof result !== 'object') {
            result = result === undefined ? { ok: true } : { ok: true, data: result };
          }
        }
      }

      const event = eventOf(step, tool, { name: call.name, args: eventArgs }, result);
      if (tool && tool.requiresConfirmation && result && result.needsConfirmation) {
        const confirmation = confirmations[confirmations.length - 1];
        if (confirmation) confirmation.eventIndex = events.length;
      }
      events.push(event);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: stringifyResult(result)
      });
    }

    if (step + 1 >= maxSteps) {
      return {
        reply: lastContent,
        events,
        confirmations,
        deferredActions,
        steps: stepCount,
        stopped: 'max_steps'
      };
    }
  }

  return {
    reply: lastContent,
    events,
    confirmations,
    deferredActions,
    steps: stepCount,
    stopped: 'max_steps'
  };
}

function publicActions(events) {
  return (events || []).map((event) => {
    const action = {
      tool: event.name,
      title: event.title,
      node: event.node,
      readOnly: !!event.readOnly,
      ok: event.ok,
      receipt: event.receipt,
      cues: event.cues || []
    };
    if (event.error) action.error = event.error;
    if (event.pendingConfirmation) action.pendingConfirmation = true;
    if (event.deferred) action.deferred = true;
    if (event.undo) action.undo = event.undo;
    if (event.data && typeof event.data === 'object') action.data = event.data;
    if (event.missing && event.missing.length) action.missing = event.missing;
    return action;
  });
}

module.exports = {
  runToolLoop,
  publicActions,
  parseArguments,
  stringifyResult,
  DEFAULT_MAX_STEPS
};
