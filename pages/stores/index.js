const auth = require('../../services/auth');
const { roleLabels } = require('../../constants/permissions');

Page({
  data: { stores: [], currentStoreId: '', switching: '', isMock: false },

  onShow() {
    const app = getApp();
    const stores = (app.globalData.stores || []).map((item) => ({
      employeeId: item.employeeId,
      name: item.store.name,
      address: item.store.address,
      certificationStatus: item.store.certificationStatus || 'none',
      roleText: roleLabels(item.roles).join(' / '),
      current: item.store.id === app.globalData.store.id
    }));
    if (!stores.length && app.globalData.store.id) {
      stores.push({
        employeeId: app.globalData.user.id,
        name: app.globalData.store.name,
        address: app.globalData.store.address,
        certificationStatus: app.globalData.store.certificationStatus || 'none',
        roleText: app.globalData.user.roleLabel || '',
        current: true
      });
    }
    this.setData({ stores, currentStoreId: app.globalData.store.id, isMock: app.globalData.authMode === 'mock' });
  },

  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/mine/index' }) });
  },

  async switchStore(event) {
    const employeeId = event.currentTarget.dataset.id;
    if (!employeeId || employeeId === getApp().globalData.user.id || this.data.switching) return;
    this.setData({ switching: employeeId });
    try {
      await auth.switchStore(employeeId);
      wx.showToast({ title: '已切换门店', icon: 'success' });
      setTimeout(() => wx.reLaunch({ url: '/pages/workbench/index' }), 400);
    } catch (error) {
      wx.showModal({ title: '切换失败', content: error.message || '请稍后重试', showCancel: false });
      this.setData({ switching: '' });
    }
  },

  createStore() {
    wx.navigateTo({ url: '/pages/onboarding/index?mode=register' });
  }
});
