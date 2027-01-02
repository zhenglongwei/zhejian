// 检测判定标准规则表（结构化常量）：来源 docs/01_PRD/09_零配件检测判定标准汇总.md（v1 · 2027-01-01）。
// 用途：生成「处理意见 / 判定依据」时按 品牌 + 部位 + 实测值 → 规则自动匹配，纯本地计算，不调模型、不联网。
// 级别优先序：厂家标准(oem) ＞ 国家标准(national) ＞ 行业标准(industry) ＞ 经验判定(experience)。
// 约束：
//   1. reviewStatus === '待核' 的条目只能显示「厂家标准（待核）」，不得当成确定阈值。
//   2. 本表只收「在用车检测 / 更换阈值」与定性判定；第四节的零配件产品标准（新件出厂指标）严禁混入。
//   3. 同一判定口径多来源只留一条主条目（级别最高者），其余写在 sourceName 里作佐证。
//   4. 周期类条文（多少公里 / 多少个月换）仍在 09 文档，不进本表：现场没有上次保养记录，无法自动匹配。

const STANDARDS_TABLE_VERSION = '09-v1-2027-01-01';

const LEVEL_LABELS = Object.freeze({
  oem: '厂家标准',
  national: '国家标准',
  industry: '行业标准',
  experience: '经验判定'
});

const LEVEL_ORDER = Object.freeze({ oem: 0, national: 1, industry: 2, experience: 3 });
const STANDARD_LEVELS = Object.freeze(['oem', 'national', 'industry']);

function isStandardLevel(level) {
  return STANDARD_LEVELS.includes(level);
}

// 24 个品牌（与 09 文档一致）的规范键、展示名与识别别名。
const STANDARD_BRANDS = Object.freeze([
  { key: 'benz', name: '奔驰', aliases: ['奔驰', '梅赛德斯', 'benz', 'mercedes'] },
  { key: 'bmw', name: '宝马', aliases: ['宝马', 'bmw'] },
  { key: 'audi', name: '奥迪', aliases: ['奥迪', 'audi'] },
  { key: 'vw', name: '大众', aliases: ['大众', 'vw', 'volkswagen'] },
  { key: 'toyota', name: '丰田', aliases: ['丰田', 'toyota'] },
  { key: 'honda', name: '本田', aliases: ['本田', 'honda'] },
  { key: 'nissan', name: '日产', aliases: ['日产', 'nissan'] },
  { key: 'buick', name: '别克', aliases: ['别克', 'buick'] },
  { key: 'chevrolet', name: '雪佛兰', aliases: ['雪佛兰', 'chevrolet'] },
  { key: 'ford', name: '福特', aliases: ['福特', 'ford'] },
  { key: 'hyundai', name: '现代', aliases: ['现代', 'hyundai'] },
  { key: 'kia', name: '起亚', aliases: ['起亚', 'kia'] },
  { key: 'mazda', name: '马自达', aliases: ['马自达', 'mazda'] },
  { key: 'landrover', name: '路虎', aliases: ['路虎', 'land rover', 'landrover'] },
  { key: 'volvo', name: '沃尔沃', aliases: ['沃尔沃', 'volvo'] },
  { key: 'tesla', name: '特斯拉', aliases: ['特斯拉', 'tesla'] },
  { key: 'geely', name: '吉利', aliases: ['吉利', 'geely'] },
  { key: 'byd', name: '比亚迪', aliases: ['比亚迪', 'byd'] },
  { key: 'changan', name: '长安', aliases: ['长安', 'changan'] },
  { key: 'haval', name: '长城/哈弗', aliases: ['哈弗', '长城', 'haval', 'gwm'] },
  { key: 'chery', name: '奇瑞', aliases: ['奇瑞', 'chery'] },
  { key: 'lixiang', name: '理想', aliases: ['理想', 'lixiang'] },
  { key: 'nio', name: '蔚来', aliases: ['蔚来', 'nio'] },
  { key: 'xpeng', name: '小鹏', aliases: ['小鹏', 'xpeng'] }
]);

const PART_LABELS = Object.freeze({
  brake_pad: '制动摩擦片',
  brake_disc: '制动盘',
  brake_fluid: '制动液',
  brake_hose: '制动软管',
  tire: '轮胎',
  battery: '蓄电池',
  spark_plug: '火花塞',
  wiper: '雨刮片',
  oil: '发动机机油',
  coolant: '冷却液',
  air_filter: '空气滤芯',
  cabin_filter: '空调滤芯',
  belt: '传动带',
  suspension: '转向/悬架',
  lights: '灯光'
});

const URLS = Object.freeze({
  benzPeriod: 'https://www.mercedes-benz.com.cn/campaigns/customer-services/maintenance-menu/coverage-period.html',
  benzTires: 'https://www.mercedes-benz.com.cn/campaigns/customer-services/genuine-parts/original-tires',
  bmwGuide: 'https://www.bmw.com.cn/content/dam/bmw/marketCN/common/topics/owners/aftersales/user_manual/Customer-Support-Guide_202511.pdf.asset.1763976563159.pdf',
  vwTechcare: 'https://techcare.svw-volkswagen.com/yzlj/6.html',
  teslaBrakeSpec: 'https://www.tesla.cn/ownersmanual/model3/zh_cn/GUID-E414862C-CFA1-4A0B-9548-BE21C32CAA58.html',
  teslaTires: 'https://www.tesla.cn/ownersmanual/model3/zh_cn/GUID-94F63B13-EA2C-45D9-83AB-5DCA6295D587.html',
  buickManual: 'https://serviceinfo.saic-gm.com/siap4public/mvc/manual/manualCells/MM000A380/MM000A380_ZH_CN_Buick.pdf',
  h9Manual: 'https://res.gwm.com.cn/2026/12/15/1858944_253_317ae5472464501cea9bb12f57b6327f_%E4%BA%8C%E4%BB%A3%E5%93%88%E5%BC%97H92026%E6%AC%BE.pdf',
  nioTires: 'https://cdn-public.nio.com/www-nio-cn/user-instructions/ES6/index.html',
  gb18274: 'http://jdcpx.org.cn/upload/file/2019-09/6370484495637688184434670.pdf',
  gb7258: 'http://www.gzhxaq.com/mydata/law/202103/21/16163162350038.htm',
  gb18344: 'https://jtysj.putian.gov.cn/xxgk/ghjh/202509/P020250901598000841960.pdf',
  jt1474: 'http://jtyst.fujian.gov.cn/fjysgl/hyxx/hydt/202504/P020250401391802456239.pdf',
  db11: 'https://bzh.scjgj.beijing.gov.cn/bzh/apifile/file/2025/20250928/3db85286-c4c7-4b10-93a3-81d0fd1888a9.pdf',
  hellaBrakeFluid: 'https://www.hella.com/techworld/en/technical/brakes/changing-the-brake-fluid/',
  batteryExperience: 'https://auto.sina.cn/2026-12-15/detail-inkecpyh7782288.d.html',
  chevroletManual: 'https://serviceinfo.saic-gm.com/siap4public/mvc/manual/manualCells/MM000A278/MM000A278_ZH_CN_Chevrolet.pdf',
  toyotaBrakeGuide: 'http://www.shturl.cc/ea250e420e3c08f4016e777f56a76fb3'
});

// 规则字段说明：
//   part            零配件键（PART_LABELS）
//   kind            'threshold' 数值阈值 ｜ 'qualitative' 定性（症状关键词）
//   measure         实测物理量：thickness/tread/gap/tieRod/scratch/groove → mm；water → %；voltage → V；cd → cd
//   op              阈值触发方向：'lt' 低于 value 触发 ｜ 'gt' 高于 value 触发 ｜ 'range' 超出 [min,max] 触发
//   value/min/max   阈值；valueFront / valueRear 表示按前 / 后位置取不同阈值
//   brands          适用品牌键数组；['*'] 表示全品牌兜底
//   level           oem / national / industry / experience
//   thresholdText   报告与处理意见里展示的阈值说法
//   sourceName/url  出处；reviewStatus 复核状态（原文已核 / 搜索摘要 / 待核 / 经验）
//   action          触发后的处理动作（更换 / 修整或更换 / 调整间隙或更换 …）
//   pattern         定性规则的命中正则
const STANDARD_RULES = Object.freeze([
  // ── 制动摩擦片（刹车片）─────────────────────────────────────────────
  {
    id: 'brake_pad_oem_benz_vw', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', value: 3, unit: 'mm', brands: ['benz', 'vw'],
    level: 'oem', thresholdText: '磨损极限 <3 mm',
    sourceName: '梅赛德斯-奔驰中国《服务周期建议》备注 4；上汽大众 Techcare《制动摩擦片》',
    sourceUrl: URLS.benzPeriod, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_pad_oem_bmw', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', value: 3.7, unit: 'mm', brands: ['bmw'],
    level: 'oem', thresholdText: '磨损极限 <3.7 mm',
    sourceName: '《BMW 客户服务指南》2025-11 版 注 5',
    sourceUrl: URLS.bmwGuide, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_pad_oem_tesla', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', valueFront: 2.8, valueRear: 2.1, unit: 'mm', brands: ['tesla'],
    level: 'oem', thresholdText: '前片极限 2.8 mm / 后片极限 2.1 mm（Model 3 非高性能）',
    sourceName: '特斯拉中国 Model 3 车主手册·子系统（制动系统规格）',
    sourceUrl: URLS.teslaBrakeSpec, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_pad_oem_gm_haval', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', value: 2, unit: 'mm', brands: ['buick', 'chevrolet', 'haval'],
    level: 'oem', thresholdText: '磨损极限 2 mm',
    sourceName: '2023 别克君威维护手册（MM000A380）；2021 雪佛兰新探界者保养指导（MM000A278）；二代哈弗 H9 2026 使用说明书',
    sourceUrl: URLS.buickManual, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_pad_oem_toyota', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', value: 1.0, unit: 'mm', brands: ['toyota'],
    level: 'oem', thresholdText: '磨损极限 <1.0 mm',
    sourceName: 'Toyota Brake Inspection Quick Training Guide（原短链失效，沿用 08 号稿，待核）',
    sourceUrl: URLS.toyotaBrakeGuide, reviewStatus: '待核', action: '更换'
  },
  {
    id: 'brake_pad_national_fallback', part: 'brake_pad', kind: 'threshold', measure: 'thickness',
    op: 'lt', value: 1.5, unit: 'mm', brands: ['*'],
    level: 'national', thresholdText: '原厂未规定时兜底 <1.5 mm',
    sourceName: 'GB/T 18274-2017 4.2.3.2',
    sourceUrl: URLS.gb18274, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_pad_national_qualitative', part: 'brake_pad', kind: 'qualitative',
    pattern: /龟裂|烧伤|磨损不均|磨平|沟槽.*磨平|铆钉.*露出/,
    thresholdText: '不应有龟裂、烧伤，磨损应均匀；沟槽磨平或不合原厂要求时同轴同时更换',
    sourceName: 'GB/T 18274-2017 4.2.3.1、4.2.3.4、4.2.3.5',
    sourceUrl: URLS.gb18274, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'national'
  },

  // ── 制动盘 ──────────────────────────────────────────────────────────
  {
    id: 'brake_disc_oem_tesla', part: 'brake_disc', kind: 'threshold', measure: 'thickness',
    op: 'lt', valueFront: 23, valueRear: 18, unit: 'mm', brands: ['tesla'],
    level: 'oem', thresholdText: '前盘极限 23 mm / 后盘极限 18 mm（Model 3 新盘 25 / 20 mm）',
    sourceName: '特斯拉中国 Model 3 车主手册·子系统（制动系统规格）',
    sourceUrl: URLS.teslaBrakeSpec, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'brake_disc_oem_gm_scratch', part: 'brake_disc', kind: 'threshold', measure: 'scratch',
    op: 'gt', value: 1.5, unit: 'mm', brands: ['buick', 'chevrolet'],
    level: 'oem', thresholdText: '最大允许划痕 1.5 mm',
    sourceName: '2023 别克君威维护手册（MM000A380）；2021 雪佛兰新探界者保养指导（MM000A278）',
    sourceUrl: URLS.buickManual, reviewStatus: '原文已核', action: '修整或更换'
  },
  {
    id: 'brake_disc_national_groove', part: 'brake_disc', kind: 'threshold', measure: 'groove',
    op: 'gt', value: 0.38, unit: 'mm', brands: ['*'],
    level: 'national', thresholdText: '划痕沟槽深度不应大于 0.38 mm',
    sourceName: 'GB/T 18274-2017 4.2.2.2',
    sourceUrl: URLS.gb18274, reviewStatus: '原文已核', action: '修整或更换'
  },
  {
    id: 'brake_disc_national_qualitative', part: 'brake_disc', kind: 'qualitative',
    pattern: /裂纹|锈斑|缩孔|严重锈蚀|点蚀|灼斑/,
    thresholdText: '制动盘不应有裂纹，工作表面不应有锈斑、缩孔等缺陷',
    sourceName: 'GB/T 18274-2017 4.2.2.1',
    sourceUrl: URLS.gb18274, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'national'
  },

  // ── 制动液 ──────────────────────────────────────────────────────────
  {
    id: 'brake_fluid_experience_water', part: 'brake_fluid', kind: 'threshold', measure: 'water',
    op: 'gt', value: 3, unit: '%', brands: ['*'],
    level: 'experience', thresholdText: '含水量 >3% 或湿沸点 <150 ℃ 建议更换',
    sourceName: 'HELLA 技术手册《Changing the brake fluid》（行业技术资料，非国标）',
    sourceUrl: URLS.hellaBrakeFluid, reviewStatus: '待核', action: '更换'
  },

  // ── 制动软管 ────────────────────────────────────────────────────────
  {
    id: 'brake_hose_industry_qualitative', part: 'brake_hose', kind: 'qualitative',
    pattern: /老化|开裂|龟裂|鼓包|鼓起|渗漏|漏油|扭结|压扁/,
    thresholdText: '软管无龟裂、无老化开裂、被压扁、鼓包、无渗漏',
    sourceName: 'DB11/T 136-2025 5.1.3',
    sourceUrl: URLS.db11, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'industry'
  },

  // ── 轮胎 ────────────────────────────────────────────────────────────
  {
    id: 'tire_oem_benz_bmw_lr_tesla', part: 'tire', kind: 'threshold', measure: 'tread',
    op: 'lt', value: 3, unit: 'mm', brands: ['benz', 'bmw', 'landrover', 'tesla'],
    level: 'oem', thresholdText: '夏季/四季胎胎纹 <3 mm（冬季胎 <4 mm）建议更换',
    sourceName: '梅赛德斯-奔驰中国《服务周期建议》备注 5；《BMW 客户服务指南》；路虎中国保养时间表；特斯拉 Model 3 车主手册',
    sourceUrl: URLS.benzPeriod, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'tire_oem_wear_marker', part: 'tire', kind: 'threshold', measure: 'tread',
    op: 'lt', value: 1.6, unit: 'mm', brands: ['nio', 'lixiang', 'toyota', 'honda', 'chery', 'ford'],
    level: 'oem', thresholdText: '磨至磨损标志或 1.6 mm 立即更换',
    sourceName: '蔚来全新 ES6 用户手册·轮胎检查与保养；理想/丰田/本田/奇瑞/福特手册同口径',
    sourceUrl: URLS.nioTires, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'tire_national_mandatory', part: 'tire', kind: 'threshold', measure: 'tread',
    op: 'lt', value: 1.6, unit: 'mm', brands: ['*'],
    level: 'national', thresholdText: '乘用车胎冠花纹深度 ≥1.6 mm',
    sourceName: 'GB 7258-2017 9.1.6；GB 38900-2020 6.4.4.2 a)；GB/T 18344-2025 表 4 序号 21',
    sourceUrl: URLS.gb7258, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'tire_national_damage', part: 'tire', kind: 'qualitative',
    pattern: /鼓包|露帘布|帘线|露线|爆胎|胎侧.*(扎|钉)|割伤|裂口/,
    thresholdText: '胎壁不应有暴露帘布层的破裂割伤，不应有鼓包等影响使用的损伤',
    sourceName: 'GB 7258-2017 9.1.7、9.1.8；GB 38900-2020 6.4.4.1 b)',
    sourceUrl: URLS.gb7258, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'national'
  },

  // ── 蓄电池 ──────────────────────────────────────────────────────────
  {
    id: 'battery_experience_voltage', part: 'battery', kind: 'threshold', measure: 'voltage',
    op: 'lt', value: 12.4, unit: 'V', brands: ['*'],
    level: 'experience', thresholdText: '静置约 12.6 V 正常；<12.4 V 先充电；起动瞬时 <9.6 V 带载不足',
    sourceName: '新浪汽车 / 汽车之家车家号（媒体转述维修经验，非标准）',
    sourceUrl: URLS.batteryExperience, reviewStatus: '经验', action: '先充电并复测，必要时更换'
  },

  // ── 火花塞 ──────────────────────────────────────────────────────────
  {
    id: 'spark_plug_industry_gap', part: 'spark_plug', kind: 'threshold', measure: 'gap',
    op: 'range', min: 0.9, max: 1.3, unit: 'mm', brands: ['*'],
    level: 'industry', thresholdText: '电极间隙 0.9–1.3 mm 为正常',
    sourceName: 'JT/T 1474-2023 表 1（点火系统·火花塞）',
    sourceUrl: URLS.jt1474, reviewStatus: '原文已核', action: '调整间隙或更换'
  },
  {
    id: 'spark_plug_industry_qualitative', part: 'spark_plug', kind: 'qualitative',
    pattern: /积碳|烧蚀|漏气|跳火|破裂/,
    thresholdText: '陶瓷体清洁、无明显损伤，无积碳、无严重烧蚀',
    sourceName: 'JT/T 1474-2023 表 1',
    sourceUrl: URLS.jt1474, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'industry'
  },

  // ── 雨刮片 ──────────────────────────────────────────────────────────
  {
    id: 'wiper_experience_qualitative', part: 'wiper', kind: 'qualitative',
    pattern: /水痕|异响|跳动|刮不干净|模糊|刮不清/,
    thresholdText: '刮后连续水痕、异响、跳动即建议更换（无强制标准）',
    sourceName: '维修经验（无标准出处）',
    sourceUrl: '', reviewStatus: '经验', action: '更换', brands: ['*'], level: 'experience'
  },

  // ── 机油 / 冷却液 / 滤芯 / 传动带（国标定性口径）────────────────────
  {
    id: 'oil_national_qualitative', part: 'oil', kind: 'qualitative',
    pattern: /乳化|发黑|油泥|低于下限|低于 MIN|液位低/i,
    thresholdText: '油面高度符合规定；按规定里程或时间更换机油及机滤',
    sourceName: 'GB/T 18344-2025 表 1、表 2 序号 1',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '补充或更换机油及机滤', brands: ['*'], level: 'national'
  },
  {
    id: 'coolant_national_qualitative', part: 'coolant', kind: 'qualitative',
    pattern: /浑浊|锈|变色|冰点不足|液位低|低于 MIN|低于下限|油花/i,
    thresholdText: '冷却液液面高度符合规定，颜色正常，与季节温度相匹配',
    sourceName: 'GB/T 18344-2025 表 1、表 2 序号 1',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '补充或更换冷却液', brands: ['*'], level: 'national'
  },
  {
    id: 'air_filter_national_qualitative', part: 'air_filter', kind: 'qualitative',
    pattern: /脏|堵|破损|积尘|灰尘|霉/,
    thresholdText: '滤芯清洁、无破损、密封良好，按规定里程或时间清洁或更换',
    sourceName: 'GB/T 18344-2025 表 2 序号 1；JT/T 1474-2023 表 1',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '清洁或更换', brands: ['*'], level: 'national'
  },
  {
    id: 'cabin_filter_national_qualitative', part: 'cabin_filter', kind: 'qualitative',
    pattern: /脏|堵|破损|积尘|灰尘|霉|异味/,
    thresholdText: '滤芯清洁、无破损、密封良好，按规定里程或时间清洁或更换',
    sourceName: 'GB/T 18344-2025 表 2 序号 1；DB11/T 136-2025 5.1.4',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '清洁或更换', brands: ['*'], level: 'national'
  },
  {
    id: 'belt_national_qualitative', part: 'belt', kind: 'qualitative',
    pattern: /裂痕|裂纹|磨损|油污|打滑|松旷|松/,
    thresholdText: '传动带（链）无裂痕和过量磨损，表面无油污；松紧度符合规定',
    sourceName: 'GB/T 18344-2025 表 4 序号 8',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'national'
  },

  // ── 转向 / 悬架 ─────────────────────────────────────────────────────
  {
    id: 'suspension_oem_chevrolet_tierod', part: 'suspension', kind: 'threshold', measure: 'tieRod',
    op: 'gt', value: 0.5, unit: 'mm', brands: ['chevrolet'],
    level: 'oem', thresholdText: '内转向横拉杆松旷 >0.5 mm 时更换',
    sourceName: '2021 雪佛兰新探界者保养指导（MM000A278）',
    sourceUrl: URLS.chevroletManual, reviewStatus: '原文已核', action: '更换'
  },
  {
    id: 'suspension_national_qualitative', part: 'suspension', kind: 'qualitative',
    pattern: /漏油|渗油|漏脂|破损|开裂|裂纹|松旷|间隙|变形|损坏|老化/,
    thresholdText: '减振器稳固有效、无漏油；球销不松旷、无裂纹；防尘套无破损（国标定性）',
    sourceName: 'GB/T 18344-2025 表 4 序号 19、23、26；表 2 序号 2、3',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '更换', brands: ['*'], level: 'national'
  },

  // ── 灯光 ────────────────────────────────────────────────────────────
  {
    id: 'lights_national_intensity', part: 'lights', kind: 'threshold', measure: 'cd',
    op: 'lt', value: 15000, unit: 'cd', brands: ['*'],
    level: 'national', thresholdText: '前照灯远光发光强度：二灯制 ≥15000 cd、四灯制 ≥12000 cd（其他汽车）',
    sourceName: 'GB 7258-2017 8.5.2 表 7',
    sourceUrl: URLS.gb7258, reviewStatus: '原文已核', action: '检修或更换'
  },
  {
    id: 'lights_national_qualitative', part: 'lights', kind: 'qualitative',
    pattern: /不亮|损坏|失效|进水|雾化|闪烁|不工作/,
    thresholdText: '信号指示装置完好有效，表面清洁',
    sourceName: 'GB/T 18344-2025 表 1、表 5；DB11/T 136-2025 5.4.3',
    sourceUrl: URLS.gb18344, reviewStatus: '原文已核', action: '维修或更换', brands: ['*'], level: 'national'
  }
]);

// 实测物理量的单位与合理区间（用于从现象说明里抽取数值，避免把「3 年」「5 万 km」当厚度）。
const MEASURE_UNITS = Object.freeze({
  thickness: { unit: 'mm', min: 0.3, max: 40 },
  tread: { unit: 'mm', min: 0.3, max: 15 },
  scratch: { unit: 'mm', min: 0.1, max: 10 },
  groove: { unit: 'mm', min: 0.05, max: 10 },
  gap: { unit: 'mm', min: 0.3, max: 3 },
  tieRod: { unit: 'mm', min: 0.1, max: 10 },
  water: { unit: '%', min: 0.1, max: 20 },
  voltage: { unit: 'V', min: 6, max: 16 },
  cd: { unit: 'cd', min: 1000, max: 60000 }
});

// 清单固定 key → 零配件（无法唯一确定的返回空，交给部位 / 名称关键词判断）。
const CHECKLIST_PART = Object.freeze({
  brake_thickness: 'brake_thickness',
  tire_pressure: 'tire', tire_tread: 'tire', tire_inner: 'tire', tire_spare: 'tire', road_pull: 'tire', road_shake: 'tire',
  fluid_brake: 'brake_fluid', brake_handbrake: 'brake_fluid', road_brake: 'brake_fluid',
  fluid_oil: 'oil', fluid_coolant: 'coolant', fluid_steering: 'coolant',
  battery: 'battery', alternator_charge: 'battery',
  wiper: 'wiper',
  cabin_filter: 'cabin_filter', air_filter: 'air_filter',
  suspension: 'suspension', leak_shock: 'suspension', drive_boot: 'suspension',
  leak_engine: 'oil', leak_gearbox: '', oil_pan: '',
  light_low_high: 'lights', light_turn: 'lights', light_brake: 'lights', light_fog: 'lights', fault_light: 'lights',
  vb_oil_level: 'oil', vb_coolant_level: 'coolant', vb_brake_fluid: 'brake_fluid', vb_12v_battery: 'battery',
  vb_filters: 'air_filter', vb_lights: 'lights', vb_dtc: '', vb_wiper: 'wiper', vb_tires: 'tire',
  vb_brake_pads: 'brake_thickness', vb_leaks: '', vb_suspension: 'suspension'
});

// 通用关键词识别（部位 + 名称），顺序即优先级：先长词 / 更具体的词。
const PART_KEYWORDS = Object.freeze([
  { part: 'brake_fluid', re: /刹车油|制动液|制动油/ },
  { part: 'brake_hose', re: /制动软管|刹车管|制动管路|刹车油管/ },
  { part: 'brake_pad', re: /刹车片|制动片|制动摩擦片|刹车皮|摩擦块|制动块|来令片/ },
  { part: 'brake_disc', re: /刹车盘|制动盘/ },
  { part: 'spark_plug', re: /火花塞/ },
  { part: 'wiper', re: /雨刮|雨刷/ },
  { part: 'cabin_filter', re: /空调滤/ },
  { part: 'air_filter', re: /空气滤|空滤/ },
  { part: 'battery', re: /电瓶|蓄电池/ },
  { part: 'coolant', re: /防冻液|冷却液/ },
  { part: 'belt', re: /皮带|传动带|正时带|正时链/ },
  { part: 'tire', re: /轮胎|胎纹|胎冠|花纹深度|胎压/ },
  { part: 'suspension', re: /减震|减振|球头|摆臂|横拉杆|稳定杆|防尘套|防尘罩|球笼|悬架|悬挂|转向/ },
  { part: 'lights', re: /灯/ },
  { part: 'oil', re: /机油/ }
]);

function cleanText(value, max) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
  return typeof max === 'number' ? text.slice(0, max) : text;
}

function normalizeBrand(raw) {
  const text = cleanText(raw).toLowerCase().replace(/[\s_\-()（）]/g, '');
  if (!text) return '';
  for (const brand of STANDARD_BRANDS) {
    if (brand.aliases.some((alias) => {
      const key = alias.toLowerCase().replace(/[\s_\-()（）]/g, '');
      return text.includes(key);
    })) return brand.key;
  }
  return '';
}

function brandLabel(key) {
  const found = STANDARD_BRANDS.find((item) => item.key === key);
  return found ? found.name : '';
}

// 识别零配件：先看清单 key（brake_thickness 再按部位里的「片 / 盘」细分），再看部位 + 名称里的关键词。
function detectPart(input = {}) {
  const key = cleanText(input.checklistKey || input.key);
  const bodyPart = cleanText(input.bodyPart || input.part);
  const name = cleanText(input.name);
  const mapped = CHECKLIST_PART[key];
  if (mapped === 'brake_thickness') {
    if (/盘/.test(bodyPart)) return 'brake_disc';
    if (/片|块|衬|皮/.test(bodyPart)) return 'brake_pad';
    if (/盘/.test(name) && !/片/.test(name)) return 'brake_disc';
    if (/片/.test(name)) return 'brake_pad';
    return '';
  }
  if (mapped) return mapped;
  const text = `${bodyPart} ${name}`;
  const hit = PART_KEYWORDS.find((entry) => entry.re.test(text));
  return hit ? hit.part : '';
}

// 从文本里抽取某个物理量的实测值；返回 { value, unit, raw } 或 null。
function parseMeasure(text, measure) {
  const source = cleanText(text);
  const spec = MEASURE_UNITS[measure];
  if (!source || !spec) return null;
  const unit = spec.unit;
  const num = '(\\d+(?:\\.\\d+)?)';
  const inRange = (n) => Number.isFinite(n) && n >= spec.min && n <= spec.max;
  const pick = (match, scale) => {
    if (!match) return null;
    const raw = Number(match[1]);
    const value = Math.round(raw * (scale || 1) * 100) / 100;
    return inRange(value) ? { value, unit, raw: match[0] } : null;
  };
  if (unit === 'mm') {
    let hit = pick(source.match(new RegExp(num + '\\s*(?:mm|毫米)', 'i')));
    if (hit) return hit;
    hit = pick(source.match(new RegExp(num + '\\s*(?:cm|厘米)', 'i')), 10);
    if (hit) return hit;
    // 裸数字：必须带厚度/间隙/松旷/槽深等语义词，且后面不跟年 / 道 / km / 万 / 月等单位。
    if (/厚度|厚|剩|余|间隙|松旷|槽深|划痕/.test(source)) {
      const bare = source.match(new RegExp(num + '(?!\\s*(?:年|道|km|公里|万|月|个月|次|个|条|瓶|人|%|V|伏|℃|度))', 'i'));
      if (bare) return pick(bare);
    }
    return null;
  }
  const unitPattern = unit === '%' ? '%' : (unit === 'V' ? '(?:V|v|伏)' : '(?:cd|CD)');
  const hit = source.match(new RegExp(num + '\\s*' + unitPattern));
  if (!hit) return null;
  if (/含?水率|含水/.test(source) || unit !== '%') return pick(hit);
  return pick(hit);
}

function ruleLimit(rule, position) {
  if (rule.kind !== 'threshold') return null;
  if (rule.valueFront !== undefined || rule.valueRear !== undefined) {
    return position === 'rear' ? Number(rule.valueRear) : Number(rule.valueFront);
  }
  if (rule.op === 'range') return null;
  return Number(rule.value);
}

function fmtNum(value) {
  const n = Math.round(Number(value) * 100) / 100;
  return String(n);
}

function levelTagOf(rule) {
  const base = LEVEL_LABELS[rule.level] || '经验判定';
  return rule.reviewStatus === '待核' ? `${base}（待核）` : base;
}

function candidateRules(part, brandKey) {
  return STANDARD_RULES
    .filter((rule) => rule.part === part && (rule.brands.includes('*') || (brandKey && rule.brands.includes(brandKey))))
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => {
      const aBrand = brandKey && a.rule.brands.includes(brandKey) ? 0 : 1;
      const bBrand = brandKey && b.rule.brands.includes(brandKey) ? 0 : 1;
      if (aBrand !== bBrand) return aBrand - bBrand;
      const aPending = a.rule.reviewStatus === '待核' ? 1 : 0;
      const bPending = b.rule.reviewStatus === '待核' ? 1 : 0;
      if (aPending !== bPending) return aPending - bPending;
      const levelDiff = (LEVEL_ORDER[a.rule.level] || 9) - (LEVEL_ORDER[b.rule.level] || 9);
      if (levelDiff !== 0) return levelDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.rule);
}

function buildMatch(rule, brandKey, extra) {
  return Object.assign({
    matched: true,
    ruleId: rule.id,
    part: rule.part,
    partLabel: PART_LABELS[rule.part] || rule.part,
    brandKey: brandKey || '',
    brandName: brandLabel(brandKey),
    level: rule.level,
    levelLabel: LEVEL_LABELS[rule.level] || '经验判定',
    levelTag: levelTagOf(rule),
    reviewStatus: rule.reviewStatus || '',
    thresholdText: rule.thresholdText || '',
    sourceName: rule.sourceName || '',
    sourceUrl: rule.sourceUrl || '',
    action: rule.action || '',
    triggered: false,
    relation: '',
    value: null,
    unit: '',
    diff: 0,
    summary: '',
    basisLine: `${levelTagOf(rule)} · ${rule.thresholdText || ''}`
  }, extra || {});
}

function evaluateThreshold(rule, value, position) {
  const unit = rule.unit || '';
  const valueText = `${fmtNum(value)} ${unit}`.trim();
  if (rule.op === 'range') {
    const min = Number(rule.min);
    const max = Number(rule.max);
    if (value < min) {
      return { triggered: true, relation: 'below', diff: Math.round((min - value) * 100) / 100, summary: `实测 ${valueText}，低于正常范围下限 ${fmtNum(min)} ${unit}`.trim() };
    }
    if (value > max) {
      return { triggered: true, relation: 'above', diff: Math.round((value - max) * 100) / 100, summary: `实测 ${valueText}，高于正常范围上限 ${fmtNum(max)} ${unit}`.trim() };
    }
    return { triggered: false, relation: 'within', diff: 0, summary: `实测 ${valueText}，在正常范围 ${fmtNum(min)}–${fmtNum(max)} ${unit} 内`.trim() };
  }
  const limit = ruleLimit(rule, position);
  const limitText = `${fmtNum(limit)} ${unit}`.trim();
  if (rule.op === 'lt') {
    if (value < limit) {
      return { triggered: true, relation: 'below', diff: Math.round((limit - value) * 100) / 100, summary: `实测 ${valueText}，低于限值 ${fmtNum(limit - value)} ${unit}`.trim() };
    }
    return { triggered: false, relation: 'within', diff: 0, summary: `实测 ${valueText}，不低于限值 ${limitText}` };
  }
  if (rule.op === 'gt') {
    if (value > limit) {
      return { triggered: true, relation: 'above', diff: Math.round((value - limit) * 100) / 100, summary: `实测 ${valueText}，超出限值 ${fmtNum(value - limit)} ${unit}`.trim() };
    }
    return { triggered: false, relation: 'within', diff: 0, summary: `实测 ${valueText}，未超过限值 ${limitText}` };
  }
  return { triggered: false, relation: '', diff: 0, summary: `实测 ${valueText}` };
}

// 规则匹配主入口：
//   input = { brand, name, part, bodyPart, checklistKey, note, value }
//   value 可直接传数值（商家端测量框）；不传则从 note（现象说明）里抽取带单位数值。
// 返回 null 或 { matched, triggered, levelLabel, levelTag, thresholdText, sourceName, action, summary, basisLine, ... }
function matchStandard(input = {}) {
  const brandKey = normalizeBrand(input.brand);
  const part = cleanText(input.part) || detectPart(input);
  if (!part) return null;
  const bodyPart = cleanText(input.bodyPart);
  const name = cleanText(input.name);
  const note = cleanText(input.note);
  const text = `${bodyPart} ${name} ${note}`;
  const position = /后/.test(bodyPart) ? 'rear' : (/前/.test(bodyPart) ? 'front' : '');
  const rules = candidateRules(part, brandKey);
  if (!rules.length) return null;

  let firstEvaluated = null;
  for (const rule of rules) {
    if (rule.kind !== 'threshold') continue;
    const spec = MEASURE_UNITS[rule.measure];
    if (!spec) continue;
    let value = null;
    if (input.value !== undefined && input.value !== null && input.value !== '') {
      const numeric = Number(input.value);
      if (Number.isFinite(numeric)) value = numeric;
    }
    if (value === null) {
      const parsed = parseMeasure(note, rule.measure) || parseMeasure(text, rule.measure);
      if (parsed) value = parsed.value;
    }
    if (value === null) continue;
    const outcome = evaluateThreshold(rule, value, position);
    const match = buildMatch(rule, brandKey, {
      triggered: outcome.triggered,
      relation: outcome.relation,
      value,
      unit: rule.unit || spec.unit,
      diff: outcome.diff,
      summary: outcome.summary
    });
    if (outcome.triggered) return match;
    if (!firstEvaluated) firstEvaluated = match;
  }

  const qualitative = rules.find((rule) => rule.kind === 'qualitative' && rule.pattern && rule.pattern.test(text));
  if (qualitative) {
    return buildMatch(qualitative, brandKey, {
      triggered: true,
      relation: 'qualitative',
      summary: `现象“${note || bodyPart || name}”符合${levelTagOf(qualitative)}的更换 / 处理条件`
    });
  }

  return firstEvaluated;
}

// 给报告用的「判定依据」精简视图；未命中返回 null。
function standardBasisOf(input) {
  const match = matchStandard(input);
  if (!match || !match.triggered || !isStandardLevel(match.level)) return null;
  return {
    ruleId: match.ruleId,
    part: match.part,
    level: match.level,
    levelLabel: match.levelLabel,
    levelTag: match.levelTag,
    reviewStatus: match.reviewStatus,
    thresholdText: match.thresholdText,
    sourceName: match.sourceName,
    action: match.action,
    summary: match.summary,
    basisLine: match.basisLine
  };
}

module.exports = {
  STANDARDS_TABLE_VERSION,
  LEVEL_LABELS,
  LEVEL_ORDER,
  isStandardLevel,
  STANDARD_BRANDS,
  PART_LABELS,
  STANDARD_RULES,
  MEASURE_UNITS,
  normalizeBrand,
  brandLabel,
  detectPart,
  parseMeasure,
  matchStandard,
  standardBasisOf
};
