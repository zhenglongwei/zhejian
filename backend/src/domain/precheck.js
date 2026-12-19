// 预检清单化：完成校验与新旧字段映射。
// 前端与后端共用 constants/precheck-checklist.js 中的清单定义。
const { PRECHECK_CHECKLIST } = require('../../../constants/precheck-checklist');
const { badRequest } = require('../lib/http-error');
const { handlingLabel } = require('../../../constants/precheck-report');
const { planEffects, itemRequirement } = require('./precheck-plan');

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
// options.planRows 为已拍板的清单编排判断：升级为必检的项必须确认，隐藏的项不再要求。
function assertPrecheckComplete(order, payload, options = {}) {
  const items = payload.items || [];
  const photos = payload.photos || [];
  const mode = payload.precheckMode || order.precheckMode || 'quick';
  const liftDone = payload.liftDone !== undefined ? payload.liftDone : !!order.liftDone;
  const effects = planEffects(options.planRows || []);

  const itemByName = new Map(items.map((item) => [String(item.name || '').trim(), item]));

  for (const group of PRECHECK_CHECKLIST) {
    // 未举升时举升组整组视为未检：不再要求逐项确认，避免不举升就交不了预检。
    const liftSkipped = !!group.liftRequired && !liftDone;
    for (const entry of group.items) {
      const level = mode === 'full' ? entry.full : entry.quick;
      if (!itemRequirement(entry, mode, effects).required) continue;
      if (liftSkipped) continue;

      const saved = itemByName.get(entry.name);
      // 「未检」（unchecked）是已确认结果；只有未选（空值）才算未确认。
      if (!saved || !saved.result) {
        throw badRequest(level === 'required'
          ? `必检项「${entry.name}」尚未确认，请选择检查结果`
          : `「${entry.name}」已升级为必检，尚未确认，请选择检查结果`);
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
      if (!bound.some((photo) => String(photo.url || '').trim())) {
        throw badRequest(`异常项「${name}」至少需要一张已上传成功的现场照片`);
      }
      if (!bound.some((photo) => String(photo.bodyPart || '').trim())) {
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
    if (def && def.group.liftRequired && !liftDone
      && (result === RESULT_ABNORMAL || result === RESULT_NORMAL)) {
      throw badRequest(`「${name}」需举升后才能检查，未举升时只能记未检查或不适用`);
    }
  }
}

module.exports = {
  resultHandlingToLegacy,
  legacyToResultHandling,
  checklistItemOf,
  checklistGroups,
  assertPrecheckComplete,
  RESULT_NORMAL,
  RESULT_ABNORMAL,
  RESULT_NA
};
