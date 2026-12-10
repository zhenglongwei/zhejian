const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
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

function diagnosisNoteRequired(order, diagnosisOnly) {
  if (!diagnosisOnly || !order) return false;
  const mainQuotes = (order.quotes || []).filter((quote) => (quote.kind || 'main') !== 'supplement');
  const hasConfirmedMain = mainQuotes.some((quote) => quote.status === 'confirmed');
  const hasDecision = mainQuotes.some((quote) => ['sent', 'rejected'].includes(quote.status));
  // 与后端 settle 保持一致：已确认过维修方案，或尚无任何报价决策时，
  // 改走仅诊断结束必须留下车主决定与复原交接说明。
  return hasConfirmedMain || !hasDecision;
}

function diagnosisCandidates(order) {
  const quotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  const quoteFees = quotes.flatMap((quote) => (quote.lines || [])
    .filter((line) => line.kind === 'inspection' && (line.decision || 'agree') === 'agree')
    .map((line) => ({
      key: `quote:${quote.id}:${line.id}`,
      source: 'quote',
      authorizationId: '',
      quoteId: quote.id,
      quoteLineId: line.id,
      amount: line.qty * line.price,
      label: `已确认报价 V${quote.version} · ${line.feeTerms || '诊断/拆检费'}`,
      feeTerms: line.feeTerms || ''
    })));
  const authorizations = (order.diagnosticAuthorizations || [])
    .filter((item) => item.status === 'confirmed')
    .map((item) => ({
      key: `authorization:${item.id}`,
      source: 'authorization',
      authorizationId: item.id,
      quoteId: '',
      quoteLineId: '',
      amount: item.amount,
      label: `${item.kind === 'disassembly' ? '拆检' : '深度诊断'}事前授权 · ${item.feeTerms}`,
      feeTerms: item.feeTerms || ''
    }));
  return quoteFees.concat(authorizations);
}

Page({
  data: {
    orderId: '',
    order: null,
    diagnosisOnly: false,
    diagnosisNoteRequired: false,
    diagnosisNoteLabel: '',
    diagnosisNoteHint: '',
    authorizations: [],
    diagnosisCandidates: [],
    diagnosisCandidateIndex: 0,
    diagnosisBasisLabel: '',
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
    this.draft = orderDraft.create(this, {
      node: 'settlement',
      keys: ['inspectionDiscountText', 'otherDiscountText', 'discountReason', 'paidText', 'differenceReason', 'paymentMethod', 'note'],
      getOrder: () => this.data.order,
      isLocked: () => !!(this.data.order && this.data.order.settlement && this.data.order.settlement.status === 'settled')
    });
    api.getOrder(options.id).then((order) => {
      const authorizations = order.diagnosticAuthorizations || [];
      const candidates = diagnosisCandidates(order);
      const settlement = order.settlement;
      const diagnosisOnly = options.mode === 'diagnosis'
        || (settlement && settlement.kind === 'diagnosis_only')
        || (!!order.cancelledAt && order.endType === 'diagnosis_only');
      const selectedCandidate = (settlement && settlement.diagnosisQuoteLineId
        ? candidates.find((item) => item.quoteLineId === settlement.diagnosisQuoteLineId)
        : null)
        || (settlement && settlement.diagnosticAuthorizationId
          ? candidates.find((item) => item.authorizationId === settlement.diagnosticAuthorizationId)
          : null)
        || candidates[0]
        || null;
      const selectedCandidateIndex = selectedCandidate ? candidates.indexOf(selectedCandidate) : 0;
      const quoteTotal = diagnosisOnly
        ? (selectedCandidate ? selectedCandidate.amount : 0)
        : ((order.amounts && order.amounts.quoteTotal) || 0);
      const noteRequired = diagnosisNoteRequired(order, diagnosisOnly);
      const hasConfirmedMain = (order.quotes || []).some((quote) => (quote.kind || 'main') !== 'supplement' && quote.status === 'confirmed');
      this.setData({
        order,
        authorizations,
        diagnosisCandidates: candidates,
        diagnosisCandidateIndex: selectedCandidateIndex,
        diagnosisBasisLabel: selectedCandidate ? selectedCandidate.label : '没有已确认的报价内诊断费或事前授权',
        diagnosisOnly,
        diagnosisNoteRequired: noteRequired,
        diagnosisNoteLabel: noteRequired ? '放弃维修与车辆复原说明（必填）' : '放弃维修与车辆复原说明',
        diagnosisNoteHint: noteRequired
          ? (hasConfirmedMain
            ? '车主曾确认维修方案；本次改只结诊断/拆检费，请写清双方新的决定和车辆复原交接情况。'
            : '尚未向车主发出报价；请写清车主本次不维修的决定，以及车辆检查、拆装后的复原情况。')
          : '',
        quoteTotal,
        quoteTotalText: yuan(quoteTotal),
        supplementTotalText: yuan(order.amounts && order.amounts.supplementTotal),
        inspectionDiscountText: settlement ? yuan(settlement.inspectionDiscount) : '0.00',
        otherDiscountText: settlement ? yuan(settlement.otherDiscount) : '0.00',
        discountReason: settlement ? (settlement.discountReason || '') : '',
        paidText: settlement ? yuan(settlement.paid) : yuan(quoteTotal),
        differenceReason: settlement ? (settlement.differenceReason || '') : '',
        note: settlement ? (settlement.note || '') : '',
        paymentMethod: settlement && settlement.paymentMethod ? settlement.paymentMethod : 'wechat'
      }, () => {
        this.recalc();
        if (this.draft.apply()) {
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的结算内容', icon: 'none', duration: 2000 });
        }
      });
    }).catch((error) => wx.showToast({ title: error.message || '结算单加载失败', icon: 'none' }));
  },

  onBack() {
    wx.navigateBack();
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  onInput(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const field = event.currentTarget.dataset.field;
    this.setData({ [field]: event.detail.value }, () => {
      if (['inspectionDiscountText', 'otherDiscountText'].includes(field)) this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  selectMethod(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    this.setData({ paymentMethod: event.currentTarget.dataset.key });
    if (this.draft) this.draft.schedule();
  },

  selectAuthorization(event) {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const index = Number(event.detail.value);
    const candidate = this.data.diagnosisCandidates[index];
    if (!candidate) return;
    this.setData({
      diagnosisCandidateIndex: index,
      diagnosisBasisLabel: candidate.label,
      quoteTotal: candidate.amount,
      quoteTotalText: yuan(candidate.amount),
      paidText: yuan(candidate.amount)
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
    const candidate = this.data.diagnosisCandidates[this.data.diagnosisCandidateIndex];
    if (this.data.diagnosisOnly && !candidate) {
      wx.showToast({ title: '没有已确认的诊断/拆检费依据', icon: 'none' });
      return;
    }
    const note = this.data.note.trim();
    if (this.data.diagnosisOnly && diagnosisNoteRequired(this.data.order, true) && !note) {
      wx.showToast({ title: '请填写车主放弃维修及车辆复原说明', icon: 'none', duration: 2400 });
      return;
    }
    this.setData({ submitting: true });
    api.settleOrder(this.data.orderId, {
      kind: this.data.diagnosisOnly ? 'diagnosis_only' : 'repair',
      diagnosticAuthorizationId: this.data.diagnosisOnly && candidate ? candidate.authorizationId : '',
      diagnosisQuoteId: this.data.diagnosisOnly && candidate ? candidate.quoteId : '',
      diagnosisQuoteLineId: this.data.diagnosisOnly && candidate ? candidate.quoteLineId : '',
      inspectionDiscount,
      otherDiscount,
      discountReason: this.data.discountReason.trim(),
      paid,
      paymentMethod: this.data.paymentMethod,
      differenceReason: this.data.differenceReason.trim(),
      note,
      confirmSettled: true
    }).then(() => {
      if (this.draft) this.draft.clear();
      wx.showToast({ title: this.data.diagnosisOnly ? '诊断费已结清，工单结束' : '收款已确认', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 700);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '结算失败', icon: 'none' });
    });
  }
});
