const { z } = require('zod');

const precheckPlanGenerateSchema = z.object({
  // 同一份接车事实已有编排时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false)
});

// 改判 = 店员给出自己的检测项（AI 原判断保留）；必填项由服务端按口径校验并给出可读提示。
const precheckPlanDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  name: z.string().trim().max(60).optional().default(''),
  why: z.string().trim().max(300).optional().default(''),
  method: z.string().trim().max(20).optional().default(''),
  part: z.string().trim().max(60).optional().default(''),
  teardownReason: z.string().trim().max(300).optional().default(''),
  lookFor: z.string().trim().max(300).optional().default(''),
  risks: z.string().trim().max(300).optional().default(''),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

const precheckPlanBatchSchema = z.object({
  judgmentIds: z.array(z.string().trim().min(1).max(191)).min(1, '请选择需要处理的 AI 判断').max(100),
  action: z.enum(['accept', 'reject']).optional().default('accept'),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

module.exports = {
  precheckPlanGenerateSchema,
  precheckPlanDecisionSchema,
  precheckPlanBatchSchema
};
