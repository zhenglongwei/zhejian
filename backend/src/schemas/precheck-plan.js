const { z } = require('zod');

// 对话框这一次调用一并给出的编排草稿：字段与编排提示词一一对应，落库前仍按现有口径校验。
const planCheckSchema = z.object({
  name: z.string().trim().max(80).optional().default(''),
  purpose: z.string().trim().max(400).optional().default(''),
  beyondFixed: z.string().trim().max(400).optional().default(''),
  method: z.string().trim().max(20).optional().default(''),
  part: z.string().trim().max(120).optional().default(''),
  teardownWhy: z.string().trim().max(400).optional().default(''),
  lookFor: z.string().trim().max(400).optional().default(''),
  risks: z.string().trim().max(400).optional().default(''),
  relatedFixedItemKey: z.string().trim().max(80).optional().default(''),
  confidence: z.string().trim().max(10).optional().default('')
});

const planHintSchema = z.object({
  fixedItemKey: z.string().trim().max(80).optional().default(''),
  text: z.string().trim().max(300).optional().default(''),
  confidence: z.string().trim().max(10).optional().default('')
});

// AI 诊断段：方向 + 依据 + 下一步动作类型；措辞为待排查方向，不下定论。
const planDiagnosisSchema = z.object({
  symptomSummary: z.string().trim().max(200).optional().default(''),
  directions: z.array(z.object({
    title: z.string().trim().max(60).optional().default(''),
    rationale: z.string().trim().max(300).optional().default(''),
    action: z.string().trim().max(20).optional().default(''),
    actionText: z.string().trim().max(300).optional().default(''),
    confidence: z.string().trim().max(10).optional().default('medium'),
    located: z.boolean().optional().default(false)
  })).max(5).optional().default([]),
  roadTestAdvice: z.object({
    suggested: z.boolean().optional().default(false),
    reason: z.string().trim().max(300).optional().default(''),
    optional: z.boolean().optional().default(true)
  }).nullable().optional(),
  needMoreInfo: z.object({
    needed: z.boolean().optional().default(false),
    askText: z.string().trim().max(300).optional().default('')
  }).optional(),
  repairAdvice: z.string().trim().max(300).optional().default('')
});

// 页面当前本地记录的异常发现（尚未落库时随请求带上，供本轮编排基于最新症状）。
const planFindingSchema = z.object({
  name: z.string().trim().max(80).optional().default(''),
  bodyPart: z.string().trim().max(120).optional().default(''),
  note: z.string().trim().max(500).optional().default('')
});

const precheckPlanGenerateSchema = z.object({
  // 同一份接车事实已有编排时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false),
  findings: z.array(planFindingSchema).max(20).optional().default([]),
  // 给了编排草稿就不再另调模型，直接按现有口径落地。
  plan: z.object({
    checks: z.array(planCheckSchema).max(20).optional().default([]),
    hints: z.array(planHintSchema).max(20).optional().default([]),
    diagnosis: planDiagnosisSchema.nullable().optional(),
    roadTest: z.object({
      required: z.boolean().optional(),
      reason: z.string().trim().max(400).optional().default(''),
      confidence: z.string().trim().max(10).optional().default('')
    }).nullable().optional()
  }).optional(),
  // 给出草稿的模型名，只用于留痕。
  model: z.string().trim().max(40).optional().default('')
});

module.exports = {
  precheckPlanGenerateSchema,
  planCheckSchema,
  planHintSchema
};
