const auth = require('../../services/auth');
const validation = require('../../utils/form-validation');

Page({
  data: {
    mode: 'register',
    isMock: false,
    loggedIn: false,
    submitting: false,
    loginError: '',
    form: { name: '', address: '', ownerName: '', phone: '' },
    employeeId: '',
    bindCode: '',
    requestId: '',
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onLoad(options) {
    const app = getApp();
    const user = app.globalData.user || {};
    this.setData({
      isMock: app.globalData.authMode === 'mock',
      loggedIn: app.globalData.authState === 'bound' && !!user.id,
      mode: options.mode === 'join' ? 'join' : 'register',
      'form.ownerName': user.name || '',
      employeeId: user.id && user.id.startsWith('u_') && app.globalData.authState !== 'bound' ? user.id : '',
      requestId: `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    });
  },

  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/mine/index' }) });
  },

  switchMode(event) {
    this.setData({ mode: event.currentTarget.dataset.mode, loginError: '' });
    validation.closeErrors(this);
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
    validation.clearOnInput(this, event);
  },

  onEmployeeInput(event) {
    this.setData({ employeeId: event.detail.value.trim() });
    validation.clearFieldError(this, 'employeeId');
  },

  onBindCodeInput(event) {
    this.setData({ bindCode: event.detail.value.trim() });
    validation.clearFieldError(this, 'bindCode');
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
      { key: 'address', label: '门店地址', target: 'onboarding-address' },
      { key: 'ownerName', label: '老板姓名', target: 'onboarding-owner' },
      { key: 'phone', label: '联系电话', target: 'onboarding-phone' }
    ], form);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '门店资料待完善' });
    }
    this.setData({ submitting: true, loginError: '' });
    try {
      if (this.data.loggedIn && !this.data.isMock) {
        await auth.createStore({ ...form, requestId: this.data.requestId });
      } else {
        await this.ensureBindTicket();
        await auth.registerStore(form);
      }
      wx.showToast({ title: '门店已开通', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: '/pages/workbench/index' }), 500);
    } catch (error) {
      this.setData({ loginError: error.message || '开通失败，请稍后重试' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  async submitJoin() {
    if (this.data.submitting) return;
    const result = validation.collectErrors([
      { key: 'employeeId', label: '员工编号', target: 'onboarding-employee' },
      { key: 'bindCode', label: '一次性绑定码', target: 'onboarding-bind-code' }
    ], this.data);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '员工加入资料待完善' });
    }
    this.setData({ submitting: true, loginError: '' });
    try {
      if (!this.data.loggedIn) await this.ensureBindTicket();
      await auth.bindWechat(this.data.employeeId, this.data.bindCode, { loggedIn: this.data.loggedIn });
      wx.showToast({ title: '已加入门店', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: '/pages/workbench/index' }), 500);
    } catch (error) {
      this.setData({ loginError: error.message || '绑定失败，请检查员工编号和绑定码' });
    } finally {
      this.setData({ submitting: false });
    }
  }
});
