const api = require('../../services/api');
const validation = require('../../utils/form-validation');
const { formatMoney } = require('../../utils/format');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const {
  TEARDOWN_RESULTS,
  TEARDOWN_RESULT_LABELS,
  hasOpenEndedFeeTerms
} = require('../../constants/teardown');

const RESULT_OPTIONS = TEARDOWN_RESULTS.map((value) => ({ value, label: TEARDOWN_RESULT_LABELS[value] }));
const CONFIRM_CHANNELS = [
  { value: 'pending', label: '车主小程序确认' },
  { value: 'staff_recorded', label: '店员核对线下确认' }
];

function authorizationStatusLabel(status) {
  if (status === 'confirmed') return '车主已同意';
  if (status === 'pending') return '待车主确认';
  return '未授权';
}

function decorateJudgments(judgments) {
  return (judgments || []).map((row) => Object.assign({}, row, {
    sourceText: row.sourceItemName ? `${row.sourceLabel} · ${row.sourceItemName}` : row.sourceLabel,
    decided: row.status !== 'pending'
  }));
}

function decorateAuthorizations(authorizations) {
  return (authorizations || []).map((row) => Object.assign({}, row, {
    amountText: formatMoney(row.amount || 0),
    partsText: (row.parts || []).join('、'),
    statusLabel: authorizationStatusLabel(row.status)
  }));
}

function decorateItems(items) {
  return (items || []).map((item) => ({
    id: item.id,
    part: item.part,
    reason: item.reason,
    inspectTarget: item.inspectTarget,
    source: item.source,
    sourceLabel: item.sourceLabel,
    sourceItemName: item.sourceItemName,
    sourceText: item.sourceItemName ? `${item.sourceLabel} · ${item.sourceItemName}` : item.sourceLabel,
    result: item.result,
    resultLabel: item.resultLabel,
    finding: item.finding,
    photos: item.photos || [],
    authorizationId: item.authorizationId,
    authorizationStatus: item.authorizationStatus,
    authorizationStatusLabel: item.authorizationId ? authorizationStatusLabel(item.authorizationStatus) : '未授权',
    authorizationAmountText: formatMoney(item.authorizationAmount || 0),
    editable: !!item.editable,
    recordable: !!item.recordable
  }));
}

Page({
  data: {
    orderId: '',
    loading: true,
    error: '',
    view: null,
    steps: [],
    step: 0,
    finished: false,
    precheckCompleted: false,
    canDraft: false,
    canEditItems: false,
    canPublish: false,
    counts: { total: 0, unbound: 0, authorized: 0, pending: 0, missingResult: 0 },
    missingResultParts: [],
    missingResultText: '',
    abnormalItems: [],
    judgments: [],
    items: [],
    authRows: [],
    recordRows: [],
    authorizations: [],
    reports: [],
    latestReport: null,
    resultOptions: RESULT_OPTIONS,
    channelLabels: CONFIRM_CHANNELS.map((channel) => channel.label),
    drafting: false,
    draftMessage: '',
    overrideForm: { visible: false, judgmentId: '', part: '', reason: '', inspectTarget: '', note: '' },
    itemForm: { visible: false, id: '', part: '', reason: '', inspectTarget: '', source: 'manual', sourceItemName: '' },
    authForm: { amountYuan: '', feeTerms: '', risks: '', confirmChannel: 'pending' },
    channelIndex: 0,
    authorizing: false,
    savingItems: false,
    savingResults: false,
    publishing: false,
    ownerLink: null,
    sharePath: '',
    shareTitle: '',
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
    refreshPermissions(this);
    if (this.data.orderId) this.load();
    else this.setData({ loading: false, error: '缺少工单编号' });
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  onRetry() {
    this.load();
  },

  load() {
    if (!this.data.orderId) return;
    this.setData({ loading: true, error: '' });
    api.getTeardown(this.data.orderId).then((view) => {
      this.applyView(view);
      this.setData({ loading: false });
    }).catch((error) => {
      this.setData({ loading: false, error: error.message || '拆检记录加载失败' });
    });
  },

  applyView(view) {
    const items = decorateItems(view.items);
    this.setData({
      view,
      steps: view.steps || [],
      step: view.step || 0,
      finished: !!view.finished,
      precheckCompleted: !!view.precheckCompleted,
      canDraft: !!view.canDraft,
      canEditItems: !!view.canEditItems,
      canPublish: !!view.canPublish,
      counts: view.counts || { total: 0, unbound: 0, authorized: 0, pending: 0, missingResult: 0 },
      missingResultParts: view.missingResultParts || [],
      missingResultText: (view.missingResultParts || []).join('、'),
      abnormalItems: view.abnormalItems || [],
      judgments: decorateJudgments(view.judgments),
      items,
      // 只有未授权的部位可以进入新的授权；已授权部位要改范围必须重新登记并重新授权。
      authRows: items.filter((item) => item.editable).map((item) => Object.assign({}, item, { selected: true })),
      // 只有挂在车主已同意授权下的部位才能记录拆检结果。
      recordRows: items.filter((item) => item.recordable).map((item) => Object.assign({}, item, {
        draftResult: item.result || '',
        draftFinding: item.finding || '',
        draftPhotos: []
      })),
      authorizations: decorateAuthorizations(view.authorizations),
      reports: view.reports || [],
      latestReport: view.latestReport || null
    });
  },

  // ---------- AI 清单草稿：逐项过目，没有批量确认 ----------
  generatePlan(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.drafting || !this.data.canDraft) return;
    const force = !!(event && event.currentTarget && event.currentTarget.dataset.force);
    this.setData({ drafting: true, draftMessage: '' });
    api.generateTeardownPlan(this.data.orderId, { force }).then((view) => {
      this.applyView(view);
      const message = view.message
        || (view.reused ? '已复用同一份预检事实的草稿' : (view.undecided && view.undecided.length ? `有 ${view.undecided.length} 条草稿依据不足，未进入清单` : ''));
      this.setData({ draftMessage: message });
    }).catch((error) => {
      wx.showToast({ title: error.message || 'AI 清单暂不可用，可手工登记', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ drafting: false }));
  },

  decidePlanItem(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const judgmentId = dataset.id;
    const action = dataset.action;
    if (!judgmentId || !action) return;
    if (action === 'override') {
      this.openOverride(judgmentId);
      return;
    }
    this.submitDecision(judgmentId, { action });
  },

  openOverride(judgmentId) {
    const row = this.data.judgments.find((item) => item.judgmentId === judgmentId);
    this.setData({
      overrideForm: {
        visible: true,
        judgmentId,
        part: row ? row.part : '',
        reason: row ? row.reason : '',
        inspectTarget: row ? row.inspectTarget : '',
        note: ''
      }
    });
  },

  closeOverride() {
    this.setData({ 'overrideForm.visible': false });
  },

  onOverrideInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`overrideForm.${field}`]: event.detail.value });
    validation.clearFieldError(this, field);
  },

  submitOverride() {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const form = this.data.overrideForm;
    const errors = validation.collectErrors([
      { key: 'part', label: '拆检部位', target: 'teardown-override-part', message: '请填写拆检部位' },
      { key: 'reason', label: '为什么必须拆', target: 'teardown-override-reason', message: '请写明为什么必须拆' },
      { key: 'inspectTarget', label: '拆完看什么', target: 'teardown-override-target', message: '请写明拆完看什么' }
    ], form).errors;
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '改判还差几项', toast: false });
    }
    this.submitDecision(form.judgmentId, {
      action: 'override',
      part: form.part,
      reason: form.reason,
      inspectTarget: form.inspectTarget,
      note: form.note
    });
  },

  submitDecision(judgmentId, payload) {
    api.decideTeardownPlanItem(this.data.orderId, judgmentId, payload).then((result) => {
      this.applyView(result.teardown);
      this.setData({ 'overrideForm.visible': false });
      wx.showToast({ title: payload.action === 'reject' ? '已否决' : '已记入清单', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '操作失败，请重试', icon: 'none', duration: 2800 });
    });
  },

  // ---------- 清单：未授权项可增删改 ----------
  openItemForm(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const id = (event && event.currentTarget && event.currentTarget.dataset.id) || '';
    const item = id ? this.data.items.find((row) => row.id === id) : null;
    this.setData({
      itemForm: {
        visible: true,
        id: item ? item.id : '',
        part: item ? item.part : '',
        reason: item ? item.reason : '',
        inspectTarget: item ? item.inspectTarget : '',
        source: item ? item.source : 'manual',
        sourceItemName: item ? item.sourceItemName : ''
      }
    });
  },

  closeItemForm() {
    this.setData({ 'itemForm.visible': false });
  },

  onItemInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`itemForm.${field}`]: event.detail.value });
    validation.clearFieldError(this, field);
  },

  submitItemForm() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.savingItems) return;
    const form = this.data.itemForm;
    const errors = validation.collectErrors([
      { key: 'part', label: '拆检部位', target: 'teardown-item-part', message: '请填写拆检部位' },
      { key: 'reason', label: '为什么必须拆', target: 'teardown-item-reason', message: '请写明为什么必须拆' },
      { key: 'inspectTarget', label: '拆完看什么', target: 'teardown-item-target', message: '请写明拆完看什么' }
    ], form).errors;
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '登记还差几项', toast: false });
    }
    this.setData({ savingItems: true });
    api.saveTeardownItems(this.data.orderId, {
      items: [{
        id: form.id,
        part: form.part,
        reason: form.reason,
        inspectTarget: form.inspectTarget,
        source: form.source || 'manual',
        sourceItemName: form.sourceItemName || ''
      }]
    }).then((view) => {
      this.applyView(view);
      this.setData({ 'itemForm.visible': false });
      wx.showToast({ title: '清单已更新', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '清单保存失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ savingItems: false }));
  },

  removeItem(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const id = event.currentTarget.dataset.id;
    if (!id || this.data.savingItems) return;
    this.setData({ savingItems: true });
    api.saveTeardownItems(this.data.orderId, { removeIds: [id] }).then((view) => {
      this.applyView(view);
    }).catch((error) => {
      wx.showToast({ title: error.message || '删除失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ savingItems: false }));
  },

  // ---------- 授权：确定一定要拆才发起，金额必须明确 ----------
  toggleAuthItem(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.authRows[index]) return;
    this.setData({ [`authRows[${index}].selected`]: !this.data.authRows[index].selected });
  },

  onAuthInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`authForm.${field}`]: event.detail.value });
    validation.clearFieldError(this, field);
  },

  onChannelChange(event) {
    const index = Number(event.detail.value) || 0;
    const channel = CONFIRM_CHANNELS[index] || CONFIRM_CHANNELS[0];
    this.setData({ channelIndex: index, 'authForm.confirmChannel': channel.value });
  },

  createAuthorization() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    if (this.data.authorizing) return;
    const form = this.data.authForm;
    const itemIds = this.data.authRows.filter((row) => row.selected).map((row) => row.id);
    const amountCents = Math.round((Number(form.amountYuan) || 0) * 100);
    const errors = [];
    if (!itemIds.length) {
      errors.push({ key: 'itemIds', label: '拆检部位', target: 'teardown-auth-items', message: '请先登记并勾选本次要拆的部位' });
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      errors.push({ key: 'amountYuan', label: '拆检费用', target: 'teardown-auth-amount', message: '请填写明确的拆检费用' });
    }
    if (!String(form.feeTerms || '').trim()) {
      errors.push({ key: 'feeTerms', label: '费用约定', target: 'teardown-auth-terms', message: '请填写费用约定' });
    } else if (hasOpenEndedFeeTerms(form.feeTerms)) {
      errors.push({ key: 'feeTerms', label: '费用约定', target: 'teardown-auth-terms', message: '拆检授权必须写明明确费用，不做上限授权，也不做按实结算' });
    }
    if (String(form.risks || '').trim().length < 2) {
      errors.push({ key: 'risks', label: '可预见风险', target: 'teardown-auth-risks', message: '请写明拆检可预见风险' });
    }
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '发起授权前还差几项', toast: false });
    }
    this.setData({ authorizing: true });
    api.createTeardownAuthorization(this.data.orderId, {
      amount: amountCents,
      feeTerms: String(form.feeTerms).trim(),
      risks: String(form.risks).trim(),
      itemIds,
      confirmChannel: form.confirmChannel
    }).then((view) => {
      this.applyView(view);
      this.setData({ authForm: { amountYuan: '', feeTerms: '', risks: '', confirmChannel: 'pending' }, channelIndex: 0 });
      wx.showToast({ title: form.confirmChannel === 'pending' ? '已发起，等待车主确认' : '已记录车主确认', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '授权发起失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ authorizing: false }));
  },

  // 合并发送：预检报告、拆检方案、拆检报价一个链接发给车主，一次确认。
  sendAuthorizationLink(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.showLoading({ title: '生成确认入口', mask: true });
    api.createOwnerLink(this.data.orderId, 'package', '', id).then((link) => {
      const sharePath = link.token
        ? `/pages/owner/package/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({
        ownerLink: Object.assign({}, link, { path: sharePath }),
        sharePath,
        shareTitle: '检查报告与拆检方案'
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '暂时无法生成确认入口', icon: 'none', duration: 2600 });
    }).finally(() => wx.hideLoading());
  },

  // ---------- 拆检结果：只记录车主已同意授权的部位 ----------
  setDraftResult(event) {
    const index = Number(event.currentTarget.dataset.index);
    const result = event.currentTarget.dataset.result;
    if (!Number.isInteger(index) || !this.data.recordRows[index] || !result) return;
    this.setData({ [`recordRows[${index}].draftResult`]: result });
  },

  onFindingInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.recordRows[index]) return;
    this.setData({ [`recordRows[${index}].draftFinding`]: event.detail.value });
  },

  choosePhoto(event) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const row = this.data.recordRows[index];
    if (!row) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (result) => {
        const file = result.tempFiles && result.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ [`recordRows[${index}].uploading`]: true });
        api.uploadImage(file.tempFilePath, 'teardown').then((uploaded) => {
          const photos = (this.data.recordRows[index].draftPhotos || []).concat([{
            url: uploaded.url,
            previewUrl: uploaded.previewUrl || uploaded.url,
            caption: ''
          }]);
          this.setData({ [`recordRows[${index}].draftPhotos`]: photos });
        }).catch((error) => {
          wx.showToast({ title: error.message || '照片上传失败', icon: 'none' });
        }).finally(() => this.setData({ [`recordRows[${index}].uploading`]: false }));
      }
    });
  },

  removeDraftPhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const photoIndex = Number(event.currentTarget.dataset.photoIndex);
    const row = this.data.recordRows[index];
    if (!row || !Number.isInteger(photoIndex)) return;
    const photos = (row.draftPhotos || []).filter((item, i) => i !== photoIndex);
    this.setData({ [`recordRows[${index}].draftPhotos`]: photos });
  },

  previewPhoto(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const urls = this.data.recordRows.reduce((list, row) => {
      return list.concat((row.photos || []).map((photo) => photo.url), (row.draftPhotos || []).map((photo) => photo.previewUrl));
    }, []).filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  saveResults() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.savingResults) return;
    const errors = [];
    const payload = [];
    this.data.recordRows.forEach((row, index) => {
      if (!row.draftResult) return;
      if (row.draftResult === 'abnormal') {
        if (!String(row.draftFinding || '').trim()) {
          errors.push({ key: `finding-${row.id}`, label: row.part, target: `teardown-finding-${index}`, message: `「${row.part}」发现异常请写明现象` });
        }
        if (!(row.photos || []).length && !(row.draftPhotos || []).length) {
          errors.push({ key: `photo-${row.id}`, label: row.part, target: `teardown-photo-${index}`, message: `「${row.part}」发现异常请至少拍一张现场照片` });
        }
      }
      payload.push({
        id: row.id,
        result: row.draftResult,
        finding: String(row.draftFinding || '').trim(),
        photos: (row.draftPhotos || []).map((photo) => ({ url: photo.url, caption: photo.caption || '' }))
      });
    });
    if (!payload.length) {
      return validation.showErrors(this, [{
        key: 'results',
        label: '拆检结果',
        target: 'teardown-results',
        message: '请先选择要记录的拆检结果'
      }], { title: '还没有可保存的结果', toast: false });
    }
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '保存结果前还差几项', toast: false });
    }
    this.setData({ savingResults: true });
    api.saveTeardownResults(this.data.orderId, { items: payload }).then((view) => {
      this.applyView(view);
      wx.showToast({ title: '拆检结果已保存', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '结果保存失败', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ savingResults: false }));
  },

  // ---------- 报告 ----------
  publishReport() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.publishing) return;
    this.setData({ publishing: true });
    api.publishTeardownReport(this.data.orderId).then((result) => {
      this.applyView(result);
      wx.showToast({ title: '拆检报告已发布', icon: 'success' });
    }).catch((error) => {
      wx.showToast({ title: error.message || '发布失败，请稍后重试', icon: 'none', duration: 2800 });
    }).finally(() => this.setData({ publishing: false }));
  },

  shareReport() {
    if (!this.data.latestReport) {
      wx.showToast({ title: '请先发布拆检报告', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '生成分享入口', mask: true });
    api.createOwnerLink(this.data.orderId, 'teardown').then((link) => {
      const sharePath = link.token
        ? `/pages/owner/teardown/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({
        ownerLink: Object.assign({}, link, { path: sharePath }),
        sharePath,
        shareTitle: '拆检报告'
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '暂时无法生成分享入口', icon: 'none' });
    }).finally(() => wx.hideLoading());
  },

  copyPath() {
    if (!this.data.sharePath) return;
    wx.setClipboardData({
      data: this.data.sharePath,
      success: () => wx.showToast({ title: '页面路径已复制', icon: 'none' })
    });
  },

  closeShare() {
    this.setData({ ownerLink: null, sharePath: '', shareTitle: '' });
  },

  noop() {},

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.closeErrors(this);
    validation.locate(this, error);
  },

  goInspect() {
    wx.navigateTo({ url: '/pages/inspect/index?id=' + this.data.orderId });
  },

  goOrder() {
    wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  onShareAppMessage() {
    const path = this.data.sharePath
      || (this.data.ownerLink && this.data.ownerLink.path)
      || '/pages/workbench/index';
    return {
      title: `${this.data.shareTitle || '拆检'} · ${this.data.view && this.data.view.plate ? this.data.view.plate : '辙见'}`,
      path
    };
  }
});
