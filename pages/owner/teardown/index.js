const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');

function dateText(value) {
  if (!value) return '';
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? formatDate(time, true) : '';
}

function sentenceLines(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const matches = raw.match(/[^。！？]+[。！？]?/g) || [raw];
  return matches.map((line) => line.trim()).filter(Boolean);
}

function decorateReport(report, quote) {
  if (!report) return null;
  const findings = (report.findings || []).map((item) => Object.assign({}, item, {
    finding: String(item.finding || '').trim(),
    photos: (item.photos || []).filter((photo) => !!photo.url)
  }));
  const reasonByPart = new Map();
  findings.forEach((item) => {
    if (item.part && item.reason) reasonByPart.set(item.part, item.reason);
  });
  const abnormalFindings = findings.filter((item) => item.result === 'abnormal');
  const normalFindings = findings.filter((item) => item.result !== 'abnormal');
  const authorizations = (report.authorizations || []).map((item) => {
    const rawParts = Array.isArray(item.parts) ? item.parts : [];
    const rawItems = Array.isArray(item.items) && item.items.length
      ? item.items
      : rawParts.map((part) => ({ part, reason: reasonByPart.get(part) || '' }));
    const authItems = rawItems
      .map((entry) => ({
        part: String((entry && entry.part) || '').trim(),
        reason: String((entry && entry.reason) || reasonByPart.get(entry && entry.part) || '').trim()
      }))
      .filter((entry) => entry.part);
    return Object.assign({}, item, {
      amountText: formatMoney(item.amount || 0),
      confirmedAtText: dateText(item.confirmedAt),
      partsText: rawParts.join('、'),
      items: authItems
    });
  });
  const quoteAvailable = !!(quote && quote.available);
  return Object.assign({}, report, {
    publishedAtText: dateText(report.publishedAt),
    vehicleText: [report.vehicle && report.vehicle.brand, report.vehicle && report.vehicle.model].filter(Boolean).join(' '),
    mileageText: report.vehicle && report.vehicle.mileage ? `${report.vehicle.mileage} 公里` : '',
    findings,
    abnormalFindings,
    normalFindings,
    noticeLines: sentenceLines(report.notice),
    quoteNote: quoteAvailable ? '维修项目及费用请在门店发送的报价单中逐项确认。' : '',
    unchecked: report.unchecked || [],
    authorizations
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
      const quote = result.quote || { available: false, text: '报价由门店另行提供。' };
      this.setData({
        report: decorateReport(result.report, quote),
        storePhone: result.storePhone || '',
        quote,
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
