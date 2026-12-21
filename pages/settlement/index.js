const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');
const { uncheckedNoticeOf } = require('../../utils/unchecked-follow-up');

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
    otherDiscountRequired: false,
    discountReason: '',
    due: 0,
    dueText: '0.00',
    paidText: '',
    differenceReasonRequired: false,
    differenceReason: '',
    paymentMethods: METHODS,
    paymentMethod: 'wechat',
    note: '',
    submitting: false,
    canSettle: false,
    settlementBlocked: false,
    completionDeclared: false,
    // 本次未检查/未补检项：结算页与报价、交车同一口径，只读展示，避免把没查的当已查。
    uncheckedNotice: null,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canSettle: perm.settlementWrite });
    // 从竣工核验页返回时刷新前置状态，避免已完成核验仍被旧状态拦住。
    if (this.data.orderId && this.data.order) {
      api.getOrder(this.data.orderId).then((order) => {
        const settlement = order.settlement;
        const diagnosisOnly = this.data.diagnosisOnly
          || !!(settlement && settlement.kind === 'diagnosis_only');
        const completionDeclared = !!(order.finalInspection && order.finalInspection.declared);
        this.setData({
          order,
          diagnosisOnly,
          completionDeclared,
          uncheckedNotice: uncheckedNoticeOf(order),
          settlementBlocked: !diagnosisOnly && order.qualityStatus === 'passed'
            && !completionDeclared && !(settlement && settlement.status === 'settled')
        });
      }).catch(() => {});
    }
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
      const completionDeclared = !!(order.finalInspection && order.finalInspection.declared);
      const settlementBlocked = !diagnosisOnly && order.qualityStatus === 'passed' && !completionDeclared
        && !(settlement && settlement.status === 'settled');
      this.setData({
        order,
        completionDeclared,
        settlementBlocked,
        uncheckedNotice: uncheckedNoticeOf(order),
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

  goCompletion() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    wx.navigateTo({ url: '/pages/completion/index?id=' + this.data.orderId });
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
      validation.clearOnInput(this, event);
      if (['inspectionDiscountText', 'otherDiscountText'].includes(field)) {
        validation.clearFieldError(this, 'discountTotal');
        validation.clearFieldError(this, 'paid');
        validation.clearFieldError(this, 'differenceReason');
      }
      if (field === 'otherDiscountText' && cents(event.detail.value) <= 0) {
        validation.clearFieldError(this, 'discountReason');
      }
      if (field === 'paidText') {
        this.setData({ differenceReasonRequired: cents(event.detail.value) !== this.data.due });
        validation.clearFieldError(this, 'paid');
        validation.clearFieldError(this, 'differenceReason');
      }
      if (['inspectionDiscountText', 'otherDiscountText'].includes(field)) this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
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
    }, () => {
      validation.clearFieldError(this, 'diagnosisBasis');
      validation.clearFieldError(this, 'paid');
      validation.clearFieldError(this, 'differenceReason');
      this.recalc();
    });
  },

  recalc() {
    const inspectionDiscount = cents(this.data.inspectionDiscountText);
    const otherDiscount = cents(this.data.otherDiscountText);
    const due = Math.max(0, this.data.quoteTotal - inspectionDiscount - otherDiscount);
    this.setData({
      due,
      dueText: yuan(due),
      otherDiscountRequired: otherDiscount > 0,
      differenceReasonRequired: cents(this.data.paidText) !== due
    });
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    if (this.data.submitting) return;
    if (this.data.settlementBlocked) {
      wx.showModal({
        title: '请先完成竣工核验',
        content: '质检合格后，还需按施工项目完成竣工核验和合格证声明，才能结算收款。',
        confirmText: '去核验',
        cancelText: '返回',
        success: (result) => { if (result.confirm) this.goCompletion(); }
      });
      return;
    }
    const inspectionDiscount = cents(this.data.inspectionDiscountText);
    const otherDiscount = cents(this.data.otherDiscountText);
    const paid = cents(this.data.paidText);
    const candidate = this.data.diagnosisCandidates[this.data.diagnosisCandidateIndex];
    const note = this.data.note.trim();
    const paidMismatch = paid !== this.data.due;
    const rules = [{
      key: 'discountTotal',
      label: '减免金额',
      message: '减免不能超过费用总额',
      target: 'settlement-discount',
      validate: () => inspectionDiscount + otherDiscount <= this.data.quoteTotal
    }];
    if (otherDiscount > 0) {
      rules.push({
        key: 'discountReason',
        label: '减免原因',
        message: '存在其他减免时，请填写减免原因',
        target: 'settlement-discount-reason'
      });
    }
    if (paidMismatch) {
      rules.push({
        key: 'differenceReason',
        label: '实收差异说明',
        message: '实收与应收不一致时，请填写原因',
        target: 'settlement-difference'
      });
      rules.push({
        key: 'paid',
        label: '实收金额',
        message: '确认结清时实收必须等于应收；请核对金额',
        target: 'settlement-paid',
        validate: () => false
      });
    }
    if (this.data.diagnosisOnly) {
      rules.push({
        key: 'diagnosisBasis',
        label: '诊断/拆检费依据',
        message: '没有已确认的费用依据，不能结算',
        target: 'settlement-basis',
        validate: () => !!candidate
      });
      if (diagnosisNoteRequired(this.data.order, true)) {
        rules.push({
          key: 'note',
          label: '放弃维修与复原说明',
          message: '请填写车主放弃维修及车辆复原说明',
          target: 'settlement-note'
        });
      }
    }
    const result = validation.collectErrors(rules, {
      discountReason: this.data.discountReason,
      differenceReason: this.data.differenceReason,
      note
    });
    if (!result.valid) {
      return validation.showErrors(this, result.errors, { title: '结算信息待核对' });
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
      this.setData({ submitting: false });
      wx.showToast({ title: this.data.diagnosisOnly ? '诊断费已结清，工单结束' : '收款已确认', icon: 'success' });
      setTimeout(() => {
        // 从工单详情进入时返回详情；直接打开/重载结算页时页面栈只有当前页，
        // navigateBack 会静默失败并让店员停留在旧的“提交中”页面。
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
        if (pages.length > 1) wx.navigateBack();
        else if (typeof wx.redirectTo === 'function') {
          wx.redirectTo({ url: '/pages/order/detail/index?id=' + encodeURIComponent(this.data.orderId) });
        }
      }, 700);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '结算失败', icon: 'none' });
    });
  }
});
