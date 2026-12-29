// 预检清单 AI 编排口径：门店端与后端共用。
// 预检固定项不变；AI 依据车主诉求/症状输出针对性检测项（查什么、为什么查、怎么查），
// 需拆检的项写进同一份清单并带车主授权关口。AI 不预填结果、不定价、不下安全结论。

const { PRECHECK_CHECKLIST } = require('./precheck-checklist');

// AiJudgment 中预检编排用到的判断类型
const PLAN_KIND_CHECK = 'symptom_check';
const PLAN_KIND_ROAD = 'road_test';
const PLAN_KIND_HINT = 'fixed_hint';
const PLAN_KIND_DIAGNOSIS = 'plan_diagnosis';
const PLAN_KINDS = [PLAN_KIND_CHECK, PLAN_KIND_ROAD, PLAN_KIND_HINT, PLAN_KIND_DIAGNOSIS];

// 怎么查：目视/听诊、举升检查、路试、需拆检。
const CHECK_METHODS = ['visual', 'lift', 'road', 'teardown'];

const CHECK_METHOD_LABELS = {
  visual: '目视 / 听诊',
  lift: '举升检查',
  road: '路试',
  teardown: '需拆检'
};

// 针对性检测项上限：只补诉求直接指向的项目，不铺开成第二份全车清单。
const MAX_SYMPOM_CHECKS = 8;

const NAME_MAX = 60;
const REASON_MAX = 300;
const RISKS_MAX = 300;
const PART_MAX = 60;
const HINT_MAX = 200;

// 固定项的部位词：AI 推荐项落在同一部位时不再另开项目，改为写在该固定项标题下方的加强提示。
// 同一段文字命中多个词时取最长的词，避免「刹车灯」被「刹车」抢走。
const FIXED_PART_ALIASES = {
  light_low_high: ['远近光', '前照灯', '大灯'],
  light_turn: ['转向灯'],
  light_brake: ['刹车灯', '制动灯'],
  light_fog: ['雾灯'],
  tire_pressure: ['胎压', '轮胎气压'],
  tire_tread: ['胎纹', '花纹深度', '轮胎偏磨', '轮胎鼓包'],
  tire_spare: ['备胎', '随车工具', '千斤顶'],
  wiper: ['雨刮', '雨刷', '玻璃水'],
  body_doors: ['车门', '机盖', '后备箱', '开合', '门铰链', '门锁'],
  body_parts: ['车身划痕', '划痕', '漆面', '外观件', '保险杠', '后视镜', '车身'],
  fluid_oil: ['机油液位', '机油尺', '机油'],
  fluid_brake: ['刹车油', '制动液'],
  fluid_coolant: ['防冻液', '冷却液'],
  fluid_steering: ['转向油', '助力油'],
  battery: ['电瓶', '蓄电池'],
  fault_light: ['故障灯', '仪表灯', '仪表故障', '故障码', 'obd'],
  brake_thickness: ['刹车片', '刹车盘', '制动片', '制动盘', '刹车卡钳', '制动卡钳', '卡钳', '导向销', '刹车', '制动'],
  leak_engine: ['发动机渗油', '发动机漏油', '气门室盖', '渗油', '漏油', '油封'],
  leak_gearbox: ['变速箱渗油', '变速箱漏油', '变速箱油底壳'],
  leak_shock: ['减震器', '减震', '避震', '减振'],
  suspension: ['悬挂', '悬架', '球头', '摆臂', '胶套', '控制臂', '衬套', '平衡杆', '拉杆', '底盘'],
  tire_inner: ['轮胎内侧', '内侧偏磨', '轮胎内', '内侧磨损'],
  drive_boot: ['传动轴', '半轴', '球笼', '护套', '防尘套'],
  exhaust: ['排气管', '排气', '消声器', '三元催化'],
  oil_pan: ['油底壳', '托底'],
  road_noise: ['异响'],
  road_pull: ['跑偏'],
  road_shake: ['抖动'],
  road_brake: ['制动效果', '制动性能', '刹车效果', '制动力', '刹车', '制动'],
  glass_damage: ['玻璃裂痕', '玻璃裂纹', '玻璃崩点', '风挡玻璃', '前挡玻璃'],
  wheel_bolt: ['轮毂螺栓', '轮胎螺栓', '车轮螺母', '轮毂螺母'],
  sunroof: ['天窗密封', '天窗导轨', '天窗'],
  window_lock: ['车窗升降', '玻璃升降', '升降器', '中控锁', '车窗'],
  horn: ['喇叭'],
  ac_cooling: ['空调制冷', '空调不凉', '制冷效果', '出风口温度', '出风温度', '空调降温'],
  cabin_filter: ['空调滤芯', '空调格'],
  air_filter: ['空气滤芯', '空气格'],
  alternator_charge: ['发电机充电', '充电电压', '充电系统', '发电量', '充电指示灯'],
  coolant_hose: ['冷却水管', '水箱水管', '散热器水管', '水管接头', '水箱渗漏', '水箱漏水', '水箱'],
  brake_handbrake: ['手刹', '驻车制动', '踏板行程', '刹车踏板', '制动踏板', '踏板偏软']
};

const ROAD_GROUP_KEYS = new Set(['road_noise', 'road_pull', 'road_shake', 'road_brake']);

function isPlanKind(kind) {
  return PLAN_KINDS.includes(kind);
}

function isCheckMethod(value) {
  return CHECK_METHODS.includes(value);
}

function checkMethodLabel(value) {
  return CHECK_METHOD_LABELS[value] || '';
}

function checklistItemNames() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items.map((entry) => entry.name));
}

// 固定项清单（带 key 与分组）：AI 判断是否与固定项重复时按 key 引用。
function checklistItems() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items.map((entry) => ({
    key: entry.key,
    name: entry.name,
    groupName: group.groupName
  })));
}

// 名称比对前先去掉空白、标点、括号和「检查/检测/查」这类前缀，避免换个说法就当成新项目。
// 固定项提示文案：把检查项名称里的「检查/检测」前缀去掉，只留店员照着做的内容。
const HINT_PREFIX = /^(检查一下|检查|检测|查看|排查|评估|确认)+/;

function hintTextOf(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  const stripped = text.replace(HINT_PREFIX, '').trim();
  return (stripped.length >= 2 ? stripped : text).slice(0, HINT_MAX);
}

const NAME_NOISE = /[\s·、，,。.;；:：!！?？()（）【】[\]“”"'‘’/\\\-—_]/g;
const NAME_PREFIX = /^(检查一下|检查|检测|查看|查|确认|观察|排查|评估)+/;

function normalizeCheckName(value) {
  return String(value || '').replace(NAME_NOISE, '').replace(NAME_PREFIX, '').toLowerCase();
}

// 同一部位比对：去掉左右前后位置词，避免「左前摆臂」与「右前摆臂」被当成两个部位。
const POSITION_PREFIX = /^(左前|右前|左后|右后|前|后|左|右)/;

function normalizePartKey(value) {
  return String(value || '').replace(NAME_NOISE, '').replace(POSITION_PREFIX, '').toLowerCase();
}

// 按部位把文字归到固定项：先认固定项完整名称，再按部位词取最长命中。
// 路试类（method=road 或写明路试/试车）优先归到路试固定项，其他检查不吃路试的部位词。
function fixedItemByPart(value, options = {}) {
  const source = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!source) return null;
  const items = checklistItems();
  const normalized = normalizeCheckName(source);
  if (normalized) {
    for (const entry of items) {
      if (normalizeCheckName(entry.name) === normalized) return entry;
    }
  }
  const isRoad = options.method === 'road' || /路试|试车/.test(source);
  const matchIn = (entries) => {
    let best = null;
    let bestLen = 0;
    entries.forEach((entry) => {
      const aliases = FIXED_PART_ALIASES[entry.key] || [];
      aliases.forEach((alias) => {
        if (source.includes(alias) && alias.length > bestLen) {
          best = entry;
          bestLen = alias.length;
        }
      });
    });
    return best;
  };
  if (isRoad) {
    const roadHit = matchIn(items.filter((entry) => ROAD_GROUP_KEYS.has(entry.key)));
    if (roadHit) return roadHit;
  }
  return matchIn(items.filter((entry) => !ROAD_GROUP_KEYS.has(entry.key)));
}

module.exports = {
  PLAN_KIND_CHECK,
  PLAN_KIND_ROAD,
  PLAN_KIND_HINT,
  PLAN_KIND_DIAGNOSIS,
  PLAN_KINDS,
  CHECK_METHODS,
  CHECK_METHOD_LABELS,
  MAX_SYMPOM_CHECKS,
  NAME_MAX,
  REASON_MAX,
  RISKS_MAX,
  PART_MAX,
  HINT_MAX,
  isPlanKind,
  isCheckMethod,
  checkMethodLabel,
  checklistItemNames,
  checklistItems,
  hintTextOf,
  normalizeCheckName,
  normalizePartKey,
  fixedItemByPart
};
