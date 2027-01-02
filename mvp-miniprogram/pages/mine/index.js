Page({
  data: {
    storeName: '',
    ready: false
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
    this.setData({ storeName: (app.globalData.store && app.globalData.store.name) || '', ready: true });
  },

  onShow() {
    const app = getApp();
    if (app.globalData.bound) {
      const name = (app.globalData.store && app.globalData.store.name) || '';
      if (name !== this.data.storeName) this.setData({ storeName: name });
    }
  },

  goCustomers() {
    wx.navigateTo({ url: '/pages/customers/index' });
  },

  goDashboard() {
    wx.navigateTo({ url: '/pages/dashboard/index' });
  },

  goCompany() {
    wx.navigateTo({ url: '/pages/company/index' });
  },

  goRecipients() {
    wx.navigateTo({ url: '/pages/recipients/index' });
  }
});
