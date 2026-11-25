/**
 * 维修主线 AI · 规则层（纯函数，无副作用）
 * - 组装各 stage 的上下文（给模型 + 算 inputHash）
 * - 构造 messages（文本 / 视觉）
 * - 解析并校验模型输出（kind 白名单 + payload 必填字段，非法丢弃）
 * 真源：docs/04_维修过程相册/31_维修主线AI能力方案.md
 * 红线：留证原图 URL 只进 messages，不进落表 payload；inputHash 含图片指纹。
 */
const crypto = require('crypto')
const {
  REPAIR_AI_STAGE,
  REPAIR_AI_KIND,
} = require('../../../constants/repair-ai')

const KIND_BY_STAGE = {
  [REPAIR_AI_STAGE.QUOTE]: [
    REPAIR_AI_KIND.QUOTE_NAME,
    REPAIR_AI_KIND.QUOTE_MISSING,
    REPAIR_AI_KIND.QUOTE_SPLIT,
  ],
  [REPAIR_AI_STAGE.WORK]: [
    REPAIR_AI_KIND.WORK_INSTRUCTION,
    REPAIR_AI_KIND.WORK_EVIDENCE,
  ],
  [REPAIR_AI_STAGE.DELIVERY]: [
    REPAIR_AI_KIND.DELIVERY_COMPLETED,
    REPAIR_AI_KIND.DELIVERY_REWORK,
    REPAIR_AI_KIND.DELIVERY_UNPROCESSED,
    REPAIR_AI_KIND.DELIVERY_WARRANTY,
  ],
}

function text(v) {
  return v == null ? '' : String(v)
}

function toUrl(img) {
  if (!img) return ''
  if (typeof img === 'string') return img
  return text(img.url || img.tempFilePath || img.src || '')
}

function sha1(obj) {
  return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex')
}

/** 从模型文本里抠出 JSON（容错 markdown 代码块） */
function parseModelJson(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) {
    // 尝试数组
    const s = trimmed.indexOf('[')
    const e = trimmed.lastIndexOf(']')
    if (s < 0 || e <= s) return null
    try {
      return JSON.parse(trimmed.slice(s, e + 1))
    } catch (_) {
      return null
    }
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch (_) {
    return null
  }
}

/* --------------------------- 上下文组装 --------------------------- */

function buildQuoteContext(view, body) {
  const quote = (view.quotes || []).find((q) => q.id === body.quoteId)
  if (!quote) return null
  return {
    album: {
      plate: text((view.album || {}).plate),
      model: text((view.album || {}).modelLine),
      store: text((view.album || {}).storeName),
    },
    issueTitle: text(quote.issueTitle),
    quote: {
      id: quote.id,
      code: text(quote.code),
      status: text(quote.status),
      issued: Boolean(quote.issued),
      scopeText: text(quote.scopeText),
      discovery: text(quote.discovery),
      lines: (quote.lines || []).map((l) => ({
        id: l.id,
        name: text(l.name),
        note: text(l.note),
        amount: Number(l.amount) || 0,
        partFee: Number(l.partFee) || 0,
        laborFee: Number(l.laborFee) || 0,
        partBrand: text(l.partBrand),
        plan: text(l.plan),
        decision: text(l.decision),
      })),
    },
  }
}

function buildWorkContext(view, body) {
  const work = (view.work || []).find((w) => w.id === body.workId && !w.isVirtual)
  if (!work) return null
  return {
    album: {
      plate: text((view.album || {}).plate),
      model: text((view.album || {}).modelLine),
      store: text((view.album || {}).storeName),
    },
    issueTitle: text(
      ((view.issues || []).find((i) => i.id === work.issueId) || {}).title,
    ),
    work: {
      id: work.id,
      name: text(work.name),
      status: text(work.status),
      evidenceNote: text(work.evidenceNote),
      images: (work.images || []).map(toUrl).filter(Boolean),
    },
  }
}

function buildDeliveryContext(view) {
  const noteByLine = {}
  ;(view.issues || []).forEach((issue) => {
    ;(issue.projects || []).forEach((p) => {
      noteByLine[p.id] = text(p.decisionNote)
    })
  })
  return {
    album: {
      plate: text((view.album || {}).plate),
      model: text((view.album || {}).modelLine),
      store: text((view.album || {}).storeName),
    },
    completed: ((view.delivery || {}).completed || []).map((w) => ({
      id: w.id,
      name: text(w.name),
      verify: text(w.verify),
    })),
    reworks: (view.reworks || []).map((r) => ({
      id: r.id,
      reason: text(r.reason),
      note: text(r.note),
      itemNames: (r.itemNames || []).map(text),
      status: text(r.status),
    })),
    unprocessed: ((view.delivery || {}).unprocessed || []).map((l) => ({
      id: l.id,
      name: text(l.name),
      decision: text(l.decision),
      decisionLabel: text(l.decisionLabel),
      reason: text(l.reason),
      existingNote: noteByLine[l.id] || '',
    })),
    warranty: (() => {
      const w = (view.delivery || {}).warranty || {}
      return {
        period: text(w.period),
        notes: text(w.notes),
        conclusion: text(w.conclusion),
      }
    })(),
  }
}

function buildStageContext(view, stage, body) {
  if (stage === REPAIR_AI_STAGE.QUOTE) return buildQuoteContext(view, body)
  if (stage === REPAIR_AI_STAGE.WORK) return buildWorkContext(view, body)
  if (stage === REPAIR_AI_STAGE.DELIVERY) return buildDeliveryContext(view)
  return null
}

/* --------------------------- inputHash --------------------------- */

function buildInputHash(stage, context, body) {
  const base = { stage }
  if (stage === REPAIR_AI_STAGE.QUOTE) {
    base.quoteId = body.quoteId
    base.lines = (context.quote.lines || []).map((l) => ({
      id: l.id,
      name: l.name,
      partFee: l.partFee,
      laborFee: l.laborFee,
    }))
  } else if (stage === REPAIR_AI_STAGE.WORK) {
    base.workId = body.workId
    base.name = context.work.name
    base.evidenceNote = context.work.evidenceNote
    // 留证检查：图片指纹参与 hash，换图即重算
    base.images = context.work.images
  } else if (stage === REPAIR_AI_STAGE.DELIVERY) {
    base.completed = context.completed.map((w) => ({ id: w.id, name: w.name, verify: w.verify }))
    base.reworks = context.reworks.map((r) => ({ id: r.id, reason: r.reason, note: r.note }))
    base.unprocessed = context.unprocessed.map((l) => ({ id: l.id, name: l.name, decision: l.decision }))
    base.warranty = context.warranty
  }
  return sha1(base)
}

/* --------------------------- messages --------------------------- */

function buildMessages(stage, context, body, maxImages) {
  const kind = body.kind
  if (stage === REPAIR_AI_STAGE.QUOTE) {
    return {
      useVision: false,
      messages: [
        { role: 'system', content: '你是汽修门店的报价审核助手。只输出 JSON，不要解释、不要 markdown。' },
        {
          role: 'user',
          content: quotePrompt(context),
        },
      ],
    }
  }
  if (stage === REPAIR_AI_STAGE.WORK) {
    if (kind === REPAIR_AI_KIND.WORK_EVIDENCE) {
      const urls = (context.work.images || []).slice(0, maxImages || 8)
      return {
        useVision: true,
        messages: [
          { role: 'system', content: '你是汽修施工留证审核助手。只输出 JSON，不要解释。' },
          {
            role: 'user',
            content: [
              { type: 'text', text: evidencePrompt(context) },
              ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
            ],
          },
        ],
      }
    }
    return {
      useVision: false,
      messages: [
        { role: 'system', content: '你是汽修施工说明撰写助手。只输出 JSON，不要解释。' },
        { role: 'user', content: instructionPrompt(context) },
      ],
    }
  }
  // delivery
  return {
    useVision: false,
    messages: [
      { role: 'system', content: '你是汽修交车报告撰写助手。只输出 JSON，不要解释、不要 markdown。' },
      { role: 'user', content: deliveryPrompt(context, kind) },
    ],
  }
}

/* --------------------------- prompts --------------------------- */

function quotePrompt(ctx) {
  return [
    '请审核这张报价单，给出三类建议：项目命名规范、可能漏项、工时/配件拆分。',
    `车牌：${ctx.album.plate}；车型：${ctx.album.model}；问题：${ctx.issueTitle}。`,
    `报价单状态：${ctx.quote.status}；施工范围：${ctx.quote.scopeText}；发现：${ctx.quote.discovery}。`,
    '现有报价行：',
    JSON.stringify(ctx.quote.lines.map((l) => ({ name: l.name, note: l.note, amount: l.amount, partFee: l.partFee, laborFee: l.laborFee, partBrand: l.partBrand }))),
    '',
    '输出 JSON：{"suggestions":[{"kind":"quote_name","payload":{"lineId":"","currentName":"","suggestedName":"","reason":""}},{"kind":"quote_missing","payload":{"suggestedName":"","reason":"","evidence":""}},{"kind":"quote_split","payload":{"lineId":"","suggested":{"partFee":0,"laborFee":0,"partBrand":""},"reason":""}}]}',
    '要求：名称要具体可执行（如"前刹车片更换"而非"刹车"）；没有依据不要编造；没有建议就返回空数组。',
  ].join('\n')
}

function instructionPrompt(ctx) {
  return [
    '请为下面这个施工项生成一段施工说明（给车主看的完成情况说明），要求具体、不空泛、不下安全结论。',
    `车牌：${ctx.album.plate}；车型：${ctx.album.model}；问题：${ctx.issueTitle}。`,
    `施工项：${ctx.work.name}；当前说明：${ctx.work.evidenceNote || '（空）'}。`,
    '输出 JSON：{"suggestions":[{"kind":"work_instruction","payload":{"workId":"' + ctx.work.id + '","draft":""}}]}',
    '没有足够信息时 draft 返回空字符串。',
  ].join('\n')
}

function evidencePrompt(ctx) {
  return [
    '请检查这组施工留证照片是否完整覆盖了该施工项。',
    `施工项：${ctx.work.name}。`,
    '判断每张/整体是否能证明施工完成，指出缺少哪些关键留证（如施工前、施工中、完工效果、旧件、测量数据）。',
    '输出 JSON：{"suggestions":[{"kind":"work_evidence","payload":{"workId":"' + ctx.work.id + '","ok":[{"label":""}],"missing":[{"label":"","reason":""}]}}]}',
    '没有照片时 missing 给出"未上传施工照片"；照片齐全时 ok 列出覆盖项。',
  ].join('\n')
}

function deliveryPrompt(ctx, kind) {
  const wants = (k) => !kind || kind === k
  const parts = []
  parts.push('请为交车报告起草文案。只基于下方真实数据，不要编造。输出 JSON：{"suggestions":[...]}，每段一条。')
  parts.push(`车牌：${ctx.album.plate}；车型：${ctx.album.model}。`)
  if (wants(REPAIR_AI_KIND.DELIVERY_COMPLETED)) {
    parts.push('【已完成与验证】逐项给出完成情况说明（kind=delivery_completed，payload:{workId,draft}）：')
    parts.push(JSON.stringify(ctx.completed))
  }
  if (wants(REPAIR_AI_KIND.DELIVERY_REWORK) && ctx.reworks.length) {
    parts.push('【返工与质量记录】如有返工，给出返工说明（kind=delivery_rework，payload:{reworkId,draft}）：')
    parts.push(JSON.stringify(ctx.reworks.map((r) => ({ id: r.id, reason: r.reason, itemNames: r.itemNames }))))
  }
  if (wants(REPAIR_AI_KIND.DELIVERY_UNPROCESSED) && ctx.unprocessed.length) {
    parts.push('【本次未处理建议】逐条给车主一段说明话术（kind=delivery_unprocessed，payload:{lineId,draft}）：')
    parts.push(JSON.stringify(ctx.unprocessed.map((l) => ({ id: l.id, name: l.name, decisionLabel: l.decisionLabel, reason: l.reason }))))
  }
  if (wants(REPAIR_AI_KIND.DELIVERY_WARRANTY)) {
    parts.push('【质保与后续建议】给出质保期、质保注意事项、后续建议（kind=delivery_warranty，payload:{warrantyPeriod,warrantyNotes,conclusion}）：')
    parts.push('当前质保：' + JSON.stringify(ctx.warranty))
  }
  parts.push('没有对应数据的段不要输出；draft 为空则整条不要输出。')
  return parts.join('\n')
}

/* --------------------------- 解析与校验 --------------------------- */

function normalizePayload(kind, raw) {
  const p = raw && typeof raw === 'object' ? raw : {}
  switch (kind) {
    case REPAIR_AI_KIND.QUOTE_NAME: {
      const suggestedName = text(p.suggestedName).trim()
      if (!suggestedName) return null
      return {
        lineId: text(p.lineId),
        currentName: text(p.currentName),
        suggestedName,
        reason: text(p.reason),
      }
    }
    case REPAIR_AI_KIND.QUOTE_MISSING: {
      const suggestedName = text(p.suggestedName).trim()
      if (!suggestedName) return null
      return { suggestedName, reason: text(p.reason), evidence: text(p.evidence) }
    }
    case REPAIR_AI_KIND.QUOTE_SPLIT: {
      const lineId = text(p.lineId)
      const s = p.suggested || {}
      const partFee = Number(s.partFee) || 0
      const laborFee = Number(s.laborFee) || 0
      if (!lineId || (!partFee && !laborFee)) return null
      return {
        lineId,
        suggested: { partFee, laborFee, partBrand: text(s.partBrand) },
        reason: text(p.reason),
      }
    }
    case REPAIR_AI_KIND.WORK_INSTRUCTION: {
      const draft = text(p.draft).trim()
      if (!draft) return null
      return { workId: text(p.workId), draft }
    }
    case REPAIR_AI_KIND.WORK_EVIDENCE: {
      // 红线：payload 不得含图片 url
      const strip = (arr) =>
        (Array.isArray(arr) ? arr : [])
          .map((it) => (it && typeof it === 'object' ? { label: text(it.label), reason: text(it.reason) } : null))
          .filter((it) => it && it.label)
      return {
        workId: text(p.workId),
        ok: strip(p.ok),
        missing: strip(p.missing),
      }
    }
    case REPAIR_AI_KIND.DELIVERY_COMPLETED: {
      const draft = text(p.draft).trim()
      if (!draft) return null
      return { workId: text(p.workId), draft }
    }
    case REPAIR_AI_KIND.DELIVERY_REWORK: {
      const draft = text(p.draft).trim()
      if (!draft) return null
      return { reworkId: text(p.reworkId), draft }
    }
    case REPAIR_AI_KIND.DELIVERY_UNPROCESSED: {
      const draft = text(p.draft).trim()
      if (!draft) return null
      return { lineId: text(p.lineId), draft }
    }
    case REPAIR_AI_KIND.DELIVERY_WARRANTY: {
      const out = {
        warrantyPeriod: text(p.warrantyPeriod),
        warrantyNotes: text(p.warrantyNotes),
        conclusion: text(p.conclusion),
      }
      if (!out.warrantyPeriod && !out.warrantyNotes && !out.conclusion) return null
      return out
    }
    default:
      return null
  }
}

function parseModelOutput(stage, raw) {
  const parsed = parseModelJson(raw)
  if (!parsed) return []
  const allowed = new Set(KIND_BY_STAGE[stage] || [])
  const list = Array.isArray(parsed) ? parsed : parsed.suggestions
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const kind = text(item.kind)
    if (!allowed.has(kind)) continue
    const payload = normalizePayload(kind, item.payload)
    if (!payload) continue
    out.push({ kind, payload })
  }
  return out
}

module.exports = {
  KIND_BY_STAGE,
  buildStageContext,
  buildInputHash,
  buildMessages,
  parseModelOutput,
  parseModelJson,
}
