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

const precheckPlanGenerateSchema = z.object({
  // 同一份接车事实已有编排时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false),
  // 给了编排草稿就不再另调模型，直接按现有口径落地。
  plan: z.object({
    checks: z.array(planCheckSchema).max(20).optional().default([]),
    hints: z.array(planHintSchema).max(20).optional().default([]),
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
