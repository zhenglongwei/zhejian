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

function recordLines(record) {
  const source = record || {};
  return [
    { key: 'inspection', label: '检测', text: source.inspection || '' },
    { key: 'repair', label: '施工', text: source.repair || '' },
    { key: 'result', label: '修后', text: source.result || '' },
    { key: 'costNote', label: '报价', text: source.costNote || '' },
    { key: 'warranty', label: '质保', text: source.warranty || '' }
  ].filter((item) => String(item.text || '').trim());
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
      recipientText: item && item.recipientName ? `微信发给 ${item.recipientName}` : '',
      actionText: item ? '修改' : '设置'
    };
  });
  const orders = (source.orders || []).map((order) => ({
    id: order.id,
    dateText: formatDate(order.createdAt),
    status: order.status,
    statusLabel: order.statusLabel || (order.status === 'delivered' ? '已交车' : '进行中'),
    demand: order.demand || '未填写需求',
    recordLines: recordLines(order.record),
    works: (order.works || []).map((work) => work.name).filter(Boolean),
    mileageText: order.mileage ? `${order.mileage} km` : '',
    totalText: formatMoney(order.totalCents)
  }));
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
    recipientOptions: [],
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

  async loadRecipients() {
    let list = [];
    try {
      const result = await api.listReminderRecipients();
      list = (result && result.recipients) || [];
    } catch (error) {
      list = [];
    }
    const app = getApp();
    const user = (app && app.globalData && app.globalData.user) || {};
    if (user.id && !list.some((item) => item.id === user.id)) {
      list = [{
        id: user.id,
        name: user.name || '我',
        isSelf: true,
        owner: (user.roles || []).includes('owner'),
        wechatBound: false,
        digestEnabled: false,
        quota: 0,
        ready: false
      }].concat(list);
    }
    this._recipients = list;
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const [result] = await Promise.all([
        api.getCustomer(this.data.vehicleId),
        this.loadRecipients()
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
    const recipients = this._recipients || [];
    const self = recipients.find((item) => item.isSelf) || recipients[0] || null;
    const recipientId = (existing && existing.recipientEmployeeId) || (self && self.id) || '';
    this.setData({
      editing: {
        key,
        label: card.label,
        existingId: card.id || '',
        date: card.dueDate || editDate,
        notifyDays: editDays,
        recipientEmployeeId: recipientId,
        recipientHint: ''
      }
    });
    this.syncLeadOptions(editDays);
    this.syncRecipientOptions(recipientId);
  },

  syncRecipientOptions(selectedId) {
    const id = selectedId || '';
    const recipients = this._recipients || [];
    const options = recipients.map((item) => {
      let statusText = '';
      if (!item.ready) {
        if (!item.wechatBound) statusText = '未绑定';
        else if (!item.digestEnabled || !(Number(item.quota) > 0)) statusText = '未开启';
      }
      return {
        id: item.id,
        name: item.name || '未命名',
        isSelf: !!item.isSelf,
        selected: item.id === id,
        statusText
      };
    });
    const selected = options.find((item) => item.selected) || null;
    let recipientHint = '';
    if (selected && selected.statusText) {
      recipientHint = selected.statusText === '未绑定'
        ? '对方需先在「我的 → 提醒接收人」绑定微信'
        : '对方需先在「我的 → 提醒接收人」开启微信提醒';
    }
    this.setData({
      recipientOptions: options,
      'editing.recipientHint': recipientHint
    });
  },

  selectRecipient(event) {
    if (!this.data.editing) return;
    const id = event.currentTarget.dataset.id || '';
    if (!id) return;
    this.setData({ 'editing.recipientEmployeeId': id });
    this.syncRecipientOptions(id);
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
    this.setData({ saving: true });
    const payload = {
      dueAt: editing.date,
      notifyBefore: editing.notifyDays.slice().sort((a, b) => a - b),
      recipientEmployeeId: editing.recipientEmployeeId || ''
    };
    try {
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
