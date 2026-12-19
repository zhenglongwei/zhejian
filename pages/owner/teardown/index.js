const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');

function dateText(value) {
  if (!value) return '';
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? formatDate(time, true) : '';
}

function decorateReport(report) {
  if (!report) return null;
  return Object.assign({}, report, {
    publishedAtText: dateText(report.publishedAt),
    vehicleText: [report.vehicle && report.vehicle.brand, report.vehicle && report.vehicle.model].filter(Boolean).join(' '),
    mileageText: report.vehicle && report.vehicle.mileage ? `${report.vehicle.mileage} 公里` : '',
    findings: (report.findings || []).map((item) => Object.assign({}, item, {
      photos: (item.photos || []).filter((photo) => !!photo.url)
    })),
    unchecked: report.unchecked || [],
    authorizations: (report.authorizations || []).map((item) => Object.assign({}, item, {
      amountText: formatMoney(item.amount || 0),
      confirmedAtText: dateText(item.confirmedAt),
      partsText: (item.parts || []).join('、')
    }))
  });
}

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
    api.getOwnerTeardownReport(this.data.token).then((result) => {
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

  previewPhoto(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const urls = (this.data.report && this.data.report.findings || [])
      .reduce((list, item) => list.concat((item.photos || []).map((photo) => photo.url)), [])
      .filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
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
      title: `拆检报告 · ${this.data.report && this.data.report.vehicle ? this.data.report.vehicle.plate : '辙见'}`,
      path: `/pages/owner/teardown/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
