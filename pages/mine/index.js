const { syncTabBar } = require('../../utils/tabbar');
const auth = require('../../services/auth');
const api = require('../../services/api');
const { refreshPermissions } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');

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
    envName: 'local',
    envLabel: '本地数据库',
    envNotice: '',
    dataScope: '',
    environmentBlocked: false,
    loginError: '',
    employeeId: 'u_001',
    bindCode: '',
    binding: false,
    canManageEmployees: false,
    canManageStore: false,
    certificationStatus: 'none',
    storeCount: 0,
    currentRoles: [],
    editingStore: false,
    savingStore: false,
    storeForm: { name: '', address: '', contactName: '', phone: '', city: '', openingHours: '', intro: '', servicesText: '', capabilitiesText: '', certificatesText: '', certificateNoteDefault: '' },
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
  },

  refreshView() {
    const app = getApp();
    const state = app.globalData.authState || 'mock';
    const perm = refreshPermissions(this);
    this.setData({
      user: app.globalData.user || {},
      store: app.globalData.store || {},
      roleLabel: perm.roleLabel,
      currentRoles: perm.roles,
      canManageEmployees: perm.employeeManage,
      canManageStore: perm.employeeManage,
      certificationStatus: (app.globalData.store && app.globalData.store.certificationStatus) || 'none',
      storeCount: (app.globalData.stores || []).length || 1,
      isMock: app.globalData.authMode === 'mock',
      authState: state,
      envName: app.globalData.envName,
      envLabel: app.globalData.envLabel,
      envNotice: app.globalData.envNotice || '',
      dataScope: app.globalData.dataScope || '',
      environmentBlocked: !!app.globalData.environmentBlocked,
      loginError: app.globalData.authError || ''
    });
    if (!this.data.editingStore) this.fillStoreForm(app.globalData.store || {});
  },

  fillStoreForm(store) {
    this.setData({
      storeForm: {
        name: store.name || '',
        address: store.address || '',
        contactName: store.contactName || '',
        phone: store.phone || '',
        city: store.city || '',
        openingHours: store.openingHours || '',
        intro: store.intro || '',
        servicesText: (store.services || []).join('、'),
        capabilitiesText: (store.capabilities || []).join('、'),
        certificatesText: (store.certificates || []).join('、'),
        certificateNoteDefault: store.certificateNoteDefault || ''
      }
    });
  },

  splitPublicList(value) {
    return [...new Set(String(value || '').split(/[、,，\n]/).map((item) => item.trim()).filter(Boolean))].slice(0, 30);
  },

  startEditStore() {
    if (!this.data.canManageStore || this.data.isMock) return;
    this.fillStoreForm(this.data.store);
    this.setData({ editingStore: true });
  },

  cancelEditStore() {
    this.setData({ editingStore: false });
    this.fillStoreForm(this.data.store);
    validation.closeErrors(this);
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  onStoreInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`storeForm.${field}`]: event.detail.value });
    const errorKey = { name: 'storeName', address: 'storeAddress', contactName: 'storeContact' }[field];
    if (errorKey) validation.clearFieldError(this, errorKey);
  },

  async saveStore() {
    if (!this.data.canManageStore || this.data.savingStore) return;
    const form = this.data.storeForm;
    const result = validation.collectErrors([
      { key: 'storeName', label: '门店名称', target: 'store-name', validate: () => !!String(form.name || '').trim() },
      { key: 'storeAddress', label: '门店地址', target: 'store-address', validate: () => !!String(form.address || '').trim() },
      { key: 'storeContact', label: '联系人', target: 'store-contact', validate: () => !!String(form.contactName || '').trim() }
    ], this.data);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '门店资料待完善' });
    }
    const scope = {
      storeId: getApp().globalData.store.id,
      employeeId: getApp().globalData.user.id
    };
    this.setData({ savingStore: true });
    try {
      const result = await api.updateStore({
        name: form.name.trim(),
        address: form.address.trim(),
        contactName: form.contactName.trim(),
        phone: String(form.phone || '').trim(),
        city: String(form.city || '').trim(),
        openingHours: String(form.openingHours || '').trim(),
        intro: String(form.intro || '').trim(),
        services: this.splitPublicList(form.servicesText),
        capabilities: this.splitPublicList(form.capabilitiesText),
        certificates: this.splitPublicList(form.certificatesText),
        certificateNoteDefault: String(form.certificateNoteDefault || '').trim()
      });
      const app = getApp();
      if (app.globalData.store.id !== scope.storeId || app.globalData.user.id !== scope.employeeId) return;
      const updated = Object.assign({}, app.globalData.store, result.store);
      app.setStore(updated);
      app.globalData.stores = (app.globalData.stores || []).map((item) => item.store.id === updated.id
        ? Object.assign({}, item, { store: Object.assign({}, item.store, result.store) })
        : item);
      this.setData({ store: updated, editingStore: false });
      this.fillStoreForm(updated);
      wx.showToast({ title: '门店资料已保存', icon: 'success' });
    } catch (error) {
      wx.showModal({ title: '保存失败', content: error.message || '请稍后重试', showCancel: false });
    } finally {
      this.setData({ savingStore: false });
    }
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
