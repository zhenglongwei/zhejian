const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { decorateReport } = require('../../../utils/precheck-report');
const validation = require('../../../utils/form-validation');

// 合并包：预检报告、拆检方案、拆检报价一次呈现，车主一次确认即完成拆检授权。
Page({
  data: {
    token: '',
    loading: true,
    error: '',
    detail: null,
    precheckReport: null,
    teardownHistory: [],
    reportExpanded: false,
    historyExpanded: false,
    amountText: '',
    confirmedText: '',
    agreed: false,
    submitting: false,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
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
    api.getOwnerPackage(this.data.token).then((detail) => {
      const authorization = detail.authorization || {};
      this.setData({
        detail,
        precheckReport: decorateReport(detail.precheckReport),
        teardownHistory: detail.teardownHistory || [],
        reportExpanded: false,
        historyExpanded: false,
        amountText: formatMoney(authorization.amount || 0),
        confirmedText: authorization.confirmedAt
          ? formatDate(new Date(authorization.confirmedAt).getTime(), true)
          : '',
        loading: false
      });
    }).catch((error) => {
      this.setData({ loading: false, error: error.message || '内容加载失败' });
    });
  },

  toggleReport() {
    if (!this.data.precheckReport) return;
    this.setData({ reportExpanded: !this.data.reportExpanded });
  },

  toggleHistory() {
    if (!this.data.teardownHistory.length) return;
    this.setData({ historyExpanded: !this.data.historyExpanded });
  },

  previewPhoto(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const urls = (this.data.teardownHistory || []).reduce((list, item) => {
      return list.concat((item.photos || []).map((photo) => photo.url));
    }, []).filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  toggleAgree() {
    if (!this.data.detail || !this.data.detail.canConfirm || this.data.submitting) return;
    this.setData({ agreed: !this.data.agreed });
    if (this.data.agreed) validation.clearFieldError(this, 'agreed');
  },

  closeFormErrors() { validation.closeErrors(this); },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  confirm() {
    if (this.data.submitting) return;
    if (!this.data.agreed) {
      return validation.showErrors(this, [{
        key: 'agreed', label: '阅读确认', message: '请先勾选已阅读并同意拆检方案与费用', target: 'owner-package-agree'
      }], { title: '请先确认拆检方案与费用', toast: false });
    }
    this.setData({ submitting: true });
    api.confirmOwnerPackage(this.data.token, { confirmed: true }).then(() => {
      wx.showToast({ title: '已确认授权', icon: 'success' });
      this.setData({ agreed: false });
      this.load();
    }).catch((error) => {
      wx.showToast({ title: error.message || '确认失败，请重试', icon: 'none', duration: 2600 });
    }).finally(() => this.setData({ submitting: false }));
  },

  callStore() {
    const phone = this.data.detail && this.data.detail.storePhone;
    if (phone) wx.makePhoneCall({ phoneNumber: String(phone) });
  },

  onShareAppMessage() {
    return {
      title: `检查报告与拆检方案 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/package/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
