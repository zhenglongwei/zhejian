const { z } = require('zod');

const precheckPlanGenerateSchema = z.object({
  // 同一份接车事实已有编排时默认复用；店员明确要求重来才重新生成。
  force: z.boolean().optional().default(false)
});

module.exports = {
  precheckPlanGenerateSchema
};
