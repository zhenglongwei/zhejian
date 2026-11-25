/**
 * 维修主线 AI 能力常量（前后端共用 · 纯数据，无依赖）
 * 真源：constants/repair-ai.js；前端与 backend 均直接 require 本文件。
 * 产品口径：docs/04_维修过程相册/31_维修主线AI能力方案.md
 */

const REPAIR_AI_STAGE = {
  QUOTE: 'quote',
  WORK: 'work',
  DELIVERY: 'delivery',
}

const REPAIR_AI_KIND = {
  // 报价
  QUOTE_NAME: 'quote_name',
  QUOTE_MISSING: 'quote_missing',
  QUOTE_SPLIT: 'quote_split',
  // 施工
  WORK_INSTRUCTION: 'work_instruction',
  WORK_EVIDENCE: 'work_evidence',
  // 交车报告
  DELIVERY_COMPLETED: 'delivery_completed',
  DELIVERY_REWORK: 'delivery_rework',
  DELIVERY_UNPROCESSED: 'delivery_unprocessed',
  DELIVERY_WARRANTY: 'delivery_warranty',
}

const REPAIR_AI_STATUS = {
  SUGGESTED: 'suggested',
  ACCEPTED: 'accepted',
  IGNORED: 'ignored',
  STALE: 'stale',
}

// 采纳后需要写回业务字段的 kind（其余仅展示/提醒，无写回）
const REPAIR_AI_WRITEBACK_KINDS = [
  REPAIR_AI_KIND.QUOTE_NAME,
  REPAIR_AI_KIND.QUOTE_MISSING,
  REPAIR_AI_KIND.QUOTE_SPLIT,
  REPAIR_AI_KIND.WORK_INSTRUCTION,
  REPAIR_AI_KIND.DELIVERY_COMPLETED,
  REPAIR_AI_KIND.DELIVERY_REWORK,
  REPAIR_AI_KIND.DELIVERY_UNPROCESSED,
  REPAIR_AI_KIND.DELIVERY_WARRANTY,
]

const REPAIR_AI_STAGE_LABEL = {
  [REPAIR_AI_STAGE.QUOTE]: '报价检查',
  [REPAIR_AI_STAGE.WORK]: '施工说明与留证',
  [REPAIR_AI_STAGE.DELIVERY]: '交车报告起草',
}

const REPAIR_AI_KIND_LABEL = {
  [REPAIR_AI_KIND.QUOTE_NAME]: '项目命名',
  [REPAIR_AI_KIND.QUOTE_MISSING]: '漏项补充',
  [REPAIR_AI_KIND.QUOTE_SPLIT]: '工时/配件拆分',
  [REPAIR_AI_KIND.WORK_INSTRUCTION]: '施工说明',
  [REPAIR_AI_KIND.WORK_EVIDENCE]: '留证检查',
  [REPAIR_AI_KIND.DELIVERY_COMPLETED]: '已完成与验证',
  [REPAIR_AI_KIND.DELIVERY_REWORK]: '返工与质量记录',
  [REPAIR_AI_KIND.DELIVERY_UNPROCESSED]: '本次未处理建议',
  [REPAIR_AI_KIND.DELIVERY_WARRANTY]: '质保与后续建议',
}

module.exports = {
  REPAIR_AI_STAGE,
  REPAIR_AI_KIND,
  REPAIR_AI_STATUS,
  REPAIR_AI_WRITEBACK_KINDS,
  REPAIR_AI_STAGE_LABEL,
  REPAIR_AI_KIND_LABEL,
}
