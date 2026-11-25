/**
 * 维修检测清单 · 规则层（纯函数，无 DB / 无网络）
 * - 车主诉求关键词归类（多类命中全部返回）
 * - 多类检查项合并去重
 * - AI 兜底归类的 messages 构造与输出校验（只允许既有类别 key）
 * 真源：constants/repair-inspection.js
 */
const {
  REPAIR_INSPECTION_CATEGORIES,
  REPAIR_INSPECTION_FALLBACK,
  REPAIR_INSPECTION_MATCH,
  REPAIR_INSPECTION_MAX_AI_CATEGORIES,
} = require('../../../constants/repair-inspection')

function normalizeText(v) {
  return v == null ? '' : String(v).toLowerCase().trim()
}

function categoryMap() {
  const map = {}
  REPAIR_INSPECTION_CATEGORIES.forEach((c) => {
    map[c.key] = c
  })
  return map
}

/**
 * 关键词归类：返回所有命中的类别（按知识库顺序），不做主类取舍。
 * @returns {{key:string,label:string,matchedKeywords:string[]}[]}
 */
function matchCategories(text) {
  const content = normalizeText(text)
  if (!content) return []
  const hit = []
  REPAIR_INSPECTION_CATEGORIES.forEach((category) => {
    const matchedKeywords = (category.keywords || []).filter((kw) => kw && content.includes(String(kw).toLowerCase()))
    if (matchedKeywords.length) {
      hit.push({ key: category.key, label: category.label, matchedKeywords })
    }
  })
  return hit
}

/**
 * 多类检查项合并：按类别顺序拼接，按 item.key 去重。
 * 未传或全部非法时回落通用检查。
 */
function resolveItems(categoryKeys = []) {
  const map = categoryMap()
  const validKeys = (Array.isArray(categoryKeys) ? categoryKeys : []).filter((k) => map[k])
  const source = validKeys.length
    ? validKeys.map((k) => map[k])
    : [REPAIR_INSPECTION_FALLBACK]
  const seen = new Set()
  const items = []
  source.forEach((category) => {
    ;(category.items || []).forEach((item) => {
      if (!item || !item.key || seen.has(item.key)) return
      seen.add(item.key)
      items.push({
        key: item.key,
        label: item.label,
        hint: item.hint || '',
        categoryKey: category.key,
        categoryLabel: category.label,
        result: '',
        note: '',
        photos: [],
      })
    })
  })
  return items
}

/**
 * 组装检测清单结果。
 * @param {{text?:string, categoryKeys?:string[], matchedBy?:string, matchedKeywords?:object, generatedAt?:string}} input
 */
function buildInspection(input = {}) {
  const map = categoryMap()
  const keys = (Array.isArray(input.categoryKeys) ? input.categoryKeys : []).filter((k) => map[k])
  const fallback = !keys.length
  const categoryKeys = fallback ? [REPAIR_INSPECTION_FALLBACK.key] : keys
  const categories = categoryKeys.map((key) => {
    const c = fallback ? REPAIR_INSPECTION_FALLBACK : map[key]
    return { key: c.key, label: c.label }
  })
  return {
    sourceText: String(input.text || ''),
    categoryKeys,
    categories,
    matchedBy: fallback ? REPAIR_INSPECTION_MATCH.FALLBACK : input.matchedBy || REPAIR_INSPECTION_MATCH.KEYWORD,
    matchedKeywords: input.matchedKeywords || {},
    items: resolveItems(categoryKeys),
    generatedAt: input.generatedAt || new Date().toISOString(),
  }
}

/** 关键词命中直接出清单；未命中返回 null，交由调用方决定 AI 兜底或回落 */
function classifyByKeyword(text, generatedAt) {
  const hit = matchCategories(text)
  if (!hit.length) return null
  const matchedKeywords = {}
  hit.forEach((h) => {
    matchedKeywords[h.key] = h.matchedKeywords
  })
  return buildInspection({
    text,
    categoryKeys: hit.map((h) => h.key),
    matchedBy: REPAIR_INSPECTION_MATCH.KEYWORD,
    matchedKeywords,
    generatedAt,
  })
}

function buildAiClassifyMessages(text, extra = {}) {
  const options = REPAIR_INSPECTION_CATEGORIES.map((c) => `${c.key}=${c.label}`).join('；')
  return [
    { role: 'system', content: '你是汽修接车分诊助手。只输出 JSON，不要解释、不要 markdown。' },
    {
      role: 'user',
      content: [
        '请从给定类别中选出与车主诉求最相关的 1-3 个类别。',
        '只能输出下面列表里存在的 key，不要发明新类别，不要输出检查项。',
        `可选类别：${options}`,
        `车型：${extra.modelLine || '未知'}；里程：${extra.mileage || '未知'}。`,
        `车主诉求：${text}`,
        '输出 JSON：{"categories":["key1","key2"],"reason":""}',
        '如果完全无法判断，返回 {"categories":[],"reason":"无法判断"}。',
      ].join('\n'),
    },
  ]
}

/** 从模型输出里提取合法的类别 key（白名单、去重、截断） */
function parseAiCategoryKeys(raw) {
  let parsed = raw
  if (typeof raw === 'string') {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return []
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch (_) {
      return []
    }
  }
  if (!parsed || typeof parsed !== 'object') return []
  const list = Array.isArray(parsed.categories) ? parsed.categories : []
  const map = categoryMap()
  const out = []
  list.forEach((key) => {
    const k = String(key || '').trim()
    if (map[k] && !out.includes(k)) out.push(k)
  })
  return out.slice(0, REPAIR_INSPECTION_MAX_AI_CATEGORIES)
}

module.exports = {
  matchCategories,
  resolveItems,
  buildInspection,
  classifyByKeyword,
  buildAiClassifyMessages,
  parseAiCategoryKeys,
}
