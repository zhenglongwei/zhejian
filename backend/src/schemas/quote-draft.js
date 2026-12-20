const { z } = require('zod');
const { NAME_MAX, ADVICE_MAX } = require('../../../constants/quote-draft');

const quoteDraftSchema = z.object({
  // 同一份检测事实已有草稿时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false),
  // 预检未完成时由店员本人选择「仍然报价」：放行起草并留痕，草稿仍需店员在报价页确认后发出。
  forceWithoutPrecheck: z.boolean().optional().default(false)
});

const quoteDraftDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  name: z.string().trim().max(NAME_MAX).optional().default(''),
  partAdvice: z.string().trim().max(ADVICE_MAX).optional().default(''),
  laborAdvice: z.string().trim().max(ADVICE_MAX).optional().default(''),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

module.exports = { quoteDraftSchema, quoteDraftDecisionSchema };
