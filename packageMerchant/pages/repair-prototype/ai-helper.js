/**
 * 维修主线 AI · 前端助手（quote/work/delivery 三页共用）
 * 真源：backend/src/routes/merchant-repair.js AI 接口
 * 约定：页面 data 上挂 aiLoading / aiSuggestions / aiReason，并实现 refresh()
 */
const api = require('../../../services/merchant-repair')
const {
  REPAIR_AI_KIND,
  REPAIR_AI_KIND_LABEL,
} = require('../../../constants/repair-ai')

const REASON_TEXT = {
  ai_disabled: 'AI 未开启',
  no_llm_key: '模型未配置',
  need_plan: '当前套餐不含 AI 能力',
  model_failed: '模型暂时不可用',
  no_result: '暂无可执行建议',
  no_clear_conclusion: '未得到明确结论，请补充检测照片或手动填写',
  unavailable: 'AI 暂不可用',
}

function reasonText(reason) {
  return REASON_TEXT[reason] || 'AI 暂不可用'
}

function joinLabels(list) {
  return (Array.isArray(list) ? list : [])
    .map((it) => (it && (it.label || it.name)) || '')
    .filter(Boolean)
    .join('、')
}

function formatSuggestion(s) {
  const kind = s.kind
  const p = s.payload || {}
  let title = REPAIR_AI_KIND_LABEL[kind] || kind
  let desc = ''
  switch (kind) {
    case REPAIR_AI_KIND.QUOTE_NAME:
      desc = `${p.currentName || '（未命名）'} → ${p.suggestedName || ''}${p.reason ? '（' + p.reason + '）' : ''}`
      break
    case REPAIR_AI_KIND.QUOTE_MISSING:
      desc = `建议补充：${p.suggestedName || ''}${p.reason ? '（' + p.reason + '）' : ''}`
      break
    case REPAIR_AI_KIND.QUOTE_SPLIT:
      desc = `${p.reason || ''}：配件 ${(p.suggested || {}).partFee || 0} / 工时 ${(p.suggested || {}).laborFee || 0}`
      break
    case REPAIR_AI_KIND.WORK_INSTRUCTION:
    case REPAIR_AI_KIND.DELIVERY_COMPLETED:
    case REPAIR_AI_KIND.DELIVERY_REWORK:
    case REPAIR_AI_KIND.DELIVERY_UNPROCESSED:
      desc = p.draft || ''
      break
    case REPAIR_AI_KIND.WORK_EVIDENCE: {
      const ok = joinLabels(p.ok)
      const missing = (p.missing || []).map((m) => `${m.label}：${m.reason}`).filter(Boolean).join('；')
      desc = [ok ? '已覆盖：' + ok : '', missing ? '缺少：' + missing : ''].filter(Boolean).join('\n')
      break
    }
    case REPAIR_AI_KIND.DELIVERY_WARRANTY:
      desc = [p.warrantyPeriod, p.warrantyNotes, p.conclusion].filter(Boolean).join('\n')
      break
    default:
      desc = ''
  }
  return { id: s.id, kind, title, desc, status: s.status || 'suggested' }
}

async function generate(page, albumId, stage, opts) {
  page.setData({ aiLoading: true, aiReason: '', aiSuggestions: [] })
  try {
    const res = await api.generateRepairAi(albumId, stage, opts || {})
    const suggestions = (res && res.suggestions) || []
    if (!suggestions.length) {
      page.setData({
        aiLoading: false,
        aiReason: reasonText((res && res.reason) || 'no_result'),
      })
      return
    }
    page.setData({
      aiLoading: false,
      aiSuggestions: suggestions.map(formatSuggestion),
    })
  } catch (e) {
    page.setData({
      aiLoading: false,
      aiReason: (e && e.message) || 'AI 调用失败',
    })
  }
}

async function accept(page, albumId, suggestionId) {
  try {
    await api.acceptRepairAi(albumId, suggestionId)
    wx.showToast({ title: '已采纳', icon: 'none' })
    page.setData({ aiSuggestions: [] })
    if (typeof page.refresh === 'function') await page.refresh()
  } catch (e) {
    wx.showToast({ title: (e && e.message) || '采纳失败', icon: 'none' })
  }
}

async function ignore(page, albumId, suggestionId) {
  try {
    await api.ignoreRepairAi(albumId, suggestionId)
    const list = (page.data.aiSuggestions || []).filter((s) => s.id !== suggestionId)
    page.setData({ aiSuggestions: list })
  } catch (e) {
    wx.showToast({ title: (e && e.message) || '操作失败', icon: 'none' })
  }
}

module.exports = { generate, accept, ignore, reasonText, formatSuggestion }
