/**
 * 维修主线 AI · 能力开关（双重门：总闸 REPAIR_AI_ENABLED + 套餐 repair_ai）
 * 真源：docs/04_维修过程相册/31_维修主线AI能力方案.md §3
 * 模型/key 复用 config.geoLlm（文本）与 config.albumVision（视觉），此处只判定可用性。
 */
const { config } = require('../config')
const {
  MERCHANT_PLAN,
  MERCHANT_SUBSCRIPTION_STATUS,
} = require('../constants/merchant-subscription')

function resolveRepairAiCapability(subscription, settings = {}) {
  // 总闸默认关：必须显式 REPAIR_AI_ENABLED=true
  const enabled = settings.enabled === true
  const requirePaid = settings.requirePaid === true
  const paidPlans =
    Array.isArray(settings.paidPlans) && settings.paidPlans.length
      ? settings.paidPlans.map((item) => String(item || '').trim()).filter(Boolean)
      : ['index_99', 'optimize_299']

  const geo = config.geoLlm || {}
  const vision = config.albumVision || {}
  const llmEnabled = Boolean(geo.apiKey || vision.apiKey)

  if (!enabled) {
    return {
      enabled: false,
      entitled: false,
      llmEnabled: false,
      billing: 'off',
      reason: 'ai_disabled',
    }
  }

  if (!llmEnabled) {
    return {
      enabled: true,
      entitled: false,
      llmEnabled: false,
      billing: 'off',
      reason: 'no_llm_key',
    }
  }

  const sub = subscription || {}
  const active = !sub.status || sub.status === MERCHANT_SUBSCRIPTION_STATUS.ACTIVE
  const plan = String((active ? sub.plan : '') || MERCHANT_PLAN.FREE)

  if (!requirePaid) {
    return {
      enabled: true,
      entitled: true,
      llmEnabled: true,
      billing: 'free',
      reason: 'promo_free',
      plan,
    }
  }

  const entitled = Boolean(active && paidPlans.includes(plan))
  return {
    enabled: true,
    entitled,
    llmEnabled: entitled,
    billing: 'paid',
    reason: entitled ? 'plan' : 'need_plan',
    plan,
  }
}

function publicRepairAiCapability(capability) {
  const cap = capability || {}
  return {
    enabled: cap.enabled === true,
    entitled: Boolean(cap.entitled),
  }
}

module.exports = {
  resolveRepairAiCapability,
  publicRepairAiCapability,
}
