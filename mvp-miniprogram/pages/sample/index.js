Page({
  data: {
    bound: false
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    this.setData({ bound: !!app.globalData.bound });
  },

  onShow() {
    const app = getApp();
    const bound = !!app.globalData.bound;
    if (bound !== this.data.bound) this.setData({ bound });
  },

  goWrite() {
    if (!this.data.bound) {
      wx.navigateTo({ url: '/pages/bind/index?redirect=case' });
      return;
    }
    wx.switchTab({ url: '/pages/index/index' });
  }
});
