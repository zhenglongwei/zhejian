const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { matchesFilter } = require('../domain/order-stage');
const {
  assertInspectionPayload,
  assertOrderNotDelivered,
  assertInspectionStateTransition,
  assertLockedSnapshot,
  inspectionItemChangeAllowed,
  hasIssuedQuote
} = require('../domain/rules');
const { toOrderView, toOrderSummaryView } = require('../domain/view');
const { normalizePlate } = require('../domain/plate');
const { findBrandConflict } = require('../../../constants/vehicle-brands');
const {
  assertPrecheckComplete,
  resultHandlingToLegacy,
  legacyToResultHandling
} = require('../domain/precheck');
const { recordAudit } = require('./audit-service');
const { isPendingPhoto, committedPhotos } = require('../domain/photo-pending');
const precheckPlan = require('./precheck-plan-service');
const subscription = require('./subscription-service');
const { adviceHashOf, isItemLockedByQuoteReport } = require('../domain/precheck-advice');
const { VEHICLE_PRECHECK_SCHEMA_VERSION, VEHICLE_PLAN_SOURCE, normalizeFuelType } = require('../../../constants/vehicle-precheck');

const orderInclude = {
  vehicle: true,
  store: { select: { name: true, address: true, phone: true, city: true, openingHours: true } },
  inspectionItems: { orderBy: { sortOrder: 'asc' } },
  intakeConfirmations: { orderBy: { revision: 'desc' } },
  photos: { orderBy: { sortOrder: 'asc' } },
  quotes: {
    orderBy: { createdAt: 'asc' },
    include: { lines: { orderBy: { sortOrder: 'asc' } } }
  },
  repairWorks: { orderBy: { createdAt: 'asc' } },
  report: true,
  assignedTo: { select: { id: true, name: true } },
  diagnosticAuthorizations: { orderBy: { createdAt: 'desc' } },
  precheckReports: { orderBy: { version: 'desc' } },
  teardownItems: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
  teardownReports: { orderBy: { version: 'desc' } },
  settlement: true,
  cases: { orderBy: { createdAt: 'desc' } },
  audits: { orderBy: { createdAt: 'asc' } }
};

// 详情与交车生成案例时才需要读取车主问答；列表不额外加载。
const orderDetailInclude = {
  ...orderInclude,
  ownerQuestions: { orderBy: { askedAt: 'asc' }, take: 100 }
};

// 列表摘要只取状态、金额与配对所需列：不加载照片、报价行明细、操作记录与拆检全过程。
// 报价行只取逐项决策与金额，用于按 agreedQuoteTotal 计算车主已同意的合计（与详情同一口径）。
const orderSummarySelect = {
  id: true,
  storeId: true,
  vehicleId: true,
  plateNumber: true,
  ownerName: true,
  intakeMileage: true,
  precheckCompletedAt: true,
  expectedDeliveryAt: true,
  deliveredAt: true,
  cancelledAt: true,
  cancelReason: true,
  endType: true,
  createdAt: true,
  assignedToId: true,
  startedAt: true,
  repairCompletedAt: true,
  qualityStatus: true,
  reworkReason: true,
  completionDeclaredAt: true,
  vehicle: { select: { brand: true, model: true } },
  assignedTo: { select: { name: true } },
  report: { select: { id: true } },
  settlement: {
    select: {
      kind: true,
      status: true,
      dueCents: true,
      paidCents: true,
      quoteTotalCents: true,
      inspectionDiscountCents: true,
      otherDiscountCents: true
    }
  },
  quotes: {
    select: {
      id: true,
      kind: true,
      status: true,
      version: true,
      totalCents: true,
      precheckReportId: true,
      issuedAt: true,
      confirmedAt: true,
      rejectedAt: true,
      createdAt: true,
      lines: { select: { kind: true, decision: true, qty: true, priceCents: true } }
    }
  },
  precheckReports: { select: { id: true, version: true, scope: true, publishedAt: true } },
  diagnosticAuthorizations: { select: { status: true, kind: true } },
  teardownItems: { select: { id: true, result: true, authorizationId: true } },
  teardownReports: { select: { id: true } },
  _count: { select: { photos: true } }
};

const LIST_ORDER_BY = [{ createdAt: 'desc' }, { id: 'desc' }];
// 活跃集（未交车未取消）在门店里天然有界，但仍设上限，避免异常数据把首屏撑爆。
const ACTIVE_LIST_CAP = 200;
const LIST_PAGE_SIZE = 20;
const LIST_MAX_PAGE = 50;
const ACTIVE_FILTERS = ['quote', 'confirm', 'progress'];

function listPageOptions(options) {
  const rawLimit = Number(options && options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(LIST_MAX_PAGE, Math.floor(rawLimit))
    : LIST_PAGE_SIZE;
  const cursor = options && options.cursor ? String(options.cursor) : '';
  return { limit, cursor };
}

function summaryRows(rows) {
  return rows.map((row) => toOrderSummaryView(Object.assign({}, row, {
    photoCount: row._count && typeof row._count.photos === 'number' ? row._count.photos : undefined
  })));
}

// 门店按北京时间计日：服务器时区不确定时，「今日已交车」不能跟着服务器本地时间漂。
function startOfTodayCst() {
  const offset = 8 * 3600 * 1000;
  const cst = new Date(Date.now() + offset);
  return new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate()) - offset);
}

async function loadOrder(id, storeId, client, forUpdate = false) {
  const db = client || prisma;
  if (forUpdate) {
    await db.$queryRaw`SELECT id FROM RepairOrder WHERE id = ${id} AND storeId = ${storeId} FOR UPDATE`;
  }
  const order = await db.repairOrder.findFirst({
    where: { id, storeId },
    include: orderDetailInclude
  });
  if (!order) throw notFound('维修单不存在');
  return order;
}

async function listOrders(storeId, filter, options) {
  const { limit, cursor } = listPageOptions(options);
  if (ACTIVE_FILTERS.includes(filter)) {
    // 待报价/待确认/进行中都落在「未交车未取消」的活跃单里，口径依赖报价状态与派生阶段，
    // 因此保持 matchesFilter + deriveStage 原样过滤；活跃单天然有界，不做游标分页。
    const rows = await prisma.repairOrder.findMany({
      where: { storeId, deliveredAt: null, cancelledAt: null },
      select: orderSummarySelect,
      orderBy: LIST_ORDER_BY,
      take: ACTIVE_LIST_CAP
    });
    return {
      items: summaryRows(rows.filter((row) => matchesFilter(row, filter))),
      nextCursor: '',
      truncated: rows.length >= ACTIVE_LIST_CAP
    };
  }
  // 全部与已交车可以纯列条件下推，按 createdAt 游标分页。
  const where = filter === 'done'
    ? { storeId, OR: [{ deliveredAt: { not: null } }, { cancelledAt: { not: null } }] }
    : { storeId };
  const rows = await prisma.repairOrder.findMany({
    where,
    select: orderSummarySelect,
    orderBy: LIST_ORDER_BY,
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: summaryRows(page),
    nextCursor: hasMore ? page[page.length - 1].id : '',
    truncated: false
  };
}

async function listTodo(storeId) {
  const rows = await prisma.repairOrder.findMany({
    where: { storeId, deliveredAt: null, cancelledAt: null },
    select: orderSummarySelect,
    orderBy: LIST_ORDER_BY,
    take: ACTIVE_LIST_CAP
  });
  return { items: summaryRows(rows), truncated: rows.length >= ACTIVE_LIST_CAP };
}

// 工作台首屏需要的口径数字：活跃单各阶段数量 + 今日已交车数量。
async function overview(storeId) {
  const rows = await prisma.repairOrder.findMany({
    where: { storeId, deliveredAt: null, cancelledAt: null },
    select: orderSummarySelect,
    orderBy: LIST_ORDER_BY,
    take: ACTIVE_LIST_CAP
  });
  const items = summaryRows(rows);
  const statuses = items.map((item) => item.workflowStatus);
  const countIn = (list) => statuses.filter((status) => list.includes(status)).length;
  const doneToday = await prisma.repairOrder.count({
    where: { storeId, deliveredAt: { gte: startOfTodayCst() } }
  });
  return {
    activeCount: items.length,
    doneToday,
    truncated: rows.length >= ACTIVE_LIST_CAP,
    counts: {
      confirm: countIn(['quote_pending', 'supplement_pending']),
      quote: countIn(['quote_ready', 'supplement_ready']),
      repair: countIn(['repairing', 'rework', 'quality_pending']),
      settlement: countIn(['completion_pending', 'settlement_pending', 'paid'])
    }
  };
}

async function createOrder(auth, transactionClient) {
  // 门店订阅到期（试用 7 天 + 宽限 7 天都过）后禁止开新单；已有工单继续流转不受影响。
  await subscription.assertCanCreateOrder(auth.storeId, transactionClient || prisma);
  const id = `o_${crypto.randomUUID()}`;
  const write = async (tx) => {
    const vehicle = await tx.vehicle.create({
      data: {
        storeId: auth.storeId,
        plateNumber: `PENDING_${id}`,
        brand: '',
        model: ''
      }
    });
    const created = await tx.repairOrder.create({
      data: {
        id,
        storeId: auth.storeId,
        vehicleId: vehicle.id,
        plateNumber: '浙A·待登记',
        ownerRequest: '',
        precheckSchemaVersion: VEHICLE_PRECHECK_SCHEMA_VERSION,
        createdById: auth.employeeId
      }
    });
    await recordAudit(tx, {
      auth,
      orderId: created.id,
      action: 'order.created',
      text: '新建维修单'
    });
    return created;
  };
  const order = transactionClient
    ? await write(transactionClient)
    : await prisma.$transaction(write);
  if (transactionClient) return toOrderView(await loadOrder(order.id, auth.storeId, transactionClient));
  return toOrderView(await loadOrder(order.id, auth.storeId));
}

async function getOrder(id, auth) {
  return toOrderView(await loadOrder(id, auth.storeId));
}

function parseMileage(value) {
  const digits = String(value).replace(/[^0-9]/g, '');
  if (!digits) throw badRequest('请填写进店里程');
  const mileage = Number(digits);
  if (!Number.isSafeInteger(mileage) || mileage <= 0) throw badRequest('进店里程不正确');
  return mileage;
}

function vehicleProfileData(payload) {
  const data = {};
  if (payload.brand !== undefined) data.brand = payload.brand;
  if (payload.model !== undefined) data.model = payload.model;
  if (payload.modelYear !== undefined) data.modelYear = payload.modelYear;
  if (payload.engineModel !== undefined) data.engineModel = payload.engineModel;
  if (payload.chassisCode !== undefined) data.chassisCode = payload.chassisCode;
  if (payload.displacement !== undefined) data.displacement = payload.displacement;
  if (payload.gearbox !== undefined) data.gearbox = payload.gearbox;
  if (payload.fuelType !== undefined && String(payload.fuelType || '').trim() !== '') {
    const normalizedFuel = normalizeFuelType(payload.fuelType);
    if (normalizedFuel !== 'unknown') data.fuelType = normalizedFuel;
  }
  if (payload.vin !== undefined) data.vin = payload.vin;
  return data;
}

// 车辆资料是这台车共用的：新工单或后续保存里的空白不能覆盖车辆已有的资料。
function filledProfileData(payload) {
  const data = vehicleProfileData(payload);
  Object.keys(data).forEach((key) => {
    if (String(data[key] === null || data[key] === undefined ? '' : data[key]).trim() === '') delete data[key];
  });
  return data;
}

async function updateIntake(orderId, payload, auth) {
  const normalizedPlate = normalizePlate(payload.plate || '');
  const hasRealPlate = !!normalizedPlate
    && !normalizedPlate.startsWith('PENDING_')
    && !normalizedPlate.includes('待登记');
  payload = { ...payload, plate: hasRealPlate ? normalizedPlate : '' };
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束，预检记录不能再修改');
    const quoteIssued = hasIssuedQuote(order);
    if (order.intakeLocked) throw conflict('正式报价发出后，接车信息已锁定');
    if (payload.complete) {
      // 兼容旧客户端从 intake 提交完成，但不能绕过检查项与异常证据门槛。
      assertPrecheckComplete(order, {
        complete: true,
        precheckMode: order.precheckMode || 'quick',
        precheckSchemaVersion: order.precheckSchemaVersion,
        fuelLevel: payload.fuelLevel !== undefined ? payload.fuelLevel : order.fuelLevel,
        liftDone: !!order.liftDone,
        items: (payload.items || order.inspectionItems).map((item) => ({
          id: item.id,
          name: item.name,
          checklistKey: item.checklistKey || '',
          result: item.result || '',
          handling: item.handling || '',
          bodyPart: item.bodyPart || '',
          note: item.note || '',
          planSource: item.planSource || '',
          planRequired: !!item.planRequired,
          planMethod: item.planMethod || ''
        })),
        photos: committedPhotos(order.photos).map((photo) => ({
          id: photo.id,
          url: photo.url,
          caption: photo.caption || '',
          stage: photo.stage,
          inspectionItemId: photo.inspectionItemId || '',
          bodyPart: photo.bodyPart || '',
          evidenceKind: photo.evidenceKind || ''
        }))
      }, { roadTestRequired: Number(order.precheckSchemaVersion) === 2 ? false : await precheckPlan.roadTestRequired(tx, orderId) });
    }

    const isDraft = payload.draft === true;
    if (!isDraft) {
      if (!payload.plate) throw badRequest('请填写车牌');
      if (!String(payload.demand || '').trim()) throw badRequest('请登记车主诉求');
    }
    const isV2 = Number(order.precheckSchemaVersion) === 2;
    const mileage = payload.mileage === undefined || String(payload.mileage).trim() === ''
      ? ((isDraft || isV2) ? (order.intakeMileage || 0) : parseMileage(payload.mileage))
      : parseMileage(payload.mileage);
    const compactPlate = String(payload.plate || '').replace(/[·.\s]/g, '');
    const candidatePlates = [payload.plate, compactPlate].filter(Boolean);
    let vehicle = candidatePlates.length ? await tx.vehicle.findFirst({
      where: {
        storeId: auth.storeId,
        plateNumber: { in: [...new Set(candidatePlates)] }
      },
      orderBy: { updatedAt: 'desc' }
    }) : null;
    const previousVehicleId = order.vehicleId;

    const profileData = filledProfileData(payload);
    // 品牌与车型不能自相矛盾（如品牌「大众」、车型「宝马3系」），否则会一路带进标题、FAQ 和公开案例。
    const nextBrand = profileData.brand !== undefined ? profileData.brand : (order.vehicle && order.vehicle.brand);
    const nextModel = profileData.model !== undefined ? profileData.model : (order.vehicle && order.vehicle.model);
    const brandConflict = findBrandConflict(nextBrand, nextModel);
    if (brandConflict) {
      throw badRequest(`品牌填的是「${String(nextBrand).trim()}」，车型写的却是「${brandConflict}」，请核对品牌和车型后再保存`);
    }

    if (vehicle && vehicle.id !== previousVehicleId) {
      vehicle = await tx.vehicle.update({
        where: { id: vehicle.id },
        data: profileData
      });
    } else if (!vehicle) {
      vehicle = order.vehicle;
    }

    const pendingPlate = order.vehicle.plateNumber.startsWith('PENDING_');
    // 空车牌草稿只保存其他资料，不把内部 PENDING_ 标识或“待登记”写成正式车牌。
    const nextPlate = !payload.plate && pendingPlate
      ? order.vehicle.plateNumber
      : (payload.plate || order.plateNumber);
    const plateNumber = vehicle && normalizePlate(vehicle.plateNumber) === nextPlate
      ? vehicle.plateNumber
      : nextPlate;
    const shouldUpdateVehiclePlate = !!payload.plate || !pendingPlate;

    if (vehicle.id === previousVehicleId && (shouldUpdateVehiclePlate || Object.keys(profileData).length)) {
      await tx.vehicle.update({
        where: { id: previousVehicleId },
        data: { ...(shouldUpdateVehiclePlate ? { plateNumber } : {}), ...profileData }
      });
    }

    if (Array.isArray(payload.photos)) {
      payload.photos.forEach((photo) => {
        if (photo.caption === '待配文') photo.caption = '';
      });
      await savePhotos(tx, order, payload.photos, quoteIssued, { onlyStage: 'intake' });
    }

    await tx.repairOrder.update({
      where: { id: order.id },
      data: {
        vehicleId: vehicle.id,
        plateNumber: !payload.plate && pendingPlate ? order.plateNumber : plateNumber,
        ownerName: payload.ownerName !== undefined ? payload.ownerName : order.ownerName,
        ownerPhone: payload.ownerPhone !== undefined ? payload.ownerPhone : order.ownerPhone,
        intakeMileage: mileage,
        ownerRequest: payload.demand !== undefined ? payload.demand : order.ownerRequest,
        ...(payload.symptomCondition !== undefined ? { symptomCondition: payload.symptomCondition } : {}),
        ...(payload.aiAssistEnabled !== undefined ? { aiAssistEnabled: payload.aiAssistEnabled } : {}),
        expectedDeliveryAt: payload.expectedDeliveryAt ? new Date(payload.expectedDeliveryAt) : null,
        ...(payload.fuelLevel !== undefined ? { fuelLevel: payload.fuelLevel } : {}),
        ...(payload.belongings !== undefined ? { belongings: payload.belongings } : {}),
        ...(payload.complete ? { precheckCompletedAt: order.precheckCompletedAt || new Date() } : {})
      }
    });

    if (vehicle.id !== previousVehicleId && order.vehicle.plateNumber.startsWith('PENDING_')) {
      await tx.vehicle.delete({ where: { id: previousVehicleId } });
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: 'intake.updated',
      text: '更新接车信息'
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

function normalizeItems(payload, photos, existingItems, locked) {
  // 只有已写明说明的检查照片才能自动作为报价依据；接车照片和待配文照片保持未关联，
  // 否则报价页会携带一个用户无法在该页修正的无效 photoId。
  const quotablePhoto = photos.find((photo) => {
    const caption = String(photo.caption || '').trim();
    return (photo.stage || 'intake') !== 'intake'
      && photo.captionStatus === 'confirmed'
      && caption
      && caption !== '待配文';
  });
  const firstPhotoId = quotablePhoto ? quotablePhoto.id : null;
  const existingById = new Map((existingItems || []).map((item) => [item.id, item]));
  const existingByName = new Map((existingItems || []).map((item) => [item.name, item]));
  const items = payload.items || [];

  return items.map((item) => {
    const name = item.name.trim();
    const temporaryId = !item.id || String(item.id).startsWith('new_');
    const existing = locked
      ? ((!temporaryId && existingById.get(item.id)) || existingByName.get(name) || null)
      : (existingByName.get(name) || null);
    const lockedExisting = !!(locked && existing);

    // 新四态提交时（result 非空）由服务端派生旧字段；否则按旧字段反向映射。
    const newStyle = !!item.result;
    const legacy = newStyle
      ? resultHandlingToLegacy(item.result, item.handling)
      : { state: item.state || '', disposition: item.disposition || '' };
    const mapped = newStyle
      ? { result: item.result, handling: item.handling || '' }
      : legacyToResultHandling(item.state || '', item.disposition || '');

    const existingState = existing ? (existing.state || '') : '';
    const existingDisposition = existing ? (existing.disposition || '') : '';
    const existingResult = existing ? (existing.result || '') : '';
    const existingHandling = existing ? (existing.handling || '') : '';

    // 锁定单：载荷与原存结论一致时沿用原值，避免旧数据非规范映射造成误报；
    // 真正被改动时使用派生值，交给 assertLockedSnapshot 拒绝。
    const unchangedCore = lockedExisting
      ? (newStyle
        ? (mapped.result === existingResult && (mapped.handling || '') === (existingHandling || ''))
        : (legacy.state === existingState && legacy.disposition === existingDisposition))
      : false;
    // 只记为「未检查」的项在报价后补检：允许补写结论说明与部位，其他已锁定项仍保持原记录。
    const refillable = lockedExisting && existingResult === 'unchecked';

    return {
      id: existing ? existing.id : null,
      key: item.key || '',
      // 清单名称可能随产品文案升级；已锁定快照仍以原名称参与比对。
      name: lockedExisting ? existing.name : name,
      groupName: lockedExisting
        ? (existing.groupName || '')
        : (item.groupName || (existing ? existing.groupName : '') || ''),
      checklistKey: lockedExisting
        ? (existing.checklistKey || '')
        : (item.checklistKey || (existing ? existing.checklistKey : '') || ''),
      result: lockedExisting && unchangedCore ? existingResult : mapped.result,
      handling: lockedExisting && unchangedCore ? existingHandling : mapped.handling,
      measure: lockedExisting && !refillable
        ? (existing.measure || '')
        : String(item.measure !== undefined ? (item.measure || '') : (existing && existing.measure) || '').trim().slice(0, 40),
      action: lockedExisting && !refillable
        ? (existing.action || '')
        : (item.action !== undefined ? (item.action || '') : (existing && existing.action) || ''),
      state: lockedExisting && unchangedCore ? existingState : legacy.state,
      disposition: lockedExisting && unchangedCore ? existingDisposition : legacy.disposition,
      photoId: lockedExisting
        ? (item.photoId || existing.photoId || null)
        : (mapped.result === 'abnormal'
          ? (item.photoId !== undefined
            ? item.photoId
            : (newStyle
              ? (existing ? existing.photoId : null)
              : (existing ? existing.photoId : firstPhotoId)))
          : null),
      note: lockedExisting
        ? (refillable
          ? (String(item.note || '').trim() || existing.note || null)
          : (item.note || existing.note || null))
        : (item.note || null),
      bodyPart: lockedExisting
        ? (refillable
          ? String(item.bodyPart || existing.bodyPart || '').trim().slice(0, 120)
          : (existing.bodyPart || ''))
        : String(item.bodyPart !== undefined ? item.bodyPart : (existing?.bodyPart || '')).trim().slice(0, 120),
      planSource: lockedExisting
        ? (existing.planSource || '')
        : String(item.planSource !== undefined ? item.planSource : (existing?.planSource || '')).slice(0, 30),
      planRequired: lockedExisting
        ? !!existing.planRequired
        : (item.planRequired !== undefined ? !!item.planRequired : !!(existing && existing.planRequired)),
      planMethod: lockedExisting
        ? (existing.planMethod || '')
        : String(item.planMethod !== undefined ? item.planMethod : (existing?.planMethod || '')).slice(0, 20),
      planGuide: lockedExisting
        ? (existing.planGuide || null)
        : (item.planGuide !== undefined ? (item.planGuide || null) : (existing?.planGuide || null)),
      planReason: lockedExisting
        ? (existing.planReason || null)
        : (item.planReason !== undefined ? (item.planReason || null) : (existing?.planReason || null)),
      sortOrder: existing ? existing.sortOrder : null
    };
  });
}

function photoSignature(photo) {
  return JSON.stringify([
    photo.url || '',
    (photo.caption || '').trim(),
    photo.stage || 'inspect',
    photo.inspectionItemId || '',
    photo.bodyPart || '',
    photo.evidenceKind || ''
  ]);
}

function itemSignature(item) {
  // groupName/checklistKey 仅用于分组展示与清单关联，不参与锁定比较
  return JSON.stringify([
    item.name, item.result || '', item.handling || '', item.action || '', item.measure || '',
    item.state, item.disposition || '', item.photoId || '', item.note || '', item.bodyPart || ''
  ]);
}

async function savePhotos(tx, order, inputPhotos, locked, options) {
  if (!inputPhotos) return;
  const onlyStage = options && options.onlyStage;
  const exceptStage = options && options.exceptStage;
  const stages = options && options.stages;
  const itemKeyToId = (options && options.itemKeyToId) || new Map();
  const remap = new Map();
  const scopedExistingPhotos = order.photos.filter((photo) => {
    if (isPendingPhoto(photo)) return false;
    const stage = photo.stage || 'intake';
    if (onlyStage) return stage === onlyStage;
    if (exceptStage) return stage !== exceptStage;
    if (Array.isArray(stages)) return stages.includes(stage);
    return true;
  });

  if (locked) {
    assertLockedSnapshot({
      label: '照片及说明',
      existing: scopedExistingPhotos,
      incoming: inputPhotos,
      idOf: (photo) => photo.id,
      signature: photoSignature,
      removable: (current) => current.captionStatus !== 'confirmed',
      allowChange: (current, candidate) => {
        return current.captionStatus !== 'confirmed'
          && (current.url || '') === (candidate.url || '')
          && (current.stage || 'inspect') === (candidate.stage || 'inspect');
      }
    });
    const keptIds = new Set(inputPhotos.map((photo) => photo.id).filter(Boolean));
    const removableIds = scopedExistingPhotos
      .filter((photo) => !keptIds.has(photo.id) && photo.captionStatus !== 'confirmed')
      .map((photo) => photo.id);
    if (removableIds.length) {
      await tx.photo.deleteMany({ where: { id: { in: removableIds }, orderId } });
    }
  }

  const keepIds = [];
  const maxPhotoSort = Math.max(-1, ...order.photos.map((photo) => photo.sortOrder || 0));
  let appendedPhotos = 0;
  for (let index = 0; index < inputPhotos.length; index += 1) {
    const photo = inputPhotos[index];
    // 上传即登记的未保存行：带 id 直接认；没带 id 时同 URL 的未保存行唯一才认，认到就就地转正。
    const pendingCandidates = photo.id
      ? []
      : order.photos.filter((entry) => {
        if (!isPendingPhoto(entry) || entry.url !== (photo.url || '')) return false;
        const entryStage = entry.stage || 'intake';
        if (onlyStage) return entryStage === onlyStage;
        if (exceptStage) return entryStage !== exceptStage;
        if (Array.isArray(stages)) return stages.includes(entryStage);
        return true;
      });
    const targetId = photo.id || (pendingCandidates.length === 1 ? pendingCandidates[0].id : '');
    const existingPhoto = targetId
      ? order.photos.find((entry) => entry.id === targetId)
      : null;
    const existingStage = existingPhoto ? (existingPhoto.stage || 'intake') : null;
    if (existingPhoto && onlyStage && existingStage !== onlyStage) continue;
    if (existingPhoto && exceptStage && existingStage === exceptStage) continue;
    if (existingPhoto && Array.isArray(stages) && !stages.includes(existingStage)) continue;

    const caption = (photo.caption || '').trim();
    const pendingItemKey = existingPhoto && isPendingPhoto(existingPhoto)
      && !String(existingPhoto.pendingRef || '').startsWith('node:')
      ? String(existingPhoto.pendingRef || '') : '';
    const itemKey = String(photo.itemKey || pendingItemKey || '');
    const resolvedItemId = itemKey ? (itemKeyToId.get(itemKey) || null) : undefined;
    const inheritedCaptionSource = existingPhoto ? (existingPhoto.captionSource || '') : '';
    const captionChanged = !!existingPhoto
      && String(existingPhoto.caption || '').trim() !== caption;
    const requestedCaptionSource = photo.captionSource !== undefined
      ? photo.captionSource
      : (captionChanged && !locked ? 'manual' : inheritedCaptionSource);
    const data = {
      url: photo.url || '',
      caption,
      captionStatus: caption ? 'confirmed' : 'pending',
      // 已锁定照片不允许借保存请求改写来源；旧客户端不传时保留原值。
      captionSource: locked && existingPhoto && existingPhoto.captionStatus === 'confirmed'
        ? inheritedCaptionSource
        : (requestedCaptionSource || (resolvedItemId && caption ? 'auto' : (caption ? 'manual' : ''))),
      stage: (existingPhoto && isPendingPhoto(existingPhoto) ? (photo.stage || existingStage) : photo.stage) || 'inspect',
      sortOrder: locked
        ? (existingPhoto ? existingPhoto.sortOrder : maxPhotoSort + (++appendedPhotos))
        : index,
      ...(photo.bodyPart !== undefined ? { bodyPart: (photo.bodyPart || '').trim() } : {}),
      ...(photo.evidenceKind !== undefined ? { evidenceKind: photo.evidenceKind || '' } : {}),
      ...(resolvedItemId !== undefined ? { inspectionItemId: resolvedItemId } : {}),
      // 未保存行在保存时转正：归属写进正式列，意向清空。
      ...(existingPhoto && isPendingPhoto(existingPhoto) ? { pendingRef: null } : {})
    };
    let saved = targetId
      ? await tx.photo.findFirst({ where: { id: targetId, orderId: order.id } })
      : null;

    if (targetId && !saved) {
      const sameIdOtherOrder = await tx.photo.findUnique({ where: { id: targetId } });
      if (sameIdOtherOrder) throw badRequest('照片不存在或不属于本维修单');
    }

    if (saved) {
      saved = await tx.photo.update({ where: { id: saved.id }, data });
    } else {
      saved = await tx.photo.create({
        data: { id: targetId || `p_${crypto.randomUUID()}`, orderId: order.id, ...data }
      });
    }
    keepIds.push(saved.id);
    const incomingId = photo.id;
    photo.id = saved.id;
    if (incomingId && incomingId !== saved.id) remap.set(incomingId, saved.id);
  }

  if (!locked) {
    await tx.photo.deleteMany({
      where: {
        orderId: order.id,
        // 未保存照片不参与本次保存的增删：店员没点保存的图不能被别人的保存顺手清掉。
        pendingRef: null,
        ...(onlyStage ? { stage: onlyStage } : {}),
        ...(exceptStage ? { stage: { not: exceptStage } } : {}),
        ...(Array.isArray(stages) ? { stage: { in: stages } } : {}),
        id: keepIds.length ? { notIn: keepIds } : undefined,
        evidenceLines: { none: {} }
      }
    });
  }

  return remap;
}

async function saveItems(tx, order, payload, photos, locked) {
  if (!payload.items) return;
  const items = normalizeItems(payload, photos, order.inspectionItems, locked);
  const existingByName = new Map(order.inspectionItems.map((item) => [item.name, item]));

  if (locked) {
    assertLockedSnapshot({
      label: '检测项',
      existing: order.inspectionItems,
      incoming: items,
      idOf: (item) => item.id,
      signature: itemSignature,
      removable: (item) => item.state === '' && !item.result,
      allowChange: inspectionItemChangeAllowed
    });
    const retainedIds = new Set(items.map((item) => item.id).filter(Boolean));
    const removedBlankIds = order.inspectionItems
      .filter((item) => !retainedIds.has(item.id) && item.state === '' && !item.result)
      .map((item) => item.id);
    if (removedBlankIds.length) {
      await tx.inspectionItem.deleteMany({ where: { id: { in: removedBlankIds }, orderId } });
    }
  }

  const maxItemSort = Math.max(-1, ...order.inspectionItems.map((item) => item.sortOrder || 0));
  let appendedItems = 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const existing = existingByName.get(item.name);
    const data = {
      name: item.name,
      groupName: item.groupName || '',
      checklistKey: item.checklistKey || '',
      result: item.result || '',
      handling: item.handling || '',
      measure: item.measure || '',
      action: item.action || '',
      disposition: item.disposition || '',
      state: item.state || '',
      photoId: item.photoId,
      note: item.note,
      bodyPart: item.bodyPart || '',
      planSource: item.planSource || '',
      planRequired: !!item.planRequired,
      planMethod: item.planMethod || '',
      planGuide: item.planGuide || null,
      planReason: item.planReason || null,
      sortOrder: locked
        ? (item.sortOrder !== null ? item.sortOrder : maxItemSort + (++appendedItems))
        : index
    };
    const advicePayload = payload.items.find((entry) => {
      return (item.id && entry.id === item.id) || entry.name === item.name;
    });
    if (advicePayload && advicePayload.ownerAdvice !== undefined) {
      const advice = String(advicePayload.ownerAdvice || '').trim();
      // 建议和理由采用填写即保存，不再需要单独“确认理由”；有内容即为有效。
      const status = advice ? 'confirmed' : '';
      const adviceChanged = existing && (String(existing.ownerAdvice || '') !== advice || (existing.ownerAdviceStatus || '') !== status);
      if (existing && adviceChanged && isItemLockedByQuoteReport(order, existing)) {
        throw conflict('该理由已随报价报告发给车主，不能改写；新发现请追加检查项');
      }
      const nextFacts = { ...item, ownerAdvice: advice };
      Object.assign(data, {
        ownerAdvice: advice || null,
        ownerAdviceStatus: status,
        ownerAdviceSource: advicePayload.ownerAdviceSource === 'manual' ? 'manual' : (existing?.ownerAdviceSource || (advice ? 'manual' : '')),
        ownerAdviceHash: status === 'confirmed' ? adviceHashOf(nextFacts) : (existing?.ownerAdviceHash || ''),
        ownerAdviceConfirmedAt: status === 'confirmed' ? (existing?.ownerAdviceConfirmedAt || new Date()) : null
      });
    }

    if (locked && item.id && existing && existing.id === item.id) {
      const unchanged = itemSignature(order.inspectionItems.find((entry) => entry.id === item.id))
        === itemSignature(item);
      if (!unchanged) await tx.inspectionItem.update({ where: { id: item.id }, data });
    } else if (existing) {
      // 按名称保 id 更新，保证 Photo.inspectionItemId 引用稳定
      await tx.inspectionItem.update({ where: { id: existing.id }, data });
      item.id = existing.id;
    } else {
      const created = await tx.inspectionItem.create({
        data: { id: `i_${crypto.randomUUID()}`, orderId: order.id, ...data }
      });
      item.id = created.id;
    }
  }

  if (!locked) {
    const keptIds = new Set(items.map((item) => item.id).filter(Boolean));
    await tx.inspectionItem.deleteMany({
      where: { orderId: order.id, ...(keptIds.size ? { id: { notIn: [...keptIds] } } : {}) }
    });
  }

  return items;
}

async function updateInspection(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertInspectionPayload(payload);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束，预检记录不能再修改');

    const quoteIssued = hasIssuedQuote(order);
    const nextInspectState = payload.inspectState || order.inspectState || 'doing';
    if (quoteIssued && payload.inspectState) {
      assertInspectionStateTransition(order, payload.inspectState);
    }

    const photosForItems = Array.isArray(payload.photos) ? payload.photos : committedPhotos(order.photos);
    // 旧客户端只传 complete=true 时，也必须基于已存检查项重新校验，不能把空数组当成“无需检查”。
    if (payload.complete) {
      const existingItems = order.inspectionItems.map((item) => ({
        id: item.id,
        key: item.checklistKey || '',
        name: item.name,
        checklistKey: item.checklistKey || '',
        result: item.result || '',
        handling: item.handling || '',
        bodyPart: item.bodyPart || '',
        note: item.note || '',
        planSource: item.planSource || '',
        planRequired: !!item.planRequired,
        planMethod: item.planMethod || ''
      }));
      assertPrecheckComplete(order, {
        ...payload,
        precheckSchemaVersion: order.precheckSchemaVersion,
        fuelLevel: payload.fuelLevel !== undefined ? payload.fuelLevel : order.fuelLevel,
        items: payload.items || existingItems,
        photos: photosForItems
      }, { roadTestRequired: Number(order.precheckSchemaVersion) === 2 ? false : await precheckPlan.roadTestRequired(tx, orderId) });
    }

    const items = (await saveItems(tx, order, payload, photosForItems, quoteIssued)) || [];

    const itemKeyToId = new Map();
    for (const item of items) {
      if (item.key) itemKeyToId.set(item.key, item.id);
    }
    const manageIntakePhotos = payload.manageIntakePhotos === true && !quoteIssued;
    // 预检保存只管预检（及显式接管的接车）照片：拆检、施工、质检、交车照片不属于本次提交，不能被清掉。
    const photoIdRemap = (await savePhotos(tx, order, payload.photos, quoteIssued, {
      stages: manageIntakePhotos ? ['intake', 'inspect'] : ['inspect'],
      itemKeyToId
    })) || new Map();

    // 新照片拿到服务端 id 后，回写检查项上引用临时 id 的 photoId（报价证据引用）
    for (const item of items) {
      if (item.photoId && photoIdRemap.has(item.photoId)) {
        await tx.inspectionItem.update({
          where: { id: item.id },
          data: { photoId: photoIdRemap.get(item.photoId) }
        });
      }
    }

    // 清理悬空绑定：检查项被删除后，照片不再指向它
    const keptItemIds = new Set(items.map((item) => item.id).filter(Boolean));
    await tx.photo.updateMany({
      where: {
        orderId: order.id,
        // 只清正式照片的悬空绑定；未保存意向照片（pendingRef 有值）不参与本次保存的清理。
        pendingRef: null,
        inspectionItemId: { not: null, ...(keptItemIds.size ? { notIn: [...keptItemIds] } : {}) }
      },
      data: { inspectionItemId: null }
    });

    // 报价未发出时改判为非异常的检查项不再保留现场照片：
    // 页面改判、AI 改判与历史遗留都按最终结论清掉，避免旧照片再进工单预检预览。
    if (!quoteIssued) {
      const savedItems = await tx.inspectionItem.findMany({
        where: { orderId: order.id },
        select: { id: true, result: true, photoId: true }
      });
      const nonAbnormalIds = savedItems
        .filter((item) => item.result !== 'abnormal')
        .map((item) => item.id);
      const referencedPhotoIds = savedItems
        .filter((item) => item.result === 'abnormal' && item.photoId)
        .map((item) => item.photoId);
      if (nonAbnormalIds.length) {
        await tx.photo.deleteMany({
          where: {
            orderId: order.id,
            pendingRef: null,
            stage: 'inspect',
            inspectionItemId: { in: nonAbnormalIds },
            ...(referencedPhotoIds.length ? { id: { notIn: referencedPhotoIds } } : {}),
            evidenceLines: { none: {} }
          }
        });
      }
    }

    await tx.repairOrder.update({
      where: { id: orderId },
      data: {
        inspectState: nextInspectState,
        ...(payload.fuelLevel !== undefined ? { fuelLevel: payload.fuelLevel } : {}),
        ...(payload.belongings !== undefined ? { belongings: payload.belongings } : {}),
        ...(payload.precheckMode ? { precheckMode: payload.precheckMode } : {}),
        ...(payload.quotePath !== undefined ? { quotePath: payload.quotePath } : {}),
        ...(payload.symptomCondition !== undefined ? { symptomCondition: payload.symptomCondition } : {}),
        ...(payload.aiAssistEnabled !== undefined ? { aiAssistEnabled: payload.aiAssistEnabled } : {}),
        ...(payload.liftDone !== undefined ? { liftDone: payload.liftDone } : {}),
        ...(payload.complete ? { precheckCompletedAt: new Date() } : {})
      }
    });

    if (payload.aiAssistEnabled !== undefined
      && (order.aiAssistEnabled !== false) !== payload.aiAssistEnabled) {
      await recordAudit(tx, {
        auth,
        orderId,
        action: 'precheck.ai_assist_toggled',
        text: payload.aiAssistEnabled ? '店员开启本单 AI 辅助预检' : '店员关闭本单 AI 辅助预检'
      });
    }

    await recordAudit(tx, {
      auth,
      orderId,
      action: `inspection.${nextInspectState}`,
      text: payload.timelineText || (payload.complete ? '预检完成，可进入报价' : ({
        doing: order.inspectState === 'skipped' ? '报价后补做检测' : '开始检测',
        done: '检测完成',
        normal: '检测完成，全车无异常',
        skipped: '未检测，直接报价',
        none: '重置检测状态'
      }[nextInspectState] || '更新预检记录'))
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = {
  orderInclude,
  loadOrder,
  listOrders,
  listTodo,
  overview,
  createOrder,
  getOrder,
  updateIntake,
  vehicleProfileData,
  updateInspection,
  normalizeItems
};
