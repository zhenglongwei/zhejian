const api = require('../../services/api');
const { formatMoney, formatDate } = require('../../utils/format');
const { lineAmountCents } = require('../../utils/quote-line');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

Page({
  data: {
    orderId: '',
    quoteId: '',
    mode: 'face',
    modeLabel: '当面确认',
    order: null,
    quote: null,
    quoteKind: 'main',
    quoteTitle: '维修报价',
    lines: [],
    totalText: '¥0',
    hasInspectionFee: false,
    confirmed: false,
    rejected: false,
    confirmedText: '',
    submitting: false,
    canConfirm: false
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canConfirm: perm.quoteConfirm });
  },

  onBack() {
    wx.navigateBack();
  },

  onLoad(options) {
    const mode = options.mode || 'face';
    this.setData({
      orderId: options.id,
      quoteId: options.quoteId || '',
      mode,
      modeLabel: mode === 'face' ? '当面确认' : '车主确认'
    });
    api.getOrder(options.id).then((order) => {
      const quotes = order.quotes;
      const sorted = quotes.slice().sort((a, b) => a.version - b.version);
      const quote = quotes.find((item) => item.id === options.quoteId)
        || sorted.filter((item) => item.kind !== 'supplement' && item.status === 'sent').slice(-1)[0]
        || sorted.filter((item) => item.kind === 'supplement' && item.status === 'sent').slice(-1)[0]
        || order.mainQuote;
      this.applyQuote(order, quote);
    });
  },

  applyQuote(order, quote) {
    if (!quote) {
      wx.showToast({ title: '报价不存在', icon: 'none' });
      return;
    }
    const sourceLabels = { store: '门店提供', customer: '车主自带', other: '其他来源' };
    const lines = (quote.lines || []).map((line) => Object.assign({}, line, {
      displayName: line.kind === 'inspection' ? '深度诊断/拆检费' : line.name,
      unit: line.unit || '',
      amountText: lineAmountCents(line.qty, line.price) === 0 ? '免费' : formatMoney(lineAmountCents(line.qty, line.price)),
      feeSplitText: line.feeSplit
        ? `配件 ${formatMoney(line.feeSplit.partsFee)} · 工时 ${formatMoney(line.feeSplit.laborFee)} · 其他 ${formatMoney(line.feeSplit.otherFee)}`
        : '',
      partSourceText: sourceLabels[line.partSource] || '未注明'
    }));
    this.setData({
      order,
      quote,
      quoteKind: quote.kind || 'main',
      quoteTitle: quote.kind === 'supplement' ? '增项报价确认' : '维修报价确认',
      lines,
      totalText: formatMoney(quote.total),
      hasInspectionFee: lines.some((line) => line.kind === 'inspection'),
      confirmed: quote.status === 'confirmed',
      rejected: quote.status === 'rejected',
      confirmedText: quote.confirmedAt ? formatDate(quote.confirmedAt, true) : '',
      canConfirm: this.data.perm ? this.data.perm.quoteConfirm : false
    });
  },

  confirm() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    if (this.data.submitting || this.data.confirmed) return;
    if (this.data.mode === 'face') {
      wx.showModal({
        title: '确认由门店代车主操作？',
        content: '请确认车主已到店，或已通过电话/微信明确同意。提交后将记录为“门店当面确认”，报价随即锁定。',
        confirmText: '确认',
        cancelText: '再核对',
        success: (result) => {
          if (result.confirm) this.submitConfirm();
        },
        fail: () => wx.showToast({ title: '弹窗未打开，请重试', icon: 'none' })
      });
      return;
    }
    this.submitConfirm();
  },

  submitConfirm() {
    if (this.data.submitting || this.data.confirmed) return;
    this.setData({ submitting: true });
    const request = this.data.quoteId || this.data.quote.id
      ? api.confirmQuoteById(this.data.orderId, this.data.quote.id)
      : api.confirmQuote(this.data.orderId);
    request.then((order) => {
      const quote = (order.quotes || []).find((item) => item.id === this.data.quote.id) || this.data.quote;
      this.applyQuote(order, Object.assign({}, quote, { status: 'confirmed', confirmedAt: Date.now() }));
      this.setData({ submitting: false });
      wx.showToast({ title: this.data.quoteKind === 'supplement' ? '增项已同意' : '车主已确认', icon: 'success' });
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '确认失败', icon: 'none' });
    });
  },

  reject() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    if (this.data.submitting || this.data.confirmed) return;
    wx.showModal({
      title: this.data.quoteKind === 'supplement' ? '本次不处理增项？' : '不接受这张报价？',
      editable: true,
      placeholderText: '请填写原因，便于后续跟进',
      confirmText: '不接受',
      success: (res) => {
        if (!res.confirm) return;
        const reason = (res.content || '').trim() || (this.data.quoteKind === 'supplement' ? '本次不处理，后续观察' : '车主暂不接受报价');
        api.rejectQuote(this.data.orderId, this.data.quote.id, reason).then((order) => {
          const quote = (order.quotes || []).find((item) => item.id === this.data.quote.id)
            || Object.assign({}, this.data.quote, { status: 'rejected', reason });
          this.applyQuote(order, quote);
          wx.showToast({ title: '已记录', icon: 'none' });
        }).catch((error) => wx.showToast({ title: error.message || '操作失败', icon: 'none' }));
      }
    });
  },

  goSettlement() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    wx.redirectTo({ url: '/pages/settlement/index?id=' + this.data.orderId + '&mode=diagnosis' });
  },

  back() {
    wx.navigateBack();
  }
});
