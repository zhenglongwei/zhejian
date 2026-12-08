// 预检标准检查项清单：快速上检与完整上检共用同一份项目。
// 字段说明：
//   group           分组（exterior 车外环检 / cabin 舱内机舱 / lift 举升底盘 / road 路试）
//   key             项目唯一标识
//   name            项目名称
//   quick           快速上检级别：required 必检 / optional 可留未检查 / conditional 命中诉求或相关异常时必检
//   full            完整上检级别：required 必检 / conditional 按需
//   safety          安全项：不能通过“一键全部正常”批量标记，必须逐项手动勾选
//   quantified      磨损/读数类：异常说明建议带数值或档位（如“前片剩 3mm”）
//   liftRequired    需举升才能检查：无举升条件时只能记“未检查/无法举升”，不得记正常
//   defaultAction   异常后默认处理结论：now 本次要做 / suggest 建议做 / observe 遗留观察
const PRECHECK_CHECKLIST = [
  {
    group: 'exterior',
    groupName: '车外环检',
    items: [
      { key: 'light_low_high', name: '远近光', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'light_turn', name: '转向灯', quick: 'required', full: 'required', safety: true, defaultAction: 'suggest' },
      { key: 'light_brake', name: '刹车灯', quick: 'required', full: 'required', safety: true, defaultAction: 'now' },
      { key: 'light_fog', name: '雾灯', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'tire_pressure', name: '四轮胎压', quick: 'required', full: 'required', safety: true, defaultAction: 'now' },
      { key: 'tire_tread', name: '胎纹深度、鼓包与偏磨', quick: 'required', full: 'required', safety: true, quantified: true, defaultAction: 'now' },
      { key: 'tire_spare', name: '备胎与随车工具', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe' },
      { key: 'wiper', name: '雨刮与玻璃水', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'body_doors', name: '四门、机盖、后备箱开合', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'body_parts', name: '车身划痕、漆面与外观件', quick: 'required', full: 'required', safety: false, photoOptional: true, defaultAction: 'suggest' }
    ]
  },
  {
    group: 'cabin',
    groupName: '舱内/机舱',
    items: [
      { key: 'fluid_oil', name: '机油液位', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'fluid_brake', name: '刹车油液位', quick: 'required', full: 'required', safety: true, defaultAction: 'now' },
      { key: 'fluid_coolant', name: '防冻液液位', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'fluid_steering', name: '转向油液位', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'battery', name: '电瓶状态', quick: 'optional', full: 'required', safety: false, quantified: true, defaultAction: 'suggest' },
      { key: 'fault_light', name: '仪表故障灯', quick: 'required', full: 'required', safety: true, defaultAction: 'now' }
    ]
  },
  {
    group: 'lift',
    groupName: '举升底盘',
    liftRequired: true,
    items: [
      { key: 'brake_thickness', name: '刹车片/刹车盘厚度', quick: 'required', full: 'required', safety: true, quantified: true, defaultAction: 'now' },
      { key: 'leak_engine', name: '发动机渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'leak_gearbox', name: '变速箱渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'leak_shock', name: '减震器渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest' },
      { key: 'suspension', name: '悬挂、球头、摆臂胶套', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest' },
      { key: 'tire_inner', name: '轮胎内侧', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest' },
      { key: 'drive_boot', name: '传动轴护套', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest' },
      { key: 'exhaust', name: '排气管', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe' },
      { key: 'oil_pan', name: '油底壳', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe' }
    ]
  },
  {
    group: 'road',
    groupName: '路试（按需）',
    items: [
      { key: 'road_noise', name: '异响', quick: 'conditional', full: 'conditional', safety: false, defaultAction: 'now' },
      { key: 'road_pull', name: '跑偏', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now' },
      { key: 'road_shake', name: '抖动', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now' },
      { key: 'road_brake', name: '制动效果', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now' }
    ]
  }
];

// 接车登记字段（表单区，不是三态检查项）
const PRECHECK_INTAKE_FIELDS = [
  { key: 'plate', label: '车牌', required: true },
  { key: 'mileage', label: '里程数', required: true },
  { key: 'demand', label: '客户诉求', required: true },
  { key: 'symptomCondition', label: '故障出现时间与条件（冷/热车、低/高速）', required: 'conditional' },
  { key: 'fuelLevel', label: '油量/电量', required: true },
  { key: 'belongings', label: '随车物品与贵重物品确认', required: true }
];

// 已确认的执行规则（方案 C 及此前确认的口径），页面与后端按此校验
const PRECHECK_RULES = {
  // 检查结果四态
  results: ['normal', 'abnormal', 'unchecked', 'na'],
  // 异常项证据：必须至少一张已上传照片 + 具体部位 + 现象说明
  abnormalEvidenceRequired: true,
  // 快速上检可“一键全部正常”，但安全项除外
  quickMarkAllNormalExcludesSafety: true,
  // 方案 C：草稿随时可存；照片失败自动重试；完成上检/进入报价硬卡所有异常照片上传成功
  draftSaveAlwaysAllowed: true,
  retryFailedUploadsOnNetworkRestore: true,
  completionBlocksOnFailedPhotos: true,
  // 必检项无有效结果或“不适用”未填原因时，不能完成上检
  completionRequiresResolvedRequiredItems: true,
  // 无法举升时，需举升项目只能记“未检查/无法举升”，不得记正常
  liftUnavailableBlocksNormal: true,
  // 常规接车预检免费；深度诊断/拆检费用需事前告知并授权
  routinePrecheckFree: true,
  paidDiagnosisRequiresPriorAuthorization: true
};

module.exports = {
  PRECHECK_CHECKLIST,
  PRECHECK_INTAKE_FIELDS,
  PRECHECK_RULES
};
