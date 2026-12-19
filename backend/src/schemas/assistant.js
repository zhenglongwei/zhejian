const { z } = require('zod');

const MAX_IMAGES = 9;
const MAX_TEXT = 500;
const MAX_ITEMS = 100;
const MAX_SUMMARY = 400;

const orderIdSchema = z.string().trim().min(1, '缺少工单编号').max(191);
const nodeSchema = z.enum(['precheck', 'work', 'quality', 'completion', 'delivery', 'case']);
// 对话记录编号由小程序生成，格式固定，避免把任意字符串写进主键。
const messageIdSchema = z.string().trim().regex(/^m_\d{10,15}_[a-z0-9]{1,12}$/, '对话记录编号格式不对');

// 页面把当前清单（名称、已记录结果、是否安全项）传进来，AI 只能在其中选择，不会自造项目名。
const assistantRecognizeSchema = z.object({
  node: nodeSchema,
  orderId: orderIdSchema,
  text: z.string().trim().max(MAX_TEXT).optional().default(''),
  images: z.array(z.object({
    url: z.string().trim().min(1).max(500)
  })).max(MAX_IMAGES, `一次最多 ${MAX_IMAGES} 张照片`).optional().default([]),
  context: z.object({
    // 店员当前填的车牌：工单还没保存时按它找这台车的历史档案。
    plate: z.string().trim().max(20).optional().default(''),
    items: z.array(z.object({
      name: z.string().trim().min(1).max(100),
      result: z.string().trim().max(20).optional().default(''),
      safety: z.boolean().optional().default(false)
    })).max(MAX_ITEMS).optional().default([])
  }).optional().default({}),
  // 这条消息在对话记录里的编号；之前的对话由服务端按工单和节点读取，不需要前端传。
  userMessageId: messageIdSchema.optional(),
  replyMessageId: messageIdSchema.optional()
});

// 读取某个节点已保存的对话。
const assistantMessagesQuerySchema = z.object({
  orderId: orderIdSchema,
  node: nodeSchema.optional().default('precheck')
});

// 应用留痕：记录 AI 应用了什么，并把应用结果写回对应的 AI 回复。
const assistantTraceSchema = z.object({
  orderId: orderIdSchema,
  messageId: messageIdSchema.optional(),
  fields: z.array(z.string().trim().max(40)).max(30).optional().default([]),
  items: z.array(z.string().trim().max(100)).max(MAX_ITEMS).optional().default([]),
  summary: z.object({
    fieldsText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    itemsText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    reviewText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    evidenceText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    skippedText: z.string().trim().max(MAX_SUMMARY).optional().default('')
  }).optional()
});

module.exports = {
  MAX_IMAGES,
  MAX_TEXT,
  assistantRecognizeSchema,
  assistantMessagesQuerySchema,
  assistantTraceSchema
};
