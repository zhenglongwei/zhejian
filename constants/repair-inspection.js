/**
 * 维修检测清单 · 知识库 v1（前后端共用 · 纯数据，无依赖）
 * 真源：constants/repair-inspection.js
 * 口径：按车主诉求关键词归类，多类命中合并清单；关键词未命中可用 AI 兜底，仍无结果回落通用模板。
 * 红线：检查项由本文件固定提供，AI 只允许在既有类别中选择，不允许自造检查项。
 */

const REPAIR_INSPECTION_RESULT = {
  NORMAL: 'normal',
  WATCH: 'watch',
  ACTION: 'action',
}

const REPAIR_INSPECTION_RESULT_LABEL = {
  [REPAIR_INSPECTION_RESULT.NORMAL]: '正常',
  [REPAIR_INSPECTION_RESULT.WATCH]: '建议关注',
  [REPAIR_INSPECTION_RESULT.ACTION]: '需处理',
}

const REPAIR_INSPECTION_RESULT_TONE = {
  [REPAIR_INSPECTION_RESULT.NORMAL]: 'green',
  [REPAIR_INSPECTION_RESULT.WATCH]: 'orange',
  [REPAIR_INSPECTION_RESULT.ACTION]: 'red',
}

/** 归类来源：关键词命中 / AI 兜底 / 通用模板 */
const REPAIR_INSPECTION_MATCH = {
  KEYWORD: 'keyword',
  AI: 'ai',
  FALLBACK: 'fallback',
}

const REPAIR_INSPECTION_MATCH_LABEL = {
  [REPAIR_INSPECTION_MATCH.KEYWORD]: '按诉求关键词',
  [REPAIR_INSPECTION_MATCH.AI]: 'AI 归类',
  [REPAIR_INSPECTION_MATCH.FALLBACK]: '通用检查',
}

/**
 * 诉求类别与检查项模板。
 * - keywords 用于口语归类，尽量覆盖车主原话；
 * - items.key 全局唯一，多类合并时按 key 去重；
 * - hint 是给店员看的判定依据，不是硬性结论。
 */
const REPAIR_INSPECTION_CATEGORIES = [
  {
    key: 'brake',
    label: '刹车系统',
    keywords: ['刹车', '制动', '刹', '踩不住', '刹车软', '手刹', 'abs'],
    items: [
      { key: 'brake_pad', label: '刹车片厚度', hint: '低于 3mm 建议更换' },
      { key: 'brake_disc', label: '刹车盘磨损与沟槽', hint: '深沟槽或明显台阶需处理' },
      { key: 'brake_fluid', label: '刹车油液位与含水率', hint: '含水率超 3% 建议更换' },
      { key: 'brake_caliper', label: '卡钳回位与漏油', hint: '卡滞、渗油需处理' },
    ],
  },
  {
    key: 'noise',
    label: '异响排查',
    keywords: ['异响', '咯噔', '吱吱', '嗡嗡', '咔嗒', '咔咔', '怪响', '响动', '声音不对'],
    items: [
      { key: 'noise_road', label: '路试定位异响部位', hint: '记录出现车速与路况' },
      { key: 'noise_suspension', label: '底盘悬挂胶套与球头', hint: '松旷、开裂需处理' },
      { key: 'noise_bearing', label: '轮毂轴承间隙', hint: '随车速变化多为轴承' },
      { key: 'noise_engine_mount', label: '发动机机脚胶', hint: '起步/急加速咯噔需检查' },
    ],
  },
  {
    key: 'ac',
    label: '空调系统',
    keywords: ['空调', '制冷', '不凉', '不冷', '暖风', '出风', '异味', '不吹风'],
    items: [
      { key: 'ac_refrigerant', label: '冷媒压力与检漏', hint: '低压高/高压低多为冷媒不足' },
      { key: 'ac_filter', label: '空调滤芯', hint: '脏堵影响出风量与异味' },
      { key: 'ac_compressor', label: '压缩机工作状态', hint: '不吸合需查电路与压力' },
      { key: 'ac_condenser', label: '冷凝器散热', hint: '脏堵导致高压偏高' },
    ],
  },
  {
    key: 'leak',
    label: '漏油漏液',
    keywords: ['漏油', '渗油', '油渍', '漏液', '滴水', '地上有油', '漏防冻液', '漏水'],
    items: [
      { key: 'leak_oil_pan', label: '油底壳与放油螺丝', hint: '渗油痕迹需清洁后复查' },
      { key: 'leak_valve_cover', label: '气门室盖垫', hint: '上部渗油常见位置' },
      { key: 'leak_transmission', label: '变速箱与半轴油封', hint: '结合处渗油需确认' },
      { key: 'leak_coolant', label: '冷却液管路与水泵', hint: '液位下降需打压检漏' },
    ],
  },
  {
    key: 'battery',
    label: '电瓶与启动',
    keywords: ['电瓶', '打不着', '打火', '启动困难', '亏电', '没电', '启动慢', '不着车'],
    items: [
      { key: 'battery_voltage', label: '电瓶静态电压与启动电压', hint: '静态低于 12.4V 需关注' },
      { key: 'battery_terminal', label: '电瓶桩头与搭铁', hint: '氧化、松动需清洁紧固' },
      { key: 'battery_alternator', label: '发电机充电电压', hint: '怠速应在 13.5-14.5V' },
      { key: 'battery_starter', label: '起动机工作状态', hint: '无力或空转需检修' },
    ],
  },
  {
    key: 'tire',
    label: '轮胎与胎压',
    keywords: ['轮胎', '胎压', '鼓包', '扎钉', '漏气', '磨损', '吃胎', '换胎'],
    items: [
      { key: 'tire_pressure', label: '四轮胎压', hint: '按车型标准值校准' },
      { key: 'tire_tread', label: '胎纹深度与偏磨', hint: '低于 1.6mm 必须更换' },
      { key: 'tire_damage', label: '胎侧鼓包与扎钉', hint: '鼓包必须更换' },
      { key: 'tire_balance', label: '动平衡与配重块', hint: '高速抖动需复查' },
    ],
  },
  {
    key: 'vibration',
    label: '抖动与震动',
    keywords: ['抖', '抖动', '震', '发麻', '方向盘抖', '车身抖', '高速抖'],
    items: [
      { key: 'vib_speed_range', label: '确认抖动车速区间', hint: '区分怠速/低速/高速' },
      { key: 'vib_tire_wheel', label: '轮胎动平衡与轮毂变形', hint: '高速抖优先排查' },
      { key: 'vib_engine_misfire', label: '发动机失火与机脚胶', hint: '怠速抖查点火与机脚' },
      { key: 'vib_driveline', label: '传动轴与半轴', hint: '加速抖查传动系统' },
    ],
  },
  {
    key: 'steering',
    label: '转向与跑偏',
    keywords: ['方向', '转向', '跑偏', '发飘', '方向盘', '回正', '打方向沉'],
    items: [
      { key: 'steer_align', label: '四轮定位参数', hint: '跑偏优先做定位' },
      { key: 'steer_tie_rod', label: '转向拉杆与球头', hint: '松旷需更换' },
      { key: 'steer_power', label: '助力系统与油液', hint: '打方向沉需查助力' },
      { key: 'steer_tire_wear', label: '轮胎偏磨与胎压差', hint: '左右胎压差会导致跑偏' },
    ],
  },
  {
    key: 'engine',
    label: '动力与发动机',
    keywords: ['动力', '加速', '没劲', '起步肉', '熄火', '怠速', '油耗高', '提速慢', '发动机'],
    items: [
      { key: 'eng_fault_code', label: '读取故障码与数据流', hint: '先读码再判断' },
      { key: 'eng_intake', label: '进气与节气门积碳', hint: '怠速不稳需清洗' },
      { key: 'eng_ignition', label: '火花塞与点火线圈', hint: '失火计数异常需更换' },
      { key: 'eng_fuel', label: '燃油压力与喷油嘴', hint: '加速无力需查供油' },
    ],
  },
  {
    key: 'maintenance_minor',
    label: '小保养',
    keywords: ['小保养', '小保', '常规保养', '保养', '换机油', '机油', '机滤', '机油滤', '首保', '滤芯'],
    items: [
      { key: 'maint_oil', label: '机油与机油滤', hint: '按里程/时间更换，查油位与乳化' },
      { key: 'maint_air_filter', label: '空气滤与空调滤', hint: '脏堵需更换' },
      { key: 'maint_fluid', label: '防冻液/刹车油/玻璃水', hint: '液位与状态检查' },
      { key: 'maint_tire', label: '轮胎气压与胎纹', hint: '四轮检查，注意偏磨' },
      { key: 'maint_light', label: '灯光与雨刮', hint: '功能与老化检查' },
    ],
  },
  {
    key: 'maintenance_major',
    label: '大保养',
    keywords: ['大保养', '大保', '火花塞', '变速箱油', '正时', '汽油滤', '四万公里', '六万公里'],
    items: [
      { key: 'maint_spark_plug', label: '火花塞', hint: '按里程更换，查电极烧蚀' },
      { key: 'maint_gearbox_oil', label: '变速箱油', hint: '按里程与变速箱类型更换' },
      { key: 'maint_fuel_filter', label: '汽油滤清器', hint: '按里程更换' },
      { key: 'maint_timing_belt', label: '正时皮带与张紧轮', hint: '开裂、异响需更换' },
      { key: 'maint_suspension', label: '悬挂球头与衬套', hint: '松旷、异响需处理' },
    ],
  },
]

/** 关键词未命中且 AI 不可用时使用的通用全车检查 */
const REPAIR_INSPECTION_FALLBACK = {
  key: 'general',
  label: '通用全车检查',
  keywords: [],
  items: [
    { key: 'gen_tire', label: '轮胎气压与胎纹', hint: '四轮检查' },
    { key: 'gen_brake', label: '刹车片与刹车盘', hint: '目视检查磨损' },
    { key: 'gen_oil', label: '机油与各油液液位', hint: '冷车检查' },
    { key: 'gen_leak', label: '底盘渗漏', hint: '举升目视' },
    { key: 'gen_battery', label: '电瓶电压', hint: '静态电压检查' },
    { key: 'gen_light', label: '灯光与雨刮', hint: '功能检查' },
    { key: 'gen_filter', label: '空调滤芯', hint: '脏堵需更换' },
  ],
}

const REPAIR_INSPECTION_MAX_AI_CATEGORIES = 3

module.exports = {
  REPAIR_INSPECTION_RESULT,
  REPAIR_INSPECTION_RESULT_LABEL,
  REPAIR_INSPECTION_RESULT_TONE,
  REPAIR_INSPECTION_MATCH,
  REPAIR_INSPECTION_MATCH_LABEL,
  REPAIR_INSPECTION_CATEGORIES,
  REPAIR_INSPECTION_FALLBACK,
  REPAIR_INSPECTION_MAX_AI_CATEGORIES,
}
