const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');

function dateText(value) {
  if (!value) return '';
  const date = new Date(value);
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

Page({
  data: {
    appointments: [],
    showForm: false,
    submitting: false,
    minDate: '',
    form: {
      plate: '',
      ownerName: '',
      ownerPhone: '',
      date: '',
      time: '09:00',
      request: ''
    },
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onLoad() {
    const now = new Date();
    const pad = (number) => String(number).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const nextHour = new Date(now.getTime() + 3600000);
    this.setData({
      minDate: today,
      'form.date': today,
      'form.time': `${pad(nextHour.getHours())}:00`
    });
    this.refresh();
  },

  onShow() {
    refreshPermissions(this);
    this.refresh();
  },

  onBack() {
    wx.navigateBack();
  },

  refresh() {
    api.listAppointments().then((items) => {
      const appointments = (items.appointments || items || []).map((item) => Object.assign({}, item, {
        timeText: dateText(item.scheduledAt),
        statusText: item.status === 'booked' ? '待到店' : (item.status === 'arrived' ? '已到店' : '已取消')
      }));
      this.setData({ appointments });
    }).catch((error) => {
      wx.showToast({ title: error.message || '预约加载失败', icon: 'none' });
    });
  },

  toggleForm() {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    this.setData({ showForm: !this.data.showForm });
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
    validation.clearOnInput(this, event);
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    const form = this.data.form;
    const result = validation.collectErrors([
      { key: 'plate', label: '车牌', target: 'appointment-plate' },
      { key: 'date', label: '预约日期', target: 'appointment-date' },
      { key: 'time', label: '到店时间', target: 'appointment-time' }
    ], form);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '预约信息待完善' });
    }
    const scheduledAt = new Date(`${form.date}T${form.time}:00`).getTime();
    if (!Number.isFinite(scheduledAt)) {
      return validation.showErrors(this, [{
        key: 'time', label: '到店时间', message: '预约时间不正确，请重新选择', target: 'appointment-time'
      }], { title: '预约时间待核对' });
    }
    this.setData({ submitting: true });
    api.createAppointment({
      plate: form.plate.trim(),
      ownerName: form.ownerName.trim(),
      ownerPhone: form.ownerPhone.trim(),
      request: form.request.trim(),
      scheduledAt
    }).then(() => {
      this.setData({
        showForm: false,
        submitting: false,
        form: { plate: '', ownerName: '', ownerPhone: '', date: '', time: '09:00', request: '' },
        fieldErrors: {},
        formErrors: [],
        formErrorVisible: false
      });
      wx.showToast({ title: '预约已登记', icon: 'success' });
      this.refresh();
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '预约失败', icon: 'none' });
    });
  },

  arrive(event) {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    wx.showLoading({ title: '正在转预检单' });
    api.arriveAppointment(id).then((result) => {
      wx.hideLoading();
      const order = result.order;
      wx.redirectTo({ url: '/pages/inspect/index?id=' + order.id });
    }).catch((error) => {
      wx.hideLoading();
      wx.showToast({ title: error.message || '转单失败', icon: 'none' });
    });
  },

  openOrder(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/order/detail/index?id=' + id });
  },

  cancel(event) {
    if (!ensurePermission(this, PERMISSIONS.APPOINTMENT_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    const self = this;
    wx.showModal({
      title: '取消预约',
      content: '确认取消这条预约？取消后仅保留记录。',
      confirmText: '取消预约',
      success(res) {
        if (!res.confirm) return;
        api.cancelAppointment(id, '门店取消').then(() => {
          wx.showToast({ title: '已取消', icon: 'none' });
          self.refresh();
        }).catch((error) => wx.showToast({ title: error.message || '操作失败', icon: 'none' }));
      }
    });
  }
});
