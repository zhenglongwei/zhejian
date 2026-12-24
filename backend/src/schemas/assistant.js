const { z } = require('zod');
const { planCheckSchema, planHintSchema } = require('./precheck-plan');

const MAX_IMAGES = 9;
const MAX_TEXT = 500;
const MAX_ITEMS = 100;
const MAX_SUMMARY = 400;
const MAX_CONFLICTS = 30;

const orderIdSchema = z.string().trim().min(1, '缺少工单编号').max(191);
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
// 对话记录编号由小程序生成，格式固定，避免把任意字符串写进主键。
const messageIdSchema = z.string().trim().regex(/^m_\d{10,15}_[a-z0-9]{1,12}$/, '对话记录编号格式不对');

// 页面把当前清单（编号、名称、已记录结果、是否安全项）传进来，AI 按编号对应清单项，不会自造项目名。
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
    // 预检页面当前是否已勾选举升：模型据此判断举升组能不能下结论。
    liftDone: z.boolean().optional().default(false),
    items: z.array(z.object({
      name: z.string().trim().min(1).max(100),
      // 预检固定项的编号；清单外的项没有编号。施工/质检等节点用它带项目编号。
      checklistKey: z.string().trim().max(60).optional().default(''),
      result: z.string().trim().max(20).optional().default(''),
      // 预检以外的节点：当前结论（如 passed/issue、pass/fail）与当前内容摘要。
      status: z.string().trim().max(20).optional().default(''),
      note: z.string().trim().max(500).optional().default(''),
      text: z.string().trim().max(1000).optional().default(''),
      safety: z.boolean().optional().default(false),
      // 预检举升组项目：需举升后才能记正常或异常。
      liftRequired: z.boolean().optional().default(false),
      // 施工项目的当前子字段：店员改判时模型要对照原值。
      actionBasis: z.string().trim().max(20).optional().default(''),
      actionBasisNote: z.string().trim().max(300).optional().default(''),
      station: z.string().trim().max(40).optional().default(''),
      oldPartsStatus: z.string().trim().max(20).optional().default(''),
      oldPartsNote: z.string().trim().max(300).optional().default(''),
      // 拆检节点的三要素、授权状态与当前现象：未获授权的部位 AI 不能给结果。
      reason: z.string().trim().max(300).optional().default(''),
      inspectTarget: z.string().trim().max(300).optional().default(''),
      finding: z.string().trim().max(500).optional().default(''),
      source: z.string().trim().max(20).optional().default(''),
      sourceItemName: z.string().trim().max(100).optional().default(''),
      authorizationId: z.string().trim().max(60).optional().default(''),
      authorizationStatus: z.string().trim().max(20).optional().default(''),
      // 报价行的当前数量与金额（元）：模型据此判断改价是否真的变了，页面按项目编号落地。
      qty: z.string().trim().max(10).optional().default(''),
      amountText: z.string().trim().max(20).optional().default(''),
      supplyType: z.string().trim().max(20).optional().default(''),
      partSource: z.string().trim().max(20).optional().default(''),
      partBrand: z.string().trim().max(60).optional().default(''),
      partModel: z.string().trim().max(80).optional().default(''),
      warranty: z.string().trim().max(40).optional().default(''),
      editable: z.boolean().optional().default(false),
      recordable: z.boolean().optional().default(false)
    })).max(MAX_ITEMS).optional().default([]),
    // 表单类内容（接车信息、报价与结算字段、竣工交车案例）的当前值：按字段键给原值，模型才知道往哪改。
    fields: z.array(z.object({
      key: z.string().trim().min(1).max(60),
      label: z.string().trim().max(100).optional().default(''),
      value: z.string().trim().max(2000).optional().default('')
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

// 跨节点对话记录列表：只要工单编号，每个节点有没有对话由服务端汇总。
const assistantThreadsQuerySchema = z.object({
  orderId: orderIdSchema
});

// 与页面已有结论不一致的条目：店员选择「采用新结论」时按这里带的内容写回页面。
const assistantConflictSchema = z.object({
  id: z.string().trim().min(1).max(60),
  kind: z.enum(['item', 'field', 'quoteLine']),
  label: z.string().trim().max(100),
  currentText: z.string().trim().max(200).optional().default(''),
  nextText: z.string().trim().max(200).optional().default(''),
  status: z.enum(['pending', 'accepted', 'kept']).optional().default('pending'),
  checklistKey: z.string().trim().max(60).optional().default(''),
  lineKey: z.string().trim().max(60).optional().default(''),
  name: z.string().trim().max(100).optional().default(''),
  field: z.string().trim().max(40).optional().default(''),
  value: z.string().trim().max(500).optional().default(''),
  result: z.string().trim().max(20).optional().default(''),
  bodyPart: z.string().trim().max(200).optional().default(''),
  note: z.string().trim().max(500).optional().default(''),
  // 报价行待选：写回页面时按数量、金额与项目类型逐项还原。
  qty: z.string().trim().max(10).optional().default(''),
  amountText: z.string().trim().max(20).optional().default(''),
  supplyType: z.string().trim().max(20).optional().default(''),
  photoUrl: z.string().trim().max(500).optional().default(''),
  photoPreviewUrl: z.string().trim().max(500).optional().default('')
});

// 改判回执：改了哪一项、原来是什么、现在是什么。
const assistantCorrectionSchema = z.object({
  id: z.string().trim().max(60).optional().default(''),
  // correct=改了记录，remove=删了记录。
  kind: z.enum(['correct', 'remove']).optional().default('correct'),
  label: z.string().trim().max(100),
  currentText: z.string().trim().max(200).optional().default(''),
  nextText: z.string().trim().max(200).optional().default(''),
  reason: z.string().trim().max(200).optional().default('')
});

// 店员说「全部好了」时逐项协商的未记录项。
const assistantGapSchema = z.object({
  key: z.string().trim().max(60).optional().default(''),
  checklistKey: z.string().trim().max(60).optional().default(''),
  name: z.string().trim().max(100)
});

// 撤回快照：改动前的原值，重新进入页面后仍能撤回。
const assistantUndoSchema = z.object({
  fields: z.array(z.object({
    path: z.string().trim().max(40),
    // 交车报告与案例段落可到 2000 字，快照按同样的上限存。
    value: z.string().trim().max(2000).optional().default(''),
    // 字段的附带状态（如交车报告段原来是否已确认）。
    flag: z.string().trim().max(20).optional().default('')
  })).max(40).optional().default([]),
  // 这次自动勾选或取消举升的回执：店员一眼看到页面动作。
  lift: z.object({
    // 改动前的举升状态，撤回时按原值恢复。
    value: z.boolean().optional().default(false)
  }).nullable().optional(),
  items: z.array(z.object({
    checklistKey: z.string().trim().max(60).optional().default(''),
    name: z.string().trim().max(100).optional().default(''),
    result: z.string().trim().max(20).optional().default(''),
    handling: z.string().trim().max(20).optional().default(''),
    bodyPart: z.string().trim().max(120).optional().default(''),
    note: z.string().trim().max(500).optional().default(''),
    // 口述代记的正常项：撤回后恢复原样，按口述的标记一并还原。
    oral: z.boolean().optional().default(false),
    // 施工项目改判/清空前的内容。
    actionBasis: z.string().trim().max(20).optional().default(''),
    actionBasisNote: z.string().trim().max(300).optional().default(''),
    station: z.string().trim().max(40).optional().default(''),
    oldPartsStatus: z.string().trim().max(20).optional().default(''),
    oldPartsNote: z.string().trim().max(300).optional().default('')
  })).max(MAX_ITEMS).optional().default([]),
  // 报价行的应用前快照：撤回应回原数量、金额，并删除这次新增的行。
  lines: z.array(z.object({
    key: z.string().trim().max(60),
    // added=这次新建的行，撤回时整行删除；其余字段是这一行改动前的值。
    added: z.boolean().optional().default(false),
    name: z.string().trim().max(100).optional().default(''),
    qty: z.string().trim().max(10).optional().default(''),
    priceText: z.string().trim().max(20).optional().default(''),
    note: z.string().trim().max(500).optional().default(''),
    supplyType: z.string().trim().max(20).optional().default(''),
    partSource: z.string().trim().max(20).optional().default(''),
    partBrand: z.string().trim().max(60).optional().default(''),
    partModel: z.string().trim().max(80).optional().default(''),
    warranty: z.string().trim().max(40).optional().default(''),
    photoId: z.string().trim().max(100).optional().default('')
  })).max(MAX_ITEMS).optional().default([]),
  extrasAdded: z.array(z.string().trim().max(100)).max(20).optional().default([]),
  extrasRemoved: z.array(z.object({
    name: z.string().trim().max(100),
    result: z.string().trim().max(20).optional().default(''),
    handling: z.string().trim().max(20).optional().default(''),
    bodyPart: z.string().trim().max(120).optional().default(''),
    note: z.string().trim().max(500).optional().default('')
  })).max(20).optional().default([]),
  photoUrls: z.array(z.string().trim().max(500)).max(60).optional().default([])
});

// 预检追问：分不清是不是车主诉求时给店员两个选项，点了由页面填诉求并回写状态。
// 缺问句或缺诉求短语的追问在服务端归一化时丢弃，不因一条坏回执拒掉整次留痕。
const assistantAskSchema = z.object({
  id: z.string().trim().max(20).optional().default('a1'),
  kind: z.string().trim().max(20).optional().default('demand'),
  question: z.string().trim().max(80).optional().default(''),
  value: z.string().trim().max(120).optional().default(''),
  acceptLabel: z.string().trim().max(20).optional().default('记为车主诉求'),
  rejectLabel: z.string().trim().max(20).optional().default('只是检查发现'),
  status: z.enum(['pending', 'accepted', 'rejected']).optional().default('pending'),
  acceptedText: z.string().trim().max(120).optional().default(''),
  rejectedText: z.string().trim().max(120).optional().default('')
}).nullable().optional();

// 应用留痕：记录 AI 应用了什么，并把应用结果写回对应的 AI 回复。
const assistantTraceSchema = z.object({
  orderId: orderIdSchema,
  messageId: messageIdSchema.optional(),
  // undo=店员撤回了这条回复的改动，单独记一条撤回审计；其余都是应用。
  event: z.enum(['apply', 'undo', 'update']).optional().default('apply'),
  fields: z.array(z.string().trim().max(40)).max(30).optional().default([]),
  items: z.array(z.string().trim().max(100)).max(MAX_ITEMS).optional().default([]),
  // 清单之外新建的 AI 推荐项。
  custom: z.array(z.string().trim().max(100)).max(MAX_ITEMS).optional().default([]),
  summary: z.object({
    fieldsText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    itemsText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    customText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    // 举升状态回执：自动勾选举升或取消举升并回退举升组结论。
    liftText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    planText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    nextText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    unclearText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    reviewText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    evidenceText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    skippedText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    // 进度盘点：这次做了什么、还缺什么、为什么还不能完成预检。
    progressText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    // 推荐报价单摘要：逐项写名称与依据；AI 只给草稿，报价仍由店员在报价页确认后发出。
    quoteText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    // 口述记正常的回执：其余 N 项按店员说的记为正常，含几项安全项。
    oralText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    // 预检追问：问句、点选后填进诉求的内容与店员的选择。
    ask: assistantAskSchema,
    // 「车主可能问的问题」：只在门店对话里出现，不写进报价单、不发给车主。
    questions: z.array(z.object({
      question: z.string().trim().max(160),
      answer: z.string().trim().max(300)
    })).max(4).optional().default([]),
    // 推进按钮状态：ready=已满足推进条件；blocked=未满足，只给继续补齐；done=已推进，给出下一步入口。
    // 各节点的推进动作不同（进入下一步 / 进入报价），按钮文案由页面给的标签决定。
    advance: z.object({
      status: z.enum(['ready', 'blocked', 'done']).optional().default('ready'),
      choices: z.array(z.enum(['next', 'quote', 'continue', 'force'])).max(4).optional().default([]),
      hint: z.string().trim().max(200).optional().default(''),
      nextLabel: z.string().trim().max(20).optional().default(''),
      quoteLabel: z.string().trim().max(20).optional().default(''),
      continueLabel: z.string().trim().max(20).optional().default(''),
      forceLabel: z.string().trim().max(20).optional().default(''),
      // 下一步入口：报价页、竣工页、结算页等；quoteUrl 为老写法的报价页入口。
      nextUrl: z.string().trim().max(300).optional().default(''),
      nextUrlLabel: z.string().trim().max(20).optional().default(''),
      quoteUrl: z.string().trim().max(300).optional().default('')
    }).nullable().optional(),
    // 这次给出的编排草稿：店员稍后选择采用新诉求时仍能落地。
    plan: z.object({
      checks: z.array(planCheckSchema).max(20).optional().default([]),
      hints: z.array(planHintSchema).max(20).optional().default([]),
      roadTest: z.object({
        required: z.boolean().optional(),
        reason: z.string().trim().max(400).optional().default(''),
        confidence: z.string().trim().max(10).optional().default('')
      }).nullable().optional()
    }).optional(),
    // 改判回执、未记录项协商与撤回：店员在对话里看到改了什么、怎么撤回。
    corrections: z.array(assistantCorrectionSchema).max(30).optional().default([]),
    gaps: z.array(assistantGapSchema).max(MAX_ITEMS).optional().default([]),
    undoable: z.boolean().optional().default(false),
    undoneText: z.string().trim().max(MAX_SUMMARY).optional().default(''),
    undo: assistantUndoSchema.nullable().optional(),
    conflicts: z.array(assistantConflictSchema).max(MAX_CONFLICTS).optional().default([])
  }).optional()
});

module.exports = {
  MAX_IMAGES,
  MAX_TEXT,
  assistantRecognizeSchema,
  assistantMessagesQuerySchema,
  assistantThreadsQuerySchema,
  assistantTraceSchema,
  assistantConflictSchema
};
