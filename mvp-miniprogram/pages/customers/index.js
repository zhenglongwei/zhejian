const api = require('../../services/api');
const { HIGHLIGHT_FIELDS } = require('../../constants/work-order-template');

const DUE_TYPES = [
  { key: 'maintenance', label: '保养' },
  { key: 'insurance', label: '保险' },
  { key: 'inspection', label: '年检' },
  { key: 'warranty', label: '质保' }
];

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dueText(due) {
  if (!due) return '未设置';
  if (!due.dueDate) return due.stageLabel || '已设置';
  const days = Number(due.daysLeft);
  let suffix = '';
  if (Number.isFinite(days)) {
    if (days < 0) suffix = `逾期${Math.abs(days)}天`;
    else if (days === 0) suffix = '今天到期';
    else suffix = `剩${days}天`;
  }
  return `${due.dueDate} · ${suffix || due.stageLabel || ''}`;
}

function dueTone(due) {
  if (!due) return 'empty';
  if (due.stage === 'overdue' || due.stage === 'due') return 'danger';
  if (due.stage === 'upcoming' || due.stage === 'notified') return 'warn';
  return 'normal';
}

function decorate(item) {
  const due = item.due || {};
  const owner = [item.ownerName, item.ownerPhone].filter(Boolean).join(' · ');
  const last = item.lastWorkOrder || null;
  return Object.assign({}, item, {
    plateText: item.plate || '待登记',
    modelText: item.displayModel || '车型未登记',
    ownerText: owner || '车主未登记',
    visitText: item.orderCount
      ? `${item.orderCount} 次进店 · 最近 ${formatDate(item.lastVisitAt)}`
      : '暂无工单',
    lastVisitText: item.lastVisitAt ? formatDate(item.lastVisitAt) : '',
    lastOrderDate: last ? formatDate(last.createdAt) : '',
    lastOrder: last
      ? {
        dateText: formatDate(last.createdAt),
        demand: String(last.demand || '').trim() || '未填写',
        done: String(last.done || '').trim() || '未填写',
        notDone: String(last.notDone || '').trim() || '未填写',
        warranty: String(last.warranty || '').trim() || '未填写'
      }
      : null,
    lastOrderRows: last
      ? HIGHLIGHT_FIELDS.map((field) => ({
        key: field.key,
        label: field.label,
        text: String(last[field.key] || '').trim() || '未填写'
      }))
      : [],
    dueRows: DUE_TYPES.map((type) => {
      const value = due[type.key];
      return { key: type.key, label: type.label, text: dueText(value), tone: dueTone(value), has: !!value };
    })
  });
}

Page({
  data: {
    keyword: '',
    items: [],
    total: 0,
    loading: true,
    error: '',
    scanning: false
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    if (!app.globalData.bound) {
      wx.reLaunch({ url: '/pages/bind/index' });
      return;
    }
    this.load();
  },

  onShow() {
    if (this._loadedOnce && getApp().globalData.bound) this.load({ silent: true });
    this._loadedOnce = true;
  },

  onUnload() {
    if (this._searchTimer) clearTimeout(this._searchTimer);
  },

  async load(options) {
    const silent = !!(options && options.silent);
    if (!silent) this.setData({ loading: true, error: '' });
    try {
      const result = await api.listCustomers(this.data.keyword.trim());
      const items = (result && result.items ? result.items : []).map(decorate);
      this.setData({ items, total: items.length, loading: false, error: '' });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '客户列表加载失败' });
    }
  },

  onSearchInput(event) {
    const keyword = event.detail.value || '';
    this.setData({ keyword });
    if (this._searchTimer) clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => this.load(), 260);
  },

  clearSearch() {
    this.setData({ keyword: '' });
    this.load();
  },

  retry() {
    this.load();
  },

  openCustomer(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/customer-detail/index?vehicleId=${encodeURIComponent(id)}` });
  },

  scanVehicle() {
    if (this.data.scanning) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: async (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ scanning: true });
        wx.showLoading({ title: '识别行驶证', mask: true });
        try {
          const ocr = await api.recognizeVehicleImage(file.tempFilePath, 'plate');
          const plate = String((ocr && ocr.plate) || '').trim();
          if (!plate) {
            wx.hideLoading();
            wx.showToast({ title: '未识别到车牌，请拍清晰一点', icon: 'none', duration: 2600 });
            return;
          }
          const result = await api.scanCustomerVehicle({
            plate,
            vin: (ocr && ocr.vin) || '',
            ownerName: (ocr && ocr.ownerName) || ''
          });
          wx.hideLoading();
          wx.showToast({ title: result && result.existed ? '已带出上次工单' : '已新建车辆档案', icon: 'success' });
          wx.navigateTo({ url: `/pages/customer-detail/index?vehicleId=${encodeURIComponent(result.vehicleId)}` });
        } catch (error) {
          wx.hideLoading();
          wx.showToast({ title: error.message || '识别失败，请重试', icon: 'none', duration: 2600 });
        } finally {
          this.setData({ scanning: false });
        }
      }
    });
  }
});
