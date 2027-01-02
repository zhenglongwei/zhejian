const { z } = require('zod');
const { badRequest } = require('../lib/http-error');
const { normalizeVin, isValidVin } = require('../domain/vin');
const { normalizePlate } = require('../domain/plate');

const vinFieldSchema = z.string()
  .transform(normalizeVin)
  .pipe(z.string().max(17, '车架号应为 17 位').refine(
    isValidVin,
    '请输入 17 位有效车架号，并核对第 10 位年份码'
  ));

const vinSchema = z.string()
  .transform(normalizeVin)
  .pipe(z.string().max(17, '车架号应为 17 位').refine(
    (value) => value === '' || isValidVin(value),
    '请输入 17 位有效车架号，并核对第 10 位年份码'
  ))
  .optional();

const vinDecodeSchema = z.object({ vin: vinFieldSchema });

const intakeSchema = z.object({
  // 草稿允许先存部分登记内容；正式提交仍要求车牌、里程和车主诉求。
  draft: z.boolean().optional(),
  plate: z.string().trim().max(20).transform(normalizePlate).optional().default(''),
  vin: vinSchema,
  brand: z.string().trim().max(40).optional(),
  model: z.string().trim().max(80).optional(),
  modelYear: z.string().trim().max(20).optional(),
  engineModel: z.string().trim().max(80).optional(),
  chassisCode: z.string().trim().max(80).optional(),
  displacement: z.string().trim().max(40).optional(),
  gearbox: z.string().trim().max(80).optional(),
  fuelType: z.string().trim().max(30).optional(),
  mileage: z.union([z.string(), z.number()]).optional().default(''),
  demand: z.string().trim().max(300).optional().default(''),
  // 故障出现时间与条件：与诉求一起自动保存，供 AI 编排检测清单。
  symptomCondition: z.string().trim().max(300).optional(),
  aiAssistEnabled: z.boolean().optional(),
  ownerName: z.string().trim().max(40).optional(),
  ownerPhone: z.string().trim().max(20).optional(),
  expectedDeliveryAt: z.number().int().positive().nullable().optional(),
  fuelLevel: z.string().trim().max(30).optional(),
  belongings: z.string().trim().max(500).optional(),
  complete: z.boolean().optional(),
  photos: z.array(z.object({
    id: z.string().max(80).optional(),
    url: z.string().max(2000).optional().default(''),
    caption: z.string().trim().max(500),
    captionSource: z.enum(['auto', 'manual', '']).optional(),
    stage: z.string().max(30).optional().default('intake'),
    evidenceKind: z.enum(['dashboard', 'belongings', 'odometer', 'fuel_level', 'plate', 'vin', '']).optional().default('')
  })).max(100).optional()
});

const inspectionSchema = z.object({
  inspectState: z.enum(['none', 'doing', 'done', 'normal', 'skipped']).optional(),
  complete: z.boolean().optional(),
  fuelLevel: z.string().trim().max(30).optional(),
  belongings: z.string().trim().max(500).optional(),
  timelineText: z.string().trim().max(120).optional(),
  precheckMode: z.enum(['quick', 'full']).optional(),
  quotePath: z.enum(['direct', 'after_teardown', '']).optional().default(''),
  symptomCondition: z.string().trim().max(300).optional(),
  aiAssistEnabled: z.boolean().optional(),
  liftDone: z.boolean().optional(),
  // 新版预检页把历史 intake 照片一并纳入 A 组管理；旧客户端不传时仍保留原接车照片。
  manageIntakePhotos: z.boolean().optional().default(false),
  items: z.array(z.object({
    id: z.string().max(80).optional(),
    key: z.string().max(80).optional().default(''),
    name: z.string().trim().min(1).max(100),
    groupName: z.string().trim().max(40).optional().default(''),
    checklistKey: z.string().max(80).optional().default(''),
    // 四态：正常 / 异常 / 未检（已确认未检查）/ 不适用；空串只表示尚未选择。
    result: z.enum(['normal', 'abnormal', 'unchecked', 'na', '']).optional().default(''),
    handling: z.enum(['now', 'suggest', 'observe', '']).optional().default(''),
    // 建议动作：换件 / 维修 / 调整 / 紧固 / 清洁 / 补充；measure 为实测值文本（如 2.5mm）
    action: z.enum(['replace', 'repair', 'adjust', 'tighten', 'clean', 'refill', '']).optional().default(''),
    measure: z.string().trim().max(40).optional().default(''),
    bodyPart: z.string().trim().max(120).optional().default(''),
    ownerAdvice: z.string().trim().max(300).optional(),
    ownerAdviceStatus: z.enum(['', 'draft', 'confirmed']).optional().default(''),
    // 旧字段：新四态提交时由服务端派生，旧客户端提交时反向映射
    disposition: z.enum(['quote', 'observe', '']).optional().default(''),
    state: z.enum(['fix', 'watch', 'ok']).or(z.literal('')).optional().default(''),
    photoId: z.string().optional(),
    note: z.string().max(500).optional(),
    planSource: z.string().max(30).optional(),
    planRequired: z.boolean().optional(),
    planMethod: z.enum(['visual', 'function', 'instrument', 'lift', 'road', '']).optional(),
    planGuide: z.string().max(300).optional(),
    planReason: z.string().max(200).optional()
  })).max(100).optional(),
  photos: z.array(z.object({
    id: z.string().max(80).optional(),
    url: z.string().max(2000).optional().default(''),
    caption: z.string().trim().max(500),
    captionSource: z.enum(['auto', 'manual', '']).optional(),
    stage: z.string().max(30).optional().default('inspect'),
    itemKey: z.string().max(80).optional().default(''),
    bodyPart: z.string().trim().max(120).optional().default(''),
    evidenceKind: z.enum(['dashboard', 'belongings', 'odometer', 'fuel_level', 'plate', 'vin', '']).optional().default('')
  })).max(100).optional()
});

const quoteSchema = z.object({
  kind: z.enum(['main', 'supplement']).optional().default('main'),
  changeReason: z.string().trim().max(500).optional().default(''),
  diagnosticAuthorizationId: z.string().max(80).optional().default(''),
  // 预检未完成时由店员本人选择「仍然报价」：服务端放行，并把标记与当时缺哪些项写进报价单与审计。
  forceWithoutPrecheck: z.boolean().optional().default(false),
  // 施工页新建、尚未落库的现场照片：随报价单发出时落成已确认照片，并把报价行依据绑定到新照片。
  pendingPhotos: z.array(z.object({
    clientId: z.string().trim().min(1).max(100),
    url: z.string().trim().min(1).max(2000),
    caption: z.string().trim().min(1).max(500)
  })).max(20).optional().default([]),
  lines: z.array(z.object({
    kind: z.enum(['repair', 'inspection']).optional().default('repair'),
    name: z.string().trim().min(1).max(120),
    // 数量允许两位小数（如机油 4.5 升）；最大 99999.99。
    qty: z.number().positive().max(99999.99),
    // 选填单位：升/桶/条/面/套/次等。
    unit: z.string().trim().max(10).optional().default(''),
    // 0 表示免费/赠送项（检测费仍由下方规则要求大于 0）。
    price: z.number().int().min(0).max(100000000),
    feeTerms: z.string().trim().max(80).optional().default(''),
    itemIds: z.array(z.string().trim().min(1).max(191)).max(8).optional(),
    // 未勾选已登记拆检部位时，商家单独填写的拆检部位；确认拆检费后直接落成拆检项部位。
    scopePart: z.string().trim().max(60).optional().default(''),
    risks: z.string().trim().max(500).optional(),
    includedInspectionParts: z.array(z.string().trim().min(1).max(60)).max(8).optional(),
    supplyType: z.enum(['service', 'parts']).optional(),
    partBrand: z.string().trim().max(80).optional().default(''),
    partModel: z.string().trim().max(120).optional().default(''),
    partSource: z.enum(['store', 'customer', 'other', '']).optional().default(''),
    partTier: z.enum(['', 'original', 'brand', 'salvage', 'remanufactured', 'customer']).optional().default(''),
    partBasis: z.enum(['', 'store_original', 'store_value', 'store_stock', 'owner_specified', 'owner_budget', 'safety', 'other']).optional().default(''),
    warranty: z.string().trim().max(120).optional().default(''),
    // 整个项目的费用组成；全部省略为未拆分。允许 0，便于明确“车主自带件，不收配件费”。
    partsFee: z.number().int().min(0).max(100000000).nullable().optional(),
    laborFee: z.number().int().min(0).max(100000000).nullable().optional(),
    otherFee: z.number().int().min(0).max(100000000).nullable().optional(),
    feeSplitNote: z.string().trim().max(120).optional().default(''),
    evidence: z.object({
      photoId: z.string().max(80).optional().default(''),
      note: z.string().trim().max(500).optional().default('')
    }).optional()
  })).min(1).max(100)
});

const photoCaptionSchema = z.object({
  photoId: z.string().max(80).optional().default(''),
  url: z.string().max(2000).optional().default(''),
  // 同一检查项的多张照片一起识别，输出综合意见。
  photos: z.array(z.object({
    photoId: z.string().max(80).optional().default(''),
    url: z.string().max(2000).optional().default('')
  })).max(12).optional().default([]),
  force: z.boolean().optional().default(false),
  context: z.object({
    itemName: z.string().trim().max(100).optional().default(''),
    bodyPart: z.string().trim().max(120).optional().default(''),
    note: z.string().trim().max(500).optional().default('')
  }).optional().default({})
});

const evidencePhotoSchema = z.object({
  id: z.string().max(80).optional(),
  url: z.string().max(2000).min(1, '请先上传图片'),
  caption: z.string().trim().max(500).optional().default(''),
  captionSource: z.enum(['auto', 'manual', '']).optional().default(''),
  evidenceKind: z.enum(['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish', 'work_result', 'quality', 'delivery', 'dashboard', 'belongings', 'odometer', 'fuel_level']).optional()
});

const qualityPhotoSchema = evidencePhotoSchema.extend({
  quoteLineId: z.string().max(80).optional().default('')
});

const workEvidenceSchema = z.object({
  quoteLineId: z.string().min(1).max(80),
  note: z.string().trim().max(1000).optional().default(''),
  oldPartsStatus: z.enum(['take', 'keep', 'not_applicable', '']).optional().default(''),
  oldPartsNote: z.string().trim().max(300).optional().default(''),
  // 省略该字段表示保留历史引用；传空数组才是取消全部引用。
  oldPartPhotoIds: z.array(z.string().max(80)).max(20).optional(),
  // 施工工位；同一工位连续施工的项目可以共用一张完工照。
  station: z.string().trim().max(40).optional(),
  // 省略表示保留历史共用引用；传空字符串才是取消共用。
  sharedFinishPhotoId: z.string().max(80).optional(),
  complete: z.boolean().optional().default(false),
  photos: z.array(evidencePhotoSchema).max(100).optional().default([])
});

const workAiSchema = z.object({
  action: z.enum(['note', 'audit', 'recognize']),
  quoteLineId: z.string().min(1).max(80),
  note: z.string().trim().max(1000).optional(),
  oldPartsStatus: z.enum(['take', 'keep', 'not_applicable', '']).optional(),
  oldPartsNote: z.string().trim().max(300).optional(),
  photos: z.array(z.object({
    clientId: z.string().max(100).optional().default(''),
    id: z.string().max(80).optional(),
    saved: z.boolean().optional().default(false),
    url: z.string().max(2000).min(1),
    evidenceKind: z.enum(['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish', 'work_result'])
  })).max(100).optional().default([])
});

const reportAiSchema = z.object({
  section: z.enum(['completed', 'quality', 'unprocessed', 'warranty', 'settlement']),
  // 允许门店员工把当前编辑内容作为整理材料；服务端仍以工单事实为边界。
  draft: z.string().trim().max(2000).optional().default('')
});

const qualityEvidenceSchema = z.object({
  photos: z.array(evidencePhotoSchema).max(100).optional().default([])
});

const diagnosticAuthorizationSchema = z.object({
  kind: z.enum(['deep_diagnosis', 'disassembly']),
  amount: z.number().int().positive(),
  feeTerms: z.string().trim().min(1, '请选择或填写费用约定').max(80, '诊断/拆检费条款不能超过 80 个字'),
  scopeReason: z.string().trim().min(2, '请填写本次诊断/拆检的范围和原因').max(500),
  risks: z.string().trim().max(500).optional().default(''),
  // 默认只创建待车主确认的事前告知；店员核对线下证据后显式选择代录。
  // owner_link 只能由车主确认接口写入，门店创建时不允许自行声明该渠道。
  confirmChannel: z.enum(['pending', 'staff_recorded', 'face', 'proxy']).optional().default('pending'),
  confirmedByName: z.string().trim().max(80).optional().default('')
});

const appointmentSchema = z.object({
  plate: z.string().trim().min(1, '请填写车牌').max(20).transform(normalizePlate),
  ownerName: z.string().trim().max(40).optional().default(''),
  ownerPhone: z.string().trim().max(20).optional().default(''),
  scheduledAt: z.number().int().positive(),
  request: z.string().trim().max(300).optional().default('')
});

const assignmentSchema = z.object({
  assignedToId: z.string().min(1, '请选择施工人员').max(80)
});

const qualityCheckSchema = z.object({
  result: z.enum(['passed', 'na']).optional().default('passed'),
  note: z.string().trim().max(300).optional().default('')
});

const qualitySchema = z.object({
  passed: z.boolean(),
  note: z.string().trim().max(500).optional().default(''),
  reason: z.string().trim().max(500).optional().default(''),
  projectChecks: z.array(z.object({
    quoteLineId: z.string().min(1).max(80),
    result: z.enum(['passed', 'issue', 'not_checked', '']).optional().default(''),
    note: z.string().trim().max(300).optional().default('')
  })).optional(),
  checks: z.object({
    function: qualityCheckSchema.optional(),
    safety: qualityCheckSchema.optional(),
    leak: qualityCheckSchema.optional()
  }).optional(),
  photos: z.array(qualityPhotoSchema).max(100).optional().default([])
});

const completionSchema = z.object({
  checks: z.object({
    torque: z.boolean().optional().default(false),
    roadTest: z.boolean().optional().default(false),
    projects: z.record(z.boolean()).optional().default({})
  }),
  roadTestDistanceKm: z.number().finite().min(0).max(1000).nullable().optional().default(null),
  roadTestResult: z.string().trim().min(1, '请填写路试结论').max(300),
  inspector: z.string().trim().max(40).optional().default(''),
  certificateIssued: z.boolean().nullable().optional().default(null),
  certificateNo: z.string().trim().max(80).optional().default(''),
  certificateNote: z.string().trim().max(200).optional().default(''),
  certificatePhoto: z.object({
    id: z.string().max(80).optional(),
    url: z.string().max(2000).min(1),
    caption: z.string().trim().max(200).optional().default('')
  }).nullable().optional().default(null)
});

const completionInspectionSchema = z.object({
  passed: z.boolean(),
  note: z.string().trim().max(500).optional().default(''),
  reason: z.string().trim().max(500).optional().default(''),
  projectChecks: qualitySchema.shape.projectChecks,
  checks: z.object({
    function: qualityCheckSchema.optional(),
    safety: qualityCheckSchema.optional(),
    leak: qualityCheckSchema.optional(),
    torque: z.boolean().optional().default(false),
    roadTest: z.boolean().optional().default(false),
    projects: z.record(z.boolean()).optional().default({})
  }).optional().default({}),
  photos: z.array(qualityPhotoSchema).max(100).optional().default([]),
  roadTestDistanceKm: z.number().finite().min(0).max(1000).nullable().optional(),
  roadTestResult: z.string().trim().max(300).optional().default(''),
  inspector: z.string().trim().max(40).optional().default(''),
  certificateIssued: z.boolean().nullable().optional(),
  certificateNo: z.string().trim().max(80).optional().default(''),
  certificateNote: z.string().trim().max(200).optional().default(''),
  certificatePhoto: z.object({
    id: z.string().max(80).optional(),
    url: z.string().max(2000).min(1),
    caption: z.string().trim().max(200).optional().default('')
  }).nullable().optional().default(null)
});

const rejectionSchema = z.object({
  reason: z.string().trim().min(1, '请填写拒绝原因').max(500)
});

// 门店对车主「请门店补检」的处理：可指定某版报价，说明选填。
const uncheckedFollowUpSchema = z.object({
  quoteId: z.string().max(191).optional().default(''),
  note: z.string().trim().max(200).optional().default('')
});

const settlementSchema = z.object({
  kind: z.enum(['repair', 'diagnosis_only']).optional().default('repair'),
  diagnosticAuthorizationId: z.string().max(80).optional().default(''),
  diagnosisQuoteId: z.string().max(191).optional().default(''),
  diagnosisQuoteLineId: z.string().max(191).optional().default(''),
  inspectionDiscount: z.number().int().min(0).optional().default(0),
  otherDiscount: z.number().int().min(0).optional().default(0),
  discountReason: z.string().trim().max(500).optional().default(''),
  paid: z.number().int().min(0),
  paymentMethod: z.enum(['cash', 'wechat', 'alipay', 'card', 'other']).optional(),
  differenceReason: z.string().trim().max(500).optional().default(''),
  note: z.string().trim().max(1000).optional().default(''),
  confirmSettled: z.boolean().optional().default(true)
});

const endOrderSchema = z.object({
  reason: z.string().trim().min(1, '请填写结束原因').max(500),
  endType: z.enum(['rejected_quote', 'abandoned']),
  settlementMode: z.enum(['none', 'diagnosis_only', 'settled_repair']).optional().default('none')
});

const handoverSchema = z.object({
  oldParts: z.enum(['take', 'keep', 'mixed', 'not_applicable', 'none']),
  cleaned: z.boolean().optional().default(false),
  cleaningDone: z.boolean().optional().default(false),
  settled: z.boolean().optional().default(true),
  note: z.string().trim().max(2000).optional().default(''),
  finalMileage: z.union([z.string(), z.number()]).optional().default(''),
  fuelLevel: z.string().trim().max(30).optional().default(''),
  pendingConfirmed: z.boolean().optional().default(false),
  warrantyConfirmed: z.boolean().optional().default(false),
  ownerConfirmed: z.boolean().optional().default(false),
  warrantyNote: z.string().trim().max(500).optional().default(''),
  completedItems: z.string().trim().max(2000).optional().default(''),
  reworkQuality: z.string().trim().max(2000).optional().default(''),
  unprocessed: z.string().trim().max(2000).optional().default(''),
  settlementNote: z.string().trim().max(2000).optional().default(''),
  aiSectionsUsed: z.array(z.enum(['completed', 'quality', 'unprocessed', 'warranty', 'settlement']))
    .max(5).optional().default([]),
  sectionsConfirmed: z.boolean().optional(),
  photos: z.array(evidencePhotoSchema).max(100).optional().default([])
});

const vehicleDetectionGenerateSchema = z.object({
  facts: z.object({}).passthrough().optional().default({}),
  force: z.boolean().optional().default(false),
  manualFocus: z.string().trim().max(200).optional().default(''),
  excludedNames: z.array(z.string().trim().min(1).max(60)).max(60).optional().default([])
});

const vehicleDetectionExcludeSchema = z.object({
  names: z.array(z.string().trim().min(1).max(60)).min(1).max(40)
});

const vehicleDetectionAdoptSchema = z.object({
  sessionId: z.string().min(1).max(80),
  items: z.array(z.object({}).passthrough()).max(40).optional(),
  coreKeys: z.array(z.string().max(40)).max(24).optional(),
  deepNames: z.array(z.string().trim().min(1).max(60)).max(8).optional(),
  appendOnly: z.boolean().optional().default(false),
  facts: z.object({}).passthrough().optional().default({})
});

const vehicleDetectionRejectSchema = z.object({
  sessionId: z.string().min(1).max(80)
});

function parse(schema, input) {
  const result = schema.safeParse(input || {});
  if (!result.success) {
    throw badRequest(result.error.issues[0].message || '参数不正确');
  }
  return result.data;
}

module.exports = {
  intakeSchema,
  vinDecodeSchema,
  inspectionSchema,
  quoteSchema,
  photoCaptionSchema,
  workEvidenceSchema,
  workAiSchema,
  reportAiSchema,
  qualityEvidenceSchema,
  diagnosticAuthorizationSchema,
  appointmentSchema,
  assignmentSchema,
  qualitySchema,
  completionSchema,
  completionInspectionSchema,
  rejectionSchema,
  uncheckedFollowUpSchema,
  settlementSchema,
  endOrderSchema,
  handoverSchema,
  vehicleDetectionGenerateSchema,
  vehicleDetectionExcludeSchema,
  vehicleDetectionAdoptSchema,
  vehicleDetectionRejectSchema,
  parse
};
