const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { decorateReport } = require('../../../utils/precheck-report');
const validation = require('../../../utils/form-validation');

const DECISION_LABELS = { agree: '同意', defer: '暂缓', reject: '不做' };
const SOURCE_LABELS = { store: '门店提供', customer: '车主自带', other: '其他来源' };

Page({
  data: {
    token: '',
    quoteId: '',
    qaItems: [],
    qaQuestion: '',
    qaAsking: false,
    qaError: '',
    qaPlaceholder: '例如：检测结果和报价对得上吗？',
    qaQuick: ['检测结果和报价对得上吗？', '报价里有没有不合理项目？', '报价项目都有检测依据吗？', '哪些项目可以暂缓或不做？'],
    loading: true,
    error: '',
    detail: null,
    precheckReport: null,
    reportExpanded: false,
    teardownReport: null,
    teardownExpanded: false,
    // 本次未检查项目（随报价一起下发）与展开状态。
    uncheckedItems: [],
    uncheckedExpanded: false,
    // 车主对未检查项目的回执：已知悉 / 请门店补检。
    canAck: false,
    uncheckedAck: null,
    ackSubmitting: false,
    // 门店已安排补检：进度与每项补检结论按门店预检记录实时同步。
    uncheckedFollowUp: null,
    uncheckedProgress: null,
    lines: [],
    hasInspection: false,
    canDecide: false,
    submitting: false,
    agreedText: '¥0',
    totalText: '¥0',
    confirmedText: '',
    rejectReason: '',
    reasonIndex: -1,
    reasonDraft: '',
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '', quoteId: options.quoteId || '' });
    this.load();
    this.loadQa();
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
  },

  onRetry() {
    this.load();
    this.loadQa();
  },

  // 车主问答：报价确认前可结合本单检测、报价与拆检记录追问，中立 AI 直接回答、不转交门店；每一问每一答都会留存。
  loadQa() {
    if (!this.data.token) return Promise.resolve();
    return api.getOwnerQa(this.data.token).then((result) => {
      const quick = result && Array.isArray(result.quickQuestions)
        ? result.quickQuestions.filter(Boolean)
        : [];
      const patch = { qaItems: (result && result.items) || [], qaError: '' };
      if (quick.length) {
        patch.qaQuick = quick;
        patch.qaPlaceholder = `例如：${quick[0]}`;
      }
      this.setData(patch);
    }).catch(() => {});
  },

  onQaInput(event) {
    this.setData({ qaQuestion: event.detail.value });
  },

  tapQuickQuestion(event) {
    return this.askQa(event.currentTarget.dataset.question);
  },

  submitQa() {
    return this.askQa();
  },

  askQa(question) {
    const text = String(question || this.data.qaQuestion || '').trim();
    if (!text) {
      this.setData({ qaError: '请输入要问的问题' });
      return Promise.resolve();
    }
    if (this.data.qaAsking) return Promise.resolve();
    this.setData({ qaAsking: true, qaError: '' });
    return api.askOwnerQa(this.data.token, { question: text }).then((item) => {
      this.setData({
        qaAsking: false,
        qaQuestion: '',
        qaItems: [item].concat(this.data.qaItems)
      });
    }).catch((error) => {
      this.setData({ qaAsking: false, qaError: (error && error.message) || '提问未成功，请稍后重试' });
    });
  },

  load() {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    this.setData({ loading: true, error: '' });
    api.getOwnerQuote(this.data.token, this.data.quoteId).then((detail) => {
      const quote = detail.quote || {};
      const lines = (quote.lines || []).map((line) => ({
        ...line,
        amountText: formatMoney(line.amount),
        feeSplitText: line.feeSplit
          ? [
            `配件 ${formatMoney(line.feeSplit.partsFee)}`,
            `工时 ${formatMoney(line.feeSplit.laborFee)}`,
            line.feeSplit.otherFee ? `其他 ${formatMoney(line.feeSplit.otherFee)}` : ''
          ].filter(Boolean).join(' · ')
          : '打包价，未拆分配件与工时',
        decision: line.decision || (quote.status === 'confirmed' ? 'agree' : ''),
        decisionLabel: DECISION_LABELS[line.decision] || '',
        partSourceLine: [SOURCE_LABELS[line.partSource] || '', String(line.partBrand || '').trim()].filter(Boolean).join(' · '),
        decidedAtText: line.decidedAt ? formatDate(new Date(line.decidedAt).getTime(), true) : ''
      }));
      this.setData({
        detail,
        precheckReport: decorateReport(detail.precheckReport),
        teardownReport: detail.teardownReport || null,
        // 本次未检查项目：让车主在确认前就知道哪些地方这次没有查过。
        uncheckedItems: Array.isArray(detail.uncheckedItems) ? detail.uncheckedItems : [],
        uncheckedExpanded: false,
        canAck: !!detail.canAckUnchecked,
        uncheckedAck: detail.uncheckedAck
          ? {
              ...detail.uncheckedAck,
              atText: detail.uncheckedAck.at
                ? formatDate(new Date(detail.uncheckedAck.at).getTime(), true)
                : ''
            }
          : null,
        // 门店安排补检后：车主看到安排时间、说明、进度与每项补检结论。
        uncheckedFollowUp: detail.uncheckedFollowUp
          ? {
              ...detail.uncheckedFollowUp,
              atText: detail.uncheckedFollowUp.at
                ? formatDate(new Date(detail.uncheckedFollowUp.at).getTime(), true)
                : ''
            }
          : null,
        uncheckedProgress: detail.uncheckedProgress && detail.uncheckedProgress.total
          ? detail.uncheckedProgress
          : null,
        lines,
        hasInspection: lines.some((line) => line.kind === 'inspection'),
        canDecide: !!detail.canDecide,
        totalText: formatMoney(quote.total || 0),
        confirmedText: quote.confirmedAt ? formatDate(new Date(quote.confirmedAt).getTime(), true) : ''
      }, () => this.recalculate());
    }).catch((error) => {
      this.setData({ loading: false, error: error.message || '报价加载失败' });
    });
  },

  togglePrecheckReport() {
    this.setData({ reportExpanded: !this.data.reportExpanded });
  },

  toggleTeardownReport() {
    this.setData({ teardownExpanded: !this.data.teardownExpanded });
  },

  // 未检查项目默认收起，车主需要时展开逐项看。
  toggleUnchecked() {
    this.setData({ uncheckedExpanded: !this.data.uncheckedExpanded });
  },

  // 车主对未检查项目的回执：让门店知道车主已经看过，或希望补检。
  ackUnchecked(event) {
    if (!this.data.canAck || this.data.ackSubmitting) return;
    const action = (event && event.currentTarget && event.currentTarget.dataset.action) || '';
    const quoteId = this.data.detail && this.data.detail.quote ? this.data.detail.quote.id : '';
    if (!action || !quoteId) return;
    const send = (note) => {
      this.setData({ ackSubmitting: true });
      api.ackOwnerUnchecked(this.data.token, quoteId, { action, note: note || '' })
        .then(() => {
          wx.showToast({ title: action === 'request_recheck' ? '已反馈门店' : '已记录', icon: 'success' });
          this.load();
        })
        .catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 }))
        .finally(() => this.setData({ ackSubmitting: false }));
    };
    if (action === 'acknowledge') {
      wx.showModal({
        title: '确认已知悉？',
        content: '门店会看到您已了解这些项目本次没有检查。未检查不代表正常，之后仍可联系门店补检。',
        confirmText: '已知悉',
        success: (res) => { if (res.confirm) send(''); }
      });
      return;
    }
    wx.showModal({
      title: '请门店补检',
      editable: true,
      placeholderText: '希望补检哪些项目？可留空',
      confirmText: '提交',
      success: (res) => { if (res.confirm) send(String(res.content || '').trim()); }
    });
  },

  previewTeardownPhoto(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const urls = ((this.data.teardownReport && this.data.teardownReport.findings) || [])
      .reduce((list, item) => list.concat((item.photos || []).map((photo) => photo.url)), [])
      .filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  recalculate() {
    const agreed = this.data.lines
      .filter((line) => line.decision === 'agree' || line.preauthorized)
      .reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
    this.setData({ loading: false, agreedText: formatMoney(agreed) });
  },

  chooseDecision(event) {
    if (!this.data.canDecide || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const decision = event.currentTarget.dataset.decision;
    const line = this.data.lines[index];
    if (!line || !DECISION_LABELS[decision]) return;
    this.setData({
      [`lines[${index}].decision`]: decision,
      [`lines[${index}].decisionNote`]: decision === 'agree' ? '' : line.decisionNote || ''
    }, () => this.recalculate());
    validation.clearFieldError(this, `line_${index}`);
  },

  closeFormErrors() { validation.closeErrors(this); },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  openReason(event) {
    if (!this.data.canDecide || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const line = this.data.lines[index];
    if (!line || !line.decision || line.decision === 'agree') return;
    this.setData({ reasonIndex: index, reasonDraft: line.decisionNote || '' });
  },

  onReasonInput(event) {
    this.setData({ reasonDraft: event.detail.value });
  },

  saveReason() {
    const index = this.data.reasonIndex;
    if (index < 0) return;
    this.setData({
      [`lines[${index}].decisionNote`]: this.data.reasonDraft.trim().slice(0, 200),
      reasonIndex: -1,
      reasonDraft: ''
    });
  },

  closeReason() {
    this.setData({ reasonIndex: -1, reasonDraft: '' });
  },

  noop() {},

  submit() {
    if (!this.data.canDecide || this.data.submitting) return;
    const missing = this.data.lines.filter((line) => !line.decision && !line.preauthorized);
    if (missing.length) {
      const errors = missing.map((line) => {
        const index = this.data.lines.indexOf(line);
        return {
          key: `line_${index}`,
          label: line.name || `报价项目 ${index + 1}`,
          message: '请选择同意、暂缓或不做',
          target: `owner-quote-line-${index}`
        };
      });
      return validation.showErrors(this, errors, { title: `还有 ${errors.length} 项未选择`, toast: false });
    }
    const inspection = this.data.lines.find((line) => line.kind === 'inspection');
    const inspectionAccepted = !!inspection && (inspection.decision === 'agree' || inspection.preauthorized);
    const hasRepairAgree = this.data.lines.some((line) => line.kind !== 'inspection' && line.decision === 'agree');
    if (!hasRepairAgree && !inspectionAccepted) {
      const message = inspection && this.data.lines.length === 1
        ? '这份报价只有诊断/拆检费；如不接受，请选择“不接受本次报价”'
        : (inspection
          ? '所有项目都未同意；如不接受本次报价，请选择“不接受本次报价”'
          : '维修项目都不做时，请选择“不接受本次报价”');
      return validation.showErrors(this, [{
        key: 'repairDecision', label: '报价项目', message, target: 'owner-quote-actions'
      }], { title: '请确认本次报价意向', toast: false });
    }
    wx.showModal({
      title: '确认这份报价？',
      content: `本次同意金额 ${this.data.agreedText}。确认后本版报价锁定，未同意项目不进入施工和结算。${inspectionAccepted ? '诊断/拆检费按页面所列费用约定执行。' : ''}`,
      confirmText: '确认报价',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ submitting: true });
        // 已匹配事前告知的费用由后端沿用原确认，不提交空决定覆盖或造成缺行。
        const decisions = this.data.lines
          .filter((line) => !line.preauthorized)
          .map((line) => ({
            lineId: line.id,
            decision: line.decision,
            note: line.decisionNote || ''
          }));
        api.decideOwnerQuote(this.data.token, this.data.detail.quote.id, {
          action: 'confirm',
          decisions
        }).then(() => {
          wx.showToast({ title: '报价已确认', icon: 'success' });
          this.load();
          this.loadQa();
        }).catch((error) => {
          wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 });
        }).finally(() => this.setData({ submitting: false }));
      }
    });
  },

  reject() {
    if (!this.data.canDecide || this.data.submitting) return;
    this.setData({ rejectReason: '' });
    wx.showModal({
      title: '不接受这份报价？',
      editable: true,
      placeholderText: '请填写原因，便于门店后续跟进',
      confirmText: '不接受',
      success: (res) => {
        if (!res.confirm) return;
        const reason = String(res.content || '').trim();
        if (!reason) {
          wx.showToast({ title: '请填写不接受的原因', icon: 'none' });
          return;
        }
        this.setData({ submitting: true });
        api.decideOwnerQuote(this.data.token, this.data.detail.quote.id, {
          action: 'reject',
          reason
        }).then(() => {
          wx.showToast({ title: '已反馈门店', icon: 'success' });
          this.load();
          this.loadQa();
        }).catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none' }))
          .finally(() => this.setData({ submitting: false }));
      }
    });
  },

  onShareAppMessage() {
    return {
      title: `报价确认 · ${this.data.detail ? this.data.detail.plate : '辙见'}`,
      path: `/pages/owner/quote/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
