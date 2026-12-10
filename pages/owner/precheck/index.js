const api = require('../../../services/api');
const { decorateReport } = require('../../../utils/precheck-report');

Page({
  data: {
    token: '',
    loading: true,
    error: '',
    report: null,
    storePhone: '',
    quote: { available: false, text: '' }
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '' });
    this.load();
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
  },

  onRetry() {
    this.load();
  },

  load() {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    this.setData({ loading: true, error: '' });
    api.getOwnerPrecheckReport(this.data.token).then((result) => {
      this.setData({
        report: decorateReport(result.report),
        storePhone: result.storePhone || '',
        quote: result.quote || { available: false, text: '报价由门店另行提供。' },
        loading: false
      });
    }).catch((error) => {
      this.setData({
        loading: false,
        error: error.message || '报告加载失败，链接可能已过期，请联系门店重新发送'
      });
    });
  },

  callStore() {
    const phone = this.data.storePhone
      || (this.data.report && this.data.report.store && this.data.report.store.phone);
    if (!phone) {
      wx.showToast({ title: '门店暂未登记电话，请通过微信联系', icon: 'none' });
      return;
    }
    wx.makePhoneCall({ phoneNumber: String(phone) });
  },

  onShareAppMessage() {
    return {
      title: `车辆检查报告 · ${this.data.report && this.data.report.vehicle ? this.data.report.vehicle.plate : '辙见'}`,
      path: `/pages/owner/precheck/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
