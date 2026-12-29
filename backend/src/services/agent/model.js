// 供应商适配：OpenAI 兼容的 /chat/completions，支持 function calling 与图片消息。
const config = require('../../config');
const { toProviderTools } = require('./registry');

function normalizeContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' ? (part.text || '') : String(part || '')))
      .join('');
  }
  return '';
}

async function requestAgentModel(options = {}) {
  const ai = options.config || config.assistant;
  if (!ai || !ai.enabled || !ai.apiKey) return null;
  const fetchImpl = options.fetchImpl || fetch;
  const body = {
    model: ai.model,
    temperature: 0,
    enable_thinking: false,
    max_tokens: options.maxTokens || 3200,
    messages: options.messages || []
  };
  if (Array.isArray(options.tools) && options.tools.length) {
    body.tools = options.tools;
    body.tool_choice = 'auto';
  }
  const systemMsg = (options.messages || []).find((item) => item && item.role === 'system');
  const systemChars = systemMsg
    ? (typeof systemMsg.content === 'string' ? systemMsg.content.length : JSON.stringify(systemMsg.content || '').length)
    : 0;
  // 只记录上下文规模数字，方便验证固定开销是否真降，不记录提示词或图片内容。
  console.info('[agent.metrics]', JSON.stringify({
    model: ai.model,
    systemChars,
    toolsChars: JSON.stringify(body.tools || []).length,
    toolCount: (body.tools || []).length,
    messageCount: (options.messages || []).length
  }));
  const payload = JSON.stringify(body);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ai.timeoutMs || 90000);
    try {
      const response = await fetchImpl(`${ai.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ai.apiKey}`
        },
        body: payload,
        signal: controller.signal
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        console.warn('[agent] provider HTTP', response.status, detail.slice(0, 300));
        if (attempt === 0 && response.status !== 401 && response.status !== 403) continue;
        return null;
      }
      const result = await response.json();
      const message = result && result.choices && result.choices[0]
        && result.choices[0].message ? result.choices[0].message : {};
      return {
        content: normalizeContent(message.content),
        toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : []
      };
    } catch (error) {
      if (attempt === 0 && error.name !== 'AbortError') continue;
      console.warn('[agent] provider request failed', error.name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function createModelCaller(options = {}) {
  const fetchImpl = options.fetchImpl;
  const aiConfig = options.config;
  return async ({ messages, tools }) => {
    const response = await requestAgentModel({
      messages,
      tools: toProviderTools(tools),
      config: aiConfig,
      fetchImpl,
      maxTokens: options.maxTokens
    });
    if (!response) {
      const error = new Error('AI 暂不可用');
      error.code = 'AI_UNAVAILABLE';
      throw error;
    }
    return response;
  };
}

module.exports = {
  requestAgentModel,
  createModelCaller
};
