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

const RECOGNITION_DECISION = {
  repair: '需处理',
  monitor: '暂不处理',
  inspect: '需补充检测',
}
const RECOGNITION_DECISION_ALIAS = {
  repair: 'repair',
  需处理: 'repair',
  需要处理: 'repair',
  monitor: 'monitor',
  暂不处理: 'monitor',
  无需处理: 'monitor',
  inspect: 'inspect',
  需补充检测: 'inspect',
  需补检: 'inspect',
}
const VAGUE_DIAGNOSIS_PATTERNS = [
  /根据.*(判断|确认)/,
  /(检查|查看|观察|对比|拆卸|拆下).*(状态|情况|程度|是否)/,
  /是否需要(更换|维修)/,
  /^建议?(定期|进一步)?(检查|观察|对比)/,
]
const VAGUE_PLAN_PATTERNS = [
  /根据.*(判断|视情况)/,
  /是否需要(更换|维修)/,
  /^(定期|继续)?(更换|检查|保养|维修|观察)[。！]?$/,
  /^(进一步|补充|到店|拆卸后)检查/,
  /^(继续观察|视情况而定|必要时处理|定期检查|建议检查)[。！]?$/,
  /^(确认|判断).*(情况|是否)/,
]

function cleanPlanBody(raw) {
  return String(raw || '')
    .replace(/^(?:需处理|需要处理|暂不处理|无需处理|需补充检测|需补检)\s*[:：]?\s*/, '')
    .replace(/^建议\s*/, '')
    .trim()
    .slice(0, 500)
}

function explicitRecognitionDecision(row) {
  const rawDecision = String((row && row.decision) || '').trim().toLowerCase()
  const rawPlan = String((row && (row.plan || row.advice)) || '')
  const prefix = Object.keys(RECOGNITION_DECISION_ALIAS)
    .filter((key) => key.length > 1)
    .find((key) => rawPlan.startsWith(key))
  return RECOGNITION_DECISION_ALIAS[rawDecision] || RECOGNITION_DECISION_ALIAS[prefix] || ''
}

/** 模型漏填 decision 时，按处理动作推断，避免把明确结论整条丢掉 */
function inferRecognitionDecision(planText) {
  const text = String(planText || '')
  if (/补拍|补检|补充检测|测量|拆检|进一步确认|再确认/.test(text)) return 'inspect'
  if (/暂不|无需|不更换|继续观察|正常|下次|定期复查|复测|复查/.test(text)) return 'monitor'
  if (/更换|维修|修复|清洗|调整|紧固|加注|补充|拆装|处理|校正|打磨/.test(text)) return 'repair'
  return 'inspect'
}

function isVagueDiagnosis(text) {
  const value = String(text || '').trim()
  return !value || VAGUE_DIAGNOSIS_PATTERNS.some((pattern) => pattern.test(value))
}

function isVaguePlan(text) {
  const value = String(text || '').trim()
  return !value || VAGUE_PLAN_PATTERNS.some((pattern) => pattern.test(value))
}

function buildGuidanceText(title, diagnosis, planBody, diagnosisVague, planVague) {
  const target = title || '该部位'
  if (diagnosisVague && planVague) {
    return `${target}：现有照片无法确认具体异常，请补拍清晰特写，或由店员描述实际现象。`
  }
  if (diagnosisVague) {
    return `${target}：处理意见为「${planBody}」，但照片无法确认异常；请补拍清晰特写，或由店员描述实际现象后再处理。`
  }
  if (planVague) {
    return `${target}：照片可见「${diagnosis}」，但处理方式不明确；请补拍清晰特写，或由店员确认处理方式。`
  }
  return ''
}

function parseUnclearPhotos(parsed, photos) {
  const source = parsed && (parsed.unclearPhotos || parsed.unclear_photos)
  if (!Array.isArray(source)) return []
  const seen = new Set()
  const notes = []
  source.forEach((row) => {
    const index = Number(row && (row.index != null ? row.index : row.photoIndex))
    if (!Number.isInteger(index) || index < 1 || index > photos.length || seen.has(index)) return
    seen.add(index)
    notes.push({
      index,
      reason: String((row && (row.reason || row.note)) || '').trim().slice(0, 100),
    })
  })
  return notes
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
  if (!Array.isArray(rows)) return { items: [], guidance: [] }
  const items = []
  const guidance = []
  rows.slice(0, 9).forEach((row) => {
    if (!row || typeof row !== 'object') return
    const title = String(row.title || row.name || '').trim().slice(0, 80)
    const diagnosis = String(row.diagnosis || row.description || '').trim().slice(0, 500)
    const planBody = cleanPlanBody(row.plan || row.advice)
    const diagnosisVague = isVagueDiagnosis(diagnosis)
    const planVague = isVaguePlan(planBody)
    if (!title) {
      if (diagnosis || planBody) {
        guidance.push('有照片发现但无法归入具体项目，请店员手动填写项目名和现象。')
      }
      return
    }
    if (diagnosisVague || planVague) {
      guidance.push(buildGuidanceText(title, diagnosis, planBody, diagnosisVague, planVague))
      return
    }
    const decision = explicitRecognitionDecision(row) || inferRecognitionDecision(planBody)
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
    items.push({
      title,
      diagnosis,
      plan: `${RECOGNITION_DECISION[decision]}：${planBody}`,
      evidence,
    })
  })
  const unclearPhotos = parseUnclearPhotos(parsed, photos)
  if (unclearPhotos.length) {
    const labels = unclearPhotos.map((note) => `图 ${note.index}`).join('、')
    const reasons = unclearPhotos.map((note) => note.reason).filter(Boolean).join('；')
    guidance.push(
      `${labels} 未得出明确结论${reasons ? `：${reasons}` : ''}；请补拍对应部位清晰特写，或由店员描述实际现象。`,
    )
  }
  return { items, guidance: [...new Set(guidance.filter(Boolean))] }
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
        currentTitle
          ? `只识别与「${currentTitle}」属于同一主项目的内容。`
          : '逐图逐一判断，不同图片指向不同部件或不同异常时必须分别建项；同一主项目的多个发现合并。',
        '请逐图观察，只输出能从照片或主诉支持的检测项目；无法判断时不要编造。',
        '每个项目必须同时给出具体问题结论和处理决策，不得输出“检查状态”“根据实际情况判断”“建议定期更换”等泛化表述。',
        'diagnosis 写具体部件、位置和可见异常，不要写拆卸、检查、对比等操作步骤。',
        'decision 只能是 repair（需处理）、monitor（暂不处理）、inspect（需补充检测），不得省略。',
        'repair 的 plan 写具体处理动作；monitor 的 plan 写不处理依据和复查条件。',
        '图片不足以确认时，不要把检查动作写进 items；改为在 unclearPhotos 中说明该图看不清什么、需要补拍什么。',
        '无法识别具体部件或问题时返回空 items，不要凑数；每张未得出明确结论的图片都必须列入 unclearPhotos。',
        '返回 JSON：{"items":[{"title":"项目名","diagnosis":"具体异常","decision":"repair|monitor|inspect","plan":"具体处理或补检动作","photoIndexes":[1]}],"unclearPhotos":[{"index":3,"reason":"画面过暗，无法确认漏油位置"}]}。',
        'photoIndexes 和 unclearPhotos.index 使用从 1 开始的图片序号。不要输出价格、配件品牌、配件类型或施工工时。',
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
          content: '你是汽车维修检测记录助手。你必须区分需处理、暂不处理和需补充检测；证据不足时不猜测，不做定价，不替店员决定配件。',
        },
        { role: 'user', content },
      ],
      temperature: 0.1,
      timeoutMs: Number(vision.timeoutMs || 90000),
      responseFormat: { type: 'json_object' },
      enableThinking: false,
    })
    const parsed = parseRecognitionOutput(result && result.text, photos)
    return {
      items: parsed.items,
      guidance: parsed.guidance,
      ...(parsed.items.length || parsed.guidance.length ? {} : { reason: 'no_clear_conclusion' }),
      generatedAt: new Date().toISOString(),
    }
  } catch (error) {
    console.warn('[repair-inspection] vision recognize failed', {
      albumId,
      error: String((error && error.message) || '').slice(0, 200),
    })
    return { items: [], reason: 'model_failed' }
  }
}

module.exports = { generateInspection, recognizeInspection, parseRecognitionOutput }
