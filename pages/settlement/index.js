const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { vehicleFieldsOf, sameAgentFields, yesNo } = require('../../utils/agent-scene');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');
const { uncheckedNoticeOf } = require('../../utils/unchecked-follow-up');
const { lineAmountCents } = require('../../utils/quote-line');
const { createApplier, emptyUndo, rememberUndoField, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../utils/assistant-draft');

const METHODS = [
  { key: 'wechat', label: '微信' },
  { key: 'alipay', label: '支付宝' },
  { key: 'cash', label: '现金' },
  { key: 'card', label: '银行卡' },
  { key: 'other', label: '其他' }
];

// 对话框能落到结算页的字段：金额按「元」文本进出，收款方式页面上存英文键、对话里读中文。
const SETTLEMENT_FIELDS = [
  {
    key: 'inspectionDiscountText', label: '诊断费抵扣/免收',
    isBlank: (value) => cents(value) <= 0,
    same: (current, next) => cents(current) === cents(next),
    textOf: (value) => `${cents(value) / 100}`
  },
  {
    key: 'otherDiscountText', label: '其他减免',
    isBlank: (value) => cents(value) <= 0,
    same: (current, next) => cents(current) === cents(next),
    textOf: (value) => `${cents(value) / 100}`
  },
  { key: 'discountReason', label: '减免原因' },
  {
    key: 'paidText', label: '实收',
    isBlank: (value) => value === '' || value === null,
    same: (current, next) => cents(current) === cents(next),
    textOf: (value) => `${cents(value) / 100}`
  },
  { key: 'differenceReason', label: '实收差异说明' },
  {
    key: 'paymentMethod', label: '收款方式',
    // 收款方式必须有一个值：店员说「不要」时只留说明，不替门店清空。
    clearable: false,
    textOf: (value) => methodLabel(value)
  },
  { key: 'note', label: '结算备注' }
];

function methodLabel(key) {
  const item = METHODS.find((entry) => entry.key === key);
  return item ? item.label : String(key || '');
}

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
      amount: lineAmountCents(line.qty, line.price),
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

function settlementOrderView(order, baseDiagnosisOnly) {
  const authorizations = order.diagnosticAuthorizations || [];
  const candidates = diagnosisCandidates(order);
  const settlement = order.settlement;
  const diagnosisOnly = !!baseDiagnosisOnly
    || !!(settlement && settlement.kind === 'diagnosis_only')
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
  const inspectionDiscountText = settlement ? yuan(settlement.inspectionDiscount) : '0.00';
  const otherDiscountText = settlement ? yuan(settlement.otherDiscount) : '0.00';
  const due = Math.max(0, quoteTotal - cents(inspectionDiscountText) - cents(otherDiscountText));
  const paidText = settlement ? yuan(settlement.paid) : yuan(due);
  return {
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
    completionDeclared,
    settlementBlocked: !diagnosisOnly && !(order.qualityStatus === 'passed' && completionDeclared)
      && !(settlement && settlement.status === 'settled'),
    inspectionDiscountText,
    otherDiscountText,
    discountReason: settlement ? (settlement.discountReason || '') : '',
    paidText,
    paidManual: paidText !== '' && cents(paidText) !== due,
    differenceReason: settlement ? (settlement.differenceReason || '') : '',
    note: settlement ? (settlement.note || '') : '',
    paymentMethod: settlement && settlement.paymentMethod ? settlement.paymentMethod : 'wechat'
  };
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
    paidManual: false,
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
    // 悬浮对话框的上下文与应用结果：减免、实收与说明只写页面，确认收款仍走本页校验。
    assistantContext: null,
    assistantApplied: null,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    agentScene: { node: 'settlement', focusItem: '', focusField: '', summary: '', ready: false },
    ownerLink: null,
    sharePath: '',
    shareTitle: '结算单 / 付款说明'
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canSettle: perm.settlementWrite });
    // 从竣工检验页返回时刷新前置状态，避免已完成检验仍被旧状态拦住。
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
          settlementBlocked: !diagnosisOnly && !(order.qualityStatus === 'passed' && completionDeclared)
            && !(settlement && settlement.status === 'settled')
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
      const view = settlementOrderView(order, options.mode === 'diagnosis');
      this.setData(Object.assign({
        order,
        uncheckedNotice: uncheckedNoticeOf(order)
      }, view), () => {
        this.recalc();
        if (this.draft.apply()) {
          this.setData({ paidManual: this.adoptPaidValue(this.data.paidText) });
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的结算内容', icon: 'none', duration: 2000 });
        }
        this.syncAgentScene();
      });
    }).catch((error) => wx.showToast({ title: error.message || '结算单加载失败', icon: 'none' }));
  },

  loadOrder(options = {}) {
    if (options.skipDraft && this.draft) this.draft.clear();
    return api.getOrder(this.data.orderId).then((order) => {
      const view = settlementOrderView(order, this.data.diagnosisOnly);
      this.setData(Object.assign({
        order,
        uncheckedNotice: uncheckedNoticeOf(order)
      }, view), () => {
        this.recalc();
        if (!options.skipDraft && this.draft && this.draft.apply()) {
          this.setData({ paidManual: this.adoptPaidValue(this.data.paidText) });
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的结算内容', icon: 'none', duration: 2000 });
        }
        this.syncAgentScene();
      });
    }).catch((error) => wx.showToast({ title: error.message || '结算单加载失败', icon: 'none' }));
  },

  buildAgentScene() {
    const order = this.data.order || {};
    const settlement = order.settlement || {};
    const settled = settlement.status === 'settled';
    const method = (METHODS.find((item) => item.key === this.data.paymentMethod) || {}).label || this.data.paymentMethod;
    const summary = [
      this.data.diagnosisOnly ? '只结诊断/拆检费' : '维修结算',
      `已确认报价合计 ¥${this.data.quoteTotalText}`,
      `应收 ¥${this.data.dueText}`,
      `实收 ¥${this.data.paidText || '0.00'}`,
      `收款方式 ${method}`,
      settled ? '已结清' : (this.data.settlementBlocked ? '待先完成竣工检验' : '待确认收款')
    ].join('；');
    const fields = Object.assign(vehicleFieldsOf(order), {
      '结算类型': this.data.diagnosisOnly ? '只结诊断/拆检费' : '维修结算',
      '已确认报价合计': this.data.quoteTotalText || '0.00',
      '检测/诊断费减免（元）': this.data.inspectionDiscountText || '0.00',
      '其他优惠减免（元）': this.data.otherDiscountText || '0.00',
      '减免原因（页面当前值）': this.data.discountReason || '未填',
      '应收金额（元）': this.data.dueText || '0.00',
      '实收金额（页面当前值，元）': this.data.paidText || '未填',
      '实收差额原因（页面当前值）': this.data.differenceReason || '未填',
      '收款方式': method,
      '结算备注（页面当前值）': this.data.note || '未填',
      '诊断费计费依据': this.data.diagnosisBasisLabel || '未填',
      '结算是否被前置条件拦截': yesNo(!settled && this.data.settlementBlocked, '被拦截（需先完成竣工检验）', '未拦截')
    });
    return {
      node: 'settlement',
      focusItem: '',
      focusField: '',
      summary,
      fields,
      ready: !!(this.data.orderId && order.id)
    };
  },

  syncAgentScene() {
    if (!this.data.orderId) return;
    const scene = this.buildAgentScene();
    const last = this.data.agentScene || {};
    if (last.summary === scene.summary && last.ready === scene.ready
      && sameAgentFields(last.fields, scene.fields)) return;
    this.setData({ agentScene: scene });
  },

  onAgentActions(event) {
    const results = (event && event.detail && event.detail.results) || [];
    const okResults = results.filter((result) => result && result.ok);
    if (!okResults.length) {
      const failed = results.find((result) => result && result.error);
      if (failed) wx.showToast({ title: failed.error, icon: 'none' });
      return;
    }
    const linkResult = okResults.find((result) => result.data && result.data.ownerLink && result.data.ownerLink.path);
    return this.loadOrder({ skipDraft: true }).then(() => {
      if (linkResult) {
        const link = linkResult.data.ownerLink;
        this.setData({
          ownerLink: Object.assign({}, link),
          sharePath: link.path,
          shareTitle: '结算单 / 付款说明'
        });
      }
    });
  },

  onShareAppMessage() {
    return {
      title: this.data.shareTitle || '结算单 / 付款说明',
      path: this.data.sharePath || ('/pages/settlement/index?id=' + this.data.orderId)
    };
  },

  closeShare() {
    this.setData({ ownerLink: null });
  },

  copyPath() {
    if (!this.data.sharePath) return;
    wx.setClipboardData({ data: this.data.sharePath });
  },

  noop() {},

  goCompletion() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    wx.navigateTo({ url: '/pages/completion/index?id=' + this.data.orderId });
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  dueOfInputs() {
    return Math.max(0, this.data.quoteTotal - cents(this.data.inspectionDiscountText) - cents(this.data.otherDiscountText));
  },

  // 实收留空或等于应收时跟随应收；只有和应收不一致才算手动改过。
  adoptPaidValue(value) {
    if (value === '' || value === null || value === undefined) return false;
    return cents(value) !== this.dueOfInputs();
  },

  onAmountFocus(event) {
    if (!this.data.canSettle) return;
    const field = event.currentTarget.dataset.field;
    if (field === 'paidText') {
      if (!this.data.paidManual) this.setData({ paidText: '' });
      return;
    }
    if (cents(this.data[field]) === 0) this.setData({ [field]: '' });
  },

  onAmountBlur(event) {
    if (!this.data.canSettle) return;
    const field = event.currentTarget.dataset.field;
    if (this.data[field] !== '') return;
    if (field === 'paidText') {
      this.setData({ paidText: yuan(this.data.due), paidManual: false, differenceReasonRequired: false, differenceReason: '' });
      validation.clearFieldError(this, 'paid');
      validation.clearFieldError(this, 'differenceReason');
      if (this.draft) this.draft.schedule();
      return;
    }
    this.setData({ [field]: '0.00' });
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
        const paidManual = this.adoptPaidValue(event.detail.value);
        const patch = { paidManual, differenceReasonRequired: paidManual };
        if (!paidManual) patch.differenceReason = '';
        this.setData(patch);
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
      quoteTotalText: yuan(candidate.amount)
    }, () => {
      validation.clearFieldError(this, 'diagnosisBasis');
      validation.clearFieldError(this, 'paid');
      validation.clearFieldError(this, 'differenceReason');
      this.recalc();
    });
  },

  recalc() {
    const due = this.dueOfInputs();
    const paidManual = this.data.paidManual && cents(this.data.paidText) !== due;
    const patch = {
      due,
      dueText: yuan(due),
      otherDiscountRequired: cents(this.data.otherDiscountText) > 0,
      paidManual,
      differenceReasonRequired: paidManual
    };
    if (!paidManual) {
      patch.paidText = yuan(due);
      patch.differenceReason = '';
    }
    this.setData(patch);
  },

  // 结算校验只有一个口径：确认收款与对话框进度盘点都读这里。
  buildSettlementValidation() {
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
    return {
      rules,
      values: {
        discountReason: this.data.discountReason,
        differenceReason: this.data.differenceReason,
        note
      },
      inspectionDiscount,
      otherDiscount,
      paid,
      candidate,
      note,
      paidMismatch
    };
  },

  // ---------- 结算对话：减免、实收差异与收款口径口头登记 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 结算表单当前值连同金额原样给模型：减免与实收只能照店员说过的数字填，页面自己算应收。
  buildAssistantContext() {
    return {
      plate: (this.data.order || {}).plate || (this.data.order || {}).plateNumber || '',
      items: [],
      fields: SETTLEMENT_FIELDS.map((field) => ({
        key: field.key,
        label: field.label,
        value: String(this.data[field.key] == null ? '' : this.data[field.key]).slice(0, 500)
      }))
    };
  },

  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    const key = messageId || '';
    if (!this.assistantUndo[key]) this.assistantUndo[key] = emptyUndo();
    return this.assistantUndo[key];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  // 落一次结算内容：改之前记原值，落完统一重算应收与差异。
  applySettlementFields(patch) {
    if (!Object.keys(patch).length) return Promise.resolve();
    return new Promise((resolve) => this.setData(patch, () => {
      ['discountTotal', 'discountReason', 'paid', 'differenceReason', 'note'].forEach((key) => {
        validation.clearFieldError(this, key);
      });
      if (Object.prototype.hasOwnProperty.call(patch, 'paidText')) {
        this.setData({ paidManual: this.adoptPaidValue(this.data.paidText) });
      }
      this.recalc();
      if (this.draft) this.draft.schedule();
      resolve();
    }));
  },

  async onAssistantApply(event) {
    if (!this.canAssistantEdit()) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '结算内容已恢复原样'}`
          : outcome.reason
      }, outcome.done ? 'undo' : undefined);
      return;
    }
    const applied = await this.applyAssistantDraft(result, Array.isArray(detail.photos) ? detail.photos : [], messageId);

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({ seq: this.assistantSeq, messageId }, applied.summary);
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    this.assistantSummaries[messageId] = summary;
    this.assistantConflicts[messageId] = applied.conflicts;
    if (summary.undo) this.assistantUndo[messageId] = summary.undo;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  canAssistantEdit() {
    const settled = !!(this.data.order && this.data.order.settlement && this.data.order.settlement.status === 'settled');
    return this.data.canSettle && !settled && !this.data.submitting;
  },

  async onAssistantResolve(event) {
    if (!this.canAssistantEdit()) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const list = (this.assistantConflicts || {})[messageId] || [];
    const conflict = list.find((entry) => entry.id === detail.conflictId);
    if (!conflict || conflict.status !== 'pending') return;

    if (detail.decision === 'accept') {
      const blocked = this.applyAssistantConflict(conflict, messageId);
      if (blocked) {
        wx.showToast({ title: blocked, icon: 'none' });
        return;
      }
      conflict.status = 'accepted';
    } else {
      conflict.status = 'kept';
    }

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({}, (this.assistantSummaries || {})[messageId] || {}, {
      seq: this.assistantSeq,
      messageId,
      conflicts: list
    });
    if (detail.decision === 'accept') {
      const undo = this.assistantUndoOf(messageId || '');
      if (undoHasChanges(undo)) {
        summary.undoable = true;
        summary.undo = undo;
        this.assistantUndo = this.assistantUndo || {};
        this.assistantUndo[messageId] = undo;
      }
    }
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
  },

  // 采用新内容：写回被点名的那个结算字段；字段已不在页面上时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const key = String(conflict.field || '');
    const def = SETTLEMENT_FIELDS.find((item) => item.key === key);
    if (!def) return '这条内容已失效';
    const value = String(conflict.value == null ? '' : conflict.value);
    if (!value) return '这条内容已失效';
    const undo = this.assistantUndoOf(messageId || '');
    rememberUndoField(undo, key, String(this.data[key] == null ? '' : this.data[key]));
    this.applySettlementFields({ [key]: value });
    return '';
  },

  async undoAssistantApply(messageId) {
    if (!this.canAssistantEdit()) return { done: false, reason: '这笔结算已经不能修改，不能撤回' };
    const summary = (this.assistantSummaries || {})[messageId] || {};
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了' };
    }
    const undo = (this.assistantUndo || {})[messageId] || summary.undo || {};
    if (!undoHasChanges(undo)) {
      return { done: false, reason: '这次改动没有可撤回的内容' };
    }
    const patch = {};
    const names = [];
    (undo.fields || []).forEach((entry) => {
      const key = String((entry && entry.path) || '');
      const def = SETTLEMENT_FIELDS.find((item) => item.key === key);
      if (!def) return;
      patch[key] = String(entry.value == null ? '' : entry.value);
      names.push(def.label);
    });
    if (!names.length) return { done: false, reason: '这次改动已经不在结算页上了' };
    await this.applySettlementFields(patch);
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.join('、')}`.slice(0, 400)
    }, 'undo');
    return { done: true, names };
  },

  onAssistantUndo(event) {
    if (!this.canAssistantEdit()) {
      wx.showToast({ title: '这笔结算已经不能修改', icon: 'none' });
      return;
    }
    const messageId = (event && event.detail && event.detail.messageId) || '';
    this.undoAssistantApply(messageId).then((outcome) => {
      if (outcome && outcome.done) {
        wx.showToast({ title: '已撤回这次改动', icon: 'none' });
      } else if (outcome && outcome.reason) {
        wx.showToast({ title: outcome.reason, icon: 'none' });
      }
    });
  },

  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const receipts = [];
    const patch = {};

    const settleField = (def, value, originIndex) => {
      const current = String(this.data[def.key] == null ? '' : this.data[def.key]);
      // 金额没填过、收款方式还是页面默认值、实收还在跟随应收时按空白处理：直填而不是弹待选。
      const untouched = (def.isBlank && def.isBlank(current)) || (def.key === 'paidText' && !this.data.paidManual);
      applier.field({
        label: def.label,
        key: def.key,
        value: String(value == null ? '' : value),
        current: untouched ? '' : current,
        same: def.same,
        originIndex,
        write: (next) => {
          rememberUndoField(undo, def.key, current);
          patch[def.key] = next;
        }
      });
    };

    (result.fields || []).forEach((draft) => {
      const def = SETTLEMENT_FIELDS.find((item) => item.key === draft.key);
      if (!def) return;
      settleField(def, draft.value, draft.sourceIndex);
    });

    // 改判：只动被点名的那个字段，其余保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const key = String(fix.key || fix.field || '');
      const def = SETTLEMENT_FIELDS.find((item) => item.key === key);
      if (!def) {
        applier.addSkipped(`${fix.label || key || '结算字段'}（结算页没有这一项，未改判）`);
        return;
      }
      const current = String(this.data[key] == null ? '' : this.data[key]);
      const value = String(fix.value == null ? '' : fix.value);
      if (!value || value === current) {
        applier.addSkipped(`${def.label}（与页面记录一致，未改动）`);
        return;
      }
      rememberUndoField(undo, key, current);
      patch[key] = value;
      receipts.push(correctionReceipt('correct', def.label,
        current && !(def.isBlank && def.isBlank(current)) ? `原来是「${def.textOf ? def.textOf(current) : current}」` : '原来未填',
        `现在是「${def.textOf ? def.textOf(value) : value}」`, fix.reason));
    });

    // 清空：金额回到 0，文字与收款方式回到未填/默认。
    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const key = String(entry.key || entry.field || '');
      const def = SETTLEMENT_FIELDS.find((item) => item.key === key);
      if (!def) {
        applier.addSkipped(`${entry.label || key || '结算字段'}（结算页没有这一项）`);
        return;
      }
      const current = String(this.data[key] == null ? '' : this.data[key]);
      if (def.clearable === false) {
        applier.addSkipped(`${def.label}（收款方式必须留一个，请在页面上改选）`);
        return;
      }
      if (def.isBlank && def.isBlank(current)) {
        applier.addSkipped(`${def.label}（页面本来就没有内容）`);
        return;
      }
      rememberUndoField(undo, key, current);
      patch[key] = def.emptyText || '';
      receipts.push(correctionReceipt('remove', def.label,
        `原来是「${def.textOf ? def.textOf(current) : current}」`, '已清空', entry.reason));
    });

    if ((photos || []).length) {
      applier.addSkipped(`${photos.length} 张照片未附到结算（结算页不另存照片证据）`);
    }
    (result.custom || []).forEach((item) => {
      applier.addReview(`${item.name || ''}${item.note ? `（${item.note}）` : ''}`);
    });
    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);

    await this.applySettlementFields(patch);

    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    outcome.summary.questions = (Array.isArray(result.questions) ? result.questions : []).slice(0, 4);
    const counts = { fields: outcome.fields.length, conflicts: outcome.conflicts.length };
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：缺口口径与确认收款前的校验完全一致 ----------
  assistantGaps() {
    const gaps = [];
    if (this.data.settlementBlocked) {
      gaps.push({ blocking: true, text: '竣工检验：需完成竣工检验并留档' });
      return gaps;
    }
    const { rules, values } = this.buildSettlementValidation();
    validation.collectErrors(rules, values).errors.forEach((error) => {
      gaps.push({ blocking: true, text: `${error.label}：${error.message}` });
    });
    return gaps;
  },

  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const parts = [];
    if (counts) {
      const doneParts = [];
      if (done.fields) doneParts.push(`填入 ${done.fields} 项结算内容`);
      if (done.conflicts) doneParts.push(`留了 ${done.conflicts} 项待您选择`);
      parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    }
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    parts.push(gaps.length
      ? `还不能确认收款：${gaps.map((gap) => gap.text).join('；')}`
      : `应收 ${this.data.dueText} 元，可以确认收款`);
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking: gaps,
      advance: {
        status: gaps.length ? 'blocked' : 'ready',
        choices: gaps.length ? ['continue'] : ['next'],
        nextLabel: '确认收款',
        hint: gaps.length
          ? (this.data.settlementBlocked
            ? '请先完成竣工检验，再回来确认收款'
            : '结算信息还没核对完：补齐上面列出的缺口后再确认收款')
          : `实收与应收一致，可以确认收款（应收 ${this.data.dueText} 元）`
      }
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求确认收款：仍走本页 submit，收款写库只在这一条路上。
  async onAssistantAdvance(event) {
    if (!this.canAssistantEdit()) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      wx.showToast({ title: '继续补齐结算信息：按上面列出的缺口处理', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: this.assistantProgress().advance
        });
        return;
      }
      this.submit();
      const started = this.data.submitting === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? { status: 'done', choices: [], hint: '收款已确认，工单可以进入交车' }
          : { status: 'blocked', choices: ['continue'], hint: '确认收款没成功：请按页面提示处理后重试' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  pushAssistantApplied(messageId, patch, event) {
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      event: event || 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
    return summary;
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    if (this.data.submitting) return;
    if (this.data.settlementBlocked) {
      wx.showModal({
        title: '请先完成竣工检验',
        content: '需按施工项目完成竣工检验，并登记路试，才能结算收款。',
        confirmText: '去检验',
        cancelText: '返回',
        success: (result) => { if (result.confirm) this.goCompletion(); }
      });
      return;
    }
    const {
      rules,
      values,
      inspectionDiscount,
      otherDiscount,
      paid,
      candidate,
      note
    } = this.buildSettlementValidation();
    const result = validation.collectErrors(rules, values);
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
        // 结算完成后进入下一步交车页，不能 navigateBack 回上一页竣工检验。
        // 若从交车页点“去结算”进来，则返回原交车页（onShow 会自动刷新结清状态并保留未提交草稿）；
        // 否则用 redirectTo 替换当前结算页，避免在交车页按返回又回到已结清的结算页。
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
        const prev = pages.length > 1 ? pages[pages.length - 2] : null;
        const prevRoute = prev ? String(prev.route || prev.__route__ || '') : '';
        if (prevRoute === 'pages/handover/index') {
          wx.navigateBack();
        } else {
          wx.redirectTo({
            url: '/pages/handover/index?id=' + encodeURIComponent(this.data.orderId)
          });
        }
      }, 700);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '结算失败', icon: 'none' });
    });
  }
});
