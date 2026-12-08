const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

const METHODS = [
  { key: 'wechat', label: '微信' },
  { key: 'alipay', label: '支付宝' },
  { key: 'cash', label: '现金' },
  { key: 'card', label: '银行卡' },
  { key: 'other', label: '其他' }
];

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function cents(value) {
  return Math.round((Number(value) || 0) * 100);
}

Page({
  data: {
    orderId: '',
    order: null,
    diagnosisOnly: false,
    authorizations: [],
    authorizationIndex: 0,
    quoteTotal: 0,
    quoteTotalText: '0.00',
    supplementTotalText: '0.00',
    inspectionDiscountText: '0.00',
    otherDiscountText: '0.00',
    discountReason: '',
    due: 0,
    dueText: '0.00',
    paidText: '',
    differenceReason: '',
    paymentMethods: METHODS,
    paymentMethod: 'wechat',
    note: '',
    submitting: false,
    canSettle: false
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canSettle: perm.settlementWrite });
  },

  onLoad(options) {
    this.setData({ orderId: options.id, diagnosisOnly: options.mode === 'diagnosis' });
    api.getOrder(options.id).then((order) => {
      const authorizations = order.diagnosticAuthorizations || [];
      const diagnosisOnly = options.mode === 'diagnosis' || !!order.cancelledAt && order.endType === 'diagnosis_only';
      const quoteTotal = diagnosisOnly
        ? (authorizations[0] ? authorizations[0].amount : 0)
        : ((order.amounts && order.amounts.quoteTotal) || 0);
      const settlement = order.settlement;
      this.setData({
        order,
        authorizations,
        diagnosisOnly,
        quoteTotal,
        quoteTotalText: yuan(quoteTotal),
        supplementTotalText: yuan(order.amounts && order.amounts.supplementTotal),
        inspectionDiscountText: settlement ? yuan(settlement.inspectionDiscount) : '0.00',
        otherDiscountText: settlement ? yuan(settlement.otherDiscount) : '0.00',
        discountReason: settlement ? settlement.discountReason : '',
        paidText: settlement ? yuan(settlement.paid) : yuan(quoteTotal),
        differenceReason: settlement ? settlement.differenceReason : '',
        note: settlement ? settlement.note : '',
        paymentMethod: settlement && settlement.paymentMethod ? settlement.paymentMethod : 'wechat'
      }, () => this.recalc());
    }).catch((error) => wx.showToast({ title: error.message || '结算单加载失败', icon: 'none' }));
  },

  onBack() {
    wx.navigateBack();
  },

  onInput(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const field = event.currentTarget.dataset.field;
    this.setData({ [field]: event.detail.value }, () => {
      if (['inspectionDiscountText', 'otherDiscountText'].includes(field)) this.recalc();
    });
  },

  selectMethod(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    this.setData({ paymentMethod: event.currentTarget.dataset.key });
  },

  selectAuthorization(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const index = Number(event.detail.value);
    const authorization = this.data.authorizations[index];
    if (!authorization) return;
    this.setData({
      authorizationIndex: index,
      quoteTotal: authorization.amount,
      quoteTotalText: yuan(authorization.amount),
      paidText: yuan(authorization.amount)
    }, () => this.recalc());
  },

  recalc() {
    const inspectionDiscount = cents(this.data.inspectionDiscountText);
    const otherDiscount = cents(this.data.otherDiscountText);
    const due = Math.max(0, this.data.quoteTotal - inspectionDiscount - otherDiscount);
    this.setData({ due, dueText: yuan(due) });
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    if (this.data.submitting) return;
    const inspectionDiscount = cents(this.data.inspectionDiscountText);
    const otherDiscount = cents(this.data.otherDiscountText);
    const paid = cents(this.data.paidText);
    if (inspectionDiscount + otherDiscount > this.data.quoteTotal) {
      wx.showToast({ title: '减免不能超过费用总额', icon: 'none' });
      return;
    }
    if (otherDiscount > 0 && !this.data.discountReason.trim()) {
      wx.showToast({ title: '其他减免请填写原因', icon: 'none' });
      return;
    }
    if (paid !== this.data.due && !this.data.differenceReason.trim()) {
      wx.showToast({ title: '实收与应收不一致请填写原因', icon: 'none' });
      return;
    }
    if (paid !== this.data.due) {
      wx.showToast({ title: '确认结清时实收必须等于应收', icon: 'none' });
      return;
    }
    const authorization = this.data.authorizations[this.data.authorizationIndex];
    this.setData({ submitting: true });
    api.settleOrder(this.data.orderId, {
      kind: this.data.diagnosisOnly ? 'diagnosis_only' : 'repair',
      diagnosticAuthorizationId: this.data.diagnosisOnly && authorization ? authorization.id : '',
      inspectionDiscount,
      otherDiscount,
      discountReason: this.data.discountReason.trim(),
      paid,
      paymentMethod: this.data.paymentMethod,
      differenceReason: this.data.differenceReason.trim(),
      note: this.data.note.trim(),
      confirmSettled: true
    }).then(() => {
      wx.showToast({ title: this.data.diagnosisOnly ? '诊断费已结清，工单结束' : '收款已确认', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 700);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '结算失败', icon: 'none' });
    });
  }
});
