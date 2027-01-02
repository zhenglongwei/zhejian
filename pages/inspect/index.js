const api = require('../../services/api');
const storage = require('../../utils/storage');
const tempFiles = require('../../utils/temp-files');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { HANDLING_META, handlingOptions, handlingLabel, actionOptions, actionLabel } = require('../../constants/precheck-report');
const { matchStandard, isStandardLevel } = require('../../constants/detection-standards');
const { checkMethodLabel } = require('../../constants/precheck-plan');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');
const { inspectDraftKey } = require('../../utils/intake-draft');
const { itemPendingRef, fromServerPending, mergePhotos } = require('../../utils/pending-photos');
const { vehicleFieldsOf, nonEmptyFields, sameAgentFields, joinLines } = require('../../utils/agent-scene');
const {
  VEHICLE_PRECHECK_SCHEMA_VERSION,
  VEHICLE_PLAN_SOURCE,
  VEHICLE_DEEP_GROUP_NAME,
  VEHICLE_GROUPS,
  VEHICLE_METHOD_LABELS,
  FUEL_TYPE_OPTIONS,
  fuelTypeLabel,
  normalizeFuelType,
  ringChecklistItems,
  missingIntakeEvidencePhotos,
  buildVehicleRerunSnapshot,
  shouldRerunVehicleDetection
} = require('../../constants/vehicle-precheck');

// 里程展示统一带一个单位：已有 km/公里 或多打了重复单位时只保留一个 “ km”。
function formatMileageText(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const base = /km|公里/i.test(text)
    ? text.replace(/\s*(?:km|公里)(?:\s*(?:km|公里))*\s*$/i, '').trim()
    : text;
  return base ? `${base} km` : text;
}

function isDeepPlanItem(saved) {
  return !!(saved && (saved.planDeep === true || saved.isVehicleDeep === true || saved.groupName === VEHICLE_DEEP_GROUP_NAME));
}

// 深度诊断项置底单独成组：仅在实际存在深度项时加入检查清单。
function makeVehicleDeepGroup() {
  return {
    group: 'deep',
    groupName: VEHICLE_DEEP_GROUP_NAME,
    code: '深',
    step: 3,
    liftRequired: false,
    collapsed: false,
    visibleCount: 0,
    summary: '',
    workspace: 'vehicle',
    workspaceHidden: true,
    isVehicleGroup: true,
    isDeepGroup: true,
    items: []
  };
}

function vehicleGroupKeyOfPlan(item) {
  if (isDeepPlanItem(item)) return 'deep';
  const byName = VEHICLE_GROUPS.find((g) => g.name === item.groupName);
  if (byName) return byName.key;
  if (item.planMethod === 'road' || item.method === 'road') return 'road';
  if (item.planMethod === 'lift' || item.method === 'lift') return 'lift';
  return item.group === 'engine_bay' || item.group === 'cabin' ? item.group : 'cabin';
}

function makeVehiclePlanItemView(saved, liftDone, readOnly, recordsLocked, seq) {
  const method = saved.planMethod || saved.method || 'visual';
  const deep = isDeepPlanItem(saved);
  const groupKey = deep ? 'deep' : vehicleGroupKeyOfPlan({ ...saved, planMethod: method });
  const group = deep ? { key: 'deep', name: VEHICLE_DEEP_GROUP_NAME } : (VEHICLE_GROUPS.find((g) => g.key === groupKey) || VEHICLE_GROUPS[1]);
  const checklistKey = saved.checklistKey || saved.key || '';
  const required = saved.planRequired !== undefined ? !!saved.planRequired : (saved.core !== undefined ? !!saved.core : false);
  const entry = {
    key: checklistKey,
    quick: required ? 'required' : 'optional',
    full: required ? 'required' : 'optional',
    safety: false,
    bodyPartExample: saved.part || saved.bodyPart || ''
  };
  const view = makeItemView({
    key: 'c_' + (checklistKey || `new_${Date.now()}_${seq}`),
    name: saved.name,
    groupName: group.name,
    entry,
    saved: Object.assign({}, saved, { bodyPart: saved.bodyPart || '' }),
    seq: seq || '',
    liftRequired: method === 'lift',
    liftDone,
    roadItem: false,
    symptomOnly: method === 'road',
    v2Item: true,
    locked: readOnly || (recordsLocked && !!(saved.state || (saved.result && saved.result !== 'unchecked')))
  });
  view.checklistKey = checklistKey;
  view.vehiclePlanItem = true;
  // 落库只存 checklistKey，重载后靠 vb_ 前缀识别固定基线标准项。
  view.isBaseline = saved.baseline === true || /^vb_/.test(String(checklistKey));
  view.planSource = VEHICLE_PLAN_SOURCE;
  view.planRequired = required;
  view.planMethod = method;
  view.vehicleGuide = saved.planGuide || saved.guideText || '';
  view.vehicleReason = saved.planReason || saved.reason || saved.purpose || '';
  view.vehiclePart = saved.part || '';
  view.methodLabel = VEHICLE_METHOD_LABELS[method] || '目视';
  view.planGroup = groupKey;
  view.isVehicleDeep = deep;
  view.bodyPartPlaceholder = view.vehiclePart ? '如：' + view.vehiclePart : view.bodyPartPlaceholder;
  // 「怎么查 / 依据」默认收起，点名称展开（传进的 saved 可带上次展开态）。
  view.guideExpanded = !!saved.guideExpanded;
  return view;
}

// 店员在正式清单删掉的项名（排除名单）：规范化去重，重新分析时不再加回。
function normalizeVehicleExcludedNames(list) {
  const seen = new Set();
  const out = [];
  (Array.isArray(list) ? list : []).forEach((raw) => {
    const name = String(raw === undefined || raw === null ? '' : raw).trim().slice(0, 60);
    const key = name.toLowerCase();
    if (!name || !key || seen.has(key)) return;
    seen.add(key);
    out.push(name);
  });
  return out.slice(0, 60);
}

// 分组内序号必须连续：后追加的深度诊断项按 planGroup 落进各自分组，不能再沿用全局下标出现跳号。
function renumberVehicleGroupItems(groups) {
  (groups || []).forEach((g) => {
    (g.items || []).forEach((item, i) => {
      item.seq = String(i + 1).padStart(2, '0');
    });
  });
}

function buildV2Checklist(savedItems, liftDone, readOnly, recordsLocked) {
  const ringDefs = ringChecklistItems();
  const ringNames = new Set(ringDefs.map((entry) => entry.name));
  const ringKeys = new Set(ringDefs.map((entry) => entry.key));
  // 第 2 页环检：单一「环检留证」分组，不再按原字典拆成环车/舱内两块。
  const ringGroup = {
    group: 'ring_evidence',
    groupName: '环检留证',
    code: '环',
    step: 2,
    liftRequired: false,
    collapsed: false,
    visibleCount: 0,
    summary: '',
    workspace: 'intake',
    workspaceHidden: true,
    isRingGroup: true,
    items: ringDefs.map((entry, index) => {
      const entryRequired = Object.assign({}, entry, { quick: 'required', full: 'required' });
      const saved = (savedItems || []).find((it) => (it.checklistKey && it.checklistKey === entry.key) || it.name === entry.name) || null;
      const item = makeItemView({
        key: 'c_' + entry.key,
        name: entry.name,
        groupName: '环检留证',
        entry: entryRequired,
        saved,
        seq: String(index + 1).padStart(2, '0'),
        liftRequired: false,
        liftDone,
        roadItem: false,
        v2Item: true,
        locked: readOnly || (recordsLocked && !!(saved && (saved.state || (saved.result && saved.result !== 'unchecked'))))
      });
      item.vehicleRing = true;
      item.planGroup = entry.group;
      item.groupName = '环检留证';
      return item;
    })
  };

  const vehicleGroups = VEHICLE_GROUPS.map((g, index) => ({
    group: g.key,
    groupName: g.name,
    code: 'V' + (index + 1),
    step: 3,
    liftRequired: g.key === 'lift',
    collapsed: false,
    visibleCount: 0,
    summary: '',
    workspace: 'vehicle',
    workspaceHidden: true,
    isVehicleGroup: true,
    items: []
  }));
  const deepGroup = makeVehicleDeepGroup();
  const aiSaved = (savedItems || []).filter((item) =>
    item.planSource === VEHICLE_PLAN_SOURCE && !ringNames.has(String(item.name || '').trim())
  );
  aiSaved.forEach((saved) => {
    const item = makeVehiclePlanItemView(saved, liftDone, readOnly, recordsLocked, '');
    const target = item.planGroup === 'deep'
      ? deepGroup
      : (vehicleGroups.find((g) => g.group === item.planGroup) || vehicleGroups[1]);
    target.items.push(item);
  });
  if (deepGroup.items.length) {
    deepGroup.liftRequired = deepGroup.items.some((item) => item.liftRequired);
    vehicleGroups.push(deepGroup);
  }
  renumberVehicleGroupItems(vehicleGroups);

  const extras = (savedItems || [])
    .filter((item) => item.planSource !== VEHICLE_PLAN_SOURCE
      && !ringNames.has(String(item.name || '').trim())
      && !(item.checklistKey && ringKeys.has(item.checklistKey)))
    .map((item, index) => {
      const view = makeItemView({
        key: item.id ? 'k_' + item.id : 'new_' + Date.now() + '_' + index,
        name: item.name,
        groupName: item.groupName || '其他发现',
        entry: null,
        saved: item,
        seq: '+' + String(index + 1).padStart(2, '0'),
        v2Item: true,
        locked: readOnly || (recordsLocked && !!(item.state || (item.result && item.result !== 'unchecked')))
      });
      view.workspace = 'vehicle';
      view.step = 3;
      return view;
    });
  return { checklist: [ringGroup].concat(vehicleGroups), extras };
}

function decorateVehicleSession(session) {
  if (!session) return null;
  const fallbackAngleLabels = { safety: '安全', life: '寿命', comfort: '舒适', value: '保值' };
  return Object.assign({}, session, {
    mode: session.mode === 'maintenance' ? 'maintenance' : 'fault',
    analysis: session.analysis || '',
    deepSuggestions: Array.isArray(session.deepSuggestions) ? session.deepSuggestions : [],
    items: (session.items || []).map((item) => Object.assign({}, item, {
      angleLabel: item.angleLabel || fallbackAngleLabels[item.angle] || '安全',
      selected: item.selected !== undefined ? !!item.selected : true,
      methodLabel: item.methodLabel || VEHICLE_METHOD_LABELS[item.method] || '目视',
      baseline: item.baseline === true || /^vb_/.test(String(item.key || ''))
    }))
  });
}

const INSPECT_DRAFT_VERSION = 1;
// AI 一次最多综合这么多张现场照片，避免请求体过大。
const MAX_AI_PHOTOS = 12;
function draftSignatureOf(draft) {
  return JSON.stringify({
    items: draft.items, intake: draft.intake, fuelLevel: draft.fuelLevel, fuelType: draft.fuelType || '',
    belongings: draft.belongings, symptomCondition: draft.symptomCondition,
    precheckMode: draft.precheckMode, liftDone: draft.liftDone,
    pendingPhotos: draft.pendingPhotos, draftPhotos: draft.draftPhotos
  });
}

// 检查结果四态：未检查为默认（result 为空串）
const RESULTS = [
  { key: 'normal', label: '正常', short: '正常', icon: '✓' },
  { key: 'abnormal', label: '异常', short: '异常', icon: '!' },
  { key: 'unchecked', label: '未检查', short: '未检', icon: '○' },
  { key: 'na', label: '不适用', short: '不适用', icon: '—' }
];

// v2 按日本点检整备记录簿三句话：正常 / 异常 / 本车无此装置（不再提供「未检」按钮）。
const V2_RESULTS = [
  { key: 'normal', label: '正常', short: '正常', icon: '✓' },
  { key: 'abnormal', label: '异常', short: '异常', icon: '!' },
  { key: 'na', label: '本车无此装置', short: '本车无此装置', icon: '—' }
];

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'abnormal', label: '异常' },
  { key: 'unchecked', label: '未检' },
  { key: 'required', label: '待必检' }
];

// 结论不一致时给店员看的说法：页面已有结论与 AI 新结论各写一行。
const RESULT_TEXT = { normal: '正常', abnormal: '异常', unchecked: '未检查', na: '不适用' };

// 本地标准规则表实时匹配：填了实测值时显示判定依据，不调模型、不联网。
function standardHintOf(item, brand) {
  if (!item || !item.v2Item) return '';
  const match = matchStandard({
    brand: brand || '',
    name: item.name || '',
    bodyPart: item.bodyPart || '',
    note: item.note || '',
    value: item.measure || ''
  });
  if (match && isStandardLevel(match.level)) {
    return match.levelLabel + (match.thresholdText ? ' · ' + match.thresholdText : '');
  }
  return '';
}

// 冲突说明要写清新结论的来源：照片识别、车架号解析，还是店员在对话框里说的。
const FIELD_ORIGIN = {
  'intake.plate': 'photo',
  'intake.vin': 'photo',
  'intake.ownerName': 'photo',
  'intake.mileage': 'photo',
  fuelLevel: 'photo',
  'intake.brand': 'vin',
  'intake.model': 'vin',
  'intake.modelYear': 'vin',
  'intake.engineModel': 'vin',
  'intake.chassisCode': 'vin',
  'intake.displacement': 'vin',
  'intake.gearbox': 'vin',
  'intake.demand': 'text',
  symptomCondition: 'text'
};

const GROUP_CODES = ['A', 'B', 'C', 'D'];
// 检查分组物理顺序：车外环检 → 舱内/机舱 → 路试 → 举升底盘。
// 路试组默认常驻显示（位于举升之前），默认为选检；AI 判定本次需要路试时整组升级为必检。
const PHYSICAL_GROUP_ORDER = ['exterior', 'cabin', 'road', 'lift'];

// 撤回时告诉店员撤回了哪几项：接车信息用中文名，不用字段路径。
const UNDO_FIELD_LABELS = {
  'intake.plate': '车牌',
  'intake.vin': '车架号',
  'intake.ownerName': '车主姓名',
  'intake.ownerPhone': '联系电话',
  'intake.mileage': '进店里程',
  'intake.brand': '品牌',
  'intake.model': '车型',
  'intake.modelYear': '年款',
  'intake.engineModel': '发动机型号',
  'intake.chassisCode': '底盘代号',
  'intake.displacement': '排量',
  'intake.gearbox': '变速箱',
  'intake.demand': '车主诉求',
  fuelLevel: '进店油量',
  symptomCondition: '故障现象',
  belongings: '随车物品'
};

// AI 依据症状给出的检测项落在同一份清单的这个分组里。
const SYMPTOM_GROUP_NAME = '症状检测';
const DIAGNOSIS_ACTION_LABELS = {
  road_test: '路试确认',
  instrument: '上仪器检测 · 不拆件',
  disassembly: '拆检 · 需车主授权',
  repair: '修复方向',
  recheck: '补充工况复测'
};

// 对话框场景：把接车字段映射成店员看得懂的焦点名，以及页面上的高亮锚点。
const AGENT_FIELD_LABELS = {
  'intake.plate': '车牌',
  'intake.vin': '车架号',
  'intake.brand': '品牌',
  'intake.model': '车型',
  'intake.modelYear': '年款',
  'intake.engineModel': '发动机型号',
  'intake.chassisCode': '底盘代号',
  'intake.displacement': '排量',
  'intake.gearbox': '变速箱',
  'intake.mileage': '进店里程',
  'intake.demand': '车主诉求',
  'intake.ownerName': '车主姓名',
  'intake.ownerPhone': '联系电话',
  fuelLevel: '油量/电量',
  symptomCondition: '故障出现时间与条件',
  belongings: '随车物品'
};

// 这几个接车信息随预检记录一起锁定（报价发出后），不是随接车单锁定。
const RECORDS_FIELD_PATHS = ['fuelLevel', 'symptomCondition', 'belongings'];

// 自动编排节奏：停止输入 3 秒后才编排，两次自动编排至少间隔 30 秒，诉求太短不编排。
const AUTO_PLAN_DEBOUNCE_MS = 3000;
const AUTO_PLAN_MIN_DEMAND = 4;
// 本地草稿与对话场景按停手后一次写入，避免每敲一键都往视图层推整页数据、同步写一大块缓存。
const DRAFT_PERSIST_DEBOUNCE_MS = 800;
const AGENT_SCENE_THROTTLE_MS = 400;

// 默认折叠的车辆扩展字段（选填，简单业务用不上）
const VEHICLE_MORE_FIELDS = ['intake.displacement', 'intake.engineModel', 'intake.chassisCode', 'intake.gearbox'];

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_YEAR_CODES = 'ABCDEFGHJKLMNPRSTVWXY123456789';
const VIN_TRANSLITERATION = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9
};
const VIN_CHECK_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

function isValidVin(value) {
  const vin = normalizeVin(value);
  return VIN_RE.test(vin) && VIN_YEAR_CODES.includes(vin[9]);
}

// 校验位按 GB 16735 附录 A：各字符权值乘积求和对 11 取余，余数 10 记为 X。
function hasValidVinCheckDigit(value) {
  const vin = normalizeVin(value);
  if (!VIN_RE.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const char = vin[i];
    const digit = char >= '0' && char <= '9' ? Number(char) : VIN_TRANSLITERATION[char];
    sum += (digit || 0) * VIN_CHECK_WEIGHTS[i];
  }
  const remainder = sum % 11;
  return (remainder === 10 ? 'X' : String(remainder)) === vin[8];
}

function normalizeVin(value) {
  return String(value || '').toUpperCase().replace(/[\s-]/g, '');
}

function formatRecognizedPlate(value) {
  const plate = String(value || '').trim().toUpperCase().replace(/[\s·.]/g, '');
  const match = plate.match(/^([\u4e00-\u9fa5][A-Z])([A-Z0-9]{5,6})$/);
  return match ? match[1] + '·' + match[2] : plate;
}

function inspectionPhotoView(photo, recordsLocked, readOnly) {
  const hasCaption = !!(photo.caption && photo.caption !== '待配文');
  return Object.assign({}, photo, {
    caption: photo.caption === '待配文' ? '' : photo.caption,
    hasCaption,
    captionSource: photo.captionSource || '',
    previewUrl: photo.previewUrl || photo.url,
    uploading: false,
    uploadError: false,
    locked: !photo.isNew && (readOnly || (recordsLocked && (photo.captionStatus === 'confirmed' || (!photo.captionStatus && hasCaption))))
  });
}

// AI 写入后刷新页面数据时：服务端照片（含 AI 刚绑定的检查项照片）为准并更新绑定关系，
// 同时保留页面里尚未上传完成的本地照片，避免刷新把正在上传的照片丢掉。
function mergeServerAndLocalPhotos(serverPhotos, localPhotos) {
  const result = Array.isArray(serverPhotos) ? serverPhotos.slice() : [];
  const seenIds = new Set();
  const seenUrls = new Set();
  result.forEach((photo) => {
    if (!photo) return;
    const id = photo.photoId || photo.id;
    if (id) seenIds.add(id);
    if (photo.url) seenUrls.add(photo.url);
  });
  (Array.isArray(localPhotos) ? localPhotos : []).forEach((photo) => {
    if (!photo) return;
    const id = photo.photoId || photo.id;
    if (id && seenIds.has(id)) return;
    if (photo.url && seenUrls.has(photo.url)) return;
    result.push(photo);
    if (id) seenIds.add(id);
    if (photo.url) seenUrls.add(photo.url);
  });
  return result;
}

function publicPhoto(photo) {
  const payload = {
    url: photo.url,
    caption: photo.caption || '',
    captionSource: photo.captionSource || '',
    stage: photo.stage || 'inspect',
    itemKey: photo.itemKey || '',
    bodyPart: photo.bodyPart || '',
    evidenceKind: photo.evidenceKind || ''
  };
  const id = photo.photoId || (!photo.isNew ? photo.id : '');
  return id ? Object.assign({ id }, payload) : payload;
}

// 清单项视图：saved 为服务端已存数据，entry 为清单定义（自由发现项为 null）
function makeItemView(options) {
  const saved = options.saved || {};
  const entry = options.entry || null;
  // 已取消「车辆已举升」开关与举升锁定：所有检查项（含预检底盘、深度诊断/拆检）直接按实际检查结果记录。
  const liftBlocked = false;
  const savedHandling = saved.handling
    || (saved.state === 'fix' ? 'now' : (saved.state === 'watch' ? 'suggest' : ''));
  let result = saved.result
    || (['fix', 'watch'].includes(saved.state) ? 'abnormal' : (saved.state === 'ok' ? 'normal' : ''));
  let handling = savedHandling;
  const autoUnchecked = false;
  return {
    key: options.key,
    id: saved.id || '',
    name: options.name,
    groupName: options.groupName,
    checklistKey: entry ? entry.key : '',
    result,
    // 正常/本车无此装置收起成一行，点结果徽标才展开修改。
    resultEditing: false,
    handling,
    handlingLabel: autoUnchecked ? '' : (saved.handlingLabel || handlingLabel(handling)),
    measure: saved.measure || '',
    action: saved.action || '',
    actionLabel: saved.action ? (saved.actionLabel || actionLabel(saved.action)) : '',
    standardHint: '',
    actionReady: !!saved.action,
    handlingDescription: autoUnchecked ? '' : ((HANDLING_META[handling] || {}).desc || ''),
    autoUnchecked,
    note: saved.note || '',
    bodyPart: saved.bodyPart || '',
    boundPhotos: [],
    photoCount: 0,
    safety: entry ? !!entry.safety : false,
    quantified: entry ? !!entry.quantified : false,
    bodyPartPlaceholder: entry && entry.bodyPartExample ? '如：' + entry.bodyPartExample : '如：具体异常部位',
    notePlaceholder: entry && entry.noteExample
      ? (entry.quantified ? '写清看到的情况（带数值或档位）和处理建议，如：' : '写清看到的情况和处理建议，如：') + entry.noteExample
      : '写清看到的情况，并给出处理建议',
    quickRequired: entry ? entry.quick === 'required' : false,
    fullRequired: entry ? entry.full === 'required' : false,
    liftRequired: !!options.liftRequired,
    liftBlocked,
    // 症状型项（路试）：异常是行驶症状，不是部位，证据不要求填写部位。
    symptomOnly: !!options.symptomOnly,
    requiredNow: false,
    visible: true,
    invalid: false,
    errorText: '',
    seq: options.seq || '',
    anchor: options.key,
    defaultAction: entry ? entry.defaultAction : 'suggest',
    aiState: 'idle',
    aiMessage: '',
    aiProposal: null,
    aiCached: false,
    aiApplied: false,
    // AI 助手直接填写后重点标记：safety 安全项 / evidence 需留证 / both 两者都有。
    aiReview: '',
    // 店员口述「其余全部正常」代记的正常：页面上标「按口述记正常」，不冒充照片核验。
    oral: !!options.oral,
    roadItem: !!options.roadItem,
    hidden: false,
    aiJudgmentId: '',
    aiReason: '',
    aiBeyondFixed: '',
    aiRelatedFixed: '',
    aiMethodLabel: '',
    aiExpanded: false,
    // 固定项旁的「AI 说明」：AI 同部位建议只作为检测方法提示，不另开检测项。
    aiHint: '',
    aiHintExpanded: false,
    // 对话框新建的清单外 AI 推荐项：标注「AI 推荐」，可删除。
    aiAssistant: !!options.aiAssistant,
    // 「现在去检测」定位到这一项时短暂高亮。
    aiFocus: false,
    locked: !!options.locked,
    v2Item: !!options.v2Item
  };
}

Page({
  data: {
    orderId: '',
    order: null,
    intake: {
      plate: '',
      vin: '',
      brand: '',
      model: '',
      modelYear: '',
      engineModel: '',
      chassisCode: '',
      displacement: '',
      gearbox: '',
      mileage: '',
      demand: '',
      ownerName: '',
      ownerPhone: ''
    },
    results: RESULTS,
    v2Results: V2_RESULTS,
    handlingOptions: handlingOptions(),
    actionOptions: actionOptions(),
    belongingOptions: [
      { label: '随车工具', selected: false },
      { label: '备胎', selected: false },
      { label: '三角警示牌', selected: false },
      { label: '灭火器', selected: false },
      { label: '儿童座椅', selected: false },
      { label: '贵重物品已带走', selected: false }
    ],
    fuelLevel: '',
    fuelType: '',
    fuelTypeLabel: '未确认',
    fuelTypeOptions: FUEL_TYPE_OPTIONS,
    isVehicleSchemaV2: false,
    v2Step: 1,
    activeWorkspace: 'intake',
    hasOdometerPhoto: false,
    hasFuelPhoto: false,
    meterEvidenceText: '仪表照片已留证',
    mileageSummaryText: '',
    dashboardRecognizing: false,
    dashboardRecognizingText: '',
    // 信息登记页四个字段各自的留证照片槽（里程/油量同屏照会同时出现在两个槽）
    plateSlot: null,
    vinSlot: null,
    mileageSlot: null,
    fuelSlot: null,
    ringProgressText: '',
    vehicleProgressText: '',
    vehicleItemCount: 0,
    vehicleSession: null,
    vehicleExcludedNames: [],
    vehicleGenerating: false,
    vehicleAdopting: false,
    vehicleGenerateError: '',
    vehicleGenerateFocus: '',
    vehicleDeepList: [],
    vehicleAnalysisModeText: '',
    belongings: '',
    precheckCompleted: false,
    precheckMode: 'quick',
    liftDone: true,
    // 本单 AI 开关：默认开启；关闭时只展示预置固定清单，不自动调 AI，手动「AI 识别」仍可用。
    aiAssistEnabled: true,
    planDiagnosisCollapsed: false,
    symptomCondition: '',
    checklist: [],
    extras: [],
    filters: FILTERS,
    checkFilter: 'all',
    collapsedGroups: {},
    visibleCount: 0,
    totalCount: 0,
    extrasMeta: { total: 0, doneCount: 0, abnormalCount: 0, visibleCount: 0 },
    progress: {
      checked: 0, total: 0, percent: 0, abnormal: 0, unchecked: 0, na: 0,
      requiredTotal: 0, requiredChecked: 0, requiredLeft: 0, optionalChecked: 0,
      style: 'width: 0%'
    },
    unboundPhotos: [],
    completionHint: '',
    navOffset: 76,
    accessDenied: false,
    photos: [],
    recordsLocked: false,
    intakeLocked: false,
    fieldErrors: {},
    formErrors: [],
    formErrorGroups: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    intakeExpanded: true,
    intakeMoreExpanded: false,
    intakeVehicleMoreExpanded: false,
    intakeVehicleMoreSummary: '',
    markNormalSheet: {
      visible: false,
      total: 0,
      safetyCount: 0,
      safetyNames: []
    },
    // AI 检测建议：推荐项直接进入清单（标注 AI 推荐），店员可删除
    plan: {
      visible: false,
      loading: false,
      error: '',
      generated: false,
      stale: false,
      canGenerate: false,
      readOnly: false,
      empty: false,
      message: '',
      checks: [],
      teardownItems: [],
      fixedHints: [],
      roadTest: { decided: false, required: false, reason: '', confidenceLabel: '' },
      summary: { total: 0, pending: 0, landed: 0, rejected: 0, teardown: 0 }
    },
    readOnly: false,
    orderLocked: false,
    permissionReadOnly: false,
    plateRecognizing: false,
    vinRecognizing: false,
    vinDecoding: false,
    saving: false,
    assistantContext: { items: [] },
    assistantApplied: null,
    // 统一 Agent 对话壳的页面场景：节点、焦点、页面摘要与页面是否加载完毕。
    agentScene: { node: 'precheck', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
  },

  onUnload() {
    this._aiUnloaded = true;
    this._aiGeneration = (this._aiGeneration || 0) + 1;
    if (this.onNetworkRestored) wx.offNetworkStatusChange(this.onNetworkRestored);
    if (this._generateTimer) clearTimeout(this._generateTimer);
    this._generateTimer = null;
    if (this._vehicleDetectTimer) clearTimeout(this._vehicleDetectTimer);
    this._vehicleDetectTimer = null;
    if (this._agentSceneTimer) clearTimeout(this._agentSceneTimer);
    this._agentSceneTimer = null;
    if (this._autoPhotoTimers) Object.keys(this._autoPhotoTimers).forEach((k) => clearTimeout(this._autoPhotoTimers[k]));
    this._autoPhotoTimers = {};
    this.flushAutoPlan();
    this.flushDraft();
  },

  onHide() {
    this.flushAutoPlan();
    this.flushDraft();
  },

  onShow() {
    const perm = refreshPermissions(this);
    const permissionReadOnly = !perm.precheckWrite;
    this.setData({
      accessDenied: !perm.orderRead,
      permissionReadOnly,
      readOnly: permissionReadOnly || this.data.orderLocked
    });
    if (this.data.orderId && this.data.vehicleSession) this.syncVehicleDeepList();
  },

  onLoad(options) {
    this._aiUnloaded = false;
    this._aiGeneration = (this._aiGeneration || 0) + 1;
    this._aiRequestSeq = {};
    refreshPermissions(this);
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const statusBarHeight = info.statusBarHeight || 20;
      this.setData({ navOffset: statusBarHeight + 48 + 12 });
    } catch (error) {
      // 使用默认偏移
    }
    if (!options.id) {
      wx.showToast({ title: '缺少工单编号', icon: 'none' });
      return;
    }
    this.setData({ orderId: options.id });
    this.onNetworkRestored = (res) => {
      if (res.isConnected) this.retryFailedUploads();
    };
    wx.onNetworkStatusChange(this.onNetworkRestored);
    this.loadOrder(options.id);
  },

  async loadOrder(orderId, options) {
    try {
      let order = await api.getOrder(orderId);
      const orderLocked = !!(order.deliveredAt || order.cancelledAt || order.report);
      const permissionReadOnly = !this.data.perm.precheckWrite;
      const readOnly = orderLocked || permissionReadOnly;
      const quoteIssued = !!(order.mainQuote && ['sent', 'confirmed'].includes(order.mainQuote.status));
      const recordsLocked = !!order.recordsLocked || quoteIssued;
      const intakeLocked = !!order.intakeLocked || recordsLocked || readOnly;
      if (!readOnly && !recordsLocked && ['none', 'skipped'].includes(order.inspectState)) {
        order = await api.updateOrder(orderId, {
          inspectState: 'doing',
          timelineText: order.inspectState === 'skipped' ? '报价后补做检测' : '开始预检'
        });
        // 本机刚把状态推进为 doing 导致服务端 updatedAt 变新，同步草稿时间戳，避免自己的草稿被误判过期。
        this.syncDraftOrderUpdatedAt(order && order.updatedAt);
      }

      const keepLocalDraft = !!(options && options.keepLocalDraft);
      const preserveIntake = (options && options.preserveIntake) || null;
      const draft = this.readDraft();
      let draftRestored = false;
      const draftEditable = !!(draft && !readOnly && !recordsLocked && !order.precheckCompletedAt
        && !['done', 'normal'].includes(order.inspectState)
        && !order.deliveredAt && !order.cancelledAt);
      const nonEmptyIntake = (source) => {
        const out = {};
        Object.keys(source || {}).forEach((key) => {
          const val = source[key];
          if (val !== '' && val !== null && val !== undefined) out[key] = val;
        });
        return out;
      };
      if (preserveIntake) {
        // 非加查工具回执重载：勾选以服务端为准，但本页未保存的车牌/车架号等非空输入保留。
        order = Object.assign({}, order, nonEmptyIntake(preserveIntake));
      } else if (keepLocalDraft) {
        // 原地合并：本页未保存的接车信息（车牌/车架号等）必须盖过服务端旧值，不能被冲掉。
        order = Object.assign({}, order, nonEmptyIntake(this.data.intake));
        draftRestored = draftEditable;
      } else if (this.shouldUseDraft(draft, order)) {
        // 草稿用于恢复本机未保存的填写；但跨设备/旧会话的空草稿不能抹掉服务器已有的非空值。
        // 接车字段用 nonEmptyIntake 保护，油量/随车物品/故障条件同样只在草稿非空时才覆盖服务器。
        const preferDraft = (draftVal, serverVal) => (draftVal !== undefined && draftVal !== '' ? draftVal : (serverVal || ''));
        order = Object.assign({}, order, nonEmptyIntake(draft.intake), {
          fuelLevel: preferDraft(draft.fuelLevel, order.fuelLevel),
          fuelType: draft.fuelType !== undefined ? draft.fuelType : order.fuelType,
          belongings: preferDraft(draft.belongings, order.belongings),
          symptomCondition: preferDraft(draft.symptomCondition, order.symptomCondition),
          precheckMode: draft.precheckMode
        });
        draftRestored = true;
      } else if (draftEditable) {
        // 草稿时间戳略早于服务端（如离开自动保存了诉求）：勾选不覆盖服务端，但本地未保存的车牌/车架号等仍恢复。
        order = Object.assign({}, order, nonEmptyIntake(draft.intake));
      }
      const precheckSchemaVersion = Number(order.precheckSchemaVersion) || 1;
      const isVehicleSchemaV2 = precheckSchemaVersion === VEHICLE_PRECHECK_SCHEMA_VERSION;
      // 页面已取消举升开关：兼容后端校验统一按已举升提交，底盘/深度诊断/拆检项均直接可记。
      const liftDone = true;
      const built = this.buildChecklist(order.inspectionItems || [], liftDone, readOnly, recordsLocked, precheckSchemaVersion);
      const nextFuelType = draftRestored && draft.fuelType !== undefined ? draft.fuelType : (order.fuelType || '');
      if (draftRestored) {
        this.applyDraftToBuilt(built, draft);
        this._lastDraftSignature = draftSignatureOf(draft);
      }

      const photos = (order.photos || [])
        .filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake'))
        .map((photo) => inspectionPhotoView(photo, recordsLocked, readOnly));

      // 服务端照片绑定的是检查项 id，映射回客户端 key
      const idToItemKey = new Map();
      built.checklist.forEach((group) => group.items.forEach((item) => {
        if (item.id) idToItemKey.set(item.id, item.key);
      }));
      built.extras.forEach((item) => {
        if (item.id) idToItemKey.set(item.id, item.key);
      });
      photos.forEach((photo) => {
        photo.itemKey = idToItemKey.get(photo.inspectionItemId) || '';
      });
      // 服务端「已上传未点保存」照片单独随 pendingPhotos 返回：重进或清缓存后按意向位置恢复，不算正式照片。
      const itemByRef = new Map();
      built.checklist.forEach((group) => group.items.forEach((item) => {
        itemByRef.set(item.key, item);
        if (item.checklistKey) itemByRef.set(item.checklistKey, item);
        if (item.id) itemByRef.set(item.id, item);
      }));
      built.extras.forEach((item) => {
        itemByRef.set(item.key, item);
        if (item.id) itemByRef.set(item.id, item);
      });
      const serverPendingPhotos = (order.pendingPhotos || [])
        .filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake'))
        .map((raw) => {
          const ref = String(raw.pendingRef || '');
          const item = itemByRef.get(ref);
          const itemKey = item ? item.key : (ref.startsWith('node:') ? '' : ref);
          const local = fromServerPending(raw, 'srv_pending_');
          local.itemKey = itemKey;
          local.locked = readOnly;
          return inspectionPhotoView(local, false, readOnly);
        });
      const mergedServerPhotos = mergePhotos(photos, serverPendingPhotos);
      const appearanceItem = built.checklist[0] && built.checklist[0].items
        .find((item) => item.checklistKey === 'body_parts');
      photos.forEach((photo) => {
        if (photo.evidenceKind) photo.itemKey = '';
        if (!photo.itemKey && !photo.evidenceKind && (photo.stage || 'intake') === 'intake' && appearanceItem) {
          photo.itemKey = appearanceItem.key;
          photo.bodyPart = photo.bodyPart || '车身外观';
          if (!photo.caption) photo.caption = '车身外观与车况留证';
        }
      });
      mergedServerPhotos.forEach((photo, index) => { photos[index] = photo; });
      if (appearanceItem) {
        const appearancePhotos = photos.filter((photo) => photo.itemKey === appearanceItem.key);
        if (!appearanceItem.bodyPart && appearancePhotos.some((photo) => photo.bodyPart)) {
          appearanceItem.bodyPart = appearancePhotos.find((photo) => photo.bodyPart).bodyPart;
        }
      }

      // 已上传成功但未点「保存」到工单的照片也在本地草稿里：重进时与服务端照片按 url 合并找回，未传完的重新排队上传。
      let pendingToRestore = [];
      let finalPhotos = photos;
      if (!keepLocalDraft && !preserveIntake && draftEditable) {
        const merged = this.mergeDraftPhotos(photos, draft);
        finalPhotos = merged.photos;
        pendingToRestore = merged.pendingToRestore;
      }

      this.setData({
        order,
        intake: {
          plate: order.plate === '浙A·待登记' ? '' : (order.plate || ''),
          vin: order.vin || '',
          brand: order.brand || '',
          model: order.model || '',
          modelYear: order.modelYear || '',
          engineModel: order.engineModel || '',
          chassisCode: order.chassisCode || '',
          displacement: order.displacement || '',
          gearbox: order.gearbox || '',
          mileage: order.mileage || '',
          demand: order.demand || '',
          ownerName: order.ownerName || '',
          ownerPhone: order.ownerPhone || ''
        },
        fuelLevel: draftRestored && draft.fuelLevel ? draft.fuelLevel : (order.fuelLevel || ''),
        fuelType: nextFuelType,
        fuelTypeLabel: fuelTypeLabel(nextFuelType || 'unknown'),
        isVehicleSchemaV2,
        vehicleExcludedNames: draftRestored && Array.isArray(draft.vehicleExcludedNames)
          ? normalizeVehicleExcludedNames(draft.vehicleExcludedNames)
          : (this.data.vehicleExcludedNames || []),
        belongings: order.belongings || '',
        belongingOptions: this.belongingOptionsFromText(order.belongings || ''),
        precheckCompleted: !!order.precheckCompletedAt,
        precheckMode: order.precheckMode === 'full' ? 'full' : 'quick',
        aiAssistEnabled: order.aiAssistEnabled !== false,
        liftDone,
        symptomCondition: order.symptomCondition || '',
        checklist: built.checklist,
        extras: built.extras,
        // 加查/AI 写入合并刷新：服务端已绑定照片（含本轮 AI 新挂到检查项的照片）并入页面，
        // 同时保留页面里正在上传/待重传的本地照片，避免重复排队上传或丢图。
        photos: keepLocalDraft ? mergeServerAndLocalPhotos(finalPhotos, this.data.photos) : finalPhotos,
        recordsLocked,
        intakeLocked,
        orderLocked,
        permissionReadOnly,
        readOnly,
        intakeExpanded: !(order.plate && order.mileage && order.demand)
      }, () => {
        this.applyBodyPartFromPhotos();
        this.syncItemPhotos();
        this.refreshGroupSummaries();
        this.refreshIntakeVehicleMoreSummary();
        if (draftRestored && keepLocalDraft) {
          this.syncDraftOrderUpdatedAt(order.updatedAt);
        } else if (draftRestored || pendingToRestore.length || finalPhotos.length !== photos.length) {
          if (pendingToRestore.length) this.restorePendingPhotos('photos', pendingToRestore);
          if (draftRestored) wx.showToast({ title: '已恢复上次未保存的预检内容', icon: 'none', duration: 2000 });
        }
        this.syncAgentScene();
        if (isVehicleSchemaV2) {
          this.loadVehicleDetectionSession();
        } else {
          this.ensurePlan();
        }
        if (options && typeof options.onReady === 'function') options.onReady();
      });
      this.lastDecodedVin = order.vin || '';
      this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
      this.vinDecodePromise = null;
    } catch (error) {
      wx.showToast({ title: error.message || '预检单加载失败', icon: 'none' });
    }
  },

  // ---------- AI 预检辅助：开关（本单级，默认开）+ 先诊断后清单 + 首轮在车外/机舱必检完成后触发 ----------
  // 页面内嵌 AI 已合并到悬浮「AI 助手」对话框：建议项始终展示，不受历史工单开关影响而隐藏。
  aiAssistEnabled() {
    return true;
  },

  planReadOnly() {
    return !!(this.data.readOnly || this.data.recordsLocked || this.data.precheckCompleted);
  },

  // 诉求或症状停止输入后只自动保存草稿，绝不自动调 AI；AI 诊断由店员手动点「AI 诊断建议」发起。
  scheduleAutoPlan() {
    if (this.planReadOnly() || this.data.intakeLocked || !this.data.orderId) return;
    if (this._autoPlanTimer) clearTimeout(this._autoPlanTimer);
    this._autoPlanTimer = setTimeout(() => {
      this._autoPlanTimer = null;
      this.autoSaveAndPlan();
    }, AUTO_PLAN_DEBOUNCE_MS);
  },

  flushAutoPlan() {
    if (!this._autoPlanTimer) return;
    clearTimeout(this._autoPlanTimer);
    this._autoPlanTimer = null;
    this.autoSaveAndPlan();
  },

  // 已记录的异常发现（症状）摘要：作为诊断输入指纹的一部分。
  findingsSignature() {
    return this.allItems()
      .filter((item) => item.result === 'abnormal')
      .map((item) => [item.key, String(item.bodyPart || '').trim(), String(item.note || '').trim()].join('|'))
      .sort()
      .join(';');
  },

  planInputSignature() {
    const demand = String(this.data.intake.demand || '').trim();
    const symptomCondition = this.data.symptomCondition || '';
    return demand + '|' + symptomCondition + '|' + this.findingsSignature();
  },

  async autoSaveAndPlan() {
    if (this.planReadOnly() || this.data.intakeLocked || this._autoPlanSaving || !this.data.orderId) return;
    const demand = String(this.data.intake.demand || '').trim();
    const signature = this.planInputSignature();
    if (signature === this._lastSavedInputSignature) return;
    this._autoPlanSaving = true;
    try {
      const saved = await api.updateOrder(this.data.orderId, { demand, symptomCondition: this.data.symptomCondition || '', draft: true });
      this._lastSavedInputSignature = signature;
      // 诉求/故障条件自动保存会把服务端 updatedAt 推新；必须同步到本地草稿时间戳并更新 this.data.order，
      // 否则下次进来 shouldUseDraft 会以为服务端被别的端改过而整份丢弃本地勾选/备注缓存。
      if (saved && saved.updatedAt) {
        // 页面已 onUnload 时 setData 可能抛错，绝不能因此跳过后面的草稿时间戳同步。
        if (!this._aiUnloaded && this.data.order) {
          try { this.setData({ 'order.updatedAt': saved.updatedAt }); } catch (err) { /* ignore */ }
        }
        this.syncDraftOrderUpdatedAt(saved.updatedAt);
      }
      this.schedulePlanAfterFindingsChange();
    } catch (error) {
      // 自动保存失败不打断输入；下次停止输入或手动诊断前会再试一次。
    } finally {
      this._autoPlanSaving = false;
    }
  },

  // 车外环检 + 舱内/机舱两组的必检项是否都已有结果（仅用于组头进度提示，不触发 AI）。
  firstGroupsReady() {
    const firstGroups = this.data.checklist.filter((group) => group.group === 'exterior' || group.group === 'cabin');
    if (firstGroups.length < 2) return false;
    return firstGroups.every((group) => group.items.every((item) => {
      if (item.hidden || item.liftBlocked) return true;
      return this.isRequiredNow(item) ? !!item.result : true;
    }));
  },

  // 新记异常/改备注后只标记「有更新」，不自动调 AI；等店员再次手动点「AI 诊断建议」。
  schedulePlanAfterFindingsChange() {
    if (!this.data.plan || !this.data.plan.generated) return;
    const stale = this.planInputSignature() !== this._lastAutoPlanSignature;
    if (stale !== this.data.plan.stale) this.setData({ 'plan.stale': stale });
  },

  async ensurePlan() {
    if (this.data.isVehicleSchemaV2) return;
    if (!this.data.orderId || this.data.plan.loading) return;
    // 只读拉取已有建议项（对话框工具写入的加查项等），绝不触发 AI 生成，避免后台自动跑模型打断店员。
    try {
      const plan = await api.getPrecheckPlan(this.data.orderId);
      if (this._aiUnloaded) return;
      this.applyPlan(plan);
      if (plan.generated) {
        const signature = this.planInputSignature();
        this._lastAutoPlanSignature = signature;
        this._lastSavedInputSignature = signature;
      }
    } catch (error) {
      // 静默失败：预置手工清单照常可用。
    }
  },

  async requestPlan(force, requestOptions = {}) {
    const opts = requestOptions || {};
    if (this._planRequesting || this.planReadOnly()) return;
    if (!this.aiAssistEnabled()) return;
    this._lastAutoPlanAt = Date.now();
    const seq = (this._planSeq || 0) + 1;
    const requestSignature = this.planInputSignature();
    this._planSeq = seq;
    this._planRequesting = true;
    this._lastAutoPlanSignature = requestSignature;
    this.setData({ 'plan.visible': true, 'plan.loading': true, 'plan.error': '' });
    try {
      // 带上当前已记录的异常发现（含路试症状与补充工况），让本轮诊断基于最新症状；AI 有延迟，旧诊断/清单在返回前保留。
      const findings = this.allItems({ includeSwitchHidden: true })
        .filter((item) => item.result === 'abnormal')
        .map((item) => ({ name: item.name, bodyPart: item.bodyPart || '', note: item.note || '' }));
      const plan = await api.generatePrecheckPlan(this.data.orderId, { force: !!force, findings });
      if (this._aiUnloaded || !this.aiAssistEnabled()) {
        this.setData({ 'plan.loading': false });
        return;
      }
      // AI 分析期间店员又记录了新发现：只标 stale 提示可手动再点，绝不自动排队重跑。
      const changedDuringFlight = this.planInputSignature() !== requestSignature;
      this.applyPlan(Object.assign({}, plan, { stale: changedDuringFlight || !!plan.stale }));
      if (!opts.silent) {
        if (plan.empty && plan.message) {
          wx.showToast({ title: plan.message, icon: 'none' });
        } else if (opts.manualFeedback) {
          wx.showToast({
            title: changedDuringFlight ? '已出诊断建议；期间有新检查信息可再点刷新' : '已更新诊断与检测建议',
            icon: 'none'
          });
        } else if (!plan.empty && plan.deduped) {
          wx.showToast({
            title: plan.fixedHints && plan.fixedHints.length
              ? '与预检项目同部位的已改为固定项提示'
              : '已去重 ' + plan.deduped + ' 项与预检项目重复的内容',
            icon: 'none'
          });
        }
      }
    } catch (error) {
      if (!this._aiUnloaded && this.aiAssistEnabled()) {
        this.setData({ 'plan.loading': false, 'plan.error': error.message || 'AI 诊断与清单暂时不可用，可按默认清单检查' }, () => {
          this.refreshGroupSummaries();
        });
      } else {
        this.setData({ 'plan.loading': false }, () => this.refreshGroupSummaries());
      }
    } finally {
      this._planRequesting = false;
      this._autoPlanPending = false;
    }
  },

  planDiagnosisEmpty(plan) {
    return !plan || !plan.diagnosis || !(plan.diagnosis.directions || []).length;
  },

  async onAiAssistToggle(event) {
    const enabled = !!(event.detail && event.detail.value);
    if (enabled === this.aiAssistEnabled()) return;
    this._planSeq = (this._planSeq || 0) + 1;
    this.setData({ aiAssistEnabled: enabled, 'plan.aiAssistEnabled': enabled }, () => {
      this.refreshGroupSummaries();
    });
    try {
      const saved = await api.updateOrder(this.data.orderId, { aiAssistEnabled: enabled, draft: true });
      if (this.data.order) this.setData({ 'order.aiAssistEnabled': enabled, 'order.updatedAt': (saved && saved.updatedAt) || this.data.order.updatedAt });
      if (saved && saved.updatedAt) this.syncDraftOrderUpdatedAt(saved.updatedAt);
    } catch (error) {
      this.setData({ aiAssistEnabled: !enabled, 'plan.aiAssistEnabled': !enabled }, () => this.refreshGroupSummaries());
      wx.showToast({ title: 'AI 开关保存失败，请重试', icon: 'none' });
      return;
    }
    if (!enabled) {
      if (this._autoPlanTimer) { clearTimeout(this._autoPlanTimer); this._autoPlanTimer = null; }
      if (this._generateTimer) { clearTimeout(this._generateTimer); this._generateTimer = null; }
      this._autoPlanPending = false;
      return;
    }
    // 中途重新开启：只拉取已有结果展示，不自动请求 AI；由店员自己决定是否点「AI 诊断建议」。
    await this.ensurePlan();
  },

  // 手动「AI 诊断建议」唯一入口：先把刚改的最新诉求/症状保存到后端，再发起一次诊断。
  async manualDiagnose() {
    if (!this.aiAssistEnabled()) {
      wx.showToast({ title: '请先开启卡片右上角的 AI 辅助', icon: 'none' });
      return;
    }
    if (this._manualDiagnosing || this._planRequesting || this.planReadOnly() || this.data.intakeLocked) return;
    this._manualDiagnosing = true;
    try {
      if (this._autoPlanTimer) { clearTimeout(this._autoPlanTimer); this._autoPlanTimer = null; }
      if (this.planInputSignature() !== this._lastSavedInputSignature) {
        await this.autoSaveAndPlan();
      }
      if (!this.aiAssistEnabled() || this._planRequesting || this.planReadOnly()) return;
      await this.requestPlan(true, { silent: false, manualFeedback: true });
    } finally {
      this._manualDiagnosing = false;
    }
  },

  retryPlan() {
    this.manualDiagnose();
  },

  regeneratePlan() {
    this.manualDiagnose();
  },

  togglePlanDiagnosis() {
    this.setData({ planDiagnosisCollapsed: !this.data.planDiagnosisCollapsed });
  },

  // 去路试（始终可选，不强制）：展开并滚动定位到路试组（常驻显示，位于举升前）。
  onGoRoadTest() {
    this.setData({ planDiagnosisCollapsed: false }, () => {
      this.syncChecklistOrder();
      this.data.checklist.forEach((group, gi) => {
        if (group.group === 'road' && group.collapsed) {
          this.setData({ [`checklist[${gi}].collapsed`]: false });
        }
      });
      this.refreshGroupSummaries();
      this.scrollToGroupClass('.group-road');
    });
  },

  // AI 建议补充举升信息时直达举升组（不强制勾选已举升，不强制记录结果）。
  onGoLiftGroup() {
    this.setData({ planDiagnosisCollapsed: false }, () => {
      this.data.checklist.forEach((group, gi) => {
        if (group.group === 'lift' && group.collapsed) {
          this.setData({ [`checklist[${gi}].collapsed`]: false });
        }
      });
      this.scrollToGroupClass('.group-lift');
    });
  },

  scrollToGroupClass(selector) {
    let query = wx.createSelectorQuery && wx.createSelectorQuery();
    if (query && typeof query.in === 'function') query = query.in(this);
    if (!query) return;
    query.select(selector).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((res) => {
      const rect = res && res[0];
      const vp = res && res[1];
      if (rect && vp && typeof vp.scrollTop === 'number' && wx.pageScrollTo) {
        wx.pageScrollTo({ scrollTop: Math.max(0, vp.scrollTop + rect.top - 120), duration: 200 });
      }
    });
  },

  // 补充车主症状描述：展开接车登记里的「故障出现时间与条件」并滚动定位（路试与补充描述二选一，均不强制）。
  onGoSupplementSymptom() {
    this.setData({ intakeExpanded: true, intakeMoreExpanded: true, planDiagnosisCollapsed: false }, () => {
      if (wx.pageScrollTo && wx.createSelectorQuery) {
        const query = wx.createSelectorQuery().in(this);
        query.select('#field-symptomCondition').boundingClientRect();
        query.selectViewport().scrollOffset();
        query.exec((res) => {
          const rect = res && res[0];
          const vp = res && res[1];
          if (rect && vp && typeof vp.scrollTop === 'number' && wx.pageScrollTo) {
            wx.pageScrollTo({ scrollTop: Math.max(0, vp.scrollTop + rect.top - 120), duration: 200 });
          } else if (wx.pageScrollTo) {
            wx.pageScrollTo({ selector: '#field-symptomCondition', duration: 200 });
          }
        });
      }
    });
  },

  aiInfo() {
    const map = new Map();
    (this.data.plan.checks || []).forEach((check) => {
      if (!check.deleted) map.set(check.name, check);
    });
    return map;
  },

  applyPlan(plan) {
    const source = plan || {};
    const checks = (source.checks || []).map((check) => Object.assign({}, check, {
      methodLabel: check.methodLabel || checkMethodLabel(check.method)
    }));
    const byPart = new Map(checks.filter((check) => check.requiresTeardown && !check.deleted).map((check) => [check.part, check]));
    // AI 建议的拆检部位只在对话框里给出、由店员决定是否采用；未发起授权且无结果的 AI 建议不自动出现在预检页。
    // 已发起车主授权、已有拆检结果或手动添加的拆检项照常展示。
    const teardownItems = (source.teardownItems || []).map((item) => {
      const ai = byPart.get(item.part);
      return Object.assign({}, item, {
        aiJudgmentId: ai ? ai.judgmentId : '',
        aiReason: ai ? (ai.purpose || ai.why || '') : '',
        aiBeyondFixed: ai ? (ai.beyondFixed || '') : '',
        aiRelatedFixed: ai ? (ai.relatedFixedItemName || '') : '',
        aiMethodLabel: ai ? ai.methodLabel : '',
        aiExpanded: false
      });
    }).filter((item) => item.authorizationId || item.result || (!item.aiJudgmentId && item.source !== 'symptom' && item.sourceLabel !== '症状推导'));
    const legacyNames = new Set((source.legacyCollapsedNames || []).filter(Boolean));
    const extras = legacyNames.size
      ? this.data.extras.filter((item) => {
        const blank = (!item.result || item.result === 'unchecked') && !item.note && !item.handling;
        return !(blank && legacyNames.has(item.name));
      }).map((item, index) => Object.assign({}, item, { seq: '+' + String(index + 1).padStart(2, '0') }))
      : this.data.extras;
    this.setData({
      extras,
      plan: {
        visible: true,
        loading: false,
        error: '',
        aiAssistEnabled: this.aiAssistEnabled(),
        diagnosis: this.formatDiagnosis(source.diagnosis),
        generated: !!source.generated,
        stale: !!source.stale,
        canGenerate: !!source.canGenerate,
        readOnly: this.planReadOnly(),
        empty: !!source.empty,
        message: source.message || '',
        checks,
        teardownItems,
        fixedHints: source.fixedHints || [],
        roadTest: source.roadTest || { decided: false, required: false, reason: '', confidenceLabel: '' },
        summary: source.summary || this.data.plan.summary
      }
    }, () => {
      this.syncChecklistOrder();
      this.refreshGroupSummaries();
    });
    // 不再把 plan.checks（AI 建议）自动塞进清单：AI 建议只在对话框展示并由店员确认采用；
    // 店员确认落库或手动新增的项已在 loadOrder 的 inspectionItems -> extras 中带出。
  },

  // 店员删除 AI 推荐项：清单里去掉，AI 判断记为否决留痕，后续不再自动加回。
  async removePlanItem(event) {
    const judgmentId = event.currentTarget.dataset.judgmentId;
    if (!judgmentId || this._planBusy) return;
    this._planBusy = true;
    try {
      const plan = await api.removePrecheckPlanItem(this.data.orderId, judgmentId);
      const extras = this.data.extras.filter((item) => item.aiJudgmentId !== judgmentId);
      this.setData({ extras });
      this.applyPlan(plan);
      this.schedulePersistDraft();
    } catch (error) {
      wx.showToast({ title: error.message || '删除失败', icon: 'none' });
    } finally {
      this._planBusy = false;
    }
  },

  toggleAiReason(event) {
    const dataset = event.currentTarget.dataset;
    const list = dataset.list;
    const index = Number(dataset.itemKey && list === 'checklist'
      ? this.resolveItemPosition(list, dataset.gi, dataset.index, dataset.itemKey).ii
      : dataset.index);
    const gi = dataset.itemKey && list === 'checklist'
      ? this.resolveItemPosition(list, dataset.gi, dataset.index, dataset.itemKey).gi
      : Number(dataset.gi);
    const path = list === 'checklist'
      ? `checklist[${gi}].items[${index}].aiExpanded`
      : (list === 'teardown' ? `plan.teardownItems[${index}].aiExpanded` : `extras[${index}].aiExpanded`);
    const current = list === 'checklist'
      ? !!(this.data.checklist[gi] && this.data.checklist[gi].items[index] && this.data.checklist[gi].items[index].aiExpanded)
      : (list === 'teardown'
        ? !!(this.data.plan.teardownItems[index] && this.data.plan.teardownItems[index].aiExpanded)
        : !!(this.data.extras[index] && this.data.extras[index].aiExpanded));
    this.setData({ [path]: !current });
  },

  toggleFixedHint(event) {
    const dataset = event.currentTarget.dataset || {};
    if (dataset.list && dataset.list !== 'checklist') return;
    const pos = this.resolveItemPosition('checklist', dataset.gi, dataset.ii !== undefined ? dataset.ii : dataset.index, dataset.itemKey);
    const item = ((this.data.checklist[pos.gi] || {}).items || [])[pos.ii];
    if (!item || !item.aiHint) return;
    this.setData({ [`checklist[${pos.gi}].items[${pos.ii}].aiHintExpanded`]: !item.aiHintExpanded });
  },

  // AI 推荐的检测项已由服务端直接写入清单；页面同步补一条本地项，店员照常逐项记录结果。
  addPlanChecks(plan) {
    if (!this.aiAssistEnabled()) return;
    const landed = ((plan || {}).checks || [])
      .filter((check) => !check.deleted && !check.requiresTeardown && check.name);
    if (!landed.length) return;
    const existing = new Set(this.allItems().map((item) => item.name));
    const additions = landed.filter((check) => !existing.has(check.name));
    if (!additions.length) return;
    const next = this.data.extras.concat(additions.map((check, index) => Object.assign(
      makeItemView({
        key: 'plan_' + Date.now() + '_' + index,
        name: check.name,
        groupName: SYMPTOM_GROUP_NAME,
        entry: null,
        saved: null,
        seq: '+' + String(this.data.extras.length + index + 1).padStart(2, '0'),
        v2Item: !!this.data.isVehicleSchemaV2
      }),
      { aiJudgmentId: check.judgmentId || '', aiReason: check.purpose || '' }
    )));
    this.setData({ extras: next }, () => {
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    });
  },

  // 拆检项在同一份清单里展示；发起授权与记录结果都在拆检页，未获车主授权前不能拆、不能记录结果。
  goTeardown() {
    wx.navigateTo({ url: '/pages/teardown/index?id=' + this.data.orderId });
  },

  buildChecklist(savedItems, liftDone, readOnly, recordsLocked, schemaVersion) {
    if (Number(schemaVersion) === VEHICLE_PRECHECK_SCHEMA_VERSION) {
      return buildV2Checklist(savedItems, liftDone, readOnly, recordsLocked);
    }
    const byKey = new Map();
    const byName = new Map();
    (savedItems || []).forEach((item) => {
      byName.set(item.name, item);
      if (item.checklistKey) byKey.set(item.checklistKey, item);
    });

    const orderIndex = (key) => {
      const idx = PHYSICAL_GROUP_ORDER.indexOf(key);
      return idx < 0 ? PHYSICAL_GROUP_ORDER.length : idx;
    };
    const groups = PRECHECK_CHECKLIST.slice().sort((a, b) => orderIndex(a.group) - orderIndex(b.group));
    let seq = 0;
    const checklist = groups.map((group, gi) => ({
      group: group.group,
      groupName: group.groupName,
      code: GROUP_CODES[gi] || String(gi + 1),
      liftRequired: !!group.liftRequired,
      collapsed: false,
      visibleCount: group.items.length,
      summary: '',
      items: group.items.map((entry) => {
        const saved = byKey.get(entry.key) || byName.get(entry.name) || null;
        seq += 1;
        return makeItemView({
          key: 'c_' + entry.key,
          name: entry.name,
          groupName: group.groupName,
          entry,
          saved,
          seq: String(seq).padStart(2, '0'),
          liftRequired: !!group.liftRequired,
          roadItem: group.group === 'road',
          symptomOnly: !!group.symptomOnly,
          liftDone,
          // 报价发出后原记录锁定；记为「未检查」的项仍允许补检补录结论，原报价快照不变。
          locked: readOnly || (recordsLocked && !!(saved && (saved.state || (saved.result && saved.result !== 'unchecked'))))
        });
      })
    }));

    const checklistKeys = new Set(PRECHECK_CHECKLIST.flatMap((group) => group.items.map((item) => item.key)));
    const checklistNames = new Set(PRECHECK_CHECKLIST.flatMap((group) => group.items.map((item) => item.name)));
    const extras = (savedItems || [])
      .filter((item) => !checklistKeys.has(item.checklistKey) && !checklistNames.has(item.name))
      .map((item, index) => makeItemView({
        key: item.id ? 'k_' + item.id : 'new_' + Date.now() + '_' + index,
        name: item.name,
        groupName: item.groupName || '其他发现',
        entry: null,
        saved: item,
        seq: '+' + String(index + 1).padStart(2, '0'),
        locked: readOnly || (recordsLocked && !!(item.state || (item.result && item.result !== 'unchecked')))
      }));
    return { checklist, extras };
  },

  // ---------- 本地草稿：中途离开小程序后自动恢复已勾选/已填写内容 ----------
  draftKey() {
    return inspectDraftKey(this.data.orderId);
  },

  // 只缓存可序列化的勾选与文字状态；照片由上传队列与服务端兜底，不写入本地避免超限
  serializeDraft() {
    if (this.data.readOnly || this.data.recordsLocked) return null;
    const items = this.allItems({ includeSwitchHidden: true }).map((item) => ({
      checklistKey: item.checklistKey || '',
      name: item.name || '',
      groupName: item.groupName || '',
      result: item.result || '',
      handling: item.handling || '',
      measure: item.measure || '',
      action: item.action || '',
      note: item.note || '',
      bodyPart: item.bodyPart || '',
      autoUnchecked: !!item.autoUnchecked,
      oral: !!item.oral,
      planRequired: item.vehiclePlanItem ? !!item.planRequired : undefined,
      isExtra: !item.checklistKey
    }));
    return {
      version: INSPECT_DRAFT_VERSION,
      savedAt: Date.now(),
      orderUpdatedAt: this.data.order ? this.data.order.updatedAt : null,
      intake: Object.assign({}, this.data.intake),
      fuelLevel: this.data.fuelLevel || '',
      fuelType: this.data.fuelType || '',
      belongings: this.data.belongings || '',
      symptomCondition: this.data.symptomCondition || '',
      precheckMode: this.data.precheckMode,
      liftDone: true,
      vehicleExcludedNames: normalizeVehicleExcludedNames(this.data.vehicleExcludedNames || []),
      // 没上传完的照片：保留本地临时路径，下次进来重新排队上传（上传成功后会改成服务端地址）。
      pendingPhotos: (this.data.photos || [])
        .filter((photo) => photo && photo.localPath && !photo.url)
        .map((photo) => ({
          id: photo.id,
          localPath: photo.localPath,
          previewUrl: photo.previewUrl || photo.localPath,
          stage: photo.stage || 'inspect',
          itemKey: photo.itemKey || '',
          bodyPart: photo.bodyPart || '',
          caption: photo.caption || '',
          hasCaption: !!photo.hasCaption,
          captionStatus: photo.captionStatus || 'pending',
          captionSource: photo.captionSource || '',
          evidenceKind: photo.evidenceKind || ''
        })),
      // 当前页全部照片摘要（含已上传成功但还没保存到工单的 url 照片）：只存字符串引用，不占本地图片存储。
      draftPhotos: (this.data.photos || [])
        .filter((photo) => photo && (photo.url || photo.localPath))
        .map((photo) => ({
          id: photo.id || '',
          url: photo.url || '',
          key: photo.key || '',
          localPath: photo.url ? '' : (photo.localPath || ''),
          previewUrl: photo.previewUrl || photo.url || photo.localPath || '',
          stage: photo.stage || 'inspect',
          itemKey: photo.itemKey || '',
          bodyPart: photo.bodyPart || '',
          caption: photo.caption || '',
          hasCaption: !!photo.hasCaption,
          captionStatus: photo.captionStatus || 'pending',
          captionSource: photo.captionSource || '',
          evidenceKind: photo.evidenceKind || ''
        })),
      items
    };
  },

  schedulePersistDraft() {
    if (this.data.readOnly || this.data.recordsLocked) return;
    if (this._draftTimer) clearTimeout(this._draftTimer);
    this._draftTimer = setTimeout(() => {
      this._draftTimer = null;
      this.writeDraftAsync();
    }, DRAFT_PERSIST_DEBOUNCE_MS);
  },

  // 打字中途的缓存落库走异步，不占输入线程；离开页面和提交前仍用同步 flushDraft 保证写进去。
  writeDraftAsync() {
    const draft = this.claimDraftToPersist();
    if (!draft) return;
    storage.setAsync(this.draftKey(), draft);
  },

  claimDraftToPersist() {
    if (this.data.readOnly || this.data.recordsLocked || !this.data.orderId) return null;
    const draft = this.serializeDraft();
    if (!draft) return null;
    const signature = draftSignatureOf(draft);
    if (signature === this._lastDraftSignature) return null;
    this._lastDraftSignature = signature;
    return draft;
  },

  flushDraft() {
    if (this._draftTimer) { clearTimeout(this._draftTimer); this._draftTimer = null; }
    const draft = this.claimDraftToPersist();
    if (!draft) return;
    storage.set(this.draftKey(), draft);
  },

  readDraft() {
    if (!this.data.orderId) return null;
    const draft = storage.get(this.draftKey(), null);
    if (!draft || draft.version !== INSPECT_DRAFT_VERSION) return null;
    return draft;
  },

  clearDraft() {
    if (this._draftTimer) { clearTimeout(this._draftTimer); this._draftTimer = null; }
    this._lastDraftSignature = null;
    if (this.data.orderId) storage.remove(this.draftKey());
  },

  // 本机自己调 updateOrder 后同步本地草稿里的服务端时间戳（不重写草稿内容本身）。
  syncDraftOrderUpdatedAt(updatedAt) {
    if (!updatedAt || !this.data.orderId) return;
    const draft = this.readDraft();
    if (!draft) return;
    draft.orderUpdatedAt = updatedAt;
    storage.set(this.draftKey(), draft);
  },

  // 未完成、未锁定且存在本地草稿时以页面草稿为准；服务端 updatedAt 更新不是丢弃本地未保存勾选的理由
  shouldUseDraft(draft, order) {
    if (!draft || !order) return false;
    if (this.data.readOnly || this.data.recordsLocked) return false;
    if (['done', 'normal'].includes(order.inspectState) || order.precheckCompletedAt
      || order.deliveredAt || order.cancelledAt) return false;
    return true;
  },

  // 把服务端已持久化照片与草稿里缓存的本页照片合并（按 url/key 去重），未传完的返回去重后的待上传清单。
  mergeDraftPhotos(serverPhotos, draft) {
    const merged = (serverPhotos || []).slice();
    const seenUrls = new Set();
    merged.forEach((photo) => {
      if (photo.url) seenUrls.add(photo.url);
      if (photo.key) seenUrls.add(photo.key);
    });
    const pendingToRestore = [];
    const seenPending = new Set();
    const source = Array.isArray(draft.draftPhotos) && draft.draftPhotos.length
      ? draft.draftPhotos
      : (draft.pendingPhotos || []);
    source.forEach((entry) => {
      if (!entry) return;
      if (entry.url) {
        if (!['intake', 'inspect'].includes(entry.stage || 'inspect')) return;
        if (seenUrls.has(entry.url)) return;
        seenUrls.add(entry.url);
        merged.push(Object.assign({}, entry, {
          previewUrl: entry.previewUrl || entry.url,
          isNew: true,
          uploading: false,
          uploadError: false,
          locked: false
        }));
        return;
      }
      if (entry.localPath && !seenPending.has(entry.localPath)) {
        seenPending.add(entry.localPath);
        pendingToRestore.push(entry);
      }
    });
    return { photos: merged, pendingToRestore };
  },

  // 用本地草稿回填 buildChecklist 生成的视图：覆盖勾选/文字，并补建本地新建的其他发现
  applyDraftToBuilt(built, draft) {
    const byKey = new Map();
    const byName = new Map();
    draft.items.forEach((d) => {
      if (d.checklistKey) byKey.set(d.checklistKey, d);
      if (d.name) byName.set(d.name, d);
    });
    built.checklist.forEach((group) => group.items.forEach((item) => {
      const d = byKey.get(item.checklistKey) || byName.get(item.name);
      if (!d) return;
      if (d.measure !== undefined) item.measure = d.measure || '';
      if (d.action !== undefined) {
        item.action = d.action || '';
        item.actionLabel = item.action ? actionLabel(item.action) : '';
      }
      if (d.result) {
        item.result = d.result;
        // 草稿里的结果以草稿为准：是否系统自动记的未检也一并回填。
        item.autoUnchecked = !!d.autoUnchecked;
      }
      if (d.handling) item.handling = d.handling;
      if (d.note) item.note = d.note;
      if (d.bodyPart) item.bodyPart = d.bodyPart;
      item.oral = !!d.oral;
      if (item.vehiclePlanItem && d.planRequired !== undefined) {
        item.planRequired = !!d.planRequired;
        item.quickRequired = !!d.planRequired;
        item.fullRequired = !!d.planRequired;
      }
    }));
    const existingNames = new Set(built.extras.map((it) => it.name));
    draft.items.filter((d) => d.isExtra).forEach((d, i) => {
      const existing = built.extras.find((it) => it.name === d.name);
      if (existing) {
        if (d.measure !== undefined) existing.measure = d.measure || '';
        if (d.action !== undefined) {
          existing.action = d.action || '';
          existing.actionLabel = existing.action ? actionLabel(existing.action) : '';
        }
        if (d.result) existing.result = d.result;
        if (d.handling) existing.handling = d.handling;
        if (d.note) existing.note = d.note;
        if (d.bodyPart) existing.bodyPart = d.bodyPart;
        existing.oral = !!d.oral;
      } else if (!existingNames.has(d.name)) {
        existingNames.add(d.name);
        built.extras.push(makeItemView({
          key: 'draft_' + Date.now() + '_' + i,
          name: d.name,
          groupName: d.groupName || '其他发现',
          entry: null,
          saved: {
            result: d.result,
            handling: d.handling,
            note: d.note,
            bodyPart: d.bodyPart
          },
          seq: '+' + String(built.extras.length + 1).padStart(2, '0'),
          oral: !!d.oral,
          v2Item: !!d.v2Item,
          locked: false
        }));
      }
    });
  },

  // ---------- 统一 Agent 对话：页面场景与焦点同步 ----------
  rememberAgentFocus(item, field, options) {
    if (this.data.readOnly) return;
    this._agentFocus = {
      focusItem: item ? (item.name || '') : '',
      focusField: field || ''
    };
    if (options && options.soon) this.syncAgentSceneSoon();
    else this.syncAgentScene();
  },

  buildAgentScene() {
    const intake = this.data.intake || {};
    const progress = this.data.progress || {};
    const items = this.allItems();
    const abnormal = items.filter((item) => item.result === 'abnormal');
    const missing = items.filter((item) => !item.result || item.result === 'unchecked');
    const abnormalText = abnormal.slice(0, 6).map((item) => {
      const label = item.handling ? handlingLabel(item.handling) : '';
      return `${item.name}${label ? `（${label}）` : ''}`;
    }).join('、');
    const missingText = missing.slice(0, 8).map((item) => item.name).join('、');
    const focus = this._agentFocus || {};
    let focusItem = focus.focusItem || '';
    if (!focusItem && !focus.focusField) {
      const candidate = items.find((item) => item.visible !== false && this.isRequiredNow(item) && !item.result)
        || items.find((item) => !item.result || item.result === 'unchecked');
      if (candidate) focusItem = candidate.name;
    }
    const focusField = focus.focusField || (focusItem ? 'result' : '');
    const demand = String(intake.demand || '').trim();
    const summary = [
      `预检模式：${this.data.precheckMode === 'full' ? '完整' : '快速'}`,
      `举升：${this.data.liftDone ? '已举升' : '未举升'}`,
      `必检进度：${progress.requiredChecked || 0}/${progress.requiredTotal || 0}`,
      abnormal.length ? `异常 ${abnormal.length} 项：${abnormalText}` : '异常：暂无',
      `未完成：${missingText || '无'}`,
      `接车：车牌 ${intake.plate || '未填'}，里程 ${intake.mileage || '未填'}，诉求 ${demand || '未填'}`,
      this.data.precheckCompleted ? '预检已完成' : ''
    ].filter(Boolean).join('；').slice(0, 1200);
    const resultText = (code) => ({ normal: '正常', abnormal: '异常', unchecked: '未检查/未记录', na: '不适用' })[code] || code || '未记录';
    const allDetailText = joinLines(items.map((item) => {
      const part = item.bodyPart || item.part || '';
      const handlingText = item.handling ? (handlingLabel(item.handling) || item.handling) : '';
      return `${item.name}${part ? `（${part}）` : ''}：${resultText(item.result)}${handlingText ? `，处理：${handlingText}` : ''}${item.note ? `，说明：${item.note}` : ''}`;
    }));
    // demand 键供 AI 读取当前页面诉求；是否写入工单由模型调用写工具决定，这里只上报页面实时数据。
    const fields = Object.assign({ demand }, vehicleFieldsOf(intake), nonEmptyFields({
      '故障出现时间与条件': this.data.symptomCondition,
      '油量/电量': this.data.fuelLevel,
      '能源类型': this.data.isVehicleSchemaV2 ? this.data.fuelTypeLabel : '',
      '预检当前页': this.data.isVehicleSchemaV2 ? (['信息登记', '环检', '车辆检测'][(this.data.v2Step || 1) - 1] || '') : '',
      '预检结构口径': this.data.isVehicleSchemaV2 ? '环车4项固定必检；车辆检测由AI按车型实时生成、采用后生效，未采用候选不算未检' : '',
      '随车物品': this.data.belongings
    }), {
      '变速箱（页面当前值）': intake.gearbox || '未填',
      '排量（页面当前值）': intake.displacement || '未填',
      '年款（页面当前值）': intake.modelYear || '未填',
      '预检模式': this.data.precheckMode === 'full' ? '完整预检' : '快速预检',
      '举升状态': this.data.liftDone ? '已举升' : '未举升',
      '预检完成状态': this.data.precheckCompleted ? '已完成' : '未完成',
      '页面检查清单全部项目当前值': allDetailText || '暂无检查项'
    });
    return {
      node: 'precheck',
      focusItem,
      focusField,
      summary,
      fields,
      ready: !!(this.data.order && !this.data.readOnly)
    };
  },

  syncAgentScene() {
    if (this._aiUnloaded) return;
    const next = this.buildAgentScene();
    const prev = this.data.agentScene || {};
    if (prev.node === next.node && prev.focusItem === next.focusItem
      && prev.focusField === next.focusField && prev.summary === next.summary
      && sameAgentFields(prev.fields, next.fields)
      && prev.ready === next.ready) {
      return;
    }
    this.setData({ agentScene: next });
  },

  // 打字时不逐键把整份页面摘要（约 2KB）推给视图层：首个变化立刻同步，之后的按键合并到停手后一次。
  syncAgentSceneSoon() {
    const now = Date.now();
    if (!this._agentSceneSyncedAt || now - this._agentSceneSyncedAt > AGENT_SCENE_THROTTLE_MS) {
      this._agentSceneSyncedAt = now;
      this.syncAgentScene();
      return;
    }
    if (this._agentSceneTimer) return;
    this._agentSceneTimer = setTimeout(() => {
      this._agentSceneTimer = null;
      this._agentSceneSyncedAt = Date.now();
      this.syncAgentScene();
    }, AGENT_SCENE_THROTTLE_MS);
  },

  flushAgentSceneSoon() {
    if (!this._agentSceneTimer) return;
    clearTimeout(this._agentSceneTimer);
    this._agentSceneTimer = null;
    this._agentSceneSyncedAt = Date.now();
    this.syncAgentScene();
  },

  async onAgentActions(event) {
    const detail = (event && event.detail) || {};
    const results = (Array.isArray(detail.results) ? detail.results : []).filter(Boolean);
    if (!results.length) return;
    const failures = results.filter((entry) => !entry.ok);
    if (failures.length) {
      const reason = failures[0].error || '';
      if (reason) wx.showToast({ title: reason, icon: 'none', duration: 2400 });
    }
    if (!results.some((entry) => entry.ok)) return;
    // 仅「确认采用 AI 加查项」时，只新增了检查项、没改已有项结果：绝不能 clearDraft 把店员未提交的勾选/备注抹掉。
    // 先把当前页未落盘输入强制写进草稿，再带着本地草稿合并服务端新清单（保留本地勾选与正在上传的照片）。
    const okResults = results.filter((entry) => entry.ok);
    const onlyAddChecks = okResults.every((entry) => entry.tool === 'add_precheck_suggestions');
    if (onlyAddChecks) {
      this._lastDraftSignature = null;
      this.flushDraft();
      await this.loadOrder(this.data.orderId, { keepLocalDraft: true });
    } else {
      // 其它工具（如 AI 改判检查项/举升）回执：保留本页未保存草稿，只把 AI 真正改到的服务端字段合并回页面，
      // 避免整份 clearDraft 把店员其它未提交的勾选、备注、接车输入一起抹掉。
      const prevOrder = this.data.order || {};
      this._lastDraftSignature = null;
      this.flushDraft();
      await this.loadOrder(this.data.orderId, { keepLocalDraft: true });
      if (this.data.precheckCompleted || this.data.readOnly || this.data.recordsLocked) {
        this.clearDraft();
      } else {
        this.applyServerPrecheckChanges(prevOrder);
      }
    }
    await this.ensurePlan();
    this.refreshGroupSummaries();
  },

  // 把本轮 AI 写工具在服务端真正改动的检查项结果/举升状态合并回当前页面变量，其余页面未保存内容原样保留。
  applyServerPrecheckChanges(prevOrder) {
    const prev = prevOrder || {};
    const next = this.data.order || {};
    const prevItems = Array.isArray(prev.inspectionItems) ? prev.inspectionItems : [];
    const nextItems = Array.isArray(next.inspectionItems) ? next.inspectionItems : [];
    const prevById = new Map(prevItems.filter((item) => item && item.id).map((item) => [item.id, item]));
    const prevByName = new Map(prevItems.filter((item) => item && item.name).map((item) => [item.name, item]));
    const changedById = new Map();
    const changedByName = new Map();
    const fields = ['result', 'handling', 'bodyPart', 'note'];
    nextItems.forEach((item) => {
      if (!item) return;
      const before = (item.id && prevById.get(item.id)) || prevByName.get(item.name);
      const changed = !before || fields.some((key) => String(before[key] || '') !== String(item[key] || ''));
      if (!changed) return;
      if (item.id) changedById.set(item.id, item);
      if (item.name) changedByName.set(item.name, item);
    });
    const patch = {};
    let changedAny = false;
    const prevLift = !!prev.liftDone;
    const nextLift = !!next.liftDone;
    if (prevLift !== nextLift) {
      patch.liftDone = nextLift;
      changedAny = true;
    }
    this.itemRefs().forEach(({ item, path }) => {
      const serverItem = (item.id && changedById.get(item.id)) || changedByName.get(item.name);
      if (!serverItem) return;
      fields.forEach((key) => {
        const serverVal = serverItem[key] == null ? '' : serverItem[key];
        if (String(item[key] || '') !== String(serverVal)) {
          patch[`${path}.${key}`] = serverVal;
          changedAny = true;
        }
      });
    });
    if (!changedAny) {
      if (this._draftTimer) this.schedulePersistDraft();
      return;
    }
    this.setData(patch, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.flushDraft();
    });
  },

  allItems(options = {}) {
    const includeSwitchHidden = !!(options && options.includeSwitchHidden);
    const keep = (item) => !item.hidden && (includeSwitchHidden || !item.aiSwitchHidden);
    return this.data.checklist
      .reduce((acc, group) => acc.concat(group.items), [])
      .filter(keep)
      .concat(this.data.extras.filter((item) => includeSwitchHidden || !item.aiSwitchHidden));
  },

  // 按稳定 item.key 在当前 checklist 里解析实时位置，避免路试插队/AI 项增删后按旧下标写错行。
  resolveItemPosition(list, gi, ii, itemKey) {
    if (list !== 'checklist') return { gi: Number(gi) || 0, ii: Number(ii) || 0 };
    if (itemKey) {
      for (let g = 0; g < this.data.checklist.length; g += 1) {
        const items = this.data.checklist[g].items || [];
        const found = items.findIndex((entry) => entry && entry.key === itemKey);
        if (found >= 0) return { gi: g, ii: found };
      }
    }
    return { gi: Number(gi) || 0, ii: Number(ii) || 0 };
  },

  itemPath(list, gi, ii, itemKey) {
    const pos = this.resolveItemPosition(list, gi, ii, itemKey);
    return list === 'checklist' ? `checklist[${pos.gi}].items[${pos.ii}]` : `extras[${pos.ii}]`;
  },

  findItem(list, gi, ii, itemKey) {
    if (list === 'checklist') {
      const pos = this.resolveItemPosition(list, gi, ii, itemKey);
      const group = this.data.checklist[pos.gi];
      return group ? group.items[pos.ii] : null;
    }
    return this.data.extras[Number(ii)] || null;
  },

  itemRefs() {
    const refs = [];
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      refs.push({ item, itemKey: item.key, list: 'checklist', gi, ii, path: `checklist[${gi}].items[${ii}]` });
    }));
    this.data.extras.forEach((item, ii) => {
      refs.push({ item, list: 'extras', gi: 0, ii, path: `extras[${ii}]` });
    });
    return refs;
  },

  // 照片列表变化后同步各项的绑定照片与照片绑定标记
  syncItemPhotos() {
    const photos = this.data.photos;
    const byItemKey = new Map();
    photos.forEach((photo, index) => {
      const itemKey = photo.itemKey || '';
      if (!itemKey) return;
      if (!byItemKey.has(itemKey)) byItemKey.set(itemKey, []);
      byItemKey.get(itemKey).push(Object.assign({}, photo, { photosIndex: index }));
    });
    const itemNameByKey = new Map();
    this.data.checklist.forEach((group) => group.items.forEach((item) => itemNameByKey.set(item.key, item.name)));
    this.data.extras.forEach((item) => itemNameByKey.set(item.key, item.name));

    const patch = {};
    const nextSignatures = {};
    const last = this.lastBoundSignatures || {};
    const aiMetaKeys = ['aiState', 'aiMessage', 'aiProposal', 'aiCached', 'aiApplied', 'aiReview'];
    const aiDefaults = { aiState: 'idle', aiMessage: '', aiProposal: null, aiCached: false, aiApplied: false, aiReview: '' };
    const apply = (item, path) => {
      const bound = byItemKey.get(item.key) || [];
      const sig = bound.map((photo) => [photo.id, photo.url, photo.caption || '', photo.captionSource || '', photo.locked ? 1 : 0, photo.uploading ? 1 : 0, photo.uploadError ? 1 : 0].join(':')).join('|');
      nextSignatures[item.key] = sig;
      if (last[item.key] !== sig) {
        patch[path + '.boundPhotos'] = bound;
        patch[path + '.photoCount'] = bound.length;
      }
      if (!bound.length && item.aiState === 'loading') {
        aiMetaKeys.forEach((key) => {
          patch[path + '.' + key] = aiDefaults[key];
        });
      }
    };
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => apply(item, `checklist[${gi}].items[${ii}]`)));
    this.data.extras.forEach((item, ei) => apply(item, `extras[${ei}]`));

    const nextPhotoNames = photos.map((photo) => (photo.itemKey ? (itemNameByKey.get(photo.itemKey) || '') : ''));
    const lastPhotoNames = this.lastPhotoNames || [];
    nextPhotoNames.forEach((name, index) => {
      if (lastPhotoNames[index] !== name) patch[`photos[${index}].boundName`] = name;
    });
    this.lastBoundSignatures = nextSignatures;
    this.lastPhotoNames = nextPhotoNames;

    if (Object.keys(patch).length) this.setData(patch, () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); });
    else this.refreshGroupSummaries();
  },

  // 项目离开异常结论时，挂在它名下的预检现场照片一并撤掉；接车外观照与已锁定照片保留。
  photosWithoutItemInspect(photos, itemKeys) {
    const keys = new Set((Array.isArray(itemKeys) ? itemKeys : [itemKeys]).filter(Boolean));
    if (!keys.size) return photos;
    const next = photos.filter((photo) => {
      if (!photo || photo.locked) return true;
      if (!keys.has(photo.itemKey)) return true;
      return (photo.stage || 'inspect') !== 'inspect';
    });
    photos.filter((photo) => photo && photo.photoId && !next.includes(photo)).forEach((photo) => {
      api.deletePendingPhoto(this.data.orderId, photo.photoId).catch(() => {});
    });
    return next.length === photos.length ? photos : next;
  },

  // 路试需不需要由诉求/AI 判定：需要时整组升级为必检，不需要时保持选检（组头标「选检」）。
  roadTestRequired() {
    return !!(this.data.plan && this.data.plan.roadTest && this.data.plan.roadTest.required);
  },

  isRequiredNow(item) {
    if (this.data.isVehicleSchemaV2) {
      if (item.vehiclePlanItem) return !!item.planRequired;
      if (item.vehicleRing) return true;
    }
    if (item.roadItem) return this.roadTestRequired();
    return !!(this.data.precheckMode === 'full' ? item.fullRequired : item.quickRequired);
  },

  // 格式化诊断段视图：附动作中文标签，措辞保持「待排查方向」口径。
  formatDiagnosis(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const directions = (Array.isArray(raw.directions) ? raw.directions : []).map((item, index) => {
      const action = DIAGNOSIS_ACTION_LABELS[item.action] ? item.action : 'instrument';
      return {
        key: `d${index}`,
        title: item.title || '待排查方向',
        rationale: item.rationale || '',
        action,
        actionLabel: DIAGNOSIS_ACTION_LABELS[action],
        actionText: item.actionText || '',
        located: !!item.located,
        confidenceLabel: item.confidence === 'high' ? '倾向较高' : (item.confidence === 'low' ? '待排除' : '参考')
      };
    });
    const roadAdvice = raw.roadTestAdvice || {};
    const info = raw.needMoreInfo || {};
    const needMoreInfo = { needed: !!info.needed, askText: info.askText || '' };
    const roadTestAdvice = { suggested: !!roadAdvice.suggested, reason: roadAdvice.reason || '', optional: true };
    if (!raw.symptomSummary && !directions.length && !needMoreInfo.needed && !roadTestAdvice.suggested && !raw.repairAdvice) {
      return null;
    }
    return {
      symptomSummary: raw.symptomSummary || '',
      directions,
      roadTestAdvice,
      needMoreInfo,
      repairAdvice: raw.repairAdvice || '',
      showRoadPrompt: roadTestAdvice.suggested || needMoreInfo.needed
    };
  },

  // 按物理顺序排列分组（车外 → 舱内/机舱 → 路试 → 举升），路试插队时保留原组对象引用与组内已填内容。
  syncChecklistOrder() {
    if (this.data.isVehicleSchemaV2) return;
    const current = this.data.checklist || [];
    if (!current.length) return;
    const orderIndex = (key) => {
      const idx = PHYSICAL_GROUP_ORDER.indexOf(key);
      return idx < 0 ? PHYSICAL_GROUP_ORDER.length : idx;
    };
    const sorted = current.slice().sort((a, b) => orderIndex(a.group) - orderIndex(b.group));
    const next = sorted.map((group, index) => {
      const code = GROUP_CODES[index] || String(index + 1);
      if (group.code === code) return group;
      return Object.assign({}, group, { code });
    });
    const changed = next.some((group, index) => group !== current[index]);
    if (!changed) return;
    this.setData({ checklist: next }, () => this.refreshGroupSummaries());
  },

  itemMatchesFilter(item, filter) {
    if (filter === 'abnormal') return item.result === 'abnormal';
    if (filter === 'unchecked') return !item.result || item.result === 'unchecked';
    if (filter === 'required') return item.requiredNow && !item.result;
    return true;
  },

  refreshGroupSummaries() {
    const patch = {};
    const filter = this.data.checkFilter;
    const firstGroupsDone = this.firstGroupsReady();
    let all = this.allItems();
    const photos = this.data.photos;
    let abnormalAll = 0;
    let evidenceMissing = 0;
    let naMissing = 0;
    let checked = 0;
    let requiredTotal = 0;
    let requiredChecked = 0;
    let requiredLeft = 0;
    let optionalChecked = 0;
    let visibleCount = 0;

    const evidenceOf = (item) => {
      const photoReady = photos.some((photo) => photo.itemKey === item.key && photo.url && !photo.uploadError);
      const bodyReady = item.symptomOnly ? true : !!(item.bodyPart && String(item.bodyPart).trim());
      const noteReady = !!(item.note && String(item.note).trim());
      const handlingReady = !!item.handling;
      const actionReady = item.v2Item ? !!item.action : true;
      return {
        photoReady,
        bodyReady,
        noteReady,
        handlingReady,
        actionReady,
        evidenceComplete: bodyReady && noteReady && handlingReady && actionReady
      };
    };

    const updateItemState = (item, path, requiredNow, visible, countsProgress) => {
      const evidence = evidenceOf(item);
      if (item.requiredNow !== requiredNow) patch[path + '.requiredNow'] = requiredNow;
      if (item.visible !== visible) patch[path + '.visible'] = visible;
      Object.keys(evidence).forEach((key) => {
        if (item[key] !== evidence[key]) patch[path + '.' + key] = evidence[key];
      });
      if (visible) visibleCount += 1;
      if (countsProgress && item.result) checked += 1;
      if (item.result === 'abnormal') {
        abnormalAll += 1;
        if (!evidence.evidenceComplete) evidenceMissing += 1;
      }
      if (item.result === 'na' && !item.v2Item && !evidence.noteReady) naMissing += 1;
    };

    const aiMap = this.aiInfo();
    const aiOn = this.aiAssistEnabled();
    const hintList = aiOn ? ((this.data.plan && this.data.plan.fixedHints) || []) : [];
    const hintMap = new Map(hintList
      .filter((hint) => hint && hint.fixedItemKey)
      .map((hint) => [hint.fixedItemKey, hint.text || '']));
    const applyAi = (item, path) => {
      const ai = aiMap.get(item.name);
      const nextHint = item.checklistKey ? (hintMap.get(item.checklistKey) || '') : '';
      const next = {
        aiJudgmentId: ai ? ai.judgmentId : '',
        aiReason: ai ? (ai.purpose || ai.why || '') : '',
        aiBeyondFixed: ai ? (ai.beyondFixed || '') : '',
        aiRelatedFixed: ai ? (ai.relatedFixedItemName || '') : '',
        aiMethodLabel: ai ? ai.methodLabel : '',
        aiHint: nextHint,
        aiHintExpanded: nextHint ? (nextHint === item.aiHint ? !!item.aiHintExpanded : false) : false
      };
      Object.keys(next).forEach((key) => {
        if (item[key] !== next[key]) patch[path + '.' + key] = next[key];
      });
    };

    this.data.checklist.forEach((group, gi) => {
      const counts = { normal: 0, abnormal: 0, na: 0, unchecked: 0 };
      let groupRequiredLeft = 0;
      let groupVisible = 0;
      // 路试组常驻显示（位于举升前），不再按需整组隐藏；无需路试时保持选检。
      const hidden = false;
      const workspaceHidden = !!(this.data.isVehicleSchemaV2 && group.step && group.step !== this.data.v2Step);
      if (group.workspaceHidden !== workspaceHidden) patch[`checklist[${gi}].workspaceHidden`] = workspaceHidden;
      if (group.hidden !== hidden) {
        group.hidden = hidden;
        patch[`checklist[${gi}].hidden`] = hidden;
      }
      group.items.forEach((item, ii) => {
        const path = `checklist[${gi}].items[${ii}]`;
        applyAi(item, path);
        if (item.v2Item) {
          const hint = standardHintOf(item, (this.data.intake && this.data.intake.brand) || '');
          if (item.standardHint !== hint) patch[path + '.standardHint'] = hint;
        }
        const switchHidden = !aiOn && !item.checklistKey && !!item.aiJudgmentId;
        if (item.aiSwitchHidden !== switchHidden) {
          item.aiSwitchHidden = switchHidden;
          patch[path + '.aiSwitchHidden'] = switchHidden;
        }
        if (hidden || switchHidden) {
          if (item.hidden !== hidden) {
            item.hidden = hidden;
            patch[path + '.hidden'] = hidden;
          }
          updateItemState(item, path, false, false, false);
          return;
        }
        if (item.hidden !== hidden) {
          item.hidden = hidden;
          patch[path + '.hidden'] = hidden;
        }
        const bucket = item.result === 'na' ? 'na' : (counts[item.result] !== undefined ? item.result : 'unchecked');
        counts[bucket] += 1;
        const requiredNow = this.isRequiredNow(item);
        if (requiredNow) {
          requiredTotal += 1;
          if (item.result) requiredChecked += 1;
          else groupRequiredLeft += 1;
        } else if (item.result) {
          optionalChecked += 1;
        }
        const visible = this.itemMatchesFilter(Object.assign({}, item, { requiredNow }), filter);
        if (visible) groupVisible += 1;
        updateItemState(item, path, requiredNow, visible, true);
      });
      requiredLeft += groupRequiredLeft;
      const total = group.items.filter((item) => !item.aiSwitchHidden).length;
      const activeDone = group.items.filter((item) => !item.aiSwitchHidden && !!item.result).length;
      const summary = this.data.isVehicleSchemaV2
        ? ('正常 ' + counts.normal + ' · 异常 ' + counts.abnormal + (counts.na ? ' · 无此装置 ' + counts.na : '') + (counts.unchecked ? ' · 待检查 ' + counts.unchecked : ''))
        : ('正常 ' + counts.normal + ' · 异常 ' + counts.abnormal + ' · 未检查 ' + counts.unchecked
          + (counts.na ? ' · 不适用 ' + counts.na : ''));
      const groupPercent = total ? Math.round(activeDone / total * 100) : 0;
      const groupPatch = {
        summary,
        activeTotal: total,
        normalCount: counts.normal,
        doneCount: activeDone,
        abnormalCount: counts.abnormal,
        uncheckedCount: counts.unchecked,
        naCount: counts.na,
        requiredLeft: groupRequiredLeft,
        visibleCount: groupVisible,
        percent: groupPercent,
        style: `width: ${groupPercent}%`
      };
      Object.keys(groupPatch).forEach((key) => {
        if (group[key] !== groupPatch[key]) patch[`checklist[${gi}].${key}`] = groupPatch[key];
      });
    });

    const extras = this.data.extras;
    extras.forEach((item, ei) => {
      const path = `extras[${ei}]`;
      applyAi(item, path);
      if (item.v2Item) {
        const hint = standardHintOf(item, (this.data.intake && this.data.intake.brand) || '');
        if (item.standardHint !== hint) patch[path + '.standardHint'] = hint;
      }
      const switchHidden = !aiOn && !!item.aiJudgmentId;
      if (item.aiSwitchHidden !== switchHidden) {
        item.aiSwitchHidden = switchHidden;
        patch[path + '.aiSwitchHidden'] = switchHidden;
      }
    });
    const activeExtras = extras.filter((item) => !item.aiSwitchHidden);
    const symptomCount = activeExtras.filter((item) => item.groupName === SYMPTOM_GROUP_NAME).length;
    const extrasMeta = {
      total: activeExtras.length,
      doneCount: activeExtras.filter((item) => !!item.result).length,
      abnormalCount: activeExtras.filter((item) => item.result === 'abnormal').length,
      visibleCount: 0,
      title: symptomCount && symptomCount === activeExtras.length
        ? SYMPTOM_GROUP_NAME
        : (symptomCount ? '症状检测与其他发现' : '其他发现')
    };
    activeExtras.forEach((item) => {
      const ei = extras.indexOf(item);
      const visible = this.itemMatchesFilter(Object.assign({}, item, { requiredNow: false }), filter);
      if (visible) extrasMeta.visibleCount += 1;
      updateItemState(item, `extras[${ei}]`, false, visible);
    });

    all = this.allItems();
    const total = this.data.checklist.reduce((sum, group) => sum + (group.hidden ? 0 : group.items.filter((item) => !item.aiSwitchHidden).length), 0) + activeExtras.length;
    const shown = all;
    const unchecked = Math.max(total - checked, 0);
    const percent = requiredTotal ? Math.round(requiredChecked / requiredTotal * 100) : 0;
    const issues = [];
    if (requiredLeft) issues.push('必检未选 ' + requiredLeft);
    let hasOdometerPhoto = true;
    let hasFuelPhoto = true;
    let meterEvidenceText = '仪表照片已留证';
    let ringProgressText = '';
    let vehicleProgressText = '';
    if (this.data.isVehicleSchemaV2) {
      const missingPhotos = missingIntakeEvidencePhotos(photos);
      hasOdometerPhoto = !missingPhotos.some((entry) => entry.kind === 'odometer');
      // 油量表选拍：仅记录是否留证，不参与必拍校验与告警。
      hasFuelPhoto = (photos || []).some((p) => p && p.url && !p.uploading && !p.uploadError
        && (p.stage || 'intake') === 'intake' && !p.localOnly
        && ['fuel_level', 'dashboard'].includes(p.evidenceKind));
      // 仪表留证是第 1 页的责任：只卡里程表；一张同屏仪表照同样算已拍，完成预检不再就此拦截。
      if (!hasOdometerPhoto) meterEvidenceText = '里程表未拍（必拍）';
      const ringItems = this.data.checklist.filter((g) => g.workspace === 'intake').reduce((acc, g) => acc.concat(g.items), []);
      const vehicleItems = this.data.checklist.filter((g) => g.workspace === 'vehicle').reduce((acc, g) => acc.concat(g.items), []);
      ringProgressText = `环检 ${ringItems.length} 项 · 异常 ${ringItems.filter((it) => it.result === 'abnormal').length} 项`;
      vehicleProgressText = `本车检测 ${vehicleItems.length} 项 · 异常 ${vehicleItems.filter((it) => it.result === 'abnormal').length} 项`;
      if (this.data.vehicleItemCount !== vehicleItems.length) patch.vehicleItemCount = vehicleItems.length;
    }
    if (evidenceMissing) issues.push('异常证据待补 ' + evidenceMissing);
    if (naMissing) issues.push('不适用原因待填 ' + naMissing);
    let completionHint = '清单已填完，请核对异常项的处理结论';
    if (issues.length) completionHint = issues.join(' · ');
    else if (!abnormalAll) completionHint = '清单已完成，可以提交预检';
    else completionHint = '检查结果已填，请确认异常项处理与证据';

    const progress = {
      checked,
      total,
      percent,
      style: `width: ${percent}%`,
      abnormal: abnormalAll,
      unchecked,
      na: shown.filter((item) => item.result === 'na').length,
      requiredTotal,
      requiredChecked,
      requiredLeft,
      optionalChecked,
      evidenceMissing,
      naMissing
    };
    const oldProgress = this.data.progress || {};
    Object.keys(progress).forEach((key) => {
      if (oldProgress[key] !== progress[key]) patch[`progress.${key}`] = progress[key];
    });
    if (this.data.completionHint !== completionHint) patch.completionHint = completionHint;
    if (this.data.hasOdometerPhoto !== hasOdometerPhoto) patch.hasOdometerPhoto = hasOdometerPhoto;
    if (this.data.hasFuelPhoto !== hasFuelPhoto) patch.hasFuelPhoto = hasFuelPhoto;
    if (this.data.meterEvidenceText !== meterEvidenceText) patch.meterEvidenceText = meterEvidenceText;
    const mileageSummaryText = formatMileageText(this.data.intake && this.data.intake.mileage);
    if (this.data.mileageSummaryText !== mileageSummaryText) patch.mileageSummaryText = mileageSummaryText;
    if (ringProgressText && this.data.ringProgressText !== ringProgressText) patch.ringProgressText = ringProgressText;
    if (vehicleProgressText && this.data.vehicleProgressText !== vehicleProgressText) patch.vehicleProgressText = vehicleProgressText;
    if (this.data.visibleCount !== visibleCount) patch.visibleCount = visibleCount;
    if (JSON.stringify(this.data.extrasMeta) !== JSON.stringify(extrasMeta)) patch.extrasMeta = extrasMeta;

    const filterCounts = {
      all: total + extras.length,
      abnormal: abnormalAll,
      unchecked: shown.filter((item) => !item.result || item.result === 'unchecked').length,
      required: requiredLeft
    };
    const filterDefs = this.data.isVehicleSchemaV2
      ? FILTERS.filter((entry) => entry.key === 'all' || entry.key === 'abnormal')
      : FILTERS;
    const filters = filterDefs.map((entry) => Object.assign({}, entry, { count: filterCounts[entry.key] || 0 }));
    if (JSON.stringify(filters) !== JSON.stringify(this.data.filters)) patch.filters = filters;

    // 未绑定检查项的历史/暂存照片单独保留，避免隐藏统一照片区后无处查看
    const unboundPhotos = this.data.photos
      .map((photo, index) => Object.assign({}, photo, { photosIndex: index }))
      .filter((photo) => !photo.itemKey && !photo.evidenceKind);
    const oldUnbound = this.data.unboundPhotos || [];
    if (unboundPhotos.length !== oldUnbound.length
      || unboundPhotos.some((photo, index) => photo.id !== oldUnbound[index].id
        || photo.url !== oldUnbound[index].url
        || photo.caption !== oldUnbound[index].caption
        || photo.captionSource !== oldUnbound[index].captionSource
        || photo.locked !== oldUnbound[index].locked
        || photo.uploadError !== oldUnbound[index].uploadError)) {
      patch.unboundPhotos = unboundPhotos;
    }
    // 信息登记页字段照片槽：取各用途最新一张；里程/油量共用仪表照（dashboard/odometer/fuel_level）
    const latestSlot = (kinds) => {
      for (let i = photos.length - 1; i >= 0; i -= 1) {
        const p = photos[i];
        if (kinds.indexOf(p.evidenceKind) >= 0) {
          return {
            id: p.id, photosIndex: i, url: p.url || '', previewUrl: p.previewUrl || '',
            uploading: !!p.uploading, uploadError: !!p.uploadError, locked: !!p.locked,
            recognizing: this.isDashboardPhotoRecognizing(p)
          };
        }
      }
      return null;
    };
    const slotSig = (s) => s ? [s.id, s.photosIndex, s.url, s.previewUrl, s.uploading ? 1 : 0, s.uploadError ? 1 : 0, s.locked ? 1 : 0, s.recognizing ? 1 : 0].join(':') : '';
    [['plateSlot', ['plate']], ['vinSlot', ['vin']], ['mileageSlot', ['odometer', 'dashboard']], ['fuelSlot', ['fuel_level', 'dashboard']]].forEach(([key, kinds]) => {
      const next = latestSlot(kinds);
      if (slotSig(next) !== slotSig(this.data[key])) patch[key] = next;
    });
    if (this.data.firstGroupsDone !== firstGroupsDone) patch.firstGroupsDone = firstGroupsDone;
    if (Object.keys(patch).length) this.setData(patch);
    if (typeof this.syncAgentScene === 'function') this.syncAgentScene();
  },

  onFilterChange(event) {
    const filter = event.currentTarget.dataset.filter || 'all';
    if (filter === this.data.checkFilter) return;
    // 切换筛选时展开全部分组，避免匹配项被折叠隐藏
    const patch = { checkFilter: filter };
    this.data.checklist.forEach((group, gi) => {
      if (group.collapsed) patch[`checklist[${gi}].collapsed`] = false;
    });
    this.setData(patch, () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); });
  },

  toggleGroup(event) {
    const dataset = event.currentTarget.dataset;
    let gi = Number(dataset.gi);
    if (dataset.group) {
      const found = this.data.checklist.findIndex((entry) => entry.group === dataset.group);
      if (found >= 0) gi = found;
    }
    const group = this.data.checklist[gi];
    if (!group) return;
    this.setData({ [`checklist[${gi}].collapsed`]: !group.collapsed });
  },

  expandAllGroups() {
    const patch = {};
    this.data.checklist.forEach((group, gi) => {
      if (group.collapsed) patch[`checklist[${gi}].collapsed`] = false;
    });
    if (Object.keys(patch).length) this.setData(patch);
  },

  scrollToItemKey(itemKey) {
    if (!itemKey) return;
    const query = wx.createSelectorQuery();
    query.select('#item-' + itemKey).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((res) => {
      const rect = res && res[0];
      const viewport = res && res[1];
      if (!rect || !viewport) return;
      const top = Math.max(viewport.scrollTop + rect.top - this.data.navOffset, 0);
      wx.pageScrollTo({ scrollTop: top, duration: 260 });
    });
  },

  locateItem(item) {
    if (!item) return;
    const expandAndScroll = () => {
      const patch = {};
      this.data.checklist.forEach((group, gi) => {
        if (group.items.some((entry) => entry.key === item.key) && group.collapsed) {
          patch[`checklist[${gi}].collapsed`] = false;
        }
      });
      this.setData(patch, () => {
        setTimeout(() => this.scrollToItemKey(item.key), 80);
      });
    };
    if (this.data.checkFilter !== 'all') {
      this.setData({ checkFilter: 'all' }, () => {
        this.refreshGroupSummaries();
        expandAndScroll();
      });
    } else {
      expandAndScroll();
    }
  },

  applyBodyPartFromPhotos() {
    const byItemKey = new Map();
    this.data.photos.forEach((photo) => {
      const itemKey = photo.itemKey || '';
      if (itemKey && photo.bodyPart && !byItemKey.has(itemKey)) byItemKey.set(itemKey, photo.bodyPart);
    });
    const patch = {};
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      const bodyPart = byItemKey.get(item.key);
      if (bodyPart && bodyPart !== item.bodyPart) patch[`checklist[${gi}].items[${ii}].bodyPart`] = bodyPart;
    }));
    this.data.extras.forEach((item, ei) => {
      const bodyPart = byItemKey.get(item.key);
      if (bodyPart && bodyPart !== item.bodyPart) patch[`extras[${ei}].bodyPart`] = bodyPart;
    });
    if (Object.keys(patch).length) this.setData(patch);
  },

  // 输入过程中不 setData 回写受控 value：长按删除连发 input 事件时，异步回写旧字符串会让文字删掉又恢复、来回跳动。
  // 新值直接写进 this.data（草稿、校验、照片说明都读这里），依赖显示与统计由各自刷新 setData，外部整段刷新（AI 回填、加载）照常更新输入框。
  setControlledValue(path, value) {
    const tokens = String(path || '').replace(/\[(\d+)\]/g, '.$1').split('.').filter((part) => part !== '');
    if (!tokens.length) return;
    let target = this.data;
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const key = tokens[i];
      if (target[key] === undefined || target[key] === null) target[key] = {};
      target = target[key];
    }
    target[tokens[tokens.length - 1]] = value;
  },

  onFieldInput(event) {
    const field = event.currentTarget.dataset.field;
    const rawValue = event.detail.value;
    let value = rawValue;
    let replaceInputValue = null;
    if (field === 'intake.vin') {
      value = normalizeVin(rawValue).slice(0, 17);
      if (value !== String((this.data.intake || {}).vin || '')) {
        this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
        this.vinDecodePromise = null;
        this.lastDecodedVin = '';
        if (this.data.vinDecoding) this.setData({ vinDecoding: false });
      }
      // 大写/截断后的值与键盘刚输入的不一样时，用 bindinput 返回值直接替换输入框内容，避免 setData 回写引起光标和长按删除跳动。
      if (value !== rawValue) replaceInputValue = value;
    }
    this.setControlledValue(field, value);
    const summaryPatch = {};
    if (field === 'intake.mileage') summaryPatch.mileageSummaryText = formatMileageText(value);
    if (Object.keys(summaryPatch).length) this.setData(summaryPatch);
    this.rememberAgentFocus(null, AGENT_FIELD_LABELS[field] || field, { soon: true });
    if (field === 'intake.demand' || field === 'symptomCondition') this.scheduleAutoPlan();
    if (VEHICLE_MORE_FIELDS.some((key) => key === field)) this.refreshIntakeVehicleMoreSummary();
    validation.clearOnInput(this, event, {
      'intake.plate': 'plate',
      'intake.mileage': 'mileage',
      'intake.demand': 'demand',
      'intake.vin': 'vin'
    });
    if (field === 'fuelLevel' && this.data.isVehicleSchemaV2) {
      if (this.data.fieldErrors && this.data.fieldErrors.fuelLevel) {
        this.setData({ 'fieldErrors.fuelLevel': '' }, () => this.refreshGroupSummaries());
      } else {
        this.refreshGroupSummaries();
      }
    }
    this.schedulePersistDraft();
    return replaceInputValue || undefined;
  },

  onFieldBlur() {
    // 失焦立即同步写本地草稿，避免输完车牌/车架号马上退出时 800ms 异步防抖还没落盘。
    this._lastDraftSignature = null;
    this.flushDraft();
  },

  scanVehicleField(event) {
    const type = event.currentTarget.dataset.type;
    // persist=true（v2 信息登记页）：拍照同时留证上传；v1 旧入口仅识别回填，不落照片。
    const persist = !!event.currentTarget.dataset.persist;
    if (this.data.plateRecognizing || this.data.vinRecognizing || this.data.intakeLocked || this.data.readOnly) return;

    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      // 行驶证、铭牌上的车架号是小字，保留原图分辨率，仅压缩质量后上传，避免细节被压糊。
      sizeType: ['original'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        const handle = (path) => persist ? this.ingestVehiclePhoto(path, type) : this.recognizeVehiclePhoto(path, type);
        wx.compressImage({
          src: file.tempFilePath,
          quality: 85,
          success: (compressed) => handle(compressed.tempFilePath),
          fail: () => handle(file.tempFilePath)
        });
      }
    });
  },

  // 车牌/车架号拍照：留证上传与识别回填并行，识别结果写入输入框后仍可手工修改。
  ingestVehiclePhoto(filePath, type) {
    const config = type === 'plate'
      ? { caption: '车牌留证', bodyPart: '车牌' }
      : { caption: '车架号留证', bodyPart: '车架号' };
    this.queueUploads('photos', [{ tempFilePath: filePath }], 'intake', {
      itemKey: '',
      bodyPart: config.bodyPart,
      evidenceKind: type,
      caption: config.caption,
      captionStatus: 'confirmed'
    });
    this.recognizeVehiclePhoto(filePath, type);
  },

  // 信息登记页字段照片格点击：空格直接拍；已有照片可查看/重拍/删除；上传失败点按重试。
  onFieldPhotoTap(event) {
    const slot = event.currentTarget.dataset.slot;
    const slotData = slot === 'plate' ? this.data.plateSlot
      : (slot === 'vin' ? this.data.vinSlot
        : (slot === 'mileage' ? this.data.mileageSlot : this.data.fuelSlot));
    const locked = this.data.intakeLocked || this.data.readOnly;
    if (slotData && slotData.uploadError) {
      this.retryPhotoUpload({ currentTarget: { dataset: { index: slotData.photosIndex } } });
      return;
    }
    if (slotData && slotData.uploading) return;
    if (slotData && (slotData.previewUrl || slotData.url)) {
      if (locked) { this.previewSlotPhotos(slot); return; }
      wx.showActionSheet({
        itemList: ['查看大图', '再拍一张', '删除照片'],
        success: (res) => {
          if (res.tapIndex === 0) this.previewSlotPhotos(slot);
          else if (res.tapIndex === 1) this.captureFieldPhoto(slot);
          else this.removePhoto({ currentTarget: { dataset: { index: slotData.photosIndex } } });
        }
      });
      return;
    }
    if (locked) return;
    this.captureFieldPhoto(slot);
  },

  captureFieldPhoto(slot) {
    if (this.data.intakeLocked || this.data.readOnly) return;
    if (slot === 'plate' || slot === 'vin') {
      this.scanVehicleField({ currentTarget: { dataset: { type: slot, persist: true } } });
      return;
    }
    // 里程格按里程表留证、油表格按油量表留证；OCR 任一仪表照都同时读里程与油量并回填两框，
    // 若一张照同时读出两项，recognizeDashboardReadings 会把它升级为同屏仪表照（抵两项留证）。
    const kind = slot === 'mileage' ? 'odometer' : 'fuel_level';
    this.addIntakeEvidencePhoto({ currentTarget: { dataset: { kind } } });
  },

  previewSlotPhotos(slot) {
    const kinds = slot === 'plate' ? ['plate']
      : (slot === 'vin' ? ['vin']
        : (slot === 'mileage' ? ['odometer', 'dashboard'] : ['fuel_level', 'dashboard']));
    const urls = this.data.photos
      .filter((p) => kinds.indexOf(p.evidenceKind) >= 0 && (p.previewUrl || p.url))
      .map((p) => p.previewUrl || p.url);
    if (!urls.length) return;
    wx.previewImage({ current: urls[urls.length - 1], urls });
  },

  recognizeVehiclePhoto(filePath, type) {
    const busyKey = type === 'plate' ? 'plateRecognizing' : 'vinRecognizing';
    if (this.data[busyKey] || this.data.plateRecognizing || this.data.vinRecognizing || this.data.intakeLocked) return;
    this.setData({ [busyKey]: true });
    api.recognizeVehicleImage(filePath, type).then((result) => {
      // 一次上传可能同时识别出车牌和车架号（如行驶证），能识别的字段都回填。
      const plate = formatRecognizedPlate(result.plate);
      const vin = normalizeVin(result.vin);
      // 只要求 17 位合法字符，年份码不对也先回填让店员核对，避免识别结果被直接丢弃。
      const validVin = VIN_RE.test(vin) ? vin : '';
      const ownerName = String(result.ownerName || '').trim();
      if (!plate && !validVin) {
        throw new Error(type === 'plate'
          ? '未识别到车牌，请重拍或手工填写'
          : '未识别到完整有效车架号，请重拍或手工核对');
      }
      const patch = {};
      const fillPlate = !!plate && (type === 'plate' || !this.data.intake.plate);
      const fillVin = !!validVin && (type === 'vin' || !this.data.intake.vin);
      // 车主姓名只做补充，不覆盖店员已填写的内容；没识别到就不写。
      const fillOwner = !!ownerName && !this.data.intake.ownerName;
      if (fillPlate) patch['intake.plate'] = plate;
      if (fillOwner) patch['intake.ownerName'] = ownerName;
      if (fillVin && validVin !== this.data.intake.vin) {
        this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
        this.vinDecodePromise = null;
        this.lastDecodedVin = '';
        this.setData({ vinDecoding: false });
        patch['intake.vin'] = validVin;
      }
      this.setData(patch, () => {
        this.schedulePersistDraft();
        if (patch['intake.vin'] && isValidVin(validVin) && hasValidVinCheckDigit(validVin)) this.decodeVinModel({ silent: true });
      });
      // 只提示当前入口对应的字段是否识别成功，另一字段能识别就一并回填。
      const requestedOk = type === 'plate' ? !!plate : !!validVin;
      const extraName = type === 'plate' ? '车架号' : '车牌';
      const extraOk = type === 'plate' ? !!validVin : !!plate;
      if (!requestedOk) {
        wx.showToast({
          title: `已识别${extraName}，${type === 'plate' ? '车牌' : '车架号'}请手工补充`,
          icon: 'none',
          duration: 2600
        });
      } else if (extraOk) {
        wx.showToast({ title: '车牌和车架号已识别', icon: 'none', duration: 2000 });
      } else {
        wx.showToast({
          title: `${type === 'plate' ? '车牌' : '车架号'}已识别，未识别到${extraName}`,
          icon: 'none',
          duration: 2000
        });
      }
    }).catch((error) => {
      wx.showToast({ title: error.message || '识别失败，请手工填写', icon: 'none', duration: 2600 });
    }).finally(() => {
      this.setData({ [busyKey]: false });
    });
  },

  onVinBlur() {
    this._lastDraftSignature = null;
    this.flushDraft();
    if (this.data.intakeLocked) return;
    const vin = normalizeVin(this.data.intake.vin);
    if (!isValidVin(vin) || !hasValidVinCheckDigit(vin) || vin === this.lastDecodedVin) return;
    this.decodeVinModel({ silent: true });
  },

  decodeVinModel(options) {
    const settings = options && options.currentTarget ? {} : (options || {});
    const vin = normalizeVin(this.data.intake.vin);
    if (!isValidVin(vin)) {
      if (!settings.silent) {
        wx.showToast({ title: '请核对 17 位车架号及第 10 位年份码', icon: 'none' });
      }
      return Promise.resolve(null);
    }
    if (!hasValidVinCheckDigit(vin)) {
      if (!settings.silent) {
        wx.showToast({ title: '车架号第 9 位校验位不正确，请核对', icon: 'none' });
      }
      return Promise.resolve(null);
    }
    if (this.data.vinDecoding) return this.vinDecodePromise || Promise.resolve(null);

    const requestSeq = (this.vinRequestSeq || 0) + 1;
    const decodedFields = ['brand', 'model', 'modelYear', 'engineModel', 'chassisCode', 'displacement', 'gearbox'];
    const valuesAtStart = {};
    decodedFields.forEach((field) => { valuesAtStart[field] = this.data.intake[field] || ''; });
    this.vinRequestSeq = requestSeq;
    this.setData({ vinDecoding: true });
    const promise = api.decodeVin(vin).then((result) => {
      if (requestSeq !== this.vinRequestSeq || normalizeVin(this.data.intake.vin) !== vin) return null;
      const model = String(result.model || result.series || '').trim();
      const decoded = Object.assign({}, result, { model });
      const patch = {};
      decodedFields.forEach((field) => {
        const value = String(decoded[field] || '').trim();
        if (value && (this.data.intake[field] || '') === valuesAtStart[field]) {
          patch[`intake.${field}`] = value;
        }
      });
      if (this.data.isVehicleSchemaV2 && result.fuelType) {
        const decodedFuel = normalizeFuelType(result.fuelType);
        if (decodedFuel && decodedFuel !== 'unknown' && (!this.data.fuelType || this.data.fuelType === 'unknown')) {
          patch.fuelType = decodedFuel;
          patch.fuelTypeLabel = fuelTypeLabel(decodedFuel);
        }
      }
      const brand = String(result.brand || '').trim();
      this.lastDecodedVin = vin;
      this.setData(patch, () => {
        this.refreshIntakeVehicleMoreSummary();
      });
      this.schedulePersistDraft();
      if (!settings.silent) wx.showToast({ title: brand || model ? '车型已带出' : '未查到车型，请手工填写', icon: 'none' });
      return result;
    }).catch((error) => {
      if (requestSeq !== this.vinRequestSeq) return null;
      if (!settings.silent || error.statusCode !== 404) {
        wx.showToast({ title: error.message || '未查到车型，请手工填写', icon: 'none', duration: 2600 });
      }
      return null;
    }).finally(() => {
      if (requestSeq === this.vinRequestSeq) {
        this.setData({ vinDecoding: false });
        this.vinDecodePromise = null;
      }
    });
    this.vinDecodePromise = promise;
    return promise;
  },

  // ---------- v2 三页流程：1 信息登记 → 2 环检 → 3 AI 检测 ----------
  setV2Step(step) {
    const nextStep = Math.min(3, Math.max(1, Number(step) || 1));
    this.setData({
      v2Step: nextStep,
      activeWorkspace: nextStep === 3 ? 'vehicle' : 'intake',
      checkFilter: 'all'
    }, () => {
      this.refreshGroupSummaries();
      this.syncAgentScene();
      if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    });
  },

  // 保留旧方法名兼容外部调用：intake 映射到环检页或登记页，vehicle 走第 3 页完整入口规则。
  switchWorkspace(event) {
    const ws = event && event.currentTarget && event.currentTarget.dataset.workspace;
    if (ws === 'vehicle') return this.enterVehicleStep3();
    if (ws === 'intake') return this.setV2Step(2);
  },

  goStep1() {
    if (this._advancing) return;
    this.setV2Step(1);
  },

  goStep2() {
    if (!this.data.isVehicleSchemaV2 || this._advancing) return;
    const forward = this.data.v2Step === 1;
    const editable = !this.data.readOnly && !this.data.intakeLocked;
    if (forward && editable && !this.validateIntake()) return;
    // 仪表留证在第 1 页确认时就校验并精确提示，不留到完成预检才拦截
    if (forward && editable && !this.validateIntakeEvidence()) return;
    // 进下一页前先把接车资料/照片归属/清单落库（A：失败停留当前页提示重试）
    if (forward && editable) {
      this.advanceWithPersist(() => this.setV2Step(2));
      return;
    }
    this.setV2Step(2);
  },

  // 仪表留证校验（第 1 页责任）：只卡里程表照片（油量表选拍）；缺项时定位到仪表拍照区。
  validateIntakeEvidence() {
    const missing = missingIntakeEvidencePhotos(this.data.photos);
    if (!missing.length) return true;
    const errors = missing.map((entry) => ({
      key: `intake_evidence:${entry.kind}`, label: entry.label,
      message: `请拍摄并上传${entry.label}`, target: 'field-v2-evidence', kind: 'intake_evidence'
    }));
    const names = missing.map((entry) => entry.label.replace('照片', ''));
    const group = {
      kind: 'intake_evidence',
      label: `${names[0]}未拍（必拍）`,
      message: `请拍摄并上传${missing[0].label}（必拍）`,
      actionLabel: '去拍摄', count: missing.length, names, safetyCount: 0
    };
    validation.showErrors(this, errors, {
      title: '仪表留证待补齐',
      groups: [group],
      summary: '拍齐并上传成功后再进入下一步',
      beforeScroll: () => new Promise((resolve) => {
        this.setData({ v2Step: 1, activeWorkspace: 'intake', intakeExpanded: true, checkFilter: 'all' }, () => {
          this.refreshGroupSummaries();
          setTimeout(resolve, 100);
        });
      })
    });
    return false;
  },

  goStep3() {
    return this.enterVehicleStep3();
  },

  nextFromStep1() {
    this.goStep2();
  },

  nextFromStep2() {
    return this.enterVehicleStep3();
  },

  goV2Step(event) {
    if (this._advancing) return;
    const step = Number((event && event.currentTarget && event.currentTarget.dataset.step) || 1);
    if (step === this.data.v2Step) return;
    if (step === 3) return this.viewVehicleStep3();
    if (step === 2) return this.goStep2();
    return this.goStep1();
  },

  // 步骤条直接查看 AI 检测页：已有结果或正在生成则即时切页展示，不重复落库/重跑；尚无结果才走完整进入逻辑。
  viewVehicleStep3() {
    const d = this.data;
    const hasResult = d.vehicleGenerating
      || (d.vehicleSession && (d.vehicleSession.analysis || d.vehicleSession.summary))
      || d.vehicleItemCount;
    if (hasResult) {
      this.setData({ v2Step: 3, activeWorkspace: 'vehicle' }, () => {
        this.refreshGroupSummaries();
        if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      });
      return true;
    }
    return this.enterVehicleStep3();
  },

  chooseFuelType(event) {
    if (this.data.readOnly || this.data.intakeLocked || this.data.recordsLocked) return;
    const directValue = event && event.currentTarget && event.currentTarget.dataset.value;
    const applyPick = (picked) => {
      if (!picked) return;
      this.setData({
        fuelType: picked.value,
        fuelTypeLabel: fuelTypeLabel(picked.value)
      }, () => {
        this.schedulePersistDraft();
      });
    };
    if (directValue) {
      applyPick(FUEL_TYPE_OPTIONS.find((opt) => opt.value === directValue));
      return;
    }
    wx.showActionSheet({
      itemList: FUEL_TYPE_OPTIONS.map((opt) => opt.label),
      success: (res) => applyPick(FUEL_TYPE_OPTIONS[res.tapIndex])
    });
  },

  ringAbnormalSummaryText() {
    const ringItems = this.data.checklist
      .filter((g) => g.isRingGroup)
      .reduce((acc, g) => acc.concat(g.items), [])
      .filter((it) => it.result === 'abnormal');
    return ringItems.map((it) => `${it.name}${it.bodyPart ? `（${it.bodyPart}）` : ''}${it.note ? `：${String(it.note).slice(0, 40)}` : ''}`).join('；');
  },

  currentVehicleFacts() {
    const intake = this.data.intake || {};
    return {
      plate: intake.plate || '',
      vin: intake.vin || '',
      brand: intake.brand || '',
      model: intake.model || '',
      modelYear: intake.modelYear || '',
      engineModel: intake.engineModel || '',
      chassisCode: intake.chassisCode || '',
      displacement: intake.displacement || '',
      gearbox: intake.gearbox || '',
      fuelType: this.data.fuelType || 'unknown',
      mileage: intake.mileage || '',
      fuelLevel: this.data.fuelLevel || '',
      demand: intake.demand || '',
      symptomCondition: this.data.symptomCondition || '',
      ringFindings: this.ringAbnormalSummaryText()
    };
  },

  vehicleInputSignature() {
    const snap = buildVehicleRerunSnapshot(this.currentVehicleFacts());
    return JSON.stringify(snap);
  },

  vehicleGenerationLocked() {
    return !!(this.data.readOnly || this.data.intakeLocked || this.data.recordsLocked || this.data.precheckCompleted);
  },

  // 预检 v2 已取消打字 3.5s 自动触发：统一在进入第 3 页按规则判断或点「重新分析」时调用模型。
  scheduleVehicleDetection() {},

  step3PrereqCheck() {
    const intake = this.data.intake || {};
    if (!String(intake.brand || '').trim() && !String(intake.model || '').trim()) {
      return { ok: false, message: '请先填写品牌或车型' };
    }
    if (!String(intake.demand || '').trim()) {
      return { ok: false, message: '请填写车主诉求（例行保养也可直接写例行保养）' };
    }
    return { ok: true, message: '' };
  },

  async enterVehicleStep3() {
    if (!this.data.isVehicleSchemaV2) return false;
    const prereq = this.step3PrereqCheck();
    if (!prereq.ok) {
      wx.showToast({ title: prereq.message, icon: 'none', duration: 2600 });
      this.setData({ v2Step: 1, activeWorkspace: 'intake', intakeExpanded: true }, () => {
        this.refreshGroupSummaries();
        if (!this.data.intakeLocked) this.validateIntake();
        if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      });
      return false;
    }
    const advance = async () => {
      this.setData({ v2Step: 3, activeWorkspace: 'vehicle' }, () => {
        this.refreshGroupSummaries();
        if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      });
      await this.checkVehicleRerunOnEnter();
    };
    // 只读/已锁定无可写内容，直接切页；否则先落库再进 AI 检测页（A：失败停留提示）
    if (this.data.readOnly || this.data.recordsLocked) {
      await advance();
      return true;
    }
    return this.advanceWithPersist(advance);
  },

  analysisSnapshotKey() {
    return `v2_rerun_snapshot_${this.data.orderId || ''}`;
  },

  readAnalysisSnapshot() {
    if (this._analysisSnapshot) return this._analysisSnapshot;
    try {
      const stored = storage.get(this.analysisSnapshotKey());
      if (stored && typeof stored === 'object' && stored.car !== undefined) this._analysisSnapshot = stored;
    } catch (_) { /* 忽略本地读取异常 */ }
    return this._analysisSnapshot || this._loadedSessionSnapshot || null;
  },

  persistAnalysisSnapshot(snap) {
    this._analysisSnapshot = snap;
    try { storage.set(this.analysisSnapshotKey(), snap); } catch (_) { /* 本地存储失败不阻塞 */ }
  },

  checkVehicleRerunOnEnter() {
    if (this.vehicleGenerationLocked()) return;
    const facts = this.currentVehicleFacts();
    const formalAiItems = this.allItems({ includeSwitchHidden: true }).filter((it) => it.vehiclePlanItem);
    const session = this.data.vehicleSession;
    // 生成结果直接写正式清单（status 直接为 accepted）；旧版本 pending 待采用会话视为无可用结果，进页即重跑直出。
    const sessionUsable = !!(session && session.status === 'accepted' && session.items && session.items.length);
    const hasUsableResult = sessionUsable || formalAiItems.length > 0;
    const prevSnap = this.readAnalysisSnapshot()
      || (session && session.facts ? buildVehicleRerunSnapshot(session.facts) : null);
    const decision = shouldRerunVehicleDetection(prevSnap, facts, hasUsableResult);
    if (decision.rerun) {
      return this.runVehicleDetectionGenerate({ force: false, auto: true, rerunReason: decision.reason });
    }
    return Promise.resolve(null);
  },

  async loadVehicleDetectionSession() {
    if (!this.data.isVehicleSchemaV2 || !this.data.orderId || typeof api.getVehicleDetection !== 'function') return;
    try {
      const res = await api.getVehicleDetection(this.data.orderId);
      if (this._aiUnloaded || !this.data.isVehicleSchemaV2) return;
      const session = decorateVehicleSession(res && res.session);
      if (session && session.facts && !this._analysisSnapshot) {
        // 后端会话里有上次生成用的 facts，可作为重跑对比基准
        this._loadedSessionSnapshot = buildVehicleRerunSnapshot(session.facts);
      }
      this.applyVehicleSession(session);
    } catch (error) {
      // 会话读取失败不阻塞手工作业，本地清单照常可填。
    }
  },

  applyVehicleSession(session, extraPatch = {}) {
    const deepList = this.buildVehicleDeepList(session);
    const excludedNames = normalizeVehicleExcludedNames(
      [].concat(this.data.vehicleExcludedNames || [], (session && session.excludedNames) || [])
    );
    const patch = Object.assign({
      vehicleSession: session,
      vehicleDeepList: deepList,
      vehicleExcludedNames: excludedNames,
      vehicleAnalysisModeText: session && session.mode === 'maintenance' ? '保养与隐患检查' : '故障排查分析'
    }, extraPatch);
    // 兼容旧会话/旧库：深度诊断建议名已存在于正式清单但未带「深度诊断」分组标记时，就地归入底部深度诊断组。
    const deepNames = new Set(((session && session.deepSuggestions) || []).map((d) => String(d.name || '').trim()).filter(Boolean));
    const unmarkedDeep = deepNames.size && this.data.isVehicleSchemaV2 && this.data.checklist.some((group) =>
      group.workspace === 'vehicle' && group.group !== 'deep' && (group.items || []).some((it) => it.vehiclePlanItem && deepNames.has(String(it.name || '').trim()))
    );
    if (unmarkedDeep) {
      const ringGroups = this.data.checklist.filter((g) => g.workspace !== 'vehicle');
      const vehicleItems = [];
      this.data.checklist.filter((g) => g.workspace === 'vehicle').forEach((g) => {
        (g.items || []).forEach((it) => vehicleItems.push(Object.assign({}, it, {
          planDeep: !!(it.isVehicleDeep || deepNames.has(String(it.name || '').trim()))
        })));
      });
      patch.checklist = ringGroups.concat(this.buildVehicleGroupsFromSaved(vehicleItems));
    }
    if (unmarkedDeep) {
      this.setData(patch, () => {
        this.syncItemPhotos();
        this.refreshGroupSummaries();
      });
    } else {
      this.setData(patch);
    }
  },

  // 生成结果直写正式清单后，按四分组重建车辆检查项：新结果按分组落位，未包含但已录结论的旧项原样留在原分组。
  applyGeneratedVehicleGroups(session) {
    const items = session && Array.isArray(session.items) ? session.items : [];
    const ringGroups = this.data.checklist.filter((g) => g.workspace !== 'vehicle');
    const vehicleGroups = this.buildVehicleGroupsFromSaved(items);
    const generatedKeys = new Set();
    items.forEach((it) => {
      if (it && it.name) generatedKeys.add(String(it.name).trim());
      if (it && it.key) generatedKeys.add(String(it.key));
    });
    this.data.checklist.filter((g) => g.workspace === 'vehicle').forEach((g) => {
      (g.items || []).forEach((it) => {
        if (!it || !it.vehiclePlanItem) return;
        if (generatedKeys.has(String(it.name || '').trim()) || generatedKeys.has(String(it.checklistKey || ''))) return;
        if (!(it.result && it.result !== 'unchecked')) return;
        const targetKey = it.planGroup || g.group;
        let target = vehicleGroups.find((ng) => ng.group === targetKey);
        if (!target && targetKey === 'deep') {
          target = makeVehicleDeepGroup();
          vehicleGroups.push(target);
        }
        if (!target) target = vehicleGroups.find((ng) => ng.group === g.group) || vehicleGroups[1];
        target.items.push(it);
      });
    });
    vehicleGroups.forEach((group) => {
      if (group.group === 'deep') group.liftRequired = group.items.some((item) => item.liftRequired);
    });
    renumberVehicleGroupItems(vehicleGroups);
    this.setData({ checklist: ringGroups.concat(vehicleGroups) }, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
      this.syncAgentScene();
    });
  },

  async runVehicleDetectionGenerate(options) {
    const opts = (options && options.currentTarget) ? {} : (options || {});
    if (!this.data.isVehicleSchemaV2 || this.vehicleGenerationLocked()) return null;
    if (this.data.vehicleGenerating) {
      if (opts.manual) wx.showToast({ title: '正在分析中，请稍候', icon: 'none' });
      return null;
    }
    const facts = this.currentVehicleFacts();
    if (!(facts.brand || facts.model || facts.vin) || !String(facts.demand || '').trim()) {
      if (!opts.auto) wx.showToast({ title: '请先补齐车型和车主诉求', icon: 'none' });
      return null;
    }
    this._vehicleGenSeq = (this._vehicleGenSeq || 0) + 1;
    const seq = this._vehicleGenSeq;
    this.setData({ vehicleGenerating: true, vehicleGenerateError: '' });
    try {
      const session = await api.generateVehicleDetection(this.data.orderId, {
        facts,
        force: !!opts.force,
        manualFocus: opts.manualFocus !== undefined ? opts.manualFocus : (this.data.vehicleGenerateFocus || ''),
        excludedNames: this.data.vehicleExcludedNames || []
      });
      if (this._aiUnloaded || seq !== this._vehicleGenSeq) return session;
      const decorated = decorateVehicleSession(session);
      if (session && session.facts && session.facts.fuelType && session.facts.fuelType !== 'unknown'
          && this.data.fuelType !== session.facts.fuelType) {
        this.setData({
          fuelType: session.facts.fuelType,
          fuelTypeLabel: fuelTypeLabel(session.facts.fuelType)
        });
      }
      const snapshotFuel = session && session.facts && session.facts.fuelType && session.facts.fuelType !== 'unknown'
        ? session.facts.fuelType
        : facts.fuelType;
      this.persistAnalysisSnapshot(buildVehicleRerunSnapshot(Object.assign({}, facts, { fuelType: snapshotFuel })));
      this.applyVehicleSession(decorated);
      this.applyGeneratedVehicleGroups(decorated);
      if (!opts.auto) {
        wx.showToast({ title: session && session.items && session.items.length ? '本车分析已完成' : '未生成有效检查项，可重试或手动添加', icon: 'none' });
      }
      return session;
    } catch (error) {
      if (this._aiUnloaded || seq !== this._vehicleGenSeq) return null;
      const msg = (error && error.message) || 'AI 分析暂时失败，可重试或手动添加检查项';
      this.setData({ vehicleGenerateError: msg });
      if (!opts.auto) wx.showToast({ title: msg, icon: 'none', duration: 3000 });
      return null;
    } finally {
      if (seq === this._vehicleGenSeq) this.setData({ vehicleGenerating: false });
    }
  },

  manualGenerateVehicleDetection() {
    return this.runVehicleDetectionGenerate({ force: true, manual: true, manualFocus: this.data.vehicleGenerateFocus || '' });
  },

  onVehicleFocusInput(event) {
    this.setData({ vehicleGenerateFocus: (event.detail && event.detail.value) || '' });
  },

  buildVehicleGroupsFromSaved(items) {
    const localItems = this.allItems({ includeSwitchHidden: true });
    const vehicleGroups = VEHICLE_GROUPS.map((g, index) => {
      const prev = this.data.checklist.find((group) => group.group === g.key && group.workspace === 'vehicle');
      return Object.assign({}, prev || {
        group: g.key, groupName: g.name, liftRequired: g.key === 'lift', collapsed: false
      }, {
        groupName: g.name,
        code: 'V' + (index + 1),
        step: 3,
        liftRequired: g.key === 'lift',
        workspace: 'vehicle',
        items: []
      });
    });
    const deepGroup = makeVehicleDeepGroup();
    (items || []).forEach((cand, idx) => {
      const prevLocal = localItems.find((it) => (it.checklistKey && it.checklistKey === cand.key) || (it.vehiclePlanItem && it.name === cand.name));
      const saved = Object.assign({}, cand, {
        id: (prevLocal && prevLocal.id) || cand.itemId || cand.id || '',
        checklistKey: (prevLocal && prevLocal.checklistKey) || cand.checklistKey || cand.key,
        result: (prevLocal && prevLocal.result) || cand.result || '',
        handling: (prevLocal && prevLocal.handling) || cand.handling || '',
        note: prevLocal && prevLocal.note !== undefined ? prevLocal.note : (cand.note || ''),
        bodyPart: prevLocal && prevLocal.bodyPart ? prevLocal.bodyPart : (cand.bodyPart || cand.part || ''),
        guideExpanded: !!(prevLocal && prevLocal.guideExpanded),
        planDeep: isDeepPlanItem(prevLocal) || isDeepPlanItem(cand)
      });
      const view = makeVehiclePlanItemView(saved, this.data.liftDone, this.data.readOnly, this.data.recordsLocked, '');
      const target = view.planGroup === 'deep'
        ? deepGroup
        : (vehicleGroups.find((g) => g.group === view.planGroup) || vehicleGroups[1]);
      target.items.push(view);
    });
    if (deepGroup.items.length) {
      deepGroup.liftRequired = deepGroup.items.some((item) => item.liftRequired);
      vehicleGroups.push(deepGroup);
    }
    renumberVehicleGroupItems(vehicleGroups);
    return vehicleGroups;
  },

  // 采纳后滚动定位到正式车辆检查清单，确保店员立刻看到已采用的项。
  scrollToVehicleChecklist() {
    if (typeof wx.createSelectorQuery !== 'function') return;
    const query = wx.createSelectorQuery().in(this);
    query.select('#v2-vehicle-checklist').boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((res) => {
      const rect = res && res[0];
      const viewport = res && res[1];
      if (rect && viewport && typeof wx.pageScrollTo === 'function') {
        wx.pageScrollTo({ scrollTop: Math.max(viewport.scrollTop + rect.top - 90, 0), duration: 240 });
      }
    });
  },

  // 非拆件深度诊断的免费/收费选择允许在正式执行前来回修改：
  // 免费做 = 已加入检查清单的深度项；收费做 = 本机记一笔待报价选择，返回预检页仍能看到已选状态并可改。
  readDeepChoices() {
    if (!this.data.orderId) return {};
    const raw = storage.get(`zhejian_deep_choice_${this.data.orderId}`, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  },

  writeDeepChoices(map) {
    if (!this.data.orderId) return;
    const key = `zhejian_deep_choice_${this.data.orderId}`;
    if (map && Object.keys(map).length) storage.set(key, map);
    else storage.remove(key);
  },

  markDeepChoicePaid(name, note) {
    if (!this.data.orderId || !name) return;
    const choices = this.readDeepChoices();
    choices[name] = { mode: 'paid', note: note || '' };
    this.writeDeepChoices(choices);
    storage.remove(`zhejian_deep_advice_revoke_${this.data.orderId}`);
  },

  clearDeepChoice(name) {
    const choices = this.readDeepChoices();
    if (!choices[name]) return null;
    const prev = choices[name];
    delete choices[name];
    this.writeDeepChoices(choices);
    return prev;
  },

  // 深度建议始终保留在底部卡片上：已加入检查清单的显示「已选免费做」，记过收费选择的显示「已选收费做」，
  // 另一按钮变成「改为…」供修改；普通正式项与建议同名时仍隐藏建议避免重复。
  buildVehicleDeepList(session) {
    const choices = this.readDeepChoices();
    const formalByName = new Map();
    this.allItems({ includeSwitchHidden: true })
      .filter((it) => it.vehiclePlanItem)
      .forEach((it) => {
        const n = String(it.name || '').trim();
        if (n && !formalByName.has(n)) formalByName.set(n, it);
      });
    return ((session && session.deepSuggestions) || []).map((d) => {
      const n = String(d.name || '').trim();
      const formal = formalByName.get(n);
      if (formal && !isDeepPlanItem(formal)) return null;
      const paid = !!(choices[n] && choices[n].mode === 'paid');
      return Object.assign({}, d, { choice: formal ? 'free' : (paid ? 'paid' : '') });
    }).filter(Boolean);
  },

  syncVehicleDeepList() {
    if (!this.data.vehicleSession) return;
    const next = this.buildVehicleDeepList(this.data.vehicleSession);
    this.setData({ vehicleDeepList: next });
  },

  findDeepFreeItem(name) {
    const target = String(name || '').trim();
    if (!target) return null;
    for (let gi = 0; gi < this.data.checklist.length; gi += 1) {
      const group = this.data.checklist[gi];
      if (!group || group.workspace !== 'vehicle') continue;
      const items = group.items || [];
      for (let ii = 0; ii < items.length; ii += 1) {
        const item = items[ii];
        if (item && item.vehiclePlanItem && isDeepPlanItem(item) && String(item.name || '').trim() === target) {
          return { gi, ii, item, group };
        }
      }
    }
    return null;
  },

  // 免费改为收费：把未锁定深度检查项从清单移除，恢复为待选择状态；已填的结果随撤销一并移除。
  dropDeepFreeSuggestion(name) {
    const found = this.findDeepFreeItem(name);
    if (!found) return true;
    const { gi, item, group } = found;
    if (item.locked) return false;
    const items = (group.items || [])
      .filter((entry) => entry.key !== item.key)
      .map((entry, i) => Object.assign({}, entry, { seq: String(i + 1).padStart(2, '0') }));
    const photos = this.photosWithoutItemInspect(this.data.photos, item.key);
    const patch = { [`checklist[${gi}].items`]: items };
    if (photos !== this.data.photos) patch.photos = photos;
    this.setData(patch, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.syncVehicleDeepList();
      this.schedulePersistDraft();
    });
    return true;
  },

  // 非拆件免费深度诊断：门店决定免费做，直接加入本次检查清单（无需车主授权）。
  async addFreeDeepSuggestion(event) {
    const session = this.data.vehicleSession;
    const name = String((event && event.currentTarget && event.currentTarget.dataset.name) || '').trim();
    if (!session || !name || this.data.readOnly || this.data.intakeLocked || this.data.recordsLocked || this.data.vehicleAdopting) return;
    const currentEntry = (this.data.vehicleDeepList || []).find((d) => String(d.name || '').trim() === name);
    if (currentEntry && currentEntry.choice === 'free') {
      wx.showToast({ title: '当前已选免费做', icon: 'none' });
      return;
    }
    const prevChoice = this.readDeepChoices()[name];
    const wasPaid = !!(prevChoice && prevChoice.mode === 'paid');
    this.setData({ vehicleAdopting: true });
    try {
      const res = await api.adoptVehicleDetection(this.data.orderId, {
        sessionId: session.id,
        items: [],
        deepNames: [name],
        appendOnly: true,
        facts: this.currentVehicleFacts()
      });
      const nextSession = decorateVehicleSession((res && res.session) || session);
      if (!(Number(res && res.adoptedCount) > 0)) {
        wx.showToast({ title: '未加入，请重试', icon: 'none', duration: 3000 });
        return;
      }
      this._deepRemovalPending = false;
      if (wasPaid) {
        this.clearDeepChoice(name);
        const adviceKey = `zhejian_deep_advice_${this.data.orderId}`;
        const pendingAdvice = storage.get(adviceKey, null);
        if (pendingAdvice && String(pendingAdvice.name || '') === name) storage.remove(adviceKey);
        const revokedNote = (prevChoice && prevChoice.note) || (pendingAdvice && pendingAdvice.note) || '';
        storage.set(`zhejian_deep_advice_revoke_${this.data.orderId}`, { name, note: revokedNote });
      }
      let formalSource = null;
      try {
        const freshOrder = await api.getOrder(this.data.orderId);
        formalSource = (freshOrder.inspectionItems || []).filter((it) => it.planSource === VEHICLE_PLAN_SOURCE);
      } catch (_) { /* 读取失败退回本地+会话合并 */ }
      if (!formalSource) {
        const map = new Map();
        this.allItems({ includeSwitchHidden: true }).filter((it) => it.vehiclePlanItem).concat(nextSession.items).forEach((it) => {
          const k = it.checklistKey || it.key;
          if (k && !map.has(k)) map.set(k, it);
        });
        formalSource = Array.from(map.values());
      }
      // 本次免费加入（及同会话其他）深度诊断项显式标为深度项，统一置底展示，不依赖后端分组名回传。
      const deepNames = new Set(((nextSession && nextSession.deepSuggestions) || []).map((d) => String(d.name || '').trim()).filter(Boolean));
      formalSource = (formalSource || []).map((it) => (deepNames.has(String(it.name || '').trim())
        ? Object.assign({}, it, { planDeep: true })
        : it));
      const ringGroups = this.data.checklist.filter((g) => g.workspace !== 'vehicle');
      const vehicleGroups = this.buildVehicleGroupsFromSaved(formalSource);
      this.setData({ checklist: ringGroups.concat(vehicleGroups) }, () => {
        this.applyVehicleSession(nextSession);
        this.syncItemPhotos();
        this.refreshGroupSummaries();
        this.schedulePersistDraft();
      });
      // 加入后保持在当前滚动位置，不主动滚回检查清单顶部（深度建议卡在清单下方，滚走会让店员丢失操作位置）。
      wx.showToast({ title: wasPaid ? '已改为免费做' : '已加入检查项', icon: 'none' });
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '加入失败，请重试', icon: 'none', duration: 3000 });
    } finally {
      this.setData({ vehicleAdopting: false });
    }
  },

  // 非拆件收费深度诊断：范围说明带入报价首行「深度诊断/拆检费」，金额留空由门店填，车主确认报价后才授权执行。
  // 收费授权随主报价发给车主确认，主报价要求预检已完成：点击时先按「完成预检」同一套口径校验并落库，
  // 不满足就定位缺口拦住（不写缓存、不跳页），避免进了报价页到发送给车主时才被服务端打回。
  async chargeDeepSuggestion(event) {
    const name = String((event && event.currentTarget && event.currentTarget.dataset.name) || '').trim();
    const found = (this.data.vehicleDeepList || []).find((d) => d.name === name);
    if (!found || !this.data.orderId) return;
    if (this.data.saving || this._chargingDeep) return;
    const wasFree = found.choice === 'free' || !!this.findDeepFreeItem(name);
    if (wasFree && !this.dropDeepFreeSuggestion(name)) return;
    if (wasFree) this._deepRemovalPending = true;
    if (!this.data.precheckCompleted) {
      this.syncLiftAutoUnchecked();
      if (!this.validateIntake()) return;
      if (this.data.isVehicleSchemaV2 && !this.validateIntakeEvidence()) return;
      if (!this.validateCompletion()) return;
      this._chargingDeep = true;
      this.setData({ saving: true });
      try {
        const abnormalCount = this.allItems().filter((item) => item.result === 'abnormal').length;
        await this.saveAll({
          inspectState: 'done',
          complete: true,
          timelineText: abnormalCount ? ('预检完成，' + abnormalCount + ' 项异常需处理') : '预检完成'
        });
        this.clearDraft();
        this._deepRemovalPending = false;
        this.setData({ precheckCompleted: true, saving: false });
      } catch (error) {
        this._chargingDeep = false;
        this.setData({ saving: false });
        wx.showToast({ title: (error && error.message) || '保存失败，请重试', icon: 'none', duration: 3000 });
        return;
      }
      this._chargingDeep = false;
    } else if (this._deepRemovalPending) {
      // 预检已完成时从免费改收费：先落库移除刚加的检查项，成功后才允许去报价。
      this._chargingDeep = true;
      this.setData({ saving: true });
      try {
        await this.saveAll();
        this._deepRemovalPending = false;
        this.setData({ saving: false });
      } catch (error) {
        this._chargingDeep = false;
        this.setData({ saving: false });
        wx.showToast({ title: (error && error.message) || '保存失败，请重试', icon: 'none', duration: 3000 });
        return;
      }
      this._chargingDeep = false;
    }
    const note = `非拆件深度诊断建议：${found.name}（${found.guideText}${found.purpose ? `；目的：${found.purpose}` : ''}${found.estimatedTime ? `；预计耗时：${found.estimatedTime}` : ''}）`;
    try { storage.set(`zhejian_deep_advice_${this.data.orderId}`, { note, name: found.name }); } catch (_) { /* 忽略 */ }
    this.markDeepChoicePaid(found.name, note);
    this.syncVehicleDeepList();
    wx.navigateTo({ url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId) });
  },

  markRingAllNormal() {
    if (this.data.readOnly || this.data.recordsLocked) return;
    const gi = this.data.checklist.findIndex((g) => g.isRingGroup);
    if (gi < 0) return;
    const group = this.data.checklist[gi];
    const patch = {};
    group.items.forEach((item, ii) => {
      if (item.result !== 'normal' && !item.locked) {
        const path = `checklist[${gi}].items[${ii}]`;
        patch[path + '.result'] = 'normal';
        patch[path + '.handling'] = '';
        patch[path + '.handlingLabel'] = '';
        patch[path + '.handlingDescription'] = '';
        patch[path + '.invalid'] = false;
        patch[path + '.errorText'] = '';
      }
    });
    if (Object.keys(patch).length) {
      this.setData(patch, () => {
        this.refreshGroupSummaries();
        this.schedulePersistDraft();
      });
    }
    wx.showToast({ title: '环检留证已标为正常，如有异常可再改', icon: 'none' });
  },

  toggleVehicleItemRequired(event) {
    if (this.vehicleGenerationLocked()) return;
    const itemKey = event.currentTarget.dataset.itemKey;
    const pos = this.resolveItemPosition('checklist', 0, 0, itemKey);
    const item = this.data.checklist[pos.gi] && this.data.checklist[pos.gi].items[pos.ii];
    if (!item || !item.vehiclePlanItem || item.locked) return;
    const next = !item.planRequired;
    if (next && item.planMethod === 'lift') {
      wx.showToast({ title: '举升项不设为重点必查，保持常规项即可', icon: 'none' });
      return;
    }
    const path = `checklist[${pos.gi}].items[${pos.ii}]`;
    this.setData({
      [`${path}.planRequired`]: next,
      [`${path}.quickRequired`]: next,
      [`${path}.fullRequired`]: next
    }, () => {
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    });
  },

  // 正式车辆检查项「怎么查 / 依据」默认收起，点名称（或箭头）展开/收起。
  toggleVehicleItemGuide(event) {
    const itemKey = event.currentTarget.dataset.itemKey;
    const pos = this.resolveItemPosition('checklist', 0, 0, itemKey);
    const item = this.data.checklist[pos.gi] && this.data.checklist[pos.gi].items[pos.ii];
    if (!item || !item.vehiclePlanItem) return;
    if (!item.vehicleGuide && !item.vehicleReason) return;
    this.setData({ [`checklist[${pos.gi}].items[${pos.ii}].guideExpanded`]: !item.guideExpanded });
  },

  removeVehiclePlanItem(event) {
    // 填了结果也能删，方便店员纠正误点；已锁定的报价后记录仍不可删。
    if (this.data.readOnly || this.data.intakeLocked || this.data.recordsLocked) return;
    const itemKey = event.currentTarget.dataset.itemKey;
    const pos = this.resolveItemPosition('checklist', 0, 0, itemKey);
    const group = this.data.checklist[pos.gi];
    const item = group && group.items[pos.ii];
    if (!item || !item.vehiclePlanItem || item.locked) return;
    const isDeep = isDeepPlanItem(item);
    const items = group.items
      .filter((entry) => entry.key !== item.key)
      .map((entry, i) => Object.assign({}, entry, { seq: String(i + 1).padStart(2, '0') }));
    // 记入排除名单：重新分析不再把被删项推荐回来（同时同步到最近会话，跨设备生效）。
    // 深度诊断项被删只是撤销「免费做」，不能拉黑建议，否则无法改选收费做。
    const nextExcluded = isDeep
      ? normalizeVehicleExcludedNames(this.data.vehicleExcludedNames || [])
      : normalizeVehicleExcludedNames([].concat(this.data.vehicleExcludedNames || [], [item.name]));
    const photos = this.photosWithoutItemInspect(this.data.photos, item.key);
    const patch = {
      [`checklist[${pos.gi}].items`]: items,
      vehicleExcludedNames: nextExcluded
    };
    if (photos !== this.data.photos) patch.photos = photos;
    this.setData(patch, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      if (isDeep) this.syncVehicleDeepList();
      this.schedulePersistDraft();
    });
    if (isDeep) return;
    try {
      if (this.data.orderId && typeof api.excludeVehicleDetection === 'function') {
        Promise.resolve(api.excludeVehicleDetection(this.data.orderId, { names: [item.name] })).catch(() => {});
      }
    } catch (_) { /* 同步失败不阻塞本地移除，下次生成请求仍会带上本地排除名单 */ }
  },

  onModeChange(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const mode = event.currentTarget.dataset.mode;
    if (!mode || mode === this.data.precheckMode) return;
    this.setData({ precheckMode: mode }, () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); });
  },

  toggleIntake() {
    this.setData({ intakeExpanded: !this.data.intakeExpanded });
  },

  toggleIntakeMore() {
    this.setData({ intakeMoreExpanded: !this.data.intakeMoreExpanded });
  },

  toggleIntakeVehicleMore() {
    this.setData({ intakeVehicleMoreExpanded: !this.data.intakeVehicleMoreExpanded });
  },

  refreshIntakeVehicleMoreSummary() {
    const intake = this.data.intake || {};
    const summary = [
      intake.displacement,
      intake.engineModel,
      intake.chassisCode,
      intake.gearbox
    ].map((value) => String(value || '').trim()).filter(Boolean).join(' · ');
    if (summary !== this.data.intakeVehicleMoreSummary) {
      this.setData({ intakeVehicleMoreSummary: summary });
    }
  },

  belongingOptionsFromText(text) {
    const selected = String(text || '').split(/[、，,；;\n]/).map((entry) => entry.trim()).filter(Boolean);
    return this.data.belongingOptions.map((option) => Object.assign({}, option, {
      selected: selected.includes(option.label)
    }));
  },

  toggleBelonging(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const options = this.data.belongingOptions.slice();
    if (!options[index]) return;
    options[index] = Object.assign({}, options[index], { selected: !options[index].selected });
    // 前几项表示「车上有这个物品」，最后一项「贵重物品已带走」是独立状态；
    // 不能和物品用顿号连在一起，否则读起来像「所有列出的物品均已带走」。
    const statusLabel = '贵重物品已带走';
    const items = options.filter((option) => option.selected && option.label !== statusLabel).map((option) => option.label);
    const statusSelected = options.some((option) => option.label === statusLabel && option.selected);
    const custom = String(this.data.belongings || '')
      .split(/[、，,；;\n]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry && entry !== statusLabel && !this.data.belongingOptions.some((option) => option.label === entry));
    const parts = [];
    const itemText = items.concat(custom).join('、');
    if (itemText) parts.push(itemText);
    if (statusSelected) parts.push(statusLabel);
    this.setData({
      belongingOptions: options,
      belongings: parts.join('；')
    });
    this.schedulePersistDraft();
  },

  onBelongingsInput(event) {
    this.setControlledValue('belongings', event.detail.value);
    this.rememberAgentFocus(null, AGENT_FIELD_LABELS.belongings);
    this.schedulePersistDraft();
  },

  onLiftChange() {
    // 「车辆已举升」开关已移除：不再切换举升状态，也不再按举升状态锁定或回退检查项结论。
    if (this.data.liftDone !== true) this.setData({ liftDone: true });
  },

  // 举升开关已移除：保留空实现兼容旧调用。
  syncLiftAutoUnchecked() {},

  onLiftTap() {},

  setResult(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (!item || item.locked) return;
    this.rememberAgentFocus(item, 'result');
    const result = dataset.result;
    if (item.liftBlocked && (result === 'normal' || result === 'abnormal')) {
      wx.showToast({ title: '未举升时该项只能记未检查或不适用', icon: 'none' });
      return;
    }
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    // v2 三态覆盖全部情况，点当前结果不清空，只收起编辑态；旧版保留再次点击取消。
    const nextResult = item.v2Item ? result : (item.result === result ? '' : result);
    const patch = {};
    patch[path + '.result'] = nextResult;
    if (item.v2Item) patch[path + '.resultEditing'] = false;
    // 店员动手选过之后不再是系统自动记的未检，举升后不会自动清空。
    patch[path + '.autoUnchecked'] = false;
    if (nextResult === 'abnormal') {
      if (!item.handling) patch[path + '.handling'] = item.defaultAction || 'suggest';
    } else {
      patch[path + '.handling'] = '';
      patch[path + '.action'] = '';
      patch[path + '.actionLabel'] = '';
      patch[path + '.actionReady'] = false;
    }
    const nextHandling = patch[path + '.handling'] !== undefined ? patch[path + '.handling'] : item.handling;
    patch[path + '.handlingLabel'] = nextHandling ? handlingLabel(nextHandling) : '';
    patch[path + '.handlingDescription'] = nextHandling ? ((HANDLING_META[nextHandling] || {}).desc || '') : '';
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    // 店员动手改过，AI 的重点标记随之取消；口述代记的「按口述」标记也一样。
    if (item.aiReview) patch[path + '.aiReview'] = '';
    if (item.oral) patch[path + '.oral'] = false;
    if (item.result === 'abnormal' && nextResult !== 'abnormal') {
      const photos = this.photosWithoutItemInspect(this.data.photos, item.key);
      if (photos !== this.data.photos) patch.photos = photos;
    }
    this.setData(patch, () => { this.syncItemPhotos(); this.refreshGroupSummaries(); this.schedulePersistDraft(); this.schedulePlanAfterFindingsChange(); });
  },

  // 正常/本车无此装置默认收起，点右上角结果徽标展开三态与测量项以便修改。
  toggleResultEditing(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset || {};
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (!item || item.locked) return;
    if (item.result !== 'normal' && item.result !== 'na') return;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    this.setData({ [path + '.resultEditing']: !item.resultEditing });
  },

  setHandling(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (!item || item.locked) return;
    this.rememberAgentFocus(item, 'handling');
    const handling = dataset.handling;
    if (!handling || item.handling === handling) return;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    const patch = {
      [path + '.handling']: handling,
      [path + '.handlingLabel']: handlingLabel(handling),
      [path + '.handlingDescription']: (HANDLING_META[handling] || {}).desc || ''
    };
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    if (item.aiReview) patch[path + '.aiReview'] = '';
    this.setData(patch, () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); });
  },

  onItemMeasureInput(event) {
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    const measure = String(event.detail.value || '').slice(0, 40);
    this.setControlledValue(path + '.measure', measure);
    if (item && item.invalid) {
      this.setData({ [path + '.invalid']: false, [path + '.errorText']: '' });
    }
    this.refreshGroupSummaries();
    this.schedulePersistDraft();
  },

  setAction(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (!item || item.locked) return;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    const next = item.action === dataset.action ? '' : dataset.action;
    const patch = {};
    patch[path + '.action'] = next;
    patch[path + '.actionLabel'] = next ? actionLabel(next) : '';
    patch[path + '.actionReady'] = !!next;
    if (item.invalid && item.action) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.setData(patch, () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); });
  },

  onItemNoteInput(event) {
    const dataset = event.currentTarget.dataset;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (item) this.rememberAgentFocus(item, 'note');
    const note = event.detail.value;
    this.setControlledValue(path + '.note', note);
    const patch = {};
    if (item && item.aiReview) patch[path + '.aiReview'] = '';
    if (item && item.result === 'abnormal') {
      const caption = [String(item.bodyPart || '').trim(), note.trim()].filter(Boolean).join(' · ');
      this.data.photos.forEach((photo, index) => {
        if (photo.itemKey === item.key && photo.captionSource !== 'manual') {
          patch[`photos[${index}].caption`] = caption;
          patch[`photos[${index}].captionStatus`] = caption ? 'confirmed' : 'pending';
          patch[`photos[${index}].captionSource`] = 'auto';
        }
      });
    }
    if (item && item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    const after = () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); this.schedulePlanAfterFindingsChange(); };
    if (Object.keys(patch).length) this.setData(patch, after);
    else after();
  },

  onItemBodyPartInput(event) {
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    if (!item) return;
    this.rememberAgentFocus(item, 'bodyPart');
    const value = event.detail.value;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii, dataset.itemKey);
    this.setControlledValue(path + '.bodyPart', value);
    const patch = {};
    if (item.aiReview) patch[path + '.aiReview'] = '';
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.data.photos.forEach((photo, index) => {
      if (photo.itemKey === item.key) {
        patch[`photos[${index}].bodyPart`] = value;
        if (photo.captionSource !== 'manual') {
          const note = String(item.note || '').trim();
          patch[`photos[${index}].caption`] = note ? [value.trim(), note].filter(Boolean).join(' · ') : value.trim();
          patch[`photos[${index}].captionStatus`] = 'confirmed';
          patch[`photos[${index}].captionSource`] = 'auto';
        }
      }
    });
    const after = () => { this.refreshGroupSummaries(); this.schedulePersistDraft(); };
    if (Object.keys(patch).length) this.setData(patch, after);
    else after();
  },

  goPrecheckReport() {
    if (!this.data.orderId) return;
    wx.navigateTo({ url: '/pages/precheck-report/index?id=' + this.data.orderId });
  },

  // 仪表照片上传成功后静默 OCR：读出里程/油量就后台带出供 AI 与报告使用，读不出也不打扰店员（照片本身即留证）。
  // 只识别当前还缺的字段：已填/已识别出的那一项不再重复识别也不覆盖；识别状态按新照片单独标记，不影响已识别完的旧照片。
  isDashboardPhotoRecognizing(photo) {
    return !!(photo && photo.localPath && this._ocrDashPending && this._ocrDashPending.has(photo.localPath));
  },

  collectMissingDashboardFields() {
    const fields = [];
    const mileage = String((this.data.intake && this.data.intake.mileage) || '').trim();
    const fuel = String(this.data.fuelLevel || '').trim();
    if (!mileage) fields.push('mileage');
    if (!fuel) fields.push('fuelLevel');
    return fields;
  },

  applyDashboardRecognizingState() {
    const pending = this._ocrDashPending || new Map();
    let needMileage = false;
    let needFuel = false;
    pending.forEach((fields) => {
      if (fields.indexOf('mileage') >= 0) needMileage = true;
      if (fields.indexOf('fuelLevel') >= 0) needFuel = true;
    });
    const active = pending.size > 0;
    const text = !active ? ''
      : (needMileage && needFuel ? '正在自动读取里程与油量…'
        : (needMileage ? '正在自动读取里程…' : '正在自动读取油量…'));
    const patch = {};
    if (this.data.dashboardRecognizing !== active) patch.dashboardRecognizing = active;
    if (this.data.dashboardRecognizingText !== text) patch.dashboardRecognizingText = text;
    if (Object.keys(patch).length) this.setData(patch);
    this.refreshGroupSummaries();
  },

  recognizeDashboardReadings(kind, localPath) {
    if (!localPath || typeof api.recognizeVehicleImage !== 'function') return;
    this._ocrDashPending = this._ocrDashPending || new Map();
    if (this._ocrDashPending.has(localPath)) return;
    const fields = this.collectMissingDashboardFields();
    if (!fields.length) return;
    this._ocrDashPending.set(localPath, fields);
    this.applyDashboardRecognizingState();
    Promise.resolve(api.recognizeVehicleImage(localPath, kind, fields))
      .then((res) => {
        if (!this.data.isVehicleSchemaV2) return;
        const patch = {};
        const mileageBlank = !String((this.data.intake && this.data.intake.mileage) || '').trim();
        const fuelBlank = !String(this.data.fuelLevel || '').trim();
        const hasMileage = fields.indexOf('mileage') >= 0 && !!(res && res.mileage) && mileageBlank;
        const hasFuel = fields.indexOf('fuelLevel') >= 0 && !!(res && res.fuelLevel) && fuelBlank;
        if (hasMileage) patch['intake.mileage'] = String(res.mileage);
        if (hasFuel) patch.fuelLevel = String(res.fuelLevel).slice(0, 30);
        // 一张照同时读出里程与油量：升级为同屏仪表照，抵两项留证，里程/油量两个照片格都显示它。
        if (hasMileage && hasFuel) {
          const idx = this.data.photos.findIndex((p) => p.localPath === localPath);
          const target = idx >= 0 ? this.data.photos[idx] : null;
          if (target && target.evidenceKind !== 'dashboard') {
            patch[`photos[${idx}].evidenceKind`] = 'dashboard';
            patch[`photos[${idx}].caption`] = '进店里程 / 油量留证';
            patch[`photos[${idx}].bodyPart`] = '仪表里程与油量';
          }
        }
        if (Object.keys(patch).length) {
          this.setData(patch, () => {
            this.refreshGroupSummaries();
            this.schedulePersistDraft();
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this._ocrDashPending) this._ocrDashPending.delete(localPath);
        this.applyDashboardRecognizingState();
      });
  },

  addIntakeEvidencePhoto(event) {
    if (this.data.readOnly || this.data.intakeLocked) return;
    const kind = event.currentTarget.dataset.kind;
    if (!['dashboard', 'belongings', 'odometer', 'fuel_level'].includes(kind)) return;
    const config = kind === 'dashboard'
      ? { caption: '进店里程 / 油量留证', bodyPart: '仪表里程与油量' }
      : (kind === 'odometer'
        ? { caption: '进店里程表留证', bodyPart: '里程表' }
        : (kind === 'fuel_level'
          ? { caption: '进店油量/电量表留证', bodyPart: '油量/电量表' }
          : { caption: '随车物品交接留证', bodyPart: '随车物品' }));
    wx.chooseMedia({
      count: kind === 'belongings' ? 3 : 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).map((file) => ({ tempFilePath: file.tempFilePath }));
        this.queueUploads('photos', files, 'intake', {
          itemKey: '',
          bodyPart: config.bodyPart,
          evidenceKind: kind,
          caption: config.caption,
          captionStatus: 'confirmed'
        });
      }
    });
  },

  addItemPhoto(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const itemKey = dataset.itemKey;
    if (!itemKey) return;
    const item = this.allItems().find((entry) => entry.key === itemKey);
    const bodyPart = (item && item.bodyPart) || dataset.bodyPart || '';
    const note = item ? String(item.note || '').trim() : '';
    const caption = [String(bodyPart).trim(), note].filter(Boolean).join(' · ');
    wx.chooseMedia({
      count: 3,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).map((file) => ({ tempFilePath: file.tempFilePath }));
        this.queueUploads('photos', files, 'inspect', {
          itemKey,
          bodyPart,
          caption,
          captionStatus: caption ? 'confirmed' : 'pending',
          captionSource: caption ? 'auto' : ''
        });
      }
    });
  },

  addItem() {
    if (this.data.readOnly) return;
    const self = this;
    wx.showModal({
      title: '追加新发现',
      editable: true,
      placeholderText: '例如：右后减震器渗油',
      confirmText: '添加',
      success(res) {
        if (!res.confirm) return;
        const name = (res.content || '').trim();
        if (!name) {
          wx.showToast({ title: '请填写新发现名称', icon: 'none' });
          return;
        }
        if (self.allItems().some((item) => item.name === name)) {
          wx.showToast({ title: '这个检查项已在清单中', icon: 'none' });
          return;
        }
        const extras = self.data.extras.concat([makeItemView({
          key: 'new_' + Date.now(),
          name,
          groupName: '其他发现',
          entry: null,
          saved: null,
          seq: '+' + String(self.data.extras.length + 1).padStart(2, '0'),
          v2Item: !!self.data.isVehicleSchemaV2
        })]);
        self.setData({ extras }, () => {
          self.refreshGroupSummaries();
          self.schedulePersistDraft();
          const added = extras[extras.length - 1];
          self.locateItem(added);
        });
      }
    });
  },

  queueUploads(listKey, files, stage, options) {
    if (!files.length) return;
    const opts = options || {};
    const list = this.data[listKey].slice();
    const queued = files.map((file, index) => ({
      id: 'new_' + listKey + '_' + Date.now() + '_' + index,
      url: '',
      previewUrl: file.tempFilePath,
      localPath: file.tempFilePath,
      caption: opts.caption || '',
      hasCaption: !!opts.caption,
      captionStatus: opts.captionStatus || 'pending',
      stage,
      itemKey: opts.itemKey || '',
      bodyPart: opts.bodyPart || '',
      captionSource: opts.captionSource || '',
      evidenceKind: opts.evidenceKind || '',
      isNew: true,
      uploading: true,
      uploadError: false,
      locked: false
    }));
    this.setData({ [listKey]: list.concat(queued) }, () => {
      queued.forEach((photo) => this.startPhotoUpload(listKey, photo));
      if (listKey === 'photos') this.syncItemPhotos();
    });
  },

  // 单张照片的上传任务：选图、草稿恢复、手动重试都走这里。
  pendingUploadMeta(photo) {
    const stage = photo.stage === 'intake' ? 'intake' : 'inspect';
    return {
      orderId: this.data.orderId,
      stage,
      pendingRef: itemPendingRef(photo.itemKey, stage),
      bodyPart: photo.bodyPart || ''
    };
  },

  startPhotoUpload(listKey, photo) {
    this.uploadTasks = this.uploadTasks || new Map();
    const task = api.uploadImage(photo.localPath, photo.stage === 'intake' ? 'intake' : 'inspection', this.pendingUploadMeta(photo)).then((uploaded) => {
      const current = this.data[listKey];
      const index = current.findIndex((item) => item.id === photo.id);
      if (index < 0) return null;
      this.setData({
        [`${listKey}[${index}].url`]: uploaded.url,
        [`${listKey}[${index}].key`]: uploaded.key,
        [`${listKey}[${index}].photoId`]: uploaded.id || '',
        [`${listKey}[${index}].pendingRef`]: uploaded.pendingRef || '',
        [`${listKey}[${index}].previewUrl`]: uploaded.previewUrl || uploaded.url,
        [`${listKey}[${index}].uploading`]: false,
        [`${listKey}[${index}].uploadError`]: false
      }, () => {
        if (listKey === 'photos') {
          this.syncItemPhotos();
          const uploadedPhoto = current[index];
          if (uploadedPhoto && uploadedPhoto.itemKey) this.scheduleAutoItemRecognition(uploadedPhoto.itemKey);
          if (this.data.isVehicleSchemaV2 && photo.stage === 'intake'
              && ['dashboard', 'odometer', 'fuel_level'].includes(photo.evidenceKind)) {
            this.recognizeDashboardReadings(photo.evidenceKind, photo.localPath);
          }
        }
        this.schedulePersistDraft();
      });
      return uploaded;
    }).catch((error) => {
      const current = this.data[listKey];
      const index = current.findIndex((item) => item.id === photo.id);
      if (index >= 0) {
        this.setData({
          [`${listKey}[${index}].uploading`]: false,
          [`${listKey}[${index}].uploadError`]: true
        }, () => {
          if (listKey === 'photos') this.syncItemPhotos();
          this.schedulePersistDraft();
        });
      }
      throw error;
    }).finally(() => {
      this.uploadTasks.delete(photo.id);
    });
    this.uploadTasks.set(photo.id, task);
    task.catch(() => {});
  },

  // 草稿恢复：把上次没上传完的照片重新排队上传；临时文件已被清理的丢弃并提示重拍。
  restorePendingPhotos(listKey, entries) {
    const list = (this.data[listKey] || []).slice();
    const restored = [];
    let missing = 0;
    (entries || []).forEach((entry, index) => {
      if (!entry || !entry.localPath) return;
      if (!tempFiles.exists(entry.localPath)) {
        missing += 1;
        return;
      }
      restored.push(Object.assign({}, entry, {
        id: entry.id || ('new_' + listKey + '_' + Date.now() + '_' + index),
        url: '',
        key: '',
        previewUrl: entry.previewUrl || entry.localPath,
        isNew: true,
        uploading: true,
        uploadError: false,
        locked: false
      }));
    });
    if (restored.length) {
      this.setData({ [listKey]: list.concat(restored) }, () => {
        restored.forEach((photo) => this.startPhotoUpload(listKey, photo));
        if (listKey === 'photos') this.syncItemPhotos();
      });
    }
    if (missing) {
      wx.showToast({ title: `有 ${missing} 张照片没能恢复，请重新拍摄`, icon: 'none', duration: 2600 });
    }
    return restored.length;
  },

  retryPhoto(listKey, index, photo, silent) {
    if (!photo || !photo.localPath || photo.uploading) return;
    this.setData({
      [`${listKey}[${index}].uploading`]: true,
      [`${listKey}[${index}].uploadError`]: false
    });
    this.uploadTasks = this.uploadTasks || new Map();
    const task = api.uploadImage(photo.localPath, photo.stage === 'intake' ? 'intake' : 'inspection', this.pendingUploadMeta(photo)).then((uploaded) => {
      this.setData({
        [`${listKey}[${index}].url`]: uploaded.url,
        [`${listKey}[${index}].key`]: uploaded.key,
        [`${listKey}[${index}].photoId`]: uploaded.id || '',
        [`${listKey}[${index}].pendingRef`]: uploaded.pendingRef || '',
        [`${listKey}[${index}].previewUrl`]: uploaded.previewUrl || uploaded.url,
        [`${listKey}[${index}].uploading`]: false,
        [`${listKey}[${index}].uploadError`]: false
      }, () => {
        if (listKey === 'photos') {
          this.syncItemPhotos();
          const uploadedPhoto = this.data[listKey][index];
          if (uploadedPhoto && uploadedPhoto.itemKey) this.scheduleAutoItemRecognition(uploadedPhoto.itemKey);
          if (this.data.isVehicleSchemaV2 && photo.stage === 'intake'
              && ['dashboard', 'odometer', 'fuel_level'].includes(photo.evidenceKind)) {
            this.recognizeDashboardReadings(photo.evidenceKind, photo.localPath);
          }
        }
        this.schedulePersistDraft();
      });
      return uploaded;
    }).catch((error) => {
      this.setData({
        [`${listKey}[${index}].uploading`]: false,
        [`${listKey}[${index}].uploadError`]: true
      }, () => {
        if (listKey === 'photos') this.syncItemPhotos();
        this.schedulePersistDraft();
      });
      if (!silent) wx.showToast({ title: error.message || '图片上传失败', icon: 'none' });
      throw error;
    }).finally(() => {
      this.uploadTasks.delete(photo.id);
    });
    this.uploadTasks.set(photo.id, task);
    task.catch(() => {});
  },

  retryPhotoUpload(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.retryPhoto('photos', index, this.data.photos[index], false);
  },

  retryFailedUploads() {
    if (this.data.readOnly) return;
    this.data.photos.forEach((photo, index) => {
      if (photo.uploadError && photo.localPath && !photo.uploading) {
        this.retryPhoto('photos', index, photo, true);
      }
    });
  },

  onPhotoImageError(event) {
    const { list, index } = event.currentTarget.dataset;
    const detail = event.detail || {};
    console.warn('[inspect] image load failed', { list, index, errMsg: detail.errMsg || '' });
    wx.showToast({ title: '图片加载失败，请截图反馈', icon: 'none', duration: 2500 });
  },

  previewPhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const list = this.data.photos;
    const current = list[index];
    if (!current) return;
    const urls = list.map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    const currentUrl = current.previewUrl || current.url;
    if (!urls.length || !currentUrl) return;
    wx.previewImage({ current: currentUrl, urls });
  },

  captionDisplayPatch(index, patch) {
    const result = {};
    const values = Object.assign({}, patch);
    if (Object.prototype.hasOwnProperty.call(values, 'caption')) values.hasCaption = !!values.caption;
    Object.keys(values).forEach((key) => {
      result[`photos[${index}].${key}`] = values[key];
    });
    (this.data.unboundPhotos || []).forEach((photo, unboundIndex) => {
      if (photo.photosIndex !== index) return;
      Object.keys(values).forEach((key) => {
        result[`unboundPhotos[${unboundIndex}].${key}`] = values[key];
      });
    });
    return result;
  },

  onCaptionInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const current = this.data.photos[index];
    if (!current || current.locked) return;
    const caption = event.detail.value;
    const next = {
      caption,
      hasCaption: !!caption,
      captionStatus: caption ? 'confirmed' : 'pending',
      captionSource: 'manual'
    };
    Object.assign(current, next);
    (this.data.unboundPhotos || []).forEach((photo) => {
      if (photo.photosIndex === index) Object.assign(photo, next);
    });
    this.schedulePersistDraft();
  },

  noop() {},

  itemRefByKey(itemKey) {
    return this.itemRefs().find((ref) => ref.item.key === itemKey) || null;
  },

  nextAiRequest(ownerKey) {
    this._aiRequestSeq = this._aiRequestSeq || {};
    this._aiRequestSeq[ownerKey] = (this._aiRequestSeq[ownerKey] || 0) + 1;
    return {
      seq: this._aiRequestSeq[ownerKey],
      generation: this._aiGeneration || 0
    };
  },

  isAiRequestCurrent(ownerKey, request) {
    return !this._aiUnloaded
      && (this._aiGeneration || 0) === request.generation
      && this._aiRequestSeq
      && this._aiRequestSeq[ownerKey] === request.seq;
  },

  updateItemAi(ref, values, callback) {
    const patch = {};
    Object.keys(values).forEach((key) => {
      patch[ref.path + '.' + key] = values[key];
    });
    this.setData(patch, callback);
  },

  // AI 识别覆盖本检查项的全部现场照片：多张一起分析，输出综合意见。
  collectItemPhotos(ref) {
    const itemKey = ref.item.key;
    const candidates = this.data.photos.filter((photo) => photo.itemKey === itemKey);
    if (!candidates.length) return { error: '请先上传一张现场照片' };
    if (candidates.some((photo) => photo.uploading)) return { error: '照片正在上传，请稍候' };
    const ready = candidates.filter((photo) => photo.url && !photo.uploadError);
    if (!ready.length) return { error: '请先重试上传照片' };
    return { photos: ready.slice(0, MAX_AI_PHOTOS), total: ready.length };
  },

  recognizeItem(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset || {};
    const ref = this.itemRefByKey(dataset.itemKey);
    if (!ref || ref.item.locked || ref.item.aiState === 'loading') return;
    const collected = this.collectItemPhotos(ref);
    if (collected.error) {
      wx.showToast({ title: collected.error, icon: 'none' });
      return;
    }
    this.runItemRecognition(ref, collected, !!dataset.force);
  },

  // 开关开启时：异常项照片上传成功后自动识别（同组连续多张 600ms 合并为一次），不覆盖已填内容，失败回落手工填写。
  scheduleAutoItemRecognition(itemKey) {
    // 页面照片自动识别已移除：识别与诊断统一走右下角悬浮「AI 助手」对话框，避免后台占算力与打扰。
    return;
    this._autoPhotoTimers = this._autoPhotoTimers || {};
    if (this._autoPhotoTimers[itemKey]) clearTimeout(this._autoPhotoTimers[itemKey]);
    this._autoPhotoTimers[itemKey] = setTimeout(() => {
      delete this._autoPhotoTimers[itemKey];
      this.runAutoItemRecognition(itemKey);
    }, 600);
  },

  runAutoItemRecognition(itemKey) {
    if (!this.aiAssistEnabled() || this.data.readOnly) return;
    const ref = this.itemRefByKey(itemKey);
    if (!ref || ref.item.locked || ref.item.result !== 'abnormal') return;
    if (ref.item.aiState === 'loading') return;
    const candidates = this.data.photos.filter((photo) => photo.itemKey === itemKey);
    if (candidates.some((photo) => photo.uploading)) return;
    const collected = this.collectItemPhotos(ref);
    if (collected.error) return;
    const stamp = collected.photos.map((photo) => photo.key || photo.url || photo.id).join('|');
    this._autoRecognizedStamps = this._autoRecognizedStamps || {};
    if (this._autoRecognizedStamps[itemKey] === stamp) return;
    this._autoRecognizedStamps[itemKey] = stamp;
    this.runItemRecognition(ref, collected, false);
  },

  runItemRecognition(ref, collected, force) {
    const ownerKey = ref.item.key;
    this._autoRecognizedStamps = this._autoRecognizedStamps || {};
    this._autoRecognizedStamps[ownerKey] = collected.photos.map((photo) => photo.key || photo.url || photo.id).join('|');
    const request = this.nextAiRequest(ownerKey);
    const count = collected.photos.length;
    const partial = collected.total > count ? `（仅识别前 ${count} 张）` : '';
    this.updateItemAi(ref, {
      aiState: 'loading',
      aiMessage: (count > 1 ? `正在综合识别 ${count} 张照片的部位、现象与建议…` : '正在识别部位、现象与建议…') + partial,
      aiProposal: null,
      aiCached: false,
      aiApplied: false
    });
    const item = ref.item;
    api.suggestPhotoCaption(this.data.orderId, {
      photos: collected.photos.map((photo) => ({
        photoId: photo.isNew ? '' : (photo.id || ''),
        url: photo.url
      })),
      force: !!force,
      context: {
        itemName: item.name || '',
        bodyPart: item.bodyPart || '',
        note: item.note || '',
        symptomOnly: !!item.symptomOnly
      }
    }).then((result) => {
      if (!this.isAiRequestCurrent(ownerKey, request)) return;
      const currentRef = this.itemRefByKey(ownerKey);
      if (!currentRef) return;
      if (!result || result.unclear) {
        // 照片里看不出异常：只在 AI 卡片位置提示补拍或手写，不写入也不清空已填内容。
        this.updateItemAi(currentRef, {
          aiState: 'notice',
          aiMessage: (result && result.message) || '照片里看不出明显异常，请补拍异常部位特写，或直接手写现象说明',
          aiProposal: null
        });
        return;
      }
      this.applyRecognitionResult(currentRef, result);
    }).catch((error) => {
      if (!this.isAiRequestCurrent(ownerKey, request)) return;
      const currentRef = this.itemRefByKey(ownerKey);
      if (!currentRef) return;
      this.updateItemAi(currentRef, {
        aiState: 'error',
        aiMessage: error.message || '暂时无法识别，请直接手工填写'
      });
    });
  },

  // AI 回填部位/现象或采用 AI 建议后，自动生成的说明默认已确认，不要求店员再点确认；手填说明不覆盖。
  withAutoPhotoCaption(patch, itemKey, bodyPart, note, photos) {
    const caption = [String(bodyPart || '').trim(), String(note || '').trim()].filter(Boolean).join(' · ');
    if (!caption) return;
    const update = (photo) => {
      if (!photo || photo.itemKey !== itemKey) return photo;
      if (photo.captionSource === 'manual') return photo;
      if (photo.caption === caption && photo.captionStatus === 'confirmed') return photo;
      return Object.assign({}, photo, {
        caption,
        hasCaption: true,
        captionStatus: 'confirmed',
        captionSource: 'auto'
      });
    };
    if (Array.isArray(photos)) {
      photos.forEach((photo, index) => { photos[index] = update(photo); });
      return;
    }
    (this.data.photos || []).forEach((photo, index) => {
      const next = update(photo);
      if (next === photo) return;
      patch[`photos[${index}].caption`] = caption;
      patch[`photos[${index}].hasCaption`] = true;
      patch[`photos[${index}].captionStatus`] = 'confirmed';
      patch[`photos[${index}].captionSource`] = 'auto';
    });
  },

  applyRecognitionResult(ref, result) {
    const item = ref.item;
    const patch = {};
    const aiBodyPart = String(result.bodyPart || '').trim();
    const aiNote = String(result.note || '').trim();
    // 图片里能看清异常：直接把可见异常部位和现象描述写入输入框，不再让店员手动点采用建议。
    // 症状型项不填部位：AI 只识别并描述症状。
    if (!item.symptomOnly && aiBodyPart) {
      patch[ref.path + '.bodyPart'] = aiBodyPart;
    }
    if (aiNote) {
      patch[ref.path + '.note'] = aiNote;
    }
    const finalBodyPart = patch[ref.path + '.bodyPart'] !== undefined
      ? String(patch[ref.path + '.bodyPart'] || '')
      : String(item.bodyPart || '').trim();
    const finalNote = patch[ref.path + '.note'] !== undefined
      ? String(patch[ref.path + '.note'] || '')
      : String(item.note || '').trim();
    this.withAutoPhotoCaption(patch, item.key, finalBodyPart, finalNote);

    const hasFill = !!(aiBodyPart || aiNote);
    if (hasFill && item.invalid) {
      patch[ref.path + '.invalid'] = false;
      patch[ref.path + '.errorText'] = '';
    }

    if (!item.symptomOnly && aiBodyPart) {
      this.data.photos.forEach((photo, index) => {
        if (photo.itemKey === item.key) patch[`photos[${index}].bodyPart`] = aiBodyPart;
      });
    }

    let message = result.cached ? '已填入上次识别结果，请核对后提交' : '已填入，请核对后提交';
    if (!hasFill) {
      message = item.symptomOnly ? '未识别出可填内容，请补充症状描述' : '未识别出可填内容，请补充具体部位和现象说明';
    } else if (!item.symptomOnly && !finalBodyPart) {
      message = '已填入现象说明，请补充具体部位';
    } else if (!finalNote) {
      message = '已填入部位，请补充看到的情况和处理建议';
    }

    Object.assign(patch, {
      [ref.path + '.aiState']: hasFill ? 'success' : 'notice',
      [ref.path + '.aiMessage']: message,
      [ref.path + '.aiProposal']: null,
      [ref.path + '.aiCached']: !!result.cached,
      [ref.path + '.aiApplied']: true
    });
    this.setData(patch, () => {
      this.refreshGroupSummaries();
      this.syncItemPhotos();
      this.schedulePersistDraft();
      this.schedulePlanAfterFindingsChange();
    });
  },

  // ---------- 对话式 AI 助手：AI 直接把内容应用到页面，留证与安全项标记待确认 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  // 对话加载完成后把每条回复的应用结果接回来：重新进入页面后仍能处理待选择的冲突。
  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantPlans = this.assistantPlans || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      if (message.applied.plan) this.assistantPlans[message.id] = message.applied.plan;
      // 撤回快照随回复存回来：重新进入页面后「撤回这次改动」仍然可用。
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  buildAssistantContext() {
    const plate = (this.data.intake && this.data.intake.plate) || '';
    return {
      plate: plate.includes('待登记') ? '' : plate,
      // 举升状态与哪些项要举升后才能查：模型据此判断举升组能不能下结论。
      liftDone: !!this.data.liftDone,
      // 口头补录要接在页面已有内容后面，这两项得让模型看得见现在填的是什么。
      // 车主诉求空着也要明说，模型才判断得出要不要给追问选项。
      fields: [
        { key: 'intake.demand', label: '车主诉求', value: String((this.data.intake || {}).demand || '').trim() },
        { key: 'intake.symptomCondition', label: '故障出现时间与条件', value: String(this.data.symptomCondition || '').trim() },
        { key: 'intake.ownerPhone', label: '联系电话', value: String((this.data.intake || {}).ownerPhone || '').trim() },
        { key: 'belongings', label: '随车物品', value: String(this.data.belongings || '').trim() }
      ],
      items: this.allItems()
        .map((item) => ({
          name: item.name,
          checklistKey: item.checklistKey || '',
          result: item.result || '',
          // 已有记录的部位与说明也要带上：店员说「不是划痕，是泥渍」时，AI 才知道原来写的是什么。
          bodyPart: item.bodyPart || '',
          note: item.note || '',
          safety: !!item.safety,
          liftRequired: !!item.liftRequired
        }))
    };
  },

  async onAssistantApply(event) {
    if (this.data.readOnly) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    // 店员要求撤销上一次的改动：按那次的快照恢复，本次回复只说明撤回结果。
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '相关记录已恢复原样'}`
          : outcome.reason
      }, outcome.done ? 'undo' : undefined);
      return;
    }
    // 这次一并给出的编排先记下来：诉求与页面不一致时，等店员采用新结论后再落地。
    this.assistantPlans = this.assistantPlans || {};
    if (result.plan) this.assistantPlans[messageId] = result.plan;
    const applied = await this.applyAssistantDraft(
      result,
      Array.isArray(detail.photos) ? detail.photos : [],
      messageId
    );
    // 应用结果回到对话里，让店员看到 AI 改了页面上的哪些内容。
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({ seq: this.assistantSeq, messageId }, applied.summary);
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    this.assistantSummaries[messageId] = summary;
    this.assistantConflicts[messageId] = applied.conflicts;
    // 撤回快照留在本地：重新进入页面时也能从服务端读回来。
    if (summary.undo) this.assistantUndo[messageId] = summary.undo;
    this.setData({
      assistantApplied: summary,
      assistantContext: this.buildAssistantContext()
    });
    // 应用结果同时存回服务端这条回复上，下次打开对话仍能看到；有实际填入时才写审计。
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  // 店员对「结论不一致」的条目做出选择：采用新结论就写回页面，保留原结论只更新状态。
  async onAssistantResolve(event) {
    if (this.data.readOnly) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const conflictId = detail.conflictId || '';
    const list = (this.assistantConflicts || {})[messageId] || [];
    const conflict = list.find((entry) => entry.id === conflictId);
    if (!conflict || conflict.status !== 'pending') return;

    if (detail.decision === 'accept') {
      const blocked = await this.applyAssistantConflict(conflict, messageId);
      // 写不回页面时保持待选状态，并告诉店员原因。
      if (blocked) {
        wx.showToast({ title: blocked, icon: 'none' });
        return;
      }
      conflict.status = 'accepted';
    } else {
      conflict.status = 'kept';
    }

    const undo = this.assistantUndoOf(messageId);
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({}, (this.assistantSummaries || {})[messageId] || {}, {
      seq: this.assistantSeq,
      messageId,
      conflicts: list
    });
    // 采用了新结论就是真的改了页面：这条回复出现「撤回这次改动」，撤回后回到原值。
    if (detail.decision === 'accept' && undo
      && (undo.fields.length || undo.items.length || undo.photoUrls.length || undo.lift)) {
      summary.undoable = true;
      summary.undo = undo;
    }
    this.assistantSummaries[messageId] = summary;
    this.setData({
      assistantApplied: summary,
      assistantContext: this.buildAssistantContext()
    });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
  },

  // 采用新结论：写回对应字段或检查项；写不回去时返回原因。
  async applyAssistantConflict(conflict, messageId) {
    if (conflict.kind === 'field') {
      const path = conflict.field;
      if (!path) return '这条内容已失效';
      const locked = RECORDS_FIELD_PATHS.includes(path)
        ? this.data.recordsLocked
        : this.data.intakeLocked;
      if (locked) return '已锁定，不能修改';
      // 接车信息的改判也要能撤回：先记下原来的值。
      const previous = path.indexOf('intake.') === 0
        ? String((this.data.intake || {})[path.slice(7)] || '')
        : String(this.data[path] || '');
      const undo = this.assistantUndoOf(messageId);
      if (!undo.fields.some((entry) => entry.path === path)) {
        undo.fields.push({ path, value: previous });
      }
      this.assistantUndo[messageId] = undo;
      if (path === 'intake.vin') {
        this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
        this.vinDecodePromise = null;
        this.lastDecodedVin = '';
      }
      this.setData(Object.assign(
        { [path]: conflict.value },
        path === 'belongings' ? { belongingOptions: this.belongingOptionsFromText(conflict.value) } : null
      ));
      this.refreshIntakeVehicleMoreSummary();
      this.schedulePersistDraft();
      if (path === 'intake.demand' || path === 'symptomCondition') {
        // 采用新诉求：存进接车单，再按这份诉求落地这次给出的编排。
        await this.saveAssistantIntake();
        const plan = (this.assistantPlans || {})[messageId];
        if (plan) await this.landAssistantPlan(plan);
      }
      return '';
    }

    const ref = this.itemRefs().find((entry) => (conflict.checklistKey && entry.item.checklistKey === conflict.checklistKey)
      || (conflict.name && entry.item.name === conflict.name));
    if (!ref) return '清单里已找不到这一项';
    if (ref.item.locked) return '这一项已锁定，不能修改';
    if (ref.item.liftBlocked) return '这一项需要举升后才能记录';

    const patch = {};
    // 采用新结论也算改判：先记下改动前的原值，店员事后一样能撤回。
    const undo = this.assistantUndoOf(messageId);
    this.recordAssistantUndoItem(undo, ref.item);
    const photosForFill = conflict.result === 'abnormal' && conflict.photoUrl ? this.data.photos.slice() : null;
    this.fillAssistantItem(patch, ref, {
      result: conflict.result,
      bodyPart: conflict.bodyPart,
      note: conflict.note
    }, { overwrite: true, photos: photosForFill });
    if (conflict.result !== 'abnormal') {
      const nextPhotos = this.photosWithoutItemInspect(this.data.photos, ref.item.key);
      if (nextPhotos !== this.data.photos) patch.photos = nextPhotos;
    }
    if (conflict.result === 'abnormal' && conflict.photoUrl) {
      const nextPhotos = photosForFill || this.data.photos.slice();
      this.attachAssistantPhoto(nextPhotos, {
        url: conflict.photoUrl,
        previewUrl: conflict.photoPreviewUrl || conflict.photoUrl
      }, ref.item.key, conflict);
      patch.photos = nextPhotos;
    }
    this.assistantUndo[messageId] = undo;
    this.setData(patch, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    });
    return '';
  },

  // 对话框填入的诉求与故障条件存进接车单：编排按这份内容落地。
  async saveAssistantIntake() {
    if (this.data.intakeLocked || !this.data.orderId) return;
    try {
      const saved = await api.updateOrder(this.data.orderId, {
        demand: String(this.data.intake.demand || '').trim(),
        symptomCondition: this.data.symptomCondition || '',
        draft: true
      });
      if (saved && saved.updatedAt) this.syncDraftOrderUpdatedAt(saved.updatedAt);
      // 同一份诉求已由对话框编排过，页面不再重复编排。
      this._lastAutoPlanSignature = this.planInputSignature();
    } catch (error) {
      // 保存失败不阻塞这次应用；店员保存预检时会再存一次。
    }
  },

  // 对话框这次给出的编排：按现有口径落地到同一份清单，先落地结论才挂得上。
  async landAssistantPlan(plan) {
    const source = plan && typeof plan === 'object' ? plan : null;
    const checks = source && Array.isArray(source.checks) ? source.checks : [];
    const hints = source && Array.isArray(source.hints) ? source.hints : [];
    const roadTest = source ? source.roadTest || null : null;
    const draft = source ? { checks, hints, roadTest } : null;
    if (!draft || (!draft.checks.length && !draft.hints.length && !draft.roadTest)) return { text: '', skipped: '' };
    if (this.planReadOnly()) return { text: '', skipped: '检测清单已锁定，不能再编排' };
    // 编排接口返回的是清单里的累计编排：只回执本轮真正新增的项目，已有编排不重复报。
    const beforeChecks = new Set([
      ...(((this.data.plan || {}).checks) || [])
        .filter((check) => !check.deleted)
        .map((check) => check.name),
      ...((this.data.extras || []).map((item) => item.name))
    ].filter(Boolean));
    const beforeHints = new Set((((this.data.plan || {}).fixedHints) || [])
      .map((hint) => `${hint.fixedItemKey}|${hint.text}`));
    const beforeRoad = !!((this.data.plan || {}).roadTest || {}).decided
      && !!((this.data.plan || {}).roadTest || {}).required;
    try {
      const view = await api.generatePrecheckPlan(this.data.orderId, {
        plan: { checks: draft.checks, hints: draft.hints, roadTest: draft.roadTest || null }
      });
      this.applyPlan(view);
      const names = (((view || {}).checks) || [])
        .filter((check) => !check.deleted && check.name && !beforeChecks.has(check.name))
        .map((check) => check.name);
      const newHints = (((view || {}).fixedHints) || [])
        .filter((hint) => hint && hint.fixedItemKey && !beforeHints.has(`${hint.fixedItemKey}|${hint.text}`));
      const road = view && view.roadTest && view.roadTest.decided ? view.roadTest : null;
      const parts = [];
      if (names.length) {
        const shown = names.slice(0, 2).map((name) => (name.length > 18 ? `${name.slice(0, 18)}…` : name));
        const more = names.length > shown.length ? '等' : '';
        parts.push(`已编排 ${names.length} 项：${shown.join('、')}${more}`);
      }
      if (newHints.length) {
        const fixedNames = [...new Set(newHints.map((hint) => hint.fixedItemName || hint.fixedItemKey))];
        const shown = fixedNames.slice(0, 2).map((name) => `「${name.length > 14 ? `${name.slice(0, 14)}…` : name}」`).join('、');
        const more = fixedNames.length > 2 ? '等' : '';
        parts.push(`${parts.length ? '并' : '已'}在${shown}${more}下加提示`);
      }
      // 只在本次真的变为需要路试时才回执；不需要路试、或早就安排过路试，都不再占一行。
      if (road && road.required === true && !beforeRoad) parts.push(parts.length ? '并安排路试' : '已安排路试');
      return { text: parts.join('；'), skipped: '' };
    } catch (error) {
      return { text: '', skipped: `检测清单编排未完成（${(error && error.message) || '稍后重试'}）` };
    }
  },

  // 把一条 AI 结论写进某个检查项：结果、处理结论、部位、说明与待确认标记。
  fillAssistantItem(patch, ref, suggestion, options) {
    const opts = options || {};
    const item = ref.item;
    patch[ref.path + '.result'] = suggestion.result;
    if (suggestion.result === 'abnormal') {
      const handling = item.defaultAction || 'suggest';
      patch[ref.path + '.handling'] = handling;
      patch[ref.path + '.handlingLabel'] = handlingLabel(handling);
      patch[ref.path + '.handlingDescription'] = (HANDLING_META[handling] || {}).desc || '';
    }
    if (!item.symptomOnly && suggestion.bodyPart && (opts.overwrite || !String(item.bodyPart || '').trim())) {
      patch[ref.path + '.bodyPart'] = suggestion.bodyPart;
    }
    if (suggestion.note && (opts.overwrite || !String(item.note || '').trim())) {
      patch[ref.path + '.note'] = suggestion.note;
    }
    patch[ref.path + '.aiState'] = 'success';
    patch[ref.path + '.aiMessage'] = '';
    patch[ref.path + '.aiProposal'] = null;
    patch[ref.path + '.aiApplied'] = true;
    patch[ref.path + '.oral'] = false;
    patch[ref.path + '.invalid'] = false;
    patch[ref.path + '.errorText'] = '';
    // 安全项与需要照片作证的异常项重点标记，提醒店员查看确认。
    const finalBodyPart = patch[ref.path + '.bodyPart'] !== undefined
      ? String(patch[ref.path + '.bodyPart'] || '')
      : String(item.bodyPart || '');
    const finalNote = patch[ref.path + '.note'] !== undefined
      ? String(patch[ref.path + '.note'] || '')
      : String(item.note || '');
    this.withAutoPhotoCaption(patch, item.key, finalBodyPart, finalNote, opts.photos);
    const needsEvidence = suggestion.result === 'abnormal';
    const reviewKind = item.safety ? (needsEvidence ? 'both' : 'safety') : (needsEvidence ? 'evidence' : '');
    patch[ref.path + '.aiReview'] = reviewKind;
    return { reviewKind, needsEvidence };
  },

  // 异常项需要现场照片：把依据的那张照片挂到该项目下，避免店员重拍。
  attachAssistantPhoto(nextPhotos, source, itemKey, suggestion) {
    if (!source || !source.url) return false;
    if (nextPhotos.some((photo) => photo.url === source.url && photo.itemKey === itemKey)) return false;
    const caption = [suggestion.bodyPart, suggestion.note].filter(Boolean).join(' · ');
    // 页面里已有这张未绑定的照片：直接挂到项目下，不重复添加。
    const unboundIndex = nextPhotos.findIndex((photo) => photo.url === source.url
      && !photo.itemKey && !photo.evidenceKind && !photo.locked);
    if (unboundIndex >= 0) {
      const current = nextPhotos[unboundIndex];
      const nextCaption = caption || current.caption || '';
      nextPhotos[unboundIndex] = Object.assign({}, current, {
        itemKey,
        bodyPart: suggestion.bodyPart || current.bodyPart || '',
        caption: nextCaption,
        hasCaption: !!nextCaption,
        captionStatus: nextCaption ? 'confirmed' : (current.captionStatus || 'pending'),
        captionSource: caption ? 'auto' : (current.captionSource || '')
      });
      return true;
    }
    nextPhotos.push({
      id: 'new_assistant_' + Date.now() + '_' + nextPhotos.length,
      url: source.url,
      previewUrl: source.previewUrl || source.url,
      caption,
      hasCaption: !!caption,
      captionStatus: caption ? 'confirmed' : 'pending',
      captionSource: caption ? 'auto' : '',
      stage: 'inspect',
      itemKey,
      bodyPart: suggestion.bodyPart || '',
      evidenceKind: '',
      isNew: true,
      uploading: false,
      uploadError: false,
      locked: false
    });
    return true;
  },

  // 店员删除手动添加的检查项（含误点、已选状态的项）：清单里去掉、解绑照片，保存时同步后端。
  removeExtraItem(event) {
    if (this.data.readOnly || this.data.intakeLocked || this.data.recordsLocked) return;
    const itemKey = event.currentTarget.dataset.itemKey;
    const index = this.data.extras.findIndex((item) => item.key === itemKey);
    if (index < 0) return;
    const item = this.data.extras[index];
    if (!item || item.vehiclePlanItem || item.aiJudgmentId || item.aiAssistant || item.locked) return;
    const extras = this.data.extras
      .filter((entry) => entry.key !== itemKey)
      .map((entry, i) => Object.assign({}, entry, { seq: '+' + String(i + 1).padStart(2, '0') }));
    const photos = this.photosWithoutItemInspect(this.data.photos, itemKey);
    const patch = { extras };
    if (photos !== this.data.photos) patch.photos = photos;
    this.setData(patch, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    });
  },

  // 店员删除对话框新建的 AI 推荐项：清单里去掉、照片解绑，本次不再加回。
  removeAssistantItem(event) {
    if (this.data.readOnly) return;
    const itemKey = event.currentTarget.dataset.itemKey;
    const index = this.data.extras.findIndex((item) => item.key === itemKey);
    if (index < 0) return;
    const item = this.data.extras[index];
    if (!item.aiAssistant || item.locked) return;
    const extras = this.data.extras.slice();
    extras.splice(index, 1);
    this.assistantRejected = this.assistantRejected || {};
    this.assistantRejected[item.name] = true;
    const photos = this.data.photos.map((photo) => (photo.itemKey === itemKey
      ? Object.assign({}, photo, { itemKey: '' })
      : photo));
    this.setData({ extras, photos }, () => {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    });
  },

  async applyAssistantDraft(result, photos, messageId) {
    const fieldPatch = {};
    const patch = {};
    const fields = [];
    const fieldLines = [];
    const items = [];
    const itemLines = [];
    const custom = [];
    const customLines = [];
    const review = [];
    const evidence = [];
    const skipped = [];
    const conflicts = [];
    const newExtras = [];
    let oralText = '';
    // 这次落地后的清单外项：新建的加进来、要求删除的去掉，最后一次性写回。
    let nextExtras = this.data.extras.slice();
    // 撤回快照：这次改了哪些字段与项目、加了哪些项和照片、删了哪些项。
    const undo = this.assistantUndoOf(messageId || '');
    let extrasChanged = false;
    const rememberField = (path, value) => {
      if (undo.fields.some((entry) => entry.path === path)) return;
      undo.fields.push({ path, value: value || '' });
    };
    const rememberExtra = (name) => {
      if (!name || undo.extrasAdded.includes(name)) return;
      undo.extrasAdded.push(name);
    };
    const intake = this.data.intake;
    const vehicle = result.vehicle || {};
    const draftIntake = result.intake || {};
    const decoded = result.decoded || null;
    const valueOf = (field) => {
      const entry = vehicle[field];
      return entry && entry.value ? String(entry.value).trim() : '';
    };
    const photoAt = (sourceIndex) => (sourceIndex > 0 ? photos[sourceIndex - 1] : null);
    let nextPhotos = this.data.photos.slice();
    let vinFilled = '';
    let intakeTouched = false;

    const addConflict = (entry) => {
      conflicts.push(Object.assign({ id: 'c' + (conflicts.length + 1), status: 'pending' }, entry));
    };
    const currentOf = (path) => (path.indexOf('intake.') === 0
      ? String(intake[path.slice(7)] || '').trim()
      : String(this.data[path] || '').trim());
    // 新内容的来源写明白：按您上传的照片识别、按车架号解析，还是按您在对话框里说的。
    const originOf = (path) => {
      const kind = FIELD_ORIGIN[path] || 'text';
      if (kind === 'vin') return '按照车架号解析';
      if (kind === 'text') return '按照您在对话框里说的';
      const key = path.indexOf('intake.') === 0 ? path.slice(7) : path;
      const entry = vehicle[key];
      return entry && entry.sourceIndex > 0 ? '按照您上传的照片识别' : '按照您在对话框里说的';
    };

    // 字段：空白直接填；已有内容且与 AI 读到的不一致时提醒店员选择，不静默跳过。
    const fieldTargets = [
      {
        path: 'intake.plate',
        label: '车牌',
        value: formatRecognizedPlate(valueOf('plate')),
        same: (a, b) => formatRecognizedPlate(a) === formatRecognizedPlate(b)
      },
      {
        path: 'intake.vin',
        label: '车架号',
        value: normalizeVin(valueOf('vin')),
        same: (a, b) => normalizeVin(a) === normalizeVin(b)
      },
      { path: 'intake.ownerName', label: '车主姓名', value: valueOf('ownerName') },
      { path: 'intake.mileage', label: '里程', value: valueOf('mileage') },
      { path: 'intake.brand', label: '品牌', value: decoded ? decoded.brand : '' },
      { path: 'intake.model', label: '车型', value: decoded ? decoded.model : '' },
      { path: 'intake.modelYear', label: '年款', value: decoded ? decoded.modelYear : '' },
      { path: 'intake.engineModel', label: '发动机型号', value: decoded ? decoded.engineModel : '' },
      { path: 'intake.chassisCode', label: '底盘代号', value: decoded ? decoded.chassisCode : '' },
      { path: 'intake.displacement', label: '排量', value: decoded ? decoded.displacement : '' },
      { path: 'intake.gearbox', label: '变速箱', value: decoded ? decoded.gearbox : '' },
      { path: 'fuelLevel', label: '油量', value: valueOf('fuelLevel'), records: true },
      { path: 'intake.demand', label: '车主诉求', value: String(draftIntake.demand || '').trim() },
      { path: 'symptomCondition', label: '故障出现时间与条件', value: String(draftIntake.symptomCondition || '').trim(), records: true },
      { path: 'intake.ownerPhone', label: '联系电话', value: String(draftIntake.ownerPhone || '').trim() },
      { path: 'belongings', label: '随车物品', value: String(draftIntake.belongings || '').trim(), records: true }
    ];
    fieldTargets.forEach((target) => {
      const text = String(target.value || '').trim();
      if (!text) return;
      if (target.records ? this.data.recordsLocked : this.data.intakeLocked) {
        skipped.push(`${target.label}（${target.records ? '已锁定' : '接车信息已锁定'}）`);
        return;
      }
      const current = currentOf(target.path);
      if (!current) {
        fieldPatch[target.path] = text;
        rememberField(target.path, current);
        fields.push(target.label);
        fieldLines.push(`${target.label} ${text}`);
        if (target.path === 'intake.vin') vinFilled = text;
        if (target.path === 'intake.demand' || target.path === 'symptomCondition') intakeTouched = true;
        return;
      }
      if (target.same ? target.same(current, text) : current === text) return;
      addConflict({
        kind: 'field',
        label: target.label,
        currentText: `原来的${target.label}是「${current}」`.slice(0, 200),
        nextText: `${originOf(target.path)}，${target.label}是「${text}」`.slice(0, 200),
        field: target.path,
        value: text
      });
    });

    // 字段先落地：诉求要存进接车单，编排才有依据。
    if (Object.keys(fieldPatch).length) {
      if (fieldPatch.belongings) fieldPatch.belongingOptions = this.belongingOptionsFromText(fieldPatch.belongings);
      this.setData(fieldPatch, () => this.schedulePersistDraft());
      this.refreshIntakeVehicleMoreSummary();
    }
    if (intakeTouched) await this.saveAssistantIntake();

    // 这次一并给出的编排先落地，结论才挂得上刚编排出来的项目；不再触发页面「AI 检测建议」。
    // 诉求与页面已有内容不一致时先等店员选择，采用新结论后再落地。
    const intakeConflict = conflicts.some((conflict) => conflict.kind === 'field'
      && (conflict.field === 'intake.demand' || conflict.field === 'symptomCondition'));
    const planNote = intakeConflict ? { text: '', skipped: '' } : await this.landAssistantPlan(result.plan);
    const planText = planNote.text;
    if (planNote.skipped) skipped.push(planNote.skipped);

    // 里程或油量来自照片时，把那张照片挂为进店留证。
    const dashboardSource = photoAt((vehicle.mileage && vehicle.mileage.sourceIndex)
      || (vehicle.fuelLevel && vehicle.fuelLevel.sourceIndex) || 0);
    if (dashboardSource && dashboardSource.url && (fieldPatch['intake.mileage'] || fieldPatch.fuelLevel)
      && !nextPhotos.some((photo) => photo.url === dashboardSource.url && photo.evidenceKind === 'dashboard')) {
      nextPhotos.push({
        id: 'new_assistant_dash_' + Date.now(),
        url: dashboardSource.url,
        previewUrl: dashboardSource.previewUrl || dashboardSource.url,
        caption: '进店里程 / 油量留证',
        hasCaption: true,
        captionStatus: 'confirmed',
        captionSource: 'auto',
        stage: 'intake',
        itemKey: '',
        bodyPart: '仪表里程与油量',
        evidenceKind: 'dashboard',
        isNew: true,
        uploading: false,
        uploadError: false,
        locked: false
      });
      evidence.push('进店里程 / 油量');
    }

    // 起笔：店员说「已举升/没举升」或直接说出举升组项目的发现时自动勾选/取消举升，并通知店员。
    const photosBeforeLift = this.data.photos;
    const liftNote = await this.applyAssistantLiftState(result.liftState, undo);
    if (this.data.photos !== photosBeforeLift) {
      const addedByDraft = nextPhotos.filter((photo) => photo && photo.evidenceKind === 'dashboard'
        && !this.data.photos.some((entry) => entry.url === photo.url && entry.evidenceKind === 'dashboard'));
      nextPhotos = this.data.photos.concat(addedByDraft);
    }
    const liftText = liftNote.text;

    const refs = this.itemRefs();
    const refOf = (suggestion) => {
      const key = String(suggestion.checklistKey || '').trim();
      if (key) {
        const byKey = refs.find((entry) => entry.item.checklistKey === key);
        if (byKey) return byKey;
      }
      const name = String(suggestion.name || '').trim();
      return name ? refs.find((entry) => entry.item.name === name) || null : null;
    };

    // 清单之外的发现：在症状检测分组里新建 AI 推荐项，店员可删除。
    const addCustom = (suggestion) => {
      const name = String(suggestion.name || '').trim().slice(0, 60);
      const outcome = suggestion.result === 'abnormal' || suggestion.result === 'normal' ? suggestion.result : '';
      if (!name || !outcome) return;
      if (this.data.recordsLocked) { skipped.push(`${name}（已锁定）`); return; }
      if ((this.assistantRejected || {})[name]) return;
      if (this.allItems().some((entry) => entry.name === name) || newExtras.some((entry) => entry.name === name)) {
        skipped.push(`${name}（清单里已有）`);
        return;
      }
      const view = makeItemView({
        key: 'ai_' + Date.now() + '_' + newExtras.length,
        name,
        groupName: SYMPTOM_GROUP_NAME,
        entry: null,
        saved: {
          result: outcome,
          handling: outcome === 'abnormal' ? 'suggest' : '',
          bodyPart: suggestion.bodyPart || '',
          note: suggestion.note || ''
        },
        seq: '+' + String(this.data.extras.length + newExtras.length + 1).padStart(2, '0'),
        aiAssistant: true
      });
      view.aiApplied = true;
      view.aiReview = outcome === 'abnormal' ? 'evidence' : '';
      newExtras.push(view);
      nextExtras = nextExtras.concat([view]);
      extrasChanged = true;
      rememberExtra(name);
      custom.push(name);
      const resultLabel = outcome === 'abnormal' ? '异常' : '正常';
      customLines.push(`${name}（${suggestion.bodyPart ? `${suggestion.bodyPart}，` : ''}${resultLabel}）`);
      if (outcome === 'abnormal') review.push(`${name}（需留证）`);
      if (outcome === 'abnormal' && this.attachAssistantPhoto(nextPhotos, photoAt(suggestion.sourceIndex), view.key, suggestion)) {
        evidence.push(`${name}现场照片`);
      }
    };

    // 改判：店员说页面上的记录不对（含结论没变、只是说明或部位不对），直接改并留下回执，可整条撤回。
    const correctionReceipts = [];
    const removedReceipts = [];
    (result.corrections || []).forEach((fix, index) => {
      const ref = refOf(fix);
      if (!ref) { skipped.push(`${fix.name || '这一项'}（清单里找不到，未改）`); return; }
      const item = ref.item;
      if (item.locked) { skipped.push(`${item.name}（已锁定，未改）`); return; }
      if (item.liftBlocked) {
        if (result.liftState !== 'not_lifted') skipped.push(`${item.name}（未举升，未改）`);
        return;
      }
      const nextResult = ['normal', 'abnormal', 'unchecked', 'na'].includes(String(fix.result || ''))
        ? fix.result
        : (item.result || '');
      const nextBodyPart = item.symptomOnly ? '' : (String(fix.bodyPart || '').trim() || item.bodyPart || '');
      const nextNote = String(fix.note || '').trim() || item.note || '';
      if (nextResult === (item.result || '')
        && nextBodyPart === (item.bodyPart || '')
        && nextNote === (item.note || '')) {
        skipped.push(`${item.name}（与页面记录一致，未改）`);
        return;
      }
      this.recordAssistantUndoItem(undo, item);
      this.writeAssistantItemState(patch, ref, { result: nextResult, bodyPart: nextBodyPart, note: nextNote });
      if (nextResult === 'abnormal') this.withAutoPhotoCaption(patch, item.key, nextBodyPart, nextNote, nextPhotos);
      if (item.result === 'abnormal' && nextResult !== 'abnormal') {
        nextPhotos = this.photosWithoutItemInspect(nextPhotos, item.key);
      }
      if (nextResult === 'abnormal' && photoAt(fix.sourceIndex)) {
        this.attachAssistantPhoto(nextPhotos, photoAt(fix.sourceIndex), item.key, {
          bodyPart: nextBodyPart,
          note: nextNote
        });
      }
      correctionReceipts.push({
        id: 'f' + (index + 1),
        kind: 'correct',
        label: item.name,
        currentText: `原来的检测结论是「${RESULT_TEXT[item.result] || '未记录'}」${item.bodyPart ? `，部位「${item.bodyPart}」` : ''}${item.note ? `，说明「${item.note}」` : ''}`.slice(0, 200),
        nextText: `现在的检测结论是「${RESULT_TEXT[nextResult] || '未记录'}」${nextBodyPart ? `，部位「${nextBodyPart}」` : ''}${nextNote ? `，说明「${nextNote}」` : ''}`.slice(0, 200),
        reason: String(fix.reason || '').slice(0, 200)
      });
    });

    // 删除：店员说这条记录不对、不是这个问题。清掉记录（照片留在页面其他检查照片里），可整条撤回。
    (result.removals || []).forEach((removal) => {
      const name = String(removal.name || '').trim();
      // 没写编号、且点名的是清单外的 AI 推荐项：整项去掉，撤回时按原值恢复。
      const extra = !removal.checklistKey
        ? nextExtras.find((entry) => entry.name === name && entry.aiAssistant)
        : null;
      if (extra) {
        nextExtras = nextExtras.filter((entry) => entry !== extra);
        extrasChanged = true;
        undo.extrasRemoved.push({
          name: extra.name,
          result: extra.result || '',
          handling: extra.handling || '',
          bodyPart: extra.bodyPart || '',
          note: extra.note || ''
        });
        removedReceipts.push({
          id: 'r' + (removedReceipts.length + 1),
          kind: 'remove',
          label: extra.name,
          currentText: `原来是清单外新增项（${RESULT_TEXT[extra.result] || '未记录'}）`,
          nextText: '已按您的要求删除这一项',
          reason: String(removal.reason || '').slice(0, 200)
        });
        return;
      }
      const ref = refOf(removal);
      if (ref) {
        const item = ref.item;
        if (item.locked) { skipped.push(`${item.name}（已锁定，未删）`); return; }
        if (!item.result && !String(item.note || '').trim() && !String(item.bodyPart || '').trim()) {
          skipped.push(`${item.name}（本来就没有记录，未删）`);
          return;
        }
        this.recordAssistantUndoItem(undo, item);
        this.writeAssistantItemState(patch, ref, { result: '', bodyPart: '', note: '' });
        nextPhotos.forEach((photo, photoIndex) => {
          if (photo.itemKey === item.key) {
            nextPhotos[photoIndex] = Object.assign({}, photo, { itemKey: '' });
          }
        });
        removedReceipts.push({
          id: 'r' + (removedReceipts.length + 1),
          kind: 'remove',
          label: item.name,
          currentText: `原来的检测结论是「${RESULT_TEXT[item.result] || '未记录'}」${item.note ? `，说明「${item.note}」` : ''}`.slice(0, 200),
          nextText: '已按您的要求删除这条记录',
          reason: String(removal.reason || '').slice(0, 200)
        });
        return;
      }
      skipped.push(`${name || '这一项'}（清单里找不到，未删）`);
    });

    (result.checked || []).forEach((suggestion) => {
      const ref = refOf(suggestion);
      // 归一不到任何清单项的发现不丢弃，按清单外发现建项。
      if (!ref) { addCustom(suggestion); return; }
      const item = ref.item;
      // 未举升的项目不能直接记正常或异常；已锁定的记录不能改写。
      if (item.locked) { skipped.push(`${item.name}（已锁定）`); return; }
      if (item.liftBlocked) {
        if (result.liftState !== 'not_lifted') skipped.push(`${item.name}（未举升）`);
        return;
      }
      const source = photoAt(suggestion.sourceIndex);
      const existing = String(item.result || '');
      if (existing && existing !== suggestion.result) {
        // 与页面已有结论不一致：不覆盖，交给店员选择采用新结论还是保留原结论。
        const origin = suggestion.sourceIndex > 0 ? '按照您上传的照片分析' : '按照您在对话框里说的';
        addConflict({
          kind: 'item',
          label: item.name,
          currentText: `原来的检测结论是「${RESULT_TEXT[existing] || '未记录'}」${item.bodyPart ? `，部位「${item.bodyPart}」` : ''}${item.note ? `，说明「${item.note}」` : ''}`.slice(0, 200),
          nextText: `${origin}，结论是「${RESULT_TEXT[suggestion.result] || suggestion.result}」${suggestion.bodyPart ? `，部位「${suggestion.bodyPart}」` : ''}${suggestion.note ? `，说明「${suggestion.note}」` : ''}`.slice(0, 200),
          checklistKey: item.checklistKey || '',
          name: item.name,
          result: suggestion.result,
          bodyPart: suggestion.bodyPart || '',
          note: suggestion.note || '',
          photoUrl: source && source.url ? source.url : '',
          photoPreviewUrl: source && source.previewUrl ? source.previewUrl : ''
        });
        return;
      }
      if (existing) {
        // 结论一致：只补空白的部位与说明。
        if (!item.symptomOnly && !String(item.bodyPart || '').trim() && suggestion.bodyPart) patch[ref.path + '.bodyPart'] = suggestion.bodyPart;
        if (!String(item.note || '').trim() && suggestion.note) patch[ref.path + '.note'] = suggestion.note;
        const nextBodyPart = patch[ref.path + '.bodyPart'] !== undefined ? suggestion.bodyPart : item.bodyPart;
        const nextNote = patch[ref.path + '.note'] !== undefined ? suggestion.note : item.note;
        if (existing === 'abnormal') this.withAutoPhotoCaption(patch, item.key, nextBodyPart, nextNote, nextPhotos);
        return;
      }
      this.recordAssistantUndoItem(undo, item);
      const filled = this.fillAssistantItem(patch, ref, suggestion, { overwrite: false, photos: nextPhotos });
      items.push(item.name);
      const resultLabel = suggestion.result === 'abnormal' ? '异常' : '正常';
      itemLines.push(`${item.name}（${suggestion.bodyPart ? `${suggestion.bodyPart}，` : ''}${resultLabel}）`);
      if (filled.reviewKind) {
        const reasons = [];
        if (item.safety) reasons.push('安全项');
        if (filled.needsEvidence) reasons.push('需留证');
        review.push(`${item.name}（${reasons.join('、')}）`);
      }
      if (filled.needsEvidence && this.attachAssistantPhoto(nextPhotos, source, item.key, suggestion)) {
        evidence.push(`${item.name}现场照片`);
      }
    });

    // AI 点名要补拍或举升的项目不能算「其余」：店员说其他正常时不能把它们顺手标成正常。
    this.assistantFollowUps = this.assistantFollowUps || {};
    const followUpKeys = new Set();
    (Array.isArray(result.nextSteps) ? result.nextSteps : []).forEach((step) => {
      if (!step || !step.kind || step.kind === 'none') return;
      const ref = refOf(step);
      if (!ref) return;
      followUpKeys.add(ref.item.key);
      this.assistantFollowUps[ref.item.key] = step.kind;
    });

    // 店员说「其余全部正常」：把还没结论的必检项按口述记为正常，已有异常结果不覆盖。
    if (result.claimComplete && result.claimComplete.claimed === true) {
      if (this.data.recordsLocked) {
        if (this.assistantGapItems().length) skipped.push('口述记正常（记录已锁定）');
      } else {
        const oralNames = [];
        let oralSafety = 0;
        refs.forEach((ref) => {
          const item = ref.item;
          if (item.hidden || item.locked || item.liftBlocked) return;
          if (!this.isRequiredNow(item)) return;
          // 这次已经改过结论的项（照片核验、改判或删除）不再按口述补记。
          if (ref.path + '.result' in patch) return;
          if (item.result) return;
          // AI 之前提出要补拍、举升或拆检才能定的项，留作缺口让店员确认，不按口述标正常。
          if (followUpKeys.has(item.key) || this.assistantFollowUps[item.key]) return;
          this.recordAssistantUndoItem(undo, item);
          this.writeAssistantItemState(patch, ref, {
            result: 'normal',
            bodyPart: item.bodyPart || '',
            note: item.note || '',
            oral: true
          });
          oralNames.push(item.name);
          if (item.safety) oralSafety += 1;
        });
        if (oralNames.length) {
          oralNames.forEach((name) => items.push(name));
          oralText = `其余 ${oralNames.length} 项按您说的记为正常：${oralNames.join('、')}${oralSafety ? `（含 ${oralSafety} 项安全项）` : ''}`.slice(0, 400);
        }
      }
    }

    (result.custom || []).forEach((suggestion) => addCustom(suggestion));

    // 这次发来的照片全部留到页面：已作为依据挂到项目上的不重复，其余进「其他检查照片」。
    let keptPhotos = 0;
    (photos || []).forEach((photo) => {
      if (!photo || !photo.url) return;
      if (nextPhotos.some((entry) => entry.url === photo.url)) return;
      nextPhotos.push({
        id: 'new_assistant_free_' + Date.now() + '_' + nextPhotos.length,
        url: photo.url,
        previewUrl: photo.previewUrl || photo.url,
        caption: '',
        hasCaption: false,
        captionStatus: 'pending',
        captionSource: '',
        stage: 'inspect',
        itemKey: '',
        bodyPart: '',
        evidenceKind: '',
        isNew: true,
        uploading: false,
        uploadError: false,
        locked: false
      });
      keptPhotos += 1;
    });
    if (keptPhotos) evidence.push(`其余 ${keptPhotos} 张照片已留在页面`);

    // 这次新加进页面的照片要记下来：撤回时一并撤掉，原本就在页面上的照片不动。
    const originalPhotoUrls = new Set(this.data.photos.map((photo) => photo.url));
    nextPhotos.forEach((photo) => {
      if (!photo || !photo.isNew || !photo.url) return;
      if (originalPhotoUrls.has(photo.url)) return;
      if (!undo.photoUrls.includes(photo.url)) undo.photoUrls.push(photo.url);
    });

    if (extrasChanged) patch.extras = nextExtras;
    if (nextPhotos.length !== this.data.photos.length
      || nextPhotos.some((photo, index) => photo !== this.data.photos[index])) {
      patch.photos = nextPhotos;
    }

    // 分不清是不是车主诉求时的追问：车主诉求空着才给选项，点了以后由页面写进接车单。
    let ask = null;
    const rawAsk = result.ask && result.ask.kind === 'demand' ? result.ask : null;
    const demandNow = String(fieldPatch['intake.demand'] || currentOf('intake.demand') || '').trim();
    if (rawAsk && !demandNow && !this.data.intakeLocked) {
      const question = String(rawAsk.question || '').trim();
      const value = String(rawAsk.value || '').trim();
      if (question && value) {
        ask = {
          id: 'a1',
          kind: 'demand',
          question,
          value,
          acceptLabel: String(rawAsk.acceptLabel || '').trim() || '记为车主诉求',
          rejectLabel: String(rawAsk.rejectLabel || '').trim() || '只是检查发现',
          status: 'pending',
          acceptedText: '',
          rejectedText: ''
        };
      }
    }

    const nextSteps = Array.isArray(result.nextSteps) ? result.nextSteps : [];
    const unclearNames = Array.isArray(result.unclear) ? result.unclear : [];
    const summary = {
      fieldsText: fieldLines.join('、'),
      itemsText: itemLines.join('、'),
      customText: customLines.join('、'),
      liftText,
      planText,
      nextText: nextSteps.map((step) => `「${step.name}」${step.text}`).join('；').slice(0, 400),
      unclearText: unclearNames
        .map((name) => `「${name}」只写了需要进一步检测，没写清是拆检还是补拍照片，请补写下一步`)
        .join('；')
        .slice(0, 400),
      reviewText: review.join('、'),
      evidenceText: evidence.join('、'),
      skippedText: skipped.join('、'),
      oralText,
      conflicts
    };
    if (ask) summary.ask = ask;
    // 这次给出的编排草稿随应用结果存回：重新进入页面后仍能按店员的选择落地。
    if (result.plan && (Array.isArray(result.plan.checks) || Array.isArray(result.plan.hints))) summary.plan = result.plan;
    if (vinFilled) {
      this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
      this.vinDecodePromise = null;
      this.lastDecodedVin = '';
    }
    const counts = { fields: fields.length, items: items.length, custom: custom.length, photos: (photos || []).length };
    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, resolve));
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
      if (vinFilled && !decoded && !(this.data.intake.brand && this.data.intake.model)) {
        this.decodeVinModel({ silent: true });
      }
    }
    // 改判与删除的回执：改了哪一项、原来是什么、现在是什么，店员照着能核对也能撤回。
    summary.corrections = correctionReceipts.concat(removedReceipts);
    // 撤回快照：这次确实改动了才给「撤回这次改动」。
    if (undo.fields.length || undo.items.length || undo.extrasAdded.length
      || undo.extrasRemoved.length || undo.photoUrls.length || undo.lift) {
      summary.undoable = true;
      summary.undo = undo;
    }
    // 店员说「全部好了」：按落地后的状态逐项列出还没记录的项目，让店员自己处置。
    if (result.claimComplete && result.claimComplete.claimed === true) {
      summary.gaps = this.assistantGapItems();
    }
    // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能完成预检。
    // 默认只给简短结论与下一步；店员主动问还缺什么时再展开完整清单。
    return {
      fields,
      items,
      custom,
      conflicts,
      summary: this.withAssistantProgress(summary, counts, {
        detailed: result.intent === 'ask',
        // 已有「下一步」条时进度不再重复同一件事。
        hasNext: !!summary.nextText
      })
    };
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能完成预检 ----------
  // 缺口口径与「完成预检」的校验一致，只是不改页面状态、不弹面板。
  assistantGaps() {
    const gaps = [];
    const photos = this.data.photos;
    const requiredLeft = [];
    const abnormalGaps = [];
    const naGaps = [];
    const liftConflicts = [];

    this.itemRefs().forEach((ref) => {
      const item = ref.item;
      if (item.hidden) return;
      if (item.liftBlocked) {
        // 未举升时举升组整组按未检处理：已记结论的必须改回未检查或不适用。
        if (item.result === 'normal' || item.result === 'abnormal') liftConflicts.push(item.name);
        return;
      }
      if (item.result === 'abnormal') {
        const missing = [];
        if (!item.handling) missing.push('处理结论');
        if (!item.symptomOnly && !String(item.bodyPart || '').trim()) missing.push('具体部位');
        if (!String(item.note || '').trim()) missing.push('现象说明');
        if (missing.length) abnormalGaps.push({ name: item.name, missing });
        return;
      }
      if (item.result === 'unchecked') return;
    if (item.result === 'na' && !String(item.note || '').trim()) {
      naGaps.push(item.name);
      return;
    }
      if (this.isRequiredNow(item) && !item.result) requiredLeft.push(item.name);
    });

    if (requiredLeft.length) {
      const names = requiredLeft.slice(0, 5).join('、') + (requiredLeft.length > 5 ? ' 等' : '');
      gaps.push({
        blocking: true,
        kind: 'required',
        count: requiredLeft.length,
        names: requiredLeft,
        text: `必检项未完成 ${requiredLeft.length} 项（${names}）`
      });
    }
    if (abnormalGaps.length) {
      const lines = abnormalGaps.map((entry) => `「${entry.name}」缺${entry.missing.join('、')}`);
      gaps.push({
        blocking: true,
        kind: 'evidence',
        count: abnormalGaps.length,
        entries: abnormalGaps,
        names: abnormalGaps.map((entry) => entry.name),
        text: `异常项证据不全 ${abnormalGaps.length} 项：${lines.join('；')}`
      });
    }
    if (naGaps.length) {
      gaps.push({
        blocking: true,
        kind: 'na',
        count: naGaps.length,
        names: naGaps,
        text: `不适用原因未填 ${naGaps.length} 项（${naGaps.join('、')}）`
      });
    }
    // 举升开关已移除，不再产生举升冲突或未举升缺口。

    // 需拆检的项未获车主授权前不能拆、不能记录结果：缺口照说，但不挡完成预检。
    const teardownItems = ((this.data.plan || {}).teardownItems) || [];
    const unauthorized = teardownItems.filter((item) => !item.result && item.authorizationStatus !== 'confirmed');
    if (unauthorized.length) {
      gaps.push({
        blocking: false,
        kind: 'teardown',
        count: unauthorized.length,
        names: unauthorized.map((item) => item.part),
        text: `需拆检的项未获车主授权 ${unauthorized.length} 项（${unauthorized.map((item) => item.part).join('、')}），未获授权前不能拆、不能记录结果`
      });
    }
    if (!this.data.intakeLocked) {
      const intake = this.data.intake || {};
      const missingIntake = [];
      if (!String(intake.plate || '').trim()) missingIntake.push('车牌');
      if (!this.data.isVehicleSchemaV2 && !String(intake.mileage || '').trim()) missingIntake.push('进店里程');
      if (!String(intake.demand || '').trim()) missingIntake.push('车主诉求');
      if (missingIntake.length) {
        gaps.push({
          blocking: true,
          kind: 'intake',
          count: missingIntake.length,
          names: missingIntake,
          text: `${missingIntake.join('、')}未填`
        });
      }
    }

    return gaps;
  },

  // 只给最值得先做的一件事：异常项缺证据优先，其余按必检项、举升、接车信息、不适用原因排。
  assistantNextStep(blocking) {
    const first = (kind) => (blocking || []).find((gap) => gap.kind === kind);
    const evidence = first('evidence');
    if (evidence && evidence.entries && evidence.entries.length) {
      const entry = evidence.entries[0];
      return `给「${entry.name}」补${entry.missing.join('、')}`;
    }
    const required = first('required');
    if (required && required.names && required.names.length) {
      return `先检查「${required.names[0]}」`;
    }
    const lift = first('lift');
    if (lift && lift.names && lift.names.length) {
      return lift.count === 1
        ? `把「${lift.names[0]}」改回未检查或补做举升`
        : `把 ${lift.count} 项已记结论改回未检查或补做举升`;
    }
    const intake = first('intake');
    if (intake && intake.names && intake.names.length) return `补填${intake.names.join('、')}`;
    const na = first('na');
    if (na && na.names && na.names.length) return `给「${na.names[0]}」补不适用原因`;
    return '';
  },

  // 进度说明与进入报价的按钮状态：默认短句并给一个明确下一步；主动问或推进校验失败时才展开明细。
  assistantProgress(counts, options) {
    const done = counts || {};
    const detailed = !!(options && options.detailed);
    const hasNext = !!(options && options.hasNext);
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const ready = this.data.precheckCompleted || !blocking.length;
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项接车与车辆资料`);
    if (done.items) doneParts.push(`记录 ${done.items} 项检查结果`);
    if (done.custom) doneParts.push(`新增 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张照片`);
    const parts = [];
    if (counts && doneParts.length) parts.push(`这次${doneParts.join('、')}`);
    if (detailed) {
      if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
      parts.push(blocking.length ? '还不能完成预检' : '预检已满足完成条件，可以进入报价');
    } else if (ready) {
      parts.push('预检已满足完成条件，可以进入报价');
    } else {
      // 待做项非常少时直接点名；否则只报各类还差多少，并只给一个下一步。
      const total = blocking.reduce((sum, gap) => sum + (Number(gap.count) || 1), 0);
      if (total <= 2) {
        parts.push(`还不能完成预检：${blocking.map((gap) => gap.text).join('；')}`);
      } else {
        const summary = blocking.map((gap) => {
          if (gap.kind === 'required') return `必检项未完成 ${gap.count} 项`;
          if (gap.kind === 'evidence') return `异常项证据不全 ${gap.count} 项`;
          if (gap.kind === 'na') return `不适用原因未填 ${gap.count} 项`;
          if (gap.kind === 'lift') return `未举升却已记录结论 ${gap.count} 项`;
          if (gap.kind === 'intake') return `${gap.names.join('、')}未填`;
          return gap.text;
        });
        const next = hasNext ? '' : this.assistantNextStep(blocking);
        parts.push(`还不能完成预检：${summary.join('、')}${next ? `；下一步：${next}` : ''}`);
      }
    }
    const hintReady = '预检已满足完成条件，可以进入报价';
    const hintBlocked = '预检还没满足完成条件；现在进入报价会先按完成预检的条件校验';
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance: {
        status: ready ? 'ready' : 'blocked',
        choices: ['quote'],
        // 默认回执里已经说了做什么，按钮旁不重复同一句；主动展开或推进校验时才给提示。
        hint: detailed ? (ready ? hintReady : hintBlocked) : ''
      }
    };
  },

  withAssistantProgress(summary, counts, options) {
    const progress = this.assistantProgress(counts, options);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里选择进入报价、继续预检或仍然报价：校验与推进在这里执行；报价页不自动跑 AI 补项目。
  async onAssistantAdvance(event) {
    if (this.data.readOnly) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续预检：补齐上面列出的缺口后再进入报价', icon: 'none' });
      return;
    }
    if (action !== 'quote' && action !== 'force') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      let satisfied = !!this.data.precheckCompleted;
      if (action === 'quote' && !satisfied) {
        // 复用「完成预检」的校验：未举升时举升组整组记为未检，再校验接车资料与检查清单。
        this.syncLiftAutoUnchecked();
        satisfied = this.validateIntake() && this.validateCompletion();
        if (!satisfied) {
          // 校验不通过：列明缺什么，并给出继续预检与仍然报价两个选择。
          this.pushAssistantApplied(messageId, {
            progressText: this.assistantProgress(undefined, { detailed: true }).text,
            advance: {
              status: 'blocked',
              choices: ['continue', 'force'],
              hint: this.data.isVehicleSchemaV2
                ? '预检还没满足完成条件：可以继续预检，也可以仍然报价（但里程表照片仍必须先拍上传）'
                : '预检还没满足完成条件：可以继续预检，也可以仍然报价（会在报价单与审计里留痕）'
            }
          });
          return;
        }
      }

      // 「仍然报价」放行但不放宽：不补做预检，带 force 标记进报价页，实际保存/发出报价时由服务端留痕。
      const forced = action === 'force' && !this.data.precheckCompleted;
      if (forced && this.data.isVehicleSchemaV2) {
        // v2 强行报价只豁免技术检测完成，不豁免接车里程表留证；先在本页校验并落库再跳转。
        this.setData({ v2Step: 1, activeWorkspace: 'intake', intakeExpanded: true }, () => this.refreshGroupSummaries());
        await this.waitUploads();
        if (missingIntakeEvidencePhotos(this.data.photos).length) {
          wx.showToast({ title: '请先拍里程表照片并等上传完成', icon: 'none', duration: 3000 });
          this.pushAssistantApplied(messageId, {
            progressText: this.assistantProgress(undefined, { detailed: true }).text,
            advance: {
              status: 'blocked',
              choices: ['continue'],
              hint: '「仍然报价」也不能缺少里程表照片（只认照片，光填文字不算）。请先在第 1 页「信息登记」拍里程表并上传后重试。'
            }
          });
          return;
        }
        await this.saveAll();
      }
      if (!this.data.precheckCompleted && !forced) {
        const abnormalCount = this.allItems().filter((item) => item.result === 'abnormal').length;
        await this.saveAll({
          inspectState: 'done',
          complete: true,
          timelineText: abnormalCount ? ('预检完成，' + abnormalCount + ' 项异常需处理') : '预检完成'
        });
        this.clearDraft();
        this.setData({ precheckCompleted: true });
      }
      const progress = this.assistantProgress();
      this.pushAssistantApplied(messageId, {
        progressText: progress.text,
        advance: {
          status: 'done',
          choices: [],
          hint: forced
            ? '预检未完成仍然报价：已放行并留痕，报价仍需车主确认'
            : '预检已完成并推进到报价，请到报价页手工填写或点右下角 AI 助手协助，报价仍需车主确认',
          quoteUrl: '/pages/quote/edit/index?id=' + this.data.orderId + (forced ? '&force=1' : '')
        }
      });
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '进入报价失败，请稍后重试', icon: 'none' });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
  pushAssistantApplied(messageId, patch, event) {
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({
      assistantApplied: summary,
      assistantContext: this.buildAssistantContext()
    });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: event || 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
    return summary;
  },

  // ---------- 改判与撤回：做完告知，随时能撤回 ----------
  // 最近一条还能撤回的回复。
  latestUndoableMessage() {
    const summaries = this.assistantSummaries || {};
    const ids = Object.keys(summaries).filter((id) => summaries[id] && summaries[id].undoable);
    return ids.length ? ids[ids.length - 1] : '';
  },

  // 对话框里的项按编号、页面 key 或名称对回页面上的那一项。
  assistantItemRef(entry) {
    if (!entry) return null;
    const itemKey = String(entry.key || entry.itemKey || '').trim();
    const checklistKey = String(entry.checklistKey || '').trim();
    const name = String(entry.name || '').trim();
    const refs = this.itemRefs();
    if (itemKey) {
      const byItemKey = refs.find((ref) => ref.item.key === itemKey);
      if (byItemKey) return byItemKey;
    }
    if (checklistKey) {
      const byKey = refs.find((ref) => ref.item.checklistKey === checklistKey);
      if (byKey) return byKey;
    }
    return name ? refs.find((ref) => ref.item.name === name) || null : null;
  },

  // 撤回快照：改动前的原值，按回复分开记。
  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    if (!this.assistantUndo[messageId]) {
      this.assistantUndo[messageId] = {
        fields: [],
        lift: null,
        items: [],
        extrasAdded: [],
        extrasRemoved: [],
        photoUrls: []
      };
    }
    return this.assistantUndo[messageId];
  },

  // 同一项只记第一次的原值：连续改两次也能一次撤回。
  recordAssistantUndoItem(undo, item) {
    if (!undo || !item) return;
    const exists = undo.items.some((entry) => (item.checklistKey
      ? entry.checklistKey === item.checklistKey
      : entry.name === item.name));
    if (exists) return;
    undo.items.push({
      checklistKey: item.checklistKey || '',
      name: item.name,
      result: item.result || '',
      handling: item.handling || '',
      measure: item.measure || '',
      action: item.action || '',
      bodyPart: item.bodyPart || '',
      note: item.note || '',
      oral: !!item.oral
    });
  },

  // 举升开关已移除：口述已举升/没举升不再改变页面状态，也不再回退任何检查项结论。
  async applyAssistantLiftState() {
    return { changed: false, text: '' };
  },

  // 把一个检查项的结论、处理、部位与说明一次性写进页面数据。
  writeAssistantItemState(patch, ref, next) {
    const item = ref.item;
    const result = next.result || '';
    const handling = result === 'abnormal'
      ? (next.handling || item.handling || item.defaultAction || 'suggest')
      : '';
    const path = ref.path;
    patch[path + '.result'] = result;
    patch[path + '.autoUnchecked'] = false;
    patch[path + '.handling'] = handling;
    patch[path + '.handlingLabel'] = handling ? handlingLabel(handling) : '';
    patch[path + '.handlingDescription'] = handling ? ((HANDLING_META[handling] || {}).desc || '') : '';
    patch[path + '.bodyPart'] = next.bodyPart || '';
    patch[path + '.note'] = next.note || '';
    patch[path + '.aiState'] = 'success';
    patch[path + '.aiMessage'] = '';
    patch[path + '.aiProposal'] = null;
    patch[path + '.aiApplied'] = true;
    patch[path + '.oral'] = !!next.oral;
    // 口述代记不是照片核验，不再叠一个「安全项请确认」；页面上只标「按口述记正常」。
    patch[path + '.aiReview'] = next.oral
      ? ''
      : (result === 'abnormal' ? (item.safety ? 'both' : 'evidence') : (item.safety ? 'safety' : ''));
    patch[path + '.invalid'] = false;
    patch[path + '.errorText'] = '';
  },

  // 撤回某条回复的改动：按快照恢复字段与检查项，撤掉这次新增的项与照片，恢复这次删掉的项。
  async undoAssistantApply(messageId) {
    const summary = (this.assistantSummaries || {})[messageId] || {};
    const snapshot = (this.assistantUndo || {})[messageId] || summary.undo || null;
    if (!snapshot) return { done: false, reason: '这条回复没有可撤回的改动', names: [] };
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了', names: [] };
    }
    if (this.data.readOnly) return { done: false, reason: '当前为只读，不能撤回', names: [] };
    if (this.data.recordsLocked || this.data.intakeLocked) {
      return { done: false, reason: '接车信息已锁定，改动不能撤回', names: [] };
    }

    const patch = {};
    const names = [];
    (snapshot.fields || []).forEach((entry) => {
      if (!entry || !entry.path) return;
      patch[entry.path] = entry.value || '';
      if (UNDO_FIELD_LABELS[entry.path]) names.push(UNDO_FIELD_LABELS[entry.path]);
    });
    (snapshot.items || []).forEach((entry) => {
      const ref = this.assistantItemRef(entry);
      if (!ref || ref.item.locked) return;
      const path = ref.path;
      const result = entry.result || '';
      const handling = result === 'abnormal' ? (entry.handling || '') : '';
      patch[path + '.result'] = result;
      patch[path + '.autoUnchecked'] = false;
      patch[path + '.handling'] = handling;
      patch[path + '.handlingLabel'] = handling ? handlingLabel(handling) : '';
      patch[path + '.handlingDescription'] = handling ? ((HANDLING_META[handling] || {}).desc || '') : '';
      patch[path + '.bodyPart'] = entry.bodyPart || '';
      patch[path + '.note'] = entry.note || '';
      patch[path + '.aiApplied'] = false;
      patch[path + '.oral'] = !!entry.oral;
      patch[path + '.aiReview'] = '';
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
      names.push(ref.item.name);
    });

    // 这次新增的 AI 推荐项要撤掉；这次删掉的项按原值恢复为 AI 推荐项。
    const addedNames = snapshot.extrasAdded || [];
    let nextExtras = this.data.extras.filter((item) => !(item.aiAssistant && addedNames.includes(item.name)));
    const removedExtras = snapshot.extrasRemoved || [];
    if (removedExtras.length) {
      const restored = removedExtras.map((entry, index) => {
        const view = makeItemView({
          key: 'ai_undo_' + Date.now() + '_' + index,
          name: entry.name,
          groupName: SYMPTOM_GROUP_NAME,
          entry: null,
          saved: { result: entry.result, handling: entry.handling, bodyPart: entry.bodyPart, note: entry.note },
          seq: '+' + String(nextExtras.length + index + 1).padStart(2, '0'),
          aiAssistant: true
        });
        view.aiApplied = true;
        view.aiReview = entry.result === 'abnormal' ? 'evidence' : '';
        return view;
      });
      nextExtras = nextExtras.concat(restored);
      restored.forEach((item) => names.push(item.name));
    }
    if (nextExtras.length !== this.data.extras.length) patch.extras = nextExtras;

    // 这次新增的照片撤掉；原本就在页面上的照片保留。
    const addedPhotos = snapshot.photoUrls || [];
    const nextPhotos = this.data.photos.filter((photo) => !(photo.isNew && addedPhotos.includes(photo.url)));
    if (nextPhotos.length !== this.data.photos.length) patch.photos = nextPhotos;
    const hasLift = !!(snapshot.lift && typeof snapshot.lift.value === 'boolean');

    if (Object.keys(patch).length) {
      if ('belongings' in patch) patch.belongingOptions = this.belongingOptionsFromText(patch.belongings);
      await new Promise((resolve) => this.setData(patch, resolve));
    }
    // 先按快照恢复检查项，再把举升状态还原：举升组的自动未检与可记录状态才和原来一致。
    if (hasLift) {
      await this.applyAssistantLiftState(
        snapshot.lift.value ? 'lifted' : 'not_lifted',
        null,
        { record: false }
      );
      names.push('举升');
    }
    if (Object.keys(patch).length || hasLift) {
      this.syncItemPhotos();
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关记录已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  // 店员在对话里点「撤回这次改动」。
  async onAssistantUndo(event) {
    const messageId = ((event && event.detail) || {}).messageId || '';
    if (!messageId || this.data.readOnly) return;
    const outcome = await this.undoAssistantApply(messageId);
    wx.showToast({
      title: outcome.done ? '已撤回这次改动' : outcome.reason,
      icon: 'none'
    });
  },

  // ---------- 「全部好了」的逐项协商：还没记录的必检项，由店员自己处置 ----------
  assistantGapItems() {
    const list = [];
    this.itemRefs().forEach((ref) => {
      const item = ref.item;
      if (item.locked || item.liftBlocked) return;
      if (!this.isRequiredNow(item)) return;
      // 已经有结论的（含店员明确记的未检）不算缺口。
      if (item.result) return;
      list.push({ key: item.key, checklistKey: item.checklistKey || '', name: item.name });
    });
    return list.slice(0, 12);
  },

  // 店员逐项选择：未检、已检正常、已检异常、现在去检测。
  async onAssistantGap(event) {
    if (this.data.readOnly) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    const ref = this.assistantItemRef(detail);
    if (!ref) {
      wx.showToast({ title: '清单里已找不到这一项', icon: 'none' });
      return;
    }
    const item = ref.item;
    if (item.locked) {
      wx.showToast({ title: '这一项已锁定，不能修改', icon: 'none' });
      return;
    }
    // 现在去检测：定位并高亮，不改任何记录。
    if (action === 'inspect') {
      this.locateItem({ key: item.key });
      this.setData({ [ref.path + '.aiFocus']: true });
      setTimeout(() => {
        this.setData({ [ref.path + '.aiFocus']: false });
      }, 2600);
      wx.showToast({ title: `已定位到「${item.name}」，检查完再发给我`, icon: 'none' });
      return;
    }
    if (item.liftBlocked && (action === 'normal' || action === 'abnormal')) {
      wx.showToast({ title: '这一项需要举升后才能检查', icon: 'none' });
      return;
    }
    const result = action === 'normal' ? 'normal' : (action === 'abnormal' ? 'abnormal' : 'unchecked');
    const patch = {};
    const undo = this.assistantUndoOf(messageId);
    this.recordAssistantUndoItem(undo, item);
    this.writeAssistantItemState(patch, ref, {
      result,
      bodyPart: item.bodyPart || '',
      note: item.note || ''
    });
    await new Promise((resolve) => this.setData(patch, resolve));
    this.syncItemPhotos();
    this.refreshGroupSummaries();
    this.schedulePersistDraft();

    // 处置完这一项就从缺口里去掉；还有缺口就继续问，补齐后推进按钮随之可用。
    const remaining = this.assistantGapItems();
    const progress = this.assistantProgress();
    this.pushAssistantApplied(messageId, {
      gaps: remaining,
      progressText: progress.text,
      advance: progress.advance,
      undoable: true,
      undo
    });
    const labels = { unchecked: '已记为未检', normal: '已记为正常', abnormal: '已记为异常' };
    wx.showToast({
      title: result === 'abnormal'
        ? '已记为异常，请补部位与说明'
        : `「${item.name}」${labels[result] || '已记录'}`,
      icon: 'none'
    });
  },

  // 追问的两个选项：记为车主诉求就填进接车单并落地这次编排；只是检查发现就只留一条回执。
  async onAssistantAnswer(event) {
    if (this.data.readOnly) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const summary = (this.assistantSummaries || {})[messageId];
    const ask = summary && summary.ask;
    if (!ask || ask.status !== 'pending') return;
    let patch = {};
    if (detail.decision === 'accept') {
      if (this.data.intakeLocked) {
        wx.showToast({ title: '接车信息已锁定，不能修改', icon: 'none' });
        return;
      }
      const current = String((this.data.intake || {}).demand || '').trim();
      if (current && current !== ask.value) {
        wx.showToast({ title: '车主诉求已经填过了', icon: 'none' });
        return;
      }
      const undo = this.assistantUndoOf(messageId);
      let undoChanged = false;
      if (!current) {
        await new Promise((resolve) => this.setData({ 'intake.demand': ask.value }, resolve));
        this.schedulePersistDraft();
        if (!undo.fields.some((entry) => entry.path === 'intake.demand')) {
          undo.fields.push({ path: 'intake.demand', value: '' });
          undoChanged = true;
        }
        this.assistantUndo[messageId] = undo;
        await this.saveAssistantIntake();
        const plan = (this.assistantPlans || {})[messageId];
        if (plan) await this.landAssistantPlan(plan);
      }
      ask.status = 'accepted';
      ask.acceptedText = `已把「${ask.value}」记进车主诉求`;
      const prevFields = String(summary.fieldsText || '');
      patch = {
        ask,
        fieldsText: !current
          ? ((prevFields ? prevFields + '、' : '') + `车主诉求 ${ask.value}`)
          : prevFields
      };
      if (undoChanged) {
        patch.undo = undo;
        patch.undoable = true;
      }
    } else {
      ask.status = 'rejected';
      ask.rejectedText = '好，只按检查发现记，不算车主诉求';
      patch = { ask };
    }
    const progress = this.assistantProgress();
    this.pushAssistantApplied(messageId, Object.assign(patch, {
      progressText: progress.text,
      advance: progress.advance
    }), 'update');
  },

  recognizeUnboundPhoto(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const photo = this.data.photos[index];
    if (!photo || photo.locked || photo.aiLoading) return;
    if (photo.uploading || photo.uploadError || !photo.url) {
      wx.showToast({ title: '请等待照片上传成功或先重试', icon: 'none' });
      return;
    }
    const ownerKey = 'photo_' + index;
    const request = this.nextAiRequest(ownerKey);
    this.setData({
      [`photos[${index}].aiLoading`]: true,
      [`photos[${index}].aiMessage`]: '',
      [`photos[${index}].aiProposal`]: null
    });
    api.suggestPhotoCaption(this.data.orderId, {
      photoId: photo.isNew ? '' : (photo.id || ''),
      url: photo.url,
      context: { itemName: photo.boundName || '', bodyPart: photo.bodyPart || '', note: '' }
    }).then((result) => {
      if (!this.isAiRequestCurrent(ownerKey, request)) return;
      const current = this.data.photos[index];
      if (!current) return;
      if (!result || result.unclear || !result.caption) {
        this.setData({
          [`photos[${index}].aiLoading`]: false,
          [`photos[${index}].aiMessage`]: (result && result.message) || '看不清细节，请直接手工填写说明'
        });
        return;
      }
      if (current.caption && current.captionSource === 'manual' && current.caption !== result.caption) {
        this.setData({
          [`photos[${index}].aiLoading`]: false,
          [`photos[${index}].aiProposal`]: result.caption,
          [`photos[${index}].aiMessage`]: '已有手填说明，未覆盖'
        });
        return;
      }
      this.setData(Object.assign({}, this.captionDisplayPatch(index, {
        caption: result.caption,
        hasCaption: true,
        captionStatus: 'confirmed',
        captionSource: 'manual',
        aiLoading: false,
        aiMessage: result.cached ? '已使用上次识别结果，可直接修改' : '已填入照片说明，可直接修改'
      })), () => this.schedulePersistDraft());
    }).catch((error) => {
      if (!this.isAiRequestCurrent(ownerKey, request)) return;
      this.setData({
        [`photos[${index}].aiLoading`]: false,
        [`photos[${index}].aiMessage`]: error.message || '暂时无法识别，请手工填写'
      });
    });
  },

  applyUnboundAiProposal(event) {
    const index = Number(event.currentTarget.dataset.index);
    const photo = this.data.photos[index];
    if (!photo || !photo.aiProposal) return;
    this.setData(Object.assign({}, this.captionDisplayPatch(index, {
      caption: photo.aiProposal,
      hasCaption: true,
      captionStatus: 'confirmed',
      captionSource: 'manual',
      aiProposal: null,
      aiMessage: '已采用 AI 说明'
    })), () => this.schedulePersistDraft());
  },

  removePhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const current = this.data.photos[index];
    if (!current || current.locked) return;
    const removeLocal = () => {
      const liveIndex = this.data.photos.findIndex((photo) => photo.id === current.id);
      if (liveIndex < 0) return;
      const photos = this.data.photos.slice();
      photos.splice(liveIndex, 1);
      this.setData({ photos }, () => this.syncItemPhotos());
    };
    if (current.photoId) {
      api.deletePendingPhoto(this.data.orderId, current.photoId)
        .then(removeLocal)
        .catch((error) => wx.showToast({ title: error.message || '删除照片失败，请重试', icon: 'none' }));
      return;
    }
    removeLocal();
  },

  hasIntakeDraftContent() {
    const intake = this.data.intake;
    return !!(intake.plate || intake.mileage || intake.demand || intake.vin
      || intake.brand || intake.model || intake.modelYear || intake.engineModel
      || intake.chassisCode || intake.displacement || intake.gearbox
      || intake.ownerName || intake.ownerPhone || this.data.fuelLevel || this.data.belongings);
  },

  validateIntake() {
    if (this.data.intakeLocked) return true;
    const intake = this.data.isVehicleSchemaV2
      ? Object.assign({}, this.data.intake, { fuelLevel: this.data.fuelLevel })
      : this.data.intake;
    const fields = [
      { key: 'plate', label: '车牌', target: 'field-intake-plate' },
      { key: 'demand', label: '车主诉求', target: 'field-intake-demand' },
      {
        key: 'vin', label: '车架号 VIN', target: 'field-intake-vin',
        validate: (value) => !value || isValidVin(value),
        message: '请核对 17 位车架号及第 10 位年份码'
      }
    ];
    if (!this.data.isVehicleSchemaV2) {
      fields.splice(1, 0, { key: 'mileage', label: '进店里程', target: 'field-intake-mileage' });
    }
    const result = validation.collectErrors(fields, intake);
    if (result.valid) {
      this.setData({
        'fieldErrors.plate': '', 'fieldErrors.mileage': '', 'fieldErrors.demand': '', 'fieldErrors.vin': '', 'fieldErrors.fuelLevel': '',
        formErrors: [],
        formErrorGroups: [],
        formErrorVisible: false
      });
      return true;
    }
    validation.showErrors(this, result.errors, {
      title: '接车登记待完善',
      toast: false,
      beforeScroll: () => {
        const patch = { intakeExpanded: true, v2Step: 1 };
        if (result.errors.some((error) => error.key === 'fuelLevel')) patch.activeWorkspace = 'intake';
        return new Promise((resolve) => this.setData(patch, resolve));
      }
    });
    return false;
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.locate(this, error, {
      beforeScroll: () => new Promise((resolve) => {
        if (String(error.key).startsWith('item:') || error.itemKey) {
          const itemKey = error.itemKey || String(error.key).slice(5).split(':')[0];
          // 保持全部视图定位：切换筛选会让已确认的项从列表消失，店员无法回头修改或补充材料。
          if (this.data.isVehicleSchemaV2) {
            const ownerGroup = this.data.checklist.find((group) => group.items.some((it) => it.key === itemKey));
            const targetStep = ownerGroup && ownerGroup.step ? ownerGroup.step : 3;
            if (targetStep !== this.data.v2Step) {
              this.setData({ v2Step: targetStep, activeWorkspace: targetStep === 3 ? 'vehicle' : 'intake' }, () => this.refreshGroupSummaries());
            }
          }
          this.locateItem({ key: itemKey });
          setTimeout(resolve, 300);
        } else {
          this.setData({ intakeExpanded: true, v2Step: 1, activeWorkspace: 'intake' }, () => {
            this.refreshGroupSummaries();
            resolve();
          });
        }
      })
    });
  },

  // 完成预检前的清单校验（前端定位到具体项 + 后端兜底）
  validateCompletion() {
    const refs = this.itemRefs();
    const invalidPatch = {};
    const errors = [];
    let firstError = null;

    const mark = (ref, message, toast, kind) => {
      invalidPatch[ref.path + '.invalid'] = true;
      invalidPatch[ref.path + '.errorText'] = message;
      const error = {
        key: `item:${ref.item.key}:${message}`,
        itemKey: ref.item.key,
        label: ref.item.name,
        message,
        target: `item-${ref.item.key}`,
        kind,
        safety: !!ref.item.safety
      };
      errors.push(error);
      if (!firstError) firstError = { ref, message, toast, error };
    };

    refs.forEach((ref) => {
      const item = ref.item;
      if (item.hidden) return;
      let message = '';
      let toast = '';
      let kind = '';
      if (item.liftBlocked && (item.result === 'normal' || item.result === 'abnormal')) {
        message = item.v2Item ? '需举升后才能检查' : '需举升后才能检查，请改为未检查或不适用';
        toast = '需举升后才能检查';
        kind = 'lift';
      } else if (item.result === 'abnormal') {
        kind = 'abnormal';
        if (item.v2Item && !item.action) {
          message = '请选择建议（换 / 修 / 调 / 紧 / 清 / 加）';
          toast = '请选择建议';
        } else if (!item.handling) {
          message = '请选择处理结论';
          toast = '请选择处理结论';
        } else if (!item.symptomOnly && (!item.bodyPart || !String(item.bodyPart).trim())) {
          message = '请注明具体部位';
          toast = '请注明具体部位';
        } else if (!item.note || !String(item.note).trim()) {
          message = '请写清看到的情况和处理建议';
          toast = '请写清情况和处理建议';
        }
      } else if (item.result === 'na' && !item.v2Item && (!item.note || !String(item.note).trim())) {
        message = '请填写不适用原因';
        toast = '请填写不适用原因';
        kind = 'na';
      } else if (this.isRequiredNow(item) && !item.result) {
        message = item.v2Item ? '必检项未确认，请选择正常、异常或本车无此装置' : '必检项未确认，请选择正常、异常、未检或不适用';
        toast = item.v2Item ? '必检项未确认' : '必检项未检查';
        kind = 'required';
      }
      if (message) mark(ref, message, toast, kind);
    });

    // 仪表留证（里程表照片必拍、油量表选拍）属第 1 页责任，已在离开第 1 页时由 validateIntakeEvidence 校验，完成预检不再重复拦截。

    // 清除上一轮已恢复项的错误标记
    refs.forEach((ref) => {
      if (!invalidPatch[ref.path + '.invalid'] && ref.item.invalid) {
        invalidPatch[ref.path + '.invalid'] = false;
        invalidPatch[ref.path + '.errorText'] = '';
      }
    });

    if (!firstError) {
      invalidPatch.formErrors = [];
      invalidPatch.formErrorGroups = [];
      invalidPatch.formErrorVisible = false;
      if (Object.keys(invalidPatch).length) this.setData(invalidPatch);
      return true;
    }

    // 面板按原因合并：同一句提示只显示一行并写明数量，避免 7 条重复文案占满屏幕。
    const groups = [];
    const groupsByReason = new Map();
    errors.forEach((error) => {
      const reasonKey = `${error.kind}:${error.message}`;
      const existing = groupsByReason.get(reasonKey);
      if (existing) {
        existing.count += 1;
        if (error.safety) existing.safetyCount += 1;
        existing.names.push(error.label);
        return;
      }
      const group = Object.assign({}, error, {
        count: 1,
        safetyCount: error.safety ? 1 : 0,
        names: [error.label]
      });
      groupsByReason.set(reasonKey, group);
      groups.push(group);
    });
    groups.forEach((group) => {
      if (group.kind === 'intake_evidence') {
        group.label = group.names.length > 1 ? `接车必拍留证未齐（${group.names.length} 项）` : group.names[0];
        group.message = '里程表照片必须拍齐并上传成功（光填文字不算）';
        group.actionLabel = '去拍摄';
      } else if (group.kind === 'required') {
        group.label = `还有 ${group.count} 项${group.safetyCount === group.count ? '安全必检' : '必检'}未确认`;
        group.message = '逐项确认检查结果（正常、异常、未检或不适用）';
        group.actionLabel = '逐项确认';
      } else if (group.count > 1) {
        group.label = `${group.names[0]} 等 ${group.count} 项`;
      }
    });
    const onlyRequired = groups.length === 1 && groups[0].kind === 'required';

    this.setData(invalidPatch);
    validation.showErrors(this, errors, {
      title: onlyRequired ? groups[0].label : (firstError.isEvidence ? '接车仪表留证待补齐' : `检查清单待完善（${errors.length}）`),
      groups,
      summary: `共 ${errors.length} 项需补充，点击可定位`,
      toast: false,
      beforeScroll: () => {
        const ref = firstError.ref;
        if (!ref || firstError.isEvidence) {
          return new Promise((resolve) => {
            const targetStep = 1;
            this.setData({ v2Step: targetStep, activeWorkspace: 'intake', intakeExpanded: true, checkFilter: 'all' }, () => {
              this.refreshGroupSummaries();
              setTimeout(resolve, 100);
            });
          });
        }
        return new Promise((resolve) => {
          const expandAndScroll = () => {
            const pos = ref.list === 'checklist'
              ? this.resolveItemPosition('checklist', ref.gi, ref.ii, ref.itemKey || (ref.item && ref.item.key))
              : { gi: ref.gi };
            const group = ref.list === 'checklist' ? this.data.checklist[pos.gi] : null;
            const switchStep = this.data.isVehicleSchemaV2
              ? { v2Step: ref.list === 'extras' ? 3 : ((group && group.step) || 3), activeWorkspace: (ref.list === 'extras' || (group && group.step === 3)) ? 'vehicle' : 'intake' }
              : {};
            const expand = Object.assign({}, switchStep, group && group.collapsed ? { [`checklist[${pos.gi}].collapsed`]: false } : {});
            this.setData(expand, () => setTimeout(resolve, 100));
          };
          if (this.data.checkFilter !== 'all') {
            // 先清除筛选并重算 visible，否则目标项仍处于 hidden，选择器查不到位置
            this.setData({ checkFilter: 'all' }, () => {
              this.refreshGroupSummaries();
              expandAndScroll();
            });
          } else {
            expandAndScroll();
          }
        });
      }
    });
    return false;
  },

  countFailedPhotos() {
    const inspectionFailed = this.data.photos.filter((photo) => photo.isNew && (!photo.url || photo.uploadError)).length;
    return { total: inspectionFailed, intake: 0, inspection: inspectionFailed };
  },

  settledPhotos(list) {
    return list.filter((photo) => !photo.isNew || (photo.url && !photo.uploadError));
  },

  async waitUploads() {
    const tasks = [...(this.uploadTasks ? this.uploadTasks.values() : [])];
    if (!tasks.length) return;
    wx.showLoading({ title: '等待图片上传', mask: true });
    try {
      await Promise.all(tasks.map((task) => task.catch(() => null)));
    } finally {
      wx.hideLoading();
    }
  },

  inspectionPhotosPayload(settledOnly) {
    return this.data.photos
      .filter((photo) => !(this.data.recordsLocked && !photo.isNew && (photo.stage || 'intake') === 'intake'))
      .filter((photo) => !settledOnly || !photo.isNew || (photo.url && !photo.uploadError))
      .map(publicPhoto);
  },

  inspectionItemsPayload() {
    const photos = this.data.photos;
    const firstBoundPhotoId = (item) => {
      const bound = photos.find((photo) => photo.itemKey === item.key && photo.url && !photo.uploadError);
      return bound ? (bound.photoId || (!bound.isNew ? bound.id : '')) : '';
    };
    return this.allItems({ includeSwitchHidden: true }).map((item) => {
      const result = item.result || '';
      const base = {
        id: item.id || undefined,
        key: item.key,
        name: item.name,
        groupName: item.groupName || '',
        checklistKey: item.checklistKey || '',
        result,
        handling: result === 'abnormal' ? (item.handling || '') : '',
        action: result === 'abnormal' ? (item.action || '') : '',
        measure: item.measure || '',
        bodyPart: item.bodyPart || '',
        photoId: item.result === 'abnormal' ? firstBoundPhotoId(item) : '',
        note: item.note || ''
      };
      if (this.data.isVehicleSchemaV2) {
        base.planSource = item.vehiclePlanItem ? VEHICLE_PLAN_SOURCE : '';
        base.planRequired = item.vehiclePlanItem ? !!item.planRequired : false;
        base.planMethod = item.vehiclePlanItem ? (item.planMethod || 'visual') : '';
        base.planGuide = item.vehicleGuide || '';
        base.planReason = item.vehicleReason || '';
      }
      return base;
    });
  },

  // 保存成功后用服务端返回刷新照片与检查项（保留未传成功的本地照片）
  applySavedOrder(saved) {
    // 用服务端返回的检查项建立 id → key 映射（新单首存后本地 id 尚未回写）
    const keyByChecklistKey = new Map(this.allItems().map((item) => [item.checklistKey, item.key]));
    const keyByName = new Map(this.allItems().map((item) => [item.name, item.key]));
    const idToItemKey = new Map();
    (saved.inspectionItems || []).forEach((item) => {
      const key = keyByChecklistKey.get(item.checklistKey) || keyByName.get(item.name);
      if (key) idToItemKey.set(item.id, key);
    });
    const savedPhotos = (saved.photos || [])
      .filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake'))
      .map((photo) => {
      const view = inspectionPhotoView(photo, this.data.recordsLocked, this.data.readOnly);
      view.itemKey = idToItemKey.get(photo.inspectionItemId) || '';
      return view;
    });
    const bodyPartsKey = this.allItems().find((item) => item.checklistKey === 'body_parts');
    savedPhotos.forEach((photo) => {
      if (photo.evidenceKind) photo.itemKey = '';
      if (!photo.itemKey && !photo.evidenceKind && (photo.stage || 'intake') === 'intake' && bodyPartsKey) {
        photo.itemKey = bodyPartsKey.key;
        photo.bodyPart = photo.bodyPart || '车身外观';
      }
    });
    const pending = this.data.photos.filter((photo) => photo.isNew && (photo.uploadError || !photo.url));
    const patch = { order: saved, photos: savedPhotos.concat(pending) };

    const byName = new Map((saved.inspectionItems || []).map((item) => [item.name, item]));
    const writeBack = (item, path) => {
      const server = byName.get(item.name);
      if (!server) return;
      patch[path + '.id'] = server.id;
      patch[path + '.result'] = server.result || '';
      patch[path + '.handling'] = server.handling || '';
      patch[path + '.measure'] = server.measure || '';
      patch[path + '.action'] = server.action || '';
      patch[path + '.actionLabel'] = server.action ? actionLabel(server.action) : '';
      patch[path + '.actionReady'] = !!server.action;
      patch[path + '.photoId'] = server.photoId || '';
      patch[path + '.note'] = server.note || '';
      patch[path + '.bodyPart'] = server.bodyPart || item.bodyPart || '';
      patch[path + '.handlingLabel'] = server.handlingLabel || handlingLabel(server.handling);
      patch[path + '.handlingDescription'] = (HANDLING_META[server.handling] || {}).desc || '';
    };
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      writeBack(item, `checklist[${gi}].items[${ii}]`);
    }));
    this.data.extras.forEach((item, ei) => writeBack(item, `extras[${ei}]`));

    if (saved && saved.plate && saved.mileage && saved.demand) patch.intakeExpanded = false;
    this.setData(patch, () => {
      this.applyBodyPartFromPhotos();
      this.syncItemPhotos();
      this.refreshGroupSummaries();
    });
  },

  intakePayload() {
    const intake = this.data.intake;
    return {
      plate: formatRecognizedPlate(intake.plate),
      vin: intake.vin,
      brand: intake.brand,
      model: intake.model,
      modelYear: intake.modelYear,
      engineModel: intake.engineModel,
      chassisCode: intake.chassisCode,
      displacement: intake.displacement,
      gearbox: intake.gearbox,
      ...(this.data.isVehicleSchemaV2 && this.data.fuelType && this.data.fuelType !== 'unknown' ? { fuelType: this.data.fuelType } : {}),
      mileage: intake.mileage,
      demand: intake.demand,
      ownerName: intake.ownerName,
      ownerPhone: intake.ownerPhone,
      expectedDeliveryAt: this.data.order ? this.data.order.expectedDeliveryAt : null
    };
  },

  async saveAll(patch) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) throw new Error('当前角色不能保存预检记录');
    if (!this.validateIntake()) throw new Error('请先补齐接车必填资料');
    await this.waitUploads();
    const failed = this.countFailedPhotos();
    if (failed.total) {
      throw new Error('有 ' + failed.total + ' 张照片未上传成功，请点击重试或删除后再完成');
    }

    let intake = this.data.intake;
    if (!this.data.intakeLocked) {
      const vinBeforeSave = intake.vin;
      if (this.data.vinDecoding && this.vinDecodePromise) {
        await this.vinDecodePromise;
      } else if (intake.vin && intake.vin !== this.lastDecodedVin && !(intake.brand && intake.model)) {
        await this.decodeVinModel({ silent: true });
      }
      intake = this.data.intake;
      if (intake.vin !== vinBeforeSave) {
        throw new Error('车架号已修改，请核对后重新保存');
      }
      const savedIntake = await api.updateOrder(this.data.orderId, this.intakePayload());
      this.setData({ order: savedIntake });
    }

    const saved = await api.updateOrder(this.data.orderId, Object.assign({
      photos: this.inspectionPhotosPayload(),
      items: this.inspectionItemsPayload(),
      fuelLevel: this.data.fuelLevel,
      belongings: this.data.belongings,
      precheckMode: this.data.precheckMode,
      liftDone: true,
      symptomCondition: this.data.symptomCondition,
      manageIntakePhotos: true
    }, patch));
    this.applySavedOrder(saved);
    this.ensurePlan();
    return saved;
  },

  // 翻页/存草稿共用落库核心：接车资料+照片归属+清单按草稿口径写服务器，不改工单状态。失败抛错。
  async persistStepDraft() {
    await this.waitUploads();
    if (!this.data.intakeLocked && !this.data.vinDecoding && this.hasIntakeDraftContent()) {
      const savedIntake = await api.updateOrder(this.data.orderId, Object.assign({}, this.intakePayload(), {
        draft: true
      }));
      this.setData({ order: savedIntake });
    }
    const saved = await api.updateOrder(this.data.orderId, {
      photos: this.inspectionPhotosPayload(true),
      items: this.inspectionItemsPayload(),
      fuelLevel: this.data.fuelLevel,
      belongings: this.data.belongings,
      precheckMode: this.data.precheckMode,
      liftDone: true,
      symptomCondition: this.data.symptomCondition,
      manageIntakePhotos: true
    });
    this.applySavedOrder(saved);
    // 落库成功即清本地缓存：数据已在服务器，缓存只是「未保存」的临时持有，留着会在重进/跨设备时反盖服务器。
    this.clearDraft();
    this.ensurePlan();
    return saved;
  },

  // A 口径：翻页前先落库，成功才执行切页；失败停留当前页并提示重试，确保进下一页前数据已在服务器。
  async advanceWithPersist(advanceFn) {
    if (this._advancing) return false;
    this._advancing = true;
    this.setData({ saving: true });
    let persisted = false;
    try {
      await this.persistStepDraft();
      persisted = true;
    } catch (error) {
      if (typeof console !== 'undefined' && console.warn) console.warn('[inspect] 翻页落库失败', error);
      // 4xx 校验类失败（如品牌与车型矛盾）直接把原因告诉店员，其余按保存失败提示重试。
      const message = error && (error.statusCode === 400 || error.status === 400) && error.message
        ? error.message
        : '保存失败，请重试后再翻页';
      wx.showToast({ title: message, icon: 'none', duration: 2600 });
    } finally {
      this._advancing = false;
      this.setData({ saving: false });
    }
    if (!persisted) return false;
    await advanceFn();
    return true;
  },

  async saveDraft() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.saving || this.data.readOnly) return;
    this.setData({ saving: true });
    try {
      await this.persistStepDraft();
      const failed = this.countFailedPhotos();
      wx.showToast({
        title: failed.total ? ('草稿已保存，' + failed.total + ' 张照片待重试或删除') : '草稿已保存',
        icon: 'none'
      });
    } catch (error) {
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  completePrecheck(options) {
    const opts = options || {};
    // 未举升时举升组整组记为未检，店员不必逐项表态就能完成预检。
    this.syncLiftAutoUnchecked();
    // 先校验接车基础资料，再校验检查清单；否则新空单会先被必检项错误带到清单区，
    // 反而漏掉车牌、里程和诉求这些更优先的建档信息。
    if (!this.validateIntake()) return;
    if (!this.validateCompletion()) return;
    this.setData({ saving: true });
    const abnormalCount = this.allItems().filter((item) => item.result === 'abnormal').length;
    this.saveAll({
      inspectState: 'done',
      complete: true,
      timelineText: abnormalCount ? ('预检完成，' + abnormalCount + ' 项异常需处理') : '预检完成'
    }).then(() => {
      this.clearDraft();
      wx.showToast({ title: '预检已完成', icon: 'success' });
      setTimeout(() => this.backToOrder(), 600);
    }).catch((error) => {
      this.setData({ saving: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
    });
  },

  backToOrder() {
    const pages = getCurrentPages();
    const previous = pages.length > 1 ? pages[pages.length - 2] : null;
    if (previous && previous.route === 'pages/order/detail/index') {
      wx.navigateBack();
      return;
    }
    wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  submitPrecheck() {
    if (this.data.saving || this.data.readOnly) return;
    if (this.data.recordsLocked) {
      this.setData({ saving: true });
      this.saveAll({
        inspectState: this.data.order && this.data.order.inspectState === 'normal' ? 'normal' : 'done',
        timelineText: '补充检查发现'
      }).then(() => {
        this.clearDraft();
        wx.showToast({ title: '补充发现已保存', icon: 'success' });
        setTimeout(() => this.backToOrder(), 600);
      }).catch((error) => {
        this.setData({ saving: false });
        wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      });
      return;
    }
    this.completePrecheck();
  },

  // 批量标记候选：非举升锁定的空白项；安全项仅限当前模式下的必检项
  markNormalCandidates() {
    const candidates = [];
    this.data.checklist.forEach((group, gi) => {
      group.items.forEach((item, ii) => {
        if (item.result || item.liftBlocked || item.locked || item.hidden) return;
        if (item.safety && !this.isRequiredNow(item)) return;
        candidates.push({ gi, ii, item });
      });
    });
    return candidates;
  },

  markNormal() {
    if (this.data.saving || this.data.recordsLocked || this.data.readOnly) return;
    if (this.data.precheckMode !== 'quick') return;
    const candidates = this.markNormalCandidates();
    if (!candidates.length) {
      wx.showToast({ title: '没有可批量标记的空白项', icon: 'none' });
      return;
    }
    const safetyNames = candidates.filter((entry) => entry.item.safety).map((entry) => entry.item.name);
    this.setData({
      markNormalSheet: {
        visible: true,
        total: candidates.length,
        safetyCount: safetyNames.length,
        safetyNames
      }
    });
  },

  closeMarkNormalSheet() {
    if (!this.data.markNormalSheet.visible) return;
    this.setData({ 'markNormalSheet.visible': false });
  },

  confirmMarkNormal() {
    if (!this.data.markNormalSheet.visible || this.data.saving) return;
    const total = this.data.markNormalSheet.total;
    const patch = { 'markNormalSheet.visible': false };
    this.markNormalCandidates().forEach(({ item }) => {
      const path = this.itemPath('checklist', 0, 0, item.key);
      patch[`${path}.result`] = 'normal';
      patch[`${path}.handling`] = '';
    });
    this.setData(patch, () => {
      this.refreshGroupSummaries();
      this.schedulePersistDraft();
      wx.showToast({ title: '已标记 ' + total + ' 项', icon: 'none' });
    });
  }
});
