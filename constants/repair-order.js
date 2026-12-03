/**
 * 维修主线领域常量（前后端共用 · 纯数据，无依赖）
 * 真源：constants/repair-order.js；前端与 backend 均直接 require 本文件。
 */

const REPAIR_ORDER_STATUS = {
  OPEN: 'open',
  WORKING: 'working',
  DELIVERED: 'delivered',
  CLOSED: 'closed',
}

const REPAIR_INTERVIEW_ROUTE = {
  DIRECT: 'direct',
  DIAGNOSIS: 'diagnosis',
}

const REPAIR_INTERVIEW_ROUTE_LABEL = {
  direct: '可直接报价',
  diagnosis: '需要拆检确认',
}

const REPAIR_ISSUE_SOURCE = {
  OWNER_REQUEST: 'owner_request',
  DETECTION: 'detection',
  WORK_FINDING: 'work_finding',
  DELIVERY_FINDING: 'delivery_finding',
}

const REPAIR_ISSUE_STATUS = {
  OPEN: 'open',
  QUOTED: 'quoted',
  WORKING: 'working',
  REWORK: 'rework',
  DONE: 'done',
  DEFERRED: 'deferred',
  REJECTED: 'rejected',
}

const REPAIR_QUOTE_KIND = {
  AUTHORIZATION: 'authorization',
  FORMAL: 'formal',
  ADDON: 'addon',
}

/** 诊断授权的三种触发场景；常规保养换件不走诊断授权。 */
const REPAIR_DIAGNOSIS_TRIGGER = {
  UNCERTAIN_FAULT: 'uncertain_fault',
  INSURANCE_CLAIM: 'insurance_claim',
  OWNER_PREPRICE: 'owner_preprice',
}

const REPAIR_DIAGNOSIS_TRIGGER_LABEL = {
  uncertain_fault: '故障不确定，需付费诊断',
  insurance_claim: '事故车保险定损',
  owner_preprice: '车主要求先估价',
}

const REPAIR_AUTHORIZATION_STATUS = {
  PENDING: 'pending',
  AUTHORIZED: 'authorized',
  DECLINED: 'declined',
  CANCELLED: 'cancelled',
}

/** 诊断费去向：修则抵工时，不修则按约定收取。 */
const REPAIR_DIAGNOSIS_FEE_STATE = {
  PENDING: 'pending',
  WAIVED: 'waived',
  CHARGEABLE: 'chargeable',
}

/** 车主授权拆检的固定协议文案，门店不可改写。 */
const REPAIR_DIAGNOSIS_CONFIRM_COPY =
  '本人同意门店对上述部位进行拆检。确诊并维修时，诊断费全额抵扣工时费；只诊断不维修时，按上述金额收取。不同意拆检则按现状交车，不收取诊断费，不拆动任何部件。'

const REPAIR_QUOTE_STATUS = {
  DRAFT: 'draft',
  ISSUED: 'issued',
  CONFIRMED: 'confirmed',
  CANCELLED: 'cancelled',
}

const REPAIR_QUOTE_STAGE = {
  PREQUOTE: 'prequote',
  DISASSEMBLY: 'disassembly',
  ADDON: 'addon',
  DELIVERY: 'delivery',
}

const QUOTE_STAGE_LABEL = {
  prequote: '预报价',
  disassembly: '拆检后',
  addon: '施工增项',
  delivery: '交车调整',
}

const REPAIR_QUOTE_LINE_TYPE = {
  REPAIR: 'repair',
  LABOR: 'labor',
  PART: 'part',
  MATERIAL: 'material',
  FEE: 'fee',
}

/** v4 三档价格：定值 / 区间 / 待拆检。 */
const REPAIR_QUOTE_PRICE_MODE = {
  FIXED: 'fixed',
  RANGE: 'range',
  TBD: 'tbd',
}
const REPAIR_QUOTE_PRICE_MODE_LABEL = {
  fixed: '定值',
  range: '区间',
  tbd: '待拆检',
}
const REPAIR_QUOTE_PRICE_MODE_OPTIONS = ['定值', '区间', '待拆检']

const QUOTE_LINE_TYPE_LABEL = {
  repair: '维修',
  labor: '工时',
  part: '配件',
  material: '辅料',
  fee: '费用',
}

const REPAIR_LINE_DECISION = {
  PENDING: 'pending',
  AGREE: 'agree',
  DEFER: 'defer',
  REJECT: 'reject',
}

const REPAIR_WORK_STATUS = {
  PENDING_AUTH: 'pending_auth',
  PENDING: 'pending',
  WORKING: 'working',
  REWORK: 'rework',
  DONE: 'done',
  CANCELLED: 'cancelled',
  DEFERRED: 'deferred',
  REJECTED: 'rejected',
}

/** 施工留证：每项每类至少 1 张，未集齐不得完工
 *  v4：每个施工项只留两张证——旧件对比 + 完工（装好并做扭矩标记）。 */
const REPAIR_WORK_EVIDENCE = [
  { key: 'oldPart', label: '旧件对比' },
  { key: 'finish', label: '完工扭矩' },
]

const REPAIR_WORK_EVIDENCE_MAX = 9

/** 施工中发现新增项时必须选的原因（原型 S4 变更单）。 */
const REPAIR_CHANGE_REASONS = ['拆检没看出来', '原判断有误', '车主自己要求加']

/** 过夜挂起原因（原型 S4 过夜卡）。 */
const REPAIR_OVERNIGHT_REASONS = ['等车主确认', '等配件到货', '车主延后取车']

const REPAIR_REPORT_STATUS = {
  DRAFT: 'draft',
  GENERATED: 'generated',
  DELIVERED: 'delivered',
  CONFIRMED: 'confirmed',
}

/** 报价行业务类型分组：一张工单可同时存在多个类型；空串归「其他」 */
const REPAIR_BUSINESS_TYPE = {
  MAINTENANCE: 'maintenance', // 保养
  REPAIR: 'repair', // 维修
  BODY: 'body', // 钣喷
  BEAUTY: 'beauty', // 美容
  OTHER: 'other', // 其他
}

const BUSINESS_TYPE_LABEL = {
  maintenance: '保养',
  repair: '维修',
  body: '钣喷',
  beauty: '美容',
  other: '其他',
}

/** 业务类型选项（前端下拉用），空串归其他 */
const BUSINESS_TYPE_OPTIONS = [
  { key: 'maintenance', label: '保养' },
  { key: 'repair', label: '维修' },
  { key: 'body', label: '钣喷' },
  { key: 'beauty', label: '美容' },
  { key: 'other', label: '其他' },
]

const ISSUE_SOURCE_LABEL = {
  owner_request: '车主诉求',
  detection: '检测发现',
  work_finding: '施工新发现',
  delivery_finding: '交车发现',
}

const ISSUE_STATUS_LABEL = {
  open: '处理中',
  quoted: '待确认',
  approved: '待施工',
  working: '施工中',
  rework: '返工中',
  done: '已完成',
  deferred: '已暂缓',
  rejected: '已拒绝',
}

const QUOTE_KIND_LABEL = {
  authorization: '拆检授权',
  formal: '正式报价',
  addon: '补充报价',
}

const QUOTE_STATUS_LABEL = {
  draft: '草稿',
  issued: '已发出',
  confirmed: '已确认',
  cancelled: '已作废',
}

const LINE_DECISION_LABEL = {
  pending: '待确认',
  agree: '已同意',
  defer: '已暂缓',
  reject: '已拒绝',
}

/** 报价行配件属性；P3 只开放三档 */
const REPAIR_QUOTE_PART_TYPE = {
  OEM: '原厂件',
  AFTERMARKET: '副厂件',
  REPAIRED: '修复件',
}

const REPAIR_QUOTE_PART_TYPE_OPTIONS = ['原厂件', '副厂件', '修复件']

/** 车主确认报价前的维修委托书勾选文案 */
const REPAIR_ENTRUST_COPY = '我已阅读并同意《维修委托书》与报价条款'

/** 报价确认后的可行性判断三问：任一不过必须复原，不得按可行驶状态交付 */
const REPAIR_FEASIBILITY_QUESTIONS = [
  { key: 'dependency', label: '已同意项是否彼此依赖' },
  { key: 'safety', label: '被剔除项是否安全关键' },
  { key: 'restore', label: '拆动部位能否恢复行驶' },
]

const REPAIR_FEASIBILITY_DECISION = {
  WORK: 'work',
  RESTORE: 'restore',
}

const REPAIR_FEASIBILITY_DECISION_LABEL = {
  work: '可继续施工',
  restore: '须复原交车',
}

/** 复原交车前固定风险告知书内容，门店不可删改关键承诺 */
const REPAIR_RESTORATION_RISK_COPY =
  '车辆带原故障交还，未完成维修项目见未施工清单。本人已知晓车辆现状、潜在故障风险与后续建议维修方案，同意按现状接车。'

const REPAIR_RESTORATION_PHOTO_MIN = 3
const REPAIR_RESTORATION_PHOTO_MAX = 9

const WORK_STATUS_LABEL = {
  pending_auth: '待确认',
  pending: '待施工',
  working: '施工中',
  rework: '返工中',
  done: '已完成',
  cancelled: '已失效',
  deferred: '已暂缓',
  rejected: '已拒绝',
}

const REPORT_STATUS_LABEL = {
  draft: '草稿',
  generated: '已生成',
  delivered: '已发出',
  confirmed: '已确认',
}

const STATUS_TONE = {
  // 通用功能色，前端按 token 映射
  open: 'gray',
  quoted: 'orange',
  approved: 'orange',
  working: 'blue',
  rework: 'red',
  done: 'green',
  deferred: 'gray',
  rejected: 'gray',
  pending_auth: 'orange',
  pending: 'blue',
  pass: 'green',
  observe: 'orange',
  generated: 'blue',
  delivered: 'orange',
}

function toneOf(status) {
  return STATUS_TONE[status] || 'gray'
}

function money(n) {
  const v = Number(n) || 0
  return `¥${v.toLocaleString('zh-CN')}`
}

/** 报价真实状态只由正式确认推进，逐项选择不提前改变状态 */
function deriveQuoteDisplayStatus(quote) {
  if (!quote) return 'draft'
  if (quote.status === 'draft') return 'draft'
  if (quote.status === 'cancelled') return 'cancelled'
  if (quote.status === 'confirmed') return 'confirmed'
  return 'issued'
}

const QUOTE_DISPLAY_LABEL = {
  draft: '草稿',
  issued: '待确认',
  confirmed: '已确认',
  cancelled: '已作废',
}

module.exports = {
  REPAIR_ORDER_STATUS,
  REPAIR_INTERVIEW_ROUTE,
  REPAIR_INTERVIEW_ROUTE_LABEL,
  REPAIR_ISSUE_SOURCE,
  REPAIR_ISSUE_STATUS,
  REPAIR_QUOTE_KIND,
  REPAIR_QUOTE_STATUS,
  REPAIR_DIAGNOSIS_TRIGGER,
  REPAIR_DIAGNOSIS_TRIGGER_LABEL,
  REPAIR_AUTHORIZATION_STATUS,
  REPAIR_DIAGNOSIS_FEE_STATE,
  REPAIR_DIAGNOSIS_CONFIRM_COPY,
  REPAIR_QUOTE_STAGE,
  QUOTE_STAGE_LABEL,
  REPAIR_QUOTE_LINE_TYPE,
  QUOTE_LINE_TYPE_LABEL,
  REPAIR_QUOTE_PRICE_MODE,
  REPAIR_QUOTE_PRICE_MODE_LABEL,
  REPAIR_QUOTE_PRICE_MODE_OPTIONS,
  REPAIR_LINE_DECISION,
  REPAIR_QUOTE_PART_TYPE,
  REPAIR_QUOTE_PART_TYPE_OPTIONS,
  REPAIR_ENTRUST_COPY,
  REPAIR_FEASIBILITY_QUESTIONS,
  REPAIR_FEASIBILITY_DECISION,
  REPAIR_FEASIBILITY_DECISION_LABEL,
  REPAIR_RESTORATION_RISK_COPY,
  REPAIR_RESTORATION_PHOTO_MIN,
  REPAIR_RESTORATION_PHOTO_MAX,
  REPAIR_WORK_STATUS,
  REPAIR_WORK_EVIDENCE,
  REPAIR_WORK_EVIDENCE_MAX,
  REPAIR_CHANGE_REASONS,
  REPAIR_OVERNIGHT_REASONS,
  REPAIR_REPORT_STATUS,
  REPAIR_BUSINESS_TYPE,
  BUSINESS_TYPE_LABEL,
  BUSINESS_TYPE_OPTIONS,
  ISSUE_SOURCE_LABEL,
  ISSUE_STATUS_LABEL,
  QUOTE_KIND_LABEL,
  QUOTE_STATUS_LABEL,
  LINE_DECISION_LABEL,
  WORK_STATUS_LABEL,
  REPORT_STATUS_LABEL,
  STATUS_TONE,
  QUOTE_DISPLAY_LABEL,
  toneOf,
  money,
  deriveQuoteDisplayStatus,
}
