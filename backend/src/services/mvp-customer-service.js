'use strict';

// 极简案例小程序 · 客户管理：按车查看历次工单、保养/保险/年检/质保到期提醒。
// 复用主项目的 Vehicle / RepairOrder / Reminder 表；车主名称与电话同时落到车辆档案，历史工单保留各自快照。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, notFound } = require('../lib/http-error');
const { normalizePlate } = require('../domain/plate');
const { reminderView } = require('../domain/reminder');
const reminderService = require('./reminder-service');
const storageService = require('./storage-service');
const mvpCase = require('./mvp-case-service');
const { VEHICLE_PRECHECK_SCHEMA_VERSION } = require('../../../constants/vehicle-precheck');

const DUE_TYPES = ['maintenance', 'insurance', 'inspection', 'warranty'];
const OPEN_REMINDER_STATUSES = ['pending', 'notified'];
const MAX_LIST = 300;
const CHAT_ORDER_SOURCE_TEXT = '微信聊天识别创建工单';
const GENERATED_ORDER_SOURCE_TEXT = '案例录入生成工单';
const RECORD_IMAGE_LIMITS = { intake: 4, inspection: 9, work: 9, quote: 4, warranty: 4, chat: 9 };
const RECORD_IMAGE_TOTAL = 18;
const RECORD_TEXT_MAX = {
  symptom: 2000,
  inspection: 2500,
  repair: 3000,
  notDone: 1000,
  result: 2000,
  costNote: 1000,
  warranty: 800,
  analysis: 1200,
  process: 1200
};
const ARTICLE_MAX = {
  title: 120,
  vehicle: 240,
  serviceName: 120,
  summary: 1200,
  symptom: 2000,
  inspection: 2500,
  repair: 3000,
  result: 2000,
  costNote: 1000,
  warranty: 800
};
const ARTICLE_KEYS = Object.keys(ARTICLE_MAX);

function parseRecordValue(value) {
  let record = value;
  if (typeof record === 'string') {
    try { record = JSON.parse(record); } catch (error) { record = null; }
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  return record;
}

function normalizeRecordImages(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  let total = 0;
  Object.keys(RECORD_IMAGE_LIMITS).forEach((group) => {
    const list = Array.isArray(source[group]) ? source[group] : [];
    const limit = Math.min(RECORD_IMAGE_LIMITS[group], Math.max(0, RECORD_IMAGE_TOTAL - total));
    const seen = new Set();
    const cleaned = [];
    list.forEach((item) => {
      if (cleaned.length >= limit) return;
      const key = cleanText(item && typeof item === 'object' ? item.key : '', 500);
      if (!key || seen.has(key)) return;
      seen.add(key);
      cleaned.push({ key });
    });
    total += cleaned.length;
    if (cleaned.length) out[group] = cleaned;
  });
  return out;
}

function normalizeRecordArticle(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const article = {};
  let hasText = false;
  ARTICLE_KEYS.forEach((key) => {
    const value = cleanText(source[key], ARTICLE_MAX[key]);
    article[key] = value;
    if (value) hasText = true;
  });
  const faq = Array.isArray(source.faq)
    ? source.faq.map((item) => {
      const question = cleanText(item && item.question, 120);
      const answer = cleanText(item && item.answer, 1200);
      return question && answer ? { question, answer } : null;
    }).filter(Boolean).slice(0, 6)
    : [];
  article.faq = faq;
  if (faq.length) hasText = true;
  return hasText ? article : null;
}

function buildArticleFromRecord(record, vehicle, order) {
  const fallback = displayVehicle(vehicle) || '';
  const title = `${fallback || '车辆'}维修案例`;
  return {
    title,
    vehicle: fallback,
    serviceName: '',
    summary: cleanText(record.summary || order.ownerRequest || '', 1200),
    symptom: cleanText(record.symptom || order.ownerRequest || '', 2000),
    inspection: cleanText(record.analysis || record.inspection || '', 2500),
    repair: cleanText(record.process || record.repair || '', 3000),
    result: cleanText(record.result || '', 2000),
    costNote: cleanText(record.costNote || '', 1000),
    warranty: cleanText(record.warranty || '', 800),
    faq: []
  };
}

function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function digitsOnly(value) {
  return String(value == null ? '' : value).replace(/[^0-9]/g, '');
}

function parseMileage(value) {
  const digits = digitsOnly(value);
  if (!digits) return 0;
  const numeric = Number(digits);
  return Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2000000 ? numeric : 0;
}

function plateVariants(plate) {
  const raw = String(plate == null ? '' : plate).trim().toUpperCase();
  const normalized = normalizePlate(raw);
  const compact = normalized.replace(/[·.\s]/g, '');
  return [...new Set([normalized, compact, raw].filter(Boolean))];
}

function isPlaceholderPlate(plate) {
  const value = String(plate || '');
  return !value || value.startsWith('PENDING_') || value.includes('待登记');
}

function displayVehicle(vehicle) {
  const brand = cleanText(vehicle.brand, 40);
  const model = cleanText(vehicle.model, 80);
  const year = cleanText(vehicle.modelYear, 20);
  const parts = [];
  if (brand && !model.toLowerCase().includes(brand.toLowerCase())) parts.push(brand);
  if (model) parts.push(model);
  if (year && !model.includes(year)) parts.push(`${year}款`);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function orderWorks(order) {
  return (order.repairWorks || []).map((work) => ({
    name: work.name || '',
    qty: Number(work.qty) || 1
  })).filter((work) => work.name);
}

function orderTotalCents(order) {
  return (order.quotes || [])
    .filter((quote) => quote.status === 'confirmed')
    .reduce((sum, quote) => sum + (Number(quote.totalCents) || 0), 0);
}

function orderRecord(order) {
  const record = parseRecordValue(order && order.mvpRecord);
  if (!Object.keys(record).length) return null;
  const out = {};
  ['symptom', 'inspection', 'repair', 'notDone', 'result', 'costNote', 'warranty', 'analysis', 'process'].forEach((key) => {
    const value = cleanText(record[key], key === 'repair' ? 3000 : 2000);
    if (value) out[key] = value;
  });
  return Object.keys(out).length ? out : null;
}

function recordImagesView(raw, storeId) {
  const groups = normalizeRecordImages(raw);
  const out = { intake: [], inspection: [], work: [], quote: [], warranty: [], chat: [] };
  Object.keys(groups).forEach((group) => {
    out[group] = groups[group].map((item, index) => {
      let previewUrl = '';
      try {
        previewUrl = storageService.signDownloadUrl(item.key, storeId);
      } catch (error) {
        previewUrl = '';
      }
      return {
        id: `${group}_${index}_${item.key}`,
        key: item.key,
        previewUrl,
        localPath: ''
      };
    });
  });
  return out;
}

function vehicleRecordView(order, vehicle, stored) {
  const plateNumber = vehicle && vehicle.plateNumber ? vehicle.plateNumber : (order && order.plateNumber) || '';
  const pending = isPlaceholderPlate(plateNumber);
  return {
    id: vehicle ? vehicle.id : '',
    plate: pending ? '' : (vehicle && vehicle.plateNumber) || '',
    plateText: pending ? '待登记' : (vehicle && vehicle.plateNumber) || '',
    vin: (vehicle && vehicle.vin) || '',
    brand: (vehicle && vehicle.brand) || '',
    model: (vehicle && vehicle.model) || '',
    modelYear: (vehicle && vehicle.modelYear) || '',
    displayModel: displayVehicle(vehicle || {}),
    ownerName: (order && order.ownerName) || (vehicle && vehicle.ownerName) || '',
    ownerPhone: (order && order.ownerPhone) || (vehicle && vehicle.ownerPhone) || '',
    mileage: Number(order && order.intakeMileage) || Number(stored && stored.mileage) || 0
  };
}

function latestOwner(orders, vehicle) {
  const withOwner = (orders || []).find((order) => String(order.ownerName || '').trim() || String(order.ownerPhone || '').trim()) || {};
  return {
    ownerName: String(withOwner.ownerName || vehicle.ownerName || '').trim(),
    ownerPhone: String(withOwner.ownerPhone || vehicle.ownerPhone || '').trim()
  };
}

// 每台车只保留各到期类型最近的一条未处理提醒（Reminder 可能有多条历史记录）。
function dueMapFor(reminderRows, now) {
  const map = {};
  DUE_TYPES.forEach((type) => { map[type] = null; });
  (reminderRows || []).forEach((row) => {
    if (!DUE_TYPES.includes(row.type)) return;
    if (!OPEN_REMINDER_STATUSES.includes(String(row.status || 'pending'))) return;
    const view = reminderView(row, now);
    const current = map[row.type];
    if (!current) { map[row.type] = view; return; }
    const currentDue = current.dueAt || Number.MAX_SAFE_INTEGER;
    const nextDue = view.dueAt || Number.MAX_SAFE_INTEGER;
    if (nextDue < currentDue) map[row.type] = view;
    else if (nextDue === currentDue && (view.createdAt || 0) > (current.createdAt || 0)) map[row.type] = view;
  });
  return map;
}

function dueViewOf(reminder) {
  if (!reminder) return null;
  return {
    id: reminder.id,
    type: reminder.type,
    typeLabel: reminder.typeLabel,
    title: reminder.title,
    dueDate: reminder.dueDate,
    dueMileage: reminder.dueMileage,
    notifyBefore: reminder.notifyBefore || [],
    stage: reminder.stage,
    stageLabel: reminder.stageLabel,
    daysLeft: reminder.daysLeft,
    status: reminder.status
  };
}

function workOrderHighlight(order) {
  if (!order) return null;
  const stored = parseRecordValue(order.mvpRecord);
  const record = orderRecord(order) || {};
  return {
    orderId: order.id,
    createdAt: order.createdAt || null,
    deliveredAt: order.deliveredAt || null,
    demand: cleanText(stored.symptom || order.ownerRequest || '', 2000),
    done: cleanText(stored.repair || stored.process || '', 3000),
    notDone: cleanText(stored.notDone || '', 1000),
    warranty: cleanText(stored.warranty || '', 800)
  };
}

function buildCustomerSummary(vehicle, orders, reminderRows, now) {
  const list = orders || [];
  const owner = latestOwner(list, vehicle);
  const due = dueMapFor(reminderRows, now);
  const last = list[0] || null;
  return {
    id: vehicle.id,
    plate: isPlaceholderPlate(vehicle.plateNumber) ? '' : vehicle.plateNumber,
    vin: vehicle.vin || '',
    brand: vehicle.brand || '',
    model: vehicle.model || '',
    modelYear: vehicle.modelYear || '',
    displayModel: displayVehicle(vehicle),
    ownerName: owner.ownerName,
    ownerPhone: owner.ownerPhone,
    orderCount: list.length,
    lastVisitAt: last ? last.createdAt : null,
    lastMileage: last ? Number(last.intakeMileage) || 0 : 0,
    lastWorkOrder: workOrderHighlight(last),
    due: {
      maintenance: dueViewOf(due.maintenance),
      insurance: dueViewOf(due.insurance),
      inspection: dueViewOf(due.inspection),
      warranty: dueViewOf(due.warranty)
    }
  };
}

async function listCustomers(auth, query = {}, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const storeId = auth.storeId;
  const vehicles = await db.vehicle.findMany({
    where: { storeId },
    orderBy: [{ updatedAt: 'desc' }],
    take: MAX_LIST
  });
  const ids = vehicles.map((item) => item.id);
  if (!ids.length) return { items: [], total: 0 };
  const [orders, reminderRows] = await Promise.all([
    db.repairOrder.findMany({
      where: { storeId, vehicleId: { in: ids }, cancelledAt: null },
      orderBy: [{ createdAt: 'desc' }],
      select: { id: true, vehicleId: true, ownerName: true, ownerPhone: true, intakeMileage: true, ownerRequest: true, mvpRecord: true, createdAt: true, deliveredAt: true }
    }),
    db.reminder.findMany({
      where: { storeId, vehicleId: { in: ids }, status: { in: OPEN_REMINDER_STATUSES } },
      orderBy: [{ dueAt: 'asc' }]
    })
  ]);
  const ordersByVehicle = new Map();
  (orders || []).forEach((order) => {
    if (!ordersByVehicle.has(order.vehicleId)) ordersByVehicle.set(order.vehicleId, []);
    ordersByVehicle.get(order.vehicleId).push(order);
  });
  const remindersByVehicle = new Map();
  (reminderRows || []).forEach((row) => {
    if (!remindersByVehicle.has(row.vehicleId)) remindersByVehicle.set(row.vehicleId, []);
    remindersByVehicle.get(row.vehicleId).push(row);
  });
  let items = vehicles.map((vehicle) => buildCustomerSummary(
    vehicle,
    ordersByVehicle.get(vehicle.id) || [],
    remindersByVehicle.get(vehicle.id) || [],
    now
  ));
  const keyword = cleanText(query && query.q, 40).toLowerCase();
  if (keyword) {
    const compact = keyword.replace(/[·.\s]/g, '');
    items = items.filter((item) => {
      const haystack = [item.plate, item.vin, item.brand, item.model, item.displayModel, item.ownerName, item.ownerPhone]
        .join(' ').toLowerCase();
      return haystack.includes(keyword) || (compact && item.plate.replace(/[·.\s]/g, '').toLowerCase().includes(compact));
    });
  }
  return { items, total: items.length };
}

async function getCustomerDetail(auth, vehicleId, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const storeId = auth.storeId;
  const vehicle = await db.vehicle.findFirst({ where: { id: vehicleId, storeId } });
  if (!vehicle) throw notFound('车辆不存在');
  const [orders, reminderRows] = await Promise.all([
    db.repairOrder.findMany({
      where: { storeId, vehicleId: vehicle.id, cancelledAt: null },
      orderBy: [{ createdAt: 'desc' }],
      take: 30,
      include: {
        repairWorks: { select: { name: true, qty: true }, orderBy: { createdAt: 'asc' } },
        quotes: { where: { status: 'confirmed' }, select: { totalCents: true } }
      }
    }),
    db.reminder.findMany({
      where: { storeId, vehicleId: vehicle.id, status: { in: OPEN_REMINDER_STATUSES } },
      orderBy: [{ dueAt: 'asc' }]
    })
  ]);
  const summary = buildCustomerSummary(vehicle, orders, reminderRows, now);
  const orderViews = (orders || []).map((order) => {
    const stored = parseRecordValue(order.mvpRecord);
    return {
      id: order.id,
      plate: isPlaceholderPlate(order.plateNumber) ? '' : order.plateNumber,
      createdAt: order.createdAt,
      deliveredAt: order.deliveredAt || null,
      status: order.deliveredAt ? 'delivered' : 'open',
      statusLabel: order.deliveredAt ? '已交车' : '进行中',
      mileage: Number(order.intakeMileage) || 0,
      demand: order.ownerRequest || '',
      works: orderWorks(order),
      totalCents: orderTotalCents(order),
      record: orderRecord(order),
      images: recordImagesView(stored.images, storeId)
    };
  });
  return {
    vehicle: summary,
    lastWorkOrder: summary.lastWorkOrder,
    due: summary.due,
    summary: {
      orderCount: summary.orderCount,
      lastVisitAt: summary.lastVisitAt,
      lastMileage: summary.lastMileage,
      totalCents: orderViews.reduce((sum, order) => sum + order.totalCents, 0)
    },
    orders: orderViews
  };
}

// 扫车牌/VIN 或聊天识别带出车辆时只读查询：命中就返回上次工单重点和车辆档案，不主动建档。
async function lookupCustomerVehicle(auth, query = {}, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const storeId = auth.storeId;
  const plate = normalizePlate(cleanText(query.plate, 20));
  const vin = cleanText(query.vin, 17).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
  if (!plate && !vin) return { found: false };
  const vehicle = await findVehicleForScan(db, storeId, {
    plate: isPlaceholderPlate(plate) ? '' : plate,
    vin
  });
  if (!vehicle) return { found: false };
  const [orders, reminderRows] = await Promise.all([
    db.repairOrder.findMany({
      where: { storeId, vehicleId: vehicle.id, cancelledAt: null },
      orderBy: [{ createdAt: 'desc' }],
      take: 30
    }),
    db.reminder.findMany({
      where: { storeId, vehicleId: vehicle.id, status: { in: OPEN_REMINDER_STATUSES } },
      orderBy: [{ dueAt: 'asc' }]
    })
  ]);
  const summary = buildCustomerSummary(vehicle, orders, reminderRows, now);
  return { found: true, vehicleId: vehicle.id, customer: summary };
}

async function findVehicleForScan(db, storeId, { plate, vin }) {
  if (plate) {
    const variants = plateVariants(plate);
    const byPlate = await db.vehicle.findFirst({ where: { storeId, plateNumber: { in: variants } }, orderBy: { updatedAt: 'desc' } });
    if (byPlate) return byPlate;
  }
  if (vin) {
    const byVin = await db.vehicle.findFirst({ where: { storeId, vin }, orderBy: { updatedAt: 'desc' } });
    if (byVin) return byVin;
  }
  return null;
}

// 扫行驶证/车牌 OCR 后：已有车辆直接带出档案；没有则建档，下次再扫自动带出历史与到期日。
async function scanVehicle(auth, payload = {}, options = {}) {
  const db = options.db || prisma;
  const storeId = auth.storeId;
  const plate = normalizePlate(payload.plate || '');
  const vin = cleanText(payload.vin, 17).toUpperCase();
  const ownerName = cleanText(payload.ownerName, 40);
  const ownerPhone = cleanText(payload.ownerPhone, 30);
  if (isPlaceholderPlate(plate)) throw badRequest('未识别到车牌号，请拍清晰一点或手动填写', 'PLATE_REQUIRED');
  const existing = await findVehicleForScan(db, storeId, { plate, vin });
  if (existing) {
    const data = {};
    if (!existing.ownerName && ownerName) data.ownerName = ownerName;
    if (!existing.ownerPhone && ownerPhone) data.ownerPhone = ownerPhone;
    if (!existing.vin && vin) data.vin = vin;
    if (Object.keys(data).length) await db.vehicle.update({ where: { id: existing.id }, data });
    return { vehicleId: existing.id, existed: true };
  }
  const created = await db.vehicle.create({
    data: {
      storeId,
      plateNumber: plate,
      vin,
      brand: cleanText(payload.brand, 40),
      model: cleanText(payload.model, 80),
      modelYear: cleanText(payload.modelYear, 20),
      ownerName,
      ownerPhone
    }
  });
  return { vehicleId: created.id, existed: false };
}

function cleanChatFields(input = {}) {
  return {
    plate: normalizePlate(cleanText(input.plate, 20)),
    vin: cleanText(input.vin, 17).toUpperCase(),
    brand: cleanText(input.brand, 40),
    model: cleanText(input.model, 80),
    modelYear: cleanText(input.modelYear, 20),
    vehicle: cleanText(input.vehicle, 200),
    mileage: parseMileage(input.mileage),
    ownerName: cleanText(input.ownerName, 40),
    ownerPhone: cleanText(input.ownerPhone, 30),
    symptom: cleanText(input.symptom, 1200),
    inspection: cleanText(input.inspection, 1200),
    repair: cleanText(input.repair, 1200),
    notDone: cleanText(input.notDone, 1000),
    result: cleanText(input.result, 1200),
    costNote: cleanText(input.costNote, 1000),
    warranty: cleanText(input.warranty, 800),
    maintenanceDueAt: cleanText(input.maintenanceDueAt, 20),
    insuranceDueAt: cleanText(input.insuranceDueAt, 20),
    inspectionDueAt: cleanText(input.inspectionDueAt, 20)
  };
}

function prefillFromChat(fields) {
  const vehicleText = fields.vehicle
    || [fields.brand, fields.model, fields.modelYear ? `${fields.modelYear}款` : ''].filter(Boolean).join(' ');
  return {
    vin: fields.vin || '',
    vehicle: vehicleText,
    mileage: fields.mileage ? String(fields.mileage) : '',
    vehicleDetails: {
      brand: fields.brand || '',
      series: '',
      model: fields.model || '',
      modelYear: fields.modelYear || '',
      engineModel: '',
      displacement: '',
      gearbox: '',
      chassisCode: '',
      fuelType: ''
    },
    answers: {
      symptom: fields.symptom || '',
      inspection: fields.inspection || '',
      repair: fields.repair || '',
      notDone: fields.notDone || '',
      result: fields.result || '',
      costNote: fields.costNote || '',
      warranty: fields.warranty || ''
    }
  };
}

// 聊天识别确认后：建立/复用车辆档案并生成一张维修工单，同时返回写案例表单预填数据。
async function createChatWorkOrder(auth, rawFields, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const fields = cleanChatFields(rawFields);
  const orderId = `o_${crypto.randomUUID()}`;
  const storeId = auth.storeId;
  if (!storeId) throw badRequest('缺少门店信息');
  if (!fields.plate && !fields.vin && !fields.vehicle && !fields.brand && !fields.model) {
    throw badRequest('未识别到车辆信息，请补充车型或车牌后再生成工单', 'VEHICLE_REQUIRED');
  }
  const run = async (tx) => {
    let vehicle = await findVehicleForScan(tx, storeId, { plate: fields.plate, vin: fields.vin });
    if (vehicle) {
      const data = {};
      if (!vehicle.ownerName && fields.ownerName) data.ownerName = fields.ownerName;
      if (!vehicle.ownerPhone && fields.ownerPhone) data.ownerPhone = fields.ownerPhone;
      if (!vehicle.vin && fields.vin) data.vin = fields.vin;
      if (!vehicle.brand && fields.brand) data.brand = fields.brand;
      if (!vehicle.model && fields.model) data.model = fields.model;
      if (!vehicle.modelYear && fields.modelYear) data.modelYear = fields.modelYear;
      if (Object.keys(data).length) {
        vehicle = await tx.vehicle.update({ where: { id: vehicle.id }, data });
      }
    } else {
      const hasPlate = !isPlaceholderPlate(fields.plate);
      vehicle = await tx.vehicle.create({
        data: {
          storeId,
          plateNumber: hasPlate ? fields.plate : `PENDING_${orderId}`,
          vin: fields.vin,
          brand: fields.brand,
          model: fields.model || (fields.vehicle && !hasPlate ? fields.vehicle : ''),
          modelYear: fields.modelYear,
          ownerName: fields.ownerName,
          ownerPhone: fields.ownerPhone
        }
      });
    }
    const plateNumber = isPlaceholderPlate(fields.plate) ? '待登记' : fields.plate;
    const demand = fields.symptom || fields.repair || fields.vehicle || '微信聊天识别的维修工单';
    const record = {
      version: 1,
      source: 'chat',
      vehicleText: fields.vehicle || [fields.brand, fields.model, fields.modelYear ? `${fields.modelYear}款` : ''].filter(Boolean).join(' '),
      mileage: fields.mileage,
      symptom: fields.symptom,
      inspection: fields.inspection,
      repair: fields.repair,
      notDone: fields.notDone,
      result: fields.result,
      costNote: fields.costNote,
      warranty: fields.warranty,
      vin: fields.vin,
      images: {}
    };
    const order = await tx.repairOrder.create({
      data: {
        id: orderId,
        storeId,
        vehicleId: vehicle.id,
        plateNumber,
        ownerName: fields.ownerName,
        ownerPhone: fields.ownerPhone,
        intakeMileage: fields.mileage,
        ownerRequest: demand,
        mvpRecord: record,
        precheckSchemaVersion: VEHICLE_PRECHECK_SCHEMA_VERSION,
        createdById: auth.employeeId
      }
    });
    if (tx.auditTrail && typeof tx.auditTrail.create === 'function') {
      await tx.auditTrail.create({
        data: {
          storeId,
          orderId: order.id,
          actorId: String(auth.employeeId || '') || null,
          actorName: cleanText(auth.actorName || auth.name || '员工', 40),
          action: 'order.created',
          text: CHAT_ORDER_SOURCE_TEXT,
          createdAt: now
        }
      });
    }
    return { order, vehicle };
  };
  const created = db.$transaction && typeof db.$transaction === 'function'
    ? await db.$transaction(run)
    : await run(db);
  return {
    orderId: created.order.id,
    vehicleId: created.vehicle.id,
    plate: isPlaceholderPlate(created.vehicle.plateNumber) ? '' : created.vehicle.plateNumber,
    prefill: prefillFromChat(fields)
  };
}

function cleanDueDate(value) {
  const text = cleanText(value, 20);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return text;
}

function generatedRecordText(primary, fallback, max) {
  return cleanText(primary || fallback || '', max);
}

async function upsertGeneratedWorkOrderReminders(auth, vehicleId, plateNumber, dueDates, options = {}) {
  const db = options.db || prisma;
  const created = [];
  const reminderPlate = isPlaceholderPlate(plateNumber) ? '待登记' : plateNumber;
  const entries = [
    ['maintenance', dueDates.maintenance],
    ['insurance', dueDates.insurance],
    ['inspection', dueDates.inspection]
  ].filter(([, dueAt]) => dueAt);
  for (const [type, dueAt] of entries) {
    try {
      let existing = null;
      if (db && db.reminder && typeof db.reminder.findFirst === 'function') {
        existing = await db.reminder.findFirst({
          where: { storeId: auth.storeId, vehicleId, type, status: { in: OPEN_REMINDER_STATUSES } },
          orderBy: { dueAt: 'asc' }
        });
      }
      const reminder = existing
        ? await reminderService.updateReminder(auth, existing.id, { dueAt }, { db, now: options.now })
        : await reminderService.createReminder(auth, {
          type,
          vehicleId,
          plate: reminderPlate,
          dueAt,
          title: '',
          note: '案例录入提取'
        }, { db, now: options.now });
      created.push({ id: reminder.id, type, dueDate: reminder.dueDate });
    } catch (error) {
      // 到期提醒失败不影响工单记录保存。
      console.warn('[mvp-customer] reminder skipped', type, error && error.code);
    }
  }
  return created;
}

// 首屏点“生成”时调用：同一份录入既生成案例文稿，也自动保存为一条可归属车辆的工单记录。
// 没有车牌/VIN 时创建待登记车辆；重复生成带 orderId 时更新原工单，不新增重复记录。
async function saveGeneratedWorkOrder(auth, input = {}, article = {}, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const storeId = auth && auth.storeId;
  if (!storeId || !auth.employeeId) throw badRequest('缺少门店或员工信息');
  const meta = (input && input.workOrder) || {};
  const answers = (input && input.answers) || {};
  const details = (input && input.vehicleDetails) || {};
  const source = cleanText(meta.source, 20) || 'manual';
  const plate = normalizePlate(cleanText(meta.plate, 20));
  const vin = cleanText(meta.vin || input.vin, 17).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
  const vehicleText = cleanText(input.vehicle || meta.vehicle || article.vehicle, 240);
  const brand = cleanText(meta.brand || details.brand, 40);
  const model = cleanText(meta.model || details.model, 80);
  const modelYear = cleanText(meta.modelYear || details.modelYear, 20);
  const ownerName = cleanText(meta.ownerName, 40);
  const ownerPhone = cleanText(meta.ownerPhone, 30);
  const mileage = parseMileage(input.mileage != null && input.mileage !== '' ? input.mileage : meta.mileage);
  const templateRecord = options && options.record && typeof options.record === 'object' ? options.record : {};
  const record = {
    version: 2,
    source,
    vehicleText,
    mileage,
    symptom: generatedRecordText(templateRecord.symptom || answers.symptom, article.symptom, 2000),
    inspection: generatedRecordText(templateRecord.inspection || answers.inspection, article.inspection, 2500),
    repair: generatedRecordText(templateRecord.repair || answers.repair, article.repair, 3000),
    notDone: cleanText(templateRecord.notDone || answers.notDone || '', 1000),
    result: generatedRecordText(templateRecord.result || answers.result, article.result, 1200),
    costNote: generatedRecordText(templateRecord.costNote || answers.costNote, article.costNote, 1000),
    warranty: generatedRecordText(templateRecord.warranty || answers.warranty, article.warranty, 800),
    analysis: cleanText(answers.analysis, 1200),
    process: cleanText(answers.process, 1200),
    summary: cleanText(article.summary || article.title, 300),
    vin,
    article: normalizeRecordArticle(article),
    images: normalizeRecordImages(input && input.images)
  };
  const demand = record.symptom || record.repair || cleanText(answers.analysis || answers.process, 300) || vehicleText || '案例录入的维修工单';
  const dueDates = {
    maintenance: cleanDueDate(meta.maintenanceDueAt),
    insurance: cleanDueDate(meta.insuranceDueAt),
    inspection: cleanDueDate(meta.inspectionDueAt)
  };
  const requestedOrderId = cleanText(meta.orderId, 80);

  const run = async (tx) => {
    let existingOrder = null;
    if (requestedOrderId && tx.repairOrder && typeof tx.repairOrder.findFirst === 'function') {
      existingOrder = await tx.repairOrder.findFirst({ where: { id: requestedOrderId, storeId } });
    }
    let vehicle = null;
    let reassignVehicle = false;
    if (existingOrder && tx.vehicle && typeof tx.vehicle.findFirst === 'function') {
      vehicle = await tx.vehicle.findFirst({ where: { id: existingOrder.vehicleId, storeId } });
      if (vehicle && isPlaceholderPlate(vehicle.plateNumber) && (plate || vin)) {
        const matched = await findVehicleForScan(tx, storeId, { plate, vin });
        if (matched && matched.id !== vehicle.id) {
          vehicle = matched;
          reassignVehicle = true;
        }
      }
    }
    if (!vehicle) {
      vehicle = await findVehicleForScan(tx, storeId, { plate, vin });
    }
    if (vehicle) {
      const data = {};
      if (!vehicle.ownerName && ownerName) data.ownerName = ownerName;
      if (!vehicle.ownerPhone && ownerPhone) data.ownerPhone = ownerPhone;
      if (!vehicle.vin && vin) data.vin = vin;
      if (!vehicle.brand && brand) data.brand = brand;
      if (!vehicle.model && (model || vehicleText)) data.model = model || vehicleText;
      if (!vehicle.modelYear && modelYear) data.modelYear = modelYear;
      if (isPlaceholderPlate(vehicle.plateNumber) && !isPlaceholderPlate(plate)) data.plateNumber = plate;
      if (Object.keys(data).length) {
        vehicle = await tx.vehicle.update({ where: { id: vehicle.id }, data });
      }
    } else {
      const pendingOrderId = crypto.randomUUID();
      vehicle = await tx.vehicle.create({
        data: {
          storeId,
          plateNumber: isPlaceholderPlate(plate) ? `PENDING_${pendingOrderId}` : plate,
          vin,
          brand,
          model: model || vehicleText,
          modelYear,
          ownerName,
          ownerPhone
        }
      });
    }

    const orderPlate = isPlaceholderPlate(vehicle.plateNumber) ? '待登记' : vehicle.plateNumber;
    let order;
    let created = false;
    if (existingOrder) {
      const patch = {
        ownerRequest: demand,
        mvpRecord: record
      };
      if (reassignVehicle) patch.vehicleId = vehicle.id;
      if (orderPlate) patch.plateNumber = orderPlate;
      if (mileage) patch.intakeMileage = mileage;
      if (ownerName) patch.ownerName = ownerName;
      if (ownerPhone) patch.ownerPhone = ownerPhone;
      order = await tx.repairOrder.update({ where: { id: existingOrder.id }, data: patch });
    } else {
      const orderId = `o_${crypto.randomUUID()}`;
      order = await tx.repairOrder.create({
        data: {
          id: orderId,
          storeId,
          vehicleId: vehicle.id,
          plateNumber: orderPlate,
          ownerName: ownerName || vehicle.ownerName || '',
          ownerPhone: ownerPhone || vehicle.ownerPhone || '',
          intakeMileage: mileage,
          ownerRequest: demand,
          mvpRecord: record,
          precheckSchemaVersion: VEHICLE_PRECHECK_SCHEMA_VERSION,
          createdById: auth.employeeId
        }
      });
      created = true;
      if (tx.auditTrail && typeof tx.auditTrail.create === 'function') {
        await tx.auditTrail.create({
          data: {
            storeId,
            orderId: order.id,
            actorId: String(auth.employeeId || '') || null,
            actorName: cleanText(auth.actorName || auth.name || '员工', 40),
            action: 'order.created',
            text: GENERATED_ORDER_SOURCE_TEXT,
            createdAt: now
          }
        });
      }
    }
    return { order, vehicle, created };
  };
  const saved = db.$transaction && typeof db.$transaction === 'function'
    ? await db.$transaction(run)
    : await run(db);
  const reminders = await upsertGeneratedWorkOrderReminders(auth, saved.vehicle.id, saved.vehicle.plateNumber, dueDates, { db, now });
  const pending = isPlaceholderPlate(saved.vehicle.plateNumber);
  return {
    orderId: saved.order.id,
    vehicleId: saved.vehicle.id,
    created: saved.created,
    pending,
    plate: pending ? '' : saved.vehicle.plateNumber,
    plateText: pending ? '待登记' : saved.vehicle.plateNumber,
    createdAt: saved.order.createdAt || now,
    reminders
  };
}

async function getWorkOrderRecord(auth, orderId, options = {}) {
  const db = options.db || prisma;
  const storeId = auth && auth.storeId;
  if (!storeId) throw badRequest('缺少门店信息');
  const order = await db.repairOrder.findFirst({ where: { id: orderId, storeId } });
  if (!order) throw notFound('工单不存在');
  const vehicle = await db.vehicle.findFirst({ where: { id: order.vehicleId, storeId } });
  if (!vehicle) throw notFound('车辆不存在');
  const stored = parseRecordValue(order.mvpRecord);
  const record = {
    symptom: cleanText(stored.symptom || order.ownerRequest || '', 2000),
    inspection: cleanText(stored.inspection || '', 2500),
    repair: cleanText(stored.repair || '', 3000),
    notDone: cleanText(stored.notDone || '', 1000),
    result: cleanText(stored.result || '', 2000),
    costNote: cleanText(stored.costNote || '', 1000),
    warranty: cleanText(stored.warranty || '', 800),
    analysis: cleanText(stored.analysis || '', 1200),
    process: cleanText(stored.process || '', 1200)
  };
  const article = normalizeRecordArticle(stored.article) || buildArticleFromRecord(stored, vehicle, order);
  const vehicleView = vehicleRecordView(order, vehicle, stored);
  const diagnosis = mvpCase.diagnosisFor(article);
  const geo = mvpCase.geoDiagnosisFor(article, {});
  return {
    orderId: order.id,
    vehicleId: vehicle.id,
    createdAt: order.createdAt || null,
    pending: isPlaceholderPlate(vehicle.plateNumber),
    plateText: isPlaceholderPlate(vehicle.plateNumber) ? '待登记' : vehicle.plateNumber,
    vehicle: vehicleView,
    record,
    article,
    images: recordImagesView(stored.images, storeId),
    diagnosis,
    geo
  };
}

// 结果页编辑后保存：案例文稿、工单文字、车辆信息和图片都存回同一张工单的 mvpRecord，刷新后仍可继续编辑。
async function updateGeneratedWorkOrder(auth, orderId, input = {}, options = {}) {
  const db = options.db || prisma;
  const now = options.now || new Date();
  const storeId = auth && auth.storeId;
  if (!storeId || !auth.employeeId) throw badRequest('缺少门店或员工信息');
  const order = await db.repairOrder.findFirst({ where: { id: orderId, storeId } });
  if (!order) throw notFound('工单不存在');
  let vehicle = await db.vehicle.findFirst({ where: { id: order.vehicleId, storeId } });
  if (!vehicle) throw notFound('车辆不存在');

  const hasMeta = input.workOrder !== undefined && input.workOrder !== null;
  const meta = hasMeta ? input.workOrder : {};
  const newPlate = normalizePlate(cleanText(meta.plate, 20));
  const newVin = cleanText(meta.vin, 20).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
  const nextBrand = cleanText(meta.brand, 40);
  const nextModel = cleanText(meta.model, 80);
  const nextYear = cleanText(meta.modelYear, 20);
  const nextOwnerName = cleanText(meta.ownerName, 40);
  const nextOwnerPhone = cleanText(meta.ownerPhone, 30);

  let targetVehicle = vehicle;
  let reassignVehicle = false;
  if (hasMeta && isPlaceholderPlate(vehicle.plateNumber) && (newPlate || newVin)) {
    const matched = await findVehicleForScan(db, storeId, { plate: newPlate, vin: newVin });
    if (matched && matched.id !== vehicle.id) {
      targetVehicle = matched;
      reassignVehicle = true;
    }
  } else if (hasMeta && newPlate && newPlate !== normalizePlate(vehicle.plateNumber || '')) {
    const variants = plateVariants(newPlate);
    const matched = await db.vehicle.findFirst({ where: { storeId, plateNumber: { in: variants } } });
    if (matched && matched.id !== vehicle.id) throw badRequest('该车牌已登记其他车辆档案');
  }

  const existingStored = parseRecordValue(order.mvpRecord);
  const record = Object.assign({}, existingStored);
  const recordPatch = input.record && typeof input.record === 'object' ? input.record : null;
  if (recordPatch) {
    Object.keys(RECORD_TEXT_MAX).forEach((key) => {
      if (recordPatch[key] !== undefined) record[key] = cleanText(recordPatch[key], RECORD_TEXT_MAX[key]);
    });
  }
  if (input.article !== undefined) {
    const article = normalizeRecordArticle(input.article);
    if (article) record.article = article;
  }
  if (input.images !== undefined) record.images = normalizeRecordImages(input.images);
  record.version = 2;
  record.updatedAt = now.toISOString();

  const run = async (tx) => {
    let savedVehicle = targetVehicle;
    if (hasMeta) {
      const data = {};
      if (reassignVehicle) {
        if (!savedVehicle.vin && newVin) data.vin = newVin;
        if (!savedVehicle.brand && nextBrand) data.brand = nextBrand;
        if (!savedVehicle.model && nextModel) data.model = nextModel;
        if (!savedVehicle.modelYear && nextYear) data.modelYear = nextYear;
        if (!savedVehicle.ownerName && nextOwnerName) data.ownerName = nextOwnerName;
        if (!savedVehicle.ownerPhone && nextOwnerPhone) data.ownerPhone = nextOwnerPhone;
      } else {
        if (newPlate) data.plateNumber = newPlate;
        if (newVin) data.vin = newVin;
        if (nextBrand) data.brand = nextBrand;
        if (nextModel) data.model = nextModel;
        if (nextYear) data.modelYear = nextYear;
        if (nextOwnerName) data.ownerName = nextOwnerName;
        if (nextOwnerPhone) data.ownerPhone = nextOwnerPhone;
      }
      if (Object.keys(data).length) {
        savedVehicle = await tx.vehicle.update({ where: { id: savedVehicle.id }, data });
      }
    }

    if (meta.mileage !== undefined && meta.mileage !== null && meta.mileage !== '') {
      record.mileage = parseMileage(meta.mileage);
    }
    record.vin = savedVehicle.vin || record.vin || '';
    const orderPatch = {
      mvpRecord: record,
      plateNumber: isPlaceholderPlate(savedVehicle.plateNumber) ? '待登记' : savedVehicle.plateNumber
    };
    if (reassignVehicle) orderPatch.vehicleId = savedVehicle.id;
    if (hasMeta) {
      const ownerName = nextOwnerName || savedVehicle.ownerName || order.ownerName || '';
      const ownerPhone = nextOwnerPhone || savedVehicle.ownerPhone || order.ownerPhone || '';
      orderPatch.ownerName = ownerName;
      orderPatch.ownerPhone = ownerPhone;
      if (meta.mileage !== undefined && meta.mileage !== null && meta.mileage !== '') {
        orderPatch.intakeMileage = parseMileage(meta.mileage);
      }
    }
    const symptom = cleanText(record.symptom || order.ownerRequest || '', 300);
    if (symptom) orderPatch.ownerRequest = symptom;
    await tx.repairOrder.update({ where: { id: order.id }, data: orderPatch });
  };
  const transaction = db.$transaction && typeof db.$transaction === 'function'
    ? await db.$transaction(run)
    : await run(db);
  void transaction;
  return getWorkOrderRecord(auth, orderId, { db });
}

module.exports = {
  DUE_TYPES,
  cleanChatFields,
  prefillFromChat,
  displayVehicle,
  buildCustomerSummary,
  dueMapFor,
  dueViewOf,
  listCustomers,
  getCustomerDetail,
  saveGeneratedWorkOrder,
  getWorkOrderRecord,
  updateGeneratedWorkOrder,
  scanVehicle,
  createChatWorkOrder,
  findVehicleForScan,
  lookupCustomerVehicle,
  plateVariants,
  parseMileage
};
