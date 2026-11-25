/**
 * 维修检测清单服务 v1
 * 流程：车主诉求 → 关键词归类（多类合并）→ 未命中走 AI 兜底（只选既有类别）→ 仍无结果回落通用检查
 * 红线：检查项来自 constants/repair-inspection.js，AI 不允许自造检查项；生成结果不落库，由前端确认后经 order.initialState 保存。
 */
const { config } = require('../config')
const { chatCompletion } = require('../lib/dashscope-chat')
const repairService = require('./repair-order.service')
const repairAiService = require('./repair-ai.service')
const rules = require('../utils/repair-inspection-rules')
const { REPAIR_INSPECTION_MATCH } = require('../../../constants/repair-inspection')

async function classifyByAi(text, extra = {}, opts = {}) {
  try {
    const capability = await repairAiService.resolveCapabilityForMerchant(opts.merchantId)
    if (!capability.enabled || !capability.entitled || !capability.llmEnabled) return []
    const engine = config.geoLlm || {}
    if (!engine.apiKey || !engine.apiUrl) return []
    const result = await chatCompletion({
      apiUrl: engine.apiUrl,
      apiKey: engine.apiKey,
      model: engine.model,
      messages: rules.buildAiClassifyMessages(text, extra),
      temperature: 0.1,
      timeoutMs: (config.repairAi && config.repairAi.timeoutMs) || 8000,
      enableThinking: false,
    })
    return rules.parseAiCategoryKeys(result && result.text)
  } catch (error) {
    console.warn('[repair-inspection] ai classify failed', {
      error: String((error && error.message) || '').slice(0, 200),
    })
    return []
  }
}

/**
 * 生成检测清单（幂等纯计算，不写库）
 * @param {string} albumId
 * @param {object} opts storeId/merchantId/... 以及可选的 ownerRequest（前端编辑中的最新诉求）
 */
async function generateInspection(albumId, opts = {}) {
  const view = await repairService.getRepairView(albumId, opts)
  const order = view.order || {}
  const initialState = order.initialState || {}
  const text = String(
    opts.ownerRequest != null ? opts.ownerRequest : initialState.ownerRequest || '',
  ).trim()
  const generatedAt = new Date().toISOString()

  if (!text) return rules.buildInspection({ text: '', generatedAt })

  const byKeyword = rules.classifyByKeyword(text, generatedAt)
  if (byKeyword) return byKeyword

  const keys = await classifyByAi(
    text,
    { modelLine: (view.album || {}).modelLine || '', mileage: order.mileage || '' },
    opts,
  )
  if (keys.length) {
    return rules.buildInspection({
      text,
      categoryKeys: keys,
      matchedBy: REPAIR_INSPECTION_MATCH.AI,
      generatedAt,
    })
  }
  return rules.buildInspection({ text, generatedAt })
}

module.exports = { generateInspection }
