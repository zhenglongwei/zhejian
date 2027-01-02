// 售后提醒展示与表单纯函数（页面与 node 测试共用，不依赖 wx）。
const TYPE_LABELS = Object.freeze({
  followup: '回访',
  maintenance: '保养',
  insurance: '保险',
  inspection: '年检',
  warranty: '质保'
});

const STAGE_CLASS = Object.freeze({
  overdue: 'pill--danger',
  due: 'pill--warning',
  notified: 'pill--primary',
  upcoming: 'pill--gray',
  done: 'pill--success',
  ignored: 'pill--gray'
});

const COMPLETE_PLACEHOLDER = Object.freeze({
  followup: '车主怎么说？有没有异常或后续问题',
  maintenance: '做了什么保养、下次什么时候',
  insurance: '是否续保、在哪家投保',
  inspection: '是否已年检',
  warranty: '质保问题是否已处理'
});

function typeText(item) {
  const type = item && item.type;
  return TYPE_LABELS[type] || (item && item.typeLabel) || '提醒';
}

function stageClass(stage) {
  return STAGE_CLASS[stage] || 'pill--gray';
}

function dueText(item) {
  if (!item) return '';
  if (item.stage === 'done') return '已完成';
  if (item.stage === 'ignored') return '已忽略';
  const days = item.daysLeft;
  if (days === null || days === undefined) {
    return item.dueMileage ? `${item.dueMileage} km 时` : '未设日期';
  }
  if (days < 0) return `已过期 ${Math.abs(days)} 天`;
  if (days === 0) return '今天到期';
  if (days === 1) return '明天到期';
  return `还有 ${days} 天`;
}

function dueLine(item) {
  const parts = [];
  if (item && item.dueDate) parts.push(item.dueDate);
  if (item && item.dueMileage) parts.push(`${item.dueMileage} km`);
  return parts.join(' · ');
}

function presentReminder(item) {
  const type = typeText(item);
  return Object.assign({}, item, {
    typeText: type,
    titleText: item.title || type,
    stageClass: stageClass(item.stage),
    dueText: dueText(item),
    dueLine: dueLine(item),
    completePlaceholder: COMPLETE_PLACEHOLDER[item.type] || '跟进结果',
    completeText: item.type === 'followup' ? '记录回访' : '标记完成'
  });
}

function presentList(payload) {
  const reminders = ((payload && payload.reminders) || []).map(presentReminder);
  const raw = (payload && payload.summary) || {};
  const summary = {
    total: Number(raw.total) || reminders.length,
    needsAction: Number(raw.needsAction) || reminders.filter((item) => item.needsAction).length,
    overdue: Number(raw.overdue) || 0,
    due: Number(raw.due) || 0
  };
  return { reminders, summary };
}

function todayKey(date) {
  const value = date instanceof Date ? date : new Date();
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function digestButtonText(digest) {
  if (!digest || !digest.configured) return '每日提醒未开通';
  if (digest.enabled && digest.quota > 0) return `每日提醒已开 · 剩 ${digest.quota} 次`;
  if (digest.enabled && digest.quota <= 0) return '再开一次每日提醒';
  return '开启每日提醒';
}

// 新建提醒表单 → 接口 payload：去掉空字段，到期里程转数字。
function buildCreatePayload(form, type) {
  const source = form || {};
  const payload = { type };
  const plate = String(source.plate || '').trim();
  if (plate) payload.plate = plate;
  const date = String(source.date || '').trim();
  if (date) payload.dueAt = `${date}T00:00:00+08:00`;
  const mileage = String(source.mileage || '').trim();
  if (mileage) payload.dueMileage = Number(mileage);
  const note = String(source.note || '').trim();
  if (note) payload.note = note;
  return payload;
}

function validateCreatePayload(payload) {
  if (!payload || !payload.type) return '请选择提醒类型';
  if (!payload.dueAt && !payload.dueMileage) return '填一个到期日期或里程';
  if (payload.dueMileage !== undefined && (!Number.isFinite(payload.dueMileage) || payload.dueMileage < 0)) return '到期里程不正确';
  return '';
}

module.exports = {
  TYPE_LABELS,
  STAGE_CLASS,
  COMPLETE_PLACEHOLDER,
  typeText,
  stageClass,
  dueText,
  dueLine,
  presentReminder,
  presentList,
  todayKey,
  digestButtonText,
  buildCreatePayload,
  validateCreatePayload
};
