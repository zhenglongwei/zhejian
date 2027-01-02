const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const {
  presentList,
  todayKey,
  digestButtonText,
  buildCreatePayload,
  validateCreatePayload
} = require('../../utils/reminders');

const CREATE_TYPES = [
  { key: 'insurance', label: '保险' },
  { key: 'inspection', label: '年检' },
  { key: 'maintenance', label: '保养' },
  { key: 'followup', label: '回访' },
  { key: 'warranty', label: '质保' }
];

const FILTERS = [
  { key: 'open', label: '待跟进' },
  { key: 'all', label: '全部' },
  { key: 'done', label: '已完成' }
];

Page({
  data: {
    loading: true,
    filter: 'open',
    filters: FILTERS,
    reminders: [],
    summary: { total: 0, needsAction: 0 },
    digest: null,
    digestText: '',
    // 记录回访 / 标记完成的底部弹层
    completeSheet: null,
    completeNote: '',
    submitting: false,
    // 新建提醒
    showCreate: false,
    createTypes: CREATE_TYPES,
    createIndex: 0,
    minDate: '',
    form: { plate: '', date: '', mileage: '', note: '' }
  },

  onLoad() {
    this.setData({ minDate: todayKey(new Date()) });
  },

  onShow() {
    refreshPermissions(this);
    this.refresh();
  },

  onBack() {
    if (this.data.showCreate) {
      this.setData({ showCreate: false });
      return;
    }
    wx.navigateBack();
  },

  refresh() {
    const filter = this.data.filter;
    this.setData({ loading: true });
    Promise.all([
      api.listReminders({ filter }),
      api.getReminderDigest().catch(() => null)
    ]).then((result) => {
      const presented = presentList(result[0]);
      const digest = result[1] || null;
      this.setData({
        reminders: presented.reminders,
        summary: presented.summary,
        digest,
        digestText: digestButtonText(digest),
        loading: false
      });
    }).catch((error) => {
      this.setData({ loading: false });
      wx.showToast({ title: error.message || '提醒加载失败', icon: 'none' });
    });
  },

  switchFilter(event) {
    const filter = event.currentTarget.dataset.key;
    if (!filter || filter === this.data.filter) return;
    this.setData({ filter }, () => this.refresh());
  },

  // ── 记录回访 / 标记完成 ──────────────────────────────────────────────
  openComplete(event) {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    const item = this.data.reminders.find((entry) => entry.id === id);
    if (!item) return;
    this.setData({ completeSheet: item, completeNote: '' });
  },

  closeComplete() {
    if (this.data.submitting) return;
    this.setData({ completeSheet: null, completeNote: '' });
  },

  onCompleteNote(event) {
    this.setData({ completeNote: event.detail.value });
  },

  submitComplete() {
    const sheet = this.data.completeSheet;
    if (!sheet || this.data.submitting) return;
    this.setData({ submitting: true });
    api.completeReminder(sheet.id, this.data.completeNote).then(() => {
      this.setData({ completeSheet: null, completeNote: '', submitting: false });
      wx.showToast({ title: '已记录', icon: 'success' });
      this.refresh();
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '保存失败，请重试', icon: 'none' });
    });
  },

  ignoreReminder(event) {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    const item = this.data.reminders.find((entry) => entry.id === id);
    if (!item) return;
    wx.showModal({
      title: '忽略这条提醒？',
      content: `${item.titleText}${item.plate ? ' · ' + item.plate : ''}`,
      confirmText: '忽略',
      cancelText: '再想想',
      success: (res) => {
        if (!res.confirm) return;
        api.ignoreReminder(id, '门店忽略').then(() => {
          wx.showToast({ title: '已忽略', icon: 'none' });
          this.refresh();
        }).catch((error) => wx.showToast({ title: error.message || '操作失败', icon: 'none' }));
      }
    });
  },

  // ── 新增提醒 ────────────────────────────────────────────────────────
  toggleCreate() {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    if (this.data.showCreate) {
      this.setData({ showCreate: false });
      return;
    }
    const today = todayKey(new Date());
    this.setData({
      showCreate: true,
      createIndex: 0,
      form: { plate: '', date: '', mileage: '', note: '' },
      minDate: today
    });
  },

  onTypeTap(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isFinite(index) || !this.data.createTypes[index]) return;
    this.setData({ createIndex: index });
  },

  onFieldInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
  },

  onDateChange(event) {
    this.setData({ 'form.date': event.detail.value });
  },

  submitCreate() {
    if (this.data.submitting) return;
    const type = this.data.createTypes[this.data.createIndex].key;
    const payload = buildCreatePayload(this.data.form, type);
    const message = validateCreatePayload(payload);
    if (message) {
      wx.showToast({ title: message, icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    api.createReminder(payload).then(() => {
      this.setData({ submitting: false, showCreate: false, form: { plate: '', date: '', mileage: '', note: '' } });
      wx.showToast({ title: '已添加', icon: 'success' });
      this.refresh();
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '添加失败，请重试', icon: 'none' });
    });
  },

  // ── 每日提醒订阅（微信一次性订阅消息，授权一次可发一条） ───────────
  enableDigest() {
    const digest = this.data.digest || {};
    if (!digest.configured || !digest.templateId) {
      wx.showToast({ title: '每日提醒未开通', icon: 'none' });
      return;
    }
    if (typeof wx.requestSubscribeMessage !== 'function') {
      wx.showToast({ title: '当前微信版本不支持订阅提醒', icon: 'none' });
      return;
    }
    if (this._subscribing) return;
    this._subscribing = true;
    wx.requestSubscribeMessage({
      tmplIds: [digest.templateId],
      success: (res) => {
        if (!res || res[digest.templateId] !== 'accept') {
          wx.showToast({ title: '未允许，不会收到微信提醒', icon: 'none' });
          return;
        }
        api.subscribeReminderDigest(1).then((status) => {
          const next = Object.assign({}, digest, status || {});
          this.setData({ digest: next, digestText: digestButtonText(next) });
          wx.showToast({ title: '已开启每日提醒', icon: 'success' });
        }).catch((error) => {
          wx.showToast({ title: error.message || '开启失败，请重试', icon: 'none' });
        });
      },
      fail: () => wx.showToast({ title: '订阅失败，请重试', icon: 'none' }),
      complete: () => { this._subscribing = false; }
    });
  },

  noop() {}
});
