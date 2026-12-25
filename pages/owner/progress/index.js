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
    openNodes: {}
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '' });
    this.load();
  },

  toggleNode(event) {
    const key = event.currentTarget.dataset.key;
    if (!key) return;
    this.setData({ [`openNodes.${key}`]: !this.data.openNodes[key] });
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
      // 收起的节点只留一行摘要，展开才看全文，避免进度页整屏密排。
      const summaryFor = (node) => {
        if (node.key === 'confirmed') return quoteBlocks.length ? `${quoteBlocks.length} 张单据 · 主报价 ${quoteBlocks[0].totalText}` : '';
        if (node.key === 'teardown') {
          if (teardownReport) return `拆检报告 · 发现异常 ${(teardownReport.summary || {}).abnormal || 0} 项`;
          return progress.teardownPending ? '拆检进行中' : '';
        }
        if (node.key === 'repair') return items.length ? `${progress.doneCount}/${progress.totalItems} 项已完成` : '';
        if (node.key === 'completion') return quality ? `${(quality.projectResults || []).length} 项检验已记录` : '';
        if (node.key === 'settled') return settlement ? `应收 ${settlement.dueText} · 实收 ${settlement.paidText}` : '';
        if (node.key === 'delivered') {
          if (!progress.delivery) return '';
          return progress.delivery.finalMileage ? `交车里程 ${progress.delivery.finalMileage} km` : '交车信息已记录';
        }
        return '';
      };
      const nodes = (progress.nodes || []).map((node) => ({
        ...node,
        atText: node.at ? formatDate(new Date(node.at).getTime(), true) : '',
        summary: summaryFor(node),
        hasContent: node.key === 'repair'
          || (node.key === 'confirmed' && quoteBlocks.length > 0)
          || (node.key === 'teardown' && !!teardownReport)
          || (node.key === 'completion' && !!quality)
          || (node.key === 'settled' && !!settlement)
          || (node.key === 'delivered' && !!progress.delivery)
      }));
      const currentKey = (nodes.find((node) => node.active) || nodes[nodes.length - 1] || {}).key || '';
      const openNodes = {};
      nodes.forEach((node) => {
        openNodes[node.key] = Object.prototype.hasOwnProperty.call(this.data.openNodes, node.key)
          ? this.data.openNodes[node.key]
          : node.key === currentKey;
      });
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
        nodes,
        openNodes,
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
