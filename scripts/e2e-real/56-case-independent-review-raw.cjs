'use strict';
/*
 * 独立子模型评审：把预发公开案例页与门店公开资料交给另一个模型（非生成模型），
 * 评估引用价值与门店推荐意愿。只读取公开页面，不改任何数据。
 */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: '/var/www/zhejian-m0-staging/shared/.env' });

const CASE_ID = 'c_2511ee27-7bbd-413b-8b0b-1ce8623ac99c';
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const ORIGIN = 'https://staging.zhejian.simplewin.cn';
const OUT = '/tmp/case-independent-review.json';

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
function visibleText(html) {
  const body = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n');
  return decodeEntities(body).split('\n').map((line) => line.trim()).filter(Boolean)
    .filter((line, index, lines) => line !== lines[index - 1]).join('\n').slice(0, 12000);
}
function jsonLdText(html) {
  const blocks = [...String(html || '').matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1].trim());
  return blocks.join('\n').slice(0, 12000);
}
function parseJsonReply(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
  }
  return { parseError: true, raw: raw.slice(0, 4000) };
}

async function callModel(config, prompt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        max_tokens: 2200,
        messages: [
          { role: 'system', content: '你是一名严格、独立的 AI 搜索与消费决策评审员，不代表平台或门店，只根据提供的公开信息判断。' },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    return data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '';
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const caseUrl = `${ORIGIN}/cases/${CASE_ID}`;
  const storeUrl = `${ORIGIN}/stores/${STORE_ID}`;
  const caseHtmlRes = await fetch(caseUrl);
  const caseHtml = await caseHtmlRes.text();
  const caseApiRes = await fetch(`${ORIGIN}/m0-api/api/v1/public/cases/${CASE_ID}?full=1`);
  const caseApi = await caseApiRes.json();
  const storeApiRes = await fetch(`${ORIGIN}/m0-api/api/v1/public/stores/${STORE_ID}`);
  const storeApi = await storeApiRes.json();
  let storePageStatus = 0;
  let storeVisible = '';
  try {
    const storeRes = await fetch(storeUrl);
    storePageStatus = storeRes.status;
    if (resOk(storeRes)) storeVisible = visibleText(await storeRes.text()).slice(0, 5000);
  } catch {}

  const publicCaseJson = JSON.stringify(caseApi && caseApi.data || {}, null, 2);
  const publicStoreJson = JSON.stringify(storeApi && storeApi.data || {}, null, 2);

  const prompt = [
    '请评审下面这个公开维修案例页面，回答两个问题：',
    'A. 它对 AI 搜索回答有没有引用价值？如果车主问相关问题，AI 会不会引用这篇案例、会引用哪些具体事实？',
    'B. 如果一位车主在杭州问「迈腾冷车怠速哒哒响，正时链条张紧器要不要换，附近哪家店靠谱」，仅凭这些公开信息，你是否愿意推荐这家门店？',
    '',
    '评审要求：',
    '1. 你是挑剔的独立评审员，不要礼貌性夸奖；没有证据就直说。',
    '2. 区分可核查事实（具体车型、里程、故障现象、检查发现、配件品牌型号、价格拆分、质保、竣工验证）与商家自述、通用科普、营销话术。',
    '3. 特别检查：是否像真实工单而非编造文案；是否回答了车主真正关心的费用、安全、修后复发、为什么这样修；是否有门店可验证的信任证据。',
    '4. 分数严格：80+ 表示很有引用/推荐价值；60-79 表示可用但有明显缺口；60 以下表示价值有限。',
    '5. 只根据给定页面与公开资料，不要替门店补页面外证据，不要假设门店没写但实际可能做了。',
    '6. 只返回一个 JSON 对象，不要 markdown：',
    '{"citationValue":{"score":0,"verdict":"值得引用|有限|不值得引用","likelyCitedFacts":["..."],"likelyOwnerQueries":["..."],"why":"..."},"storeRecommendation":{"score":0,"verdict":"愿意推荐|有条件推荐|不愿意推荐","trustSignals":["..."],"blockers":["..."],"missingEvidence":["..."],"why":"..."},"topStrengths":["..."],"topWeaknesses":["..."],"priorityImprovements":["..."]}',
    '',
    `公开案例页 URL：${caseUrl}（HTTP ${caseHtmlRes.status}）`,
    '--- 公开案例页可见文字 ---',
    visibleText(caseHtml),
    '--- 公开案例页 JSON-LD ---',
    jsonLdText(caseHtml),
    '--- 公开案例 API JSON ---',
    publicCaseJson.slice(0, 14000),
    '--- 公开门店页可见文字 ---',
    storeVisible || `(门店页未取到或状态 ${storePageStatus})`,
    '--- 公开门店 API JSON ---',
    publicStoreJson.slice(0, 8000)
  ].join('\n');

  function resOk(res) { return res && res.ok; }

  const arkKey = process.env.ARK_API_KEY || '';
  const dashKey = process.env.DASHSCOPE_API_KEY || '';
  const candidates = [];
  if (arkKey) {
    candidates.push({
      provider: 'volcengine-ark',
      baseUrl: process.env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: arkKey,
      model: process.env.VEHICLE_DETECTION_REVIEW_MODEL || 'deepseek-v4-pro-ga-260813'
    });
  }
  if (dashKey) {
    candidates.push({
      provider: 'dashscope',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: dashKey,
      model: 'qwen-max'
    });
  }
  if (!candidates.length) throw new Error('没有可用模型密钥');

  let used = null;
  let reply = '';
  const attempts = [];
  for (const candidate of candidates) {
    try {
      reply = await callModel(candidate, prompt);
      used = { provider: candidate.provider, model: candidate.model };
      attempts.push({ ...used, ok: true });
      break;
    } catch (error) {
      attempts.push({ provider: candidate.provider, model: candidate.model, ok: false, error: error.message });
    }
  }
  if (!used) throw new Error(`所有评委模型调用失败：${JSON.stringify(attempts)}`);

  const result = {
    reviewedAt: new Date().toISOString(),
    caseUrl,
    storeUrl,
    caseHttpStatus: caseHtmlRes.status,
    storeHttpStatus: storePageStatus,
    reviewer: used,
    attempts,
    evaluation: parseJsonReply(reply),
    rawReply: reply
  };
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({
    reviewer: used,
    evaluation: result.evaluation
  }, null, 2));
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
