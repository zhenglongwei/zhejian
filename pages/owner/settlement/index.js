const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');

function formatSignedMoney(cents) {
  const value = Number(cents) || 0;
  return value < 0 ? '-' + formatMoney(Math.abs(value)) : formatMoney(value);
}

Page({
  data: {
    token: '',
    loading: true,
    refreshing: false,
    error: '',
    settlement: null,
    feeGroups: [],
    items: [],
    unprocessed: [],
    pendingItems: [],
    dueText: '¥0',
    paidText: '¥0',
    settledAtText: '',
    notifiedAtText: '',
    discountReason: '',
    differenceReason: '',
    paymentMethodText: '',
    paymentNote: '',
    submitting: false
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
    api.getOwnerSettlement(this.data.token).then((settlement) => {
      const payment = settlement.payment || {};
      this.setData({
        settlement,
        feeGroups: (settlement.feeGroups || []).map((group) => ({
          ...group,
          isDiscount: group.amount < 0,
          amountText: formatSignedMoney(group.amount)
        })),
        items: (settlement.items || []).map((item) => ({
          ...item,
          amountText: formatMoney(item.amount),
          feeSplitText: item.feeSplit
            ? `配件/材料 ${formatMoney(item.feeSplit.partsFee)} · 工时 ${formatMoney(item.feeSplit.laborFee)}${item.feeSplit.otherFee ? ` · 其他 ${formatMoney(item.feeSplit.otherFee)}` : ''}`
            : '',
          completedAtText: item.completedAt ? formatDate(new Date(item.completedAt).getTime(), true) : ''
        })),
        unprocessed: settlement.unprocessed || [],
        pendingItems: (settlement.pendingItems || []).map((item) => ({
          ...item,
          amountText: formatMoney(item.amount)
        })),
        dueText: formatMoney(settlement.amounts && settlement.amounts.due),
        paidText: formatMoney(settlement.amounts && settlement.amounts.paid),
        settledAtText: payment.settledAt ? formatDate(new Date(payment.settledAt).getTime(), true) : '',
        notifiedAtText: settlement.notifiedAt ? formatDate(new Date(settlement.notifiedAt).getTime(), true) : '',
        discountReason: payment.discountReason || '',
        discountBasis: (settlement.items || []).filter((item) => item.kind === 'inspection' && item.feeTerms).map((item) => item.feeTerms).join('；'),
        differenceReason: payment.differenceReason || '',
        paymentMethodText: payment.methodLabel || '',
        loading: false,
        refreshing: false,
        error: ''
      });
    }).catch((error) => {
      this.setData({ loading: false, refreshing: false, error: error.message || '结算单加载失败' });
    });
  },

  onPaymentNoteInput(event) {
    this.setData({ paymentNote: event.detail.value });
  },

  callStore() {
    const phone = this.data.settlement && this.data.settlement.storePhone;
    if (!phone) {
      wx.showToast({ title: '门店暂未登记电话', icon: 'none' });
      return;
    }
    wx.makePhoneCall({ phoneNumber: String(phone).replace(/[^0-9+\-]/g, ''), fail() {} });
  },

  notifyPaid() {
    if (!this.data.settlement || !this.data.settlement.canNotify || this.data.submitting) return;
    wx.showModal({
      title: '已在门店付款？',
      content: '提交后仅提醒门店核对收款，不会直接把账单变为已结清。请保留付款凭证。',
      confirmText: '确认告知',
      editable: true,
      placeholderText: '付款方式、时间等备注（选填）',
      success: (result) => {
        if (!result.confirm) return;
        this.submitNotice(String(result.content || '').trim());
      }
    });
  },

  submitNotice(note) {
    this.setData({ submitting: true });
    api.notifyOwnerPayment(this.data.token, { note }).then((settlement) => {
      const payment = settlement.payment || {};
      this.setData({
        settlement,
        notifiedAtText: settlement.notifiedAt ? formatDate(new Date(settlement.notifiedAt).getTime(), true) : '',
        paymentNote: ''
      });
      wx.showToast({ title: '已告知门店核账', icon: 'success' });
    }).catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 }))
      .finally(() => this.setData({ submitting: false }));
  },

  onShareAppMessage() {
    return {
      title: `结算确认 · ${this.data.settlement ? this.data.settlement.plate : '辙见'}`,
      path: `/pages/owner/settlement/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
