const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { decorateReport } = require('../../../utils/precheck-report');

const DECISION_LABELS = { agree: '同意', defer: '暂缓', reject: '不做' };
const SOURCE_LABELS = { store: '门店提供', customer: '车主自带', other: '其他来源' };

Page({
  data: {
    token: '',
    quoteId: '',
    loading: true,
    error: '',
    detail: null,
    precheckReport: null,
    reportExpanded: false,
    lines: [],
    canDecide: false,
    submitting: false,
    agreedText: '¥0',
    totalText: '¥0',
    confirmedText: '',
    rejectReason: '',
    reasonIndex: -1,
    reasonDraft: ''
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '', quoteId: options.quoteId || '' });
    this.load();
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
    api.getOwnerQuote(this.data.token, this.data.quoteId).then((detail) => {
      const quote = detail.quote || {};
      const lines = (quote.lines || []).map((line) => ({
        ...line,
        amountText: formatMoney(line.amount),
        decision: line.decision || (quote.status === 'confirmed' ? 'agree' : ''),
        decisionLabel: DECISION_LABELS[line.decision] || '',
        partSourceText: SOURCE_LABELS[line.partSource] || '',
        decidedAtText: line.decidedAt ? formatDate(new Date(line.decidedAt).getTime(), true) : ''
      }));
      this.setData({
        detail,
        precheckReport: decorateReport(detail.precheckReport),
        lines,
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

  recalculate() {
    const agreed = this.data.lines
      .filter((line) => line.decision === 'agree')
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
  },

  openReason(event) {
    if (!this.data.canDecide || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const line = this.data.lines[index];
    if (!line || line.decision === 'agree') return;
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
    const missing = this.data.lines.find((line) => !line.decision && !line.preauthorized);
    if (missing) {
      wx.showToast({ title: '请逐项选择同意、暂缓或不做', icon: 'none' });
      return;
    }
    const inspection = this.data.lines.find((line) => line.kind === 'inspection');
    const inspectionAccepted = inspection && (inspection.decision === 'agree' || inspection.preauthorized);
    const hasRepairAgree = this.data.lines.some((line) => line.kind !== 'inspection' && line.decision === 'agree');
    if (!hasRepairAgree && !inspectionAccepted) {
      wx.showToast({ title: '维修项目都不做时，请选择不接受报价', icon: 'none' });
      return;
    }
    if (inspection && !inspectionAccepted) {
      wx.showToast({ title: '如接受诊断/拆检费，请将该费用选为同意', icon: 'none', duration: 2400 });
      return;
    }
    wx.showModal({
      title: '确认这份报价？',
      content: `本次同意施工金额 ${this.data.agreedText}。确认后本版报价锁定，未同意项目不进入施工和结算。`,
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
      confirmText: '确认不接受',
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
