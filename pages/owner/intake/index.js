const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const validation = require('../../../utils/form-validation');

Page({
  data: {
    token: '',
    loading: true,
    refreshing: false,
    error: '',
    detail: null,
    photos: [],
    authorizations: [],
    mileageText: '',
    expectedText: '',
    confirmedAtText: '',
    agreed: false,
    name: '',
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

  onRefresh() {
    this.setData({ refreshing: true });
    this.load(true);
  },

  load(silent) {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    if (!silent) this.setData({ loading: true, error: '' });
    api.getOwnerIntake(this.data.token).then((detail) => {
      this.setData({
        detail,
        photos: detail.photos || [],
        authorizations: (detail.authorizations || []).map((item) => ({
          ...item,
          amountText: formatMoney(item.amount),
          confirmedAtText: item.confirmedAt ? formatDate(new Date(item.confirmedAt).getTime(), true) : '',
          channelText: item.channelLabel || (item.confirmChannel === 'owner_link'
            ? '车主通过专属链接确认'
            : (item.confirmChannel === 'staff_recorded' ? '店员已核对线下确认' : '历史线下记录 / 原始记录待核'))
        })),
        mileageText: detail.intake.mileage ? Number(detail.intake.mileage).toLocaleString('en-US') + ' km' : '未登记',
        expectedText: detail.intake.expectedDeliveryAt ? formatDate(new Date(detail.intake.expectedDeliveryAt).getTime(), true) : '待定',
        confirmedAtText: detail.confirmedAt ? formatDate(new Date(detail.confirmedAt).getTime(), true) : '',
        agreed: detail.status === 'confirmed',
        loading: false,
        refreshing: false,
        error: ''
      });
    }).catch((error) => {
      this.setData({ loading: false, refreshing: false, error: error.message || '接车资料加载失败' });
    });
  },

  toggleAgree() {
    if (!this.data.detail || !this.data.detail.canConfirm || this.data.submitting) return;
    this.setData({ agreed: !this.data.agreed });
    if (this.data.agreed) validation.clearFieldError(this, 'agreed');
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  onNameInput(event) {
    this.setData({ name: event.detail.value });
  },

  previewPhoto(event) {
    const current = event.currentTarget.dataset.url;
    if (!current) return;
    const urls = this.data.photos.map((photo) => photo.url).filter(Boolean);
    wx.previewImage({ current, urls });
  },

  callStore() {
    const phone = this.data.detail && this.data.detail.storePhone;
    if (!phone) {
      wx.showToast({ title: '门店暂未登记电话', icon: 'none' });
      return;
    }
    wx.makePhoneCall({ phoneNumber: String(phone).replace(/[^0-9+\-]/g, ''), fail() {} });
  },

  submit() {
    const detail = this.data.detail;
    if (!detail || !detail.canConfirm || this.data.submitting) return;
    if (!this.data.agreed) {
      return validation.showErrors(this, [{
        key: 'agreed',
        label: '核对确认',
        message: '请先勾选“已核对车况与随车物品”',
        target: 'owner-intake-agree'
      }], { title: '请先完成核对确认', toast: false });
    }
    wx.showModal({
      title: '确认接车资料？',
      content: '确认仅代表已核对当前车况、里程油量、随车物品和已有费用授权；维修报价仍需另行确认。',
      confirmText: '确认无误',
      success: (result) => {
        if (!result.confirm) return;
        this.setData({ submitting: true });
        api.confirmOwnerIntake(this.data.token, {
          confirmed: true,
          expectedHash: detail.currentHash,
          name: this.data.name.trim()
        }).then((updated) => {
          this.setData({
            detail: updated,
            agreed: true,
            confirmedAtText: updated.confirmedAt ? formatDate(new Date(updated.confirmedAt).getTime(), true) : ''
          });
          wx.showToast({ title: '接车资料已确认', icon: 'success' });
          this.load(true);
        }).catch((error) => wx.showToast({ title: error.message || '确认失败，请刷新后重试', icon: 'none', duration: 2800 }))
          .finally(() => this.setData({ submitting: false }));
      }
    });
  },

  onShareAppMessage() {
    return {
      title: `接车确认 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/intake/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
