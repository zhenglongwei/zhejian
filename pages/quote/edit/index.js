const api = require('../../../services/api');
const { formatMoney } = require('../../../utils/format');
const { buildReportPicker } = require('../../../utils/quote-report');
const orderDraft = require('../../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');

// 报价依据照片必须是已确认说明的真实照片；检查项 photoId 可能是尚未落库的临时 ID。
function confirmedEvidencePhotos(order) {
  return (order && order.photos || []).filter((photo) => {
    return photo.caption && photo.caption !== '待配文' && photo.captionStatus === 'confirmed';
  });
}

function findingForLine(order, line) {
  const findings = (order && order.findings) || [];
  const name = String(line && line.name || '').trim();
  if (!name) return null;
  return findings.find((finding) => String(finding.title || '').trim() === name) || null;
}

function autoPhotoIdForLine(order, line, photos) {
  const currentId = line && line.photoId;
  const allPhotos = (order && order.photos) || [];
  // 已保存的真实绑定优先，即使照片说明后来变为待核对，也不能静默替换。
  if (currentId && allPhotos.some((photo) => photo.id === currentId)) return currentId;
  const finding = findingForLine(order, line);
  if (!finding) return currentId || '';
  if (finding.photoId && photos.some((photo) => photo.id === finding.photoId)) return finding.photoId;
  const linked = photos.filter((photo) => photo.inspectionItemId === finding.id);
  // 检查项上的 new_photos_* 可能是尚未落库的临时 ID；没有真实关联图时应清空。
  return (linked[0] && linked[0].id) || '';
}

function withAutoEvidencePhotos(order, lines, photos) {
  return (lines || []).map((line) => Object.assign({}, line, {
    photoId: autoPhotoIdForLine(order, line, photos || [])
  }));
}

const DETECTION_TERMS = ['后续抵扣维修费', '维修后免收', '不修也要付', '查不出原因不付', '其他'];

function detectionTermOptions(selectedTerms) {
  const terms = selectedTerms || [];
  return DETECTION_TERMS.map((name) => {
    const checked = terms.includes(name);
    return { name, checked };
  });
}

function blankLine(name) {
  return {
    key: 'l_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    name: name || '',
    qty: 1,
    price: 0,
    priceText: '',
    amountText: formatMoney(0),
    note: '',
    photoId: '',
    supplyType: '',
    partSource: '',
    partBrand: '',
    partModel: '',
    warranty: ''
  };
}

function detectionTermsState(feeTerms) {
  const terms = [];
  const customParts = [];
  String(feeTerms || '').split('；').filter(Boolean).forEach((term) => {
    if (DETECTION_TERMS.includes(term)) {
      terms.push(term);
    } else {
      terms.push('其他');
      customParts.push(term.replace(/^其他：/, ''));
    }
  });
  const uniqueTerms = terms.filter((term, index) => terms.indexOf(term) === index);
  return {
    detectionTerms: uniqueTerms,
    detectionTermsOptions: detectionTermOptions(uniqueTerms),
    detectionCustomTerms: customParts.join('；'),
    showCustomTerms: uniqueTerms.includes('其他')
  };
}

function lineFromQuote(line) {
  const price = Number(line.price) || 0;
  return Object.assign(blankLine(line.name), {
    id: line.id,
    qty: line.qty,
    price,
    priceText: price ? (price / 100).toFixed(2) : '',
    amountText: formatMoney((Number(line.qty) || 0) * price),
    note: line.evidence ? (line.evidence.note || '') : '',
    photoId: line.evidence ? (line.evidence.photoId || '') : '',
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    partBrand: line.partBrand || '',
    partModel: line.partModel || '',
    warranty: line.warranty || ''
  });
}

Page({
  data: {
    orderId: '',
    quoteKind: 'main',
    isSupplement: false,
    changeReason: '',
    order: null,
    authorizations: [],
    selectedAuthorizationId: '',
    showAuthorization: false,
    authForm: { kind: 'deep_diagnosis', amountText: '', feeTerms: DETECTION_TERMS[0], scopeReason: '', risks: '', confirmChannel: 'pending' },
    lines: [],
    photos: [],
    detectionEnabled: false,
    detectionPriceText: '',
    detectionPrice: 0,
    detectionTerms: [],
    detectionTermsOptions: detectionTermOptions(),
    partSourceOptions: [
      { value: 'store', label: '门店提供' },
      { value: 'customer', label: '车主自带' },
      { value: 'other', label: '其他来源' }
    ],
    detectionCustomTerms: '',
    showCustomTerms: false,
    diagnosisLink: null,
    diagnosisAuthorization: null,
    quoteOwnerLink: null,
    quoteOwnerLinkTitle: '',
    quoteOwnerLinkTip: '',
    availableReports: [],
    selectedReportId: '',
    selectedReportLabel: '',
    selectedReportPublishedAtText: '',
    selectedReportIndex: 0,
    totalText: '¥0',
    readOnly: false,
    quoteLocked: false,
    submitting: false,
    aiLoading: false,
    showAiPanel: false,
    aiSuggestions: [],
    canWrite: false,
    canAuthorize: false,
    accessDenied: false
  },

  onShow() {
    const perm = refreshPermissions(this);
    const readOnly = !perm.quoteWrite || this.data.quoteLocked;
    this.setData({
      canWrite: perm.quoteWrite && !readOnly,
      canAuthorize: perm.diagnosticAuthorize && !readOnly,
      readOnly,
      accessDenied: !perm.quoteRead
    });
  },

  onBack() {
    wx.navigateBack();
  },

  noop() {},

  closeDiagnosisLink() {
    this.setData({ diagnosisLink: null, diagnosisAuthorization: null });
  },

  closeQuoteOwnerLink() {
    this.setData({ quoteOwnerLink: null });
    wx.navigateBack();
  },

  copyQuoteOwnerPath() {
    if (!this.data.quoteOwnerLink) return;
    wx.setClipboardData({
      data: this.data.quoteOwnerLink.path,
      success: () => wx.showToast({ title: '车主页面路径已复制', icon: 'none' })
    });
  },

  onReportChange(event) {
    const index = Number(event.detail.value);
    const report = this.data.availableReports[index];
    if (!report) return;
    this.setData({
      selectedReportIndex: index,
      selectedReportId: report.id,
      selectedReportLabel: report.scopeLabel || '',
      selectedReportPublishedAtText: report.publishedAtText || ''
    });
    const quoteId = (this.data.quoteOwnerLink && this.data.quoteOwnerLink.quoteId) || '';
    if (!quoteId) return;
    api.createOwnerLink(this.data.orderId, 'quote', quoteId, '', report.id).then((link) => {
      this.setData({ quoteOwnerLink: Object.assign({}, link, { quoteId }) });
    }).catch(() => {
      wx.showToast({ title: '附带报告切换失败，请重试', icon: 'none' });
    });
  },

  goFaceConfirmAfterIssue() {
    if (!this.data.quoteOwnerLink || !ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    const quoteId = this.data.quoteOwnerLink.quoteId || '';
    const orderId = this.data.orderId;
    this.setData({ quoteOwnerLink: null });
    wx.redirectTo({
      url: '/pages/confirm/index?id=' + encodeURIComponent(orderId) + '&mode=face'
        + (quoteId ? '&quoteId=' + encodeURIComponent(quoteId) : '')
    });
  },

  copyDiagnosisPath() {
    if (!this.data.diagnosisLink) return;
    wx.setClipboardData({ data: this.data.diagnosisLink.path });
  },

  onShareAppMessage() {
    const link = this.data.diagnosisLink || this.data.quoteOwnerLink;
    if (link) {
      return {
        title: this.data.quoteOwnerLink && !this.data.diagnosisLink
          ? (this.data.quoteOwnerLinkTitle || '请车主本人确认报价')
          : '请确认诊断 / 拆检范围与费用',
        path: link.path
      };
    }
    return {
      title: '辙见维修报价',
      path: '/pages/workbench/index'
    };
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  onChangeReasonInput(event) {
    this.setData({ changeReason: event.detail.value });
    if (this.draft) this.draft.schedule();
  },

  onLoad(options) {
    const isSupplement = options.kind === 'supplement';
    this.setData({ orderId: options.id, quoteKind: isSupplement ? 'supplement' : 'main', isSupplement, changeReason: '' });
    this.draft = orderDraft.create(this, {
      node: 'quote',
      keys: ['changeReason', 'lines', 'detectionEnabled', 'selectedAuthorizationId', 'detectionPrice', 'detectionPriceText', 'detectionTerms', 'detectionTermsOptions', 'detectionCustomTerms', 'showCustomTerms'],
      getOrder: () => this.data.order,
      isLocked: () => this.data.readOnly || this.data.quoteLocked
    });
    const perm = refreshPermissions(this);
    if (!perm.quoteWrite) {
      this.setData({ readOnly: true, canWrite: false, canAuthorize: false });
    }
    api.getOrder(options.id).then((order) => {
      // 请求期间角色可能被老板调整，回填时必须重新读取最新权限。
      const latestPerm = refreshPermissions(this);
      const photos = confirmedEvidencePhotos(order);
      const mainQuote = order.mainQuote;
      const currentSupplement = isSupplement
        ? (order.supplements || []).filter((quote) => quote.status !== 'void').slice(-1)[0]
        : null;
      // 已确认报价仍需在只读页展示真实明细，不能用空白草稿替代。
      const quoteLines = isSupplement
        ? (currentSupplement && currentSupplement.lines ? currentSupplement.lines : [])
        : (mainQuote && mainQuote.lines ? mainQuote.lines : []);
      const detection = quoteLines.find((line) => line.kind === 'inspection');
      const repairQuoteLines = quoteLines.filter((line) => line.kind !== 'inspection');
      let lines;

      if (repairQuoteLines.length) {
        lines = repairQuoteLines.map(lineFromQuote);
      } else if ((order.findings || []).length) {
        const findings = isSupplement ? order.findings : order.findings.filter((finding) => finding.disposition !== 'observe');
        lines = findings.map((finding) => {
          return Object.assign(blankLine(finding.title), {
            note: finding.note || finding.advice || '',
            photoId: finding.photoId || ''
          });
        });
      } else {
        lines = [blankLine()];
      }

      lines = withAutoEvidencePhotos(order, lines, photos);

      const hasConfirmedSupplement = isSupplement && (order.supplements || []).some((quote) => quote.status === 'confirmed');
      const quoteLocked = !!order.deliveredAt || !!order.cancelledAt
        || (!isSupplement && !!mainQuote && mainQuote.status === 'confirmed')
        || hasConfirmedSupplement;
      const readOnly = quoteLocked || !latestPerm.quoteWrite;
      const savedTermsState = detectionTermsState(detection ? detection.feeTerms : '');
      const authorizations = order.diagnosticAuthorizations || [];
      const linkedAuthorizationId = detection && mainQuote ? mainQuote.diagnosticAuthorizationId : '';
      const selectedAuthorization = authorizations.find((item) => item.id === linkedAuthorizationId && item.status === 'confirmed');
      this.setData({
        order,
        changeReason: currentSupplement ? (currentSupplement.changeReason || '') : '',
        changeReasonMissing: !!currentSupplement && !currentSupplement.changeReason,
        authorizations,
        selectedAuthorizationId: selectedAuthorization ? selectedAuthorization.id : '',
        detectionEnabled: !isSupplement && !!detection,
        lines,
        photos,
        quoteLocked,
        readOnly,
        detectionPrice: detection ? detection.price : 0,
        detectionPriceText: detection ? (detection.price / 100).toFixed(2) : '',
        detectionTerms: savedTermsState.detectionTerms,
        detectionCustomTerms: savedTermsState.detectionCustomTerms,
        lockedAuthorizationTerms: selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '',
        detectionTermsOptions: savedTermsState.detectionTermsOptions,
        showCustomTerms: savedTermsState.showCustomTerms,
        canWrite: latestPerm.quoteWrite && !readOnly,
        canAuthorize: latestPerm.diagnosticAuthorize && !readOnly
      }, () => {
        this.recalc();
        if (this.draft.apply()) {
          this.setData({ lines: withAutoEvidencePhotos(order, this.data.lines, photos) });
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的报价内容', icon: 'none', duration: 2000 });
        }
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '报价单加载失败', icon: 'none' });
    });
  },

  recalc() {
    const repairTotal = this.data.lines.reduce((sum, line) => {
      return sum + (Number(line.qty) || 0) * (Number(line.price) || 0);
    }, 0);
    const detectionTotal = this.data.detectionEnabled
      ? (Number(this.data.detectionPrice) || 0)
      : 0;
    this.setData({ totalText: formatMoney(repairTotal + detectionTotal) });
  },

  toggleDetection(event) {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.readOnly || this.data.isSupplement) return;
    const enabled = event.detail.value;
    const authorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId && item.status === 'confirmed')
      || this.data.authorizations.find((item) => item.status === 'confirmed');
    if (enabled && authorization) {
      const termsState = detectionTermsState(authorization.feeTerms);
      this.setData({
        selectedAuthorizationId: authorization.id,
        lockedAuthorizationTerms: String(authorization.feeTerms || ''),
        detectionPrice: authorization.amount,
        detectionPriceText: (authorization.amount / 100).toFixed(2),
        ...termsState
      });
      if (this.draft) this.draft.schedule();
    }
    this.setData({ detectionEnabled: enabled }, () => { this.recalc(); if (this.draft) this.draft.schedule(); });
  },

  toggleAuthorizationForm() {
    this.setData({ showAuthorization: !this.data.showAuthorization });
  },

  onAuthInput(event) {
    const field = event.currentTarget.dataset.field;
    const value = event.currentTarget.dataset.value !== undefined
      ? event.currentTarget.dataset.value
      : event.detail.value;
    this.setData({ [`authForm.${field}`]: value });
  },

  createAuthorization() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    const form = this.data.authForm;
    const amount = Math.round((Number(form.amountText) || 0) * 100);
    if (!amount || amount <= 0) {
      wx.showToast({ title: '请填写诊断/拆检费金额', icon: 'none' });
      return;
    }
    if (!String(form.scopeReason || '').trim()) {
      wx.showToast({ title: '请填写诊断/拆检范围和原因', icon: 'none' });
      return;
    }
    const channel = form.confirmChannel === 'staff_recorded' ? 'staff_recorded' : 'pending';
    api.diagnose(this.data.orderId, {
      kind: form.kind,
      amount,
      feeTerms: form.feeTerms || '按事前告知约定结算',
      scopeReason: String(form.scopeReason).trim(),
      risks: String(form.risks || '').trim(),
      confirmChannel: channel
    }).then((order) => {
      const authorizations = order.diagnosticAuthorizations || [];
      const authorization = authorizations.slice().sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
      if (!authorization) throw new Error('告知记录未返回');
      this.setData({ order, authorizations, showAuthorization: false });
      if (authorization.status === 'pending') {
        return api.createOwnerLink(this.data.orderId, 'diagnosis', '', authorization.id).then((link) => {
          this.setData({ diagnosisLink: link, diagnosisAuthorization: authorization });
          wx.showToast({ title: '告知已创建，请发送给车主确认', icon: 'none', duration: 2400 });
        });
      }
      const termsState = detectionTermsState(authorization.feeTerms);
      this.setData({
        selectedAuthorizationId: authorization.id,
        lockedAuthorizationTerms: String(authorization.feeTerms || ''),
        detectionEnabled: true,
        detectionPrice: authorization.amount,
        detectionPriceText: (authorization.amount / 100).toFixed(2),
        ...termsState
      }, () => this.recalc());
      wx.showToast({ title: '已记录店员核对的线下确认', icon: 'success' });
    }).catch((error) => wx.showToast({ title: error.message || '告知保存失败', icon: 'none' }));
  },

  onDetectionPriceInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    const price = Math.round((Number(event.detail.value) || 0) * 100);
    this.setData({ detectionPrice: price, detectionPriceText: event.detail.value }, () => this.recalc());
    if (this.draft) this.draft.schedule();
  },

  reauthorizeDiagnosis() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    this.setData({ showAuthorization: true, detectionEnabled: false });
  },

  toggleDetectionTerm(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    const name = event.currentTarget.dataset.terms;
    const selected = this.data.detectionTerms.filter((term) => term !== name);
    if (this.data.detectionTerms.includes(name)) {
      this.setData({ detectionTerms: selected });
    } else {
      selected.push(name);
      this.setData({ detectionTerms: selected });
    }
    this.setData({ detectionTermsOptions: detectionTermOptions(selected) });
    if (this.draft) this.draft.schedule();
  },

  onDetectionCustomInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomTerms: event.detail.value });
    if (this.draft) this.draft.schedule();
  },

  onLineInput(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    const value = event.detail.value;
    const lines = this.data.lines.slice();
    const line = Object.assign({}, lines[index]);

    if (field === 'name') {
      line.name = value;
      const photos = confirmedEvidencePhotos(this.data.order);
      const hasValidSelection = line.photoId && photos.some((photo) => photo.id === line.photoId);
      if (!hasValidSelection) line.photoId = autoPhotoIdForLine(this.data.order, line, photos);
    } else if (field === 'qty') {
      line.qty = Number(value) || 0;
    } else if (field === 'price') {
      line.price = Math.round((Number(value) || 0) * 100);
      line.priceText = value;
    } else if (field === 'note') {
      line.note = value;
    } else if (['partBrand', 'partModel', 'warranty'].includes(field)) {
      line[field] = value;
    }

    line.amountText = formatMoney((Number(line.qty) || 0) * (Number(line.price) || 0));
    lines[index] = line;
    this.setData({ lines }, () => { this.recalc(); if (this.draft) this.draft.schedule(); });
  },

  setLineSupply(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const supplyType = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index] || !['service', 'parts'].includes(supplyType)) return;
    lines[index] = Object.assign({}, lines[index], { supplyType });
    this.setData({ lines });
    if (this.draft) this.draft.schedule();
  },

  setPartSource(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partSource = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    lines[index] = Object.assign({}, lines[index], { partSource });
    this.setData({ lines });
    if (this.draft) this.draft.schedule();
  },

  addLine() {
    if (this.data.readOnly) return;
    this.setData({ lines: this.data.lines.concat([blankLine()]) });
    if (this.draft) this.draft.schedule();
  },

  useFindings() {
    if (this.data.readOnly) return;
    const findings = (this.data.order.findings || []).filter((finding) => {
      if (!this.data.isSupplement && finding.disposition === 'observe') return false;
      return !this.data.lines.some((line) => line.name === finding.title);
    });
    if (!findings.length) {
      wx.showToast({ title: '没有可带出的新检测发现', icon: 'none' });
      return;
    }
    const photos = confirmedEvidencePhotos(this.data.order);
    const appended = findings.map((finding) => {
      const line = Object.assign(blankLine(finding.title), {
        note: finding.note || finding.advice || '',
        photoId: finding.photoId || ''
      });
      return Object.assign(line, { photoId: autoPhotoIdForLine(this.data.order, line, photos) });
    });
    this.setData({ lines: this.data.lines.concat(appended) });
    if (this.draft) this.draft.schedule();
  },

  async generateAiSuggestions() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.readOnly || this.data.aiLoading) return;
    if (!api.suggestQuoteLines) {
      wx.showToast({ title: '当前版本暂不支持 AI 建议', icon: 'none' });
      return;
    }
    this.setData({ aiLoading: true });
    try {
      const result = await api.suggestQuoteLines(this.data.orderId);
      const suggestions = result.lines || [];
      this.setData({ showAiPanel: true, aiSuggestions: suggestions });
      if (!suggestions.length) {
        wx.showToast({ title: '暂时没有新的项目建议', icon: 'none' });
      }
    } catch (error) {
      wx.showToast({ title: error.message || 'AI 暂不可用，请手动填写', icon: 'none' });
    } finally {
      this.setData({ aiLoading: false });
    }
  },

  applyAiSuggestion(event) {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const suggestion = this.data.aiSuggestions[index];
    if (!suggestion) return;
    const lines = this.data.lines.slice();
    const blankIndex = lines.findIndex((line) => !line.name && !line.price);
    const line = Object.assign(blankLine(suggestion.name), {
      note: suggestion.note || '',
      reason: suggestion.reason || ''
    });
    if (blankIndex > -1) {
      lines[blankIndex] = line;
    } else {
      lines.push(line);
    }
    const aiSuggestions = this.data.aiSuggestions.filter((item, itemIndex) => itemIndex !== index);
    this.setData({ lines, aiSuggestions }, () => { this.recalc(); if (this.draft) this.draft.schedule(); });
  },

  selectPhoto(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const photoId = event.currentTarget.dataset.photoId;
    const lines = this.data.lines.slice();
    lines[index] = Object.assign({}, lines[index], { photoId });
    this.setData({ lines });
    if (this.draft) this.draft.schedule();
  },

  previewEvidencePhoto(event) {
    const photoId = event.currentTarget.dataset.photoId;
    const photo = this.data.photos.find((item) => item.id === photoId);
    if (photo && (photo.previewUrl || photo.url)) {
      const url = photo.previewUrl || photo.url;
      const urls = this.data.photos.map((item) => item.previewUrl || item.url).filter(Boolean);
      wx.previewImage({ current: url, urls });
    }
  },

  removeLine(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    if (this.data.lines.length <= 1) {
      this.setData({ lines: [blankLine()] });
      this.recalc();
      if (this.draft) this.draft.schedule();
      return;
    }
    const lines = this.data.lines.slice();
    lines.splice(index, 1);
    this.setData({ lines }, () => { this.recalc(); if (this.draft) this.draft.schedule(); });
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    const lines = [];
    const detectionEnabled = this.data.detectionEnabled;

    if (detectionEnabled) {
      if (!this.data.detectionPrice || this.data.detectionPrice <= 0) {
        wx.showToast({ title: '请填写深度诊断/拆检费金额', icon: 'none' });
        return;
      }
      const selectedTerms = this.data.detectionTerms;
      if (!selectedTerms.length) {
        wx.showToast({ title: '请至少选择一项费用约定', icon: 'none' });
        return;
      }
      const selectedAuthorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId && item.status === 'confirmed');
      const lockedAuthorizationTerms = selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '';
      const feeTermParts = selectedTerms.filter((term) => term !== '其他' && !term.startsWith('其他：'));
      if (lockedAuthorizationTerms) {
        // 必须原样提交事前确认的完整条款，不能只提交勾选项而丢掉自由文本。
        feeTermParts.splice(0, feeTermParts.length, lockedAuthorizationTerms);
      } else if (selectedTerms.includes('其他')) {
        const custom = this.data.detectionCustomTerms.trim();
        if (!custom) {
          wx.showToast({ title: '请填写其他检测费约定', icon: 'none' });
          return;
        }
        feeTermParts.push('其他：' + custom);
      }
      const feeTerms = feeTermParts.join('；');
      if (feeTerms.length > 80) {
        wx.showToast({ title: '检测费约定请控制在 80 字以内', icon: 'none' });
        return;
      }
      lines.push({
        kind: 'inspection',
        name: '深度诊断/拆检费',
        qty: 1,
        price: this.data.detectionPrice,
        feeTerms,
        evidence: { photoId: '', note: '' }
      });
    }

    const repairCandidates = this.data.lines.filter((line) => {
      return line.name.trim() || Number(line.price) > 0 || line.note.trim();
    });
    if (!repairCandidates.length && !lines.length) {
      wx.showToast({ title: '请至少填写一个收费项目', icon: 'none' });
      return;
    }

    for (const line of repairCandidates) {
      if (!line.name.trim()) {
        wx.showToast({ title: '请填写项目名称', icon: 'none' });
        return;
      }
      if (!Number(line.qty) || Number(line.qty) <= 0) {
        wx.showToast({ title: '项目数量需大于 0', icon: 'none' });
        return;
      }
      if (!Number(line.price) || Number(line.price) <= 0) {
        wx.showToast({ title: '请填写项目金额；免费项暂不支持发出', icon: 'none' });
        return;
      }
      if (!['service', 'parts'].includes(line.supplyType)) {
        wx.showToast({ title: `请选择「${line.name.trim() || '当前项目'}」是否含配件/材料`, icon: 'none' });
        return;
      }
      if (line.supplyType === 'parts') {
        if (!line.partSource) {
          wx.showToast({ title: `请选择「${line.name.trim()}」的配件来源`, icon: 'none' });
          return;
        }
        if (!String(line.partBrand || '').trim()) {
          wx.showToast({ title: `请填写「${line.name.trim()}」品牌，无品牌可填“无品牌”`, icon: 'none' });
          return;
        }
        if (!String(line.partModel || '').trim()) {
          wx.showToast({ title: `请填写「${line.name.trim()}」型号、规格或零件号`, icon: 'none' });
          return;
        }
      }
      lines.push({
        kind: 'repair',
        name: line.name.trim(),
        qty: Number(line.qty),
        price: Number(line.price),
        feeTerms: '',
        supplyType: line.supplyType || '',
        partSource: line.supplyType === 'parts' ? line.partSource : '',
        partBrand: line.supplyType === 'parts' ? String(line.partBrand || '').trim() : '',
        partModel: line.supplyType === 'parts' ? String(line.partModel || '').trim() : '',
        warranty: line.supplyType === 'parts' ? String(line.warranty || '').trim() : '',
        evidence: {
          note: (line.note || '').trim(),
          photoId: line.photoId || ''
        }
      });
    }

    const changeReason = this.data.changeReason.trim();
    if (this.data.isSupplement && changeReason.length < 2) {
      wx.showToast({ title: '请填写增项原因，便于车主核对', icon: 'none', duration: 2200 });
      return;
    }
    if (this.data.isSupplement && !repairCandidates.some((line) => line.photoId)) {
      wx.showToast({ title: '请至少关联一张已确认说明的现场照片', icon: 'none', duration: 2200 });
      return;
    }

    this.setData({ submitting: true });
    let quoteIssued = false;
    api.saveQuote(this.data.orderId, lines, {
      kind: this.data.quoteKind,
      changeReason,
      diagnosticAuthorizationId: this.data.detectionEnabled && this.data.selectedAuthorizationId ? this.data.selectedAuthorizationId : ''
    }).then((order) => {
      quoteIssued = true;
      if (this.draft) this.draft.clear();
      const issuedQuote = (order && order.quotes || []).find((quote) => quote.kind === this.data.quoteKind && quote.status === 'sent')
        || (this.data.isSupplement ? (order && order.supplements || [])[0] : (order && order.mainQuote));
      const quoteId = issuedQuote && issuedQuote.id ? issuedQuote.id : '';
      const reports = (order && order.precheckReports || []).slice();
      if (!reports.length) {
        this.setData({ submitting: false });
        wx.showModal({
          title: '请先发布检查报告',
          content: '请先发布车辆检查报告，再将报价发给车主。报价已保存，可在发布报告后重新发送。',
          showCancel: false,
          confirmText: '去发布',
          success: () => wx.redirectTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(this.data.orderId) })
        });
        return;
      }
      const picker = buildReportPicker(order, issuedQuote);
      const availableReports = picker.availableReports;
      this.setData(picker);
      const defaultReportId = picker.selectedReportId;
      return api.createOwnerLink(this.data.orderId, 'quote', quoteId, '', defaultReportId).then((link) => {
        this.setData({
          quoteOwnerLink: Object.assign({}, link, { quoteId }),
          quoteOwnerLinkTitle: this.data.isSupplement ? '增项已发出，发送给车主本人确认' : '报价已发出，发送给车主本人确认',
          quoteOwnerLinkTip: '请通过微信把页面发给车主，由车主本人逐项确认。链接 7 天内有效；车主就在店里时，也可选择下方“门店当面代确认”。',
          submitting: false
        });
      });
    }).catch((error) => {
      if (quoteIssued) {
        wx.showModal({
          title: '报价已发出',
          content: '车主分享入口暂时生成失败。请返回工单详情，在“报价”区域点“发送车主本人确认”重试。',
          showCancel: false,
          confirmText: '返回工单',
          success: () => wx.navigateBack()
        });
      } else {
        this.setData({ submitting: false });
        wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      }
    });
  }
});
