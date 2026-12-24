const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const validation = require('../../../utils/form-validation');

const STATUS_LABELS = { sent: '待确认', confirmed: '已同意', rejected: '暂不处理' };

Page({
  data: {
    token: '',
    loading: true,
    refreshing: false,
    error: '',
    progress: null,
    items: [],
    nodes: [],
    supplements: [],
    pending: null,
    pendingLines: [],
    pendingTotalText: '¥0',
    activeSupplementId: '',
    teardownReport: null,
    settlement: null,
    quoteBlocks: [],
    quality: null,
    delivery: null,
    submitting: false,
    lastUpdatedText: '',
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    qaItems: [],
    qaQuestion: '',
    qaAsking: false,
    qaError: '',
    qaPlaceholder: '例如：输入您想了解的问题',
    qaQuick: []
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '' });
    this.load();
    this.loadQa();
  },

  // 车主问答：按当前流程阶段给出快捷问法，中立 AI 只依据本单事实回答，不转交门店；每一问每一答都留存为记录。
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

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
  },

  onRetry() {
    this.load();
    this.loadQa();
  },

  onRefresh() {
    this.setData({ refreshing: true });
    this.load(true);
    this.loadQa();
  },

  load(silent) {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    if (!silent) this.setData({ loading: true, error: '' });
    api.getOwnerProgress(this.data.token).then((progress) => {
      const items = (progress.items || []).map((item) => ({
        ...item,
        completedAtText: item.completedAt ? formatDate(new Date(item.completedAt).getTime(), true) : ''
      }));
      const supplements = (progress.supplements || []).map((quote) => ({
        ...quote,
        totalText: formatMoney(quote.total),
        issuedAtText: quote.issuedAt ? formatDate(new Date(quote.issuedAt).getTime(), true) : '',
        statusText: STATUS_LABELS[quote.status] || quote.statusLabel,
        evidence: quote.evidence || [],
        lines: (quote.lines || []).map((line) => ({
          ...line,
          amountText: formatMoney(line.amount)
        }))
      }));
      // 报价节点的内容：主报价＋历次增项逐行展示，与商家总览同口径。
      const mapLines = (lines) => (lines || []).map((line) => ({
        ...line,
        amountText: formatMoney(line.amount),
        feeSplitText: line.feeSplit
          ? `配件/材料 ${formatMoney(line.feeSplit.partsFee)} · 工时 ${formatMoney(line.feeSplit.laborFee)}${line.feeSplit.otherFee ? ` · 其他 ${formatMoney(line.feeSplit.otherFee)}` : ''}`
          : '',
        decisionLabel: { agree: '已同意', defer: '本次暂缓', reject: '本次不做', pending: '待确认' }[line.decision] || '待确认',
        decisionTone: line.decision || 'pending'
      }));
      const quoteBlocks = [];
      if (progress.mainQuote) {
        quoteBlocks.push({
          ...progress.mainQuote,
          blockTitle: '报价单',
          statusText: progress.mainQuote.statusLabel,
          totalText: formatMoney(progress.mainQuote.total),
          lines: mapLines(progress.mainQuote.lines)
        });
      }
      supplements.forEach((quote) => {
        quoteBlocks.push({
          ...quote,
          blockTitle: `第 ${quote.changeNo} 次增项`,
          lines: mapLines(quote.lines)
        });
      });
      const quality = progress.quality ? {
        ...progress.quality,
        declaredAtText: progress.quality.declaredAt
          ? formatDate(new Date(progress.quality.declaredAt).getTime(), true)
          : ''
      } : null;
      const pending = supplements.filter((quote) => quote.canDecide).slice(-1)[0] || null;
      let pendingLines = [];
      if (pending) {
        const oldPending = this.data.activeSupplementId === pending.id ? this.data.pendingLines : [];
        pendingLines = pending.lines.map((line) => {
          const previous = oldPending.find((item) => item.id === line.id);
          return { ...line, draftDecision: previous ? previous.draftDecision : 'agree' };
        });
      }
      const teardownReport = progress.teardownReport ? {
        ...progress.teardownReport,
        publishedAtText: progress.teardownReport.publishedAt
          ? formatDate(new Date(progress.teardownReport.publishedAt).getTime(), true)
          : ''
      } : null;
      const settlement = progress.settlement ? {
        ...progress.settlement,
        dueText: formatMoney(progress.settlement.amounts.due),
        paidText: formatMoney(progress.settlement.amounts.paid),
        feeGroups: (progress.settlement.feeGroups || []).map((group) => ({
          ...group,
          isDiscount: group.amount < 0,
          amountText: (group.amount < 0 ? '-' : '') + formatMoney(Math.abs(group.amount))
        })),
        items: (progress.settlement.items || []).map((item) => ({
          ...item,
          amountText: formatMoney(item.amount),
          feeSplitText: item.feeSplit
            ? `配件/材料 ${formatMoney(item.feeSplit.partsFee)} · 工时 ${formatMoney(item.feeSplit.laborFee)}${item.feeSplit.otherFee ? ` · 其他 ${formatMoney(item.feeSplit.otherFee)}` : ''}`
            : ''
        }))
      } : null;
      this.setData({
        progress,
        items,
        supplements,
        pending,
        pendingLines,
        activeSupplementId: pending ? pending.id : '',
        teardownReport,
        settlement,
        quoteBlocks,
        quality,
        delivery: progress.delivery || null,
        nodes: (progress.nodes || []).map((node) => ({
          ...node,
          atText: node.at ? formatDate(new Date(node.at).getTime(), true) : ''
        })),
        loading: false,
        refreshing: false,
        error: '',
        lastUpdatedText: formatDate(Date.now(), true)
      }, () => this.recalculatePending());
    }).catch((error) => {
      this.setData({ loading: false, refreshing: false, error: error.message || '进度加载失败' });
    });
  },

  recalculatePending() {
    const total = this.data.pendingLines
      .filter((line) => line.draftDecision === 'agree')
      .reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
    this.setData({ pendingTotalText: formatMoney(total) });
  },

  chooseLine(event) {
    if (this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const decision = event.currentTarget.dataset.decision;
    if (!['agree', 'reject'].includes(decision)) return;
    this.setData({ [`pendingLines[${index}].draftDecision`]: decision }, () => this.recalculatePending());
    if (decision === 'agree') validation.clearFieldError(this, 'pendingAgree');
  },

  closeFormErrors() { validation.closeErrors(this); },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  previewPhoto(event) {
    const current = event.currentTarget.dataset.url;
    const urls = event.currentTarget.dataset.urls || [current];
    if (current) wx.previewImage({ current, urls });
  },

  previewTeardownPhoto(event) {
    const current = event.currentTarget.dataset.url;
    const urls = ((this.data.teardownReport && this.data.teardownReport.findings) || [])
      .flatMap((finding) => (finding.photos || []).map((photo) => photo.url));
    if (current) wx.previewImage({ current, urls: urls.length ? urls : [current] });
  },

  confirmSupplement() {
    const pending = this.data.pending;
    if (!pending || this.data.submitting) return;
    const hasAgreed = this.data.pendingLines.some((line) => line.draftDecision === 'agree' && line.kind !== 'inspection');
    if (!hasAgreed) {
      return validation.showErrors(this, [{
        key: 'pendingAgree',
        label: '增项选择',
        message: '请至少同意一项；都不处理可点下方“暂不处理”',
        target: 'owner-progress-pending'
      }], { title: '请选择同意的增项', toast: false });
    }
    wx.showModal({
      title: '同意本次增项？',
      content: `本次同意金额 ${this.data.pendingTotalText}。确认后，仅同意项目进入施工和结算。`,
      confirmText: '同意增项',
      success: (result) => {
        if (!result.confirm) return;
        this.submitDecision(pending, {
          action: 'confirm',
          decisions: this.data.pendingLines.map((line) => ({
            lineId: line.id,
            decision: line.draftDecision,
            note: ''
          }))
        });
      }
    });
  },

  deferSupplement() {
    const pending = this.data.pending;
    if (!pending || this.data.submitting) return;
    wx.showModal({
      title: '本次暂不处理？',
      content: '整张增项将标记为暂不处理，不进入施工和结算；之后需要时可联系门店重新报价。',
      editable: true,
      placeholderText: '可填写原因（选填）',
      confirmText: '暂不处理',
      success: (result) => {
        if (!result.confirm) return;
        this.submitDecision(pending, { action: 'reject', reason: String(result.content || '').trim() });
      }
    });
  },

  submitDecision(pending, payload) {
    this.setData({ submitting: true });
    api.decideOwnerSupplement(this.data.token, pending.id, payload).then(() => {
      wx.showToast({ title: payload.action === 'confirm' ? '增项已确认' : '已记录暂不处理', icon: 'success' });
      this.load(true);
      this.loadQa();
    }).catch((error) => wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 }))
      .finally(() => this.setData({ submitting: false }));
  },

  onShareAppMessage() {
    return {
      title: `施工进度 · ${this.data.progress ? this.data.progress.plate : '辙见'}`,
      path: `/pages/owner/progress/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
