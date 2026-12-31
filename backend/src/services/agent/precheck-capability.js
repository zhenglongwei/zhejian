// 预检能力层：不依赖页面。页面与对话都通过同一套校验、口径和落库服务读写预检。
const crypto = require('node:crypto');
const prisma = require('../../lib/prisma');
const orderService = require('../order-service');
const precheckPlan = require('../precheck-plan-service');
const { badRequest } = require('../../lib/http-error');
const { PRECHECK_CHECKLIST, uncheckedItemsFor } = require('../../../../constants/precheck-checklist');
const { ringChecklistItems, VEHICLE_PLAN_SOURCE } = require('../../../../constants/vehicle-precheck');
const { handlingLabel } = require('../../../../constants/precheck-report');
const { precheckGaps } = require('../../domain/precheck');
const { committedPhotos, isPendingPhoto } = require('../../domain/photo-pending');
const { signUndo, UNDO_TTL_MS } = require('./confirmation');
const { fixedItemByPart } = require('../../../../constants/precheck-plan');
const { validatePhotoUrl } = require('./stage-helpers');
const pendingContext = require('./pending-photo-context');

const RESULTS = ['normal', 'abnormal', 'unchecked', 'na'];
const HANDLINGS = ['now', 'suggest', 'observe'];
const RESULT_LABELS = { normal: '正常', abnormal: '异常', unchecked: '未检查', na: '不适用' };
const UNDO_TOKEN_LIMIT = 3600;
// 新增选检项不都在对话“必检未完成”名单里，口语叫法兜底归到固定项，避免重复写成自定义项。
const NEW_ITEM_ALIAS_FALLBACK = new Set([
  'glass_damage', 'wheel_bolt', 'sunroof', 'window_lock', 'horn',
  'ac_cooling', 'cabin_filter', 'air_filter', 'alternator_charge', 'coolant_hose', 'brake_handbrake'
]);

function checklistNameOf(key) {
  if (!key) return '';
  for (const group of PRECHECK_CHECKLIST) {
    const hit = group.items.find((entry) => entry.key === key);
    if (hit) return hit.name;
  }
  return '';
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 500);
}

function signedUndoOf(orderId, auth, snapshot, title, options) {
  const opts = options || {};
  if (!opts.messageId) return null;
  const token = signUndo({
    orderId,
    storeId: auth.storeId,
    node: 'precheck',
    revision: 0,
    messageId: opts.messageId,
    expiresAt: Date.now() + UNDO_TTL_MS,
    data: snapshot
  }, { secret: opts.secret });
  if (token.length > UNDO_TOKEN_LIMIT) return null;
  return { token, title };
}

function withUndoToken(legacy, signed) {
  return signed ? Object.assign({}, legacy, signed) : legacy;
}

function normalizeQuery(value) {
  return String(value || '').replace(/[\s·、,，/\\()（）]/g, '').toLowerCase();
}

// 模型可能写项目名或编号：先精确，再唯一包含匹配；有歧义时让它写全名，不猜。
function resolveChecklistEntry(query) {
  const raw = cleanText(query, 100);
  if (!raw) return { entry: null, group: null, ambiguous: [] };
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      if (entry.name === raw || entry.key === raw) return { entry, group, ambiguous: [] };
    }
  }
  const normalized = normalizeQuery(raw);
  if (!normalized) return { entry: null, group: null, ambiguous: [] };
  const matches = [];
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      if (normalizeQuery(entry.name).includes(normalized) || normalized.includes(normalizeQuery(entry.name))) {
        matches.push({ entry, group });
      }
    }
  }
  if (matches.length === 1) return { entry: matches[0].entry, group: matches[0].group, ambiguous: [] };
  if (!matches.length) {
    const aliased = fixedItemByPart(raw, { method: 'visual' });
    if (aliased && NEW_ITEM_ALIAS_FALLBACK.has(aliased.key)) {
      for (const group of PRECHECK_CHECKLIST) {
        const entry = group.items.find((item) => item.key === aliased.key);
        if (entry) return { entry, group, ambiguous: [] };
      }
    }
  }
  return {
    entry: null,
    group: null,
    ambiguous: matches.slice(0, 4).map((match) => match.entry.name)
  };
}

function entryOfItem(item) {
  if (!item) return null;
  const key = String(item.checklistKey || '').trim();
  const name = String(item.name || '').trim();
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      if ((key && entry.key === key) || entry.name === name) return { entry, group };
    }
  }
  return null;
}

function itemPayloads(order) {
  return (order.inspectionItems || []).map((item) => ({
    id: item.id,
    key: item.checklistKey || item.id || '',
    name: item.name,
    groupName: item.groupName || '',
    checklistKey: item.checklistKey || '',
    result: item.result || '',
    handling: item.handling || '',
    state: item.state || '',
    disposition: item.disposition || '',
    photoId: item.photoId || null,
    note: item.note || '',
    bodyPart: item.bodyPart || '',
    planSource: item.planSource || '',
    planRequired: !!item.planRequired,
    planMethod: item.planMethod || '',
    planGuide: item.planGuide || null,
    planReason: item.planReason || null
  }));
}

function inspectPhotoPayloads(order, photos) {
  const keyByItemId = new Map((order.inspectionItems || []).map((item) => [item.id, item.checklistKey || item.id || '']));
  const source = Array.isArray(photos) ? photos : (order.photos || []);
  return source
    .filter((photo) => !isPendingPhoto(photo) && (photo.stage || 'intake') === 'inspect')
    .map((photo) => {
      const key = photo.inspectionItemId
        ? (keyByItemId.get(photo.inspectionItemId) || '')
        : (photo.itemKey || '');
      return {
        id: photo.id,
        url: photo.url,
        caption: photo.caption || '',
        ...(photo.captionSource ? { captionSource: photo.captionSource } : {}),
        stage: 'inspect',
        bodyPart: photo.bodyPart || '',
        ...(photo.evidenceKind ? { evidenceKind: photo.evidenceKind } : {}),
        ...(key ? { itemKey: key } : {})
      };
    });
}

// v2 助手盘点口径与页面一致：环检固定 3 项（单一「环检留证」组）+ 已采用的本车检测项（planRequired 区分必/选）。
function buildV2SummaryGroups(items, fixedNames, requiredLeft) {
  const byGroup = new Map();
  const ensureGroup = (key, groupName, liftRequired) => {
    if (!byGroup.has(key)) byGroup.set(key, { group: key, groupName, liftRequired, items: [] });
    return byGroup.get(key);
  };
  ringChecklistItems().forEach((entry) => {
    fixedNames.add(entry.name);
    const saved = items.find((it) => (it.checklistKey && it.checklistKey === entry.key) || it.name === entry.name);
    const result = saved ? saved.result || '' : '';
    if (!result) requiredLeft.push(entry.name);
    ensureGroup('ring_evidence', '环检留证', false).items.push({
      key: entry.key,
      name: entry.name,
      level: 'required',
      safety: !!entry.safety,
      result,
      handling: saved ? saved.handling || '' : '',
      bodyPart: saved ? saved.bodyPart || '' : '',
      note: saved ? saved.note || '' : '',
      liftBlocked: false
    });
  });
  const planItems = items.filter((item) => item.planSource === VEHICLE_PLAN_SOURCE);
  planItems.forEach((item) => {
    fixedNames.add(String(item.name || '').trim());
    const required = !!item.planRequired;
    const result = item.result || '';
    if (required && !result) requiredLeft.push(item.name);
    ensureGroup(item.groupName || '车辆检测', item.groupName || '车辆检测', item.planMethod === 'lift').items.push({
      key: item.checklistKey || item.id || '',
      name: item.name,
      level: required ? 'required' : 'optional',
      safety: false,
      method: item.planMethod || 'visual',
      guide: item.planGuide || '',
      result,
      handling: item.handling || '',
      bodyPart: item.bodyPart || '',
      note: item.note || '',
      liftBlocked: false
    });
  });
  return Array.from(byGroup.values());
}

function buildPrecheckState(order, options = {}) {
  const roadTestRequired = !!options.roadTestRequired;
  const items = order.inspectionItems || [];
  const mode = order.precheckMode === 'full' ? 'full' : 'quick';
  const liftDone = !!order.liftDone;
  const savedByName = new Map(items.map((item) => [String(item.name || '').trim(), item]));
  const savedByKey = new Map(items.filter((item) => item.checklistKey).map((item) => [item.checklistKey, item]));
  const fixedNames = new Set();
  const requiredLeft = [];
  const isV2 = Number(order.precheckSchemaVersion) === 2;
  const groups = isV2
    ? buildV2SummaryGroups(items, fixedNames, requiredLeft)
    : PRECHECK_CHECKLIST.map((group) => {
    const liftGroup = group.group === 'lift';
    const roadGroup = group.group === 'road';
    return {
      group: group.group,
      groupName: group.groupName,
      liftRequired: !!group.liftRequired,
      items: group.items.map((entry) => {
        fixedNames.add(entry.name);
        const saved = savedByKey.get(entry.key) || savedByName.get(entry.name);
        const level = roadGroup
          ? (roadTestRequired ? 'required' : 'conditional')
          : (mode === 'full' ? entry.full : entry.quick);
        const liftBlocked = liftGroup && !liftDone;
        if (level === 'required' && !(liftBlocked && liftGroup) && !(roadGroup && !roadTestRequired)) {
          if (!saved || !saved.result) requiredLeft.push(entry.name);
        }
        return {
          key: entry.key,
          name: entry.name,
          level,
          safety: !!entry.safety,
          result: saved ? saved.result || '' : '',
          handling: saved ? saved.handling || '' : '',
          bodyPart: saved ? saved.bodyPart || '' : '',
          note: saved ? saved.note || '' : '',
          liftBlocked
        };
      })
    };
  });
  const custom = items
    .filter((item) => !fixedNames.has(String(item.name || '').trim()))
    .map((item) => ({
      name: item.name,
      result: item.result || '',
      handling: item.handling || '',
      bodyPart: item.bodyPart || '',
      note: item.note || ''
    }));
  const gaps = precheckGaps(order, { roadTestRequired })
    .map((gap) => ({ kind: gap.kind, blocking: !!gap.blocking, text: gap.text }));
  const unchecked = uncheckedItemsFor({
    inspectionItems: items,
    precheckMode: mode,
    precheckSchemaVersion: order.precheckSchemaVersion,
    liftDone
  });
  return {
    plate: order.plateNumber || '',
    demand: order.ownerRequest || '',
    fuelLevel: order.fuelLevel || '',
    mileage: order.intakeMileage || 0,
    precheckSchemaVersion: Number(order.precheckSchemaVersion) || 1,
    precheckMode: mode,
    liftDone,
    roadTestRequired,
    precheckCompleted: !!order.precheckCompletedAt,
    inspectState: order.inspectState || '',
    requiredLeft,
    groups,
    custom,
    gaps,
    unchecked,
    canComplete: !order.precheckCompletedAt && !gaps.some((gap) => gap.blocking),
    recordedCount: items.filter((item) => !!item.result).length,
    ...pendingContext.listForNode(order, 'precheck')
  };
}

function servicesOf(services) {
  const source = services || {};
  return {
    orderService: source.orderService || orderService,
    precheckPlan: source.precheckPlan || precheckPlan,
    db: source.db || prisma
  };
}

async function roadTestRequiredOf(ctxServices, orderId) {
  if (typeof ctxServices.roadTestRequired === 'function') {
    return !!ctxServices.roadTestRequired(orderId);
  }
  const resolved = servicesOf(ctxServices);
  return !!(await resolved.precheckPlan.roadTestRequired(resolved.db, orderId));
}

async function loadOrderRaw(orderId, auth, services) {
  const resolved = servicesOf(services);
  return resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
}

function liftGroupNames(order) {
  return new Set(
    PRECHECK_CHECKLIST.filter((group) => group.liftRequired)
      .reduce((names, group) => names.concat(group.items.map((entry) => entry.name)), [])
  );
}

function compactNames(names, max) {
  const limit = max || 3;
  if (names.length <= limit) return names.join('、');
  return `${names.slice(0, limit).join('、')}等 ${names.length} 项`;
}

// 页面实时清单优先：read_precheck_state 返回服务端快照，但店员当前页面里未保存的勾选/备注才是实时事实。
// 当预检页上报了「页面检查清单全部项目当前值」时，用它覆盖服务端状态里的结果/部位/备注并重算必检缺口，
// 避免 AI 查工具后拿旧快照把页面已做完的项说成没做。
const PAGE_CHECKLIST_FIELD = '页面检查清单全部项目当前值';
function pageResultCode(text) {
  const value = String(text || '').trim();
  if (value === '正常') return 'normal';
  if (value === '异常') return 'abnormal';
  if (value === '不适用') return 'na';
  if (!value || value === '未检查/未记录' || value === '未记录') return 'unchecked';
  return '';
}
function pageHandlingCode(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (/现在|立即/.test(value)) return 'now';
  if (/建议|尽快/.test(value)) return 'suggest';
  if (/观察/.test(value)) return 'observe';
  return '';
}
function applyPageChecklistToPrecheckState(state, page) {
  if (!state || !page || !page.fields || typeof page.fields !== 'object') return state;
  const detail = String(page.fields[PAGE_CHECKLIST_FIELD] || '').trim();
  if (!detail) return state;
  const byName = new Map();
  detail.split(/\r?\n/).forEach((rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return;
    const colon = line.indexOf('：');
    if (colon <= 0) return;
    const left = line.slice(0, colon).trim();
    const rest = line.slice(colon + 1).trim();
    const paren = left.match(/^(.*?)（([^（）]*)）$/);
    const name = paren ? paren[1].trim() : left;
    const bodyPart = paren ? paren[2].trim() : '';
    const segments = rest.split(/(?:，|,)(?=(?:处理|说明)：)/);
    const resultText = String(segments[0] || '').trim();
    let handlingText = '';
    let note = '';
    segments.slice(1).forEach((seg) => {
      const text = String(seg || '').trim();
      if (text.startsWith('处理：')) handlingText = text.slice(3).trim();
      else if (text.startsWith('说明：')) note = text.slice(3).trim();
    });
    byName.set(name, { result: pageResultCode(resultText), bodyPart, handling: pageHandlingCode(handlingText), note });
  });
  if (!byName.size) return state;

  const liftField = String(page.fields['举升状态'] || '');
  if (liftField) state.liftDone = liftField === '已举升';
  const completedField = String(page.fields['预检完成状态'] || '');
  if (completedField) state.precheckCompleted = completedField === '已完成';

  let recordedCount = 0;
  (state.groups || []).forEach((group) => {
    (group.items || []).forEach((item) => {
      const current = byName.get(String(item.name || '').trim());
      if (!current) return;
      if (current.result) item.result = current.result;
      if (current.bodyPart) item.bodyPart = current.bodyPart;
      if (current.handling) item.handling = current.handling;
      if (current.note !== undefined && current.note !== '') item.note = current.note;
      if (item.result) recordedCount += 1;
    });
  });
  (state.custom || []).forEach((item) => {
    const current = byName.get(String(item.name || '').trim());
    if (!current) return;
    if (current.result) item.result = current.result;
    if (current.bodyPart) item.bodyPart = current.bodyPart;
    if (current.note !== undefined && current.note !== '') item.note = current.note;
    if (item.result) recordedCount += 1;
  });

  const requiredLeft = [];
  const unchecked = [];
  (state.groups || []).forEach((group) => {
    (group.items || []).forEach((item) => {
      if (item.level === 'required' && !item.result) requiredLeft.push(item.name);
      if (!item.result || item.result === 'unchecked') unchecked.push({ name: item.name, level: item.level });
    });
  });
  state.requiredLeft = requiredLeft;
  state.unchecked = unchecked;
  state.recordedCount = recordedCount;
  state.gaps = (state.gaps || []).filter((gap) => !gap.blocking);
  state.canComplete = !state.precheckCompleted && requiredLeft.length === 0;
  state.currentChecklistFromPage = true;
  return state;
}
async function readPrecheckState(orderId, auth, services, page) {
  const order = await loadOrderRaw(orderId, auth, services);
  const roadTestRequired = await roadTestRequiredOf(services, orderId);
  const state = buildPrecheckState(order, { roadTestRequired });
  return applyPageChecklistToPrecheckState(state, page);
}

async function recordPrecheckItem(orderId, input, auth, services, options) {
  const args = input || {};
  const rawName = cleanText(args.name, 100);
  if (!rawName) throw badRequest('请写明检查项目名称');
  const result = cleanText(args.result, 20);
  if (!RESULTS.includes(result)) throw badRequest('检查结果只能是 normal/abnormal/unchecked/na');

  const resolved = servicesOf(services);
  const order = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  const lookup = resolveChecklistEntry(rawName);
  if (lookup.ambiguous.length) {
    throw badRequest(`清单里有多个相近项（${lookup.ambiguous.join('、')}），请写完整项目名`);
  }
  let entry = lookup.entry;
  let group = lookup.group;
  let existing = null;
  if (entry) {
    existing = (order.inspectionItems || []).find((item) => item.name === entry.name)
      || (order.inspectionItems || []).find((item) => item.checklistKey === entry.key)
      || null;
  } else {
    existing = (order.inspectionItems || []).find((item) => item.name === rawName) || null;
    if (!existing) {
      const loose = (order.inspectionItems || []).find((item) => normalizeQuery(item.name) === normalizeQuery(rawName));
      existing = loose || null;
    }
  }
  const itemName = entry ? entry.name : (existing ? existing.name : rawName);

  let handling = cleanText(args.handling, 20);
  if (result === 'abnormal') {
    handling = handling || (existing && existing.result === 'abnormal' ? existing.handling : '')
      || (entry ? entry.defaultAction : 'suggest');
    if (!HANDLINGS.includes(handling)) throw badRequest('处理结论只能是 now/suggest/observe');
  } else {
    handling = '';
  }

  const noteInput = args.note !== undefined ? cleanText(args.note, 500) : undefined;
  const note = noteInput !== undefined
    ? noteInput
    : (existing && existing.result === result ? cleanText(existing.note, 500) : '');
  if (result === 'na' && !note) throw badRequest('标记为「不适用」时请写明原因');
  if (result === 'abnormal' && !note && args.note === undefined && !(existing && existing.result === 'abnormal')) {
    // 异常允许先记草稿，缺说明由下方 missing 提示，不在这里拦。
  }

  const bodyPartInput = args.bodyPart !== undefined ? cleanText(args.bodyPart, 120) : undefined;
  const bodyPart = result === 'abnormal'
    ? (bodyPartInput !== undefined
      ? bodyPartInput
      : (existing && existing.result === 'abnormal' ? cleanText(existing.bodyPart, 120) : ''))
    : '';

  const beforeLift = !!order.liftDone;
  const liftGroup = !!(group && group.liftRequired);
  const autoLifted = liftGroup && !beforeLift && (result === 'normal' || result === 'abnormal');
  const nextLift = beforeLift || autoLifted;

  const payloads = itemPayloads(order);
  const bindingKey = entry
    ? entry.key
    : (existing ? (existing.checklistKey || existing.id || '') : `custom_${payloads.length}_${cleanText(itemName, 20)}`);
  const rawPhotos = args.photos === undefined ? [] : args.photos;
  if (!Array.isArray(rawPhotos)) throw badRequest('photos 必须是照片数组');
  if (rawPhotos.length > 6) throw badRequest('一次最多绑定 6 张现场照片');
  if (rawPhotos.length && result !== 'abnormal') throw badRequest('只有异常项才需要绑定现场照片');
  const normalizedPhotos = rawPhotos.map((raw) => {
    const entryPhoto = typeof raw === 'string' ? { url: raw } : (raw || {});
    const url = validatePhotoUrl(String(entryPhoto.url || entryPhoto.photoUrl || '').trim(), auth.storeId);
    const photoBodyPart = cleanText(entryPhoto.bodyPart, 120) || bodyPart;
    const fallbackCaption = cleanText(`${photoBodyPart || itemName}${note ? `：${note}` : ' 现场照片'}`, 200);
    return {
      ...(entryPhoto.id ? { id: cleanText(entryPhoto.id, 80) } : {}),
      url,
      caption: cleanText(entryPhoto.caption, 200) || fallbackCaption,
      bodyPart: photoBodyPart
    };
  });
  let photoPayload = null;
  const newPhotos = [];
  const selectedPhotoIds = [];
  if (normalizedPhotos.length) {
    photoPayload = inspectPhotoPayloads(order);
    normalizedPhotos.forEach((entryPhoto) => {
      const same = (entryPhoto.id && photoPayload.find((photo) => photo.id === entryPhoto.id))
        || photoPayload.find((photo) => photo.url === entryPhoto.url);
      if (same) {
        if (entryPhoto.caption) same.caption = entryPhoto.caption;
        if (entryPhoto.bodyPart) same.bodyPart = entryPhoto.bodyPart;
        same.itemKey = bindingKey;
        if (same.id) selectedPhotoIds.push(same.id);
        return;
      }
      // 只把本次明确选中的未保存照片放进提交载荷，其他项未保存照片留在 pendingRef 不动。
      const pendingCandidates = (order.photos || []).filter((photo) => isPendingPhoto(photo)
        && (photo.stage || 'inspect') === 'inspect'
        && (entryPhoto.id ? photo.id === entryPhoto.id : photo.url === entryPhoto.url));
      const pendingRow = entryPhoto.id
        ? pendingCandidates[0]
        : (pendingCandidates.length === 1 ? pendingCandidates[0] : null);
      if (pendingRow) {
        photoPayload.push({
          id: pendingRow.id,
          url: pendingRow.url,
          caption: entryPhoto.caption || pendingRow.caption || '',
          captionSource: 'manual',
          stage: 'inspect',
          bodyPart: entryPhoto.bodyPart,
          itemKey: bindingKey
        });
        selectedPhotoIds.push(pendingRow.id);
        return;
      }
      const created = {
        id: `p_${crypto.randomUUID()}`,
        url: entryPhoto.url,
        caption: entryPhoto.caption,
        captionSource: 'auto',
        stage: 'inspect',
        bodyPart: entryPhoto.bodyPart,
        itemKey: bindingKey
      };
      photoPayload.push(created);
      newPhotos.push(created);
      selectedPhotoIds.push(created.id);
    });
  }
  const photoIdForItem = normalizedPhotos.length
    ? (selectedPhotoIds[0] || null)
    : null;
  const target = payloads.find((item) => (existing && item.id && item.id === existing.id) || item.name === itemName);
  const previousSnapshot = existing ? {
    id: existing.id,
    name: existing.name,
    result: existing.result || '',
    handling: existing.handling || '',
    state: existing.state || '',
    disposition: existing.disposition || '',
    bodyPart: existing.bodyPart || '',
    note: existing.note || '',
    photoId: existing.photoId || null
  } : null;
  const nextFields = {
    key: bindingKey,
    name: itemName,
    groupName: entry ? group.groupName : (existing && existing.groupName ? existing.groupName : '清单外新增'),
    checklistKey: entry ? entry.key : (existing && existing.checklistKey ? existing.checklistKey : ''),
    result,
    handling,
    note,
    bodyPart,
    photoId: result === 'abnormal'
      ? (photoIdForItem || (existing && existing.photoId) || null)
      : null
  };
  if (target) {
    Object.assign(target, nextFields);
  } else {
    payloads.push(nextFields);
  }

  const payload = { items: payloads };
  if (nextLift !== beforeLift) payload.liftDone = nextLift;
  if (photoPayload) payload.photos = photoPayload;
  const savedOrder = await resolved.orderService.updateInspection(orderId, payload, auth);

  let boundPhotos = null;
  if (savedOrder && savedOrder !== order && Array.isArray(savedOrder.photos)) {
    const savedItem = (savedOrder.inspectionItems || []).find((item) => item.name === itemName)
      || (existing ? (savedOrder.inspectionItems || []).find((item) => item.id === existing.id) : null);
    const savedItemId = savedItem ? savedItem.id : (existing ? existing.id : '');
    const savedKey = savedItem ? (savedItem.checklistKey || savedItem.id || '') : bindingKey;
    boundPhotos = savedOrder.photos.filter((photo) => {
      if (!photo || !String(photo.url || '').trim()) return false;
      return (savedItemId && (photo.inspectionItemId === savedItemId || photo.itemKey === savedItemId))
        || photo.itemKey === savedKey
        || photo.itemKey === bindingKey;
    });
  }
  if (!boundPhotos) {
    const sourcePhotos = photoPayload || committedPhotos(order.photos);
    boundPhotos = sourcePhotos.filter((photo) => {
      if (!photo || !String(photo.url || '').trim()) return false;
      const itemId = existing ? existing.id : '';
      return (itemId && photo.inspectionItemId === itemId)
        || (photo.itemKey && (photo.itemKey === bindingKey || photo.itemKey === nextFields.checklistKey))
        || (itemId && (photo.itemKey === itemId || photo.itemKey === existing.checklistKey));
    });
  }
  const missing = [];
  const symptomOnly = !!(group && group.symptomOnly) || (!group && existing && existing.planMethod === 'road');
  if (result === 'abnormal') {
    if (!symptomOnly && !bodyPart) missing.push('具体部位');
    if (!note) missing.push('现象说明');
  }

  const syntheticOrder = {
    ...order,
    liftDone: nextLift,
    inspectionItems: payloads.map((item, index) => ({
      ...item,
      sortOrder: index,
      checklistKey: item.checklistKey || ''
    }))
  };
  const roadTestRequired = await roadTestRequiredOf(services, orderId);
  const state = buildPrecheckState(syntheticOrder, { roadTestRequired });

  let receipt = `已把「${itemName}」记为${RESULT_LABELS[result]}`;
  if (result === 'abnormal') receipt += `（${handlingLabel(handling)}）`;
  const receipts = [receipt];
  if (normalizedPhotos.length) receipts.push(`已绑定 ${normalizedPhotos.length} 张现场照片`);
  if (autoLifted) receipts.push('已勾选举升');
  const cues = [];
  if (autoLifted) cues.push({ type: 'toggle', stage: 'precheck', field: 'liftDone', value: true });
  cues.push({ type: 'focus', stage: 'precheck', item: itemName, field: 'result', value: result });
  cues.push({ type: 'refresh', stage: 'precheck' });

  const undoSnapshot = {
    kind: 'precheck_item',
    itemId: existing ? existing.id || '' : '',
    itemName,
    checklistKey: nextFields.checklistKey || '',
    created: !previousSnapshot,
    previous: previousSnapshot ? {
      result: previousSnapshot.result,
      handling: previousSnapshot.handling,
      state: previousSnapshot.state,
      disposition: previousSnapshot.disposition,
      bodyPart: previousSnapshot.bodyPart,
      note: previousSnapshot.note,
      photoId: previousSnapshot.photoId
    } : null,
    after: {
      result,
      handling,
      bodyPart,
      note
    },
    liftBefore: beforeLift,
    liftAfter: nextLift,
    addedPhotoIds: newPhotos.map((photo) => photo.id)
  };
  const signedUndo = signedUndoOf(orderId, auth, undoSnapshot, `撤回：记录「${itemName}」`, options);

  return {
    ok: true,
    receipt: receipts.join('；'),
    data: {
      item: {
        name: itemName,
        result,
        handling,
        bodyPart,
        note,
        photos: normalizedPhotos.map((photo) => ({ ...(photo.id ? { id: photo.id } : {}), url: photo.url, caption: photo.caption, bodyPart: photo.bodyPart }))
      },
      autoLifted,
      missing,
      requiredLeft: state.requiredLeft,
      gaps: state.gaps.map((gap) => gap.text),
      canComplete: state.canComplete
    },
    cues,
    undo: withUndoToken({
      item: previousSnapshot,
      created: !previousSnapshot,
      liftDone: beforeLift
    }, signedUndo)
  };
}

async function markPrecheckNormal(orderId, input, auth, services, options) {
  const args = input || {};
  const scope = cleanText(args.scope, 20);
  if (!['non_safety', 'all'].includes(scope)) throw badRequest('scope 只能是 non_safety 或 all');
  const resolved = servicesOf(services);
  const order = await loadOrderRaw(orderId, auth, services);
  const isV2 = Number(order.precheckSchemaVersion) === 2;
  const roadTestRequired = isV2 ? false : await roadTestRequiredOf(services, orderId);
  const beforeLift = !!order.liftDone;
  const targets = [];
  const batchSource = isV2
    ? [{ group: 'ring', groupName: '环检留证', liftRequired: false, items: ringChecklistItems() }]
    : PRECHECK_CHECKLIST;
  batchSource.forEach((group) => {
    if (group.group === 'road' && !roadTestRequired) return;
    group.items.forEach((entry) => {
      if (scope === 'non_safety') {
        if (entry.safety) return;
        if (group.liftRequired && !beforeLift) return;
      }
      targets.push({ entry, group });
    });
  });
  if (!targets.length) {
    const state = buildPrecheckState(order, { roadTestRequired });
    return {
      ok: true,
      receipt: '没有可标记为正常的预检项',
      data: {
        scope,
        count: 0,
        changed: 0,
        liftDone: beforeLift,
        autoLifted: false,
        requiredLeft: state.requiredLeft,
        gaps: state.gaps.map((gap) => gap.text),
        canComplete: state.canComplete
      },
      cues: []
    };
  }

  const nextLift = beforeLift || targets.some(({ group }) => !!group.liftRequired);
  const needsLift = nextLift && !beforeLift;
  const payloads = itemPayloads(order);
  const existingByName = new Map((order.inspectionItems || []).map((item) => [item.name, item]));
  const existingByKey = new Map((order.inspectionItems || [])
    .filter((item) => item.checklistKey)
    .map((item) => [item.checklistKey, item]));
  const changes = [];
  const names = [];

  targets.forEach(({ entry, group }) => {
    names.push(entry.name);
    const existingRaw = existingByKey.get(entry.key) || existingByName.get(entry.name) || null;
    let target = payloads.find((item) => (item.checklistKey && item.checklistKey === entry.key) || item.name === entry.name);
    const alreadyNormal = !!existingRaw && existingRaw.result === 'normal'
      && !existingRaw.handling && !existingRaw.bodyPart && !existingRaw.note;
    if (alreadyNormal && target) return;
    if (!target) {
      target = {
        key: entry.key,
        name: entry.name,
        groupName: group.groupName,
        checklistKey: entry.key,
        result: 'normal',
        handling: '',
        bodyPart: '',
        note: ''
      };
      payloads.push(target);
    } else {
      Object.assign(target, {
        key: entry.key,
        name: entry.name,
        groupName: group.groupName,
        checklistKey: entry.key,
        result: 'normal',
        handling: '',
        bodyPart: '',
        note: ''
      });
    }
    // 新建项撤回时直接删除，无需携带一整份全空 previous 快照，避免批量 40 项时签名令牌超长。
    changes.push(existingRaw ? {
      id: existingRaw.id || '',
      name: entry.name,
      checklistKey: entry.key,
      created: false,
      previous: {
        result: existingRaw.result || '',
        handling: existingRaw.handling || '',
        state: existingRaw.state || '',
        disposition: existingRaw.disposition || '',
        bodyPart: existingRaw.bodyPart || '',
        note: existingRaw.note || '',
        photoId: existingRaw.photoId || null
      }
    } : {
      // 新建项撤回时删除；只带固定项 key 的短标记，避免 40 项批量操作超出签名令牌长度上限。
      k: entry.key,
      c: 1
    });
  });

  const targetLabel = scope === 'all' ? '预检项' : '非安全项';
  if (changes.length || needsLift) {
    const payload = { items: payloads };
    if (needsLift) payload.liftDone = true;
    await resolved.orderService.updateInspection(orderId, payload, auth);
  }
  const syntheticOrder = {
    ...order,
    liftDone: nextLift,
    inspectionItems: payloads.map((item, index) => ({
      ...item,
      sortOrder: index,
      checklistKey: item.checklistKey || ''
    }))
  };
  const state = buildPrecheckState(syntheticOrder, { roadTestRequired });
  const cues = [];
  if (needsLift) cues.push({ type: 'toggle', stage: 'precheck', field: 'liftDone', value: true });
  cues.push({ type: 'refresh', stage: 'precheck' });
  const receipt = changes.length || needsLift
    ? `已将 ${names.length} 项${targetLabel}全部记为正常${needsLift ? '，已勾选举升' : ''}`
    : `预检项已全部为正常`;

  let undo = null;
  if (changes.length) {
    const undoSnapshot = {
      kind: 'precheck_batch_normal',
      scope,
      liftBefore: beforeLift,
      liftAfter: nextLift,
      changes
    };
    const signedUndo = signedUndoOf(orderId, auth, undoSnapshot, '撤回：批量标记预检正常', options);
    undo = withUndoToken({ scope, count: changes.length, liftDone: beforeLift }, signedUndo);
  }
  return {
    ok: true,
    receipt,
    data: {
      scope,
      count: names.length,
      changed: changes.length,
      liftDone: nextLift,
      autoLifted: needsLift,
      requiredLeft: state.requiredLeft,
      gaps: state.gaps.map((gap) => gap.text),
      canComplete: state.canComplete
    },
    cues,
    ...(undo ? { undo } : {})
  };
}

async function setLift(orderId, lifted, auth, services, options) {
  const target = !!lifted;
  const resolved = servicesOf(services);
  const order = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  const before = !!order.liftDone;
  if (target === before) {
    return {
      ok: true,
      receipt: `举升状态未变：${target ? '已举升' : '未举升'}`,
      data: { liftDone: target, changed: false },
      cues: []
    };
  }
  const cues = [];
  if (target) {
    await resolved.orderService.updateInspection(orderId, { liftDone: true }, auth);
    cues.push({ type: 'toggle', stage: 'precheck', field: 'liftDone', value: true });
    cues.push({ type: 'refresh', stage: 'precheck' });
    return {
      ok: true,
      receipt: '已勾选举升',
      data: { liftDone: true, changed: true },
      cues,
      undo: { liftDone: before }
    };
  }
  const liftNames = liftGroupNames(order);
  const reverted = [];
  const previousItems = [];
  const payloads = itemPayloads(order).map((item) => {
    const info = entryOfItem(item);
    const isLiftItem = liftNames.has(item.name) || !!(info && info.group.liftRequired);
    if (!isLiftItem) return item;
    if (item.result === 'unchecked' || item.result === 'na') return item;
    if (item.result !== 'normal' && item.result !== 'abnormal') return item;
    reverted.push(item.name);
    previousItems.push({
      id: item.id || '',
      name: item.name,
      checklistKey: item.checklistKey || '',
      result: item.result,
      handling: item.handling || '',
      state: item.state || '',
      disposition: item.disposition || '',
      bodyPart: item.bodyPart || '',
      note: item.note || '',
      photoId: item.photoId || null
    });
    return {
      ...item,
      result: 'unchecked',
      handling: '',
      state: '',
      disposition: '',
      bodyPart: '',
      note: ''
    };
  });
  const payload = { liftDone: false };
  if (reverted.length) payload.items = payloads;
  await resolved.orderService.updateInspection(orderId, payload, auth);
  cues.push({ type: 'toggle', stage: 'precheck', field: 'liftDone', value: false });
  if (reverted.length) cues.push({ type: 'uncheck', stage: 'precheck', items: reverted, reason: '未举升，底盘项改回未检查' });
  cues.push({ type: 'refresh', stage: 'precheck' });
  const receipt = reverted.length
    ? `已取消举升，${compactNames(reverted)}已改回未检查`
    : '已取消举升';
  const undoSnapshot = {
    kind: 'precheck_lift',
    liftBefore: before,
    liftAfter: false,
    items: previousItems
  };
  const signedUndo = signedUndoOf(orderId, auth, undoSnapshot, '撤回：恢复举升', options);
  return {
    ok: true,
    receipt,
    data: { liftDone: false, changed: true, reverted },
    cues,
    undo: withUndoToken({ liftDone: before, items: reverted }, signedUndo)
  };
}

async function completePrecheck(orderId, auth, services) {
  const resolved = servicesOf(services);
  const order = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  if (order.precheckCompletedAt) {
    return { ok: true, receipt: '预检此前已完成', data: { precheckCompleted: true }, cues: [] };
  }
  const payloads = itemPayloads(order);
  await resolved.orderService.updateInspection(orderId, {
    complete: true,
    inspectState: 'done',
    liftDone: !!order.liftDone,
    precheckMode: order.precheckMode || 'quick',
    items: payloads
  }, auth);
  return {
    ok: true,
    receipt: '预检完成，可进入报价',
    data: { precheckCompleted: true },
    cues: [{ type: 'stageComplete', stage: 'precheck' }]
  };
}

async function updateIntake(orderId, input, auth, services, options) {
  const args = input || {};
  const resolved = servicesOf(services);
  const mapping = [
    ['plate', '车牌', 'plateNumber'], ['ownerName', '车主姓名', 'ownerName'],
    ['ownerPhone', '联系电话', 'ownerPhone'], ['demand', '车主诉求', 'ownerRequest'],
    ['mileage', '进店里程', 'intakeMileage'], ['fuelLevel', '油量/电量', 'fuelLevel'],
    ['belongings', '随车物品', 'belongings'], ['symptomCondition', '故障条件', 'symptomCondition']
  ];
  const vehicleMapping = [
    ['brand', '品牌', 'brand'], ['model', '车型', 'model'], ['modelYear', '年款', 'modelYear'],
    ['vin', '车架号', 'vin'], ['engineModel', '发动机型号', 'engineModel'], ['chassisCode', '底盘代号', 'chassisCode'],
    ['displacement', '排量', 'displacement'], ['gearbox', '变速箱', 'gearbox']
  ];
  const before = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  const vehicleBefore = before.vehicle || {};
  const payload = { draft: true };
  const labels = [];
  const labelMap = {};
  const previous = {};
  const after = {};
  for (const [key, label, field] of mapping) {
    if (args[key] === undefined) continue;
    const value = String(args[key] == null ? '' : args[key]).trim();
    if (key === 'plate' || key === 'demand') {
      if (!value) throw badRequest(`${label}不能改为空`);
    }
    payload[key] = value;
    labels.push(label);
    labelMap[key] = label;
    previous[key] = before[field] == null ? '' : String(before[field]);
    after[key] = value;
  }
  for (const [key, label, field] of vehicleMapping) {
    if (args[key] === undefined) continue;
    const value = String(args[key] == null ? '' : args[key]).trim();
    if (!value) throw badRequest(`${label}不能改为空；车辆资料共用，如需更正请填写新值`);
    payload[key] = value;
    labels.push(label);
    labelMap[key] = label;
    previous[key] = vehicleBefore[field] == null ? '' : String(vehicleBefore[field]);
    after[key] = value;
  }
  if (!labels.length) throw badRequest('请说明要改哪一项接车信息');
  await resolved.orderService.updateIntake(orderId, payload, auth);
  const undoSnapshot = {
    kind: 'precheck_intake',
    previous,
    after,
    labels: labelMap
  };
  const signedUndo = signedUndoOf(orderId, auth, undoSnapshot, '撤回：更新接车信息', options);
  return {
    ok: true,
    receipt: `已更新接车信息：${labels.join('、')}`,
    data: { fields: labels },
    cues: [{ type: 'fill', stage: 'precheck', fields: Object.keys(payload).filter((key) => key !== 'draft') }],
    undo: withUndoToken({ fields: labels }, signedUndo)
  };
}

function sameValue(left, right) {
  return String(left == null ? '' : left).trim() === String(right == null ? '' : right).trim();
}

function findUndoTarget(items, snapshot) {
  if (snapshot.itemId) {
    const byId = items.find((item) => item.id === snapshot.itemId);
    if (byId) return byId;
  }
  if (snapshot.checklistKey) {
    const byKey = items.find((item) => item.checklistKey === snapshot.checklistKey);
    if (byKey) return byKey;
  }
  return items.find((item) => item.name === snapshot.itemName) || null;
}

async function undoPrecheck(orderId, snapshot, auth, services) {
  const resolved = servicesOf(services);
  const order = await resolved.orderService.loadOrder(orderId, auth.storeId, resolved.db);
  const undo = snapshot && typeof snapshot === 'object' ? snapshot : {};
  if (undo.kind === 'precheck_item') {
    const items = order.inspectionItems || [];
    const target = findUndoTarget(items, undo);
    if (!target) throw badRequest('这条记录后来又被改过，不能撤回');
    const after = undo.after || {};
    if (!sameValue(target.result, after.result)
      || !sameValue(target.handling, after.handling)
      || !sameValue(target.bodyPart, after.bodyPart)
      || !sameValue(target.note, after.note)) {
      throw badRequest(`「${undo.itemName}」后来又被改过，不能撤回`);
    }
    if (!!order.liftDone !== !!undo.liftAfter) {
      throw badRequest('举升状态后来又被改过，不能撤回');
    }
    const payloads = itemPayloads(order);
    const index = payloads.findIndex((item) => (target.id && item.id === target.id) || item.name === target.name);
    if (index < 0) throw badRequest('这条记录后来又被改过，不能撤回');
    if (undo.created || !undo.previous) {
      payloads.splice(index, 1);
    } else {
      Object.assign(payloads[index], {
        result: undo.previous.result || '',
        handling: undo.previous.handling || '',
        state: undo.previous.state || '',
        disposition: undo.previous.disposition || '',
        bodyPart: undo.previous.bodyPart || '',
        note: undo.previous.note || '',
        photoId: undo.previous.photoId || null
      });
    }
    const payload = { items: payloads };
    if (!!order.liftDone !== !!undo.liftBefore) payload.liftDone = !!undo.liftBefore;
    const addedPhotoIds = new Set(Array.isArray(undo.addedPhotoIds) ? undo.addedPhotoIds : []);
    if (addedPhotoIds.size) {
      const remaining = (order.photos || []).filter((photo) => !addedPhotoIds.has(photo.id));
      payload.photos = inspectPhotoPayloads(order, remaining);
    }
    await resolved.orderService.updateInspection(orderId, payload, auth);
    return {
      label: `记录「${undo.itemName}」`,
      data: { node: 'precheck', undone: 'item', item: undo.itemName },
      cues: [{ type: 'focus', stage: 'precheck', item: undo.itemName, field: 'result', value: undo.created ? 'unchecked' : (undo.previous && undo.previous.result) || 'unchecked' }, { type: 'refresh', stage: 'precheck' }]
    };
  }
  if (undo.kind === 'precheck_batch_normal') {
    if (!!order.liftDone !== !!undo.liftAfter) {
      throw badRequest('举升状态后来又被改过，不能撤回');
    }
    const changes = Array.isArray(undo.changes) ? undo.changes : [];
    if (!changes.length) throw badRequest('没有可以撤回的修改');
    const payloads = itemPayloads(order);
    const toRemove = new Set();
    changes.forEach((change) => {
      const changeKey = change.checklistKey || change.k || '';
      const created = change.created === true || change.c === 1;
      const changeName = change.name || checklistNameOf(changeKey) || changeKey;
      const target = findUndoTarget(payloads, {
        itemId: change.id,
        checklistKey: changeKey,
        itemName: change.name || ''
      });
      if (!target) {
        if (created) return;
        throw badRequest(`「${changeName}」后来又被改过，不能撤回`);
      }
      if (!sameValue(target.result, 'normal')
        || !sameValue(target.handling, '')
        || !sameValue(target.bodyPart, '')
        || !sameValue(target.note, '')) {
        throw badRequest(`「${changeName}」后来又被改过，不能撤回`);
      }
      if (created) {
        toRemove.add(target.name);
        return;
      }
      const previous = change.previous || {};
      Object.assign(target, {
        result: previous.result || '',
        handling: previous.handling || '',
        state: previous.state || '',
        disposition: previous.disposition || '',
        bodyPart: previous.bodyPart || '',
        note: previous.note || '',
        photoId: previous.photoId || null
      });
    });
    const nextPayloads = payloads.filter((item) => !toRemove.has(item.name));
    const payload = { items: nextPayloads };
    if (!!order.liftDone !== !!undo.liftBefore) payload.liftDone = !!undo.liftBefore;
    await resolved.orderService.updateInspection(orderId, payload, auth);
    const names = changes.map((change) => change.name || checklistNameOf(change.k || change.checklistKey) || change.k);
    const cues = [{ type: 'refresh', stage: 'precheck' }];
    if (!!order.liftDone !== !!undo.liftBefore) {
      cues.unshift({ type: 'toggle', stage: 'precheck', field: 'liftDone', value: !!undo.liftBefore });
    }
    return {
      label: `批量标记预检正常（${names.length} 项）`,
      data: { node: 'precheck', undone: 'batch_normal', items: names },
      cues
    };
  }
  if (undo.kind === 'precheck_lift') {
    if (!!order.liftDone !== !!undo.liftAfter) {
      throw badRequest('举升状态后来又被改过，不能撤回');
    }
    const payloads = itemPayloads(order);
    const previousItems = Array.isArray(undo.items) ? undo.items : [];
    previousItems.forEach((snap) => {
      const target = findUndoTarget(payloads, snap);
      if (!target) throw badRequest(`「${snap.name}」后来又被改过，不能撤回`);
      if (target.result !== 'unchecked' && target.result !== '') {
        throw badRequest(`「${snap.name}」后来又被改过，不能撤回`);
      }
      Object.assign(target, {
        result: snap.result || '',
        handling: snap.handling || '',
        state: snap.state || '',
        disposition: snap.disposition || '',
        bodyPart: snap.bodyPart || '',
        note: snap.note || '',
        photoId: snap.photoId || null
      });
    });
    const payload = { liftDone: !!undo.liftBefore };
    if (previousItems.length) payload.items = payloads;
    await resolved.orderService.updateInspection(orderId, payload, auth);
    const cues = [{ type: 'toggle', stage: 'precheck', field: 'liftDone', value: !!undo.liftBefore }];
    if (previousItems.length) cues.push({ type: 'focus', stage: 'precheck', item: previousItems[0].name, field: 'result', value: previousItems[0].result });
    cues.push({ type: 'refresh', stage: 'precheck' });
    return {
      label: previousItems.length ? `取消举升（恢复 ${previousItems.length} 项底盘记录）` : '取消举升',
      data: { node: 'precheck', undone: 'lift', items: previousItems.map((item) => item.name) },
      cues
    };
  }
  if (undo.kind === 'precheck_intake') {
    const previous = undo.previous && typeof undo.previous === 'object' ? undo.previous : {};
    const after = undo.after && typeof undo.after === 'object' ? undo.after : {};
    const labels = undo.labels && typeof undo.labels === 'object' ? undo.labels : {};
    const mapping = {
      plate: 'plateNumber',
      ownerName: 'ownerName',
      ownerPhone: 'ownerPhone',
      demand: 'ownerRequest',
      mileage: 'intakeMileage',
      fuelLevel: 'fuelLevel',
      belongings: 'belongings',
      symptomCondition: 'symptomCondition'
    };
    const vehicleKeys = ['brand', 'model', 'modelYear', 'vin', 'engineModel', 'chassisCode', 'displacement', 'gearbox'];
    const currentValueOf = (key) => {
      if (vehicleKeys.includes(key)) {
        const vehicle = order.vehicle || {};
        return vehicle[key] == null ? '' : vehicle[key];
      }
      return mapping[key] ? order[mapping[key]] : '';
    };
    const keys = Object.keys(after);
    keys.forEach((key) => {
      if (!mapping[key] && !vehicleKeys.includes(key)) return;
      if (!sameValue(currentValueOf(key), after[key])) {
        throw badRequest(`「${labels[key] || key}」后来又被改过，不能撤回`);
      }
    });
    if (!keys.length) throw badRequest('没有可以撤回的修改');
    const payload = { draft: true };
    keys.forEach((key) => {
      if ((mapping[key] || vehicleKeys.includes(key)) && previous[key] !== undefined) payload[key] = previous[key];
    });
    await resolved.orderService.updateIntake(orderId, payload, auth);
    const names = keys.map((key) => labels[key] || key);
    return {
      label: `更新接车信息：${names.join('、')}`,
      data: { node: 'precheck', undone: 'intake', fields: keys },
      cues: [{ type: 'fill', stage: 'precheck', fields: keys }, { type: 'refresh', stage: 'precheck' }]
    };
  }
  throw badRequest('没有可以撤回的预检修改');
}

module.exports = {
  RESULTS,
  HANDLINGS,
  RESULT_LABELS,
  resolveChecklistEntry,
  buildPrecheckState,
  readOrderForTool: loadOrderRaw,
  readPrecheckState,
  applyPageChecklistToPrecheckState,
  recordPrecheckItem,
  markPrecheckNormal,
  setLift,
  completePrecheck,
  updateIntake,
  undoPrecheck,
  itemPayloads,
  entryOfItem
};
