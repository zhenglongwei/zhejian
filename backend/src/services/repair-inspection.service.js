/**
 * 维修检测清单服务 v1
 * 流程：车主诉求 → 关键词归类（多类合并）→ 未命中走 AI 兜底（只选既有类别）→ 仍无结果回落通用检查
 * 红线：检查项来自 constants/repair-inspection.js，AI 不允许自造检查项；生成结果不落库，由前端确认后经 order.initialState 保存。
 */
const { config } = require('../config')
const { chatCompletion } = require('../lib/dashscope-chat')
const repairService = require('./repair-order.service')
const rules = require('../utils/repair-inspection-rules')
const { REPAIR_INSPECTION_MATCH } = require('../../../constants/repair-inspection')
const { resolvePlanQuoteImageSources } = require('../lib/plan-quote-image-source')
const { resolveRepairAiCapability } = require('../utils/repair-ai-capability')

async function classifyByAi(text, extra = {}) {
  try {
    // 属于系统自动归类，非店员主动发起：不按门店账号类型/套餐限制，
    // 只受全局 AI 总闸与模型配置约束；不满足即静默回落通用检查。
    if (!config.repairAi || config.repairAi.enabled !== true) return []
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

  const keys = await classifyByAi(text, {
    modelLine: (view.album || {}).modelLine || '',
    mileage: order.mileage || '',
  })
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

function parseRecognitionOutput(text, photos = []) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch (_) {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(raw.slice(start, end + 1))
      } catch (_) {
        parsed = null
      }
    }
  }
  const rows = Array.isArray(parsed) ? parsed : (parsed && (parsed.items || parsed.projects)) || []
  if (!Array.isArray(rows)) return []
  return rows
    .slice(0, 9)
    .map((row) => {
      const title = String((row && (row.title || row.name)) || '').trim().slice(0, 80)
      if (!title) return null
      const indexes = Array.isArray(row.photoIndexes)
        ? row.photoIndexes
        : Array.isArray(row.photo_indexes)
          ? row.photo_indexes
          : [1]
      const evidence = indexes
        .map((value) => Number(value) - 1)
        .filter((index) => Number.isInteger(index) && index >= 0 && index < photos.length)
        .filter((index, pos, list) => list.indexOf(index) === pos)
        .map((index) => photos[index])
      return {
        title,
        diagnosis: String(row.diagnosis || row.description || '').trim().slice(0, 500),
        plan: String(row.plan || row.advice || '').trim().slice(0, 500),
        evidence,
      }
    })
    .filter(Boolean)
}

async function resolveRecognitionCapability(merchantId) {
  let subscription = null
  if (merchantId) {
    try {
      const { getOrCreateSubscription } = require('./merchant-subscription.service')
      subscription = await getOrCreateSubscription(merchantId)
    } catch (_) {
      subscription = null
    }
  }
  return resolveRepairAiCapability(subscription, config.repairAi)
}

/**
 * 按现场照片生成检测项目结构。只返回项目名、问题描述、处理意见和原图关联，不生成价格。
 * 识别结果不落库，店员在检测页修改并保存后才生成行项目。
 */
async function recognizeInspection(albumId, body = {}, opts = {}) {
  const photos = Array.isArray(body.images)
    ? body.images.map((url) => String(url || '').trim()).filter(Boolean).slice(0, 9)
    : []
  if (!photos.length) {
    const error = new Error('请先上传检测照片')
    error.status = 400
    throw error
  }
  const capability = await resolveRecognitionCapability(opts.merchantId)
  const vision = config.albumVision || {}
  if (!capability.enabled || !capability.entitled || !vision.apiKey) {
    return {
      items: [],
      reason: !vision.apiKey ? 'no_llm_key' : capability.reason || 'unavailable',
    }
  }

  const view = await repairService.getRepairView(albumId, opts)
  const initialState = (view.order && view.order.initialState) || {}
  const ownerRequest = String(
    body.ownerRequest != null ? body.ownerRequest : initialState.ownerRequest || '',
  ).trim()
  const sources = await Promise.all(photos.map((url) => resolvePlanQuoteImageSources(url)))
  const currentTitle = String(body.currentTitle || '').trim()
  const content = [
    {
      type: 'text',
      text: [
        `车主主诉：${ownerRequest || '未填写'}`,
        `车辆：${(view.album && view.album.modelLine) || '未知'}；里程：${(view.order && view.order.mileage) || '未知'}`,
        currentTitle ? `只识别与「${currentTitle}」属于同一主项目的内容。` : '把不同维修主项目拆成不同项目，同一主项目的多个发现合并。',
        '请逐图观察，只输出能从照片或主诉支持的检测项目；无法判断时不要编造。',
        '返回 JSON：{"items":[{"title":"项目名","diagnosis":"问题描述","plan":"处理意见","photoIndexes":[1]}]}。',
        'photoIndexes 使用从 1 开始的图片序号。不要输出价格、配件品牌、配件类型或施工工时。',
      ].join('\n'),
    },
  ]
  sources.forEach((source, index) => {
    content.push({ type: 'text', text: `图 ${index + 1}` })
    content.push({ type: 'image_url', image_url: { url: source.visionUrl } })
  })

  try {
    const result = await chatCompletion({
      apiUrl: vision.apiUrl,
      apiKey: vision.apiKey,
      model: vision.model,
      messages: [
        {
          role: 'system',
          content: '你是汽车维修检测记录助手。你只整理检测项目结构，不做定价，不替店员决定配件。',
        },
        { role: 'user', content },
      ],
      temperature: 0.1,
      timeoutMs: Number(vision.timeoutMs || 90000),
      responseFormat: { type: 'json_object' },
      enableThinking: false,
    })
    return { items: parseRecognitionOutput(result && result.text, photos), generatedAt: new Date().toISOString() }
  } catch (error) {
    console.warn('[repair-inspection] vision recognize failed', {
      albumId,
      error: String((error && error.message) || '').slice(0, 200),
    })
    return { items: [], reason: 'model_failed' }
  }
}

module.exports = { generateInspection, recognizeInspection, parseRecognitionOutput }
