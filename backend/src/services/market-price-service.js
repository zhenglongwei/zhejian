// 市场价参考：纯大模型回复，全程不联网搜索（提交预检与抽屉手动「查市场价」同一口径）。
// 模型优先级：豆包（火山方舟 ARK_API_KEY）→ 通义千问（百炼 DASHSCOPE_API_KEY）→ 腾讯混元（HUNYUAN_API_KEY，配了才启用）。
// 只存模型给出的「同档参考区间与典型行情」（不存本单报价、不编网页链接），7 天内存缓存复用；改价后用新报价与缓存区间重比，不重复调模型。
const config = require('../config');

const MARKET_TYPE = 'price_above_market';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const CONFIDENCES = ['high', 'medium', 'low'];

const cache = new Map();

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function yuanNum(cents) {
  return Number((Math.max(0, Math.round(Number(cents) || 0)) / 100).toFixed(2));
}

function priceTextOf(cents) {
  return `¥${yuanNum(cents)}`;
}

function rangeTextOf(lowCents, highCents) {
  return lowCents === highCents
    ? priceTextOf(lowCents)
    : `${priceTextOf(lowCents)}–${priceTextOf(highCents)}`;
}

function vehicleTextOf(order) {
  const vehicle = (order && order.vehicle) || {};
  return [
    vehicle.brand,
    vehicle.model,
    vehicle.modelYear ? `${vehicle.modelYear}款` : '',
    vehicle.displacement,
    vehicle.gearbox ? `${vehicle.gearbox}变速箱` : ''
  ].map((part) => cleanText(part, 60)).filter(Boolean).join(' ') || '车型未注明';
}

function specCacheKey(storeId, line, vehicleText) {
  return JSON.stringify([
    String(storeId || ''),
    cleanText(line && line.name, 120).toLowerCase(),
    cleanText(line && line.partBrand, 80).toLowerCase(),
    cleanText(line && line.partModel, 80).toLowerCase(),
    cleanText(line && line.partSource, 40).toLowerCase(),
    line && line.supplyType === 'parts' ? 'parts' : 'service',
    cleanText(line && line.note, 300).toLowerCase(),
    cleanText(vehicleText, 200).toLowerCase()
  ]);
}

function getCached(key, options = {}) {
  const entry = cache.get(key);
  if (!entry) return null;
  const allowStale = options.allowStale === true;
  if (!allowStale && Date.now() - entry.cachedAt >= CACHE_TTL_MS) return null;
  return Object.assign({ stale: Date.now() - entry.cachedAt >= CACHE_TTL_MS }, entry.value);
}

function setCached(key, value) {
  if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, { cachedAt: Date.now(), value });
}

function clearCache() {
  cache.clear();
}

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (parseError) {
      return null;
    }
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part && part.text) || '')).join('');
  }
  return '';
}

function dashScopeNativeUrl(baseUrl) {
  const base = String(baseUrl || '').replace(/\/$/, '');
  if (/\/api\/v1\/services\/aigc\/text-generation\/generation$/.test(base)) return base;
  if (/\/compatible-mode\/v1$/.test(base) && base.includes('dashscope.aliyuncs.com')) {
    return base.replace(/\/compatible-mode\/v1$/, '/api/v1/services/aigc/text-generation/generation');
  }
  return '';
}

function supplyTextOf(line) {
  return line.supplyType === 'parts'
    ? `门店供件换件（品牌：${line.partBrand || '未注明'}，型号：${line.partModel || '未注明'}，来源：${line.partSource || '未注明'}）`
    : (line.supplyType === 'service'
      ? `工时/维修工艺服务（工艺或项目说明：${line.note || '未注明'}）`
      : '未注明供件方式（请结合项目名称、配件品牌与备注判断是纯配件、纯工时还是含件含工时，区间口径须与判断一致）');
}

function baseTypicalCents(analysis) {
  if (!analysis) return 0;
  const mid = Math.round((Number(analysis.lowCents) + Number(analysis.highCents)) / 2);
  const typical = Number(analysis.typicalCents);
  return Number.isFinite(typical) && typical > 0 ? Math.min(typical, mid) : mid;
}

// 纯模型询价 prompt：不带本单报价金额防锚定；只要「价格区间事实」和「对比高端市场的理由够不够」，不要话术、不要清单。
function buildModelPrompt(context) {
  const line = context.line || {};
  const region = context.city ? `${context.city}及同类城市` : '国内主流城市';
  return [
    `你是熟悉国内汽车维修配件与工时行情的顾问，请直接根据专业知识估算${region}汽修门店以下项目价格，并对报价配置做简短理由判断。不要联网搜索、不要输出网址、不要教店员话术。只输出一个合法 JSON 对象，不要 Markdown 代码块。`,
    `车型：${context.vehicleText}`,
    `维修项目：${line.name}`,
    `类型与规格：${supplyTextOf(line)}`,
    `项目备注/工艺：${line.note || '无'}`,
    `质保口径：${line.warranty || '未注明'}`,
    '要求（不提供本单报价金额，请独立判断，不要猜测门店报价）：',
    '1. tierLabel：报价配置的档次口径短语，不超过 8 字（如「原厂件含工时」「品牌件含工时」）。',
    '2. rangeLowYuan、rangeHighYuan：普通第三方汽修门店同档常见紧凑区间（元，纯数字，围绕均价上下约 20%–25%，不塞 4S 高价）；typicalYuan 为最常见成交均价（纯数字，在区间内且接近中部）。',
    '3. highScenario：高端市场参照（4S店或品牌专修同项目原厂/高端服务口径的常见报价区间）。channel 写渠道简称（≤6字，如「4S店」「品牌专修」，不编店名）；priceText 写区间（如「¥880–¥1050」）；priceYuan 填区间上限纯数字且必须高于 rangeHighYuan。给不出合理高端参考填 null。',
    '4. supportLevel 与 supportSummary：判断本单列明的配置/工艺/质保作为高价支撑理由够不够，对比口径是上面第 3 点的高端市场。',
    '   - enough：品牌、具体型号、工艺与质保写得明确扎实，对标高端市场理由站得住；',
    '   - weak：有档次（如写了原厂件或大牌）但缺具体型号/系列，或工艺、质保说明不够具体；',
    '   - insufficient：品牌型号、工艺或质保关键信息明显单薄，撑不起对标高端的高价。',
    '5. supportSummary：只写一句极短结论（严格≤20个汉字），直接点出「有/缺哪一两个关键支撑点」，不要套话、不要报价金额数字（如「有质保但缺型号和电子复位」）。',
    'JSON 结构：{"found":true,"tierLabel":"原厂件含工时","rangeLowYuan":420,"rangeHighYuan":630,"typicalYuan":520,"supportLevel":"weak","supportSummary":"有原厂件和质保，但未写型号、少电子复位","highScenario":{"channel":"4S店","priceText":"¥880–¥1050","priceYuan":1050}}'
  ].join('\n');
}

function normalizeModelAnalysis(parsed, model, priceCents, providerInfo = {}) {
  if (!parsed || parsed.found === false) return null;
  const lowCents = Math.round(Number(parsed.rangeLowYuan) * 100);
  const highCents = Math.round(Number(parsed.rangeHighYuan) * 100);
  if (!Number.isFinite(lowCents) || !Number.isFinite(highCents)) return null;
  if (lowCents <= 0 || highCents < lowCents || highCents > lowCents * 10) return null;
  const rawTypicalCents = Math.round(Number(parsed.typicalYuan) * 100);
  const typicalCents = Number.isFinite(rawTypicalCents) && rawTypicalCents >= lowCents && rawTypicalCents <= highCents
    ? rawTypicalCents
    : Math.round((lowCents + highCents) / 2);

  const hs = parsed.highScenario && typeof parsed.highScenario === 'object' ? parsed.highScenario : null;
  const hsCents = hs ? Math.round(Number(hs.priceYuan) * 100) || 0 : 0;
  const hasHighEnd = !!(hs && hsCents > highCents);
  const supportLevel = ['enough', 'weak', 'insufficient'].includes(parsed.supportLevel) ? parsed.supportLevel : 'weak';
  const supportLabel = supportLevel === 'enough' ? '理由基本够' : (supportLevel === 'insufficient' ? '理由不足' : '理由偏弱');
  const fallbackSummary = supportLevel === 'enough' ? '型号、工艺与质保写得较明确' : (supportLevel === 'insufficient' ? '品牌型号或质保信息偏少' : '配置或质保说明不够具体');

  return {
    tierLabel: cleanText(parsed.tierLabel, 16) || '同档口径',
    lowCents,
    highCents,
    typicalCents,
    supportLevel,
    supportLabel,
    supportSummary: cleanText(parsed.supportSummary, 44) || fallbackSummary,
    highEndChannel: hasHighEnd ? (cleanText(hs.channel, 10) || '4S店') : '',
    highEndPriceText: hasHighEnd ? (cleanText(hs.priceText, 24) || priceTextOf(hsCents)) : '',
    confidence: CONFIDENCES.includes(parsed.confidence) ? parsed.confidence : 'medium',
    checkedAt: new Date().toISOString(),
    model: cleanText(model, 120),
    provider: providerInfo.key || '',
    providerLabel: providerInfo.label || '大模型',
    mode: 'model',
    overUpperBound: priceCents > 0 && priceCents > highCents
  };
}

// 按优先级返回当前已配置的纯模型供应商：豆包 → 千问 → 混元。
// options.marketProviders 可按 key（doubao/qwen/hunyuan）显式覆盖（传 null 禁用该家），便于测试隔离。
function modelProviderChain(options = {}) {
  const overrides = options.marketProviders || {};
  const chain = [];

  const doubaoRaw = Object.prototype.hasOwnProperty.call(overrides, 'doubao')
    ? overrides.doubao
    : (options.doubaoConfig || config.doubaoMarketAi);
  if (doubaoRaw && doubaoRaw.enabled !== false && doubaoRaw.apiKey && doubaoRaw.baseUrl && doubaoRaw.model) {
    chain.push({
      key: 'doubao',
      label: '豆包大模型',
      kind: 'openai',
      baseUrl: doubaoRaw.baseUrl.replace(/\/$/, ''),
      apiKey: doubaoRaw.apiKey,
      model: doubaoRaw.model,
      timeoutMs: Math.max(200, Number(doubaoRaw.timeoutMs) || 10000),
      thinkingDisabled: true
    });
  }

  const qwenRaw = Object.prototype.hasOwnProperty.call(overrides, 'qwen')
    ? overrides.qwen
    : (options.marketAiConfig || options.aiConfig || config.alertAi);
  if (qwenRaw && qwenRaw.enabled !== false && qwenRaw.apiKey && qwenRaw.baseUrl && qwenRaw.model) {
    const nativeUrl = dashScopeNativeUrl(qwenRaw.baseUrl);
    chain.push({
      key: 'qwen',
      label: '通义千问',
      kind: nativeUrl ? 'dashscope-native' : 'openai',
      baseUrl: qwenRaw.baseUrl.replace(/\/$/, ''),
      nativeUrl,
      apiKey: qwenRaw.apiKey,
      model: qwenRaw.model,
      timeoutMs: Math.max(200, Number(options.timeoutMs || qwenRaw.timeoutMs) || 20000)
    });
  }

  const hunyuanRaw = Object.prototype.hasOwnProperty.call(overrides, 'hunyuan')
    ? overrides.hunyuan
    : (options.hunyuanConfig || config.hunyuanMarketAi);
  if (hunyuanRaw && hunyuanRaw.enabled !== false && hunyuanRaw.apiKey && hunyuanRaw.baseUrl && hunyuanRaw.model) {
    chain.push({
      key: 'hunyuan',
      label: '腾讯混元',
      kind: 'openai',
      baseUrl: hunyuanRaw.baseUrl.replace(/\/$/, ''),
      apiKey: hunyuanRaw.apiKey,
      model: hunyuanRaw.model,
      timeoutMs: Math.max(200, Number(hunyuanRaw.timeoutMs) || 12000)
    });
  }
  return chain;
}

async function requestProviderContent(provider, prompt, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), provider.timeoutMs);
  try {
    const url = provider.kind === 'dashscope-native'
      ? provider.nativeUrl
      : (/chat\/completions$/.test(provider.baseUrl) ? provider.baseUrl : `${provider.baseUrl}/chat/completions`);
    const body = provider.kind === 'dashscope-native'
      ? {
          model: provider.model,
          input: { messages: [{ role: 'user', content: prompt }] },
          parameters: { result_format: 'message', temperature: 0.2, enable_thinking: false, max_tokens: 900, enable_search: false }
        }
      : Object.assign({
          model: provider.model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_tokens: 900
        }, provider.thinkingDisabled ? { thinking: { type: 'disabled' } } : {});

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response || response.ok === false) return { ok: false, status: (response && response.status) || 0 };
    const data = await response.json();
    const content = (data && data.output && data.output.choices && data.output.choices[0]
      && data.output.choices[0].message && data.output.choices[0].message.content)
      || (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
    return { ok: true, content: contentText(content) };
  } catch (error) {
    return { ok: false, status: 0, aborted: error && error.name === 'AbortError' };
  } finally {
    clearTimeout(timer);
  }
}

// 依次尝试豆包 → 千问 → 混元，任一给出合法紧凑区间即采用并写缓存；三家均失败才返回失败。
async function fetchModelAnalysis(context, options = {}) {
  const chain = modelProviderChain(options);
  if (!chain.length) return { ok: false, reason: '参考均价模型未配置，不影响正常报价' };
  const fetchImpl = options.fetchImpl || fetch;
  const prompt = buildModelPrompt(context);
  const key = specCacheKey(context.storeId, context.line, context.vehicleText);

  for (const provider of chain) {
    const result = await requestProviderContent(provider, prompt, fetchImpl);
    if (!result.ok) continue;
    const analysis = normalizeModelAnalysis(
      parseJson(result.content), provider.model, context.line && context.line.priceCents,
      { key: provider.key, label: provider.label }
    );
    if (!analysis) continue;
    setCached(key, analysis);
    return { ok: true, analysis, cached: false };
  }
  return { ok: false, reason: '参考均价模型暂未给出可靠结果，不影响正常报价' };
}

async function ensureModelAnalysis(context, options = {}) {
  const key = specCacheKey(context.storeId, context.line, context.vehicleText);
  const fresh = getCached(key);
  if (fresh && !options.forceRefresh) return { ok: true, analysis: fresh, cached: true };
  const result = await fetchModelAnalysis(context, options);
  if (result.ok) return result;
  const stale = getCached(key, { allowStale: true });
  if (stale) return { ok: true, analysis: stale, cached: true, degraded: true, reason: result.reason };
  return result;
}

module.exports = {
  MARKET_TYPE,
  CACHE_TTL_MS,
  specCacheKey,
  getCached,
  clearCache,
  vehicleTextOf,
  priceTextOf,
  rangeTextOf,
  baseTypicalCents,
  buildModelPrompt,
  modelProviderChain,
  fetchModelAnalysis,
  ensureModelAnalysis,
  // 旧调用名保留为纯模型实现的别名（不再存在联网查价实现）
  normalizeModelAnalysis,
  normalizeQuickAnalysis: normalizeModelAnalysis,
  buildQuickPrompt: buildModelPrompt,
  fetchQuickAnalysis: fetchModelAnalysis,
  ensureQuickAnalysis: ensureModelAnalysis,
  ensureMarketAnalysis: ensureModelAnalysis
};
