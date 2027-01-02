const api = require('../../services/api');
const { decorateReport, formatReportDateTime } = require('../../utils/precheck-report');
const { scopeLabel } = require('../../constants/precheck-report');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');

Page({
  data: {
    orderId: '',
    loading: true,
    error: '',
    report: null,
    missingHandling: [],
    canPublish: false,
    canWrite: false,
    publishing: false,
    latest: null,
    precheckCompleted: false,
    finished: false,
    ownerLink: null,
    sharePath: '',
    scopeChoices: [],
    selectedScopeIndex: 0,
    selectedScope: '',
    selectedScopeLabel: '',
    selectedScopeDesc: '',
    perm: {},
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onLoad(options = {}) {
    this.setData({ orderId: options.id || '' });
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canWrite: !!perm.precheckWrite && !!perm.orderRead });
    if (this.data.orderId) {
      if (this._loadedOnce) this.load();
      else this.load();
    } else {
      this.setData({ loading: false, error: '缺少工单编号' });
    }
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  onRetry() {
    this.load();
  },

  load(silent) {
    if (!this.data.orderId) return;
    if (!silent) this.setData({ loading: true, error: '', formErrorVisible: false });
    else this.setData({ error: '', formErrorVisible: false });
    Promise.all([
      api.getPrecheckReport(this.data.orderId),
      api.getOrder(this.data.orderId).catch(() => null)
    ]).then(([result, order]) => {
      this._loadedOnce = true;
      const latest = result.latest ? Object.assign({}, result.latest, {
        publishedAtText: formatReportDateTime(result.latest.publishedAt)
      }) : null;
      const finished = !!(order && (order.deliveredAt || order.report || order.cancelledAt));
      const precheckCompleted = !!(order && order.precheckCompletedAt);
      const canPublish = !!result.canPublish
        && !!precheckCompleted
        && !finished
        && this.data.canWrite;
      const scopeChoices = result.scopeChoices || [];
      // 已有报告时默认沿用其范围：普通重发不应因阶段推导变化而被误判为「主动改范围」。
      const defaultScope = (latest && latest.scope) || result.defaultScope || 'precheck';
      const scopeIndex = Math.max(0, scopeChoices.findIndex((c) => c.key === defaultScope));
      const chosen = scopeChoices[scopeIndex] || scopeChoices[0] || {};
      const selectedScope = chosen.key || defaultScope;
      const report = decorateReport(result.report);
      if (report) {
        // 预览主体徽标必须与最新报告范围/当前选择一致，不能停留在阶段推导值。
        report.scope = selectedScope;
        report.scopeLabel = chosen.label || scopeLabel(selectedScope);
      }
      this.setData({
        report,
        missingHandling: result.missingHandling || [],
        latest,
        canPublish,
        precheckCompleted,
        finished,
        scopeChoices,
        selectedScopeIndex: scopeIndex,
        selectedScope,
        selectedScopeLabel: chosen.label || scopeLabel(selectedScope),
        selectedScopeDesc: chosen.desc || '',
        loading: false
      });
    }).catch((error) => {
      this._loadedOnce = true;
      this.setData({ loading: false, error: error.message || '检查报告加载失败' });
    });
  },

  validatePublish() {
    if (!this.data.precheckCompleted) {
      validation.showErrors(this, [{
        key: 'precheck',
        label: '预检尚未完成',
        message: '请先完成并保存检查结果，再发布报告',
        target: 'report-precheck-state',
        action: 'inspect'
      }], {
        title: '发布前还差一步',
        summary: '请先完成预检，再发布报告',
        toast: false
      });
      return false;
    }
    if (this.data.missingHandling.length) {
      validation.showErrors(this, [{
        key: 'handling',
        label: '异常项缺少处理结论',
        message: `还有 ${this.data.missingHandling.length} 项异常未选择处理结论，请返回预检补齐`,
        action: 'inspect'
      }], {
        title: '发布前还差一步',
        summary: `还有 ${this.data.missingHandling.length} 项异常未选择处理结论`,
        toast: false,
        locate: false
      });
      return false;
    }
    return true;
  },

  publish() {
    return this.doPublish(false);
  },

  publishAndSend() {
    return this.doPublish(true);
  },

  doPublish(sendAfter) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return false;
    if (this.data.publishing) return false;
    if (!this.validatePublish()) return false;
    this.setData({ publishing: true });
    api.publishPrecheckReport(this.data.orderId, this.data.selectedScope).then((result) => {
      if (!sendAfter) wx.showToast({ title: (result.scopeLabel || '检查报告') + '已发布', icon: 'success' });
      this.load(true);
      if (sendAfter) this.generateShareLink();
    }).catch((error) => {
      wx.showToast({ title: error.message || '发布失败，请稍后重试', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ publishing: false }));
  },

  onScopeChange(event) {
    const index = Number(event.detail.value);
    const choice = this.data.scopeChoices[index] || {};
    const selectedScope = choice.key || this.data.selectedScope;
    const patch = {
      selectedScopeIndex: index,
      selectedScope,
      selectedScopeLabel: choice.label || scopeLabel(selectedScope),
      selectedScopeDesc: choice.desc || ''
    };
    if (this.data.report) {
      patch['report.scope'] = selectedScope;
      patch['report.scopeLabel'] = choice.label || scopeLabel(selectedScope);
    }
    this.setData(patch);
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.closeErrors(this);
    if (error.action === 'inspect') {
      this.goInspect();
      return;
    }
    validation.locate(this, error);
  },

  goInspect() {
    wx.navigateTo({ url: '/pages/inspect/index?id=' + this.data.orderId });
  },

  createShareLink() {
    if (!this.data.latest) {
      wx.showToast({ title: '请先发布报告，再发送给车主', icon: 'none' });
      return;
    }
    if (this.data.ownerLink) {
      this.setData({ ownerLink: null, sharePath: '' });
      return;
    }
    this.generateShareLink();
  },

  generateShareLink() {
    if (this._shareLinkPending) return;
    this._shareLinkPending = true;
    wx.showLoading({ title: '生成分享入口', mask: true });
    api.createOwnerLink(this.data.orderId, 'precheck').then((link) => {
      const sharePath = link.token
        ? `/pages/owner/precheck/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({ ownerLink: Object.assign({}, link, { path: sharePath }), sharePath });
    }).catch((error) => {
      wx.showToast({ title: error.message || '暂时无法生成分享入口', icon: 'none' });
    }).finally(() => {
      this._shareLinkPending = false;
      wx.hideLoading();
    });
  },

  copyPath() {
    if (!this.data.sharePath) return;
    wx.setClipboardData({
      data: this.data.sharePath,
      success: () => wx.showToast({ title: '报告路径已复制', icon: 'none' })
    });
  },

  closeShare() {
    this.setData({ ownerLink: null, sharePath: '' });
  },

  noop() {},

  goOrder() {
    wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  onShareAppMessage() {
    const path = this.data.sharePath
      || (this.data.ownerLink && this.data.ownerLink.path)
      || '/pages/workbench/index';
    return {
      title: `车辆检查报告 · ${this.data.report && this.data.report.vehicle ? this.data.report.vehicle.plate : '辙见'}`,
      path
    };
  }
});
