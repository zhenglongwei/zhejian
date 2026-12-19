const { z } = require('zod');

const MAX_IMAGES = 9;
const MAX_TEXT = 500;
const MAX_ITEMS = 100;

const orderIdSchema = z.string().trim().min(1, '缺少工单编号').max(191);

// 页面把当前清单（名称、已记录结果、是否安全项）传进来，AI 只能在其中选择，不会自造项目名。
const assistantRecognizeSchema = z.object({
  node: z.enum(['precheck', 'work', 'quality', 'completion', 'delivery', 'case']),
  orderId: orderIdSchema,
  text: z.string().trim().max(MAX_TEXT).optional().default(''),
  images: z.array(z.object({
    url: z.string().trim().min(1).max(500)
  })).max(MAX_IMAGES, `一次最多 ${MAX_IMAGES} 张照片`).optional().default([]),
  context: z.object({
    items: z.array(z.object({
      name: z.string().trim().min(1).max(100),
      result: z.string().trim().max(20).optional().default(''),
      safety: z.boolean().optional().default(false)
    })).max(MAX_ITEMS).optional().default([])
  }).optional().default({}),
  // 之前的对话文字（不含图片），用于理解「这张」「刚才那辆」之类的指代。
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    text: z.string().trim().max(MAX_TEXT)
  })).max(8).optional().default([])
});

// 应用留痕：只记录 AI 应用了什么，不记录对话全文。
const assistantTraceSchema = z.object({
  orderId: orderIdSchema,
  fields: z.array(z.string().trim().max(40)).max(30).optional().default([]),
  items: z.array(z.string().trim().max(100)).max(MAX_ITEMS).optional().default([])
});

module.exports = {
  MAX_IMAGES,
  MAX_TEXT,
  assistantRecognizeSchema,
  assistantTraceSchema
};
