const { z } = require('zod');
const {
  TEARDOWN_RESULTS,
  PART_MAX,
  REASON_MAX,
  INSPECT_TARGET_MAX,
  FINDING_MAX,
  SOURCE_ITEM_MAX
} = require('../../../constants/teardown');

const teardownPlanSchema = z.object({
  // 同一份预检事实已有草稿时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false)
});

const teardownPlanDecisionSchema = z.object({
  action: z.enum(['accept', 'reject', 'override']),
  part: z.string().trim().max(PART_MAX).optional().default(''),
  reason: z.string().trim().max(REASON_MAX).optional().default(''),
  inspectTarget: z.string().trim().max(INSPECT_TARGET_MAX).optional().default(''),
  note: z.string().trim().max(300, '说明不能超过 300 个字').optional().default('')
});

const teardownItemInput = z.object({
  id: z.string().max(80).optional().default(''),
  part: z.string().trim().min(1, '请填写拆检部位').max(PART_MAX),
  reason: z.string().trim().min(1, '请写明为什么必须拆').max(REASON_MAX),
  inspectTarget: z.string().trim().min(1, '请写明拆完看什么').max(INSPECT_TARGET_MAX),
  source: z.enum(['precheck', 'vehicle', 'manual']).optional().default('manual'),
  sourceItemName: z.string().trim().max(SOURCE_ITEM_MAX).optional().default('')
});

const teardownItemsSchema = z.object({
  items: z.array(teardownItemInput).max(20).optional().default([]),
  removeIds: z.array(z.string().trim().min(1).max(191)).max(50).optional().default([])
});

const teardownAuthorizationSchema = z.object({
  amount: z.number().int().positive(),
  feeTerms: z.string().trim().min(1, '请填写费用约定').max(80, '费用约定不能超过 80 个字'),
  risks: z.string().trim().min(2, '请写明拆检可预见风险').max(500),
  itemIds: z.array(z.string().trim().min(1).max(191)).max(20).optional().default([]),
  // 门店只能创建待车主确认的告知，或店员核对线下确认后代录；owner_link 只能由车主确认接口写入。
  confirmChannel: z.enum(['pending', 'staff_recorded', 'face', 'proxy']).optional().default('pending')
});

const teardownResultsSchema = z.object({
  items: z.array(z.object({
    id: z.string().trim().min(1).max(191),
    result: z.enum(TEARDOWN_RESULTS),
    finding: z.string().trim().max(FINDING_MAX).optional().default(''),
    photos: z.array(z.object({
      url: z.string().max(2000).min(1, '请先上传图片'),
      caption: z.string().trim().max(500).optional().default('')
    })).max(20).optional().default([])
  })).min(1, '请选择要记录结果的部位').max(20)
});

module.exports = {
  teardownPlanSchema,
  teardownPlanDecisionSchema,
  teardownItemsSchema,
  teardownAuthorizationSchema,
  teardownResultsSchema
};
