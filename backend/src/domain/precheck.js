// 预检清单化：完成校验与新旧字段映射。
// 前端与后端共用 constants/precheck-checklist.js 中的清单定义。
const { PRECHECK_CHECKLIST } = require('../../../constants/precheck-checklist');
const {
  VEHICLE_PLAN_SOURCE,
  VEHICLE_PRECHECK_SCHEMA_VERSION,
  VEHICLE_RING_ITEM_KEYS,
  ringChecklistItems,
  missingIntakeEvidencePhotos
} = require('../../../constants/vehicle-precheck');
const { badRequest } = require('../lib/http-error');
const { handlingLabel } = require('../../../constants/precheck-report');
const { committedPhotos } = require('./photo-pending');

const RESULT_NORMAL = 'normal';
const RESULT_ABNORMAL = 'abnormal';
const RESULT_NA = 'na';

// 新四态 → 旧字段（state/disposition 仅供报价证据与旧页面兼容）
function resultHandlingToLegacy(result, handling) {
  if (result === RESULT_NORMAL) return { state: 'ok', disposition: '' };
  if (result === RESULT_ABNORMAL) {
    if (handling === 'now') return { state: 'fix', disposition: 'quote' };
    if (handling === 'suggest') return { state: 'watch', disposition: 'quote' };
    if (handling === 'observe') return { state: 'watch', disposition: 'observe' };
  }
  return { state: '', disposition: '' };
}

// 旧字段 → 新四态（历史数据与旧客户端兼容）
function legacyToResultHandling(state, disposition) {
  if (state === 'ok') return { result: RESULT_NORMAL, handling: '' };
  if (state === 'fix' || state === 'watch') {
    return {
      result: RESULT_ABNORMAL,
      handling: disposition === 'observe'
        ? 'observe'
        : (state === 'fix' ? 'now' : 'suggest')
    };
  }
  return { result: '', handling: '' };
}

function checklistGroups() {
  return PRECHECK_CHECKLIST;
}

// 按 checklistKey（或名称）找到清单定义；自由发现项返回 null
function checklistItemOf(item) {
  const key = (item.checklistKey || '').trim();
  const name = (item.name || '').trim();
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      if ((key && entry.key === key) || (!key && entry.name === name)) {
        return { group, item: entry };
      }
    }
  }
  return null;
}

// 症状型项（路试）：异常是行驶症状，不是具体部位，证据不要求填写部位。
function isSymptomOnlyItem(item) {
  if (!item) return false;
  if (item.planMethod === 'road') return true;
  const def = checklistItemOf(item);
  return !!(def && def.group.symptomOnly);
}

function isPrecheckV2(order, payload = {}) {
  const raw = payload.precheckSchemaVersion !== undefined
    ? payload.precheckSchemaVersion
    : (order && order.precheckSchemaVersion);
  return Number(raw) === VEHICLE_PRECHECK_SCHEMA_VERSION;
}

function itemMethodOf(item, existing) {
  const own = String(item && item.planMethod || '').trim();
  return own || String(existing && existing.planMethod || '').trim() || '';
}

function findSavedForEntry(items, entry) {
  return items.find((it) => String(it.name || '').trim() === entry.name)
    || items.find((it) => it.checklistKey === entry.key || it.key === entry.key || it.key === `c_${entry.key}`)
    || null;
}

function assertV2IntakeEvidence(order, payload, photos) {
  const missingPhotos = missingIntakeEvidencePhotos(photos);
  if (missingPhotos.length) {
    throw badRequest(`请拍摄并上传${missingPhotos.map((entry) => entry.label).join('和')}（一张仪表同显照可同证两项，光填文字不算）`);
  }
}

function isBoundPhoto(photo, item) {
  if (!photo) return false;
  const key = item.key || '';
  const id = item.id || '';
  const itemKey = photo.itemKey || '';
  const inspectionItemId = photo.inspectionItemId || '';
  if (itemKey && (itemKey === key || (id && itemKey === id))) return true;
  if (inspectionItemId && id && inspectionItemId === id) return true;
  return false;
}

// 完成上检兜底校验：必检项、举升限制、异常证据、不适用原因。
// payload 为客户端提交的 inspection 载荷（含 items/photos/precheckMode/liftDone）。
// options.roadTestRequired：本次是否需要路试（由诉求决定）；不需要时路试组不安排、不校验。
function assertPrecheckComplete(order, payload, options = {}) {
  const items = payload.items || [];
  const photos = payload.photos || [];
  const mode = payload.precheckMode || order.precheckMode || 'quick';
  const liftDone = payload.liftDone !== undefined ? payload.liftDone : !!order.liftDone;
  const roadRequired = !!options.roadTestRequired;

  const itemByName = new Map(items.map((item) => [String(item.name || '').trim(), item]));
  const existingByName = new Map(((order && order.inspectionItems) || []).map((item) => [String(item.name || '').trim(), item]));
  const v2 = isPrecheckV2(order, payload);

  if (v2) {
    assertV2IntakeEvidence(order, payload, photos);
    for (const entry of ringChecklistItems()) {
      const saved = findSavedForEntry(items, entry);
      if (!saved || !saved.result) {
        throw badRequest(`必检项「${entry.name}」尚未确认，请选择检查结果`);
      }
    }
    for (const item of items) {
      const name = String(item.name || '').trim();
      const existing = existingByName.get(name);
      const planSource = item.planSource || (existing && existing.planSource) || '';
      const required = item.planRequired !== undefined ? item.planRequired : !!(existing && existing.planRequired);
      if (planSource === VEHICLE_PLAN_SOURCE && required && !item.result) {
        throw badRequest(`必检项「${name}」尚未确认，请选择检查结果`);
      }
    }
  } else {
    for (const group of PRECHECK_CHECKLIST) {
      // 未举升时举升组整组视为未检：不再要求逐项确认，避免不举升就交不了预检。
      const liftSkipped = !!group.liftRequired && !liftDone;
      const roadGroup = group.group === 'road';
      if (roadGroup && !roadRequired) continue;
      for (const entry of group.items) {
        const level = roadGroup ? 'required' : (mode === 'full' ? entry.full : entry.quick);
        if (level !== 'required') continue;
        if (liftSkipped) continue;

        const saved = itemByName.get(entry.name);
        // 「未检」（unchecked）是已确认结果；只有未选（空值）才算未确认。
        if (!saved || !saved.result) {
          throw badRequest(`必检项「${entry.name}」尚未确认，请选择检查结果`);
        }
      }
    }
  }

  for (const item of items) {
    const name = String(item.name || '').trim();
    const result = item.result || '';

    if (result === RESULT_ABNORMAL) {
      if (!item.handling) {
        throw badRequest(`异常项「${name}」请选择处理结论（${['now', 'suggest', 'observe'].map(handlingLabel).join('/')}）`);
      }
      const bound = photos.filter((photo) => isBoundPhoto(photo, item));
      if (!isSymptomOnlyItem(item)
        && !String(item.bodyPart || '').trim()
        && !bound.some((photo) => String(photo.bodyPart || '').trim())) {
        throw badRequest(`异常项「${name}」请注明具体部位（如右前刹车片）`);
      }
      if (!String(item.note || '').trim()) {
        throw badRequest(`异常项「${name}」请说明具体现象`);
      }
    }

    if (result === RESULT_NA && !String(item.note || '').trim()) {
      throw badRequest(`「${name}」标记为不适用，请填写原因`);
    }

    const def = checklistItemOf(item);
    const existing = existingByName.get(name);
    const isLiftItem = (def && def.group.liftRequired) || itemMethodOf(item, existing) === 'lift';
    if (isLiftItem && !liftDone
      && (result === RESULT_ABNORMAL || result === RESULT_NORMAL)) {
      throw badRequest(`「${name}」需举升后才能检查，未举升时只能记未检查或不适用`);
    }
  }
}

// 预检缺口盘点：预检未完成却仍然报价时，按同一套口径记下当时缺哪些项。
// blocking 表示这项缺口会挡住「完成预检」；不挡的缺口也要写清，报价单与审计里都要留痕。
function precheckGaps(order, options = {}) {
  const items = order.inspectionItems || [];
  const photos = committedPhotos(order.photos);
  const mode = order.precheckMode === 'full' ? 'full' : 'quick';
  const liftDone = !!order.liftDone;
  const roadRequired = !!options.roadTestRequired;
  const gaps = [];

  const itemByName = new Map(items.map((item) => [String(item.name || '').trim(), item]));
  const v2 = isPrecheckV2(order);
  const requiredLeft = [];
  if (v2) {
    for (const entry of ringChecklistItems()) {
      const saved = findSavedForEntry(items, entry);
      if (!saved || !saved.result) requiredLeft.push(entry.name);
    }
    items.filter((item) => item.planSource === VEHICLE_PLAN_SOURCE && item.planRequired && !item.result)
      .forEach((item) => requiredLeft.push(String(item.name || '').trim()));
  } else {
    for (const group of PRECHECK_CHECKLIST) {
      // 未举升时举升组整组视为未检：不要求逐项确认。
      if (group.liftRequired && !liftDone) continue;
      const roadGroup = group.group === 'road';
      if (roadGroup && !roadRequired) continue;
      for (const entry of group.items) {
        const level = roadGroup ? 'required' : (mode === 'full' ? entry.full : entry.quick);
        if (level !== 'required') continue;
        const saved = itemByName.get(entry.name);
        if (!saved || !saved.result) requiredLeft.push(entry.name);
      }
    }
  }
  if (requiredLeft.length) {
    gaps.push({ kind: 'required', blocking: true, text: `必检项未完成 ${requiredLeft.length} 项（${requiredLeft.join('、')}）` });
  }

  const abnormalGaps = [];
  const liftConflicts = [];
  items.forEach((item) => {
    const name = String(item.name || '').trim();
    const def = checklistItemOf(item);
    if (item.result === RESULT_ABNORMAL) {
      const missing = [];
      if (!item.handling) missing.push('处理结论');
      const bound = photos.filter((photo) => isBoundPhoto(photo, item));
      if (!isSymptomOnlyItem(item)
        && !String(item.bodyPart || '').trim()
        && !bound.some((photo) => String(photo.bodyPart || '').trim())) missing.push('具体部位');
      if (!String(item.note || '').trim()) missing.push('现象说明');
      if (missing.length) abnormalGaps.push(`「${name}」缺${missing.join('、')}`);
    }
    if (((def && def.group.liftRequired) || item.planMethod === 'lift') && !liftDone
      && (item.result === RESULT_ABNORMAL || item.result === RESULT_NORMAL)) {
      liftConflicts.push(name);
    }
  });
  if (abnormalGaps.length) {
    gaps.push({ kind: 'abnormal', blocking: true, text: `异常项证据不全 ${abnormalGaps.length} 项：${abnormalGaps.join('；')}` });
  }
  if (liftConflicts.length) {
    gaps.push({ kind: 'lift_conflict', blocking: true, text: `未举升却已记录结论 ${liftConflicts.length} 项（${liftConflicts.join('、')}），需改为未检查或不适用` });
  }

  // 需拆检的项未获车主授权前不能拆、不能记录结果：缺口照记，但不影响完成预检。
  const authorizations = (order.diagnosticAuthorizations || []).filter((item) => item.kind === 'disassembly');
  const unauthorized = (order.teardownItems || []).filter((item) => {
    if (item.result) return false;
    const authorization = item.authorizationId
      ? authorizations.find((entry) => entry.id === item.authorizationId)
      : null;
    return !authorization || authorization.status !== 'confirmed';
  });
  if (unauthorized.length) {
    gaps.push({
      kind: 'teardown',
      blocking: false,
      text: `需拆检的项未获车主授权 ${unauthorized.length} 项（${unauthorized.map((item) => item.part).join('、')}）`
    });
  }

  if (!liftDone && (!v2 || items.some((item) => item.planMethod === 'lift'))) {
    gaps.push({ kind: 'lift', blocking: false, text: v2 ? '未举升，涉及底盘/举升的项只能记未检查' : '举升组未举升（涉及底盘/举升的项只能记未检查）' });
  }

  const missingIntake = [];
  const plate = String(order.plateNumber || '').trim();
  if (!plate || plate.includes('待登记')) missingIntake.push('车牌');
  if (!v2 && !(Number(order.intakeMileage) > 0)) missingIntake.push('进店里程');
  if (!String(order.ownerRequest || '').trim()) missingIntake.push('车主诉求');
  if (missingIntake.length) {
    gaps.push({ kind: 'intake', blocking: true, text: `${missingIntake.join('、')}未填` });
  }
  if (v2) {
    const missingPhotos = missingIntakeEvidencePhotos(photos);
    if (missingPhotos.length) {
      gaps.push({
        kind: 'intake_photo',
        blocking: true,
        text: `仪表必拍照片未齐（${missingPhotos.map((entry) => entry.label).join('、')}）`
      });
    }
  }

  return gaps;
}

module.exports = {
  resultHandlingToLegacy,
  legacyToResultHandling,
  checklistItemOf,
  checklistGroups,
  assertPrecheckComplete,
  precheckGaps,
  isPrecheckV2,
  isSymptomOnlyItem,
  RESULT_NORMAL,
  RESULT_ABNORMAL,
  RESULT_NA
};
