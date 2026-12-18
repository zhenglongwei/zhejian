const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const validation = require('../../../utils/form-validation');

Page({
  data: {
    token: '', loading: true, error: '', detail: null, amountText: '', confirmedText: '',
    agreed: false, submitting: false,
    fieldErrors: {}, formErrors: [], formErrorVisible: false,
    formErrorTitle: '', formErrorSummary: '', formErrorFocus: ''
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '' });
    this.load();
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
  },

  onRetry() { this.load(); },

  load() {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    this.setData({ loading: true, error: '' });
    api.getOwnerDiagnosis(this.data.token).then((detail) => {
      const authorization = detail.authorization || {};
      this.setData({
        detail,
        amountText: formatMoney(authorization.amount || 0),
        confirmedText: authorization.confirmedAt
          ? formatDate(new Date(authorization.confirmedAt).getTime(), true)
          : '',
        loading: false
      });
    }).catch((error) => this.setData({ loading: false, error: error.message || '告知内容加载失败' }));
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
        key: 'agreed', label: '阅读确认', message: '请先勾选已阅读并同意告知内容', target: 'owner-diagnosis-agree'
      }], { title: '请先确认告知内容', toast: false });
    }
    wx.showModal({
      title: '确认已阅读并同意？',
      content: `本次确认只针对告知中的诊断/拆检范围、费用和风险，不代表同意后续维修项目。确认后这笔 ${this.data.amountText} 的费用按页面所列约定执行。`,
      confirmText: '确认告知',
      success: (result) => {
        if (!result.confirm) return;
        this.setData({ submitting: true });
        api.confirmOwnerDiagnosis(this.data.token).then(() => {
          wx.showToast({ title: '已确认', icon: 'success' });
          this.load();
        }).catch((error) => wx.showToast({ title: error.message || '确认失败，请重试', icon: 'none', duration: 2600 }))
          .finally(() => this.setData({ submitting: false }));
      }
    });
  },

  callStore() {
    const phone = this.data.detail && this.data.detail.storePhone;
    if (phone) wx.makePhoneCall({ phoneNumber: String(phone) });
  },

  onShareAppMessage() {
    return {
      title: `诊断/拆检费用告知 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/diagnosis/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
