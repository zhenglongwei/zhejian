// 「猜你想问」动态快捷提问生成：根据当前页面状态与最近对话上下文，由模型给出店员下一步最可能想问的问题；
// 模型未配置/超时/返回异常时，用节点档案里的本地兜底（node-profiles.js），绝不退回永远不变的固定按钮。
// 本文件不包含任何节点业务内容：节点名称、要点提示与兜底问题都在节点档案里维护。
const config = require('../../config');
const { requestAgentModel } = require('./model');
const {
  resolveNode,
  labelOf,
  quickPromptHintOf,
  localPromptsOf
} = require('./node-profiles');
const { cleanText, extractKeywords, dedupeItems } = require('./quick-prompt-helpers');

function parseQuickPrompts(content) {
  const text = String(content || '').trim().replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!text) return [];
  const candidates = [];
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(text.slice(firstBracket, lastBracket + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
      if (list && list.length) return dedupeItems(list, 4);
    } catch (error) {
      // 尝试下一个候选片段
    }
  }
  return [];
}

function localQuickPrompts(input) {
  const source = input || {};
  const node = resolveNode(source.node || 'precheck');
  return localPromptsOf({
    node,
    summary: source.summary || '',
    demand: source.demand || '',
    focusItem: source.focusItem || '',
    messages: Array.isArray(source.messages) ? source.messages : [],
    hasPendingConfirm: !!source.hasPendingConfirm
  });
}

function buildPrompts(input) {
  const dialogLines = (input.messages || []).map((m, index) => {
    const who = m.role === 'ai' ? 'AI助手' : '店员';
    return `${index + 1}. ${who}：${m.text}`;
  }).join('\n');
  const system = [
    '你是汽修门店小程序里「AI助手」的「猜你想问」生成器。使用者是修车门店店员，干活忙、喜欢短句大白话。',
    '你的任务是根据【当前页面状态和工单进度】以及【最近的对话记录】，猜出店员此刻最想问、最顺手的 3 到 4 个下一步问题。',
    '只输出一个 JSON 对象：{"items":[{"label":"按钮短文字","prompt":"点按钮后发给AI的完整问题"}]}，不要 Markdown 代码块，不要任何解释。',
    '规则：',
    '1. label 是按钮上显示的字：4~10 个汉字，简短口语，绝对不要带书名号「」或省略号。不要每次都用「分析故障原因」「生成加查清单」这种放之四海皆准的套话，要把具体部位、症状或刚聊的事写进去（如「球头间隙怎么测」「油压低了要拆吗」「刹车异响先查哪」）。',
    '2. prompt 是店员点这个按钮后发给 AI 的完整问题：用店员第一人称口语（15~60字），把指代补全（写清具体部位或项目名，不要只写「这个」「它」让 AI 猜不到）。',
    '3. 首次打开还没有对话时：围绕当前页面真实状态猜——车主诉求（有具体故障词就紧扣这个词猜问诊、可能原因、先查哪项）、当前环节进度、已记录异常、当前关注的检查项。诉求是保养等常规服务时，猜保养检查重点和潜在隐患排查。',
    '4. 已有对话时：必须顺着【店员刚问的】和【AI刚答的】往下接一步！AI 刚给了几个原因方向 → 猜怎么验证其中某个具体方向；AI 刚建议路试/测某项数据/拆检 → 猜具体怎么操作、标准值是多少、不拆件怎么先确认；刚出了加查建议卡 → 可猜怎么挑选或先后顺序。绝不重复对话里已经问过的原话。',
    '5. 不要编造页面上没有的故障或进度。业务边界：普通仪器检测不强制要授权；拆检必须先走车主拆检授权；AI 只给建议由店员决定采用。',
    '6. 贴合「本环节要点」里描述的当前页面流程，不要猜当前页面已经不存在或已经改掉的旧入口（例如拆检页已经没有 AI 清单草稿，竣工检验不再做车容清洁核验）。'
  ].join('\n');
  const hint = input.nodeHint ? `本环节要点：${input.nodeHint}` : '';
  const user = [
    `当前环节：${input.nodeLabel || input.node || '预检'}`,
    hint,
    `页面状态摘要：${input.summary || '无'}`,
    `车主诉求：${input.demand || '未填写'}`,
    `当前关注的检查项：${input.focusItem || '无'}`,
    `是否有店员还没点击采用的建议卡：${input.hasPendingConfirm ? '有（建议卡正在等店员决定）' : '无'}`,
    '最近对话记录（由旧到新）：',
    dialogLines || '（暂无对话，店员刚打开对话框）',
    '请给出此刻最贴情境的 4 个「猜你想问」按钮 JSON。'
  ].filter(Boolean).join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function suggestQuickPrompts(auth, payload = {}, options = {}) {
  const messages = (Array.isArray(payload.messages) ? payload.messages : [])
    .slice(-6)
    .map((m) => ({
      role: m && (m.role === 'ai' || m.role === 'assistant') ? 'ai' : 'user',
      text: cleanText(m && m.text, 600)
    }))
    .filter((m) => m.text);

  const page = (payload.page && typeof payload.page === 'object') ? payload.page : {};
  const node = resolveNode(payload.node || page.node || 'precheck');
  const input = {
    node,
    nodeLabel: labelOf(node),
    nodeHint: quickPromptHintOf(node),
    summary: cleanText(payload.summary || page.summary || '', 900),
    focusItem: cleanText(payload.focusItem || page.focusItem || '', 60),
    demand: cleanText(payload.demand || page.demand || (page.fields && page.fields.demand) || '', 200),
    hasPendingConfirm: !!payload.hasPendingConfirm,
    messages
  };

  const ai = options.config || config.assistant;
  if (!ai || ai.enabled === false || !ai.apiKey) {
    return { items: localQuickPrompts(input), source: 'fallback' };
  }

  const requestModel = options.requestModel || ((reqOpts) => requestAgentModel(reqOpts));
  const promptMessages = buildPrompts(input);
  // 轻量短任务：压缩超时到 7 秒以内，外层再加 8 秒硬兜底，绝不让店员等。
  const fastConfig = Object.assign({}, ai, { timeoutMs: Math.min(Number(ai.timeoutMs) || 6500, 6500) });
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => requestModel({
        messages: promptMessages,
        config: fastConfig,
        fetchImpl: options.fetchImpl,
        maxTokens: 650
      })),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 8000); })
    ]);
    const items = result && result.content ? parseQuickPrompts(result.content) : [];
    if (items.length >= 2) return { items, source: 'ai' };
  } catch (error) {
    // 忽略模型异常，走本地动态兜底
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { items: localQuickPrompts(input), source: 'fallback' };
}

module.exports = {
  suggestQuickPrompts,
  parseQuickPrompts,
  localQuickPrompts,
  extractKeywords
};
