// 售后提醒服务：回访 / 保养（交车自动生成）+ 保险 / 年检 / 质保（门店录入）。
// 口径见 docs/01_PRD/10_售后提醒与客户回访_后端.md；所有查询按 storeId 隔离，写操作一律带门店校验。

const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { normalizePlate } = require('../domain/plate');
const {
  REMINDER_TYPES,
  DEDUPE_TYPES,
  NOTE_MAX,
  TITLE_MAX,
  RESULT_NOTE_MAX,
  MILEAGE_MAX,
  toDate,
  normalizeNotifyDays,
  buildDeliveryReminders,
  reminderView,
  sortReminderViews,
  summarizeReminders,
  defaultTitle
} = require('../domain/reminder');

const OPEN_STATUSES = ['pending', 'notified'];
const FILTERS = ['open', 'all', 'done'];
// 仅用于车辆存在性/车牌查询（Reminder 表无 vehicle 外键，不能 include）。
const VEHICLE_SELECT = { id: true, plateNumber: true, brand: true, model: true };

function actorNameOf(auth) {
  return String((auth && (auth.actorName || auth.name)) || '').trim().slice(0, 40);
}

function actorIdOf(auth) {
  return String((auth && (auth.actorId || auth.employeeId || auth.userId || auth.id)) || '').slice(0, 191);
}

// 提醒接收人：必须选择同店在职员工；未指定时默认当前操作员工（老板自己）。
async function resolveRecipient(db, auth, input) {
  const selfId = actorIdOf(auth);
  const requested = String(input === undefined || input === null ? '' : input).trim().slice(0, 191);
  const targetId = requested || selfId;
  if (!targetId) return { recipientEmployeeId: '', recipientName: '' };
  if (targetId === selfId) {
    return { recipientEmployeeId: selfId, recipientName: actorNameOf(auth) };
  }
  if (!db || !db.employee || typeof db.employee.findFirst !== 'function') {
    throw badRequest('提醒接收人不存在或已停用');
  }
  const employee = await db.employee.findFirst({
    where: { id: targetId, storeId: auth.storeId, status: 'active' },
    select: { id: true, name: true }
  });
  if (!employee) throw badRequest('提醒接收人不存在或已停用');
  return {
    recipientEmployeeId: String(employee.id || targetId),
    recipientName: String(employee.name || '').trim().slice(0, 40)
  };
}

function parseDueAt(value) {
  if (value === undefined || value === null || value === '') return null;
  const date = toDate(value);
  if (!date) throw badRequest('到期时间不正确');
  return date;
}

function parseDueMileage(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MILEAGE_MAX) throw badRequest('到期里程不正确');
  return Math.round(numeric);
}

async function loadReminder(db, auth, id) {
  const reminder = await db.reminder.findFirst({
    where: { id, storeId: auth.storeId }
  });
  if (!reminder) throw notFound('提醒不存在');
  return reminder;
}

// 列表：filter=open（默认，未处理）/ all / done；可按 type、vehicleId 过滤。
async function listReminders(auth, query = {}, options = {}) {
  const db = options.db || prisma;
  const now = toDate(options.now) || new Date();
  const filter = query.filter ? String(query.filter) : 'open';
  if (!FILTERS.includes(filter)) throw badRequest('filter 只能是 open、all 或 done');
  const where = { storeId: auth.storeId };
  if (query.type) {
    if (!REMINDER_TYPES[query.type]) throw badRequest('提醒类型不正确');
    where.type = query.type;
  }
  if (query.vehicleId) where.vehicleId = String(query.vehicleId);
  if (filter === 'open') where.status = { in: OPEN_STATUSES };
  if (filter === 'done') where.status = 'done';

  // Reminder 表不建 vehicle 外键（允许只录车牌、还没建档的手录提醒），车牌用提醒自己存的 plateNumber。
  const rows = await db.reminder.findMany({
    where,
    orderBy: { dueAt: 'asc' },
    take: 200
  });
  const reminders = sortReminderViews((rows || []).map((row) => reminderView(row, now)));
  return { reminders, summary: summarizeReminders(reminders) };
}

// 新建提醒：手动录入保险 / 年检 / 质保到期日、或随时补一条回访 / 保养提醒。
// 保险 / 年检 / 质保按「同车同类型」合并到原待办，不产生重复提醒。
async function createReminder(auth, payload = {}, options = {}) {
  const db = options.db || prisma;
  const now = toDate(options.now) || new Date();
  const type = payload.type;
  if (!REMINDER_TYPES[type]) throw badRequest('提醒类型不正确');

  let orderId = String(payload.orderId || '');
  let vehicleId = String(payload.vehicleId || '');
  let plateNumber = normalizePlate(payload.plate || '');

  if (orderId) {
    const order = await db.repairOrder.findFirst({
      where: { id: orderId, storeId: auth.storeId },
      select: { id: true, vehicleId: true, plateNumber: true }
    });
    if (!order) throw notFound('工单不存在');
    if (!vehicleId) vehicleId = order.vehicleId || '';
    if (order.plateNumber) plateNumber = normalizePlate(order.plateNumber);
  }
  if (vehicleId) {
    const vehicle = await db.vehicle.findFirst({
      where: { id: vehicleId, storeId: auth.storeId },
      select: VEHICLE_SELECT
    });
    if (!vehicle) throw notFound('车辆不存在');
    if (!plateNumber) plateNumber = normalizePlate(vehicle.plateNumber || '');
  } else if (plateNumber) {
    const vehicle = await db.vehicle.findFirst({
      where: { storeId: auth.storeId, plateNumber },
      select: VEHICLE_SELECT
    });
    if (vehicle) vehicleId = vehicle.id;
  }

  const dueAt = parseDueAt(payload.dueAt);
  const dueMileage = parseDueMileage(payload.dueMileage);
  if (!dueAt && dueMileage === null) throw badRequest('请填写到期时间或到期里程');

  const note = String(payload.note || '').trim().slice(0, NOTE_MAX);
  const titleInput = String(payload.title || '').trim().slice(0, TITLE_MAX);
  const notifyBefore = normalizeNotifyDays(type, payload.notifyBefore);
  const recipient = await resolveRecipient(db, auth, payload.recipientEmployeeId);

  if (DEDUPE_TYPES.includes(type) && (vehicleId || plateNumber)) {
    const existingWhere = { storeId: auth.storeId, type, status: { in: OPEN_STATUSES } };
    if (vehicleId) existingWhere.vehicleId = vehicleId;
    else existingWhere.plateNumber = plateNumber;
    const existing = await db.reminder.findFirst({ where: existingWhere });
    if (existing) {
      const updated = await db.reminder.update({
        where: { id: existing.id },
        data: {
          vehicleId: vehicleId || existing.vehicleId || '',
          orderId: existing.orderId || (orderId || null),
          plateNumber: plateNumber || existing.plateNumber || '',
          title: titleInput || existing.title || defaultTitle(type, dueAt, ''),
          dueAt,
          dueMileage,
          notifyBefore,
          note: note || existing.note || '',
          recipientEmployeeId: recipient.recipientEmployeeId,
          recipientName: recipient.recipientName,
          updatedAt: now
        }
      });
      return reminderView({ ...updated, vehicle: existing.vehicle || null }, now);
    }
  }

  const data = {
    id: `rem_${crypto.randomUUID()}`,
    storeId: auth.storeId,
    vehicleId,
    orderId: orderId || null,
    plateNumber,
    type,
    title: titleInput || defaultTitle(type, dueAt, ''),
    dueAt,
    dueMileage,
    notifyBefore,
    status: 'pending',
    source: 'manual',
    note,
    resultNote: '',
    handledById: '',
    handledByName: '',
    recipientEmployeeId: recipient.recipientEmployeeId,
    recipientName: recipient.recipientName,
    handledAt: null,
    notifiedAt: null,
    createdAt: now,
    updatedAt: now
  };
  const created = await db.reminder.create({ data });
  return reminderView({ ...created, vehicle: null }, now);
}

// 修改未处理的提醒：改到期日 / 到期里程 / 提前天数 / 备注。
async function updateReminder(auth, id, payload = {}, options = {}) {
  const db = options.db || prisma;
  const now = toDate(options.now) || new Date();
  const existing = await loadReminder(db, auth, id);
  if (existing.status === 'done' || existing.status === 'ignored') throw conflict('已处理的提醒不能再修改');

  const data = { updatedAt: now };
  if (payload.dueAt !== undefined) data.dueAt = parseDueAt(payload.dueAt);
  if (payload.dueMileage !== undefined) data.dueMileage = parseDueMileage(payload.dueMileage);
  const nextDueAt = payload.dueAt !== undefined ? data.dueAt : existing.dueAt;
  const nextDueMileage = payload.dueMileage !== undefined ? data.dueMileage : existing.dueMileage;
  if (!nextDueAt && (nextDueMileage === null || nextDueMileage === undefined)) {
    throw badRequest('请填写到期时间或到期里程');
  }
  if (payload.notifyBefore !== undefined) data.notifyBefore = normalizeNotifyDays(existing.type, payload.notifyBefore);
  if (payload.note !== undefined) data.note = String(payload.note || '').trim().slice(0, NOTE_MAX);
  if (payload.title !== undefined) {
    const title = String(payload.title || '').trim().slice(0, TITLE_MAX);
    data.title = title || defaultTitle(existing.type, nextDueAt, '');
  }
  if (payload.recipientEmployeeId !== undefined) {
    const recipient = await resolveRecipient(db, auth, payload.recipientEmployeeId);
    data.recipientEmployeeId = recipient.recipientEmployeeId;
    data.recipientName = recipient.recipientName;
  }
  const updated = await db.reminder.update({ where: { id }, data });
  return reminderView({ ...updated, vehicle: existing.vehicle || null }, now);
}

// 标记完成并记录跟进结果（回访车主反馈、保险是否续保等）；重复完成幂等。
async function completeReminder(auth, id, payload = {}, options = {}) {
  const db = options.db || prisma;
  const now = toDate(options.now) || new Date();
  const existing = await loadReminder(db, auth, id);
  if (existing.status === 'done') return reminderView(existing, now);
  if (existing.status === 'ignored') throw conflict('提醒已忽略，不能再标记完成');
  const data = {
    status: 'done',
    handledById: actorIdOf(auth),
    handledByName: actorNameOf(auth),
    handledAt: now,
    updatedAt: now
  };
  const resultNote = String(payload.resultNote || '').trim().slice(0, RESULT_NOTE_MAX);
  if (resultNote) data.resultNote = resultNote;
  const updated = await db.reminder.update({ where: { id }, data });
  return reminderView({ ...updated, vehicle: existing.vehicle || null }, now);
}

// 忽略提醒并记录原因；已完成的不能再忽略。
async function ignoreReminder(auth, id, payload = {}, options = {}) {
  const db = options.db || prisma;
  const now = toDate(options.now) || new Date();
  const existing = await loadReminder(db, auth, id);
  if (existing.status === 'done') throw conflict('已完成的提醒不能忽略');
  if (existing.status === 'ignored') return reminderView(existing, now);
  const data = {
    status: 'ignored',
    handledById: actorIdOf(auth),
    handledByName: actorNameOf(auth),
    handledAt: now,
    updatedAt: now
  };
  const reason = String(payload.reason || '').trim().slice(0, RESULT_NOTE_MAX);
  if (reason) data.resultNote = reason;
  const updated = await db.reminder.update({ where: { id }, data });
  return reminderView({ ...updated, vehicle: existing.vehicle || null }, now);
}

// 交车时在同一事务里自动落两条提醒（回访 + 保养）；按 orderId + type 幂等，重复调用不新增。
// 诊断单只做回访，不生成保养计划。
async function createDeliveryReminders(db, order, options = {}) {
  if (!db || !db.reminder || typeof db.reminder.findFirst !== 'function' || typeof db.reminder.create !== 'function') return [];
  const deliveredAt = toDate(options.deliveredAt) || new Date();
  const list = buildDeliveryReminders({
    storeId: order.storeId,
    orderId: order.id,
    vehicleId: order.vehicleId || '',
    plateNumber: order.plateNumber || '',
    deliveredAt,
    finalMileage: options.finalMileage,
    intakeMileage: order.intakeMileage,
    diagnosisOnly: !!options.diagnosisOnly
  });
  const created = [];
  for (const item of list) {
    const existing = await db.reminder.findFirst({
      where: { orderId: order.id, storeId: order.storeId, type: item.type }
    });
    if (existing) continue;
    try {
      const row = await db.reminder.create({
        data: {
          ...item,
          resultNote: '',
          handledById: '',
          handledByName: '',
          handledAt: null,
          notifiedAt: null,
          createdAt: deliveredAt,
          updatedAt: deliveredAt
        }
      });
      created.push(row);
    } catch (error) {
      // 并发重复生成撞唯一索引时忽略，保持幂等。
      if (error && error.code === 'P2002') continue;
      throw error;
    }
  }
  return created;
}

module.exports = {
  listReminders,
  createReminder,
  updateReminder,
  completeReminder,
  ignoreReminder,
  createDeliveryReminders
};
