const config = require('../config');
const { badRequest, HttpError } = require('../lib/http-error');

function sanitizeText(value, maxLength) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function buildPrompt(order) {
  const findings = (order.inspectionItems || [])
    .filter((item) => item.state && item.state !== 'ok')
    .map((item) => `- ${item.name}：${item.note || item.state}`)
    .join('\n');
  const photoNotes = (order.photos || [])
    .filter((photo) => photo.caption && photo.captionStatus === 'confirmed')
    .map((photo) => `- ${photo.caption}`)
    .join('\n');

  return [
    '你是汽车维修门店的报价助理。只根据给定事实建议需要人工检查或报价的项目，不要编造故障，不要填写价格。',
    '返回 JSON：{"lines":[{"name":"项目名称","note":"检查情况或施工说明","reason":"建议依据"}]}。最多 6 项，不要 Markdown。',
    `车主诉求：${sanitizeText(order.ownerRequest, 500) || '未填写'}`,
    `车辆：${sanitizeText(order.plateNumber, 20)} ${sanitizeText(order.vehicle && order.vehicle.model, 100)}`,
    `检测发现：\n${findings || '暂无'}`,
    `照片说明：\n${photoNotes || '暂无'}`
  ].join('\n\n');
}

function parseSuggestions(content) {
  const text = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new HttpError(502, 'AI 返回内容无法解析，请手动填写', 'AI_INVALID_RESPONSE');
    parsed = JSON.parse(match[0]);
  }
  if (!parsed || !Array.isArray(parsed.lines)) {
    throw new HttpError(502, 'AI 返回格式不正确，请手动填写', 'AI_INVALID_RESPONSE');
  }
  const seen = new Set();
  return parsed.lines.slice(0, 6).map((line) => ({
    name: sanitizeText(line && line.name, 120),
    note: sanitizeText(line && line.note, 500),
    reason: sanitizeText(line && line.reason, 160)
  })).filter((line) => {
    if (!line.name || seen.has(line.name)) return false;
    seen.add(line.name);
    return true;
  });
}

async function suggestLines(order) {
  if (!config.quoteAi.baseUrl || !config.quoteAi.apiKey) {
    throw new HttpError(503, 'AI 建议尚未配置，可手动填写或带出检测发现', 'AI_NOT_CONFIGURED');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.quoteAi.timeoutMs);
  try {
    const response = await fetch(`${config.quoteAi.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.quoteAi.apiKey}`
      },
      body: JSON.stringify({
        model: config.quoteAi.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '只输出合法 JSON，不输出 Markdown。' },
          { role: 'user', content: buildPrompt(order) }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      throw new HttpError(502, 'AI 服务暂时不可用，请手动填写', 'AI_UPSTREAM_ERROR');
    }
    const body = await response.json();
    return {
      lines: parseSuggestions(body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content)
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 建议生成超时，请手动填写', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 建议生成失败，请手动填写', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { suggestLines, parseSuggestions };
