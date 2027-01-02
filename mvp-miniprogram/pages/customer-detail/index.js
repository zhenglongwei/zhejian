const api = require('../../services/api');

const DUE_META = [
  { key: 'maintenance', label: '保养到期' },
  { key: 'insurance', label: '保险到期' },
  { key: 'inspection', label: '年检到期' },
  { key: 'warranty', label: '质保到期' }
];
const DEFAULT_LEAD = { maintenance: 7, insurance: 15, inspection: 15, warranty: 3 };
const LEAD_OPTIONS = [3, 5, 7, 15, 30];

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dateInputValue(value) {
  const text = formatDate(value);
  if (text) return text;
  const date = new Date();
  date.setDate(date.getDate() + 30);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dueTone(due) {
  if (!due) return 'empty';
  if (due.stage === 'overdue' || due.stage === 'due') return 'danger';
  if (due.stage === 'upcoming' || due.stage === 'notified') return 'warn';
  return 'normal';
}

function dueStatusText(due) {
  if (!due) return '未设置';
  const days = Number(due.daysLeft);
  if (Number.isFinite(days)) {
    if (days < 0) return `逾期 ${Math.abs(days)} 天`;
    if (days === 0) return '今天到期';
    return `还有 ${days} 天`;
  }
  return due.stageLabel || '';
}

function formatMoney(cents) {
  const value = Number(cents) || 0;
  if (!value) return '';
  return value % 100 === 0 ? `${value / 100}` : (value / 100).toFixed(2);
}

function highlightRows(source, fromOrder) {
  const record = source || {};
  const values = fromOrder
    ? {
      demand: record.demand,
      done: record.done,
      notDone: record.notDone,
      warranty: record.warranty
    }
    : {
      demand: record.symptom,
      done: record.repair,
      notDone: record.notDone,
      warranty: record.warranty
    };
  return [
    { key: 'demand', label: '诉求', text: String(values.demand || '').trim() || '未填写' },
    { key: 'done', label: '做了什么', text: String(values.done || '').trim() || '未填写' },
    { key: 'notDone', label: '没做什么', text: String(values.notDone || '').trim() || '未填写' },
    { key: 'warranty', label: '质保', text: String(values.warranty || '').trim() || '未填写' }
  ];
}

function recordLines(record) {
  const source = record || {};
  return [
    { key: 'inspection', label: '检测', text: source.inspection || '' },
    { key: 'result', label: '修后', text: source.result || '' },
    { key: 'costNote', label: '报价', text: source.costNote || '' }
  ].filter((item) => String(item.text || '').trim());
}

function flattenOrderImages(imageGroups) {
  const groups = imageGroups && typeof imageGroups === 'object' ? imageGroups : {};
  const out = [];
  Object.keys(groups).forEach((groupKey) => {
    const list = Array.isArray(groups[groupKey]) ? groups[groupKey] : [];
    list.forEach((item) => {
      const url = String((item && (item.previewUrl || item.url)) || '').trim();
      if (url) out.push({ id: item.id || `${groupKey}_${out.length}`, key: item.key || '', url, group: groupKey });
    });
  });
  return out;
}

function decorateDetail(result) {
  const source = result || {};
  const vehicle = source.vehicle || {};
  const due = source.due || vehicle.due || {};
  const owner = [vehicle.ownerName, vehicle.ownerPhone].filter(Boolean).join(' · ');
  const dueCards = DUE_META.map((meta) => {
    const item = due[meta.key];
    const notifyBefore = (item && Array.isArray(item.notifyBefore)) ? item.notifyBefore : [];
    return {
      key: meta.key,
      label: meta.label,
      has: !!item,
      id: item ? item.id : '',
      dueDate: item && item.dueDate ? item.dueDate : '',
      statusText: dueStatusText(item),
      tone: dueTone(item),
      notifyText: notifyBefore.length ? `提前 ${notifyBefore.join(' / ')} 天` : '',
      actionText: item ? '修改' : '设置'
    };
  });
  const orders = (source.orders || []).map((order) => {
    const record = order.record || {};
    return {
      id: order.id,
      dateText: formatDate(order.createdAt),
      status: order.status,
      statusLabel: order.statusLabel || (order.status === 'delivered' ? '已交车' : '进行中'),
      demand: order.demand || '未填写需求',
      highlights: highlightRows(record, false),
      recordLines: recordLines(record),
      works: (order.works || []).map((work) => work.name).filter(Boolean),
      images: flattenOrderImages(order.images),
      mileageText: order.mileage ? `${order.mileage} km` : '',
      totalText: formatMoney(order.totalCents)
    };
  });
  const lastRaw = source.lastWorkOrder || vehicle.lastWorkOrder || null;
  const lastOrder = lastRaw
    ? {
      orderId: lastRaw.orderId || '',
      dateText: formatDate(lastRaw.createdAt),
      highlights: highlightRows(lastRaw, true)
    }
    : null;
  const summary = source.summary || {};
  return {
    vehicle: {
      plateText: vehicle.plate || '待登记',
      modelText: vehicle.displayModel || '车型未登记',
      ownerText: owner || '车主未登记',
      vin: vehicle.vin || ''
    },
    summaryText: summary.orderCount
      ? `${summary.orderCount} 次进店 · 最近 ${formatDate(summary.lastVisitAt)}${summary.lastMileage ? ` · ${summary.lastMileage} km` : ''}`
      : '暂无进店工单',
    lastOrder,
    dueCards,
    orders
  };
}

Page({
  data: {
    vehicleId: '',
    loading: true,
    error: '',
    detail: null,
    editing: null,
    leadOptions: LEAD_OPTIONS.map((days) => ({ days, selected: false })),
    saving: false
  },

  onLoad(options) {
    const vehicleId = (options && options.vehicleId) || '';
    if (!vehicleId) {
      this.setData({ loading: false, error: '缺少车辆信息' });
      return;
    }
    this.setData({ vehicleId });
    this.load();
  },

  async loadDigest() {
    const digestResult = await api.getReminderDigest().catch(() => null);
    this._digest = digestResult || {};
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [result] = await Promise.all([
        api.getCustomer(this.data.vehicleId),
        this.loadDigest()
      ]);
      this._dueByKey = (result && (result.due || (result.vehicle && result.vehicle.due))) || {};
      this.setData({ detail: decorateDetail(result), loading: false, error: '' });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '车辆档案加载失败' });
    }
  },

  retry() {
    this.load();
  },

  openOrderEdit(event) {
    const orderId = event.currentTarget.dataset.id;
    if (!orderId) return;
    wx.navigateTo({ url: `/pages/result/index?orderId=${encodeURIComponent(orderId)}` });
  },

  previewRecordImage(event) {
    const orderId = event.currentTarget.dataset.order;
    const imageId = event.currentTarget.dataset.image;
    const order = ((this.data.detail && this.data.detail.orders) || []).find((item) => item.id === orderId);
    const images = (order && order.images) || [];
    const urls = images.map((item) => item.url).filter(Boolean);
    if (!urls.length) return;
    const target = images.find((item) => item.id === imageId);
    wx.previewImage({ current: (target && target.url) || urls[0], urls });
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  openEdit(event) {
    const key = event.currentTarget.dataset.key;
    const card = (this.data.detail && this.data.detail.dueCards || []).find((item) => item.key === key);
    if (!card) return;
    const defaults = [DEFAULT_LEAD[key] || 7];
    const editDate = dateInputValue(card.dueDate);
    let editDays = defaults;
    const existing = this._dueByKey && this._dueByKey[key];
    if (card.has && existing && Array.isArray(existing.notifyBefore) && existing.notifyBefore.length) {
      editDays = existing.notifyBefore.slice();
    }
    this.setData({
      editing: {
        key,
        label: card.label,
        existingId: card.id || '',
        date: card.dueDate || editDate,
        notifyDays: editDays
      }
    });
    this.syncLeadOptions(editDays);
  },

  // 保存提醒时，若当前微信尚未开启提醒（或可发条数用完），在这次点击里拉起订阅授权；
  // 谁授权就只提醒谁，拒绝或授权失败不阻塞提醒保存。
  maybeSubscribe() {
    const digest = this._digest || {};
    const templateId = digest.templateId || '';
    const needsAuth = digest.configured && templateId && digest.bound
      && (!digest.enabled || !(Number(digest.quota) > 0));
    if (!needsAuth) return Promise.resolve(false);
    return new Promise((resolve) => {
      wx.requestSubscribeMessage({
        tmplIds: [templateId],
        success: (res) => {
          if (!res || res[templateId] !== 'accept') {
            resolve(false);
            return;
          }
          api.subscribeReminderDigest(1)
            .then((result) => {
              this._digest = Object.assign({}, digest, {
                enabled: true,
                quota: Number(result && result.quota) || (Number(digest.quota) || 0) + 1
              });
              resolve(true);
            })
            .catch(() => resolve(false));
        },
        fail: () => resolve(false)
      });
    });
  },

  syncLeadOptions(selectedDays) {
    const selected = selectedDays || [];
    const options = LEAD_OPTIONS.slice();
    selected.forEach((days) => {
      if (!options.includes(Number(days))) options.push(Number(days));
    });
    options.sort((a, b) => a - b);
    this.setData({ leadOptions: options.map((days) => ({ days, selected: selected.includes(days) })) });
  },

  closeEdit() {
    if (this.data.saving) return;
    this.setData({ editing: null });
  },

  stopPropagation() {},

  onDateChange(event) {
    if (!this.data.editing) return;
    this.setData({ 'editing.date': event.detail.value });
  },

  toggleLead(event) {
    if (!this.data.editing) return;
    const days = Number(event.currentTarget.dataset.days);
    const current = this.data.editing.notifyDays || [];
    let next;
    if (current.includes(days)) {
      if (current.length <= 1) {
        wx.showToast({ title: '至少保留一个提醒时间', icon: 'none' });
        return;
      }
      next = current.filter((item) => item !== days);
    } else {
      next = current.concat(days).sort((a, b) => a - b);
    }
    this.setData({ 'editing.notifyDays': next });
    this.syncLeadOptions(next);
  },

  async saveReminder() {
    const editing = this.data.editing;
    if (!editing || this.data.saving) return;
    if (!editing.date) {
      wx.showToast({ title: '请选择到期日', icon: 'none' });
      return;
    }
    if (!editing.notifyDays || !editing.notifyDays.length) {
      wx.showToast({ title: '请选择提前提醒天数', icon: 'none' });
      return;
    }
    const subscribePromise = this.maybeSubscribe();
    this.setData({ saving: true });
    const payload = {
      dueAt: editing.date,
      notifyBefore: editing.notifyDays.slice().sort((a, b) => a - b)
    };
    try {
      await subscribePromise;
      if (editing.existingId) await api.updateReminder(editing.existingId, payload);
      else await api.createReminder(Object.assign({ type: editing.key, vehicleId: this.data.vehicleId }, payload));
      wx.showToast({ title: '提醒已保存', icon: 'success' });
      this.setData({ editing: null });
      await this.load();
    } catch (error) {
      wx.showToast({ title: error.message || '保存失败，请重试', icon: 'none', duration: 2600 });
    } finally {
      this.setData({ saving: false });
    }
  }
});
