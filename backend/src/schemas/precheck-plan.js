const { z } = require('zod');
const { PLAN_DECISIONS } = require('../../../constants/precheck-plan');

const precheckPlanGenerateSchema = z.object({
  // 同一份接车事实已有编排时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false)
});

const precheckPlanDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  decision: z.string().trim().max(20).optional().default(''),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
}).superRefine((value, ctx) => {
  if (value.action === 'override' && !PLAN_DECISIONS.includes(value.decision)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision'], message: '请选择改判后的处置' });
  }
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
