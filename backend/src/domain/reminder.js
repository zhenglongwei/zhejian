// 售后提醒口径（纯函数）：交车自动生成的「回访 / 保养」，门店手录的「保险 / 年检 / 质保」。
// 规则来源：docs/01_PRD/10_售后提醒与客户回访_后端.md；对应 01 号 PRD §4.8 ⑦ 回访、§10.16 Reminder。

const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;

// 交车后 N 天提醒回访。
const FOLLOWUP_DAYS = 3;
// 保养提醒默认口径：交车里程 + 5000 km 或 交车日 + 6 个月，以先到为准；门店可改。
const MAINTENANCE_INTERVAL_KM = 5000;
const MAINTENANCE_INTERVAL_MONTHS = 6;
const MILEAGE_MAX = 2000000;
const NOTE_MAX = 500;
const TITLE_MAX = 60;
const RESULT_NOTE_MAX = 500;

const REMINDER_TYPES = Object.freeze({
  followup: { key: 'followup', label: '回访', defaultNotifyDays: [0], rank: 1 },
  maintenance: { key: 'maintenance', label: '保养提醒', defaultNotifyDays: [7], rank: 2 },
  insurance: { key: 'insurance', label: '保险提醒', defaultNotifyDays: [30, 15, 7], rank: 3 },
  inspection: { key: 'inspection', label: '年检提醒', defaultNotifyDays: [30, 15, 7], rank: 4 },
  warranty: { key: 'warranty', label: '质保提醒', defaultNotifyDays: [15], rank: 5 }
});

const REMINDER_TYPE_KEYS = Object.freeze(Object.keys(REMINDER_TYPES));
const REMINDER_STATUSES = Object.freeze(['pending', 'notified', 'done', 'ignored']);

const STAGE_LABELS = Object.freeze({
  overdue: '已过期',
  due: '待跟进',
  notified: '已提醒',
  upcoming: '未到期',
  done: '已完成',
  ignored: '已忽略'
});

// 手工录入的到期类提醒按车 + 类型去重：同一台车同一类到期日只保留一条待办。
const DEDUPE_TYPES = Object.freeze(['insurance', 'inspection', 'warranty']);

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

function addMonths(date, months) {
  const next = new Date(date.getTime());
  const day = next.getDate();
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(day, lastDay));
  return next;
}

function pad2(value) {
  return value < 10 ? `0${value}` : `${value}`;
}

function formatDate(value) {
  const date = toDate(value);
  if (!date) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function millis(value) {
  const date = toDate(value);
  return date ? date.getTime() : 0;
}

function typeMeta(type) {
  return REMINDER_TYPES[type] || null;
}

function typeLabel(type) {
  const meta = typeMeta(type);
  return meta ? meta.label : '';
}

function normalizeNotifyDays(type, input) {
  const meta = typeMeta(type);
  const fallback = meta ? meta.defaultNotifyDays : [0];
  if (input === undefined || input === null) return fallback.slice();
  const list = Array.isArray(input) ? input : [input];
  const cleaned = [...new Set(list.map((item) => Number(item)))]
    .filter((item) => Number.isInteger(item) && item >= 0 && item <= 365)
    .sort((a, b) => b - a);
  return cleaned.length ? cleaned : fallback.slice();
}

// 交车时自动生成的两条提醒：回访 + 保养（诊断单只做回访，不出保养计划）。
function buildDeliveryReminders(input = {}) {
  const deliveredAt = toDate(input.deliveredAt) || new Date();
  const storeId = String(input.storeId || '');
  const orderId = String(input.orderId || '');
  if (!storeId || !orderId) return [];
  const base = {
    storeId,
    orderId,
    vehicleId: String(input.vehicleId || ''),
    plateNumber: String(input.plateNumber || ''),
    status: 'pending',
    source: 'delivery'
  };
  const list = [{
    ...base,
    id: `rem_${crypto.randomUUID()}`,
    type: 'followup',
    title: '交车回访',
    dueAt: addDays(deliveredAt, FOLLOWUP_DAYS),
    dueMileage: null,
    notifyBefore: normalizeNotifyDays('followup'),
    note: '交车后 3 天回访，记录车主用车反馈和有没有收尾事项。'
  }];
  if (!input.diagnosisOnly) {
    const baseMileage = Number(input.finalMileage || input.intakeMileage || 0);
    const validMileage = Number.isFinite(baseMileage) && baseMileage > 0 && baseMileage <= MILEAGE_MAX;
    list.push({
      ...base,
      id: `rem_${crypto.randomUUID()}`,
      type: 'maintenance',
      title: '下次保养',
      dueAt: addMonths(deliveredAt, MAINTENANCE_INTERVAL_MONTHS),
      dueMileage: validMileage ? Math.round(baseMileage) + MAINTENANCE_INTERVAL_KM : null,
      notifyBefore: normalizeNotifyDays('maintenance'),
      note: `按 5000 km 或 6 个月先到为准：${validMileage ? `约到 ${Math.round(baseMileage) + MAINTENANCE_INTERVAL_KM} km 时` : '按里程'}或 ${formatDate(addMonths(deliveredAt, MAINTENANCE_INTERVAL_MONTHS))} 前提醒车主保养，可按实际油品和车型改。`
    });
  }
  return list;
}

// 展示阶段：只按时间实时算，不落库。
function reminderStage(reminder, now) {
  const status = String(reminder && reminder.status || 'pending');
  if (status === 'done') return 'done';
  if (status === 'ignored') return 'ignored';
  if (status === 'notified') return 'notified';
  const dueAt = toDate(reminder && reminder.dueAt);
  if (!dueAt) return 'upcoming';
  const nowDate = toDate(now) || new Date();
  const daysLeft = Math.ceil((dueAt.getTime() - nowDate.getTime()) / DAY_MS);
  if (daysLeft < 0) return 'overdue';
  const notifyDays = normalizeNotifyDays(reminder && reminder.type, reminder && reminder.notifyBefore);
  const maxLead = Math.max(...notifyDays, 0);
  if (daysLeft <= maxLead) return 'due';
  return 'upcoming';
}

function daysLeftOf(reminder, now) {
  const dueAt = toDate(reminder && reminder.dueAt);
  if (!dueAt) return null;
  const nowDate = toDate(now) || new Date();
  return Math.ceil((dueAt.getTime() - nowDate.getTime()) / DAY_MS);
}

function reminderView(reminder, now) {
  const nowDate = toDate(now) || new Date();
  const stage = reminderStage(reminder, nowDate);
  const vehicle = reminder && reminder.vehicle;
  const plateNumber = String(reminder && (reminder.plateNumber || (vehicle && vehicle.plateNumber)) || '');
  return {
    id: reminder.id,
    type: reminder.type,
    typeLabel: typeLabel(reminder.type),
    title: reminder.title || typeLabel(reminder.type),
    plate: plateNumber.startsWith('PENDING_') ? '' : plateNumber,
    vehicleId: reminder.vehicleId || (vehicle && vehicle.id) || '',
    orderId: reminder.orderId || '',
    vehicle: vehicle ? {
      id: vehicle.id,
      plate: String(vehicle.plateNumber || '').startsWith('PENDING_') ? '' : vehicle.plateNumber || '',
      brand: vehicle.brand || '',
      model: vehicle.model || ''
    } : null,
    dueAt: millis(reminder.dueAt),
    dueDate: formatDate(reminder.dueAt),
    dueMileage: reminder.dueMileage === null || reminder.dueMileage === undefined ? null : reminder.dueMileage,
    notifyBefore: normalizeNotifyDays(reminder.type, reminder.notifyBefore),
    status: reminder.status || 'pending',
    stage,
    stageLabel: STAGE_LABELS[stage] || '',
    needsAction: stage === 'due' || stage === 'overdue',
    daysLeft: daysLeftOf(reminder, nowDate),
    note: reminder.note || '',
    resultNote: reminder.resultNote || '',
    source: reminder.source || 'manual',
    recipientEmployeeId: reminder.recipientEmployeeId || '',
    recipientName: reminder.recipientName || '',
    handledByName: reminder.handledByName || '',
    handledAt: millis(reminder.handledAt),
    createdAt: millis(reminder.createdAt),
    updatedAt: millis(reminder.updatedAt)
  };
}

const STAGE_RANK = Object.freeze({ overdue: 0, due: 1, notified: 2, upcoming: 3, done: 4, ignored: 5 });

function sortReminderViews(views) {
  return views.slice().sort((a, b) => {
    const rankDiff = (STAGE_RANK[a.stage] ?? 9) - (STAGE_RANK[b.stage] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    const aDue = a.dueAt || Number.MAX_SAFE_INTEGER;
    const bDue = b.dueAt || Number.MAX_SAFE_INTEGER;
    if (aDue !== bDue) return aDue - bDue;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}

function summarizeReminders(views) {
  const summary = { total: views.length, overdue: 0, due: 0, notified: 0, upcoming: 0, done: 0, ignored: 0, needsAction: 0 };
  views.forEach((view) => {
    if (summary[view.stage] !== undefined) summary[view.stage] += 1;
    if (view.needsAction) summary.needsAction += 1;
  });
  return summary;
}

// 门店手录提醒时给一句默认标题（如「保险到期」「下次保养」）。
function defaultTitle(type, dueAt, vehicleLabel) {
  const label = typeLabel(type) || '提醒';
  const dateText = formatDate(dueAt);
  if (type === 'maintenance') return '下次保养';
  const short = label.replace(/提醒$/, '');
  const prefix = vehicleLabel ? `${vehicleLabel} ` : '';
  return `${prefix}${short}${dateText ? `到期 ${dateText}` : ''}`.slice(0, TITLE_MAX);
}

module.exports = {
  DAY_MS,
  FOLLOWUP_DAYS,
  MAINTENANCE_INTERVAL_KM,
  MAINTENANCE_INTERVAL_MONTHS,
  MILEAGE_MAX,
  NOTE_MAX,
  TITLE_MAX,
  RESULT_NOTE_MAX,
  REMINDER_TYPES,
  REMINDER_TYPE_KEYS,
  REMINDER_STATUSES,
  STAGE_LABELS,
  DEDUPE_TYPES,
  toDate,
  addDays,
  addMonths,
  formatDate,
  millis,
  typeMeta,
  typeLabel,
  normalizeNotifyDays,
  buildDeliveryReminders,
  reminderStage,
  daysLeftOf,
  reminderView,
  sortReminderViews,
  summarizeReminders,
  defaultTitle
};
