// 车辆特征驱动的 AI 实时技术检测：前后端共享纯常量与本地硬护栏。
// 注意：这里只定义硬边界（非拆件、禁施工、物理矛盾、数量与去重），不预设检测模板。
const { PRECHECK_CHECKLIST, VEHICLE_RING_ITEM_KEYS } = require('./precheck-checklist');

const VEHICLE_PRECHECK_SCHEMA_VERSION = 2;
const VEHICLE_PLAN_SOURCE = 'ai_vehicle';
// 免费加入正式清单的非拆件深度诊断项统一用该分组名标记，页面置底单独成组。
const VEHICLE_DEEP_GROUP_NAME = '深度诊断';
const VEHICLE_SESSION_KIND = 'vehicle_detection_session';
const VEHICLE_PROMPT_VERSION = 'vp-2026-12-30-1';

const MAX_VEHICLE_ITEMS = 24;
const MAX_CORE_ITEMS = 8;
const MAX_DEEP_SUGGESTIONS = 4;

// 进入第 3 页时的里程重跑阈值：相对变化达到 10% 才重跑（差一两公里不触发）。
const VEHICLE_RERUN_MILEAGE_RATIO = 0.1;

// 车主价值维度：安全、寿命/耐用、舒适性、保值/资产保护。不强求凑齐四类。
const VEHICLE_ANGLES = ['safety', 'life', 'comfort', 'value'];
const VEHICLE_ANGLE_LABELS = {
  safety: '安全',
  life: '寿命',
  comfort: '舒适',
  value: '保值'
};

const VEHICLE_GROUPS = [
  { key: 'engine_bay', name: '机舱检查' },
  { key: 'cabin', name: '车内与功能' },
  { key: 'road', name: '路试观察' },
  { key: 'lift', name: '举升底盘' }
];
const VEHICLE_GROUP_KEYS = VEHICLE_GROUPS.map((g) => g.key);
const VEHICLE_METHODS = ['visual', 'function', 'instrument', 'lift', 'road'];
const VEHICLE_METHOD_LABELS = {
  visual: '目视',
  function: '功能操作',
  instrument: '仪器检测',
  lift: '举升检查',
  road: '路试观察'
};

// 固定安全基线：每家店都必做的常规不拆件检查，代码写死、不受 AI 波动影响。
// AI 只在此之上按车况增补；生成后由 mergeBaselineIntoItems 合并，AI 不能删改基线。
const VEHICLE_BASELINE_ITEMS = [
  {
    key: 'vb_oil_level', name: '机油液位与品质', part: '机油尺', group: 'engine_bay', method: 'visual', angle: 'life', core: false,
    guideText: '冷车拔出机油尺擦净再插入，看液位在上下限之间及油色是否乳化发黑',
    purpose: '确认润滑不足或机油劣化', reason: '常规保养与发动机寿命基础项', excludeFuelTypes: ['bev']
  },
  {
    key: 'vb_coolant_level', name: '冷却液液位与冰点', part: '冷却液膨胀壶', group: 'engine_bay', method: 'visual', angle: 'life', core: false,
    guideText: '查看膨胀壶液位在上下刻线之间，观察颜色与有无油花、锈渍',
    purpose: '防止冷却液不足导致高温', reason: '冷却系统常规检查'
  },
  {
    key: 'vb_brake_fluid', name: '刹车油液位与状态', part: '刹车油壶', group: 'engine_bay', method: 'visual', angle: 'safety', core: true,
    guideText: '查看刹车油壶液位是否低于下限，观察油液颜色是否发黑浑浊',
    purpose: '排查制动液不足与劣化', reason: '制动安全基础项'
  },
  {
    key: 'vb_12v_battery', name: '电瓶电压与状态', part: '蓄电池', group: 'engine_bay', method: 'instrument', angle: 'life', core: false,
    guideText: '用万用表或电瓶检测仪读取静态与启动电压，查看桩头有无氧化物',
    purpose: '排查亏电与启动困难', reason: '低里程老车易因长期短途亏电'
  },
  {
    key: 'vb_filters', name: '空气滤芯与空调滤芯', part: '空气滤芯/空调滤芯', group: 'engine_bay', method: 'visual', angle: 'life', core: false,
    guideText: '检查空气滤芯与空调滤芯是否积尘堵塞、发霉异味',
    purpose: '保证进气与车内空气洁净', reason: '常规保养基础项', excludeFuelTypes: ['bev']
  },
  {
    key: 'vb_lights', name: '外部灯光（远近光/转向/刹车/倒车）与喇叭', part: '灯光与喇叭', group: 'cabin', method: 'function', angle: 'safety', core: true,
    guideText: '依次打开近远光、转向、刹车、倒车灯，按喇叭确认均正常',
    purpose: '排查灯光喇叭失效', reason: '灯光是行车安全与年检必备'
  },
  {
    key: 'vb_dtc', name: '诊断电脑故障码读取', part: '诊断接口OBD', group: 'cabin', method: 'instrument', angle: 'safety', core: true,
    guideText: '连接诊断仪读取全车故障码与冻结帧，记录当前与历史码',
    purpose: '排查隐藏电控故障', reason: '电控故障先读码再判断'
  },
  {
    key: 'vb_wiper', name: '雨刮与玻璃水', part: '雨刮片', group: 'cabin', method: 'visual', angle: 'life', core: false,
    guideText: '开启雨刮查看刮拭后是否留有水痕，检查玻璃水液位',
    purpose: '保证雨天视线清晰', reason: '雨天行车安全基础项'
  },
  {
    key: 'vb_tires', name: '轮胎磨损与胎压', part: '轮胎', group: 'lift', method: 'lift', angle: 'safety', core: false,
    guideText: '检查四轮胎压、胎纹深度、鼓包裂纹及内侧偏磨',
    purpose: '排查爆胎与偏磨隐患', reason: '轮胎是行车安全第一道底线'
  },
  {
    key: 'vb_brake_pads', name: '制动片与制动盘厚度', part: '制动片/制动盘', group: 'lift', method: 'lift', angle: 'safety', core: false,
    guideText: '举升后测厚制动片余量、查看制动盘沟槽与边缘台阶',
    purpose: '排除制动性能衰退', reason: '制动系统磨损核心项'
  },
  {
    key: 'vb_leaks', name: '底盘渗漏检查', part: '发动机/变速箱底部', group: 'lift', method: 'lift', angle: 'life', core: false,
    guideText: '举升查看发动机与变速箱油底壳、减震器、半轴有无油迹渗漏',
    purpose: '及时发现渗漏避免大修', reason: '老车油封渗漏高发'
  },
  {
    key: 'vb_suspension', name: '悬挂与球头胶套', part: '摆臂球头胶套', group: 'lift', method: 'lift', angle: 'life', core: false,
    guideText: '举升后看摆臂胶套、球头防尘套有无开裂松旷与漏脂',
    purpose: '排查底盘松散与异响', reason: '橡胶件随车龄老化'
  }
];

function baselineItemsForFuel(fuelType) {
  const fuel = normalizeFuelType(fuelType);
  return VEHICLE_BASELINE_ITEMS
    .filter((entry) => !(entry.excludeFuelTypes || []).includes(fuel))
    .map((entry) => ({
      key: entry.key,
      name: entry.name,
      part: entry.part,
      group: entry.group,
      groupName: groupNameOf(entry.group),
      method: entry.method,
      methodLabel: VEHICLE_METHOD_LABELS[entry.method],
      angle: entry.angle,
      angleLabel: VEHICLE_ANGLE_LABELS[entry.angle],
      guideText: entry.guideText,
      purpose: entry.purpose,
      reason: entry.reason,
      core: entry.core === true && entry.method !== 'lift',
      confidence: 'high',
      baseline: true
    }));
}

// 基线合并：基线排在前面且稳定 key；AI 若恰好生成同名项则沿用 AI 文案但归到基线 key；AI 其余项随后，总量与核心数封顶。
function mergeBaselineIntoItems(aiItems, fuelType) {
  const base = baselineItemsForFuel(fuelType);
  const ai = Array.isArray(aiItems) ? aiItems.slice() : [];
  const consumed = new Set();
  const head = base.map((b) => {
    const baseKey = dedupeNameKey(b.name);
    const idx = ai.findIndex((it, i) => !consumed.has(i) && dedupeNameKey(it && it.name) === baseKey);
    if (idx < 0) return b;
    consumed.add(idx);
    const aiItem = ai[idx];
    return Object.assign({}, aiItem, {
      key: b.key,
      baseline: true,
      core: b.core === true || (aiItem.core === true && aiItem.method !== 'lift')
    });
  });
  const rest = ai.filter((_, i) => !consumed.has(i));
  const all = head.concat(rest).slice(0, MAX_VEHICLE_ITEMS);
  let coreCount = 0;
  return all.map((it) => {
    const keep = it.core === true && it.method !== 'lift' && coreCount < MAX_CORE_ITEMS;
    if (keep) { coreCount += 1; return it; }
    return it.core === true ? Object.assign({}, it, { core: false }) : it;
  });
}

const FUEL_TYPE_OPTIONS = [
  { value: 'petrol', label: '汽油' },
  { value: 'diesel', label: '柴油' },
  { value: 'hev', label: '油混HEV(不插电)' },
  { value: 'phev', label: '插混/增程' },
  { value: 'bev', label: '纯电BEV' },
  { value: 'unknown', label: '暂不确定' }
];
const FUEL_TYPE_LABELS = {
  petrol: '汽油',
  diesel: '柴油',
  hev: '普通油混HEV（无外接充电口）',
  phev: '插混/增程（有外接充电口）',
  bev: '纯电BEV',
  unknown: '未确认'
};

// 只拦截明确的施工、换件与隐蔽拆检动作；不用裸「拆」字，避免误伤「不拆件观察」。
const FORBIDDEN_WORK_RE = /更换|换件|维修|修复|清洗|加装|改装|拆装|拆解|拆卸|拆检|拆下|拆开|视情况|按需更换|必要时更换|编程匹配/;
const INTERNAL_COMBUSTION_ONLY_RE = /机油|机滤|机油尺|火花塞|点火线圈|高压包|正时皮带|正时链条|正时系统|涡轮增压|涡轮管路|涡轮旁通|中冷器|三元催化|排气管|消声器|节气门|汽油泵|燃油泵|汽油滤|燃油滤清|喷油嘴|燃油喷射|进气歧管|气门室盖|凸轮轴|曲轴|气缸盖|气缸垫|活塞环|机油泵/;

function cleanText(value, max) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeFuelType(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  if (!raw) return 'unknown';
  const code = raw.toLowerCase().replace(/[\s_()-]/g, '');
  if (['petrol', 'gasoline', '汽油'].includes(code)) return 'petrol';
  if (['diesel', '柴油'].includes(code)) return 'diesel';
  if (['bev', 'ev', 'electric', '纯电bev', '纯电', '纯电动', '电动车'].includes(code)) return 'bev';
  if (['phev', 'erev', '插混', '插电混动', '增程', '增程式', '插混/增程'].includes(code)) return 'phev';
  if (['hev', 'hybrid', '油混hev(不插电)', '普通油混hev（无外接充电口）', '油混', '油电混合', '混动'].includes(code)) return 'hev';
  if (raw.includes('纯电') || raw.includes('纯电动') || code === 'bev') return 'bev';
  if (raw.includes('增程') || raw.includes('插电')) return 'phev';
  if (raw.includes('混动') || raw.includes('油电混合') || raw.includes('双擎') || raw.includes('轻混')) return 'hev';
  if (raw.includes('柴油')) return 'diesel';
  if (raw.includes('汽油')) return 'petrol';
  if (raw === 'unknown' || raw === '暂不确定' || raw === '未确认') return 'unknown';
  return 'unknown';
}

function fuelTypeLabel(code) {
  return FUEL_TYPE_LABELS[normalizeFuelType(code)] || FUEL_TYPE_LABELS.unknown;
}

function normalizeMileage(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  let num;
  if (text.includes('万')) {
    const m = Number((text.match(/[\d.]+/) || [])[0]);
    num = Number.isFinite(m) ? Math.round(m * 10000) : NaN;
  } else {
    const digits = text.replace(/[^0-9]/g, '');
    num = digits ? Number(digits) : NaN;
  }
  if (!Number.isFinite(num) || num <= 0 || num > 2000000) return null;
  return Math.round(num);
}

function normalizeVehicleFacts(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const fuelType = normalizeFuelType(source.fuelType);
  let specificFuelLabel = '';
  if (fuelType === 'phev') {
    const rawLabel = String(source.fuelTypeLabel || source.fuelType || '').trim();
    if (/增程/.test(rawLabel) && !/插混/.test(rawLabel)) specificFuelLabel = '增程式（有外接充电口）';
    if (/插混|插电/.test(rawLabel)) specificFuelLabel = '插电混动（有外接充电口）';
  }
  return {
    plate: cleanText(source.plate, 30),
    vin: cleanText(source.vin, 30).toUpperCase(),
    brand: cleanText(source.brand, 40),
    model: cleanText(source.model, 80),
    modelYear: cleanText(source.modelYear, 20),
    engineModel: cleanText(source.engineModel, 60),
    chassisCode: cleanText(source.chassisCode, 60),
    displacement: cleanText(source.displacement, 40),
    gearbox: cleanText(source.gearbox, 60),
    fuelType,
    fuelTypeLabel: specificFuelLabel || fuelTypeLabel(fuelType),
    mileage: normalizeMileage(source.mileage),
    fuelLevel: cleanText(source.fuelLevel, 40),
    demand: cleanText(source.demand, 300),
    symptomCondition: cleanText(source.symptomCondition, 200),
    ringFindings: Array.isArray(source.ringFindings)
      ? source.ringFindings.map((s) => cleanText(s, 80)).filter(Boolean).slice(0, 8).join('；').slice(0, 400)
      : cleanText(source.ringFindings, 400)
  };
}

// 生成重跑快照：只保留第 3 页规则明确关注的字段。
function buildVehicleRerunSnapshot(input = {}) {
  const f = normalizeVehicleFacts(input);
  const carFields = [f.brand, f.model, f.modelYear, f.engineModel, f.gearbox, f.displacement, f.chassisCode, f.vin]
    .map((v) => String(v || '').trim().toLowerCase())
    .join('|');
  return {
    car: carFields,
    fuelType: f.fuelType,
    demand: String(f.demand || '').trim(),
    mileage: f.mileage,
    ringAbnormal: f.ringFindings || ''
  };
}

// 进入第 3 页时判断是否需要重跑 AI。输入打字过程绝不在前端自动调用本函数触发请求。
// 返回 { rerun: boolean, reason: string }
function shouldRerunVehicleDetection(prevSnapshot, nextInput, hasUsableResult = true) {
  if (!prevSnapshot || !hasUsableResult) return { rerun: true, reason: 'first' };
  const next = buildVehicleRerunSnapshot(nextInput || {});
  if (!prevSnapshot.car || prevSnapshot.car !== next.car) return { rerun: true, reason: 'car_model' };
  if (prevSnapshot.fuelType !== next.fuelType) return { rerun: true, reason: 'fuel_type' };
  if (String(prevSnapshot.demand || '') !== String(next.demand || '')) return { rerun: true, reason: 'demand' };
  if (prevSnapshot.ringAbnormal !== next.ringAbnormal) return { rerun: true, reason: 'ring_abnormal' };
  const mOld = prevSnapshot.mileage === null || prevSnapshot.mileage === undefined ? null : Number(prevSnapshot.mileage);
  const mNew = next.mileage === null || next.mileage === undefined ? null : Number(next.mileage);
  if (mOld !== mNew) {
    if (mOld === null || mNew === null || mOld <= 0) return { rerun: true, reason: 'mileage' };
    if (Math.abs(mNew - mOld) / Math.max(mOld, 1) >= VEHICLE_RERUN_MILEAGE_RATIO - 1e-9) {
      return { rerun: true, reason: 'mileage' };
    }
  }
  return { rerun: false, reason: '' };
}

function ringChecklistItems() {
  const rows = [];
  PRECHECK_CHECKLIST.forEach((group) => {
    VEHICLE_RING_ITEM_KEYS.forEach((key) => {
      const entry = group.items.find((item) => item.key === key);
      if (entry) rows.push({ ...entry, group: group.group, groupName: group.groupName });
    });
  });
  // 按常量键声明的顺序稳定返回，组展示顺序由页面物理分组决定。
  return VEHICLE_RING_ITEM_KEYS.map((key) => rows.find((r) => r.key === key)).filter(Boolean);
}

function groupByKey(key) {
  return VEHICLE_GROUPS.find((g) => g.key === key) || null;
}

function groupNameOf(key) {
  const group = groupByKey(key);
  return group ? group.name : VEHICLE_GROUPS[1].name;
}

function hashString(input) {
  const text = String(input || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return part1 + part2;
}

function dedupeNameKey(name) {
  return cleanText(name, 60)
    .toLowerCase()
    .replace(/[\s·，,。：:；;（）()\[\]【】\/、_-]+/g, '')
    .replace(/(外观|状态|工作|使用|功能)?检查$/, '');
}

function dedupeKeysOf(item) {
  const keys = [`n:${dedupeNameKey(item.name)}`];
  if (item.catalogKey) keys.push(`c:${item.catalogKey}`);
  return keys;
}

function catalogLookup() {
  const byKey = new Map();
  const names = new Set();
  PRECHECK_CHECKLIST.forEach((group) => {
    group.items.forEach((entry) => {
      if (!VEHICLE_RING_ITEM_KEYS.includes(entry.key)) byKey.set(entry.key, entry);
      names.add(entry.name);
    });
  });
  return { byKey, names };
}

function isEnergyImpossible(item, fuelType) {
  const normalizedFuel = normalizeFuelType(fuelType);
  const text = `${item.name} ${item.part || ''}`;
  if (normalizedFuel === 'bev' && INTERNAL_COMBUSTION_ONLY_RE.test(text)) return true;
  if (normalizedFuel === 'hev' && /充电口|充电枪|慢充口|快充口|外接充电/.test(text)) return true;
  return false;
}

// 单个候选项本地硬护栏。返回 { item } 或 { dropReason }。
function sanitizeVehicleItem(raw, context = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const methodRaw = cleanText(source.method, 20).toLowerCase();
  if (methodRaw === 'teardown') return { dropReason: 'teardown_not_allowed' };
  const method = VEHICLE_METHODS.includes(methodRaw) ? methodRaw : '';
  if (!method) return { dropReason: 'method_not_allowed' };

  const name = cleanText(source.name, 50);
  const part = cleanText(source.part || source.bodyPart || '', 60) || name;
  const guideText = cleanText(source.guideText || source.methodText || '', 240);
  const purpose = cleanText(source.purpose || source.target || '', 200);
  const reason = cleanText(source.reason || source.whyThisCar || '', 120) || purpose;
  if (name.length < 2) return { dropReason: 'name_missing' };
  if (part.length < 2 || !guideText || !purpose) return { dropReason: 'detail_incomplete' };
  if (FORBIDDEN_WORK_RE.test(name) || /拆解|拆卸|拆下|拆开|拆检/.test(guideText)) {
    return { dropReason: 'work_or_teardown_action' };
  }

  let group = cleanText(source.group, 30);
  if (method === 'road' || group === 'road') group = 'road';
  else if (method === 'lift' || group === 'lift') group = 'lift';
  if (!VEHICLE_GROUP_KEYS.includes(group)) group = 'cabin';

  const effectiveMethod = group === 'road' ? 'road' : (group === 'lift' ? 'lift' : method);
  const candidate = {
    key: '',
    catalogKey: cleanText(source.catalogKey, 60),
    name,
    part,
    group,
    groupName: groupNameOf(group),
    method: effectiveMethod,
    methodLabel: VEHICLE_METHOD_LABELS[effectiveMethod],
    guideText,
    purpose,
    reason,
    core: source.core === true,
    confidence: ['high', 'medium', 'low'].includes(source.confidence) ? source.confidence : 'medium',
    angle: VEHICLE_ANGLES.includes(source.angle) ? source.angle : 'safety',
    angleLabel: VEHICLE_ANGLE_LABELS[VEHICLE_ANGLES.includes(source.angle) ? source.angle : 'safety'],
    baseline: source.baseline === true,
    symptomOnly: group === 'road' || source.symptomOnly === true
  };
  const { byKey } = catalogLookup();
  if (!byKey.has(candidate.catalogKey)) candidate.catalogKey = '';

  if (isEnergyImpossible(candidate, context.fuelType)) return { dropReason: 'vehicle_energy_mismatch' };

  const excludeKey = cleanText(context.excludeKey, 40);
  const itemKeySeed = `${dedupeNameKey(candidate.name)}|${cleanText(candidate.part, 30).toLowerCase()}`;
  // 固定基线沿用 vb_ 稳定 key（采用/落库后靠 key 识别标准项），AI 增补仍按内容哈希生成 vp_ key。
  const sourceKey = cleanText(source.key, 40);
  candidate.key = excludeKey || (candidate.baseline && /^vb_/.test(sourceKey) ? sourceKey : `vp_${hashString(itemKeySeed)}`);
  return { item: candidate };
}

function finalizeGuardrail(candidates, dropped, context = {}) {
  const seenKeys = new Set();
  const result = [];
  const keptDropped = Array.isArray(dropped) ? dropped.slice(0, 40) : [];
  let coreCount = 0;

  for (const entry of candidates || []) {
    if (result.length >= MAX_VEHICLE_ITEMS) {
      keptDropped.push({ name: entry.name, reason: '超过单车上限' });
      continue;
    }
    const keys = dedupeKeysOf(entry);
    if (keys.some((k) => seenKeys.has(k))) {
      keptDropped.push({ name: entry.name, reason: '同部位或同名重复' });
      continue;
    }
    const core = entry.core === true && entry.method !== 'lift' && coreCount < MAX_CORE_ITEMS;
    if (core) coreCount += 1;
    keys.forEach((k) => seenKeys.add(k));
    result.push({ ...entry, core });
  }
  return { items: result, dropped: keptDropped.slice(0, 40) };
}

// 对整批模型输出跑本地硬护栏；existingNames 仅含环车固定项及明确不允许重复的已有项。
function guardVehicleItems(rawItems, context = {}) {
  const dropped = [];
  const valid = [];
  const existingNameKeys = new Set((context.existingNames || []).map(dedupeNameKey).filter(Boolean));
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const checked = sanitizeVehicleItem(raw, context);
    if (checked.dropReason) {
      dropped.push({ name: cleanText(raw && raw.name, 50), reason: checked.dropReason });
      continue;
    }
    const key = dedupeNameKey(checked.item.name);
    if (existingNameKeys.has(key)) {
      dropped.push({ name: checked.item.name, reason: '已在环车留证或当前清单中' });
      continue;
    }
    valid.push(checked.item);
  }
  const finalized = finalizeGuardrail(valid, dropped, context);
  return {
    items: finalized.items,
    dropped: finalized.dropped,
    roadTestSuggested: valid.some((item) => item.group === 'road' || item.method === 'road')
  };
}

// 非拆件深度诊断建议（内窥镜、缸压、油压等较耗时/需设备项）：同样禁拆件、禁施工词、过滤能源矛盾。
function guardDeepSuggestions(rawList, context = {}) {
  const existingKeys = new Set((context.existingNames || []).map(dedupeNameKey).filter(Boolean));
  const result = [];
  const dropped = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (result.length >= MAX_DEEP_SUGGESTIONS) break;
    if (!raw || typeof raw !== 'object') continue;
    const checked = sanitizeVehicleItem({
      name: raw.name,
      part: raw.part || raw.name,
      method: raw.method || 'instrument',
      guideText: raw.guideText || raw.methodText,
      purpose: raw.purpose || raw.reason || raw.guideText,
      reason: raw.purpose || '',
      core: false
    }, { fuelType: context.fuelType });
    if (checked.dropReason) {
      dropped.push({ name: cleanText(raw.name, 50), reason: checked.dropReason });
      continue;
    }
    const dk = dedupeNameKey(checked.item.name);
    if (existingKeys.has(dk)) {
      dropped.push({ name: checked.item.name, reason: '已在本车检查列表中' });
      continue;
    }
    existingKeys.add(dk);
    result.push({
      key: checked.item.key,
      name: checked.item.name,
      part: checked.item.part,
      method: checked.item.method,
      methodLabel: checked.item.methodLabel,
      guideText: checked.item.guideText,
      purpose: checked.item.purpose,
      estimatedTime: cleanText(raw.estimatedTime, 30)
    });
  }
  return { items: result, dropped };
}

// 交叉复核合并：复核只能 keep / drop / revise，绝不新增项；revise 仅改文字并重新过护栏。
function applyReviewVerdicts(candidates, reviewRaw, context = {}) {
  const rawList = Array.isArray(reviewRaw)
    ? reviewRaw
    : (reviewRaw && Array.isArray(reviewRaw.verdicts) ? reviewRaw.verdicts : []);
  const byIndex = new Map();
  rawList.forEach((entry) => {
    const index = Number(entry && entry.index);
    if (!Number.isInteger(index) || index < 0 || index >= candidates.length || byIndex.has(index)) return;
    byIndex.set(index, entry);
  });

  const kept = [];
  const reviewDropped = [];
  candidates.forEach((candidate, index) => {
    const verdict = byIndex.get(index);
    if (!verdict) {
      kept.push(candidate);
      return;
    }
    const decision = cleanText(verdict.decision, 10).toLowerCase();
    if (decision === 'drop') {
      reviewDropped.push({
        name: candidate.name,
        part: candidate.part,
        reasonCode: cleanText(verdict.reasonCode, 40),
        reason: cleanText(verdict.reason, 60) || '交叉复核不建议'
      });
      return;
    }
    if (decision === 'revise' && verdict.patch && typeof verdict.patch === 'object') {
      const patch = verdict.patch;
      // 复核不能修改 group/method/core；合并后走同一硬护栏，名称改动也沿用原稳定 key。
      const merged = {
        ...candidate,
        name: patch.name !== undefined ? patch.name : candidate.name,
        part: patch.part !== undefined ? patch.part : candidate.part,
        guideText: patch.guideText !== undefined ? patch.guideText : candidate.guideText,
        purpose: patch.purpose !== undefined ? patch.purpose : candidate.purpose
      };
      const sanitized = sanitizeVehicleItem(merged, { ...context, excludeKey: candidate.key });
      if (sanitized.dropReason || !sanitized.item) {
        reviewDropped.push({ name: candidate.name, part: candidate.part, reasonCode: 'invalid_revision', reason: '复核修订后未通过安全边界' });
        return;
      }
      // 避免把已通过初检的其他项改重名：保持原候选槽位后再统一 finalize 去重。
      kept.push(sanitized.item);
      return;
    }
    kept.push(candidate);
  });

  const finalized = finalizeGuardrail(kept, [], context);
  return {
    items: finalized.items,
    reviewDropped: reviewDropped.slice(0, 40),
    droppedAfterReview: finalized.dropped
  };
}

// 里程表、油量/电量表照片判定：两张分别上传或一张 dashboard 同显照均可。
function photoHasEvidencePhoto(photo) {
  return !!(photo && photo.url && !photo.uploading && !photo.uploadError && (photo.stage || 'intake') === 'intake' && !photo.localOnly);
}

function missingIntakeEvidencePhotos(photos = []) {
  const list = (Array.isArray(photos) ? photos : []).filter(photoHasEvidencePhoto);
  const hasOdometer = list.some((p) => ['odometer', 'dashboard'].includes(p.evidenceKind));
  const hasFuel = list.some((p) => ['fuel_level', 'dashboard'].includes(p.evidenceKind));
  const missing = [];
  if (!hasOdometer) missing.push({ kind: 'odometer', label: '里程表照片' });
  if (!hasFuel) missing.push({ kind: 'fuel_level', label: '油量/电量表照片' });
  return missing;
}

module.exports = {
  VEHICLE_PRECHECK_SCHEMA_VERSION,
  VEHICLE_PLAN_SOURCE,
  VEHICLE_DEEP_GROUP_NAME,
  VEHICLE_SESSION_KIND,
  VEHICLE_PROMPT_VERSION,
  MAX_VEHICLE_ITEMS,
  MAX_CORE_ITEMS,
  MAX_DEEP_SUGGESTIONS,
  VEHICLE_RERUN_MILEAGE_RATIO,
  VEHICLE_ANGLES,
  VEHICLE_ANGLE_LABELS,
  VEHICLE_GROUPS,
  VEHICLE_GROUP_KEYS,
  VEHICLE_METHODS,
  VEHICLE_METHOD_LABELS,
  VEHICLE_BASELINE_ITEMS,
  baselineItemsForFuel,
  mergeBaselineIntoItems,
  FUEL_TYPE_OPTIONS,
  FUEL_TYPE_LABELS,
  VEHICLE_RING_ITEM_KEYS,
  normalizeFuelType,
  fuelTypeLabel,
  normalizeVehicleFacts,
  buildVehicleRerunSnapshot,
  shouldRerunVehicleDetection,
  ringChecklistItems,
  groupByKey,
  groupNameOf,
  hashString,
  dedupeNameKey,
  sanitizeVehicleItem,
  guardVehicleItems,
  guardDeepSuggestions,
  applyReviewVerdicts,
  missingIntakeEvidencePhotos
};
