const { z } = require('zod');

const phoneSchema = z.string().trim().max(30, '联系电话过长').optional();
const requiredPhoneSchema = z.string().trim().min(5, '请填写联系电话').max(30, '联系电话过长');

const registerStoreSchema = z.object({
  name: z.string().trim().min(2, '请填写门店名称').max(80, '门店名称不能超过 80 字'),
  address: z.string().trim().min(2, '请填写门店地址').max(200, '地址不能超过 200 字'),
  ownerName: z.string().trim().min(1, '请填写老板姓名').max(40, '姓名不能超过 40 字'),
  phone: requiredPhoneSchema
});

const publicTextListSchema = z.array(z.string().trim().max(80)).max(30).optional();

const feeTermSchema = z.object({
  term: z.string().trim().min(1, '请填写自定义约定').max(80, '自定义约定不能超过 80 个字')
});

// 本店历史项目价格查询：names 支持逗号分隔或重复参数，orderId 用于排除本单。
const itemPriceQuerySchema = z.object({
  names: z.preprocess((value) => {
    const list = Array.isArray(value) ? value : String(value || '').split(/[,\n]/);
    return list.map((item) => String(item || '').trim()).filter(Boolean);
  }, z.array(z.string().min(1).max(120)).min(1, '请提供项目名称').max(20, '一次最多查询 20 个项目')),
  orderId: z.string().trim().max(191).optional().default('')
});

const updateStoreSchema = z.object({
  name: z.string().trim().min(2, '请填写门店名称').max(80).optional(),
  address: z.string().trim().min(2, '请填写门店地址').max(200).optional(),
  contactName: z.string().trim().min(1, '请填写联系人').max(40).optional(),
  phone: phoneSchema,
  city: z.string().trim().max(40).optional(),
  openingHours: z.string().trim().max(120).optional(),
  intro: z.string().trim().max(2000).optional(),
  services: publicTextListSchema,
  capabilities: publicTextListSchema,
  certificates: publicTextListSchema,
  publicProfile: z.boolean().optional(),
  certificateNoteDefault: z.string().trim().max(200, '未签发说明不能超过 200 字').optional()
}).refine((value) => Object.keys(value).length > 0, '没有需要更新的内容');

module.exports = { registerStoreSchema, updateStoreSchema, feeTermSchema, itemPriceQuerySchema };
