/**
 * 维修主线 AI 服务（P0）
 * 真源：docs/04_维修过程相册/31_维修主线AI能力方案.md + .trae/specs/repair-ai-p0/spec.md
 *
 * 红线：
 * - generate 只写 repair_ai_suggestions，不写任何业务表；只有 accept 才写业务字段。
 * - 未授权 / 无 key / 模型失败 → 返回 200 + reason，不抛 5xx。
 * - 留证原图 URL 不落入 payload（rules 层已剥离）。
 */
const { prisma } = require('../lib/prisma')
const { config } = require('../config')
const { chatCompletion } = require('../lib/dashscope-chat')
const repairService = require('./repair-order.service')
const { resolveRepairAiCapability } = require('../utils/repair-ai-capability')
const rules = require('../utils/repair-ai-rules')
const {
  REPAIR_AI_STAGE,
  REPAIR_AI_KIND,
  REPAIR_AI_STATUS,
  REPAIR_AI_WRITEBACK_KINDS,
} = require('../../../constants/repair-ai')

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function fail(message, status = 400) {
  const e = new Error(message)
  e.status = status
  throw e
}

function emptyResult(reason) {
  return { suggestions: [], generatedAt: null, stale: false, reason }
}

function toView(row) {
  return {
    id: row.id,
    stage: row.stage,
    kind: row.kind,
    payload: row.payloadJson,
    status: row.status,
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt || null,
    acceptedBy: row.acceptedBy || '',
    model: row.model || '',
  }
}

async function resolveCapabilityForMerchant(merchantId) {
  const { getOrCreateSubscription } = require('./merchant-subscription.service')
  let sub = null
  if (merchantId) {
    try {
      sub = await getOrCreateSubscription(merchantId)
    } catch (_) {
      sub = null
    }
  }
  return resolveRepairAiCapability(sub, config.repairAi)
}

function targetRef(stage, body) {
  if (stage === REPAIR_AI_STAGE.QUOTE) return { quoteId: body.quoteId || null }
  if (stage === REPAIR_AI_STAGE.WORK) return { workId: body.workId || null }
  return {}
}

/* ----------------------------- 生成 ----------------------------- */

async function generateRepairAi(albumId, stage, body = {}, ctx = {}) {
  if (!Object.values(REPAIR_AI_STAGE).includes(stage)) fail('非法 stage', 400)
  if (stage === REPAIR_AI_STAGE.QUOTE && !body.quoteId) fail('缺少 quoteId', 400)
  if (stage === REPAIR_AI_STAGE.WORK && !body.workId) fail('缺少 workId', 400)

  const capability = await resolveCapabilityForMerchant(ctx.merchantId)
  if (!capability.enabled || !capability.entitled || !capability.llmEnabled) {
    return emptyResult(capability.reason || 'unavailable')
  }

  const view = await repairService.getRepairView(albumId, ctx)
  const context = rules.buildStageContext(view, stage, body)
  if (!context) fail('目标不存在', 404)

  // AC-07：已发出（issued 及以后）报价不产出可采纳写回的建议
  if (stage === REPAIR_AI_STAGE.QUOTE && context.quote.issued) {
    return emptyResult('quote_issued')
  }

  // work stage 需指定 kind，默认生成施工说明
  if (stage === REPAIR_AI_STAGE.WORK && !body.kind) {
    body = { ...body, kind: REPAIR_AI_KIND.WORK_INSTRUCTION }
  }

  const inputHash = rules.buildInputHash(stage, context, body)
  const force = body.force === true

  // 幂等：同 hash 已有 suggested 且非 force → 直接返回
  if (!force) {
    const existing = await prisma.repairAiSuggestion.findMany({
      where: {
        albumId,
        stage,
        status: REPAIR_AI_STATUS.SUGGESTED,
        inputHash,
        ...targetRef(stage, body),
      },
      orderBy: { createdAt: 'desc' },
    })
    if (existing.length) {
      return {
        suggestions: existing.map(toView),
        generatedAt: existing[0].createdAt,
        stale: false,
      }
    }
  }

  // 调模型（失败静默降级）
  const built = rules.buildMessages(stage, context, body, config.albumVision && config.albumVision.maxImages)
  const engine = built.useVision ? config.albumVision : config.geoLlm
  let parsed = []
  let modelName = ''
  try {
    const result = await chatCompletion({
      apiUrl: engine.apiUrl,
      apiKey: engine.apiKey,
      model: engine.model,
      messages: built.messages,
      temperature: 0.2,
      timeoutMs: config.repairAi.timeoutMs,
      enableThinking: false,
    })
    modelName = String(engine.model || '')
    parsed = rules.parseModelOutput(stage, result && result.text)
  } catch (error) {
    console.warn('[repair-ai] model failed', {
      stage,
      albumId,
      error: String((error && error.message) || '').slice(0, 200),
    })
    return emptyResult('model_failed')
  }

  if (!parsed.length) return emptyResult('no_result')

  const orderId = view.order.id

  // 旧 suggested（同目标）置 stale；accepted/ignored 不动
  await prisma.repairAiSuggestion.updateMany({
    where: {
      albumId,
      stage,
      status: REPAIR_AI_STATUS.SUGGESTED,
      ...targetRef(stage, body),
    },
    data: { status: REPAIR_AI_STATUS.STALE },
  })

  const rows = await Promise.all(
    parsed.map((item) => {
      const payload = item.payload
      const data = {
        id: genId('rai'),
        orderId,
        albumId,
        stage,
        kind: item.kind,
        payloadJson: payload,
        status: REPAIR_AI_STATUS.SUGGESTED,
        inputHash,
        model: modelName,
        modelVersion: modelName,
      }
      if (stage === REPAIR_AI_STAGE.QUOTE) {
        data.quoteId = body.quoteId || null
        data.issueId = (context.quote && context.quote.issueId) || null
      } else if (stage === REPAIR_AI_STAGE.WORK) {
        data.workId = body.workId || null
      } else if (stage === REPAIR_AI_STAGE.DELIVERY) {
        if (item.kind === REPAIR_AI_KIND.DELIVERY_COMPLETED) data.workId = payload.workId || null
        if (item.kind === REPAIR_AI_KIND.DELIVERY_REWORK) data.reworkId = payload.reworkId || null
      }
      return prisma.repairAiSuggestion.create({ data })
    }),
  )

  return {
    suggestions: rows.map(toView),
    generatedAt: new Date(),
    stale: false,
  }
}

/* ----------------------------- 列表 ----------------------------- */

async function listRepairAi(albumId, query = {}) {
  const where = { albumId }
  if (query.stage) where.stage = query.stage
  if (query.quoteId) where.quoteId = query.quoteId
  if (query.workId) where.workId = query.workId
  if (query.kind) where.kind = query.kind
  const rows = await prisma.repairAiSuggestion.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  return rows.map(toView)
}

/* ----------------------------- 采纳 / 忽略 ----------------------------- */

async function assertSuggestionOwnership(suggestionId, albumId) {
  const row = await prisma.repairAiSuggestion.findUnique({ where: { id: suggestionId } })
  if (!row) fail('建议不存在', 404)
  const order = await prisma.repairOrder.findUnique({
    where: { id: row.orderId },
    select: { albumId: true },
  })
  if (!order || order.albumId !== albumId) fail('建议不存在', 404)
  return row
}

// AC-07：报价类采纳只允许作用于草稿报价行，已发出版本不可改写
async function assertLineQuoteDraft(line, orderId) {
  if (!line || line.orderId !== orderId) fail('报价行不存在', 400)
  const quote = await prisma.repairQuote.findUnique({ where: { id: line.quoteId } })
  if (!quote || quote.orderId !== orderId || quote.status !== 'draft') {
    fail('已发出报价不可改写', 400)
  }
}

async function applyWriteback(row) {
  const kind = row.kind
  const payload = row.payloadJson || {}
  const orderId = row.orderId

  if (kind === REPAIR_AI_KIND.QUOTE_NAME) {
    const line = await prisma.repairQuoteLine.findUnique({ where: { id: payload.lineId } })
    await assertLineQuoteDraft(line, orderId)
    await prisma.repairQuoteLine.update({
      where: { id: payload.lineId },
      data: { name: String(payload.suggestedName || '').slice(0, 191) },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.QUOTE_SPLIT) {
    const line = await prisma.repairQuoteLine.findUnique({ where: { id: payload.lineId } })
    await assertLineQuoteDraft(line, orderId)
    const s = payload.suggested || {}
    const partFee = Number(s.partFee) || 0
    const laborFee = Number(s.laborFee) || 0
    await prisma.repairQuoteLine.update({
      where: { id: payload.lineId },
      data: {
        partFee,
        laborFee,
        amount: partFee + laborFee,
        partBrand: String(s.partBrand || '').slice(0, 191),
      },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.QUOTE_MISSING) {
    if (!row.quoteId) fail('缺少报价', 400)
    const quote = await prisma.repairQuote.findUnique({ where: { id: row.quoteId } })
    if (!quote || quote.orderId !== orderId) fail('报价不存在', 400)
    if (quote.status !== 'draft') fail('已发出报价不可新增行', 400)
    const last = await prisma.repairQuoteLine.findFirst({
      where: { quoteId: row.quoteId },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    })
    await prisma.repairQuoteLine.create({
      data: {
        id: genId('rql'),
        orderId,
        albumId: row.albumId,
        quoteId: row.quoteId,
        issueId: quote.issueId || null,
        name: String(payload.suggestedName || '').slice(0, 191) || 'AI 建议补充项',
        sortOrder: (last ? last.sortOrder : 0) + 1,
      },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.WORK_INSTRUCTION || kind === REPAIR_AI_KIND.DELIVERY_COMPLETED) {
    const work = await prisma.repairWork.findUnique({ where: { id: payload.workId } })
    if (!work || work.orderId !== orderId) fail('施工项不存在', 400)
    await prisma.repairWork.update({
      where: { id: payload.workId },
      data: { evidenceNote: String(payload.draft || '') },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.DELIVERY_REWORK) {
    const rework = await prisma.repairRework.findUnique({ where: { id: payload.reworkId } })
    if (!rework || rework.orderId !== orderId) fail('返工记录不存在', 400)
    await prisma.repairRework.update({
      where: { id: payload.reworkId },
      data: { note: String(payload.draft || '') },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.DELIVERY_UNPROCESSED) {
    const line = await prisma.repairQuoteLine.findUnique({ where: { id: payload.lineId } })
    if (!line || line.orderId !== orderId) fail('报价行不存在', 400)
    await prisma.repairQuoteLine.update({
      where: { id: payload.lineId },
      data: { decisionNote: String(payload.draft || '') },
    })
    return
  }

  if (kind === REPAIR_AI_KIND.DELIVERY_WARRANTY) {
    await prisma.repairReport.upsert({
      where: { orderId },
      create: {
        id: genId('rrp'),
        orderId,
        albumId: row.albumId,
        warrantyPeriod: String(payload.warrantyPeriod || ''),
        warrantyNotes: String(payload.warrantyNotes || ''),
        conclusion: String(payload.conclusion || ''),
      },
      update: {
        warrantyPeriod: String(payload.warrantyPeriod || ''),
        warrantyNotes: String(payload.warrantyNotes || ''),
        conclusion: String(payload.conclusion || ''),
      },
    })
    return
  }

  // work_evidence 等无写回 kind：采纳即已知悉，不写业务字段
  if (!REPAIR_AI_WRITEBACK_KINDS.includes(kind)) return
}

async function updateRepairAi(albumId, suggestionId, action, ctx = {}) {
  const row = await assertSuggestionOwnership(suggestionId, albumId)
  if (action === 'ignore') {
    const updated = await prisma.repairAiSuggestion.update({
      where: { id: suggestionId },
      data: { status: REPAIR_AI_STATUS.IGNORED },
    })
    return toView(updated)
  }
  if (action === 'accept') {
    if (row.status === REPAIR_AI_STATUS.ACCEPTED) return toView(row)
    await applyWriteback(row)
    const updated = await prisma.repairAiSuggestion.update({
      where: { id: suggestionId },
      data: {
        status: REPAIR_AI_STATUS.ACCEPTED,
        acceptedAt: new Date(),
        acceptedBy: String(ctx.actorName || ctx.merchantId || ''),
      },
    })
    return toView(updated)
  }
  fail('非法 action', 400)
}

module.exports = {
  generateRepairAi,
  listRepairAi,
  updateRepairAi,
  resolveCapabilityForMerchant,
}
