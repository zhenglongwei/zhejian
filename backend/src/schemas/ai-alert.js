const { z } = require('zod');
const { TARGET_MAX } = require('../../../constants/ai-alert');

// 扫描时允许带上页面正在编辑、尚未发出的报价行与交车里程；不带就按已保存的单据状态判断。
const alertScanSchema = z.object({
  quote: z.object({
    kind: z.enum(['main', 'supplement']).optional().default('main'),
    lines: z.array(z.object({
      name: z.string().trim().max(TARGET_MAX).optional().default(''),
      price: z.number().int().nonnegative().optional().default(0),
      supplyType: z.enum(['service', 'parts', '']).optional().default(''),
      warranty: z.string().trim().max(120).optional().default(''),
      photoId: z.string().trim().max(191).optional().default(''),
      note: z.string().trim().max(500).optional().default('')
    })).max(50).optional().default([])
  }).optional(),
  finalMileage: z.union([
    z.number().int().nonnegative(),
    z.string().trim().max(12)
  ]).optional()
});

module.exports = { alertScanSchema };
