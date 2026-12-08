const auth = require('../../services/auth');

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
    requestId: ''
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
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`form.${field}`]: event.detail.value });
  },

  onEmployeeInput(event) {
    this.setData({ employeeId: event.detail.value.trim() });
  },

  onBindCodeInput(event) {
    this.setData({ bindCode: event.detail.value.trim() });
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
    if (!form.name.trim() || !form.address.trim() || !form.ownerName.trim() || !form.phone.trim()) {
      wx.showToast({ title: '请填写门店名称、地址、老板姓名和联系电话', icon: 'none' });
      return;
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
    if (!this.data.employeeId || !this.data.bindCode) {
      wx.showToast({ title: '请填写员工编号和一次性绑定码', icon: 'none' });
      return;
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
