const { z } = require('zod');
const { RESULTS, NOTE_MAX } = require('../../../constants/quality-assist');

const qualityAssistDraftSchema = z.object({
  // 显式重新预填：只重跑仍在待确认的判断，已拍板的同一份事实不再重试。
  force: z.boolean().optional().default(false)
});

const qualityAssistDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  note: z.string().trim().max(NOTE_MAX, '说明不能超过 300 个字').optional().default(''),
  // 改判时店员自己的处置：复验结果与实际情况说明。
  result: z.enum([...RESULTS, '']).optional().default(''),
  overrideNote: z.string().trim().max(NOTE_MAX, '说明不能超过 300 个字').optional().default('')
});

module.exports = {
  qualityAssistDraftSchema,
  qualityAssistDecisionSchema
};
