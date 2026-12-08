const api = require('../../../services/api');
const { formatMoney } = require('../../../utils/format');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');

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
    authForm: { kind: 'deep_diagnosis', amountText: '', feeTerms: DETECTION_TERMS[0] },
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

  onChangeReasonInput(event) {
    this.setData({ changeReason: event.detail.value });
  },

  onLoad(options) {
    const isSupplement = options.kind === 'supplement';
    this.setData({ orderId: options.id, quoteKind: isSupplement ? 'supplement' : 'main', isSupplement, changeReason: '' });
    const perm = refreshPermissions(this);
    if (!perm.quoteWrite) {
      this.setData({ readOnly: true, canWrite: false, canAuthorize: false });
    }
    api.getOrder(options.id).then((order) => {
      // 请求期间角色可能被老板调整，回填时必须重新读取最新权限。
      const latestPerm = refreshPermissions(this);
      const photos = (order.photos || []).filter((photo) => {
        return photo.caption && photo.caption !== '待配文' && photo.captionStatus === 'confirmed';
      });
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

      const quoteLocked = !!order.deliveredAt || !!order.cancelledAt
        || (!isSupplement && !!mainQuote && mainQuote.status === 'confirmed');
      const readOnly = quoteLocked || !latestPerm.quoteWrite;
      const rawSavedTerms = detection
        ? String(detection.feeTerms || '').split('；').filter(Boolean)
        : [];
      const savedTerms = detection ? rawSavedTerms.map((term) => {
        return DETECTION_TERMS.includes(term) ? term : '其他';
      }).filter((term, index, terms) => terms.indexOf(term) === index) : [];
      const authorizations = order.diagnosticAuthorizations || [];
      const selectedAuthorization = authorizations.find((item) => item.id === (detection && mainQuote.diagnosticAuthorizationId))
        || authorizations[0];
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
        detectionTerms: savedTerms,
        detectionTermsOptions: detectionTermOptions(savedTerms),
        detectionCustomTerms: rawSavedTerms.filter((term) => term.indexOf('其他：') === 0)
          .map((term) => term.slice(3)).join('；'),
        showCustomTerms: savedTerms.includes('其他'),
        canWrite: latestPerm.quoteWrite && !readOnly,
        canAuthorize: latestPerm.diagnosticAuthorize && !readOnly
      }, () => this.recalc());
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
    if (enabled && !this.data.authorizations.length) {
      this.setData({ showAuthorization: true });
      wx.showToast({ title: '请先完成诊断/拆检费事前确认', icon: 'none' });
      return;
    }
    const authorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId)
      || this.data.authorizations[0];
    if (enabled && authorization) {
      const terms = String(authorization.feeTerms || '').split('；').filter(Boolean);
      this.setData({
        selectedAuthorizationId: authorization.id,
        detectionPrice: authorization.amount,
        detectionPriceText: (authorization.amount / 100).toFixed(2),
        detectionTerms: terms,
        detectionTermsOptions: detectionTermOptions(terms),
        showCustomTerms: terms.includes('其他')
      });
    }
    this.setData({ detectionEnabled: enabled }, () => this.recalc());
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
    if (!amount) {
      wx.showToast({ title: '请填写诊断/拆检费金额', icon: 'none' });
      return;
    }
    api.diagnose(this.data.orderId, {
      kind: form.kind,
      amount,
      feeTerms: form.feeTerms || '按事前告知约定结算',
      confirmedByName: '车主本人',
      confirmChannel: 'face'
    }).then((order) => {
      const authorizations = order.diagnosticAuthorizations || [];
      const authorization = authorizations.slice().sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))[0];
      if (!authorization) throw new Error('授权记录未返回');
      const terms = String(authorization.feeTerms || '').split('；').filter(Boolean);
      this.setData({
        order,
        authorizations,
        selectedAuthorizationId: authorization.id,
        showAuthorization: false,
        detectionEnabled: true,
        detectionPrice: authorization.amount,
        detectionPriceText: (authorization.amount / 100).toFixed(2),
        detectionTerms: terms,
        detectionTermsOptions: detectionTermOptions(terms)
      }, () => this.recalc());
      wx.showToast({ title: '已记录车主确认', icon: 'success' });
    }).catch((error) => wx.showToast({ title: error.message || '授权保存失败', icon: 'none' }));
  },

  onDetectionPriceInput() {
    wx.showToast({ title: '金额来自车主已确认授权；变更请重新授权', icon: 'none' });
  },

  reauthorizeDiagnosis() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    this.setData({ showAuthorization: true, detectionEnabled: false });
  },

  toggleDetectionTerm(event) {
    if (this.data.readOnly) return;
    wx.showToast({ title: '条款来自车主已确认授权；变更请重新授权', icon: 'none' });
  },

  onDetectionCustomInput() {
    wx.showToast({ title: '条款来自车主已确认授权；变更请重新授权', icon: 'none' });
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
    this.setData({ lines }, () => this.recalc());
  },

  setLineSupply(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const supplyType = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index] || !['service', 'parts'].includes(supplyType)) return;
    lines[index] = Object.assign({}, lines[index], { supplyType });
    this.setData({ lines });
  },

  setPartSource(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partSource = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    lines[index] = Object.assign({}, lines[index], { partSource });
    this.setData({ lines });
  },

  addLine() {
    if (this.data.readOnly) return;
    this.setData({ lines: this.data.lines.concat([blankLine()]) });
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
    const appended = findings.map((finding) => Object.assign(blankLine(finding.title), {
      note: finding.note || finding.advice || '',
      photoId: finding.photoId || ''
    }));
    this.setData({ lines: this.data.lines.concat(appended) });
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
    this.setData({ lines, aiSuggestions }, () => this.recalc());
  },

  selectPhoto(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const photoId = event.currentTarget.dataset.photoId;
    const lines = this.data.lines.slice();
    lines[index] = Object.assign({}, lines[index], { photoId });
    this.setData({ lines });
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
      return;
    }
    const lines = this.data.lines.slice();
    lines.splice(index, 1);
    this.setData({ lines }, () => this.recalc());
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    const lines = [];
    const detectionEnabled = this.data.detectionEnabled;

    if (detectionEnabled) {
      if (!this.data.selectedAuthorizationId) {
        wx.showToast({ title: '请先确认诊断/拆检费及车主授权', icon: 'none' });
        return;
      }
      if (!this.data.detectionPrice || this.data.detectionPrice <= 0) {
        wx.showToast({ title: '请填写深度诊断/拆检费金额', icon: 'none' });
        return;
      }
      const selectedTerms = this.data.detectionTerms;
      if (!selectedTerms.length) {
        wx.showToast({ title: '请至少选择一项费用约定', icon: 'none' });
        return;
      }
      const feeTermParts = selectedTerms.filter((term) => term !== '其他');
      if (selectedTerms.includes('其他')) {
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
    api.saveQuote(this.data.orderId, lines, {
      kind: this.data.quoteKind,
      changeReason,
      diagnosticAuthorizationId: this.data.detectionEnabled ? this.data.selectedAuthorizationId : ''
    }).then(() => {
      wx.showToast({ title: this.data.isSupplement ? '增项报价已发出' : '报价已发出', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 600);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
    });
  }
});
