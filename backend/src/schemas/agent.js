const { z } = require('zod');

const nodeSchema = z.enum([
  'precheck',
  'quote',
  'settlement',
  'work',
  'quality',
  'teardown',
  'completion',
  'delivery',
  'case'
]);
const orderIdSchema = z.string().trim().min(1, '缺少工单编号').max(191);
const messageIdSchema = z.string().trim().regex(/^m_\d{10,15}_[a-z0-9]{1,12}$/, '对话记录编号格式不对');

const agentRunSchema = z.object({
  orderId: orderIdSchema,
  node: nodeSchema.optional().default('precheck'),
  text: z.string().trim().max(500).optional().default(''),
  images: z.array(z.object({
    url: z.string().trim().min(1).max(500)
  })).max(9, '一次最多 9 张照片').optional().default([]),
  // 页面当前状态：停在哪个节点、焦点在哪、页面上的草稿摘要，帮助模型理解店员这句话指什么。
  page: z.object({
    node: nodeSchema.optional(),
    focusItem: z.string().trim().max(100).optional().default(''),
    focusField: z.string().trim().max(40).optional().default(''),
    summary: z.string().trim().max(2000).optional().default(''),
    // 页面所有可见字段（含预检清单实时状态、未保存草稿等中文键值）：必须原样透传，
    // 不能只保留 demand，否则后端拿不到页面实时数据，AI 会误用服务端旧快照答非所问。
    fields: z.record(
      z.string().trim().min(1).max(60),
      z.union([z.string().max(8000), z.number(), z.boolean()])
    ).optional().default({})
  }).optional().default({}),
  userMessageId: messageIdSchema.optional(),
  replyMessageId: messageIdSchema.optional()
});

const agentConfirmSchema = z.object({
  orderId: orderIdSchema,
  token: z.string().trim().min(10, '缺少确认单').max(4000)
});

const agentUndoSchema = z.object({
  orderId: orderIdSchema,
  token: z.string().trim().min(10, '缺少撤回令牌').max(4000)
});

const agentDraftQuerySchema = z.object({
  orderId: orderIdSchema,
  node: nodeSchema.optional().default('quote')
});

module.exports = {
  agentRunSchema,
  agentConfirmSchema,
  agentUndoSchema,
  agentDraftQuerySchema
};
