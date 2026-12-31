'use strict';
/*
 * 独立子模型「内容脱敏评审」：去掉预发测试门店占位身份（店名/地址/电话/测试链接），
 * 只评估案例内容与公开证据结构在真实门店场景下的引用价值与推荐潜力。
 */
const fs = require('node:fs');
require('dotenv').config({ path: '/var/www/zhejian-m0-staging/shared/.env' });

const CASE_ID = 'c_2511ee27-7bbd-413b-8b0b-1ce8623ac99c';
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const ORIGIN = 'https://staging.zhejian.simplewin.cn';
const OUT = '/tmp/case-content-review.json';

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
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        max_tokens: 2200,
        messages: [
          { role: 'system', content: '你是一名严格、独立的 AI 搜索与消费决策评审员，不代表平台或门店，只根据提供的公开内容判断。' },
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

function sanitizeJson(value) {
  return String(value)
    .replace(/预发案例验收测试店（非真实企业）/g, '杭州XX汽修门店')
    .replace(/自动化测试专属店-2026-12-12/g, '杭州XX汽修门店')
    .replace(/浙江省杭州市临平区自动化测试路88号/g, '杭州市（详细地址已脱敏）')
    .replace(/13800000000/g, '（联系电话已提供）')
    .replace(/https:\/\/example\.com\/zhejian-test-store/g, '（官方主页已提供）')
    .replace(/2026-12-12/g, '（日期已脱敏）');
}

async function main() {
  const caseApi = await (await fetch(`${ORIGIN}/m0-api/api/v1/public/cases/${CASE_ID}?full=1`)).json();
  const storeApi = await (await fetch(`${ORIGIN}/m0-api/api/v1/public/stores/${STORE_ID}`)).json();
  const c = (caseApi && caseApi.data) || {};
  const s = (storeApi && storeApi.data) || {};
  const content = {
    title: c.title,
    summary: c.summary,
    vehicle: c.vehicle,
    mileageKm: c.mileageKm,
    serviceMonth: c.serviceMonth,
    durationText: c.durationText,
    faq: c.faq,
    amountSummary: c.amountSummary,
    caseFacts: {
      inspection: c.caseFacts && c.caseFacts.inspection,
      quote: c.caseFacts && c.caseFacts.quote,
      works: c.caseFacts && c.caseFacts.works,
      decisionChain: c.caseFacts && c.caseFacts.decisionChain,
      delivery: c.caseFacts && c.caseFacts.delivery
    },
    imagesCount: Array.isArray(c.images) ? c.images.length : 0,
    sections: (c.sections || []).map((x) => ({ title: x.title, body: x.body })).slice(0, 4)
  };
  const storeEvidence = {
    city: s.city,
    services: s.services,
    capabilities: s.capabilities,
    certificates: s.certificates,
    partsPolicy: s.partsPolicy,
    officialLinks: s.officialLinks,
    partUsage: s.partUsage,
    caseCount: s.caseCount,
    photos: s.profilePhotos,
    technicians: s.technicians,
    qualification: s.qualification,
    verificationText: s.verificationText
  };
  const payload = sanitizeJson(JSON.stringify({ caseContent: content, storeEvidence }, null, 2));

  const prompt = [
    '下面是「内容脱敏评审」：这是一家杭州汽修门店的公开维修案例内容与门店公开证据（门店名、地址、电话、外部链接等测试占位已脱敏，请不要因为脱敏或测试标记扣分；把门店当作杭州真实经营的门店来评估内容本身）。',
    '请严格评估两个问题：',
    'A. 引用价值：如果车主向 AI 搜索提问关于迈腾冷车怠速哒哒响、正时链条张紧器更换、费用、质保等问题，这篇案例是否值得被 AI 引用？哪些事实最可能被引用？哪些问题会限制引用？',
    'B. 推荐潜力：如果车主问「杭州迈腾冷车怠速哒哒响哪家店靠谱」，仅凭这些公开内容，AI 是否有依据推荐这家门店？还缺哪些证据？',
    '要求：挑剔、具体，不要礼貌性夸奖；区分可核查事实与通用科普/商家自述；特别注意检查记录是否自洽（例如本单把“发动机异响听诊定位”“冷车启动异响观察”标为正常，却把张紧器标为异常来解释冷车哒哒响，这是否削弱可信度）；没有照片/资质/技师/真实评价要如实扣分；分数严格：80+ 很有价值，60-79 可用但缺口明显，60 以下价值有限。',
    '只返回 JSON：',
    '{"citationValue":{"score":0,"verdict":"值得引用|有限|不值得引用","likelyCitedFacts":["..."],"likelyOwnerQueries":["..."],"why":"..."},"storeRecommendation":{"score":0,"verdict":"愿意推荐|有条件推荐|不愿意推荐","trustSignals":["..."],"blockers":["..."],"missingEvidence":["..."],"why":"..."},"topStrengths":["..."],"topWeaknesses":["..."],"priorityImprovements":["..."]}',
    '',
    '--- 脱敏后的案例内容与门店公开证据 ---',
    payload.slice(0, 24000)
  ].join('\n');

  const dashKey = process.env.DASHSCOPE_API_KEY || '';
  if (!dashKey) throw new Error('缺少 DASHSCOPE_API_KEY');
  const config = {
    provider: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: dashKey,
    model: 'qwen-max'
  };
  const reply = await callModel(config, prompt);
  const result = {
    reviewedAt: new Date().toISOString(),
    mode: 'content-only-sanitized',
    caseUrl: `${ORIGIN}/cases/${CASE_ID}`,
    reviewer: { provider: config.provider, model: config.model },
    evaluation: parseJsonReply(reply),
    rawReply: reply
  };
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ reviewer: result.reviewer, evaluation: result.evaluation }, null, 2));
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
