const { syncTabBar } = require('../../utils/tabbar');
const auth = require('../../services/auth');
const api = require('../../services/api');
const { refreshPermissions } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');
const { subscriptionSummary } = require('../../utils/subscription-view');

Page({
  data: {
    user: {},
    store: {},
    roles: [
      { key: 'owner', label: '老板' },
      { key: 'staff', label: '员工' }
    ],
    roleLabel: '',
    isMock: true,
    authState: 'mock',
    hasIdentity: true,
    showBindPanel: false,
    envName: 'local',
    envLabel: '本地数据库',
    envNotice: '',
    dataScope: '',
    // 仅非生产环境展示环境/会话/关于等开发调试信息，正式环境不渲染。
    showDevInfo: false,
    environmentBlocked: false,
    loginError: '',
    employeeId: '',
    bindCode: '',
    binding: false,
    canManageEmployees: false,
    canManageStore: false,
    certificationStatus: 'none',
    storeCount: 0,
    currentRoles: [],
    subscription: null,
    subTitle: '门店套餐',
    subDetail: '',
    subBadge: '',
    subTone: 'none',
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onShow() {
    syncTabBar(3);
    this.refreshView();
    this.refreshSubscription();
  },

  refreshSubscription() {
    const app = getApp();
    const cached = app && app.globalData && app.globalData.store ? app.globalData.store.subscription : null;
    if (cached) this.applySubscription(cached, false);
    api.getSubscription().then((result) => {
      if (result && result.subscription) this.applySubscription(result.subscription, true);
    }).catch(() => {});
  },

  applySubscription(subscription, persist) {
    const summary = subscriptionSummary(subscription);
    this.setData({
      subscription,
      subTitle: summary.title,
      subDetail: summary.detail,
      subBadge: summary.badge,
      subTone: summary.tone
    });
    if (!persist) return;
    const app = getApp();
    if (app && app.globalData && app.globalData.store && typeof app.setStore === 'function') {
      app.setStore(Object.assign({}, app.globalData.store, { subscription }));
    }
  },

  goSubscription() {
    wx.navigateTo({ url: '/pages/subscription/index' });
  },

  refreshView() {
    const app = getApp();
    const state = app.globalData.authState || 'mock';
    const isMock = app.globalData.authMode === 'mock';
    const user = app.globalData.user || {};
    const store = app.globalData.store || {};
    const stores = app.globalData.stores || [];
    const perm = refreshPermissions(this);
    this.setData({
      user,
      store,
      roleLabel: perm.roleLabel,
      currentRoles: perm.roles,
      canManageEmployees: perm.employeeManage,
      canManageStore: perm.employeeManage,
      certificationStatus: store.certificationStatus || 'none',
      storeCount: Math.max(stores.length, store.id ? 1 : 0),
      isMock,
      hasIdentity: state === 'bound' || isMock,
      authState: state,
      envName: app.globalData.envName,
      envLabel: app.globalData.envLabel,
      envNotice: app.globalData.envNotice || '',
      dataScope: app.globalData.dataScope || '',
      showDevInfo: app.globalData.envName !== 'production',
      environmentBlocked: !!app.globalData.environmentBlocked,
      loginError: app.globalData.authError || ''
    });
  },

  toggleBindPanel() {
    this.setData({ showBindPanel: !this.data.showBindPanel });
  },

  goStoreProfile() {
    if (!this.data.canManageStore) {
      wx.showToast({ title: '仅老板可维护门店信息', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/store-profile/index' });
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  onEmployeeInput(event) {
    this.setData({ employeeId: event.detail.value.trim() });
    validation.clearFieldError(this, 'employeeId');
  },

  onBindCodeInput(event) {
    this.setData({ bindCode: event.detail.value.trim() });
    validation.clearFieldError(this, 'bindCode');
  },

  async retryLogin() {
    this.setData({ loginError: '' });
    try {
      const result = await auth.loginWithWechat({ force: true });
      if (result && result.bound) {
        wx.showToast({ title: '登录成功', icon: 'success' });
      }
    } catch (error) {
      getApp().globalData.authError = error.message;
      this.setData({ loginError: error.message });
    }
    this.refreshView();
  },

  async bindWechat() {
    if (this.data.binding) return;
    const result = validation.collectErrors([
      { key: 'employeeId', label: '员工编号', target: 'mine-employee' },
      { key: 'bindCode', label: '绑定码', target: 'mine-bind-code' }
    ], this.data);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '员工绑定资料待完善' });
    }
    this.setData({ binding: true });
    try {
      await auth.bindWechat(this.data.employeeId, this.data.bindCode);
      this.setData({ bindCode: '' });
      wx.showToast({ title: '绑定成功', icon: 'success' });
      setTimeout(() => wx.switchTab({ url: '/pages/workbench/index' }), 500);
    } catch (error) {
      wx.showModal({
        title: '绑定未完成',
        content: error.message || '请检查员工编号和绑定码',
        showCancel: false
      });
      if (error.statusCode === 401 && /凭证|过期/.test(error.message || '')) {
        await auth.loginWithWechat({ force: true }).catch(() => {});
      }
    } finally {
      this.setData({ binding: false });
      this.refreshView();
    }
  },

  switchRole(event) {
    if (!this.data.isMock) return;
    const key = event.currentTarget.dataset.key;
    try {
      const user = getApp().switchMockRole(key);
      this.refreshView();
      wx.showToast({ title: '已切换为' + user.roleLabel + '（仅本地）', icon: 'none' });
    } catch (error) {
      wx.showToast({ title: error.message || '切换失败', icon: 'none' });
    }
  },

  goOnboarding() {
    wx.navigateTo({ url: '/pages/onboarding/index?mode=register' });
  },

  goStores() {
    wx.navigateTo({ url: '/pages/stores/index' });
  },

  goCertification() {
    if (!this.data.canManageStore) {
      wx.showToast({ title: '仅老板可维护资质认证', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/certification/index' });
  },

  goEmployees() {
    if (!this.data.canManageEmployees) {
      wx.showToast({ title: '仅老板可管理员工', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/employees/index' });
  },

  goAbout() {
    wx.showModal({
      title: '关于辙见',
      content: `${this.data.envLabel}：${this.data.dataScope}`,
      showCancel: false
    });
  }
});
