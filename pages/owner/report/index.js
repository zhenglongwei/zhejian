const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const validation = require('../../../utils/form-validation');

const OLD_PARTS = { take: '车主带走', keep: '门店留存', mixed: '按各项目登记', not_applicable: '无旧件 / 不适用', none: '无旧件 / 不涉及' };
const PAYMENTS = { cash: '现金', wechat: '微信', alipay: '支付宝', card: '银行卡', other: '其他方式' };
const DECISION_TEXT = { defer: '暂缓', reject: '不做', observe: '暂时不用管' };

Page({
  data: {
    token: '',
    loading: true,
    error: '',
    detail: null,
    report: null,
    sections: [],
    completed: [],
    unprocessed: [],
    photos: [],
    amounts: null,
    feeItems: [],
    feeGroups: [],
    signedText: '',
    deliveredText: '',
    settledText: '',
    oldPartsText: '',
    paymentText: '',
    agreedRead: false,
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
  },

  onShow() {
    if (this.data.token && !this._loadedOnce) this.load();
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
    api.getOwnerReport(this.data.token).then((detail) => {
      this._loadedOnce = true;
      const report = detail.report;
      if (!report) {
        this.setData({ detail, loading: false });
        return;
      }
      const amounts = {
        ...report.amounts,
        quoteTotalText: formatMoney(report.amounts.quoteTotal),
        inspectionDiscountText: formatMoney(report.amounts.inspectionDiscount),
        otherDiscountText: formatMoney(report.amounts.otherDiscount),
        discountText: formatMoney(report.amounts.inspectionDiscount + report.amounts.otherDiscount),
        dueText: formatMoney(report.amounts.due),
        paidText: formatMoney(report.amounts.paid)
      };
      this.setData({
        detail,
        report,
        amounts,
        feeGroups: (report.feeGroups || []).map((group) => ({
          ...group,
          isDiscount: group.amount < 0,
          amountText: (group.amount < 0 ? '−' : '') + formatMoney(Math.abs(group.amount))
        })),
        feeItems: (report.feeItems || []).map((item) => ({
          ...item,
          amountText: formatMoney(item.amount),
          feeSplitText: item.feeSplit
            ? `配件/材料 ${formatMoney(item.feeSplit.partsFee)} · 工时 ${formatMoney(item.feeSplit.laborFee)}${item.feeSplit.otherFee ? ` · 其他 ${formatMoney(item.feeSplit.otherFee)}` : ''}`
            : ''
        })),
        sections: report.sections || [],
        completed: report.completed || [],
        unprocessed: (report.unprocessed || []).map((item) => ({
          ...item,
          decisionText: DECISION_TEXT[item.decision] || '本次未处理'
        })),
        photos: report.deliveryPhotos || [],
        signedText: report.ownerSignedAt ? formatDate(new Date(report.ownerSignedAt).getTime(), true) : '',
        deliveredText: report.deliveredAt ? formatDate(new Date(report.deliveredAt).getTime(), true) : '',
        settledText: report.settlement && report.settlement.settledAt
          ? formatDate(new Date(report.settlement.settledAt).getTime(), true)
          : '',
        oldPartsText: OLD_PARTS[report.oldParts] || '以门店现场交接记录为准',
        paymentText: report.settlement ? (PAYMENTS[report.settlement.paymentMethod] || '门店登记方式') : '',
        loading: false
      });
    }).catch((error) => this.setData({ loading: false, error: error.message || '报告加载失败' }));
  },

  previewPhoto(event) {
    const current = event.currentTarget.dataset.url;
    const urls = this.data.photos.map((photo) => photo.url).filter(Boolean);
    if (current && urls.length) wx.previewImage({ current, urls });
  },

  previewSignature() {
    if (this.data.report && this.data.report.ownerSignatureUrl) {
      wx.previewImage({ urls: [this.data.report.ownerSignatureUrl] });
    }
  },

  toggleAgreed() {
    if (!this.data.report || this.data.report.ownerSignedAt) return;
    this.setData({ agreedRead: !this.data.agreedRead });
    if (this.data.agreedRead) validation.clearFieldError(this, 'agreedRead');
  },

  closeFormErrors() { validation.closeErrors(this); },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  submitConfirmation() {
    if (this.data.submitting || !this.data.report || this.data.report.ownerSignedAt) return;
    if (!this.data.agreedRead) {
      return validation.showErrors(this, [{
        key: 'agreedRead', label: '阅读确认', message: '请先勾选已阅读并确认报告', target: 'owner-report-agree'
      }], { title: '请先确认报告内容', toast: false });
    }
    this.setData({ submitting: true });
    api.confirmOwnerReport(this.data.token, { confirmed: true }).then(() => {
      wx.showToast({ title: '已确认交车', icon: 'success' });
      this.setData({ agreedRead: false });
      this.load();
    }).catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 }))
      .finally(() => this.setData({ submitting: false }));
  },

  onShareAppMessage() {
    return {
      title: `交车报告 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/report/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
