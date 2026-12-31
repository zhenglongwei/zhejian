const auth = require('../../services/auth');
const validation = require('../../utils/form-validation');

Page({
  data: {
    isMock: false,
    loggedIn: false,
    submitting: false,
    loginError: '',
    form: { name: '', address: '', latitude: null, longitude: null, ownerName: '', phone: '' },
    locationName: '',
    requestId: '',
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onLoad() {
    const app = getApp();
    const user = app.globalData.user || {};
    this.setData({
      isMock: app.globalData.authMode === 'mock',
      loggedIn: app.globalData.authState === 'bound' && !!user.id,
      'form.ownerName': user.name || '',
      requestId: `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    });
  },

  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/mine/index' }) });
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
    validation.clearOnInput(this, event);
  },

  chooseLocation() {
    if (this._choosing) return;
    this._choosing = true;
    wx.chooseLocation({
      success: (result) => {
        const name = String((result && result.name) || '').trim();
        const address = String((result && result.address) || '').trim() || name;
        this.setData({
          'form.address': address,
          'form.latitude': result.latitude,
          'form.longitude': result.longitude,
          locationName: name || address
        });
        validation.clearFieldError(this, 'address');
      },
      fail: (error) => {
        if (error && error.errMsg && !/cancel/.test(error.errMsg)) {
          wx.showToast({ title: '未能获取位置，请检查定位权限', icon: 'none' });
        }
      },
      complete: () => setTimeout(() => { this._choosing = false; }, 200)
    });
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  async ensureBindTicket() {
    const key = auth.bindTicketKey();
    if (wx.getStorageSync(key)) return;
    const result = await auth.loginWithWechat({ force: true });
    if (!result || result.bound) throw new Error('当前微信已绑定员工，请直接进入门店');
  },

  async submitRegister() {
    if (this.data.submitting) return;
    const form = this.data.form;
    const result = validation.collectErrors([
      { key: 'name', label: '门店名称', target: 'onboarding-name' },
      {
        key: 'address',
        label: '门店地址',
        target: 'onboarding-address',
        message: '请在地图上选择门店地址',
        validate: (value, values) => !!String(value || '').trim()
          && Number.isFinite(values.latitude) && Number.isFinite(values.longitude)
      },
      { key: 'ownerName', label: '老板姓名', target: 'onboarding-owner' },
      { key: 'phone', label: '联系电话', target: 'onboarding-phone' }
    ], form);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '门店资料待完善' });
    }
    const payload = {
      name: form.name,
      address: form.address,
      latitude: form.latitude,
      longitude: form.longitude,
      ownerName: form.ownerName,
      phone: form.phone
    };
    this.setData({ submitting: true, loginError: '' });
    try {
      if (this.data.loggedIn && !this.data.isMock) {
        await auth.createStore({ ...payload, requestId: this.data.requestId });
      } else {
        await this.ensureBindTicket();
        await auth.registerStore(payload);
      }
      wx.showToast({ title: '门店已开通', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: '/pages/workbench/index' }), 500);
    } catch (error) {
      this.setData({ loginError: error.message || '开通失败，请稍后重试' });
    } finally {
      this.setData({ submitting: false });
    }
  }
});