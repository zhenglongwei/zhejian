const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { buildReportPicker } = require('../../../utils/quote-report');
const orderDraft = require('../../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');
const storage = require('../../../utils/storage');
const validation = require('../../../utils/form-validation');
const { createApplier, emptyUndo, rememberUndoLine, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../../utils/assistant-draft');
const { uncheckedItemsFor } = require('../../../constants/precheck-checklist');

// 报价依据照片必须是已确认说明的真实照片；检查项 photoId 可能是尚未落库的临时 ID。
function confirmedEvidencePhotos(order) {
  return (order && order.photos || []).filter((photo) => {
    return photo.caption && photo.caption !== '待配文' && photo.captionStatus === 'confirmed';
  });
}

// 已获授权并记录为异常的拆检结论：与预检异常一起作为报价页可带出的检测发现。
function teardownFindingsOf(order) {
  return ((order && order.teardownFindings) || []).map((item) => ({
    id: item.id || '',
    title: String(item.title || '').trim(),
    note: item.note || '',
    photoId: item.photoId || '',
    disposition: ''
  })).filter((item) => item.title);
}

function findingForLine(order, line) {
  const name = String(line && line.name || '').trim();
  if (!name) return null;
  const findings = (order && order.findings) || [];
  const matched = findings.find((finding) => String(finding.title || '').trim() === name);
  if (matched) return matched;
  const teardown = teardownFindingsOf(order).find((finding) => finding.title === name);
  if (teardown) return teardown;
  const items = (order && order.inspectionItems) || [];
  const item = items.find((entry) => String(entry.name || '').trim() === name);
  return item ? { id: item.id, title: item.name, photoId: item.photoId || '' } : null;
}

// 报价行来源：预检的全部异常项与已授权拆检异常结论，处理结论不影响是否带出，由店员决定是否删除。
function abnormalFindings(order) {
  const items = (order && order.inspectionItems) || [];
  const precheck = items.length
    ? items
      .filter((item) => item.result === 'abnormal'
        || (!item.result && (item.state === 'fix' || item.state === 'watch')))
      .map((item) => ({
        id: item.id,
        title: item.name,
        note: item.note || '',
        photoId: item.photoId || '',
        disposition: item.disposition || ''
      }))
    : ((order && order.findings) || []).map((finding) => ({
      id: finding.id,
      title: finding.title,
      note: finding.note || finding.advice || '',
      photoId: finding.photoId || '',
      disposition: finding.disposition || ''
    }));
  const names = new Set(precheck.map((item) => String(item.title || '').trim()));
  return precheck.concat(teardownFindingsOf(order).filter((item) => !names.has(item.title)));
}

function isBlankLine(line) {
  if (!line) return true;
  return !String(line.name || '').trim()
    && !(Number(line.price) > 0)
    && !String(line.note || '').trim()
    && !String(line.partBrand || '').trim()
    && !String(line.partModel || '').trim()
    && !line.feeSplitEnabled;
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

// 本店历史价格区间：只给区间和依据，不给定值，金额由门店填写。
function priceHintText(hint) {
  if (!hint) return '';
  return `本店历史 ${hint.sampleCount} 次：${formatMoney(hint.minCents)}–${formatMoney(hint.maxCents)}，均价 ${formatMoney(hint.avgCents)}`;
}

function draftJudgmentsOf(view, photos) {
  return ((view && view.judgments) || []).map((item) => {
    const photo = (photos || []).find((entry) => entry.id === item.photoId);
    return Object.assign({}, item, {
      priceHintText: priceHintText(item.priceHint),
      photoUrl: photo ? (photo.previewUrl || photo.url || '') : '',
      photoCaption: photo ? (photo.caption || '') : ''
    });
  });
}

// 草稿视图里的检测发现（含已授权拆检结论），用于「还有 N 条检测发现未带入」。
function draftFindingsOf(view) {
  return ((view && view.findings) || []).map((item) => ({
    id: item.id || '',
    title: String(item.name || '').trim(),
    note: item.note || '',
    photoId: item.photoId || '',
    sourceLabel: item.sourceLabel || '',
    disposition: ''
  })).filter((item) => item.title);
}

const DETECTION_STANDARD_TERM = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费';
const WARRANTY_OPTIONS = ['按门店质保政策执行', '1个月 / 2000公里', '3个月 / 5000公里', '6个月 / 1万公里', '1年 / 2万公里', '2年 / 4万公里'];
const RECENT_PARTS_KEY = 'quote_recent_parts';
const RECENT_PARTS_LIMIT = 8;

// 接口返回的约定列表已按最近在前去重，这里只做字符串规整。
function recentTermsOf(result) {
  const terms = result && Array.isArray(result.terms) ? result.terms : [];
  return terms.map((term) => String(term || '').trim()).filter(Boolean);
}

// 勾选标准约定 + 自定义输入 → 提交用的约定原文；填写自定义后以自定义为准。
function resolveFeeTerms(standardChecked, customTerms) {
  const custom = String(customTerms || '').trim().slice(0, 80);
  if (custom) return custom;
  return standardChecked ? DETECTION_STANDARD_TERM : '';
}

// 门店常用配件接口返回的列表已按最近在前去重，这里只做字段规整。
function commonPartsOf(result) {
  const parts = result && Array.isArray(result.parts) ? result.parts : [];
  return parts
    .map((entry) => ({
      id: String(entry && entry.id || '').trim(),
      name: String(entry && entry.name || '').trim(),
      partBrand: String(entry && entry.partBrand || '').trim(),
      partModel: String(entry && entry.partModel || '').trim()
    }))
    .filter((entry) => entry.id && entry.partBrand && entry.partModel);
}

// 本机最近提交过的配件（品牌 + 型号），门店接口不可用时兜底
function readRecentParts() {
  const stored = storage.get(RECENT_PARTS_KEY, []);
  if (!Array.isArray(stored)) return [];
  return stored
    .map((entry) => ({
      name: String(entry && entry.name || '').trim(),
      partBrand: String(entry && entry.partBrand || '').trim(),
      partModel: String(entry && entry.partModel || '').trim()
    }))
    .filter((entry) => entry.partBrand && entry.partModel)
    .map((entry) => Object.assign(entry, { id: `${entry.partBrand}｜${entry.partModel}` }))
    .slice(0, RECENT_PARTS_LIMIT);
}

function rememberRecentParts(lines) {
  const fresh = (lines || [])
    .filter((line) => line.supplyType === 'parts' && String(line.partBrand || '').trim() && String(line.partModel || '').trim())
    .map((line) => ({
      name: String(line.name || '').trim(),
      partBrand: String(line.partBrand || '').trim(),
      partModel: String(line.partModel || '').trim()
    }));
  if (!fresh.length) return;
  const keyOf = (entry) => `${entry.partBrand}｜${entry.partModel}`;
  const merged = fresh.concat(readRecentParts().filter((entry) => !fresh.some((item) => keyOf(item) === keyOf(entry))));
  storage.set(RECENT_PARTS_KEY, merged.slice(0, RECENT_PARTS_LIMIT));
}

function yuanToCents(value) {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) : NaN;
}

function centsInput(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? (number / 100).toFixed(2) : '';
}

function splitView(line) {
  const enabled = !!line.feeSplitEnabled;
  if (!enabled) return { splitTotalText: '', splitDiffText: '', splitMatched: false };
  const total = (Number(line.qty) || 0) * (Number(line.price) || 0);
  const values = [line.partsFeeText, line.laborFeeText, line.otherFeeText].map(yuanToCents);
  if (!values.every((value) => Number.isInteger(value) && value >= 0)) {
    return {
      splitTotalText: formatMoney(total),
      splitDiffText: '请分别填写有效的非负金额',
      splitMatched: false
    };
  }
  const allocated = values.reduce((sum, value) => sum + value, 0);
  const diff = total - allocated;
  return {
    splitTotalText: formatMoney(total),
    splitDiffText: diff === 0
      ? '三项合计与项目金额一致'
      : (diff > 0 ? `还有 ${formatMoney(diff)} 未分配` : `已超过项目金额 ${formatMoney(-diff)}`),
    splitMatched: diff === 0
  };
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
    warranty: WARRANTY_OPTIONS[0],
    warrantyOptions: WARRANTY_OPTIONS,
    feeSplitEnabled: false,
    feeSplitExpanded: false,
    partsFeeText: '',
    laborFeeText: '',
    otherFeeText: '',
    feeSplitNote: '',
    splitTotalText: '',
    splitDiffText: '',
    splitMatched: false
  };
}

function lineErrorKey(line, field) {
  return `line_${line.key}_${field}`;
}

function lineErrorTarget(line, field) {
  const targets = {
    supplyType: 'supply',
    feeSplitTotal: 'feeSplit',
    partsFeeText: 'partsFee',
    laborFeeText: 'laborFee',
    otherFeeText: 'otherFee'
  };
  return `quote-line-${line.key}-${targets[field] || field}`;
}

// 报价行的名称匹配与金额文本：对话框落地与撤回共用同一口径。
function normalizeQuoteName(name) {
  return String(name == null ? '' : name).trim().toLowerCase().replace(/\s+/g, '');
}

function lineAmountText(line) {
  return Number(line && line.price) > 0 ? centsInput(Number(line.price)) : '';
}

function withLineView(line) {
  const next = Object.assign({}, line);
  next.amountText = formatMoney((Number(next.qty) || 0) * (Number(next.price) || 0));
  return Object.assign(next, splitView(next));
}

// 已保存的约定原文回显：等于标准句则勾选标准约定，否则作为自定义原文。
function detectionTermsState(feeTerms) {
  const value = String(feeTerms || '').trim();
  return {
    detectionStandardChecked: value === DETECTION_STANDARD_TERM,
    detectionCustomTerms: value && value !== DETECTION_STANDARD_TERM ? value : ''
  };
}

function lineFromQuote(line) {
  const price = Number(line.price) || 0;
  const hasSplit = !!line.feeSplit;
  const draft = Object.assign(blankLine(line.name), {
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
    warranty: line.warranty || '',
    // 已保存的拆分仅展开供核对；提交时仍按当前开关决定是否保留，避免旧草稿误清空。
    feeSplitEnabled: hasSplit,
    feeSplitExpanded: hasSplit,
    partsFeeText: hasSplit ? centsInput(line.feeSplit.partsFee) : '',
    laborFeeText: hasSplit ? centsInput(line.feeSplit.laborFee) : '',
    otherFeeText: hasSplit ? centsInput(line.feeSplit.otherFee) : '',
    feeSplitNote: line.feeSplitNote || ''
  });
  if (draft.feeSplit) {
    draft.feeSplit = {
      ...draft.feeSplit,
      partsFeeText: formatMoney(draft.feeSplit.partsFee),
      laborFeeText: formatMoney(draft.feeSplit.laborFee),
      otherFeeText: formatMoney(draft.feeSplit.otherFee)
    };
  }
  return Object.assign(draft, splitView(draft));
}

Page({
  data: {
    orderId: '',
    quoteKind: 'main',
    isSupplement: false,
    // 预检未完成时由对话框里的「仍然报价」带进来：发出报价时带上强行标记，服务端放行并留痕。
    forceWithoutPrecheck: false,
    changeReason: '',
    order: null,
    authorizations: [],
    selectedAuthorizationId: '',
    showAuthorization: false,
    authForm: { kind: 'deep_diagnosis', amountText: '', scopeReason: '', risks: '', confirmChannel: 'pending' },
    authStandardChecked: false,
    authCustomTerms: '',
    lines: [],
    linesEmptyHint: '',
    recentParts: [],
    recentFeeTerms: [],
    photos: [],
    // 本次未检查项目清单（报价前可见，随报价给车主）。
    uncheckedItems: [],
    uncheckedExpanded: false,
    // 车主对未检查项目的回执：已知悉 / 要求补检。
    uncheckedAck: null,
    // 门店补检跟进：车主要求补检 → 门店安排补检 → 预检页补录后进度自动更新。
    uncheckedFollowUp: null,
    uncheckedProgress: null,
    followUpAtText: '',
    followUpSubmitting: false,
    followUpNote: '',
    // 补检安排与报价编辑无关：报价已确认后仍可由有预检权限的店员安排。
    canFollowUp: false,
    detectionEnabled: false,
    detectionPriceText: '',
    detectionPrice: 0,
    detectionStandardTerm: DETECTION_STANDARD_TERM,
    detectionStandardChecked: false,
    partSourceOptions: [
      { value: 'store', label: '门店提供' },
      { value: 'customer', label: '车主自带' },
      { value: 'other', label: '其他来源' }
    ],
    detectionCustomTerms: '',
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
    draftJudgments: [],
    draftFindings: [],
    draftLoading: false,
    draftMessage: '',
    draftCanDraft: false,
    draftStale: false,
    showDraftOverride: false,
    draftOverride: { judgmentId: '', name: '', partAdvice: '', laborAdvice: '', note: '' },
    missingFindingsCount: 0,
    // 悬浮对话框的上下文与应用结果：报价行的加/改/删只写页面，发报价仍走本页校验。
    assistantContext: null,
    assistantApplied: null,
    canWrite: false,
    canAuthorize: false,
    accessDenied: false,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    supplementPhotoLineKey: '',
    // 增项多次发版：最新一版已被车主确认时，本次是「新建增项」；带 quoteId 进来是「查看某一版」（只读）。
    supplementNew: false,
    viewQuoteId: '',
    viewQuoteVersion: 0,
    confirmedSupplements: [],
    confirmedSupplementTotalText: ''
  },

  onShow() {
    const perm = refreshPermissions(this);
    const readOnly = !perm.quoteWrite || this.data.quoteLocked;
    this.setData({
      canWrite: perm.quoteWrite && !readOnly,
      canAuthorize: perm.diagnosticAuthorize && !readOnly,
      canFollowUp: perm.precheckWrite && !(this.data.order && (this.data.order.deliveredAt || this.data.order.cancelledAt)),
      readOnly,
      accessDenied: !perm.quoteRead
    });
    // 从预检页补录结论返回时，补检进度与未检查清单要跟着刷新，不改动正在编辑的报价行。
    if (this.data.orderId && this.data.order && !this.data.submitting) {
      api.getOrder(this.data.orderId).then((order) => this.applyUncheckedFollowUp(order)).catch(() => {});
    }
  },

  onBack() {
    wx.navigateBack();
  },

  // 查看某一版增项（只读）：已确认的那一版保持原样，不能改。
  openSupplementView(event) {
    const quoteId = (event && event.currentTarget && event.currentTarget.dataset.quoteId) || '';
    if (!quoteId || !this.data.orderId) return;
    wx.redirectTo({
      url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId)
        + '&kind=supplement&quoteId=' + encodeURIComponent(quoteId)
    });
  },

  // 从只读查看切回「新建增项」。
  startNewSupplement() {
    if (!this.data.orderId) return;
    wx.redirectTo({
      url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.data.orderId) + '&kind=supplement'
    });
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
    validation.clearOnInput(this, event);
    if (this.draft) this.draft.schedule();
  },

  onLoad(options) {
    const isSupplement = options.kind === 'supplement';
    const viewQuoteId = options.quoteId || '';
    this.setData({
      orderId: options.id,
      quoteKind: isSupplement ? 'supplement' : 'main',
      isSupplement,
      viewQuoteId,
      forceWithoutPrecheck: options.force === '1',
      changeReason: '',
      recentParts: readRecentParts()
    });
    this.loadRecentFeeTerms();
    this.loadCommonParts();
    const perm = refreshPermissions(this);
    if (!perm.quoteWrite) {
      this.setData({ readOnly: true, canWrite: false, canAuthorize: false });
    }
    api.getOrder(options.id).then((order) => {
      // 请求期间角色可能被老板调整，回填时必须重新读取最新权限。
      const latestPerm = refreshPermissions(this);
      const photos = confirmedEvidencePhotos(order);
      const mainQuote = order.mainQuote;
      const supplements = (order.supplements || [])
        .filter((quote) => quote.status !== 'void')
        .slice()
        .sort((a, b) => (a.version || 0) - (b.version || 0));
      const latestSupplement = supplements.length ? supplements[supplements.length - 1] : null;
      const viewQuote = viewQuoteId ? (supplements.find((quote) => quote.id === viewQuoteId) || null) : null;
      // 允许多次增项：最新一版已被车主确认时，本次是「新建增项」，已确认那版保持只读不动。
      const supplementNew = isSupplement && !viewQuote && !!latestSupplement && latestSupplement.status === 'confirmed';
      const currentSupplement = isSupplement
        ? (viewQuote || (supplementNew ? null : latestSupplement))
        : null;
      // 已确认报价仍需在只读页展示真实明细，不能用空白草稿替代。
      const quoteLines = isSupplement
        ? (currentSupplement && currentSupplement.lines ? currentSupplement.lines : [])
        : (mainQuote && mainQuote.lines ? mainQuote.lines : []);
      const detection = quoteLines.find((line) => line.kind === 'inspection');
      const repairQuoteLines = quoteLines.filter((line) => line.kind !== 'inspection');
      let lines;

      if (isSupplement && !currentSupplement) {
        // 新增项报价不能回退复制主报价，否则会把已确认旧项目再次收费。
        // 仅带入尚未形成施工/报价处理的新发现（含已授权拆检异常结论）；没有新发现时保持为空，由店员手工新增。
        const seen = new Set();
        const findings = (order.findings || []).filter((finding) => finding.disposition !== 'observe'
          && finding.disposition !== 'quote' && finding.disposition !== 'repair')
          .concat(teardownFindingsOf(order))
          .filter((finding) => {
            const title = String(finding.title || '').trim();
            if (!title || seen.has(title)) return false;
            seen.add(title);
            return true;
          });
        lines = findings.map((finding) => Object.assign(blankLine(finding.title), {
          note: finding.note || finding.advice || '',
          photoId: finding.photoId || ''
        }));
      } else if (repairQuoteLines.length) {
        lines = repairQuoteLines.map(lineFromQuote);
      } else {
        // 预检异常项全部带出；没有异常项时保持为空，不再给一张空白表单。
        lines = abnormalFindings(order).map((finding) => Object.assign(blankLine(finding.title), {
          note: finding.note || '',
          photoId: finding.photoId || ''
        }));
      }

      const hasInspection = !!((order.inspectionItems || []).length || (order.findings || []).length);
      // 本次未检查的项目：报价前先列清，发出后车主也会看到同一份清单。
      const uncheckedItems = uncheckedItemsFor({
        inspectionItems: order.inspectionItems || [],
        precheckMode: order.precheckMode,
        liftDone: order.liftDone
      });
      // 车主对未检查项目的回执展示在当前查看的这一版报价上。
      const ackSource = isSupplement ? currentSupplement : mainQuote;
      const uncheckedAck = ackSource && ackSource.uncheckedAck
        ? {
            ...ackSource.uncheckedAck,
            atText: ackSource.uncheckedAck.at
              ? formatDate(new Date(ackSource.uncheckedAck.at).getTime(), true)
              : ''
          }
        : null;

      lines = withAutoEvidencePhotos(order, lines, photos);

      // 查看某一版增项时整页只读；新建增项不再因为「已有已确认增项」而锁死。
      const confirmedSupplements = supplements.filter((quote) => quote.status === 'confirmed');
      const quoteLocked = !!order.deliveredAt || !!order.cancelledAt
        || (!isSupplement && !!mainQuote && mainQuote.status === 'confirmed')
        || (isSupplement && !!viewQuote);
      const readOnly = quoteLocked || !latestPerm.quoteWrite;
      const savedTermsState = detectionTermsState(detection ? detection.feeTerms : '');
      const authorizations = order.diagnosticAuthorizations || [];
      const linkedAuthorizationId = detection && mainQuote ? mainQuote.diagnosticAuthorizationId : '';
      const selectedAuthorization = authorizations.find((item) => item.id === linkedAuthorizationId && item.status === 'confirmed');
      // 草稿按「主报价 / 编辑现有增项 / 新建增项」分开存，避免上一版的内容串到新一版里。
      this.draft = orderDraft.create(this, {
        node: isSupplement
          ? (viewQuote ? 'quote-supplement-view' : (supplementNew ? 'quote-supplement-new' : 'quote-supplement'))
          : 'quote',
        keys: ['changeReason', 'lines', 'detectionEnabled', 'selectedAuthorizationId', 'detectionPrice', 'detectionPriceText', 'detectionStandardChecked', 'detectionCustomTerms'],
        getOrder: () => this.data.order,
        isLocked: () => this.data.readOnly || this.data.quoteLocked
      });
      this.setData({
        order,
        changeReason: currentSupplement ? (currentSupplement.changeReason || '') : '',
        changeReasonMissing: !!currentSupplement && !currentSupplement.changeReason,
        authorizations,
        selectedAuthorizationId: selectedAuthorization ? selectedAuthorization.id : '',
        detectionEnabled: !isSupplement && !!detection,
        lines,
        linesEmptyHint: hasInspection ? '检测未发现异常项，暂无维修项目' : '暂无检测结果，可手动添加项目',
        photos,
        uncheckedItems,
        uncheckedExpanded: false,
        uncheckedAck,
        uncheckedFollowUp: order.uncheckedFollowUp || null,
        uncheckedProgress: order.uncheckedProgress && order.uncheckedProgress.total ? order.uncheckedProgress : null,
        followUpAtText: order.uncheckedFollowUp && order.uncheckedFollowUp.at
          ? formatDate(new Date(order.uncheckedFollowUp.at).getTime(), true)
          : '',
        quoteLocked,
        readOnly,
        supplementNew,
        viewQuoteId: viewQuote ? viewQuote.id : '',
        viewQuoteVersion: viewQuote ? (viewQuote.version || 0) : 0,
        confirmedSupplements: confirmedSupplements.map((quote) => ({
          id: quote.id,
          version: quote.version || 0,
          totalText: formatMoney(quote.total || 0)
        })),
        confirmedSupplementTotalText: formatMoney(confirmedSupplements.reduce((sum, quote) => sum + (Number(quote.total) || 0), 0)),
        detectionPrice: detection ? detection.price : 0,
        detectionPriceText: detection ? (detection.price / 100).toFixed(2) : '',
        detectionStandardChecked: savedTermsState.detectionStandardChecked,
        detectionCustomTerms: savedTermsState.detectionCustomTerms,
        lockedAuthorizationTerms: selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '',
        canWrite: latestPerm.quoteWrite && !readOnly,
        canAuthorize: latestPerm.diagnosticAuthorize && !readOnly,
        canFollowUp: latestPerm.precheckWrite && !order.deliveredAt && !order.cancelledAt
      }, () => {
        this.recalc();
        if (this.draft.apply()) {
          const restoredLines = (this.data.lines || [])
            .filter((line) => !isBlankLine(line))
            .map((line) => {
              return line.key ? line : Object.assign({}, line, { key: blankLine().key });
            });
          this.setData({ lines: withAutoEvidencePhotos(order, restoredLines, photos) });
          this.recalc();
          wx.showToast({ title: '已恢复上次未保存的报价内容', icon: 'none', duration: 2000 });
        }
        this.loadDraft();
        this.scanAlerts();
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
    this.setData({
      totalText: formatMoney(repairTotal + detectionTotal),
      missingFindingsCount: this.missingFindings().length
    });
  },

  // 还没进报价的检测发现：草稿视图里有含拆检结论的完整清单，否则退回预检异常项。
  missingFindings() {
    const names = new Set((this.data.lines || [])
      .map((line) => String(line.name || '').trim())
      .filter(Boolean));
    const source = this.data.draftFindings.length
      ? this.data.draftFindings
      : abnormalFindings(this.data.order);
    return source.filter((finding) => {
      // 增项只补未处理的新发现，避免把已报价或已施工的项目再次收费。
      if (this.data.isSupplement && ['observe', 'quote', 'repair'].includes(finding.disposition)) return false;
      return !names.has(String(finding.title || '').trim());
    });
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
    this.setData({ detectionEnabled: enabled }, () => {
      if (!enabled) {
        ['detectionPrice', 'detectionFeeTerms'].forEach((key) => {
          validation.clearFieldError(this, key);
        });
      }
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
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
    validation.clearOnInput(this, event);
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  beforeQuoteErrorScroll(error) {
    if (!error) return null;
    if (['amountText', 'scopeReason', 'authFeeTerms'].includes(error.key)) {
      return new Promise((resolve) => this.setData({ showAuthorization: true }, resolve));
    }
    return null;
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    if (error.key === 'supplementPhoto') {
      const candidate = this.data.lines.find((line) => line.name.trim() || Number(line.price) > 0 || line.note.trim());
      const targetLine = candidate || this.data.lines[0];
      if (targetLine) {
        error.target = lineErrorTarget(targetLine, 'photo');
        this.setData({ supplementPhotoLineKey: targetLine.key });
      }
    } else if (error.target && error.target.indexOf('quote-line-') === 0) {
      const lineExists = this.data.lines.some((line) => error.target.indexOf(`quote-line-${line.key}-`) === 0);
      if (!lineExists) error.target = 'quote-lines';
    }
    validation.locate(this, error, {
      beforeScroll: (targetError) => this.beforeQuoteErrorScroll(targetError)
    });
  },

  createAuthorization() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    const form = this.data.authForm;
    const amount = Math.round((Number(form.amountText) || 0) * 100);
    const authCustomTerms = String(this.data.authCustomTerms || '').trim();
    const authFeeTerms = resolveFeeTerms(this.data.authStandardChecked, authCustomTerms);
    const result = validation.collectErrors([
      {
        key: 'amountText',
        label: '诊断/拆检费金额',
        target: 'quote-auth-amount',
        message: '请填写诊断/拆检费金额',
        validate: (value) => Math.round((Number(value) || 0) * 100) > 0
      },
      {
        key: 'scopeReason',
        label: '诊断/拆检范围和原因',
        target: 'quote-auth-scope',
        message: '请填写诊断/拆检范围和原因'
      },
      {
        key: 'authFeeTerms',
        label: '费用约定',
        target: 'quote-auth-terms',
        message: '请勾选标准约定或填写自定义约定',
        validate: () => authFeeTerms.length > 0
      }
    ], form);
    if (!result.valid) {
      return validation.showErrors(this, result.errors, {
        title: '事前告知待完善',
        beforeScroll: (error) => this.beforeQuoteErrorScroll(error)
      });
    }
    const channel = form.confirmChannel === 'staff_recorded' ? 'staff_recorded' : 'pending';
    api.diagnose(this.data.orderId, {
      kind: form.kind,
      amount,
      feeTerms: authFeeTerms,
      scopeReason: String(form.scopeReason).trim(),
      risks: String(form.risks || '').trim(),
      confirmChannel: channel
    }).then((order) => {
      this.saveRecentFeeTerm(authCustomTerms);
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
      }, () => { this.recalc(); });
      wx.showToast({ title: '已记录店员核对的线下确认', icon: 'success' });
    }).catch((error) => wx.showToast({ title: error.message || '告知保存失败', icon: 'none' }));
  },

  onDetectionPriceInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    const price = Math.round((Number(event.detail.value) || 0) * 100);
    this.setData({ detectionPrice: price, detectionPriceText: event.detail.value }, () => {
      validation.clearFieldError(this, 'detectionPrice');
      this.recalc();
    });
    if (this.draft) this.draft.schedule();
  },

  reauthorizeDiagnosis() {
    if (!ensurePermission(this, PERMISSIONS.DIAGNOSTIC_AUTHORIZE)) return;
    this.setData({ showAuthorization: true, detectionEnabled: false });
  },

  toggleDetectionStandard() {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionStandardChecked: !this.data.detectionStandardChecked });
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  toggleAuthStandard() {
    this.setData({ authStandardChecked: !this.data.authStandardChecked });
    validation.clearFieldError(this, 'authFeeTerms');
  },

  onAuthCustomInput(event) {
    this.setData({ authCustomTerms: event.detail.value });
    validation.clearOnInput(this, event);
    validation.clearFieldError(this, 'authFeeTerms');
  },

  onDetectionCustomInput(event) {
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomTerms: event.detail.value });
    validation.clearOnInput(this, event);
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  // 最近用过的自定义约定：点击即填入对应输入框。
  applyRecentTerm(event) {
    const term = event.currentTarget.dataset.term;
    const target = event.currentTarget.dataset.target;
    if (!term) return;
    if (target === 'auth') {
      this.setData({ authCustomTerms: term });
      validation.clearFieldError(this, 'authFeeTerms');
      return;
    }
    if (this.data.readOnly || this.data.selectedAuthorizationId) return;
    this.setData({ detectionCustomTerms: term });
    validation.clearFieldError(this, 'detectionFeeTerms');
    if (this.draft) this.draft.schedule();
  },

  // 「最近用过」改为门店级服务端存储：读取失败不阻塞页面，列表保持为空。
  loadRecentFeeTerms() {
    Promise.resolve()
      .then(() => api.getRecentFeeTerms())
      .then((result) => {
        this.setData({ recentFeeTerms: recentTermsOf(result) });
      })
      .catch(() => {
        this.setData({ recentFeeTerms: [] });
      });
  },

  // 仅在实际用了自定义约定时保存；保存失败不影响已提交的报价或告知。
  saveRecentFeeTerm(term) {
    const value = String(term || '').trim();
    if (!value) return;
    Promise.resolve()
      .then(() => api.saveRecentFeeTerm(value))
      .then((result) => {
        this.setData({ recentFeeTerms: recentTermsOf(result) });
      })
      .catch(() => {});
  },

  // 常用配件以门店级为准；接口失败时保留本机兜底列表，不阻塞报价。
  loadCommonParts() {
    Promise.resolve()
      .then(() => api.getCommonParts())
      .then((result) => {
        this.setData({ recentParts: commonPartsOf(result) });
      })
      .catch(() => {});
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
    } else if (['partBrand', 'partModel', 'warranty', 'feeSplitNote', 'partsFeeText', 'laborFeeText', 'otherFeeText'].includes(field)) {
      line[field] = value;
    }

    line.amountText = formatMoney((Number(line.qty) || 0) * (Number(line.price) || 0));
    Object.assign(line, splitView(line));
    lines[index] = line;
    this.setData({ lines }, () => {
      const errorKey = lineErrorKey(line, field);
      validation.clearFieldError(this, errorKey);
      if (['qty', 'price', 'partsFeeText', 'laborFeeText', 'otherFeeText'].includes(field)) {
        ['feeSplit', 'feeSplitTotal'].forEach((splitField) => {
          validation.clearFieldError(this, lineErrorKey(line, splitField));
        });
      }
      const isCandidate = line.name.trim() || Number(line.price) > 0 || line.note.trim();
      if (['name', 'price', 'note'].includes(field) && isCandidate) {
        validation.clearFieldError(this, 'quoteEmpty');
        if (line.photoId) validation.clearFieldError(this, 'supplementPhoto');
      }
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  setLineSupply(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const supplyType = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index] || !['service', 'parts'].includes(supplyType)) return;
    lines[index] = Object.assign({}, lines[index], {
      supplyType,
      // 切到纯服务不删除已填配件信息，避免误触丢失；公开页只展示适用字段。
      ...(supplyType === 'service' ? { partSource: 'store' } : {})
    });
    this.setData({ lines });
    validation.clearFieldError(this, lineErrorKey(lines[index], 'supplyType'));
    if (supplyType === 'service') {
      ['partSource', 'partBrand', 'partModel'].forEach((field) => {
        validation.clearFieldError(this, lineErrorKey(lines[index], field));
      });
    }
    if (this.draft) this.draft.schedule();
  },

  setPartSource(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const partSource = event.currentTarget.dataset.value;
    const lines = this.data.lines.slice();
    if (!lines[index]) return;
    const patch = { partSource };
    if (partSource === 'customer' && lines[index].feeSplitEnabled) patch.partsFeeText = '0.00';
    lines[index] = Object.assign({}, lines[index], patch, splitView(Object.assign({}, lines[index], patch)));
    this.setData({ lines });
    validation.clearFieldError(this, lineErrorKey(lines[index], 'partSource'));
    ['feeSplit', 'feeSplitTotal', 'partsFeeText'].forEach((field) => {
      validation.clearFieldError(this, lineErrorKey(lines[index], field));
    });
    if (this.draft) this.draft.schedule();
  },

  toggleFeeSplit(event) {
    const index = Number(event.currentTarget.dataset.index);
    const line = this.data.lines[index];
    if (!line) return;
    if (this.data.readOnly) {
      if (!line.feeSplit) return;
      this.setData({ [`lines[${index}].feeSplitExpanded`]: !line.feeSplitExpanded });
      return;
    }
    const expanding = !line.feeSplitExpanded;
    const patch = { feeSplitExpanded: expanding };
    if (expanding && !line.feeSplitEnabled) {
      patch.feeSplitEnabled = true;
      if (line.partSource === 'customer') patch.partsFeeText = '0.00';
      if (!line.partsFeeText && !line.laborFeeText && !line.otherFeeText) {
        // 大多数简单维修仍是工时 / 服务；开启时先把总价放工时，店员再改配件金额。
        patch.partsFeeText = '0.00';
        patch.laborFeeText = ((Number(line.price) || 0) * (Number(line.qty) || 0) / 100).toFixed(2);
        patch.otherFeeText = '0.00';
      }
    }
    const updated = Object.assign({}, line, patch);
    Object.assign(updated, splitView(updated));
    this.setData({ [`lines[${index}]`]: updated });
    if (this.draft) this.draft.schedule();
  },

  disableFeeSplit(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const line = this.data.lines[index];
    if (!line || !line.feeSplitEnabled) return;
    const updated = Object.assign({}, line, { feeSplitEnabled: false });
    Object.assign(updated, splitView(updated));
    this.setData({ [`lines[${index}]`]: updated });
    ['feeSplit', 'feeSplitTotal', 'partsFeeText'].forEach((field) => {
      validation.clearFieldError(this, lineErrorKey(line, field));
    });
    if (this.draft) this.draft.schedule();
  },

  fillRemainderFee(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    const line = this.data.lines[index];
    if (!line || !['partsFeeText', 'laborFeeText', 'otherFeeText'].includes(field)) return;
    const total = (Number(line.qty) || 0) * (Number(line.price) || 0);
    const others = ['partsFeeText', 'laborFeeText', 'otherFeeText']
      .filter((key) => key !== field)
      .reduce((sum, key) => sum + (yuanToCents(line[key]) || 0), 0);
    const remainder = Math.max(0, total - others);
    const updated = Object.assign({}, line, { [field]: centsInput(remainder) || '0.00' });
    Object.assign(updated, splitView(updated));
    this.setData({ [`lines[${index}]`]: updated });
    ['feeSplit', 'feeSplitTotal', field].forEach((errorField) => {
      validation.clearFieldError(this, lineErrorKey(line, errorField));
    });
    if (this.draft) this.draft.schedule();
  },

  selectWarranty(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const value = event.currentTarget.dataset.value;
    if (!this.data.lines[index] || !WARRANTY_OPTIONS.includes(value)) return;
    this.setData({ [`lines[${index}].warranty`]: value });
    validation.clearFieldError(this, lineErrorKey(this.data.lines[index], 'warranty'));
    if (this.draft) this.draft.schedule();
  },

  // 常用配件：一次带出品牌与型号，名称为空时一并带出
  applyRecentPart(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const recentIndex = Number(event.currentTarget.dataset.recentIndex);
    const line = this.data.lines[index];
    const recent = this.data.recentParts[recentIndex];
    if (!line || !recent) return;
    const updated = Object.assign({}, line, {
      partBrand: recent.partBrand,
      partModel: recent.partModel
    });
    if (!String(line.name || '').trim() && recent.name) updated.name = recent.name;
    this.setData({ [`lines[${index}]`]: updated });
    validation.clearFieldError(this, lineErrorKey(line, 'partBrand'));
    validation.clearFieldError(this, lineErrorKey(line, 'partModel'));
    if (this.draft) this.draft.schedule();
  },

  // 预警按当前正在编辑的报价行判断：单据还没发出，AI 也要盯着。
  buildAlertPayload() {
    return {
      quote: {
        kind: this.data.quoteKind,
        lines: (this.data.lines || []).map((line) => ({
          name: String(line.name || '').trim(),
          price: Math.max(0, Math.round(Number(line.price) || 0)),
          supplyType: line.supplyType || '',
          warranty: String(line.warranty || '').trim(),
          photoId: line.photoId || '',
          note: String(line.note || '').trim()
        }))
      }
    };
  },

  scanAlerts() {
    if (!this.selectComponent) return;
    const panel = this.selectComponent('#ai-alerts');
    if (!panel) {
      // 预警面板随页面渲染创建，首次数据回调时可能还没挂载；稍后重试一次。
      if (this.alertScanRetried) return;
      this.alertScanRetried = true;
      setTimeout(() => this.scanAlerts(), 200);
      return;
    }
    panel.scan(this.buildAlertPayload());
  },

  onAlertsRescan() {
    this.scanAlerts();
  },

  addLine() {
    if (this.data.readOnly) return;
    this.setData({ lines: this.data.lines.concat([blankLine()]) });
    if (this.draft) this.draft.schedule();
    this.scanAlerts();
  },

  // 未检查项目默认收起，避免挤占报价编辑空间。
  toggleUnchecked() {
    this.setData({ uncheckedExpanded: !this.data.uncheckedExpanded });
  },

  // 车主要求补检后，门店安排补检：只记录安排与说明，是否补检看预检页真实补录的结论。
  onFollowUpNoteInput(event) {
    this.setData({ followUpNote: event.detail.value });
  },

  planFollowUp() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.followUpSubmitting) return;
    this.submitFollowUp(String(this.data.followUpNote || '').trim());
  },

  submitFollowUp(note) {
    this.setData({ followUpSubmitting: true });
    api.planUncheckedFollowUp(this.data.orderId, { note }).then((order) => {
      this.applyUncheckedFollowUp(order);
      this.setData({ followUpSubmitting: false });
      wx.showToast({ title: '已安排补检', icon: 'success' });
    }).catch((error) => {
      this.setData({ followUpSubmitting: false });
      wx.showToast({ title: error.message || '安排补检失败', icon: 'none', duration: 2600 });
    });
  },

  // 补检结论只在预检页真实补录；这里同步进度与未检查清单，不改动正在编辑的报价行。
  applyUncheckedFollowUp(order) {
    const followUp = (order && order.uncheckedFollowUp) || null;
    const progress = order && order.uncheckedProgress && order.uncheckedProgress.total
      ? order.uncheckedProgress
      : null;
    this.setData({
      order: order || this.data.order,
      uncheckedFollowUp: followUp,
      uncheckedProgress: progress,
      followUpAtText: followUp && followUp.at ? formatDate(new Date(followUp.at).getTime(), true) : '',
      uncheckedItems: order
        ? uncheckedItemsFor({
            inspectionItems: order.inspectionItems || [],
            precheckMode: order.precheckMode,
            liftDone: order.liftDone
          })
        : this.data.uncheckedItems
    });
  },

  goPrecheckForUnchecked() {
    if (!this.data.orderId) return;
    wx.navigateTo({ url: '/pages/inspect/index?id=' + encodeURIComponent(this.data.orderId) });
  },

  useFindings() {
    if (this.data.readOnly) return;
    const findings = this.missingFindings();
    if (!findings.length) {
      wx.showToast({ title: '没有可带出的检测发现', icon: 'none' });
      return;
    }
    const photos = confirmedEvidencePhotos(this.data.order);
    const appended = findings.map((finding) => {
      const line = Object.assign(blankLine(finding.title), {
        note: finding.note || '',
        photoId: finding.photoId || ''
      });
      return Object.assign(line, { photoId: autoPhotoIdForLine(this.data.order, line, photos) });
    });
    this.setData({ lines: this.data.lines.concat(appended) }, () => this.recalc());
    validation.clearFieldError(this, 'quoteEmpty');
    if (appended.some((line) => line.photoId)) validation.clearFieldError(this, 'supplementPhoto');
    if (this.draft) this.draft.schedule();
    this.scanAlerts();
  },

  loadDraft() {
    if (this.data.isSupplement || this.data.readOnly || !this.data.canWrite) return;
    Promise.resolve()
      .then(() => api.getQuoteDraft(this.data.orderId))
      .then((view) => {
        this.applyDraft(view);
        // 还没有草稿时自动起草一次；同一份检测事实后端会复用，不会重复调用 AI。
        if (view && view.canDraft && !view.generated) return this.requestDraft(false);
        return null;
      })
      .catch(() => {
        this.setData({ draftMessage: 'AI 草稿暂不可用，可手工填写或带出检测发现' });
      });
  },

  requestDraft(force) {
    if (this.data.draftLoading) return Promise.resolve();
    this.setData({ draftLoading: true });
    return Promise.resolve()
      .then(() => api.generateQuoteDraft(this.data.orderId, { force: !!force }))
      .then((view) => {
        this.applyDraft(view);
        this.setData({
          draftMessage: view && view.empty
            ? (view.message || 'AI 没有给出可用的报价草稿；可手工填写或带出检测发现')
            : ''
        });
      })
      .catch((error) => {
        this.setData({
          draftMessage: (error && error.message) || 'AI 草稿暂不可用，可手工填写或带出检测发现'
        });
      })
      .then(() => {
        this.setData({ draftLoading: false });
      });
  },

  regenerateDraft() {
    if (this.data.readOnly) return;
    this.requestDraft(true);
  },

  applyDraft(view) {
    const photos = confirmedEvidencePhotos(this.data.order);
    this.setData({
      draftJudgments: draftJudgmentsOf(view, photos),
      draftFindings: draftFindingsOf(view),
      draftCanDraft: !!(view && view.canDraft),
      draftStale: !!(view && view.stale)
    }, () => this.recalc());
  },

  decideDraft(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    if (this.data.readOnly || this.data.draftLoading) return;
    const judgmentId = event.currentTarget.dataset.judgmentId;
    const action = event.currentTarget.dataset.action;
    const judgment = this.data.draftJudgments.find((item) => item.judgmentId === judgmentId);
    if (!judgmentId || !judgment) return;
    if (action === 'override') {
      this.setData({
        showDraftOverride: true,
        draftOverride: {
          judgmentId,
          name: judgment.name || '',
          partAdvice: judgment.partAdvice || '',
          laborAdvice: judgment.laborAdvice || '',
          note: ''
        }
      });
      return;
    }
    if (action !== 'accept' && action !== 'reject') return;
    this.submitDraftDecision(judgmentId, { action });
  },

  onDraftOverrideInput(event) {
    const field = event.currentTarget.dataset.field;
    this.setData({ [`draftOverride.${field}`]: event.detail.value });
  },

  cancelDraftOverride() {
    this.setData({ showDraftOverride: false });
  },

  confirmDraftOverride() {
    const form = this.data.draftOverride;
    const name = String(form.name || '').trim();
    if (!name) {
      wx.showToast({ title: '请写明项目名称', icon: 'none' });
      return;
    }
    this.submitDraftDecision(form.judgmentId, {
      action: 'override',
      name,
      partAdvice: String(form.partAdvice || '').trim(),
      laborAdvice: String(form.laborAdvice || '').trim(),
      note: String(form.note || '').trim()
    });
  },

  submitDraftDecision(judgmentId, payload) {
    if (this.data.draftLoading) return;
    const before = this.data.draftJudgments.find((item) => item.judgmentId === judgmentId);
    this.setData({ draftLoading: true, showDraftOverride: false });
    api.decideQuoteDraftItem(this.data.orderId, judgmentId, payload).then((result) => {
      this.applyDraft(result && result.draft);
      // 确认或改判之后才进入报价表单；否决的草稿不会再出现。
      if (payload.action !== 'reject' && before) {
        this.adoptDraftLine(payload.action === 'override' ? payload.name : before.name, before, payload);
      }
      wx.showToast({
        title: payload.action === 'reject' ? '已否决，AI 不再重试' : '已确认并加入报价项目',
        icon: 'none'
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '操作失败，请重试', icon: 'none' });
    }).then(() => {
      this.setData({ draftLoading: false });
    });
  },

  // 草稿确认后只带名称与依据照片进入表单；AI 建议与本店价格区间仅作提示，金额由门店填写。
  adoptDraftLine(name, judgment, payload) {
    const lineName = String(name || '').trim();
    if (!lineName) return;
    const overridden = !!payload && payload.action === 'override';
    const hint = {
      partAdvice: overridden ? String(payload.partAdvice || '') : (judgment.partAdvice || ''),
      laborAdvice: overridden ? String(payload.laborAdvice || '') : (judgment.laborAdvice || ''),
      priceHintText: judgment.priceHintText || '',
      basis: judgment.basis || ''
    };
    const lines = this.data.lines.slice();
    const index = lines.findIndex((line) => String(line.name || '').trim() === lineName);
    if (index > -1) {
      // 已有同名项目：只补依据照片与提示，不新增一条收费项目。
      const updated = Object.assign({}, lines[index], { draftHint: hint });
      if (!updated.photoId && judgment.photoId) updated.photoId = judgment.photoId;
      lines[index] = updated;
    } else {
      lines.push(Object.assign(blankLine(lineName), {
        photoId: judgment.photoId || '',
        draftHint: hint
      }));
    }
    this.setData({ lines }, () => {
      validation.clearFieldError(this, 'quoteEmpty');
      this.recalc();
      if (this.draft) this.draft.schedule();
      this.scanAlerts();
    });
  },

  selectPhoto(event) {
    if (this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const photoId = event.currentTarget.dataset.photoId;
    const lines = this.data.lines.slice();
    lines[index] = Object.assign({}, lines[index], { photoId });
    this.setData({ lines });
    const line = lines[index];
    const isCandidate = line.name.trim() || Number(line.price) > 0 || line.note.trim();
    if (photoId && isCandidate) validation.clearFieldError(this, 'supplementPhoto');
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
    const lines = this.data.lines.slice();
    lines.splice(index, 1);
    this.setData({ lines }, () => {
      const candidates = this.data.lines.filter((item) => item.name.trim() || Number(item.price) > 0 || item.note.trim());
      if (candidates.length) validation.clearFieldError(this, 'quoteEmpty');
      if (candidates.some((item) => item.photoId)) validation.clearFieldError(this, 'supplementPhoto');
      this.scanAlerts();
      this.recalc();
      if (this.draft) this.draft.schedule();
    });
  },

  // 报价单校验只有一个口径：发送前校验与对话框进度盘点都读这里，避免两处规则各写一遍。
  buildQuoteValidation() {
    const detectionEnabled = this.data.detectionEnabled;
    const selectedAuthorization = this.data.authorizations.find((item) => item.id === this.data.selectedAuthorizationId && item.status === 'confirmed');
    const lockedAuthorizationTerms = selectedAuthorization ? String(selectedAuthorization.feeTerms || '') : '';
    const customTerms = String(this.data.detectionCustomTerms || '').trim();
    // 已关联已确认事前告知时原样提交告知原文；否则自定义优先于标准约定。
    const feeTerms = detectionEnabled
      ? (lockedAuthorizationTerms || resolveFeeTerms(this.data.detectionStandardChecked, customTerms))
      : '';

    const repairCandidates = this.data.lines.filter((line) => {
      return line.name.trim() || Number(line.price) > 0 || line.note.trim();
    });
    const changeReason = this.data.changeReason.trim();
    const hasSupplementPhoto = repairCandidates.some((line) => line.photoId);
    const photoLine = repairCandidates[0] || this.data.lines[0];
    const rules = [];
    const values = {};

    if (detectionEnabled) {
      values.detectionPrice = this.data.detectionPrice;
      rules.push({
        key: 'detectionPrice',
        label: '深度诊断/拆检费金额',
        target: 'quote-detection-price',
        message: '请填写深度诊断/拆检费金额',
        validate: (value) => Number(value) > 0
      });
      values.detectionFeeTerms = feeTerms;
      rules.push({
        key: 'detectionFeeTerms',
        label: '诊断/拆检费收取约定',
        target: 'quote-fee-terms',
        message: '请勾选标准约定或填写自定义约定',
        validate: (value) => String(value || '').trim().length > 0 && String(value || '').length <= 80
      });
    }

    if (!repairCandidates.length && !detectionEnabled) {
      const emptyLine = this.data.lines[0];
      values.quoteEmpty = '';
      rules.push({
        key: 'quoteEmpty',
        label: '收费项目',
        target: emptyLine ? lineErrorTarget(emptyLine, 'name') : 'quote-lines',
        message: '请至少填写一个收费项目',
        validate: () => false
      });
    }

    repairCandidates.forEach((line) => {
      const lineIndex = this.data.lines.indexOf(line);
      const itemLabel = `项目 ${lineIndex + 1}`;
      const itemName = line.name.trim() || '当前项目';
      if (line.feeSplitEnabled && typeof line.splitMatched !== 'boolean') Object.assign(line, splitView(line));
      const addRule = (field, label, message, validate) => {
        const key = lineErrorKey(line, field);
        values[key] = line[field];
        rules.push({
          key,
          label: `${itemLabel} · ${label}`,
          target: lineErrorTarget(line, field),
          message,
          validate
        });
      };
      addRule('name', '名称', '请填写项目名称');
      addRule('qty', '数量', '项目数量需大于 0', (value) => Number(value) > 0);
      addRule('price', '金额', '请填写项目金额；免费项暂不支持发出', (value) => Number(value) > 0);
      addRule('supplyType', '项目类型', `请选择「${itemName}」是否含配件/材料`, (value) => ['service', 'parts'].includes(value));
      if (line.supplyType === 'parts') {
        addRule('partSource', '配件来源', `请选择「${itemName}」的配件来源`);
        addRule('partBrand', '配件品牌', `请填写「${itemName}」品牌，无品牌可填“无品牌”`);
        addRule('partModel', '配件型号', `请填写「${itemName}」型号、规格或零件号`);
      }
      if (line.feeSplitEnabled) {
        addRule('feeSplit', '费用拆分', `「${itemName}」的配件、工时和其他费用必须都是有效金额`, (value) => {
          return ['partsFeeText', 'laborFeeText', 'otherFeeText'].every((field) => {
            const cents = yuanToCents(line[field]);
            return Number.isInteger(cents) && cents >= 0;
          });
        });
        addRule('feeSplitTotal', '费用拆分合计', `「${itemName}」三项费用合计必须等于项目金额`, () => line.splitMatched);
        if (line.partSource === 'customer') {
          addRule('partsFeeText', '车主自带件', `「${itemName}」为车主自带件，配件 / 材料费应为 0`, () => (yuanToCents(line.partsFeeText) || 0) === 0);
        }
      }
    });

    if (this.data.isSupplement) {
      values.changeReason = changeReason;
      rules.push({
        key: 'changeReason',
        label: '增项原因',
        target: 'quote-change-reason',
        message: '请填写增项原因，便于车主核对',
        validate: (value) => String(value || '').length >= 2
      });
      values.supplementPhoto = hasSupplementPhoto ? 'yes' : '';
      rules.push({
        key: 'supplementPhoto',
        label: '增项现场照片',
        target: photoLine ? lineErrorTarget(photoLine, 'photo') : 'quote-lines',
        message: '请至少关联一张已确认说明的现场照片',
        validate: (value) => value === 'yes'
      });
    }

    return {
      rules,
      values,
      detectionEnabled,
      feeTerms,
      lockedAuthorizationTerms,
      customTerms,
      changeReason,
      repairCandidates,
      photoLine
    };
  },

  // ---------- 报价对话：一句话加项、改价、删项、说明依据 ----------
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
      // 撤回快照随回复存回来：重新进入页面后「撤回这次改动」仍然可用。
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 报价行连同编号、数量、金额与依据给模型：改哪一项按编号点名，页面按同一口径落地。
  buildAssistantContext() {
    const editable = !this.data.readOnly;
    const items = (this.data.lines || [])
      .filter((line) => String(line.name || '').trim() || Number(line.price) > 0 || String(line.note || '').trim())
      .map((line) => ({
        name: String(line.name || '').trim().slice(0, 100),
        checklistKey: line.key,
        qty: String(Number(line.qty) || 1),
        amountText: lineAmountText(line),
        note: String(line.note || '').slice(0, 500),
        supplyType: line.supplyType || '',
        partSource: line.partSource || '',
        partBrand: String(line.partBrand || '').slice(0, 60),
        partModel: String(line.partModel || '').slice(0, 80),
        warranty: String(line.warranty || '').slice(0, 40),
        editable,
        recordable: editable
      }));
    return { plate: (this.data.order || {}).plateNumber || '', items };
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

  // added=true 表示这一行是这次新建的，撤回时整行删除；否则撤回按快照还原各字段。
  rememberQuoteLine(undo, line, added) {
    rememberUndoLine(undo, {
      key: line.key,
      added: !!added,
      name: String(line.name || '').slice(0, 100),
      qty: String(Number(line.qty) || 1),
      priceText: lineAmountText(line),
      note: String(line.note || '').slice(0, 500),
      supplyType: line.supplyType || '',
      partSource: line.partSource || '',
      partBrand: String(line.partBrand || '').slice(0, 60),
      partModel: String(line.partModel || '').slice(0, 80),
      warranty: String(line.warranty || '').slice(0, 40),
      photoId: line.photoId || ''
    });
  },

  // 先按项目编号找，找不到再按名称找：同名项目绝不能重复加一项。
  findQuoteLine(lines, source) {
    const key = String((source && (source.lineKey || source.key)) || '');
    if (key) {
      const index = lines.findIndex((line) => line.key === key);
      if (index >= 0) return { index, line: lines[index] };
    }
    const name = normalizeQuoteName(source && source.name);
    if (!name) return null;
    const byName = lines.findIndex((line) => normalizeQuoteName(line.name) === name);
    return byName >= 0 ? { index: byName, line: lines[byName] } : null;
  },

  // 页面上方那份推荐草稿里待采纳的同一项：对话加行时按名称对回，已确认或否决过的不算。
  draftOfLine(name) {
    const key = normalizeQuoteName(name);
    if (!key) return null;
    return (this.data.draftJudgments || [])
      .find((entry) => entry && entry.status === 'pending' && normalizeQuoteName(entry.name) === key) || null;
  },

  // 改价/改数量必须由店员在对话里点名，落到本页仍是这一行的输入值，改动前留原值。
  applyAssistantDraftLines(applier, undo, receipts, lines, result) {
    const centsOf = (text) => {
      const cents = yuanToCents(text);
      return Number.isInteger(cents) && cents >= 0 ? cents : null;
    };

    (result.lines || []).forEach((draft) => {
      const name = String(draft.name || '').trim();
      if (!name) return;
      const cents = centsOf(draft.amountText);
      const target = this.findQuoteLine(lines, draft);
      if (target) {
        const line = target.line;
        const label = String(line.name || name);
        const moneyChanges = [];
        const moneyNext = {};
        if (cents !== null && cents !== Number(line.price)) {
          moneyChanges.push(`金额 ${lineAmountText(line) || '未填'} 元改成 ${centsInput(cents)} 元`);
          moneyNext.amountText = centsInput(cents);
        }
        const qty = Number(draft.qty);
        if (Number.isInteger(qty) && qty > 0 && qty !== Number(line.qty)) {
          moneyChanges.push(`数量 ${Number(line.qty) || 1} 改成 ${qty}`);
          moneyNext.qty = String(qty);
        }
        if (moneyChanges.length) {
          applier.item({
            name: label,
            kind: 'quoteLine',
            state: 'conflict',
            currentText: `这一项现在金额 ${lineAmountText(line) || '未填'} 元、数量 ${Number(line.qty) || 1}`.slice(0, 200),
            nextText: `按照您在对话框里说的，${moneyChanges.join('、')}`.slice(0, 200),
            extra: Object.assign({ lineKey: line.key, name: label }, moneyNext)
          });
        }
        const currentNote = String(line.note || '').trim();
        const nextNote = String(draft.note || '').trim();
        if (nextNote && !currentNote) {
          this.rememberQuoteLine(undo, line, false);
          lines[target.index] = withLineView(Object.assign({}, line, { note: nextNote }));
          applier.item({ name: label, line: `${label}（补上依据）` });
          validation.clearFieldError(this, lineErrorKey(line, 'note'));
        } else if (nextNote && currentNote && currentNote !== nextNote) {
          applier.item({
            name: label,
            kind: 'quoteLine',
            state: 'conflict',
            currentText: `这一项的依据原来写的是「${currentNote}」`.slice(0, 200),
            nextText: `按照您在对话框里说的，依据是「${nextNote}」`.slice(0, 200),
            extra: Object.assign({ lineKey: line.key, name: label, note: nextNote }, moneyNext)
          });
        } else if (!nextNote) {
          applier.addSkipped(`${label}（这一项已在报价单上，没有要补的内容）`);
        }
        return;
      }
      const created = withLineView(Object.assign(blankLine(name), {
        qty: Number.isInteger(Number(draft.qty)) && Number(draft.qty) > 0 ? Number(draft.qty) : 1,
        price: cents === null ? 0 : cents,
        priceText: cents === null ? '' : centsInput(cents),
        note: String(draft.note || '').slice(0, 500),
        supplyType: ['service', 'parts'].includes(draft.supplyType) ? draft.supplyType : ''
      }));
      // 与页面上方的推荐草稿合并：同名项目带同一份依据与证据照片，两个入口进来的是同一种行。
      const judgment = this.draftOfLine(name);
      if (judgment) {
        created.draftHint = {
          partAdvice: judgment.partAdvice || '',
          laborAdvice: judgment.laborAdvice || '',
          priceHintText: judgment.priceHintText || '',
          basis: judgment.basis || ''
        };
        if (!created.photoId && judgment.photoId) created.photoId = judgment.photoId;
      }
      created.photoId = created.photoId
        || autoPhotoIdForLine(this.data.order, created, confirmedEvidencePhotos(this.data.order));
      this.rememberQuoteLine(undo, created, true);
      lines.push(created);
      applier.item({ name, line: cents === null ? `${name}（金额待填）` : `${name} ${centsInput(created.price)} 元` });
      // AI 绝不代填价格：没说过金额就留空，由门店填。
      if (cents === null) {
        applier.addReview(created.draftHint && created.draftHint.priceHintText
          ? `${name}：您没说过金额，已留空由门店填写（草稿里有这一项的本店历史价可参考）`
          : `${name}：您没说过金额，已留空由门店填写`);
      }
      if (!created.supplyType) applier.addReview(`${name}：请选一下是否含配件/材料`);
    });

    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const target = this.findQuoteLine(lines, fix);
      if (!target) {
        applier.addSkipped(`${String(fix.name || '报价项目')}（这张报价单上没有这一项，未改动）`);
        return;
      }
      const line = target.line;
      const label = String(line.name || '').trim() || '报价项目';
      const from = [];
      const to = [];
      const next = Object.assign({}, line);
      const cents = yuanToCents(fix.amountText);
      if (Number.isInteger(cents) && cents >= 0 && cents !== Number(line.price)) {
        from.push(`金额原来是「${lineAmountText(line) || '未填'}」`);
        to.push(`现在是「${centsInput(cents)}」`);
        next.price = cents;
        next.priceText = centsInput(cents);
        validation.clearFieldError(this, lineErrorKey(line, 'price'));
      }
      const qty = Number(fix.qty);
      if (Number.isInteger(qty) && qty > 0 && qty !== Number(line.qty)) {
        from.push(`数量原来是 ${Number(line.qty) || 1}`);
        to.push(`现在是 ${qty}`);
        next.qty = qty;
        validation.clearFieldError(this, lineErrorKey(line, 'qty'));
      }
      const nextName = String(fix.nextName || '').trim();
      if (nextName && normalizeQuoteName(nextName) !== normalizeQuoteName(line.name)) {
        from.push(`名称原来是「${line.name}」`);
        to.push(`现在是「${nextName}」`);
        next.name = nextName;
        validation.clearFieldError(this, lineErrorKey(line, 'name'));
      }
      const nextNote = String(fix.note || '').trim();
      if (nextNote && nextNote !== String(line.note || '').trim()) {
        from.push(`依据原来是「${String(line.note || '').trim() || '未填'}」`);
        to.push(`现在是「${nextNote}」`);
        next.note = nextNote;
      }
      if (!to.length) {
        applier.addSkipped(`${label}（与报价单上记录一致，未改动）`);
        return;
      }
      this.rememberQuoteLine(undo, line, false);
      lines[target.index] = withLineView(next);
      receipts.push(correctionReceipt('correct', label, from.join('，') || '原来未填', to.join('，'), fix.reason));
    });

    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const target = this.findQuoteLine(lines, entry);
      if (!target) {
        applier.addSkipped(`${String(entry.name || '报价项目')}（这张报价单上没有这一项）`);
        return;
      }
      const label = String(target.line.name || '').trim() || '报价项目';
      // 报价单至少要留一个收费项目：删到空由页面拦下，不改状态。
      if (lines.length <= 1) {
        applier.addSkipped(`${label}（报价单至少要留一个收费项目，未删除）`);
        return;
      }
      const removed = lines.splice(target.index, 1)[0];
      this.rememberQuoteLine(undo, removed, false);
      validation.clearFieldError(this, lineErrorKey(removed, 'name'));
      receipts.push(correctionReceipt('remove', label,
        `原来是「${label}」${lineAmountText(removed) ? ` ${lineAmountText(removed)} 元` : ''}`,
        '已从这张报价单删除', entry.reason));
    });
  },

  async onAssistantApply(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    // 店员要求撤回上一次的改动：按那次的快照恢复，本次回复只说明撤回结果。
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '报价单已恢复原样'}`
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

  async onAssistantResolve(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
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

  // 采用新内容：按项目编号写回这一行的金额、数量与依据；行已不在单上时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const target = this.findQuoteLine(lines, { lineKey: conflict.lineKey, name: conflict.name || conflict.label });
    if (!target) return '这一项报价已不在单上';
    const line = target.line;
    const cents = yuanToCents(conflict.amountText);
    const qty = Number(conflict.qty);
    const note = String(conflict.note || '').trim();
    const patch = {};
    if (Number.isInteger(cents) && cents >= 0) {
      patch.price = cents;
      patch.priceText = centsInput(cents);
      validation.clearFieldError(this, lineErrorKey(line, 'price'));
    }
    if (Number.isInteger(qty) && qty > 0) {
      patch.qty = qty;
      validation.clearFieldError(this, lineErrorKey(line, 'qty'));
    }
    if (note) {
      patch.note = note;
      validation.clearFieldError(this, lineErrorKey(line, 'note'));
    }
    if (!Object.keys(patch).length) return '这条内容已失效';
    this.rememberQuoteLine(this.assistantUndoOf(messageId || ''), line, false);
    lines[target.index] = withLineView(Object.assign({}, line, patch));
    this.setData({ lines }, () => {
      validation.clearFieldError(this, 'quoteEmpty');
      this.recalc();
      this.scanAlerts();
      if (this.draft) this.draft.schedule();
    });
    return '';
  },

  // 撤回最近一次应用：这次新建的行删掉，改过的行按快照还原，删掉的行加回末尾。
  async undoAssistantApply(messageId) {
    if (this.data.readOnly || this.data.quoteLocked) {
      return { done: false, reason: '这张报价单已经不能改，不能撤回' };
    }
    const summary = (this.assistantSummaries || {})[messageId] || {};
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了' };
    }
    const undo = (this.assistantUndo || {})[messageId] || summary.undo || {};
    if (!undoHasChanges(undo)) {
      return { done: false, reason: '这次改动没有可撤回的内容' };
    }
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const names = [];
    (undo.lines || []).forEach((snapshot) => {
      const key = String((snapshot && snapshot.key) || '');
      if (!key) return;
      const index = lines.findIndex((line) => line.key === key);
      if (snapshot.added) {
        if (index >= 0) {
          lines.splice(index, 1);
          names.push(String(snapshot.name || '新建的报价项目'));
        }
        return;
      }
      const price = yuanToCents(snapshot.priceText);
      const restored = {
        name: String(snapshot.name || ''),
        qty: Number(snapshot.qty) || 1,
        price: Number.isInteger(price) && price >= 0 ? price : 0,
        priceText: String(snapshot.priceText || ''),
        note: String(snapshot.note || ''),
        supplyType: String(snapshot.supplyType || ''),
        partSource: String(snapshot.partSource || ''),
        partBrand: String(snapshot.partBrand || ''),
        partModel: String(snapshot.partModel || ''),
        warranty: String(snapshot.warranty || '') || WARRANTY_OPTIONS[0],
        photoId: String(snapshot.photoId || '')
      };
      if (index < 0) {
        lines.push(withLineView(Object.assign(blankLine(restored.name), restored, { key })));
        names.push(`已删除的 ${restored.name || '报价项目'}`);
        return;
      }
      lines[index] = withLineView(Object.assign({}, lines[index], restored));
      names.push(`${restored.name || '报价项目'}恢复原样`);
    });
    if (!names.length) return { done: false, reason: '这次改动已经不在报价单上了' };

    await new Promise((resolve) => this.setData({ lines }, () => {
      this.recalc();
      this.scanAlerts();
      if (this.draft) this.draft.schedule();
      resolve();
    }));
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.join('、')}`.slice(0, 400)
    }, 'undo');
    return { done: true, names };
  },

  onAssistantUndo(event) {
    if (this.data.readOnly || this.data.quoteLocked) {
      wx.showToast({ title: '这张报价单已经不能改', icon: 'none' });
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
    const lines = (this.data.lines || []).map((line) => Object.assign({}, line));
    const before = this.data.lines || [];

    this.applyAssistantDraftLines(applier, undo, receipts, lines, result);

    // 对话框里的照片只作参考：报价依据必须绑到已确认说明的检查照片，页面自己选。
    if ((photos || []).length) {
      applier.addEvidence(`${photos.length} 张对话照片仅作参考，未当作报价依据`);
    }
    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);

    const changed = lines.length !== before.length
      || lines.some((line, index) => {
        const previous = before[index];
        return !previous || previous.key !== line.key
          || String(previous.name) !== String(line.name)
          || Number(previous.price) !== Number(line.price)
          || Number(previous.qty) !== Number(line.qty)
          || String(previous.note || '') !== String(line.note || '')
          || String(previous.supplyType || '') !== String(line.supplyType || '')
          || String(previous.photoId || '') !== String(line.photoId || '');
      });
    if (changed) {
      await new Promise((resolve) => this.setData({ lines }, () => {
        validation.clearFieldError(this, 'quoteEmpty');
        this.recalc();
        this.scanAlerts();
        if (this.draft) this.draft.schedule();
        resolve();
      }));
    }

    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    // 「车主可能问的问题」只在门店对话里出现，不写进报价单。
    outcome.summary.questions = (Array.isArray(result.questions) ? result.questions : []).slice(0, 4);
    const counts = { lines: outcome.items.length, conflicts: outcome.conflicts.length, photos: (photos || []).length };
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次改了什么、这张单还缺什么才能发。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：缺口口径与发报价前的校验完全一致 ----------
  assistantGaps() {
    if (this.data.readOnly || this.data.quoteLocked) return [];
    const { rules, values } = this.buildQuoteValidation();
    return validation.collectErrors(rules, values).errors
      .map((error) => ({ blocking: true, text: `${error.label}：${error.message}` }));
  },

  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const sendLabel = this.data.isSupplement ? '发送增项' : '发送给车主确认';
    const parts = [];
    if (counts) {
      const doneParts = [];
      if (done.lines) doneParts.push(`动了 ${done.lines} 项报价内容`);
      if (done.conflicts) doneParts.push(`留了 ${done.conflicts} 项待您选择`);
      if (done.photos) doneParts.push(`带来 ${done.photos} 张照片`);
      parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入报价单的内容');
    }
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    parts.push(gaps.length
      ? `还不能发报价：${gaps.map((gap) => gap.text).join('；')}`
      : `报价单已齐全，可以${sendLabel}`);
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking: gaps,
      advance: {
        status: gaps.length ? 'blocked' : 'ready',
        choices: gaps.length ? ['continue'] : ['next'],
        nextLabel: sendLabel,
        hint: gaps.length
          ? '报价单还没填完：补齐上面列出的缺口后再发送'
          : `报价单已齐全，可以${sendLabel}`
      }
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求发报价：仍走本页 submit，校验、发版与报告链路一个都不少。
  async onAssistantAdvance(event) {
    if (this.data.readOnly || this.data.quoteLocked) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      wx.showToast({ title: '继续补齐报价单：按上面列出的缺口补完再发送', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'blocked',
            choices: ['continue'],
            hint: '报价单还没填完：补齐上面列出的缺口后再发送'
          }
        });
        return;
      }
      this.submit();
      // 校验没过时不会进入提交中状态，据此如实回报是否真的发出去了。
      const started = this.data.submitting === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? {
            status: 'done',
            choices: [],
            hint: this.data.isSupplement ? '增项已发出，请把页面发给车主确认' : '报价已发出，请把页面发给车主确认'
          }
          : { status: 'blocked', choices: ['continue'], hint: '发送没成功：请按页面提示处理后重试' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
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
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    const lines = [];
    const {
      rules,
      values,
      detectionEnabled,
      feeTerms,
      lockedAuthorizationTerms,
      customTerms,
      changeReason,
      repairCandidates,
      photoLine
    } = this.buildQuoteValidation();

    const result = validation.collectErrors(rules, values);
    if (!result.valid) {
      const invalidPatch = {};
      if (photoLine) invalidPatch.supplementPhotoLineKey = photoLine.key;
      return validation.showErrors(this, result.errors, {
        title: '报价单待完善',
        invalidPatch,
        beforeScroll: (error) => this.beforeQuoteErrorScroll(error)
      });
    }

    if (detectionEnabled) {
      lines.push({
        kind: 'inspection',
        name: '深度诊断/拆检费',
        qty: 1,
        price: this.data.detectionPrice,
        feeTerms,
        evidence: { photoId: '', note: '' }
      });
    }

    for (const line of repairCandidates) {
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
        warranty: String(line.warranty || '').trim(),
        ...(line.feeSplitEnabled ? {
          partsFee: yuanToCents(line.partsFeeText) || 0,
          laborFee: yuanToCents(line.laborFeeText) || 0,
          otherFee: yuanToCents(line.otherFeeText) || 0,
          feeSplitNote: String(line.feeSplitNote || '').trim()
        } : {
          partsFee: null,
          laborFee: null,
          otherFee: null,
          feeSplitNote: ''
        }),
        evidence: {
          note: (line.note || '').trim(),
          photoId: line.photoId || ''
        }
      });
    }

    this.setData({ submitting: true });
    let quoteIssued = false;
    let reportMissing = false;
    api.saveQuote(this.data.orderId, lines, {
      kind: this.data.quoteKind,
      changeReason,
      forceWithoutPrecheck: !!this.data.forceWithoutPrecheck,
      diagnosticAuthorizationId: this.data.detectionEnabled && this.data.selectedAuthorizationId ? this.data.selectedAuthorizationId : ''
    }).then((order) => {
      quoteIssued = true;
      this.scanAlerts();
      if (!lockedAuthorizationTerms) this.saveRecentFeeTerm(customTerms);
      rememberRecentParts(repairCandidates);
      if (this.draft) this.draft.clear();
      const issuedQuote = (order && order.quotes || []).find((quote) => quote.kind === this.data.quoteKind && quote.status === 'sent')
        || (this.data.isSupplement
          ? (order && order.supplements || []).slice().sort((a, b) => (a.version || 0) - (b.version || 0)).slice(-1)[0]
          : (order && order.mainQuote));
      const quoteId = issuedQuote && issuedQuote.id ? issuedQuote.id : '';
      // 报价和检测报告一起发：还没有报告就先自动发布一份，发布不了才明确拦下并给出下一步。
      return this.ensureLatestReport(order).catch((error) => {
        reportMissing = true;
        throw error;
      }).then((freshOrder) => {
        const picker = buildReportPicker(freshOrder, issuedQuote);
        // 默认带最新的检测报告（availableReports 已按发布时间倒序）；店员仍可在面板里改选。
        const latest = picker.availableReports[0] || null;
        const selection = latest ? {
          selectedReportIndex: 0,
          selectedReportId: latest.id,
          selectedReportLabel: latest.scopeLabel || '',
          selectedReportPublishedAtText: latest.publishedAtText || ''
        } : {};
        this.setData(Object.assign({}, picker, selection));
        const defaultReportId = selection.selectedReportId || picker.selectedReportId || '';
        return api.createOwnerLink(this.data.orderId, 'quote', quoteId, '', defaultReportId).then((link) => {
          this.setData({
            quoteOwnerLink: Object.assign({}, link, { quoteId }),
            quoteOwnerLinkTitle: this.data.isSupplement ? '增项已发出，发送给车主本人确认' : '报价已发出，发送给车主本人确认',
            quoteOwnerLinkTip: '请通过微信把页面发给车主，由车主本人逐项确认。链接 7 天内有效；车主就在店里时，也可选择下方“门店当面代确认”。',
            submitting: false
          });
        });
      });
    }).catch((error) => {
      if (quoteIssued && !reportMissing) {
        // 报价已发出、只是分享入口生成失败：页面锁成只读，绝不允许再点一次（会重复发版、重复报价）。
        this.setData({ quoteLocked: true, readOnly: true });
      } else {
        // 保存失败，或报价已落库但报告还没发出去：补发报告后可以在本页重新发送（上一版会作废，不会重复报价）。
        this.setData({ submitting: false });
      }
      if (reportMissing) {
        wx.showModal({
          title: '报价已保存，报告还没发出',
          content: ((error && error.message) ? error.message + '。' : '')
            + '车主现在看不到这份报价。请先补齐并发布检查报告，再回工单详情点「发车主确认」重新发送。',
          confirmText: '发布报告',
          cancelText: '稍后',
          success: (res) => {
            if (res.confirm) {
              wx.redirectTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(this.data.orderId) });
            }
          }
        });
        return;
      }
      if (quoteIssued) {
        wx.showModal({
          title: '报价已发出',
          content: '车主分享入口暂时生成失败。请返回工单详情，在“报价”区域点“发送车主本人确认”重试。',
          showCancel: false,
          confirmText: '返回工单',
          success: () => wx.navigateBack()
        });
      } else {
        wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      }
    });
  },

  // 发报价必须带检查报告：已有报告直接沿用；没有就先按后端默认范围发布一份，再取回最新工单。
  ensureLatestReport(order) {
    const reports = (order && order.precheckReports) || [];
    if (reports.length) return Promise.resolve(order);
    return api.publishPrecheckReport(this.data.orderId).then(() => api.getOrder(this.data.orderId));
  }
});
