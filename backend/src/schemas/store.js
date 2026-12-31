const { z } = require('zod');

const phoneSchema = z.string().trim().max(30, '联系电话过长').optional();
const requiredPhoneSchema = z.string().trim().min(5, '请填写联系电话').max(30, '联系电话过长');

const latitudeSchema = z.number().min(-90, '纬度超出范围').max(90, '纬度超出范围');
const longitudeSchema = z.number().min(-180, '经度超出范围').max(180, '经度超出范围');

const registerStoreSchema = z.object({
  name: z.string().trim().min(2, '请填写门店名称').max(80, '门店名称不能超过 80 字'),
  address: z.string().trim().min(2, '请填写门店地址').max(200, '地址不能超过 200 字'),
  // 地图选点自动带出的坐标；兼容旧版本只传文字地址的开店请求。
  latitude: latitudeSchema.nullable().optional(),
  longitude: longitudeSchema.nullable().optional(),
  ownerName: z.string().trim().min(1, '请填写老板姓名').max(40, '姓名不能超过 40 字'),
  phone: requiredPhoneSchema
}).refine((value) => (typeof value.latitude === 'number') === (typeof value.longitude === 'number'), '门店经纬度需同时提供');

const publicTextListSchema = z.array(z.string().trim().max(80)).max(30).optional();

const storePhotoSchema = z.object({
  id: z.string().trim().max(191).optional().default(''),
  key: z.string().trim().max(500).optional().default(''),
  url: z.string().trim().max(500).optional().default('')
});
const profilePhotosSchema = z.object({
  storefront: z.array(storePhotoSchema).max(3).optional(),
  reception: z.array(storePhotoSchema).max(9).optional(),
  workshop: z.array(storePhotoSchema).max(9).optional(),
  bays: z.array(storePhotoSchema).max(9).optional(),
  equipment: z.array(storePhotoSchema).max(9).optional()
}).optional();
const timeSchema = z.string().trim().regex(/^$|^([01]\d|2[0-3]):[0-5]\d$/, '营业时间格式不正确');
const businessHoursSchema = z.object({
  openTime: timeSchema.optional().default(''),
  closeTime: timeSchema.optional().default(''),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional().default([]),
  note: z.string().trim().max(80).optional().default('')
}).refine((value) => !!value.openTime === !!value.closeTime, '请同时填写开始和结束营业时间').optional();
const technicianSchema = z.object({
  id: z.string().trim().max(191).optional().default(''),
  name: z.string().trim().min(1, '请填写技师姓名').max(40),
  years: z.number().int().min(0).max(60).optional().default(0),
  avatar: z.string().trim().max(500).optional().default('')
});
const qualificationSchema = z.object({
  type: z.string().trim().max(80).optional().default(''),
  number: z.string().trim().max(80).optional().default(''),
  photo: z.string().trim().max(500).optional().default(''),
  newEnergy: z.boolean().optional().default(false),
  newEnergyNumber: z.string().trim().max(80).optional().default(''),
  newEnergyPhoto: z.string().trim().max(500).optional().default(''),
  newEnergyValidTo: z.string().trim().regex(/^$|^\d{4}-\d{2}-\d{2}$/, '新能源资质有效期格式不正确').optional().default('')
}).optional();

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
  invoiceNote: z.string().trim().max(160).optional(),
  partsPolicy: z.array(z.enum([
    'safety_original', 'offer_tiers', 'no_salvage',
    'notice_salvage', 'customer_parts_written', 'warranty_written'
  ])).max(6).optional(),
  officialLinks: z.array(z.string().trim().max(300)).max(5).optional(),
  services: publicTextListSchema,
  capabilities: publicTextListSchema,
  certificates: publicTextListSchema,
  profilePhotos: profilePhotosSchema,
  businessHours: businessHoursSchema,
  equipmentTags: publicTextListSchema,
  technicians: z.array(technicianSchema).max(12).optional(),
  qualification: qualificationSchema,
  latitude: latitudeSchema.nullable().optional(),
  longitude: longitudeSchema.nullable().optional(),
  showLicense: z.boolean().optional(),
  showQualification: z.boolean().optional(),
  publicProfile: z.boolean().optional()
}).refine((value) => Object.keys(value).length > 0, '没有需要更新的内容');

module.exports = { registerStoreSchema, updateStoreSchema, feeTermSchema, itemPriceQuerySchema };
