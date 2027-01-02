const auth = require('../../services/auth');

Page({
  data: {
    mode: 'create',
    name: '',
    address: '',
    ownerName: '',
    phone: '',
    employeeId: '',
    bindCode: '',
    submitting: false,
    error: ''
  },

  async onLoad(options) {
    this._afterBind = (options && options.redirect === 'case') ? '/pages/index/index' : '/pages/home/index';
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // bootstrap 已兜底
    }
    if (app.globalData.bound) {
      wx.reLaunch({ url: this._afterBind });
      return;
    }
    this.setData({ error: app.globalData.authError || '' });
  },

  switchMode(event) {
    const mode = event.currentTarget.dataset.mode;
    if (mode !== this.data.mode) this.setData({ mode, error: '' });
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [field]: event.detail.value });
  },

  async submitCreate() {
    if (this.data.submitting) return;
    const { name, address, ownerName, phone } = this.data;
    if (name.trim().length < 2) return this.toastError('请填写门店名称');
    if (address.trim().length < 2) return this.toastError('请填写门店地址');
    if (!ownerName.trim()) return this.toastError('请填写老板姓名');
    if (phone.trim().length < 5) return this.toastError('请填写联系电话');
    this.setData({ submitting: true, error: '' });
    try {
      await auth.registerStore({
        name: name.trim(),
        address: address.trim(),
        ownerName: ownerName.trim(),
        phone: phone.trim()
      });
      wx.showToast({ title: '门店已创建', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: this._afterBind || '/pages/home/index' }), 400);
    } catch (error) {
      this.setData({ error: error.message || '创建门店失败，请重试' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  async submitBind() {
    if (this.data.submitting) return;
    const employeeId = this.data.employeeId.trim();
    const bindCode = this.data.bindCode.trim();
    if (!employeeId) return this.toastError('请填写员工编号');
    if (!bindCode) return this.toastError('请填写绑定码');
    this.setData({ submitting: true, error: '' });
    try {
      await auth.bindEmployee(employeeId, bindCode);
      wx.showToast({ title: '绑定成功', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: this._afterBind || '/pages/home/index' }), 400);
    } catch (error) {
      this.setData({ error: error.message || '绑定失败，请检查员工编号和绑定码' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  async retryLogin() {
    this.setData({ submitting: true, error: '' });
    try {
      const result = await auth.loginWithWechat();
      if (result && result.bound) {
        wx.reLaunch({ url: this._afterBind || '/pages/home/index' });
        return;
      }
      this.setData({ error: '' });
    } catch (error) {
      this.setData({ error: error.message || '登录失败，请稍后重试' });
    } finally {
      this.setData({ submitting: false });
    }
  },

  toastError(message) {
    this.setData({ error: message });
  }
});
