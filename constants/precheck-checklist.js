// 预检标准检查项清单：快速上检与完整上检共用同一份项目。
// 字段说明：
//   group           分组（exterior 车外环检 / cabin 舱内机舱 / lift 举升底盘 / road 路试）
//   key             项目唯一标识
//   name            项目名称
//   quick           快速上检级别：required 必检 / optional 可留未检查 / conditional 按需（路试组在 roadTestRequired 时升级必检）
//   full            完整上检级别：required 必检 / conditional 选检（当前完成校验不强制，留空不报必检缺口）
//   safety          安全项：必检的安全项可通过二次确认批量记为正常；选填与按需的安全项不参与批量，保持未检查
//   quantified      磨损/读数类：异常说明建议带数值或档位（如“前片剩 3mm”）
//   liftRequired    需举升才能检查：无举升条件时只能记“未检查/无法举升”，不得记正常
//   defaultAction   异常后默认处理结论：now 现在必须做 / suggest 可以再等等 / observe 暂时不用管
//   bodyPartExample 异常证据“具体部位”示例（症状型分组不用填部位，留空）
//   noteExample     异常证据“现象说明”示例
//   symptomOnly     症状型分组：项目本身是行驶中表现出的症状，不是具体部位；
//                   异常时只需写清症状描述（现象说明），不要求填写具体部位
const PRECHECK_CHECKLIST = [
  {
    group: 'exterior',
    groupName: '车外环检',
    items: [
      { key: 'light_low_high', name: '远近光', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '左前大灯', noteExample: '左前近光灯不亮，远光正常' },
      { key: 'light_turn', name: '转向灯', quick: 'required', full: 'required', safety: true, defaultAction: 'suggest', bodyPartExample: '右前转向灯', noteExample: '右前转向灯闪烁频率明显加快' },
      { key: 'light_brake', name: '刹车灯', quick: 'required', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '左后刹车灯', noteExample: '踩下制动踏板时左后刹车灯不亮' },
      { key: 'light_fog', name: '雾灯', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '右前雾灯', noteExample: '开启雾灯后右前雾灯不亮' },
      { key: 'tire_pressure', name: '四轮胎压', quick: 'required', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '左前轮', noteExample: '左前轮胎压 1.6 bar，低于标准值' },
      { key: 'tire_tread', name: '胎纹深度、鼓包与偏磨', quick: 'required', full: 'required', safety: true, quantified: true, defaultAction: 'now', bodyPartExample: '右前轮', noteExample: '右前轮胎纹剩 1.5mm，内侧偏磨' },
      { key: 'tire_spare', name: '备胎与随车工具', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe', bodyPartExample: '后备箱备胎槽', noteExample: '备胎老化开裂，随车千斤顶缺失' },
      { key: 'wiper', name: '雨刮与玻璃水', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '主驾侧雨刮片', noteExample: '雨刮刮拭后前挡风玻璃留有明显水痕' },
      { key: 'body_doors', name: '四门、机盖、后备箱开合', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '左后车门', noteExample: '左后车门开启卡滞，关闭需用力' },
      { key: 'body_parts', name: '车身划痕、漆面与外观件', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '右前翼子板', noteExample: '右前翼子板约 10cm 划痕，局部掉漆' },
      { key: 'glass_damage', name: '玻璃裂痕与外观', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '前挡风玻璃', noteExample: '前挡风玻璃有长约 12cm 裂纹或边缘崩点' },
      { key: 'wheel_bolt', name: '轮毂固定螺栓', quick: 'optional', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '左前轮毂螺栓', noteExample: '左前轮一颗固定螺栓松动或滑牙' },
      { key: 'sunroof', name: '天窗与密封条', quick: 'optional', full: 'conditional', safety: false, defaultAction: 'suggest', bodyPartExample: '天窗密封条', noteExample: '天窗密封条老化变形，排水槽有积水痕迹（无天窗可记不适用）' }
    ]
  },
  {
    group: 'cabin',
    groupName: '舱内/机舱',
    items: [
      { key: 'fluid_oil', name: '机油液位', quick: 'required', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '发动机机油尺', noteExample: '机油液位低于下限刻度，油液偏黑' },
      { key: 'fluid_brake', name: '刹车油液位', quick: 'required', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '刹车油壶', noteExample: '刹车油液位低于 MIN 刻度' },
      { key: 'fluid_coolant', name: '防冻液液位', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '防冻液膨胀壶', noteExample: '液位低于 MIN 刻度，壶底有少量水迹' },
      { key: 'fluid_steering', name: '转向油液位', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '转向助力油壶', noteExample: '转向油液位低于下限，油液发黑' },
      { key: 'battery', name: '电瓶状态', quick: 'optional', full: 'required', safety: false, quantified: true, defaultAction: 'suggest', bodyPartExample: '蓄电池', noteExample: '实测电压 11.8V，冷启动能力偏弱' },
      { key: 'fault_light', name: '仪表故障灯', quick: 'required', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '仪表盘', noteExample: '启动后发动机故障灯常亮' },
      { key: 'window_lock', name: '车窗升降与中控锁', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '左后车窗', noteExample: '左后车窗升降卡滞，一键升降失效' },
      { key: 'horn', name: '喇叭', quick: 'optional', full: 'conditional', safety: true, defaultAction: 'suggest', bodyPartExample: '车前喇叭', noteExample: '按压喇叭无声或声音嘶哑' },
      { key: 'ac_cooling', name: '空调制冷效果', quick: 'optional', full: 'required', safety: false, quantified: true, defaultAction: 'suggest', bodyPartExample: '前排空调出风口', noteExample: '制冷模式最大风量下出风温度约 17℃，降温偏慢' },
      { key: 'cabin_filter', name: '空调滤芯', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '空调滤芯', noteExample: '空调滤芯积尘发黑，边缘有絮状物' },
      { key: 'air_filter', name: '空气滤芯', quick: 'optional', full: 'conditional', safety: false, defaultAction: 'suggest', bodyPartExample: '发动机空气滤芯', noteExample: '空气滤芯表面灰尘厚积，透光性差' },
      { key: 'alternator_charge', name: '发电机充电状态', quick: 'optional', full: 'conditional', safety: false, quantified: true, defaultAction: 'now', bodyPartExample: '发电机', noteExample: '着车后充电电压约 12.1V，充电电压偏低' },
      { key: 'coolant_hose', name: '冷却水管与水箱', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '散热器上水管接头', noteExample: '水管接头有水垢及新鲜冷却液痕迹' },
      { key: 'brake_handbrake', name: '手刹与踏板行程', quick: 'optional', full: 'required', safety: true, defaultAction: 'now', bodyPartExample: '手刹拉杆/制动踏板', noteExample: '手刹拉至第 6 格仍偏松，踏板下踩行程偏长' }
    ]
  },
  {
    group: 'lift',
    groupName: '举升底盘',
    liftRequired: true,
    items: [
      { key: 'brake_thickness', name: '刹车片/刹车盘厚度', quick: 'required', full: 'required', safety: true, quantified: true, defaultAction: 'now', bodyPartExample: '左前刹车片', noteExample: '左前刹车片剩余约 3mm，磨损不均' },
      { key: 'leak_engine', name: '发动机渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '发动机气门室盖后部', noteExample: '气门室盖后部有新鲜油迹，沿缸盖向下渗漏' },
      { key: 'leak_gearbox', name: '变速箱渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '变速箱油底壳接缝', noteExample: '油底壳接缝处渗油，护板有明显油迹' },
      { key: 'leak_shock', name: '减震器渗油', quick: 'optional', full: 'required', safety: false, defaultAction: 'suggest', bodyPartExample: '右后减震器', noteExample: '右后减震器筒身有油迹，防尘套湿润' },
      { key: 'suspension', name: '悬挂、球头、摆臂胶套', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest', bodyPartExample: '左前下摆臂胶套', noteExample: '左前下摆臂胶套开裂，晃动车轮有松旷' },
      { key: 'tire_inner', name: '轮胎内侧', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest', bodyPartExample: '右后轮内侧', noteExample: '右后轮内侧偏磨，局部胎纹已磨平' },
      { key: 'drive_boot', name: '传动轴护套', quick: 'optional', full: 'required', safety: true, defaultAction: 'suggest', bodyPartExample: '左前半轴外球笼护套', noteExample: '外球笼护套破裂，润滑脂甩出' },
      { key: 'exhaust', name: '排气管', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe', bodyPartExample: '排气管中段', noteExample: '排气管中段锈蚀穿孔，怠速有明显漏气声' },
      { key: 'oil_pan', name: '油底壳', quick: 'optional', full: 'required', safety: false, defaultAction: 'observe', bodyPartExample: '发动机油底壳', noteExample: '油底壳前部有托底凹陷，接缝处渗油' }
    ]
  },
  {
    group: 'road',
    groupName: '路试',
    // 路试项是行驶中表现出的症状（异响/跑偏/抖动/制动效果），不是具体部位：
    // 异常时只记录症状本身的工况与表现，不要求填写部位。
    symptomOnly: true,
    items: [
      { key: 'road_noise', name: '异响', quick: 'conditional', full: 'conditional', safety: false, defaultAction: 'now', noteExample: '低速通过减速带时前部有咯噔异响' },
      { key: 'road_pull', name: '跑偏', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now', noteExample: '平直路面直行时车辆向右跑偏' },
      { key: 'road_shake', name: '抖动', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now', noteExample: '车速 80km/h 时方向盘明显抖动' },
      { key: 'road_brake', name: '制动效果', quick: 'conditional', full: 'conditional', safety: true, defaultAction: 'now', noteExample: '60km/h 制动时踏板偏软、减速迟缓' }
    ]
  }
];

// 接车登记字段（表单区，不是三态检查项）
const PRECHECK_INTAKE_FIELDS = [
  { key: 'plate', label: '车牌', required: true },
  { key: 'mileage', label: '里程数', required: true },
  { key: 'demand', label: '客户诉求', required: true },
  { key: 'symptomCondition', label: '故障出现时间与条件（冷/热车、低/高速）', required: 'conditional' },
  { key: 'fuelLevel', label: '油量/电量', required: false },
  { key: 'belongings', label: '随车物品与贵重物品确认', required: true }
];

// 异常项必填字段（现场照片选拍）：处理结论 + 具体部位 + 现象说明；symptomOnly 症状项豁免 bodyPart。
const ABNORMAL_REQUIRED_FIELDS = Object.freeze(['handling', 'bodyPart', 'note']);

function precheckChecklistStats(precheckMode) {
  const mode = precheckMode === 'full' ? 'full' : 'quick';
  const stats = { total: 0, required: 0, optional: 0, conditional: 0 };
  PRECHECK_CHECKLIST.forEach((group) => group.items.forEach((entry) => {
    stats.total += 1;
    const level = entry[mode] || 'optional';
    if (Object.prototype.hasOwnProperty.call(stats, level)) stats[level] += 1;
  }));
  return stats;
}

// 已确认的执行规则（方案 C 及此前确认的口径），页面与后端按此校验
const PRECHECK_RULES = {
  // 检查结果四态
  results: ['normal', 'abnormal', 'unchecked', 'na'],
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

// 本次没有检查的项目：报价前门店看得见，发给车主后车主报价页也看得见。
// 只列「必检但没记录」和「已明确记为未检查」的项目；选检与按需项没做时不算缺口，避免把清单当成缺陷表。
// 未举升时举升组整组算未检查，原因写清是未举升，避免车主以为查过。
const VEHICLE_RING_ITEM_KEYS = ['body_parts', 'glass_damage', 'fault_light'];

function uncheckedItemsFor(options = {}) {
  const items = Array.isArray(options.inspectionItems) ? options.inspectionItems : [];
  const mode = options.precheckMode === 'full' ? 'full' : 'quick';
  const liftDone = !!options.liftDone;
  const savedByName = new Map(items.map((item) => [String(item.name || '').trim(), item]));
  const list = [];
  const listed = new Set();
  const schemaVersion = Number(options.precheckSchemaVersion
    || (items.some((item) => item && item.planSource === 'ai_vehicle') ? 2 : 1));

  if (schemaVersion === 2) {
    // v2 只列环车固定留证项与已采用清单中未表态的项；未采用的 40 项字典项不算未检缺口。
    PRECHECK_CHECKLIST.forEach((group) => {
      group.items.forEach((entry) => {
        if (!VEHICLE_RING_ITEM_KEYS.includes(entry.key)) return;
        const saved = savedByName.get(entry.name);
        listed.add(entry.name);
        if (saved && saved.result && saved.result !== 'unchecked') return;
        list.push({
          name: entry.name,
          groupName: group.groupName,
          reason: (saved && String(saved.note || '').trim()) || '本次未检查'
        });
      });
    });
    items.forEach((item) => {
      const name = String(item.name || '').trim();
      if (!name || listed.has(name)) return;
      if (item.result && item.result !== 'unchecked') return;
      // 已采用进正式工作清单（ai_vehicle）但尚未填结果或显式未检的项，同样如实告诉车主。
      list.push({
        name,
        groupName: item.groupName || '车辆检测',
        reason: String(item.note || '').trim() || '本次未检查'
      });
      listed.add(name);
    });
    return list.slice(0, 60);
  }

  PRECHECK_CHECKLIST.forEach((group) => {
    const liftBlocked = !!group.liftRequired && !liftDone;
    group.items.forEach((entry) => {
      const saved = savedByName.get(entry.name);
      listed.add(entry.name);
      if (saved && saved.result === 'unchecked') {
        list.push({
          name: entry.name,
          groupName: group.groupName,
          reason: String(saved.note || '').trim()
            || (liftBlocked ? '未举升，底盘项本次未检查' : '本次未检查')
        });
        return;
      }
      if (saved && saved.result) return;
      if (liftBlocked) {
        list.push({ name: entry.name, groupName: group.groupName, reason: '未举升，底盘项本次未检查' });
        return;
      }
      // 路试与按需项没触发时不算缺口，避免把没必要做的项目列给车主。
      if (group.group === 'road') return;
      const level = mode === 'full' ? entry.full : entry.quick;
      if (level !== 'required') return;
      list.push({ name: entry.name, groupName: group.groupName, reason: '本次未检查' });
    });
  });

  // 清单外新增的检查项（AI 推荐、店员补记）没有结论时也要如实列出。
  items.forEach((item) => {
    const name = String(item.name || '').trim();
    if (!name || listed.has(name)) return;
    if (item.result && item.result !== 'unchecked') return;
    list.push({
      name,
      groupName: item.groupName || '清单外新增',
      reason: String(item.note || '').trim() || '本次未检查'
    });
  });

  return list.slice(0, 60);
}

module.exports = {
  PRECHECK_CHECKLIST,
  PRECHECK_INTAKE_FIELDS,
  PRECHECK_RULES,
  ABNORMAL_REQUIRED_FIELDS,
  precheckChecklistStats,
  uncheckedItemsFor,
  VEHICLE_RING_ITEM_KEYS
};
