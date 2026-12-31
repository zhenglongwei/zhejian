// 统一对话内核：不绑定节点、不绑定供应商。
// 模型可连续调用注册表里的工具，写操作直接落库并带回执，
// 需确认的动作只生成确认单交回界面，由确认接口执行，模型不能自行放行。
const { findTool, validateArguments } = require('./registry');

const DEFAULT_MAX_STEPS = 8;
const MAX_COMPANION_RETRIES = 2;
const MAX_SUGGESTION_GUIDE_RETRIES = 2;
// 回复里出现这些字样时，界面必须真的有对应确认卡；否则就是模型在引导店员点不存在的按钮。
const MISSING_CONFIRM_BUTTON_RE = /采用并加入清单|点击[^。\n]{0,20}(?:建议卡|确认卡)/;
// 店员明确要求把检查项写入页面/加进预检清单：必须立即生成加查建议卡，不能只复述检查项或反问要不要生成。
function explicitPrecheckWriteIntent(text) {
  const raw = String(text || '').replace(/\s+/g, '');
  if (!raw || /(?:不要|不用|别|无需)(?:写入|写到|加到|加进|放进|写进)/.test(raw)) return false;
  return /(?:把|将)[^。！？\n]{0,24}(?:检查项|检查项目|检查内容|检测项|这些项|这些检查|这些|刚才的?|生成的?|上面的?|建议(?:项|检查)?|项目)[^。！？\n]{0,16}(?:写|加|放|存|填|录)/.test(raw)
    || /(?:写|加|放|存|填|录)(?:入|到|进|上)[^。！？\n]{0,10}(?:页面|预检清单|预检|清单)/.test(raw)
    || /(?:帮我把|给我把|麻烦把)[^。！？\n]{0,24}(?:检查|项|建议)[^。！？\n]{0,12}(?:写|加|放|填|录)[^。！？\n]{0,10}(?:页面|清单|预检)/.test(raw);
}

// 通用的明确改动意图（跨所有节点）：店员让 AI 实际改工单/报价/施工/竣工等，不是提问或让 AI 解释。
const WRITE_INTENT_ACTION_RE = /(写入|写到|写进|加到|加进|加上|加入|添加|新增|追加|改成|改为|改价|修改|设成|设为|设置|标记|标为|标成|记为|记一下|记好|记录下来|保存|提交|发起|派工|指派|安排|开始|开工|完工|完成|通过|发布|生成|删除|删掉|移除|结算|收款|交车|归档|登记|上传|绑定|开单|报价|撤回|撤销)/;
function explicitWriteIntent(text) {
  const raw = String(text || '').replace(/\s+/g, '');
  if (!raw || /[?？]$/.test(raw)) return false;
  if (/(?:不要|不用|别|先别|暂不|暂时不|无需|还没|没有|不想)(?:写入|写到|加|改|设|标|记|保存|提交|发起|派工|安排|开始|完成|通过|发布|生成|删|结算|收款|交车|归档|登记)/.test(raw)) return false;
  if (/(看看|看一下|查一下|检查一下|对不对|对吗|什么意思|怎么|如何|能不能|可不可以|是否|要不要|该不该|为什么|为啥|是什么|吗)/.test(raw)) return false;
  const cleaned = raw.replace(/(刚才|刚刚|之前|已经|你刚|上一条|上面)(?:生成|记录|保存|改|写|说|提到|给|建议)的?/g, '');
  const imperative = /(帮我|给我|替我|请|麻烦|直接|立即|马上|现在|把|将)/.test(cleaned);
  return imperative && WRITE_INTENT_ACTION_RE.test(cleaned);
}
const MAX_TOOL_RESULT_CHARS = 24000;
// 只收“动作性写入”动词：完成/通过/齐全/记录结果/开工/完工/结算/交车这类是状态描述，不是本轮写了工单；
// 状态类假完成由下面 STAGE_CLAIM_GUARDS 按确认卡精确拦截，避免把“检测已全部完成”误判成假写入。
const WRITE_CLAIM_VERBS = '写入|记为|记好|记下|记录好|记录为|保存|设置|发出|发起|登记|绑定|更新|添加|删除|修改|提交|发布|派工|生成';
const UNBACKED_WRITE_CLAIM = new RegExp(
  `(?:已将|已把|已成功|已(?:经)?(?:帮你|为你|为您|给您|给你)[^。，,\\n]{0,24}?(?:${WRITE_CLAIM_VERBS})|已[为对在给][^。，,\\n]{0,30}?(?:${WRITE_CLAIM_VERBS})|已经[把将为对给][^。，,\\n]{0,30}?(?:${WRITE_CLAIM_VERBS})|已(?:${WRITE_CLAIM_VERBS})|已经(?:${WRITE_CLAIM_VERBS}))`
);

// 高特异性“出确认卡却谎称已执行”声明：对应工具只生成了确认卡（未真正执行）时，不许说成已落库/已加入清单。
const STAGE_CLAIM_GUARDS = [
  { tool: 'complete_precheck', label: '完成预检', re: /(已完成预检|已把预检做完|已经完成预检)/ },
  { tool: 'issue_quote', label: '生成报价单', re: /(已生成报价单|已保存报价单|已创建报价单|报价单已生成)/ },
  { tool: 'settle_order', label: '结算收款', re: /(已完成结算|结算已完成|已结清车款)/ },
  { tool: 'handover_order', label: '交车归档', re: /(已完成交车|已交车给车主)/ },
  { tool: 'add_precheck_suggestions', label: '建议项加入清单', re: /(已加进清单|已加入预检清单|已经加进清单)/ }
];

// 返回未兑现的写入声明说明；无问题返回 ''。确认卡只代表待店员确认，不算业务已执行。
function unbackedClaimLabel(content, events, confirmations, options = {}) {
  const text = String(content || '').trim();
  if (!text) return '';
  const allEvents = Array.isArray(events) ? events : [];
  const executedNames = new Set(allEvents
    .filter((event) => event && event.ok && !event.readOnly)
    .map((event) => event.name));
  const confirmationTools = new Set((confirmations || []).map((item) => item && item.tool));
  const hasExecutedWrite = executedNames.size > 0;
  for (const rule of STAGE_CLAIM_GUARDS) {
    if (!executedNames.has(rule.tool) && confirmationTools.has(rule.tool) && rule.re.test(text)) return rule.label;
  }
  // 状态陈述（如“预检已完成”）与有真实依据的卡片生成声明豁免：都不算模型刚执行了落库写入。
  let residual = text.replace(/预检已完成|预检已经做完了?/g, '');
  if (allEvents.some((event) => event && event.ok && event.name === 'diagnose_precheck')) {
    residual = residual.replace(/已(?:经)?生成[^。！？\n]{0,6}(?:诊断分析|诊断卡)|(?:诊断分析|诊断卡)已(?:经)?生成/g, '');
  }
  if (confirmations && confirmations.length) {
    residual = residual.replace(/已(?:经)?生成[^。！？\n]{0,6}(?:确认卡|建议卡)|(?:确认卡|建议卡)已(?:经)?生成/g, '');
  }
  if (hasExecutedWrite) return '';
  // 店员只是问状态/核对进度时，回答里描述“当前已记录/已绑定/已授权”等既成事实不算假写入；
  // 只有“我/帮你刚做了写入”这类自称本轮动作的表述才仍按假写入拦截。
  if (options.allowStateDescription) {
    const personalAction = /(?:帮你|为你|给您|给你|我已|刚才|刚刚)[^。！？\n]{0,14}(?:写入|写到|改成|改为|记好|记为|记录好|保存|绑定|发出|发布|生成|添加|删除|设置|提交|派工|发起|登记)/.test(residual);
    if (!personalAction) return '';
  }
  if (confirmations && confirmations.length) {
    // 只有待确认卡、没有任何已执行写入时，声称业务已写入而没说明是确认卡，属于把待确认说成已完成。
    return UNBACKED_WRITE_CLAIM.test(residual) ? '待确认事项被说成已完成' : '';
  }
  return UNBACKED_WRITE_CLAIM.test(residual) ? '任何工单改动' : '';
}

function fallbackForUnbackedClaim(events, confirmations) {
  if (confirmations && confirmations.length) {
    return '确认卡已经生成，等你点击确认后才会正式执行，目前还没有完成落库。';
  }
  const doneReceipts = (events || [])
    .filter((event) => event && event.ok && !event.readOnly && event.receipt)
    .map((event) => event.receipt);
  if (doneReceipts.length) {
    return `实际已完成的操作是：${doneReceipts.slice(0, 3).join('；')}。其余刚才提到的改动还没有执行。`;
  }
  return '刚才那次回复只是文字说明，实际没有执行写入，工单记录没有改动。需要记哪一项，可以直接再说一次。';
}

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

// 超长回执不能直接把 data 全丢掉（模型会误以为查不到信息），保留顶层字段、渐进压缩数组与长文本。
function shrinkLongestArraysAndStrings(value, budget) {
  const trimmedArrays = new Set();
  let text = JSON.stringify(value);
  for (let round = 0; round < 40 && text.length > budget; round += 1) {
    let changed = false;
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      Object.keys(node).forEach((key) => {
        if (key === 'receipt' || key === 'truncated' || key === 'truncationNote') return;
        const child = node[key];
        if (Array.isArray(child) && child.length > 3 && !trimmedArrays.has(child)) {
          node[key] = child.slice(0, Math.ceil(child.length / 2));
          trimmedArrays.add(node[key]);
          changed = true;
        } else if (typeof child === 'string' && child.length > 600) {
          node[key] = `${child.slice(0, Math.ceil(child.length / 2))}…`;
          changed = true;
        } else if (child && typeof child === 'object') {
          visit(child);
        }
      });
    };
    visit(value.data || value);
    if (!changed) break;
    text = JSON.stringify(value);
  }
  return value;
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
  let fitted;
  try {
    fitted = JSON.parse(text);
  } catch (error) {
    fitted = { ok: !!(result && result.ok) };
  }
  shrinkLongestArraysAndStrings(fitted, MAX_TOOL_RESULT_CHARS - 160);
  fitted.truncated = true;
  fitted.truncationNote = '回执过长，部分长列表或长文本已缩减保留前半部分（其余字段仍在）；如需省略项可用更精确的工具或参数查询。';
  return JSON.stringify(fitted);
}

// 确认卡声明了配套工具时（如加查建议必须先有诊断分析），本轮还没有配套工具的成功输出就返回它的名字。
function missingCompanionTool(tools, confirmations, events) {
  for (const confirmation of confirmations || []) {
    const tool = findTool(tools, confirmation && confirmation.tool);
    const companion = tool && tool.companionTool;
    if (!companion) continue;
    if ((events || []).some((event) => event.name === companion && event.ok)) continue;
    return companion;
  }
  return '';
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
  // advertisedTools 只控制每轮发给模型的工具目录（注意力减负）；执行与权限仍按完整 tools 注册表判定。
  const advertisedTools = Array.isArray(options.advertisedTools) ? options.advertisedTools : tools;
  const callModel = options.callModel;
  const ctx = options.ctx || {};
  const maxSteps = Math.max(1, Math.min(Number(options.maxSteps) || DEFAULT_MAX_STEPS, 20));
  if (typeof callModel !== 'function') throw new Error('runToolLoop 需要 callModel');

  const events = [];
  const confirmations = [];
  const usedIds = new Set();
  let lastContent = '';
  // 模型在调用工具的那一轮里写的分析文字：末轮没再写正文时用它兜底，避免分析被丢掉。
  let lastToolStepContent = '';
  let stepCount = 0;
  let claimGuardRetried = false;
  // 虚假确认按钮引导最多纠正两次：优先让模型补调 add_precheck_suggestions，仍不调则交由上层兜底。
  let suggestionGuideRetries = 0;
  // 通用明确改动意图最多催两次：覆盖预检之外的其他节点，避免模型只复述内容不调用写工具。
  let explicitWriteRetries = 0;
  const MAX_EXPLICIT_WRITE_RETRIES = 2;
  // 配套输出最多催两次：出建议卡后催一次，末轮只回回执再催一次，仍缺就按现状返回。
  let companionRetries = 0;
  let extraSteps = 0;

  for (let step = 0; step < maxSteps + extraSteps; step += 1) {
    stepCount = step + 1;
    const response = await callModel({ messages, tools: advertisedTools }) || {};
    const content = typeof response.content === 'string' ? response.content : '';
    const rawCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    lastContent = content;
    if (rawCalls.length && content.trim()) lastToolStepContent = content;

    if (!rawCalls.length) {
      const hasSuggestionConfirmation = confirmations.length > 0;
      const wantsPrecheckWrite = ctx.node === 'precheck' && explicitPrecheckWriteIntent(ctx.userText);
      if (!hasSuggestionConfirmation && suggestionGuideRetries < MAX_SUGGESTION_GUIDE_RETRIES
        && (wantsPrecheckWrite || MISSING_CONFIRM_BUTTON_RE.test(content))) {
        suggestionGuideRetries += 1;
        extraSteps += 1;
        messages.push({ role: 'assistant', content });
        messages.push({
          role: 'user',
          content: `${wantsPrecheckWrite ? '店员本轮已明确要求把检查项写入页面/加进预检清单，不能反问要不要生成，也不能只把检查项再念一遍。' : ''}你刚才的回复让店员点击「采用并加入清单」或建议卡，但你没有调用 add_precheck_suggestions，对话框里根本没有这张确认卡和按钮！请立即二选一：1）确实建议补充不拆件检查项：现在调用 add_precheck_suggestions 工具（检查项数量与格式以工具参数要求为准，method 只能是 visual/lift/road，只能拆检确认的原因不要塞进普通加查项）生成真实确认卡，然后再简短说明点下方「采用并加入清单」才会加进清单；2）不打算生成确认卡：重写回复正文，删掉所有「采用并加入清单」「点击建议卡」等字眼，只保留诊断分析和排查建议。`
        });
        continue;
      }
      const genericWriteIntent = explicitWriteIntent(ctx.userText);
      const hasWriteOutcome = confirmations.length > 0 || events.some((event) => event && event.ok && !event.readOnly);
      const writeTools = (advertisedTools || []).filter((t) => t && !t.readOnly);
      if (genericWriteIntent && !hasWriteOutcome && writeTools.length
        && !(wantsPrecheckWrite && suggestionGuideRetries >= MAX_SUGGESTION_GUIDE_RETRIES)
        && explicitWriteRetries < MAX_EXPLICIT_WRITE_RETRIES) {
        explicitWriteRetries += 1;
        extraSteps += 1;
        messages.push({ role: 'assistant', content });
        messages.push({
          role: 'user',
          content: `店员本轮明确要求你实际改动（原话：「${String(ctx.userText || '').slice(0, 120)}」），但系统没有收到任何写操作成功回执或确认卡。当前可用写工具：${writeTools.slice(0, 12).map((t) => `${t.name}（${t.title || t.name}）`).join('、')}。能办就立即调用对应写工具办理（需确认的会生成确认卡），再简短回复；如果当前节点/权限办不了或缺少必要信息，请直接说明缺什么，不要只复述内容或把未做的事说成已做。`
        });
        continue;
      }
      const statusQuestionText = String(ctx.userText || '');
      const allowStateDescription = !explicitWriteIntent(statusQuestionText)
        && !(ctx.node === 'precheck' && explicitPrecheckWriteIntent(statusQuestionText))
        && /[?？]|核对|查看|看看|看一下|查一下|检查一下|状态|进度|哪些|什么情况|是否|有没有|吗/.test(statusQuestionText);
      const claimIssue = unbackedClaimLabel(content, events, confirmations, { allowStateDescription });
      if (claimIssue && !claimGuardRetried) {
        claimGuardRetried = true;
        // 补上重试预算，避免在最后一个 step 触发 continue 后直接跳出循环、把原假声明当结果返回。
        extraSteps += 1;
        messages.push({ role: 'assistant', content });
        const hadOnlyReadCalls = (events || []).some((event) => event && event.ok && event.readOnly)
          && !(events || []).some((event) => event && event.ok && !event.readOnly);
        messages.push({
          role: 'user',
          content: claimIssue === '任何工单改动'
            ? (hadOnlyReadCalls
              ? '你刚才的回复把自己的只读查询结果说成了已经完成工单改动，但本轮没有任何写入成功（只读查询不算改动）。请实际调用对应写工具办理后再回复；如果只是陈述当前状态没有改东西，请明确说明“只是查看，没有改动”。'
              : '你刚才的回复没有任何工具调用，但文字里声称已经完成改动。请实际调用对应工具完成后再简短回复，不要只回复文字；如果不需要改动，请如实说明没有改动。')
            : `你刚才的回复声称了尚未真正执行完成的事项（${claimIssue}），但系统没有对应的工具执行成功回执（待确认卡不算已执行）。请现在调用对应工具办理（需确认的会生成确认卡），或如实改写为待确认/未执行说明，不要编造已完成。`
        });
        continue;
      }
      if (claimIssue) {
        return {
          reply: fallbackForUnbackedClaim(events, confirmations),
          events,
          confirmations,
          steps: stepCount,
          stopped: 'final'
        };
      }
      // 末轮只回了回执、配套输出仍缺：同样要求补齐。
      const missingCompanion = missingCompanionTool(tools, confirmations, events);
      if (missingCompanion && companionRetries < MAX_COMPANION_RETRIES) {
        companionRetries += 1;
        extraSteps += 1;
        messages.push({ role: 'assistant', content });
        messages.push({
          role: 'user',
          content: `这一轮还没有调用 ${missingCompanion}：请先调用它给出结构化诊断（症状归纳、可能原因、排查方案），再简短回复店员；不要只回复「已生成建议卡」这类回执。`
        });
        continue;
      }
      return {
        reply: content.trim() ? content : lastToolStepContent,
        events,
        confirmations,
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
        } else if (tool.requiresConfirmation || await evaluateConfirmWhen(tool, parsed.value, ctx)) {
          const created = typeof ctx.createConfirmation === 'function'
            ? await ctx.createConfirmation(tool, parsed.value, ctx)
            : null;
          const signedArgs = created && typeof created === 'object' && created.args && typeof created.args === 'object'
            ? created.args : parsed.value;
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
            args: signedArgs
          };
          if (created && typeof created === 'object' && created.expiresAt) confirmation.expiresAt = created.expiresAt;
          confirmations.push(confirmation);
          result = {
            ok: false,
            needsConfirmation: true,
            preview,
            message: '该操作需要店员在界面上确认后才会执行，请先向店员说明并等待确认，不能当作已完成。'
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
      if (tool && result && result.needsConfirmation) {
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

    // 确认卡缺配套输出（如只出了加查建议、没有诊断分析）：要求模型补齐，不允许只回执式回复。
    const missingCompanion = missingCompanionTool(tools, confirmations, events);
    if (missingCompanion && companionRetries < MAX_COMPANION_RETRIES) {
      companionRetries += 1;
      extraSteps += 1;
      messages.push({
        role: 'user',
        content: `这一轮还没有调用 ${missingCompanion}：请先调用它给出结构化诊断（症状归纳、可能原因、排查方案），再简短回复店员；不要只回复「已生成建议卡」这类回执。`
      });
      continue;
    }

    if (step + 1 >= maxSteps + extraSteps) {
      return {
        reply: unbackedClaimLabel(lastContent, events, confirmations)
          ? fallbackForUnbackedClaim(events, confirmations)
          : (lastContent.trim() ? lastContent : lastToolStepContent),
        events,
        confirmations,
        steps: stepCount,
        stopped: 'max_steps'
      };
    }
  }

  return {
    reply: unbackedClaimLabel(lastContent, events, confirmations)
      ? fallbackForUnbackedClaim(events, confirmations)
      : (lastContent.trim() ? lastContent : lastToolStepContent),
    events,
    confirmations,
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
    if (event.undo) action.undo = event.undo;
    if (event.data && typeof event.data === 'object') action.data = event.data;
    if (event.missing && event.missing.length) action.missing = event.missing;
    return action;
  });
}

async function evaluateConfirmWhen(tool, args, ctx) {
  if (typeof tool.confirmWhen !== 'function') return false;
  try {
    return !!(await tool.confirmWhen(args, ctx));
  } catch (error) {
    return true;
  }
}

module.exports = {
  runToolLoop,
  publicActions,
  unbackedClaimLabel,
  MISSING_CONFIRM_BUTTON_RE,
  explicitPrecheckWriteIntent,
  explicitWriteIntent,
  parseArguments,
  stringifyResult,
  DEFAULT_MAX_STEPS
};
