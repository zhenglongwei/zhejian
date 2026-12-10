const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');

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
    signedText: '',
    deliveredText: '',
    settledText: '',
    oldPartsText: '',
    paymentText: '',
    agreedRead: false,
    signing: false,
    submitting: false,
    hasSignature: false,
    signaturePath: ''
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
  },

  openSign() {
    if (!this.data.agreedRead) {
      wx.showToast({ title: '请先勾选已阅读并确认报告', icon: 'none' });
      return;
    }
    this.setData({ signing: true, hasSignature: false, signaturePath: '' });
    setTimeout(() => this.initCanvas(), 80);
  },

  closeSign() {
    if (this.data.submitting) return;
    this.setData({ signing: false });
  },

  noop() {},

  initCanvas() {
    const query = wx.createSelectorQuery().in(this);
    query.select('#signatureCanvas').fields({ node: true, size: true }).exec((res) => {
      if (!res || !res[0] || !res[0].node) return;
      const canvas = res[0].node;
      const ctx = canvas.getContext('2d');
      const dpr = (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()).pixelRatio || 2;
      canvas.width = res[0].width * dpr;
      canvas.height = res[0].height * dpr;
      ctx.scale(dpr, dpr);
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#173F32';
      this._canvas = canvas;
      this._ctx = ctx;
      this._drawing = false;
      this._hasInk = false;
      this._canvasWidth = res[0].width;
      this._canvasHeight = res[0].height;
    });
  },

  canvasPoint(event) {
    const touch = event.touches && event.touches[0] || event.changedTouches && event.changedTouches[0];
    if (!touch) return null;
    return { x: touch.x, y: touch.y };
  },

  startDraw(event) {
    const point = this.canvasPoint(event);
    if (!point || !this._ctx) return;
    this._drawing = true;
    this._ctx.beginPath();
    this._ctx.moveTo(point.x, point.y);
  },

  moveDraw(event) {
    if (!this._drawing || !this._ctx) return;
    const point = this.canvasPoint(event);
    if (!point) return;
    this._ctx.lineTo(point.x, point.y);
    this._ctx.stroke();
    if (!this._hasInk) {
      this._hasInk = true;
      this.setData({ hasSignature: true });
    }
  },

  endDraw() {
    this._drawing = false;
  },

  clearSignature() {
    if (!this._ctx || !this._canvas) return;
    this._ctx.clearRect(0, 0, this._canvasWidth, this._canvasHeight);
    this._hasInk = false;
    this.setData({ hasSignature: false, signaturePath: '' });
  },

  submitSignature() {
    if (this.data.submitting || !this._hasInk || !this._canvas) return;
    this.setData({ submitting: true });
    wx.canvasToTempFilePath({
      canvas: this._canvas,
      fileType: 'png',
      quality: 1,
      success: (result) => {
        api.signOwnerReport(this.data.token, result.tempFilePath, true).then(() => {
          wx.showToast({ title: '已确认交车', icon: 'success' });
          this.setData({ signing: false, agreedRead: false });
          this.load();
        }).catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 }))
          .finally(() => this.setData({ submitting: false }));
      },
      fail: () => {
        this.setData({ submitting: false });
        wx.showToast({ title: '签名生成失败，请重试', icon: 'none' });
      }
    }, this);
  },

  onShareAppMessage() {
    return {
      title: `交车报告 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/report/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
