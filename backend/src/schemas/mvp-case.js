'use strict';

const { z } = require('zod');

const MAX_IMAGES = 18;
const MAX_GROUP_IMAGES = { intake: 4, inspection: 9, quote: 4, work: 9, warranty: 4, chat: 9 };

const faqSchema = z.object({
  question: z.string().trim().min(1).max(120),
  answer: z.string().trim().min(1).max(1200)
});

const articleSchema = z.object({
  title: z.string().trim().min(1, '缺少文章标题').max(120),
  vehicle: z.string().trim().max(240).optional().default(''),
  serviceName: z.string().trim().max(120).optional().default(''),
  summary: z.string().trim().max(1200).optional().default(''),
  symptom: z.string().trim().max(2000).optional().default(''),
  inspection: z.string().trim().max(2500).optional().default(''),
  repair: z.string().trim().max(3000).optional().default(''),
  result: z.string().trim().max(2000).optional().default(''),
  costNote: z.string().trim().max(1000).optional().default(''),
  warranty: z.string().trim().max(800).optional().default(''),
  faq: z.array(faqSchema).max(6).optional().default([])
});

const imageSchema = z.object({
  key: z.string().trim().min(1).max(500)
});

const imageGroupSchema = z.object({
  intake: z.array(imageSchema).max(4, '接车资料最多 4 张').optional().default([]),
  inspection: z.array(imageSchema).max(9, '检测照片最多 9 张').optional().default([]),
  quote: z.array(imageSchema).max(4, '报价单或费用资料最多 4 张').optional().default([]),
  work: z.array(imageSchema).max(9, '施工照片最多 9 张').optional().default([]),
  warranty: z.array(imageSchema).max(4, '质保资料最多 4 张').optional().default([]),
  chat: z.array(imageSchema).max(9, '聊天截图最多 9 张').optional().default([])
});

function hasNarrativeAnswers(answers) {
  return Object.values(answers || {}).some((value) => String(value == null ? '' : value).trim().length > 0);
}

const vehicleDetailsSchema = z.object({
  brand: z.string().trim().max(40).optional().default(''),
  series: z.string().trim().max(60).optional().default(''),
  model: z.string().trim().max(80).optional().default(''),
  modelYear: z.string().trim().max(20).optional().default(''),
  engineModel: z.string().trim().max(80).optional().default(''),
  displacement: z.string().trim().max(40).optional().default(''),
  gearbox: z.string().trim().max(80).optional().default(''),
  chassisCode: z.string().trim().max(80).optional().default(''),
  fuelType: z.string().trim().max(30).optional().default('')
}).optional().default({});

const workOrderSchema = z.object({
  orderId: z.string().trim().max(80).optional().default(''),
  plate: z.string().trim().max(20).optional().default(''),
  brand: z.string().trim().max(40).optional().default(''),
  model: z.string().trim().max(80).optional().default(''),
  modelYear: z.string().trim().max(20).optional().default(''),
  ownerName: z.string().trim().max(40).optional().default(''),
  ownerPhone: z.string().trim().max(30).optional().default(''),
  source: z.string().trim().max(20).optional().default(''),
  maintenanceDueAt: z.string().trim().max(20).optional().default(''),
  insuranceDueAt: z.string().trim().max(20).optional().default(''),
  inspectionDueAt: z.string().trim().max(20).optional().default('')
}).optional().default({});

const workOrderEditSchema = z.object({
  plate: z.string().trim().max(20).optional().default(''),
  vin: z.string().trim().max(20).optional().default(''),
  brand: z.string().trim().max(40).optional().default(''),
  model: z.string().trim().max(80).optional().default(''),
  modelYear: z.string().trim().max(20).optional().default(''),
  ownerName: z.string().trim().max(40).optional().default(''),
  ownerPhone: z.string().trim().max(30).optional().default(''),
  mileage: z.union([z.string(), z.number()]).optional().default('')
});

const workRecordSchema = z.object({
  symptom: z.string().trim().max(2000).optional().default(''),
  inspection: z.string().trim().max(2500).optional().default(''),
  repair: z.string().trim().max(3000).optional().default(''),
  notDone: z.string().trim().max(1000).optional().default(''),
  result: z.string().trim().max(2000).optional().default(''),
  costNote: z.string().trim().max(1000).optional().default(''),
  warranty: z.string().trim().max(800).optional().default(''),
  analysis: z.string().trim().max(1200).optional().default(''),
  process: z.string().trim().max(1200).optional().default('')
});

const workOrderUpdateSchema = z.object({
  article: articleSchema.optional(),
  record: workRecordSchema.optional(),
  workOrder: workOrderEditSchema.optional(),
  images: imageGroupSchema.optional()
});

const generateSchema = z.object({
  vin: z.string().trim().max(20).optional().default(''),
  vehicle: z.string().trim().max(240).optional().default(''),
  vehicleDetails: vehicleDetailsSchema,
  mileage: z.string().trim().max(30).optional().default(''),
  images: imageGroupSchema,
  answers: z.record(z.string(), z.string().trim().max(1200)).optional().default({}),
  workOrder: workOrderSchema
}).superRefine((value, ctx) => {
  const total = value.images.intake.length
    + value.images.inspection.length
    + value.images.quote.length
    + value.images.work.length
    + value.images.warranty.length
    + value.images.chat.length;
  if (!total && !hasNarrativeAnswers(value.answers)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['images'], message: '请至少填写一项信息或上传一张照片' });
  }
  if (total > MAX_IMAGES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['images'], message: `一次最多上传 ${MAX_IMAGES} 张照片` });
  }
});

const publishImageSchema = z.object({
  key: z.string().trim().min(1).max(500),
  sectionKey: z.enum(['symptom', 'inspect', 'repair', 'delivery', 'quote', 'warranty', '']).optional().default(''),
  caption: z.string().trim().max(500).optional().default('')
});

const publishSchema = z.object({
  article: articleSchema,
  images: z.array(publishImageSchema).max(12, '公开图片最多 12 张').optional().default([])
});

const docxSchema = z.object({
  article: articleSchema
});

module.exports = {
  MAX_IMAGES,
  MAX_GROUP_IMAGES,
  articleSchema,
  vehicleDetailsSchema,
  workOrderSchema,
  workOrderUpdateSchema,
  generateSchema,
  publishSchema,
  docxSchema
};
