const { z } = require('zod');

const aiJudgmentDecisionSchema = z.object({
  action: z.enum(['accept', 'reject']),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

const aiJudgmentBatchSchema = z.object({
  judgmentIds: z.array(z.string().trim().min(1).max(191)).min(1, '请选择需要处理的 AI 判断').max(100),
  action: z.enum(['accept', 'reject']).optional().default('accept'),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

module.exports = { aiJudgmentDecisionSchema, aiJudgmentBatchSchema };
