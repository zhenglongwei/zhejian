// 拆检前的非拆检评估规则：硬校验只管可验证的结构/真实检查引用，语义分歧交店员确认与车主独立判断。
const crypto = require('node:crypto');
const { badRequest } = require('../lib/http-error');
const { teardownResultLabel } = require('../../../constants/teardown');

const NOT_DONE_REASONS = {
  cannot_observe_target: '不拆检看不到目标部位或内部状态',
  no_equipment: '本店暂不具备对应非拆检设备',
  cost_or_risk_disproportionate: '非拆检进一步排查的成本或风险明显不合算',
  inconclusive_by_method: '现有非拆检方法难以进一步区分',
  technician_decision: '技师现场判断需拆检确认'
};

const GENERIC_DOUBTS = new Set([
  '进一步检查', '进一步确诊', '进一步排查', '排除隐患', '继续检查', '待定', '需进一步确认'
]);

// 高频别名归一：只用于同义去重，父子包含关系不做硬拒。
const PART_ALIAS_GROUPS = [
  ['brake_pad', ['刹车片', '制动片', '摩擦片', '刹车皮']],
  ['brake_caliper', ['分泵', '卡钳', '制动钳']],
  ['brake_disc', ['刹车盘', '制动盘', '碟盘']],
  ['brake_master_cylinder', ['刹车总泵', '制动总泵', '总泵']],
  ['brake_system_assembly', ['制动总成', '制动器', '刹车总成']],
  ['wheel_bearing', ['轮毂轴承', '车轮轴承', '轴承']],
  ['control_arm', ['下摆臂', '下支臂', '摆臂']],
  ['tie_rod', ['方向机拉杆', '转向拉杆', '横拉杆', '拉杆球头']],
  ['shock_absorber', ['减震器', '避震器']],
  ['valve_cover', ['气门室盖', '气缸盖罩']],
  ['oil_pan', ['油底壳']]
];

const SIDE_OPTIONS = ['left_front', 'right_front', 'left_rear', 'right_rear', 'front', 'rear', 'left', 'right', ''];

function clean(value, max = 300) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function canonicalPartKey(part) {
  const text = clean(part, 80).toLowerCase();
  if (!text) return '';
  for (const [key, aliases] of PART_ALIAS_GROUPS) {
    if (aliases.some((alias) => text.includes(alias.toLowerCase()))) {
      return key;
    }
  }
  return text.replace(/^(左前|右前|左后|右后|左侧|右侧|前轮|后轮|前部|后部|左|右)/, '') || text;
}

function normalizeSide(part, explicitSide) {
  const raw = clean(explicitSide, 20);
  if (SIDE_OPTIONS.includes(raw)) return raw;
  const text = clean(part, 80);
  const pairs = [
    [/左前/, 'left_front'], [/右前/, 'right_front'], [/左后/, 'left_rear'], [/右后/, 'right_rear'],
    [/前桥|前轮|前部/, 'front'], [/后桥|后轮|后部/, 'rear'],
    [/左侧|左边/, 'left'], [/右侧|右边/, 'right']
  ];
  const hit = pairs.find(([re]) => re.test(text));
  return hit ? hit[1] : '';
}

function normalizeNonTeardownBasis(input, fallbackDoubt = '') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const doubt = clean(input.doubt || fallbackDoubt, 300);
  const rawChecks = Array.isArray(input.checks) ? input.checks : [];
  const checks = rawChecks.map((entry) => {
    const source = entry && typeof entry === 'object' ? entry : {};
    if (source.status === 'done') {
      return { status: 'done', inspectionItemId: clean(source.inspectionItemId, 191) };
    }
    return {
      status: clean(source.status, 20) || 'not_done',
      reasonCode: clean(source.reasonCode, 50),
      ...(clean(source.note, 200) ? { note: clean(source.note, 200) } : {})
    };
  });
  return { doubt, checks };
}

function validateBasisHard(input, inspectionItems, fallbackDoubt = '') {
  const basis = normalizeNonTeardownBasis(input, fallbackDoubt);
  if (!basis || !basis.doubt || GENERIC_DOUBTS.has(basis.doubt)) {
    throw badRequest('请写明具体未明疑点，不能只写“进一步检查/排除隐患”', 'NON_TEARDOWN_BASIS_INCOMPLETE');
  }
  const inspectionById = new Map((inspectionItems || []).map((item) => [String(item.id), item]));
  for (const check of basis.checks) {
    if (check.status === 'done') {
      const found = check.inspectionItemId ? inspectionById.get(String(check.inspectionItemId)) : null;
      if (!found || !['normal', 'abnormal'].includes(String(found.result || ''))) {
        throw badRequest('关联的已做检查记录不存在或尚未检查，不能作为非拆检依据', 'NON_TEARDOWN_CHECK_NOT_FOUND');
      }
    } else if (check.status === 'not_done') {
      if (!Object.prototype.hasOwnProperty.call(NOT_DONE_REASONS, check.reasonCode)) {
        throw badRequest('请选择未做非拆检检查的具体原因', 'NON_TEARDOWN_REASON_INVALID');
      }
    } else {
      throw badRequest('非拆检检查状态不合法', 'NON_TEARDOWN_CHECK_STATUS_INVALID');
    }
  }
  return basis;
}

function verifiedDoneChecks(basis, inspectionItems) {
  const byId = new Map((inspectionItems || []).map((item) => [String(item.id), item]));
  const result = [];
  for (const check of (basis && Array.isArray(basis.checks) ? basis.checks : [])) {
    if (check.status !== 'done') continue;
    const found = byId.get(String(check.inspectionItemId || ''));
    if (!found || !['normal', 'abnormal'].includes(String(found.result || ''))) continue;
    result.push({
      id: found.id,
      name: found.name || '',
      result: found.result,
      resultLabel: teardownResultLabel(found.result),
      note: String(found.note || ''),
      handling: found.handling || ''
    });
  }
  return result;
}

function basisHash(basis) {
  const normalized = basis || { doubt: '', checks: [] };
  const stable = {
    doubt: normalized.doubt || '',
    checks: (normalized.checks || []).slice().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function scopeBasisHash(items) {
  const stable = (items || []).map((item) => ({
    id: item.id,
    part: item.part || '',
    inspectTarget: item.inspectTarget || '',
    basis: basisHash(item.nonTeardownBasis)
  })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function effectiveBasisOf(item) {
  return item && item.nonTeardownBasis && typeof item.nonTeardownBasis === 'object'
    ? item.nonTeardownBasis
    : { doubt: (item && item.reason) || '', checks: [] };
}

function basisWarnings(items, inspectionItems) {
  const lacking = (items || []).filter((item) => verifiedDoneChecks(effectiveBasisOf(item), inspectionItems).length === 0);
  if (!lacking.length) return [];
  const names = lacking.map((item) => item.part).join('、');
  return [`「${names}」尚未关联已做的不拆检检查记录，非拆检排除评估需店员确认后再给车主授权`];
}

function unconfirmedBasisWarnings(items, inspectionItems) {
  const unconfirmed = (items || []).filter((item) => {
    const basis = effectiveBasisOf(item);
    return verifiedDoneChecks(basis, inspectionItems).length === 0 && item.basisConfirmedHash !== basisHash(basis);
  });
  if (!unconfirmed.length) return [];
  const names = unconfirmed.map((item) => item.part).join('、');
  return [`「${names}」尚未关联已做的不拆检检查记录，请确认是否仍需拆检授权`];
}

function nonTeardownSummaryText(item, inspectionItems) {
  const basis = item.nonTeardownBasis || { doubt: item.reason || '', checks: [] };
  const done = verifiedDoneChecks(basis, inspectionItems);
  if (done.length) {
    return done.map((entry) => `${entry.name}：${entry.resultLabel}`).join('；');
  }
  const reasonLabels = (basis.checks || [])
    .filter((entry) => entry.status === 'not_done' && NOT_DONE_REASONS[entry.reasonCode])
    .map((entry) => NOT_DONE_REASONS[entry.reasonCode]);
  return reasonLabels.length ? reasonLabels.join('；') : '门店认为需拆检进一步确认';
}

function buildScopeSnapshot(items, { amountCents, feeTerms, risks, inspectionItems }) {
  const scopeItems = (items || []).map((item) => ({
    itemId: item.id,
    part: item.part || '',
    partKey: item.partKey || canonicalPartKey(item.part),
    side: item.side !== undefined ? item.side : normalizeSide(item.part),
    reason: item.reason || '',
    inspectTarget: item.inspectTarget || ''
  }));
  return {
    items: scopeItems,
    amountCents: Number(amountCents) || 0,
    feeTerms: clean(feeTerms, 120),
    risks: clean(risks, 500) || '拆检可能发现周边关联部位磨损或卡滞，需另行报价确认，不擅自施工',
    nonTeardownSummary: (items || []).map((item) => `${item.part}：${nonTeardownSummaryText(item, inspectionItems)}`).join('；').slice(0, 900)
  };
}

function scopeEvidenceNote(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items) || !snapshot.items.length) return '';
  const scopeText = snapshot.items.map((item) => `${item.part}（检查：${item.inspectTarget || '磨损与配合状态'}）`).join('、');
  return `拆检范围：${scopeText}。排查依据：${snapshot.nonTeardownSummary || '详见部位说明'}`.slice(0, 500);
}

function builtinInspectionForRepair(name) {
  const text = clean(name, 120);
  if (/(更换|换).*(刹车片|制动片)|(刹车片|制动片).*(更换|换)/.test(text)) {
    return ['制动片正反面磨损形态与贴合情况'];
  }
  return [];
}

function isBuiltInCovered(partOrTarget, repairLines) {
  const target = clean(partOrTarget, 120);
  if (!target) return false;
  const coveredTerms = (repairLines || []).flatMap((line) => {
    const parts = Array.isArray(line.includedInspectionParts) && line.includedInspectionParts.length
      ? line.includedInspectionParts
      : builtinInspectionForRepair(line.name);
    return parts;
  });
  return coveredTerms.some((term) => {
    if (term.includes('制动片')) return target.includes('刹车片') || target.includes('制动片') || target.includes('摩擦片');
    return target.includes(term);
  });
}

// 维修行自带的常规拆装目视/手感检查范围（只覆盖拆装过程中顺手能看的内容，不夸大成免费深拆大修诊断）。
function repairRoutineProfile(name) {
  const text = clean(name, 120);
  if (!text || /^(深度诊断|拆检)/.test(text)) return null;
  if (/(更换|换).*(刹车片|制动片)|(刹车片|制动片).*(更换|换)/.test(text)) {
    return {
      label: '更换刹车片自带的拆装卡钳/分泵、查看导向销活动、刹车盘盘面与摩擦片磨损贴合的常规工序（工时已在维修价内）',
      terms: ['刹车片', '制动片', '摩擦片', '刹车盘', '制动盘', '导向销', '滑槽', '卡钳', '制动钳', '分泵', '制动器', '制动总成', '消音片', '报警片', '防尘套', '渗漏']
    };
  }
  if (/(更换|换).*(刹车盘|制动盘)|(刹车盘|制动盘).*(更换|换)/.test(text)) {
    return {
      label: '更换刹车盘自带的拆装卡钳、查看导向销与盘面贴合的常规工序',
      terms: ['刹车盘', '制动盘', '刹车片', '制动片', '导向销', '卡钳', '分泵', '消音片', '防尘套']
    };
  }
  if (/(更换|换).*(减震器|避震器)/.test(text)) {
    return {
      label: '更换减震器自带的拆装悬挂与查看顶胶/防尘套工况的常规工序',
      terms: ['减震器', '避震器', '顶胶', '平面轴承', '防尘套', '缓冲胶', '下摆臂', '摆臂']
    };
  }
  return null;
}

const DEEP_NON_ROUTINE_RE = /(油压|阀体|缸筒内部|活塞密封圈|内部解体|精密测量|液压单元内部)/;

function scopeClausesFromText(text) {
  const raw = clean(text, 600);
  if (!raw) return [];
  const seg = raw.includes('检查范围包括') ? raw.slice(raw.indexOf('检查范围包括')) : raw;
  return seg.split(/[，,、；;。\n：:]/).map((part) => clean(part, 80))
    .filter((part) => part.length >= 4 && !/^(检查范围包括|需拆检确认|需要拆检确认|检查范围)$/.test(part))
    .filter((part) => /(刹车|制动|卡钳|分泵|导向销|消音片|防尘套|活塞|盘|片|泵|轴承|阀体|油压|变速箱|摆臂|拉杆)/.test(part));
}

// 只计算客观重叠证据，不给模型锁死结论；由 prompt 口径要求 AI 据此独立判断。
function analyzeTeardownScopeOverlap(input = {}) {
  const repairLines = Array.isArray(input.repairLines) ? input.repairLines : [];
  const profiles = repairLines
    .map((line) => ({ name: line.name, profile: repairRoutineProfile(line.name) }))
    .filter((entry) => entry.profile);
  const clauses = [];
  (input.scopeItems || []).forEach((item) => {
    if (!item) return;
    const label = item.inspectTarget ? `${item.part}（查：${item.inspectTarget}）` : String(item.part || '');
    if (label && !clauses.includes(label)) clauses.push(label);
  });
  scopeClausesFromText(input.scopeText).forEach((clause) => {
    if (!clauses.includes(clause)) clauses.push(clause);
  });
  const limited = clauses.slice(0, 10);

  const coveredDetails = [];
  const beyondRoutineClauses = [];
  limited.forEach((clause) => {
    const deepOnly = DEEP_NON_ROUTINE_RE.test(clause);
    const hits = profiles.filter((entry) => entry.profile.terms.some((term) => clause.includes(term)));
    if (!deepOnly && hits.length) {
      coveredDetails.push({
        clause,
        repairNames: [...new Set(hits.map((entry) => entry.name))],
        matchedTerms: [...new Set(hits.flatMap((entry) => entry.profile.terms.filter((term) => clause.includes(term))))].slice(0, 5)
      });
    } else {
      beyondRoutineClauses.push(clause);
    }
  });

  const repairOverlapNotes = coveredDetails.map((item) =>
    `「${item.clause}」里的「${item.matchedTerms.join('、')}」属于已报维修项目「${item.repairNames.join('、')}」拆装作业时顺手就能查看的范围（${repairLines.find((l) => item.repairNames.includes(l.name)) ? '拆装工时已在该维修行里' : '拆装工时已在维修内'}）；换件自带拆装能顺手看到的点再单收拆检费，车主端极易质疑重复收费`
  );
  const summaryText = limited.length
    ? `拆检范围识别出 ${limited.length} 个检查要点，其中 ${coveredDetails.length} 个与已报维修行自带的拆装常规查看重叠，${beyondRoutineClauses.length} 个超出常规自带范围。`
    : '未能从报价行识别出明确的拆检范围文字或部位快照，不能把候选部位池当成已关联范围。';

  return {
    totalClauseCount: limited.length,
    coveredClauseCount: coveredDetails.length,
    hasRoutineOverlap: coveredDetails.length > 0,
    repairOverlapNotes,
    beyondRoutineClauses,
    summaryText
  };
}

function brakeLikeSystemGroup(part) {
  const key = canonicalPartKey(part);
  if (key.startsWith('brake_')) return 'brake_system';
  return key;
}

function analyzeItemPoolOverlap(items) {
  const list = (items || []).filter((item) => item && item.part);
  const groups = new Map();
  list.forEach((item) => {
    const gk = `${normalizeSide(item.part)}|${brakeLikeSystemGroup(item.part)}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(item);
  });
  const notes = [];
  groups.forEach((group) => {
    if (group.length < 2) return;
    const names = group.map((item) => `「${item.part}」`).join('、');
    notes.push(`${names}同属同一侧同一制动/系统部位，检查内容存在包含或交叉关系，作为拆检收费范围叠加容易放大工作量，建议合并去重`);
  });
  return notes;
}

function classifyFeeTermsNature(feeTerms) {
  const text = clean(feeTerms, 120);
  if (!text) return '未填写收取约定';
  if (/抵扣/.test(text) && /(拒绝|不做|未维修|不在本店|外修|不修)/.test(text)) {
    return '有条件抵扣（车主不做/拒绝后续维修仍须单独付这笔费用，不是无条件不收）';
  }
  if (/全额抵扣|全部抵扣|全免/.test(text)) return '全额抵扣约定（只说明后续维修可抵钱，不能用来证明拆检范围合理）';
  if (/免费|不收费|0\s*元/.test(text)) return '免费拆检约定';
  return '明确收费约定（需结合拆检范围必要性判断）';
}

module.exports = {
  NOT_DONE_REASONS,
  GENERIC_DOUBTS,
  canonicalPartKey,
  normalizeSide,
  normalizeNonTeardownBasis,
  validateBasisHard,
  verifiedDoneChecks,
  basisHash,
  scopeBasisHash,
  basisWarnings,
  unconfirmedBasisWarnings,
  nonTeardownSummaryText,
  effectiveBasisOf,
  buildScopeSnapshot,
  scopeEvidenceNote,
  builtinInspectionForRepair,
  isBuiltInCovered,
  repairRoutineProfile,
  analyzeTeardownScopeOverlap,
  analyzeItemPoolOverlap,
  classifyFeeTermsNature
};
