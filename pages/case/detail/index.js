const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');
const { createApplier, emptyUndo, rememberUndoField, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../../utils/assistant-draft');
const CASE_FORM_FIELDS = ['title', 'summary', 'serviceName', 'symptom', 'solution'];
const CASE_FIELD_LABELS = {
  title: '标题',
  summary: '一句话概述',
  serviceName: '服务项目',
  symptom: '故障现象',
  solution: '解决方案'
};

const REVIEW_LABELS = {
  unreviewed: '待检测',
  pending: '检测中',
  running: '检测中',
  stale: '待重新检测',
  failed: '检测需处理',
  risk: '发现风险',
  review_incomplete: '检测未完成',
  passed: '检测通过'
};

const STATUS_LABELS = {
  draft: '草稿',
  needs_review: '待检测',
  reviewing: '检测中',
  review_failed: '待处理',
  ready: '可公开',
  published: '已公开',
  withdrawn: '已撤回'
};

const PUBLIC_SECTION_KEYS = ['intake', 'finding', 'quote', 'repair', 'delivery', 'ownerqa', 'faq'];

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function absoluteMediaUrl(url) {
  const value = text(url);
  if (!value || /^(?:https?:|wxfile:|cloud:|data:|blob:|storage:)/i.test(value)) return value;
  try {
    const app = getApp();
    const apiBase = app && app.globalData && app.globalData.apiBase || '';
    const origin = String(apiBase).match(/^https?:\/\/[^/]+/i);
    if (!origin) return value;
    if (value.startsWith('/')) return origin[0] + value;
    if (/^api\/v1\//i.test(value)) return origin[0] + '/' + value;
  } catch (error) {
    return value;
  }
  return value;
}

// 新草稿默认选入代表图：检测依据、施工过程、验证结果各 1 张，不足 3 张按顺序补齐。
function defaultSelection(candidates) {
  const picked = [];
  ['finding', 'repair', 'delivery'].forEach((sectionKey) => {
    if (picked.length >= 3) return;
    const image = candidates.find((entry) => entry.sectionKey === sectionKey && !picked.includes(entry));
    if (image) picked.push(image);
  });
  candidates.forEach((entry) => {
    if (picked.length >= 3 || picked.includes(entry)) return;
    picked.push(entry);
  });
  return picked;
}

function itemOf(response) {
  if (!response || typeof response !== 'object') return null;
  return response.item || response.case || (response.data && (response.data.item || response.data.case)) || null;
}

function batchOf(response) {
  if (!response || typeof response !== 'object') return null;
  return response.batch || response.latestBatch || response.latestReview
    || (response.review && (response.review.batch || response.review.latestBatch))
    || (response.item && (response.item.latestBatch || response.item.reviewBatch))
    || (response.status && (response.results || response.outcome || response.contentVersion) ? response : null)
    || (response.id && response.status && response.results ? response : null);
}

function issuesOfBatch(batch) {
  if (!batch) return [];
  const results = batch.results || {};
  const entries = asArray(results.items).length ? results.items
    : asArray(results.issues).length ? results.issues
      : asArray(batch.issues).length ? batch.issues
        : asArray(results.blockingReasons).map((reason) => ({ reason }));
  return entries.filter((issue) => {
    if (!issue || typeof issue !== 'object') return true;
    const status = text(issue.status || issue.result).toLowerCase();
    return !['passed', 'pass', 'safe', 'ok'].includes(status);
  });
}

Page({
  data: {
    id: '',
    item: null,
    form: { title: '', summary: '', questionSlug: '', questionTitle: '', serviceName: '', symptom: '', solution: '' },
    questionOptions: [
      { slug: '', title: '暂不归入问题指南' },
      { slug: 'brake-noise', title: '刹车有异响，可能是什么原因？' },
      { slug: 'brake-pad-replacement', title: '刹车片什么时候需要更换？' },
      { slug: 'routine-oil-maintenance', title: '常规保养一定要换机油和机滤吗？' },
      { slug: 'steering-pull', title: '开车方向跑偏，可能是什么原因？' },
      { slug: 'headlight-dimness', title: '汽车大灯亮度不足，可能是什么原因？' },
      { slug: 'air-conditioning-not-cooling', title: '汽车空调不制冷，通常要检查什么？' }
    ],
    questionIndex: 0,
    imageSectionOptions: ['检测依据', '施工过程', '验证结果'],
    formSections: [],
    imageCandidates: [],
    amountRows: [],
    statusText: '草稿',
    statusClass: 'pill--warning',
    reviewText: '待检测',
    nextStep: '',
    privacyBlockReasons: [],
    reviewIssues: [],
    completenessTips: [],
    actionErrors: [],
    errorTitle: '',
    loading: true,
    loadError: '',
    saving: false,
    reviewing: false,
    publishing: false,
    withdrawing: false,
    dirty: false,
    imageDirty: false,
    canEdit: false,
    canReview: false,
    canPreview: false,
    canPublish: false,
    reviewPassed: false,
    previewConfirmed: false,
    certificationApproved: false,
    submitting: false,
    primaryText: '保存修改',
    showEvidence: false,
    previewVisible: false,
    previewData: null,
    previewVersion: 0,
    previewLoading: false,
    previewError: '',
    previewCanPublish: false,
    maskVisible: false,
    maskSaving: false,
    maskAutoDetecting: false,
    maskAutoHint: '',
    maskError: '',
    maskImage: null,
    maskRegions: [],
    maskDraft: null,
    maskRegionStyles: [],
    maskDraftStyle: '',
    maskPendingText: '',
    perm: {},
    assistantContext: { items: [] },
    assistantApplied: null,
    agentScene: { node: 'case', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onLoad(options) {
    this._loadedOnce = false;
    this._reviewTimer = null;
    this._reviewAttempts = 0;
    this.setData({ id: options.id || '' });
    refreshPermissions(this);
    this.loadCase();
  },

  onShow() {
    const perm = refreshPermissions(this);
    const status = getApp().globalData.store && getApp().globalData.store.certificationStatus;
    const certificationApproved = status === 'approved';
    this.setData({ certificationApproved });
    if (this.data.item) this.refreshDerived({ perm, certificationApproved });
    if (this._loadedOnce && !this._loading) this.loadCase({ preserveForm: true, silent: true });
  },

  onUnload() {
    this.clearReviewTimer();
  },

  onBack() {
    wx.navigateBack();
  },

  goCertification() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    wx.navigateTo({ url: '/pages/certification/index' });
  },

  clearReviewTimer() {
    if (this._reviewTimer) clearTimeout(this._reviewTimer);
    this._reviewTimer = null;
  },

  async loadCase(options) {
    const settings = options || {};
    if (!this.data.id) {
      this.setData({ loading: false, loadError: '缺少案例 ID' });
      return;
    }
    this._loading = true;
    if (!settings.silent) this.setData({ loading: true, loadError: '' });
    try {
      const response = await api.getCase(this.data.id);
      const raw = itemOf(response) || response;
      const review = await this.fetchLatestReview(raw).catch(() => null);
      this.applyItem(raw, { preserveForm: settings.preserveForm, review });
      this._loadedOnce = true;
    } catch (error) {
      const errors = this.errorMessages(error);
      this.setData({ loadError: errors.join('；') || '案例读取失败', actionErrors: errors });
    } finally {
      this._loading = false;
      if (!settings.silent) this.setData({ loading: false });
    }
  },

  refresh() {
    return this.loadCase({ preserveForm: true, silent: true });
  },

  async fetchLatestReview(raw) {
    if (!raw || !raw.latestReviewBatchId) return null;
    const response = await api.getLatestCaseReview(this.data.id);
    return batchOf(response) || response;
  },

  applyItem(raw, options) {
    raw = itemOf(raw) || raw;
    if (!raw) return;
    const settings = options || {};
    const hasPendingForm = !!(settings.preserveForm && this.data.item
      && this.formSignature(this.data.form, this.data.formSections) !== this.data.savedForm);
    const hasPendingImageSelection = !!(settings.preserveForm && this.data.imageDirty);
    const previousForm = hasPendingForm ? this.data.form : null;
    const previousSections = hasPendingForm ? this.data.formSections : null;
    const form = previousForm || {
      title: text(raw.title),
      summary: text(raw.summary),
      questionSlug: text(raw.questionSlug),
      questionTitle: text(raw.questionTitle),
      serviceName: text(raw.serviceName),
      symptom: text(raw.symptom),
      solution: text(raw.solution)
    };
    const questionIndex = Math.max(0, this.data.questionOptions.findIndex((item) => item.slug === form.questionSlug));
    const formSections = previousSections || asArray(raw.sections)
      .slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
      .map((section) => this.sectionView(section));
    const evidencePhotos = {};
    asArray(raw.evidenceGroups).forEach((group) => {
      asArray(group.photos).forEach((photo) => {
        evidencePhotos[photo.id] = photo;
      });
    });
    const candidates = asArray(raw.images).map((image, index) => {
      const sourcePhotoId = image.sourcePhotoId || '';
      const evidence = evidencePhotos[sourcePhotoId] || {};
      const excluded = image.excluded !== false;
      const hasPublicCopy = image.hasPublicCopy === true || !!image.publicPreviewUrl || !!image.publicUrl;
      const reviewStatus = image.reviewStatus || 'unreviewed';
      return Object.assign({}, image, {
        id: image.id || image.imageId || '',
        sourcePhotoId,
        excluded,
        hasPublicCopy,
        sortOrder: image.sortOrder || index,
        caption: image.caption || evidence.caption || '',
        sectionKey: image.sectionKey || (evidence.stage === 'inspect' ? 'finding' : evidence.stage === 'quality' ? 'delivery' : 'repair'),
        originalPreviewUrl: absoluteMediaUrl(evidence.previewUrl || evidence.url || ''),
        publicPreviewUrl: absoluteMediaUrl(image.publicPreviewUrl || image.publicUrl || ''),
        displayUrl: hasPublicCopy
          ? absoluteMediaUrl(image.publicPreviewUrl || image.publicUrl)
          : absoluteMediaUrl(evidence.previewUrl || evidence.url || ''),
        selected: !excluded,
        selectionText: excluded ? '已排除，不公开' : hasPublicCopy ? '已选 · 可公开副本' : '已选 · 待处理',
        reviewText: REVIEW_LABELS[reviewStatus] || '待检测',
        maskButtonText: hasPublicCopy ? '查看 / 重新遮挡' : (image.id ? '生成公开副本' : '选择并处理'),
        toggleText: excluded ? '重新选入' : '不公开这张',
        imageStepText: excluded ? '已从本版公开稿排除' : hasPublicCopy ? '公开副本已生成，可预览或重新遮挡' : '需生成安全副本；无敏感信息也可直接确认',
        canMask: true
      });
    });
    const existingSources = new Set(candidates.map((image) => image.sourcePhotoId));
    asArray(raw.evidenceGroups).forEach((group) => {
      if (!['finding', 'repair', 'quality'].includes(group.key)) return;
      asArray(group.photos).forEach((photo) => {
        if (!photo.id || existingSources.has(photo.id)) return;
        existingSources.add(photo.id);
        candidates.push({
          id: '',
          sourcePhotoId: photo.id,
          excluded: true,
          selected: false,
          touched: false,
          hasPublicCopy: false,
          sortOrder: 1000 + candidates.length,
          caption: photo.caption || '',
          sectionKey: photo.stage === 'inspect' || group.key === 'finding' ? 'finding' : group.key === 'quality' ? 'delivery' : 'repair',
          maskRegions: [],
          originalPreviewUrl: absoluteMediaUrl(photo.previewUrl || photo.url || ''),
          displayUrl: absoluteMediaUrl(photo.previewUrl || photo.url || ''),
          selectionText: '未选入公开稿',
          reviewText: '待检测',
          maskButtonText: '选入并生成',
          toggleText: '选入公开稿',
          imageStepText: '默认不公开；需要展示时再选入并生成安全副本',
          canMask: true
        });
      });
    });
    const amounts = raw.amounts || {};
    const mainQuoteCents = amounts.mainQuoteCents != null ? amounts.mainQuoteCents : raw.mainQuoteCents;
    const supplementCents = amounts.supplementCents != null ? amounts.supplementCents : raw.supplementCents;
    const totalCents = amounts.totalCents != null ? amounts.totalCents
      : (raw.price != null ? raw.price : raw.priceCents);
    const amountRows = [
      { key: 'main', label: '已确认主报价', value: formatMoney(mainQuoteCents) },
      { key: 'supplement', label: '已确认增项', value: formatMoney(supplementCents) },
      { key: 'total', label: '案例费用口径', value: formatMoney(totalCents), strong: true }
    ];
    const perm = refreshPermissions(this);
    const review = settings.review !== undefined ? settings.review : this.data.reviewBatch;
    const previousCandidates = {};
    asArray(this.data.imageCandidates).forEach((image) => {
      previousCandidates[image.sourcePhotoId] = image;
    });
    if (hasPendingImageSelection) {
      candidates.forEach((image) => {
        const local = previousCandidates[image.sourcePhotoId];
        if (local && local.excluded !== undefined) {
          image.excluded = local.excluded;
          image.selected = !local.excluded;
          image.touched = local.touched;
          image.selectionText = local.excluded
            ? '已排除，不公开' : image.hasPublicCopy ? '已选 · 可公开副本' : '已选 · 待处理';
          image.imageStepText = local.excluded
            ? '已从本版公开稿排除'
            : image.hasPublicCopy ? '公开副本已生成，可预览或重新遮挡' : '需生成安全副本；无敏感信息也可直接确认';
        }
      });
    }
    const savedForm = hasPendingForm && this.data.savedForm
      ? this.data.savedForm : this.snapshotForm(form, formSections);
    const serverSelection = this.selectionSnapshot(candidates);
    // 全新草稿（从未保存过图片选择）默认选入代表图；默认选择需保存后才生效，页面因此保持「有未保存修改」。
    if (!hasPendingImageSelection && perm.casePublish && raw.editable !== false && raw.status !== 'published'
      && candidates.length && !candidates.some((image) => image.id)) {
      defaultSelection(candidates).forEach((image) => {
        image.excluded = false;
        image.selected = true;
        image.selectionText = '已选 · 待处理';
        image.imageStepText = '需生成安全副本；无敏感信息也可直接确认';
        image.maskButtonText = '生成公开副本';
        image.toggleText = '不公开这张';
      });
    }
    const savedSelection = hasPendingImageSelection && this.data.savedSelection
      ? this.data.savedSelection : serverSelection;
    const derived = this.deriveState(raw, {
      form,
      formSections,
      candidates,
      review,
      perm,
      savedForm,
      savedSelection
    });
    this.setData(Object.assign({
      item: raw,
      form,
      questionIndex,
      formSections,
      imageCandidates: candidates,
      amountRows,
      publishSteps: [],
      reviewBatch: review,
      reviewIssues: this.reviewIssueViews(review, raw, candidates),
      privacyBlockReasons: asArray(raw.privacyBlockReasons).map(text).filter(Boolean),
      completenessTips: asArray(raw.completenessTips).map(text).filter(Boolean),
      savedForm,
      savedSelection,
      publishedAtText: raw.publishedAt ? formatDate(raw.publishedAt, true) : '',
      withdrawnAtText: raw.withdrawnAt ? formatDate(raw.withdrawnAt, true) : '',
      reviewedAtText: raw.reviewedAt ? formatDate(raw.reviewedAt, true) : ''
    }, derived));
    this.refreshDirty();
    this.syncPreviewGate();
    this.syncAgentScene();
  },

  // 自动生成的段落默认折叠并标注来源；只有店员标记核对后才写「已核对」。
  sectionView(section) {
    const generated = String(section.source || 'generated') === 'generated';
    const reviewed = !!section.reviewedAt;
    const body = text(section.body);
    return {
      key: section.key || section.sectionKey,
      title: section.title || '',
      body,
      generated,
      reviewed,
      reviewedByName: text(section.reviewedByName),
      reviewing: false,
      collapsed: generated,
      preview: body.length > 40 ? `${body.slice(0, 40)}…` : body,
      label: generated ? (reviewed ? '自动生成，已核对' : '自动生成 · 待核对') : '人工修改'
    };
  },

  toggleSectionCollapse(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.formSections[index]) return;
    this.setData({ [`formSections[${index}].collapsed`]: !this.data.formSections[index].collapsed });
  },

  // 标记核对只写留痕，不改内容、不影响已完成的检测；正文有未保存修改时先保存再标记。
  async markSectionReviewed(event) {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.formSections[index];
    if (!section || !section.generated || section.reviewed || section.reviewing) return;
    if (this.data.dirty) {
      wx.showToast({ title: '有未保存修改，请先保存后再标记核对', icon: 'none' });
      return;
    }
    this.setData({ [`formSections[${index}].reviewing`]: true });
    try {
      const response = await api.markCaseSectionReviewed(this.data.id, section.key);
      const raw = itemOf(response) || response;
      const saved = raw && asArray(raw.sections).find((entry) => (entry.key || entry.sectionKey) === section.key);
      this.setData({
        [`formSections[${index}].reviewed`]: true,
        [`formSections[${index}].reviewedByName`]: text(saved && saved.reviewedByName),
        [`formSections[${index}].label`]: '自动生成，已核对',
        [`formSections[${index}].reviewing`]: false
      });
      wx.showToast({ title: '已标记核对', icon: 'none' });
    } catch (error) {
      this.setData({ [`formSections[${index}].reviewing`]: false });
      this.showActionError(error, '标记核对未完成');
    }
  },

  deriveState(raw, extra) {
    const source = extra || {};
    const perm = source.perm || this.data.perm || {};
    const form = source.form || this.data.form;
    const formSections = source.formSections || this.data.formSections;
    const candidates = source.candidates || this.data.imageCandidates;
    const review = source.review === undefined ? this.data.reviewBatch : source.review;
    const version = Number(raw.contentVersion || 1);
    const published = raw.status === 'published';
    const canEdit = !!perm.casePublish && raw.editable !== false && !published;
    const summarySaveRequired = raw.summarySaveRequired === true;
    const qualityPassed = raw.qualityPassed !== false && (raw.qualityScore || 0) >= (raw.qualityThreshold || 70);
    const currentReview = review && Number(review.contentVersion || 0) === version ? review : null;
    const selected = candidates.filter((image) => !image.excluded);
    const results = currentReview && currentReview.results || {};
    const textResult = results.text;
    const imageResults = asArray(results.images);
    const textPassed = !!textResult && textResult.passed === true && textResult.complete === true
      && textResult.status === 'passed'
      && (!textResult.semanticStatus || textResult.semanticStatus === 'passed');
    const imagesPassed = imageResults.length === selected.length && selected.every((image) => {
      const result = imageResults.find((entry) => String(entry.imageId || '') === String(image.id)
        || (image.sourcePhotoId && entry.sourcePhotoId === image.sourcePhotoId));
      return !!result && result.passed === true && result.complete === true && result.status === 'passed';
    });
    const batchPassed = !!currentReview && currentReview.status === 'passed'
      && !!currentReview.completedAt && issuesOfBatch(currentReview).length === 0
      && (!currentReview.scope || currentReview.scope === 'all')
      && (!raw.latestReviewBatchId || !currentReview.id
        || currentReview.id === raw.latestReviewBatchId)
      && textPassed && imagesPassed
      // 图片版本只在图片本身或选区变化时递增；文字编辑会推进案例版本，
      // 不能要求未变化的图片版本等于最新文字版本。发布闸门也只拒绝更新于当前版本的图片。
      && selected.every((image) => image.contentVersion == null
        || Number(image.contentVersion) <= version);
    // 只有已读取且版本匹配的完整批次才能点亮发布；旧状态或读取失败均不能放行。
    const reviewPassed = !!currentReview && batchPassed;
    const missingCopy = selected.filter((image) => !image.hasPublicCopy);
    const certApproved = this.data.certificationApproved
      || (getApp().globalData.store && getApp().globalData.store.certificationStatus) === 'approved';
    const publishConfirmed = raw.publishConfirmed === true
      && Number(raw.confirmedContentVersion || 0) === version;
    const savedForm = source.savedForm !== undefined ? source.savedForm : this.data.savedForm;
    const savedSelection = source.savedSelection !== undefined
      ? source.savedSelection : this.data.savedSelection;
    const dirty = this.formSignature(form, formSections) !== savedForm
      || this.selectionSignature(candidates) !== savedSelection;
    const busy = this.data.saving || this.data.reviewing || this.data.publishing || this.data.withdrawing;
    let nextStep = '';
    if (!perm.casePublish) {
      nextStep = published ? '案例已公开，当前为只读查看。' : '当前角色仅可查看案例内部内容。';
    } else if (published) {
      nextStep = '当前为公开只读稿；如需修改，请先撤回。';
    } else if (summarySaveRequired) {
      nextStep = '旧草稿需先保存一次，更新全部项目、异常和费用汇总。';
    } else if (dirty) {
      nextStep = '有尚未保存的修改，请先保存，再重新检测。';
    } else if (!certApproved) {
      nextStep = '门店资质认证通过后才能公开；内部编辑和图片处理可继续。';
    } else if (missingCopy.length) {
      nextStep = `还有 ${missingCopy.length} 张入选图片未生成公开副本，请框选处理或排除。`;
    } else if (raw.reviewStatus === 'pending' || raw.reviewStatus === 'running') {
      nextStep = '图文检测进行中，请稍候刷新；未完成前不能公开。';
    } else if (!reviewPassed) {
      nextStep = '请检测当前版本的全部文字和入选图片；失败或不确定均不能公开。';
    } else if (!qualityPassed) {
      nextStep = `质量分需达到 ${raw.qualityThreshold || 70} 分，请补充真实施工信息。`;
    } else if (!publishConfirmed) {
      nextStep = '检测已通过。请打开当前版本公开预览，核对后确认公开。';
    } else {
      nextStep = '当前版本已确认，可以公开。';
    }
    const canWithdraw = published && !!perm.casePublish;
    let primaryText = '保存修改';
    let primaryAction = 'save';
    if (canWithdraw) {
      primaryText = '撤回公开';
      primaryAction = 'withdraw';
    } else if (!canEdit) {
      primaryText = '';
      primaryAction = '';
    } else if (summarySaveRequired) {
      primaryText = '保存并更新汇总';
    } else if (dirty) {
      primaryText = '保存修改';
    } else if (!reviewPassed) {
      primaryText = '检测文字与图片';
      primaryAction = 'review';
    } else {
      primaryText = publishConfirmed ? '核对预览并公开' : '预览并公开';
      primaryAction = 'preview';
    }
    const displayStatus = raw.displayStatus || raw.status;
    const effectiveReviewStatus = currentReview && currentReview.status || raw.reviewStatus;
    return {
      canEdit,
      canReview: canEdit && !summarySaveRequired && !busy,
      canPreview: !!perm.caseRead && !busy,
      canPublish: canEdit,
      summarySaveRequired,
      reviewPassed,
      qualityPassed,
      certificationApproved: certApproved,
      missingCopyCount: missingCopy.length,
      selectedImageCount: selected.length,
      publishConfirmed,
      previewConfirmed: publishConfirmed,
      nextStep,
      primaryText,
      primaryAction,
      busy,
      dirty,
      statusText: STATUS_LABELS[displayStatus] || (published ? '已公开' : '草稿'),
      statusClass: published || displayStatus === 'ready' ? 'pill--success'
        : displayStatus === 'review_failed' ? 'pill--danger'
          : displayStatus === 'reviewing' ? 'pill--primary' : 'pill--warning',
      reviewText: REVIEW_LABELS[effectiveReviewStatus] || raw.reviewStatusText || '待检测',
      qualityText: `${raw.qualityScore || 0}/${raw.qualityThreshold || 70}`,
      versionText: `v${version}`,
      publishSteps: this.publishSteps({
        dirty, summarySaveRequired, missingCopyCount: missingCopy.length,
        reviewPassed, publishConfirmed
      }, published)
    };
  },

  buildAgentScene() {
    const item = this.data.item || {};
    const summary = [
      item.id ? `案例 ID：${item.id}` : '',
      item.contentVersion ? `内容版本 v${item.contentVersion}` : '',
      `状态：${this.data.statusText || item.status || '草稿'}`,
      `图文检测：${this.data.reviewText || '待检测'}`,
      this.data.dirty ? '有未保存修改' : '',
      this.data.missingCopyCount ? `${this.data.missingCopyCount} 张入选图片未生成公开副本` : '',
      this.data.nextStep || ''
    ].filter(Boolean).join('；');
    return {
      node: 'case',
      focusItem: '',
      focusField: '',
      summary,
      ready: !!(item.id && item.orderId)
    };
  },

  syncAgentScene() {
    if (!this.data.item) return;
    const scene = this.buildAgentScene();
    const last = this.data.agentScene || {};
    if (last.summary === scene.summary && last.ready === scene.ready) return;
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
    return this.loadCase({ preserveForm: false, silent: true });
  },

  refreshDerived(patch) {
    if (!this.data.item) return;
    const derived = this.deriveState(this.data.item, {
      perm: patch && patch.perm,
      certificationApproved: patch && patch.certificationApproved
    });
    this.setData(derived);
    this.syncPreviewGate();
    this.syncAgentScene();
  },

  syncPreviewGate() {
    if (!this.data.previewVisible || !this.data.previewData || !this.data.item) return;
    const version = Number(this.data.item.contentVersion || 1);
    const sameVersion = Number(this.data.previewData.contentVersion || 0) === version
      && Number(this.data.previewVersion || 0) === version;
    const canPublish = sameVersion && this.data.canEdit && this.data.reviewPassed
      && this.data.qualityPassed && this.data.missingCopyCount === 0
      && this.data.certificationApproved && !this.data.dirty;
    const patch = { previewCanPublish: canPublish };
    if (!sameVersion) patch.previewError = '案例内容已更新，旧预览不能发布；请关闭后重新预览当前版本。';
    else if (!canPublish) patch.previewError = '当前版本尚未完成保存、全部检测或图片处理，不能确认公开。';
    this.setData(patch);
  },

  snapshotForm(form, sections) {
    return JSON.stringify({
      title: form.title,
      summary: form.summary,
      questionSlug: form.questionSlug,
      questionTitle: form.questionTitle,
      serviceName: form.serviceName,
      symptom: form.symptom,
      solution: form.solution,
      sections: (sections || []).map((section) => [section.key, section.title, section.body])
    });
  },

  formSignature(form, sections) {
    return this.snapshotForm(form, sections);
  },

  selectionSnapshot(candidates) {
    return JSON.stringify((candidates || []).map((image) => [
      image.sourcePhotoId, image.excluded, image.caption || '', image.sectionKey || 'repair'
    ]));
  },

  selectionSignature(candidates) {
    return this.selectionSnapshot(candidates);
  },

  refreshDirty() {
    if (!this.data.item) return;
    const dirty = this.formSignature(this.data.form, this.data.formSections) !== this.data.savedForm
      || this.selectionSignature(this.data.imageCandidates) !== this.data.savedSelection;
    this.setData({ dirty, imageDirty: this.selectionSignature(this.data.imageCandidates) !== this.data.savedSelection });
  },

  onFieldInput(event) {
    if (!this.data.canEdit) return;
    const field = event.currentTarget.dataset.field;
    if (!['title', 'summary', 'questionTitle', 'serviceName', 'symptom', 'solution'].includes(field)) return;
    this.setData({ [`form.${field}`]: event.detail.value, actionErrors: [] });
    this.refreshDirty();
    this.refreshDerived();
  },

  // ---------- 悬浮 AI 对话框：案例文案 ----------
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

  // 案例各段连同当前内容一起给模型：已有内容也要照实给，不一致由页面处理。
  buildAssistantContext() {
    const form = this.data.form || {};
    const sections = asArray(this.data.formSections);
    return {
      plate: (this.data.item && this.data.item.plate) || '',
      items: [
        { name: '标题', checklistKey: 'title', text: text(form.title) },
        { name: '一句话概述', checklistKey: 'summary', text: text(form.summary) },
        { name: '服务项目', checklistKey: 'serviceName', text: text(form.serviceName) },
        { name: '故障现象', checklistKey: 'symptom', text: text(form.symptom) },
        { name: '解决方案', checklistKey: 'solution', text: text(form.solution) }
      ].concat(sections.map((section) => ({
        name: section.title,
        checklistKey: `section.${section.key}`,
        text: text(section.body).slice(0, 500)
      }))),
      fields: CASE_FORM_FIELDS.map((key) => ({
        key,
        label: CASE_FIELD_LABELS[key],
        value: text(form[key]).slice(0, 2000)
      })).concat(sections.map((section) => ({
        key: `section.${section.key}`,
        label: section.title,
        value: text(section.body).slice(0, 2000)
      })))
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

  // 改案例文案之前先记原值：段落连生成标记与核对状态一起记，撤回才能回到原样。
  rememberCaseSection(undo, section) {
    rememberUndoField(undo, `section.${section.key}`, text(section.body));
    rememberUndoField(undo, `section.${section.key}.generated`, section.generated ? 'true' : 'false');
    rememberUndoField(undo, `section.${section.key}.reviewed`, section.reviewed ? 'true' : 'false');
    rememberUndoField(undo, `section.${section.key}.label`, text(section.label));
  },

  // 撤回最近一次应用：按应用前快照恢复标题概述与案例段落（含生成/核对标记）。
  async undoAssistantApply(messageId) {
    if (!this.data.canEdit) {
      return { done: false, reason: '当前角色不能修改案例，不能撤回' };
    }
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
    const sectionRestores = {};
    (undo.fields || []).forEach((entry) => {
      const path = String((entry && entry.path) || '');
      if (!path) return;
      const raw = String(entry.value == null ? '' : entry.value);
      if (path.indexOf('form.') === 0) {
        const key = path.slice('form.'.length);
        if (!CASE_FORM_FIELDS.includes(key)) return;
        patch[path] = raw;
        names.push(CASE_FIELD_LABELS[key]);
        return;
      }
      if (path.indexOf('section.') !== 0) return;
      const rest = path.slice('section.'.length);
      const dot = rest.indexOf('.');
      const key = dot >= 0 ? rest.slice(0, dot) : rest;
      const sub = dot >= 0 ? rest.slice(dot + 1) : '';
      if (!key) return;
      if (!sectionRestores[key]) sectionRestores[key] = { touched: false };
      if (sub === 'generated') sectionRestores[key].generated = raw === 'true';
      else if (sub === 'reviewed') sectionRestores[key].reviewed = raw === 'true';
      else if (sub === 'label') sectionRestores[key].label = raw;
      else {
        sectionRestores[key].body = raw;
        sectionRestores[key].touched = true;
      }
    });
    const sectionKeys = Object.keys(sectionRestores);
    if (sectionKeys.length) {
      let changed = false;
      const nextSections = asArray(this.data.formSections).map((section) => {
        const restore = sectionRestores[section.key];
        if (!restore) return section;
        changed = true;
        const body = restore.body === undefined ? text(section.body) : restore.body;
        const next = Object.assign({}, section, {
          body,
          preview: body.length > 40 ? `${body.slice(0, 40)}…` : body
        });
        if (restore.generated !== undefined) next.generated = restore.generated;
        if (restore.reviewed !== undefined) next.reviewed = restore.reviewed;
        if (restore.label !== undefined) next.label = restore.label;
        if (restore.touched) names.push(section.title || section.key);
        return next;
      });
      if (changed) patch.formSections = nextSections;
    }

    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, () => {
        this.refreshDirty();
        this.refreshDerived();
        resolve();
      }));
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关记录已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  onAssistantUndo(event) {
    if (!this.data.canEdit) {
      wx.showToast({ title: '当前角色不能修改案例', icon: 'none' });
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

  async onAssistantApply(event) {
    if (!this.data.canEdit) return;
    const orderId = (this.data.item && this.data.item.orderId) || '';
    if (!orderId) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    this.assistantOrderId = orderId;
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
          ? `已撤回上一次改动：${outcome.names.join('、') || '相关记录已恢复原样'}`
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
    api.assistantTrace(orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  async onAssistantResolve(event) {
    if (!this.data.canEdit) return;
    const orderId = (this.data.item && this.data.item.orderId) || this.assistantOrderId || '';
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
    if (orderId) {
      api.assistantTrace(orderId, {
        messageId: messageId || undefined,
        event: 'update',
        fields: [],
        items: [],
        custom: [],
        summary
      }).catch(() => {});
    }
  },

  // 采用新内容：写回标题、概述或对应案例段落；段落已不存在时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const key = String(conflict.field || '');
    const value = String(conflict.value || '').trim();
    if (!key || !value) return '这条内容已失效';
    const undo = this.assistantUndoOf(messageId || '');
    if (key.indexOf('section.') === 0) {
      const sectionKey = key.slice(8);
      const index = asArray(this.data.formSections).findIndex((section) => section.key === sectionKey);
      if (index < 0) return '案例段落已不存在';
      this.rememberCaseSection(undo, this.data.formSections[index]);
      this.setData({
        [`formSections[${index}].body`]: value,
        [`formSections[${index}].generated`]: false,
        [`formSections[${index}].reviewed`]: false,
        [`formSections[${index}].label`]: '人工修改',
        [`formSections[${index}].preview`]: value.length > 40 ? `${value.slice(0, 40)}…` : value
      }, () => {
        this.refreshDirty();
        this.refreshDerived();
      });
      return '';
    }
    if (!CASE_FORM_FIELDS.includes(key)) return '这条内容已失效';
    rememberUndoField(undo, `form.${key}`, text((this.data.form || {})[key]));
    this.setData({ [`form.${key}`]: value }, () => {
      this.refreshDirty();
      this.refreshDerived();
    });
    return '';
  },

  // 把对话框草稿落到案例页：各段文案空白直接填、不一致生成待选；改判与删除只动被点名项；照片不接。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const patch = {};
    const receipts = [];
    const sections = asArray(this.data.formSections);
    const sectionIndexOfKey = (sectionKey) => sections.findIndex((section) => section.key === sectionKey);

    (result.fields || []).forEach((draft) => {
      const key = String(draft.key || '');
      if (key.indexOf('section.') === 0) {
        const sectionKey = key.slice(8);
        const index = sectionIndexOfKey(sectionKey);
        if (index < 0) {
          applier.addReview(`${draft.label || sectionKey}（案例里没有这一段，未填入）`);
          return;
        }
        const section = sections[index];
        applier.field({
          label: section.title,
          key,
          value: draft.value,
          current: text(section.body),
          originIndex: draft.sourceIndex,
          write: (next) => {
            this.rememberCaseSection(undo, section);
            patch[`formSections[${index}].body`] = next;
            // 改过的段落按人工内容处理：不再是自动生成，也不保留已核对标记。
            patch[`formSections[${index}].generated`] = false;
            patch[`formSections[${index}].reviewed`] = false;
            patch[`formSections[${index}].label`] = '人工修改';
            patch[`formSections[${index}].preview`] = next.length > 40 ? `${next.slice(0, 40)}…` : next;
          }
        });
        return;
      }
      if (!CASE_FORM_FIELDS.includes(key)) return;
      applier.field({
        label: CASE_FIELD_LABELS[key],
        key,
        value: draft.value,
        current: text((this.data.form || {})[key]),
        originIndex: draft.sourceIndex,
        write: (next) => {
          rememberUndoField(undo, `form.${key}`, text((this.data.form || {})[key]));
          patch[`form.${key}`] = next;
        }
      });
    });

    // 改判：只动被点名的那一处文案，其余保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const key = String(fix.key || fix.field || '');
      const value = String(fix.value == null ? '' : fix.value).trim();
      if (key.indexOf('section.') === 0) {
        const index = sectionIndexOfKey(key.slice(8));
        if (index < 0) {
          applier.addSkipped(`${fix.label || key}（案例里没有这一段，未改判）`);
          return;
        }
        const section = sections[index];
        const current = text(section.body);
        if (!value || value === current) {
          applier.addSkipped(`${section.title || section.key}（与页面记录一致，未改动）`);
          return;
        }
        this.rememberCaseSection(undo, section);
        patch[`formSections[${index}].body`] = value;
        patch[`formSections[${index}].generated`] = false;
        patch[`formSections[${index}].reviewed`] = false;
        patch[`formSections[${index}].label`] = '人工修改';
        patch[`formSections[${index}].preview`] = value.length > 40 ? `${value.slice(0, 40)}…` : value;
        receipts.push(correctionReceipt(
          'correct',
          section.title || section.key,
          current ? `原来是「${current}」` : '原来未填',
          `现在是「${value}」`,
          fix.reason
        ));
        return;
      }
      if (!CASE_FORM_FIELDS.includes(key)) {
        applier.addSkipped(`${fix.label || key || '字段'}（案例页没有这个字段，未改判）`);
        return;
      }
      const current = text((this.data.form || {})[key]);
      if (!value || value === current) {
        applier.addSkipped(`${CASE_FIELD_LABELS[key]}（与页面记录一致，未改动）`);
        return;
      }
      rememberUndoField(undo, `form.${key}`, current);
      patch[`form.${key}`] = value;
      receipts.push(correctionReceipt(
        'correct',
        CASE_FIELD_LABELS[key],
        current ? `原来是「${current}」` : '原来未填',
        `现在是「${value}」`,
        fix.reason
      ));
    });

    // 删除：清空被点名的那一处文案；段落清空后按人工修改处理。
    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const key = String(entry.key || entry.field || '');
      if (key.indexOf('section.') === 0) {
        const index = sectionIndexOfKey(key.slice(8));
        if (index < 0) {
          applier.addSkipped(`${entry.label || key}（案例里没有这一段）`);
          return;
        }
        const section = sections[index];
        const current = text(section.body);
        if (!current.trim()) {
          applier.addSkipped(`${section.title || section.key}（页面本来就没有内容）`);
          return;
        }
        this.rememberCaseSection(undo, section);
        patch[`formSections[${index}].body`] = '';
        patch[`formSections[${index}].generated`] = false;
        patch[`formSections[${index}].reviewed`] = false;
        patch[`formSections[${index}].label`] = '人工修改';
        patch[`formSections[${index}].preview`] = '';
        receipts.push(correctionReceipt(
          'remove',
          section.title || section.key,
          `原来是「${current}」`,
          '已清空',
          entry.reason
        ));
        return;
      }
      if (!CASE_FORM_FIELDS.includes(key)) {
        applier.addSkipped(`${entry.label || key || '字段'}（案例页没有这个字段）`);
        return;
      }
      const current = text((this.data.form || {})[key]);
      if (!current.trim()) {
        applier.addSkipped(`${CASE_FIELD_LABELS[key]}（页面本来就没有内容）`);
        return;
      }
      rememberUndoField(undo, `form.${key}`, current);
      patch[`form.${key}`] = '';
      receipts.push(correctionReceipt('remove', CASE_FIELD_LABELS[key], `原来是「${current}」`, '已清空', entry.reason));
    });

    // 案例图片由工单证据生成，对话框照片没有落点，要在对话里说清楚。
    if ((photos || []).length) {
      applier.addSkipped('案例图片由工单证据生成，本次照片未接入案例');
    }
    (result.custom || []).forEach((entry) => {
      applier.addReview(`${entry.name}${entry.note ? `（${entry.note}）` : ''}（清单外发现，需另行确认）`);
    });
    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    const counts = { fields: outcome.fields.length, items: outcome.items.length, custom: outcome.custom.length, photos: (photos || []).length };
    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, () => {
        this.refreshDirty();
        this.refreshDerived();
        resolve();
      }));
    }
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能送审。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能送审 ----------
  // 缺口口径与案例页「保存并检测」一致：能否改、文案是否齐全、检测是否在跑。
  assistantGaps() {
    const gaps = [];
    const item = this.data.item || {};
    if (item.status === 'published') {
      gaps.push({ blocking: true, text: '案例已公开：公开稿只读，需撤回后才能再送审' });
      return gaps;
    }
    if (!this.data.canEdit) {
      gaps.push({ blocking: true, text: '当前角色不能修改案例，无法送审' });
      return gaps;
    }
    if (item.summarySaveRequired) {
      gaps.push({ blocking: true, text: '旧草稿的汇总还没更新，需先保存一次' });
    }
    if (this.data.reviewing) {
      gaps.push({ blocking: true, text: '图文检测进行中：等结果回来再继续' });
    }
    const form = this.data.form || {};
    const missing = [];
    [
      ['title', '标题'],
      ['summary', '一句话概述'],
      ['serviceName', '服务项目'],
      ['symptom', '故障现象'],
      ['solution', '解决方案']
    ].forEach(([key, label]) => {
      if (!text(form[key])) missing.push(label);
    });
    if (missing.length) {
      gaps.push({ blocking: true, text: `${missing.join('、')}还没内容：送审前要补齐` });
    }
    const sections = asArray(this.data.formSections);
    const names = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ' 等' : '');
    const emptySections = sections.filter((section) => !text(section.body)).map((section) => section.title || section.key);
    if (emptySections.length) {
      gaps.push({ blocking: true, text: `案例段落没内容 ${emptySections.length} 段（${names(emptySections)}）` });
    }
    // 自动生成的段落要不要留「已核对」由店员决定，只提醒不挡送审。
    const unreviewed = sections.filter((section) => section.generated && !section.reviewed)
      .map((section) => section.title || section.key);
    if (unreviewed.length) {
      gaps.push({
        blocking: false,
        text: `自动生成段落还没标核对 ${unreviewed.length} 段（${names(unreviewed)}），建议核对后再送审`
      });
    }
    if (this.data.missingCopyCount) {
      gaps.push({ blocking: false, text: `还有 ${this.data.missingCopyCount} 张入选图片没生成公开副本，公开前需处理` });
    }
    if (this.data.dirty) {
      gaps.push({ blocking: false, text: '有未保存的修改：送审会先保存再检测' });
    }
    return gaps;
  },

  // 进度说明与送审的按钮状态：文案齐全时主动提醒保存并送审。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const published = (this.data.item || {}).status === 'published';
    const settled = published || this.data.reviewPassed;
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 处文案`);
    if (done.items) doneParts.push(`更新 ${done.items} 段文案`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    if (published) parts.push('案例已公开');
    else if (this.data.reviewing) parts.push('已送审，图文检测进行中，等结果回来再继续');
    else if (this.data.reviewPassed) parts.push('图文检测已通过，可以预览并公开');
    else if (blocking.length) parts.push(`还不能送审：${blocking.map((gap) => gap.text).join('；')}`);
    else parts.push('案例文案已齐全，可以保存并送审');
    let advance;
    if (published || this.data.reviewPassed || this.data.reviewing) {
      advance = {
        status: 'done',
        choices: [],
        hint: published
          ? '案例已公开'
          : (this.data.reviewPassed ? '图文检测已通过，可以预览并公开' : '已送审，检测进行中，等结果回来再继续')
      };
    } else {
      advance = {
        status: blocking.length ? 'blocked' : 'ready',
        choices: blocking.length ? ['continue'] : ['next'],
        nextLabel: '保存并送审',
        hint: blocking.length
          ? '案例还没满足送审条件：补齐上面列出的缺口后再送审'
          : '案例文案已齐全，可以保存并送审'
      };
    }
    return { text: parts.join('。').slice(0, 400), gaps, blocking, advance };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求进入下一步：先按本页校验盘点，再交由页面原有的保存与送审执行。
  async onAssistantAdvance(event) {
    if (!this.data.canEdit) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续补齐案例：补齐上面列出的缺口后再送审', icon: 'none' });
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
            hint: '案例还没满足送审条件：补齐上面列出的缺口后再送审'
          }
        });
        return;
      }
      // 保存与送审仍走页面原有的「检测文字与图片」：保存、检测与留痕都不变。
      await this.startReview();
      const errors = asArray(this.data.actionErrors).filter(Boolean);
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: errors.length
          ? { status: 'blocked', choices: ['continue'], hint: `送审没通过：${text(errors[0])}` }
          : { status: 'done', choices: [], hint: '已保存并送审，等图文检测结果' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
  pushAssistantApplied(messageId, patch, event) {
    const orderId = (this.data.item && this.data.item.orderId) || this.assistantOrderId || '';
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    if (orderId) {
      api.assistantTrace(orderId, {
        messageId: messageId || undefined,
        event: event || 'update',
        fields: [],
        items: [],
        custom: [],
        summary
      }).catch(() => {});
    }
    return summary;
  },

  onQuestionChange(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.detail.value);
    const option = this.data.questionOptions[index];
    if (!option) return;
    this.setData({
      questionIndex: index,
      'form.questionSlug': option.slug,
      'form.questionTitle': option.slug ? option.title : '',
      actionErrors: []
    });
    this.refreshDirty();
    this.refreshDerived();
  },

  onImageCaptionInput(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.imageCandidates[index]) return;
    this.setData({ [`imageCandidates[${index}].caption`]: event.detail.value, actionErrors: [] });
    this.refreshDirty();
    this.refreshDerived();
  },

  onImageSectionChange(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    const keys = ['finding', 'repair', 'delivery'];
    const sectionKey = keys[Number(event.detail.value)];
    if (!Number.isInteger(index) || !this.data.imageCandidates[index] || !sectionKey) return;
    this.setData({ [`imageCandidates[${index}].sectionKey`]: sectionKey, actionErrors: [] });
    this.refreshDirty();
    this.refreshDerived();
  },

  onSectionInput(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || !this.data.formSections[index]) return;
    this.setData({ [`formSections[${index}].body`]: event.detail.value, actionErrors: [] });
    this.refreshDirty();
    this.refreshDerived();
  },

  buildUpdatePayload() {
    return {
      expectedVersion: Number(this.data.item.contentVersion || 1),
      title: this.data.form.title,
      summary: this.data.form.summary,
      questionSlug: this.data.form.questionSlug,
      questionTitle: this.data.form.questionTitle,
      serviceName: this.data.form.serviceName,
      symptom: this.data.form.symptom,
      solution: this.data.form.solution,
      sections: this.data.formSections.map((section) => ({
        key: section.key,
        title: section.title,
        body: section.body
      })),
      images: this.data.imageCandidates
        .filter((image) => image.sourcePhotoId && (image.id || image.selected || image.touched))
        .map((image, index) => ({
          sourcePhotoId: image.sourcePhotoId,
          excluded: image.excluded,
          caption: image.caption || '',
          sectionKey: image.sectionKey || 'repair',
          sortOrder: image.id ? Math.min(999, Number(image.sortOrder) || 0) : index
        }))
    };
  },

  async saveCase(options) {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return null;
    if (!this.data.canEdit && !(options && options.force)) return null;
    if (this.data.saving) return null;
    const payload = this.buildUpdatePayload();
    this.setData({ saving: true, actionErrors: [], errorTitle: '' });
    try {
      const response = await api.updateCase(this.data.id, payload);
      const raw = response && response.item ? response.item : response;
      this.applyItem(raw, { review: null });
      wx.showToast({ title: '已保存，需重新检测', icon: 'none' });
      return raw;
    } catch (error) {
      if (error.statusCode === 409 && error.code === 'CASE_VERSION_CONFLICT') {
        await this.loadCase({ preserveForm: true, silent: true }).catch(() => null);
      }
      this.showActionError(error, '保存未完成，输入已保留');
      return null;
    } finally {
      this.setData({ saving: false });
    }
  },

  async save() {
    return this.saveCase();
  },

  async onPrimaryAction() {
    const action = this.data.primaryAction;
    if (action === 'save') {
      const saved = await this.saveCase();
      if (saved) this.refreshDerived();
      return;
    }
    if (action === 'review') return this.startReview();
    if (action === 'preview') return this.openPreview({ forPublish: true });
    if (action === 'withdraw') return this.withdraw();
    return null;
  },

  imageTargetLabels(candidates) {
    const labels = {};
    asArray(candidates || this.data.imageCandidates).forEach((image, index) => {
      const label = `图片 ${index + 1}`;
      if (image.id) labels[image.id] = label;
      if (image.sourcePhotoId) labels[image.sourcePhotoId] = label;
    });
    return labels;
  },

  issueTarget(issue, imageLabels) {
    const imageRef = issue.imageId || issue.sourcePhotoId;
    if (issue.type === 'image' || imageRef) {
      return imageLabels[issue.imageId] || imageLabels[issue.sourcePhotoId] || '公开图片';
    }
    return issue.field || issue.fieldKey || '';
  },

  errorMessages(error) {
    const data = error && error.data && typeof error.data === 'object' ? error.data : {};
    const batch = data.batch || data.latestBatch || (data.review && data.review.batch) || batchOf(data);
    const entries = asArray(data.items).length ? data.items
      : asArray(data.issues).length ? data.issues
        : asArray(data.reviewItems).length ? data.reviewItems
          : issuesOfBatch(batch);
    const imageLabels = this.imageTargetLabels();
    const messages = entries.map((entry) => {
      if (!entry) return '';
      if (typeof entry === 'string') return entry;
      const target = this.issueTarget(entry, imageLabels);
      const reason = entry.reason || entry.message || entry.suggestion || entry.errorMessage || '';
      if (!reason) return '';
      return target && !String(reason).includes(String(target)) ? `${target}：${reason}` : text(reason);
    });
    asArray(data.reasons).forEach((reason) => {
      if (typeof reason === 'string') messages.push(reason);
      else if (reason && typeof reason === 'object') {
        messages.push(reason.reason || reason.message || reason.reasonText || '');
      }
    });
    if (data.summarySaveRequired) messages.push('请先保存案例汇总，再继续操作');
    if (!messages.length && error && error.message) messages.push(error.message);
    return unique(messages.map(text).filter(Boolean)).slice(0, 30);
  },

  showActionError(error, title) {
    const actionErrors = this.errorMessages(error);
    this.setData({ actionErrors, errorTitle: title || '操作未完成' });
    if (wx.pageScrollTo) {
      wx.pageScrollTo({ selector: '#case-action-errors', duration: 180, fail: () => {} });
    }
  },

  reviewIssueViews(review, raw, candidates) {
    const imageLabels = this.imageTargetLabels(candidates || this.data.imageCandidates);
    const issues = issuesOfBatch(review).map((issue) => {
      if (typeof issue === 'string') return { target: '', reason: issue, suggestion: '' };
      const imageRef = issue.imageId || issue.sourcePhotoId;
      const target = issue.type === 'image' || imageRef
        ? this.issueTarget(issue, imageLabels)
        : issue.field || issue.fieldKey || '公开内容';
      return {
        target: text(target),
        reason: text(issue.reason || issue.message || issue.errorMessage || '检测未完成'),
        suggestion: text(issue.suggestion || '')
      };
    });
    if (!issues.length && raw && raw.reviewStatus === 'failed') {
      asArray(raw.privacyBlockReasons).forEach((reason) => {
        issues.push({ target: '', reason: text(reason), suggestion: '' });
      });
    }
    return issues;
  },

  async startReview() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (this.data.dirty || this.data.item.summarySaveRequired) {
      const saved = await this.saveCase();
      if (!saved) return;
    }
    if (this.data.reviewing) return;
    const version = Number(this.data.item.contentVersion || 1);
    this.setData({ reviewing: true, actionErrors: [], errorTitle: '', reviewIssues: [] });
    this.refreshDerived();
    try {
      const response = await api.reviewCase(this.data.id, version);
      const raw = itemOf(response);
      if (raw) this.applyItem(raw, { preserveForm: true });
      const batch = batchOf(response);
      const status = (batch && batch.status) || response.outcome || response.status
        || (raw && raw.reviewStatus) || '';
      if (['pending', 'running', 'queued', 'processing', 'accepted', 'started'].includes(status)) {
        this._reviewAttempts = 0;
        this.scheduleReviewPoll(1200);
        wx.showToast({ title: '检测已开始，请稍候', icon: 'none' });
      } else {
        await this.refresh();
        if (batch) {
          this.setData({
            reviewBatch: batch,
            reviewIssues: this.reviewIssueViews(batch, this.data.item, this.data.imageCandidates)
          });
          this.refreshDerived();
        }
        if (batch && batch.status !== 'passed') {
          this.setData({
            actionErrors: this.errorMessages({ data: batch }),
            errorTitle: '检测尚未通过'
          });
        }
      }
    } catch (error) {
      this.showActionError(error, '检测未完成，输入与图片选择已保留');
    } finally {
      this.setData({ reviewing: false });
      this.refreshDerived();
    }
  },

  scheduleReviewPoll(delay) {
    this.clearReviewTimer();
    this._reviewTimer = setTimeout(() => this.pollReview(), delay || 1500);
  },

  async pollReview() {
    this.clearReviewTimer();
    this._reviewAttempts += 1;
    try {
      const response = await api.getLatestCaseReview(this.data.id);
      const batch = batchOf(response) || response;
      const status = batch && batch.status;
      if (['pending', 'running', 'queued', 'processing', 'accepted', 'started'].includes(status)) {
        if (this._reviewAttempts < 40) {
          this.scheduleReviewPoll(1500);
          return;
        }
        this.setData({
          actionErrors: ['检测仍在进行，请稍后点击刷新；未通过前不能公开'],
          errorTitle: '请稍候'
        });
      } else {
        await this.refresh();
        if (batch) {
          this.setData({
            reviewBatch: batch,
            reviewIssues: this.reviewIssueViews(batch, this.data.item, this.data.imageCandidates)
          });
          this.refreshDerived();
        }
      }
    } catch (error) {
      this.showActionError(error, '检测状态读取失败，请稍后刷新');
    }
  },

  async refreshReview() {
    if (!this.data.item) return;
    try {
      const review = await this.fetchLatestReview(this.data.item);
      this.setData({
        reviewBatch: review,
        reviewIssues: this.reviewIssueViews(review, this.data.item, this.data.imageCandidates)
      });
      this.refreshDerived();
      wx.showToast({ title: '已刷新检测结果', icon: 'none' });
    } catch (error) {
      this.showActionError(error, '检测结果读取失败');
    }
  },

  toggleEvidence() {
    this.setData({ showEvidence: !this.data.showEvidence });
  },

  previewEvidence(event) {
    const url = event.currentTarget.dataset.url;
    const groups = this.data.item && this.data.item.evidenceGroups || [];
    const urls = groups.reduce((result, group) => result.concat(asArray(group.photos).map((photo) => photo.previewUrl || photo.url)), []);
    if (url && urls.length) wx.previewImage({ current: url, urls });
  },

  previewCandidateImage(event) {
    const source = event.currentTarget.dataset.source;
    const id = event.currentTarget.dataset.id;
    const image = this.data.imageCandidates.find((entry) => entry.sourcePhotoId === source || entry.id === id);
    if (image && image.hasPublicCopy && !image.excluded) {
      return this.previewPublicImage({ currentTarget: { dataset: { id: image.id } } });
    }
    return this.previewOriginal(event);
  },

  previewOriginal(event) {
    const source = event.currentTarget.dataset.source;
    const image = this.data.imageCandidates.find((entry) => entry.sourcePhotoId === source || entry.id === source);
    const url = image && (image.originalPreviewUrl || image.url);
    if (!url) {
      wx.showToast({ title: '原图地址暂不可用', icon: 'none' });
      return;
    }
    const urls = this.data.imageCandidates.map((entry) => entry.originalPreviewUrl).filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  previewPublicImage(event) {
    const id = event.currentTarget.dataset.id;
    const candidateUrls = this.data.imageCandidates.filter((image) => !image.excluded && image.hasPublicCopy)
      .map((image) => image.publicPreviewUrl || image.publicUrl).filter(Boolean);
    const previewUrls = this.data.previewVisible && this.data.previewData
      ? asArray(this.data.previewData.images).map((image) => image.url).filter(Boolean) : [];
    const urls = unique(candidateUrls.concat(previewUrls));
    const current = this.data.imageCandidates.find((image) => image.id === id);
    const url = event.currentTarget.dataset.url
      || (current && (current.publicPreviewUrl || current.publicUrl));
    if (url) wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  },

  toggleImage(event) {
    if (!this.data.canEdit) return;
    const id = event.currentTarget.dataset.id;
    const source = event.currentTarget.dataset.source;
    const index = this.data.imageCandidates.findIndex((image) => image.id === id || image.sourcePhotoId === source);
    if (index < 0) return;
    const image = this.data.imageCandidates[index];
    const excluded = !image.excluded;
    const hasPublicCopy = image.hasPublicCopy;
    this.setData({
      [`imageCandidates[${index}].excluded`]: excluded,
      [`imageCandidates[${index}].selected`]: !excluded,
      [`imageCandidates[${index}].selectionText`]: excluded
        ? '已排除，不公开' : hasPublicCopy ? '已选 · 可公开副本' : '已选 · 待处理',
      [`imageCandidates[${index}].imageStepText`]: excluded
        ? '已从本版公开稿排除'
        : hasPublicCopy ? '公开副本已生成，可预览或重新遮挡' : '需生成安全副本；无敏感信息也可直接确认',
      [`imageCandidates[${index}].touched`]: true,
      actionErrors: []
    });
    this.refreshDirty();
    this.refreshDerived();
  },

  async openMask(event) {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (!this.data.canEdit) return;
    const source = event.currentTarget.dataset.source;
    let imageIndex = this.data.imageCandidates.findIndex((entry) => entry.sourcePhotoId === source || entry.id === source);
    if (imageIndex < 0) return;
    let image = this.data.imageCandidates[imageIndex];
    if (image.excluded) {
      this.setData({
        [`imageCandidates[${imageIndex}].excluded`]: false,
        [`imageCandidates[${imageIndex}].selected`]: true,
        [`imageCandidates[${imageIndex}].touched`]: true,
        [`imageCandidates[${imageIndex}].selectionText`]: image.hasPublicCopy
          ? '已选 · 公开副本' : '已选 · 待生成副本'
      });
      this.refreshDirty();
      this.refreshDerived();
    }
    if (this.data.dirty || !image.id) {
      const saved = await this.saveCase();
      if (!saved) return;
    }
    imageIndex = this.data.imageCandidates.findIndex((entry) => entry.sourcePhotoId === source);
    image = this.data.imageCandidates[imageIndex];
    if (!image || !image.id) {
      wx.showToast({ title: '请先保存该图片选择', icon: 'none' });
      return;
    }
    const regions = asArray(image.maskRegions).map((region) => ({
      x: Number(region.x), y: Number(region.y),
      width: Number(region.width), height: Number(region.height),
      type: region.type || 'solid', color: region.color || '#20242b'
    })).filter((region) => [region.x, region.y, region.width, region.height].every(Number.isFinite));
    const pending = this.data.imageCandidates.filter((entry) => !entry.excluded && !entry.hasPublicCopy);
    const position = pending.findIndex((entry) => entry.sourcePhotoId === image.sourcePhotoId);
    this._maskRect = null;
    this._maskStart = null;
    this.setData({
      maskVisible: true,
      maskImage: image,
      maskRegions: regions,
      maskRegionStyles: regions.map((region) => this.regionStyle(region)),
      maskDraft: null,
      maskDraftStyle: '',
      maskError: '',
      maskAutoDetecting: false,
      maskAutoHint: '',
      maskPendingText: pending.length > 1 && position >= 0 ? `第 ${position + 1} 张 / 共 ${pending.length} 张` : ''
    });
    // 还没有打码区域时自动识别车牌位置，免去手动框选；识别结果只是候选，需店员核对后保存。
    if (!regions.length && image.id) this.autoDetectMaskRegions(image.id);
  },

  async autoDetectMaskRegions(imageId) {
    if (!imageId || this.data.maskAutoDetecting) return;
    const token = (this._maskAutoToken || 0) + 1;
    this._maskAutoToken = token;
    this.setData({ maskAutoDetecting: true, maskAutoHint: '' });
    try {
      const result = await api.detectCaseImagePlates(this.data.id, imageId, {});
      if (this._maskAutoToken !== token || !this.data.maskVisible) return;
      const detected = result && result.detected && Array.isArray(result.regions) ? result.regions : [];
      const patch = {
        maskAutoDetecting: false,
        maskAutoHint: text(result && result.notice) || (detected.length
          ? '已自动识别车牌位置，请核对后保存；可调整或撤销'
          : '未识别到车牌，请手动框选需要遮挡的位置')
      };
      // 店员已经手动框选时不覆盖。
      if (detected.length && !this.data.maskRegions.length) {
        const regions = detected.map((region) => ({
          x: Number(region.x),
          y: Number(region.y),
          width: Number(region.width),
          height: Number(region.height),
          type: region.type || 'solid',
          color: region.color || '#20242b'
        })).filter((region) => [region.x, region.y, region.width, region.height].every(Number.isFinite));
        patch.maskRegions = regions;
        patch.maskRegionStyles = regions.map((region) => this.regionStyle(region));
      }
      this.setData(patch);
    } catch (error) {
      if (this._maskAutoToken !== token) return;
      this.setData({ maskAutoDetecting: false, maskAutoHint: '自动识别不可用，请手动框选' });
    }
  },

  closeMask() {
    if (this.data.maskSaving) return;
    this._maskAutoToken = (this._maskAutoToken || 0) + 1;
    this.setData({ maskVisible: false, maskImage: null, maskDraft: null, maskAutoDetecting: false, maskAutoHint: '' });
  },

  noop() {},

  onMaskImageLoad() {
    wx.nextTick(() => this.measureMaskImage());
  },

  measureMaskImage(callback) {
    wx.createSelectorQuery().in(this).select('#mask-image').boundingClientRect((rect) => {
      if (rect && rect.width && rect.height) this._maskRect = rect;
      else this._maskRect = null;
      if (typeof callback === 'function') callback(rect);
    }).exec();
  },

  pointFromTouch(touch) {
    if (!touch || !this._maskRect) return null;
    const rect = this._maskRect;
    const x = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (touch.clientY - rect.top) / rect.height));
    return { x, y };
  },

  onMaskTouchStart(event) {
    if (this.data.maskSaving) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    const touchStart = { clientX: touch.clientX, clientY: touch.clientY };
    const token = (this._maskTouchToken || 0) + 1;
    this._maskTouchToken = token;
    this._maskStart = null;
    this._maskRect = null;
    // 弹窗滚动、图片加载和页面回弹都会改变视口坐标；必须以本次落指时的位置为准。
    this.measureMaskImage((rect) => {
      if (this._maskTouchToken !== token || !this.data.maskVisible) return;
      if (!rect || !rect.width || !rect.height) return;
      const point = this.pointFromTouch(touchStart);
      if (!point) return;
      this._maskStart = point;
      this.setData({ maskDraft: { x: point.x, y: point.y, width: 0, height: 0 }, maskDraftStyle: '' });
    });
  },

  onMaskTouchMove(event) {
    const touch = event.touches && event.touches[0];
    if (!this._maskStart || !touch) return;
    const point = this.pointFromTouch(touch);
    if (!point) return;
    const start = this._maskStart;
    const region = {
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y)
    };
    this.setData({ maskDraft: region, maskDraftStyle: this.regionStyle(region, true) });
  },

  onMaskTouchEnd() {
    this._maskTouchToken = (this._maskTouchToken || 0) + 1;
    const draft = this.data.maskDraft;
    this._maskStart = null;
    if (!draft || draft.width < 0.015 || draft.height < 0.015) {
      this.setData({ maskDraft: null, maskDraftStyle: '' });
      return;
    }
    if (this.data.maskRegions.length >= 20) {
      this.setData({ maskError: '单张图片最多设置 20 个区域，请先撤销或保存' });
      return;
    }
    const region = {
      x: Number(draft.x.toFixed(6)),
      y: Number(draft.y.toFixed(6)),
      width: Number(draft.width.toFixed(6)),
      height: Number(draft.height.toFixed(6)),
      type: 'solid',
      color: '#20242b'
    };
    const duplicate = this.data.maskRegions.some((entry) => JSON.stringify(entry) === JSON.stringify(region));
    const regions = duplicate ? this.data.maskRegions : this.data.maskRegions.concat(region);
    this.setData({
      maskRegions: regions,
      maskRegionStyles: regions.map((entry) => this.regionStyle(entry)),
      maskDraft: null,
      maskDraftStyle: '',
      maskError: ''
    });
  },

  regionStyle(region, draft) {
    if (!region) return '';
    const left = region.x * 100;
    const top = region.y * 100;
    const width = region.width * 100;
    const height = region.height * 100;
    return `left:${left}%;top:${top}%;width:${width}%;height:${height}%;`
      + (draft ? 'border-style:dashed;background:rgba(181,68,42,.18);' : '');
  },

  undoMaskRegion() {
    const regions = this.data.maskRegions.slice(0, -1);
    this.setData({
      maskRegions: regions,
      maskRegionStyles: regions.map((region) => this.regionStyle(region)),
      maskError: ''
    });
  },

  clearMaskRegions() {
    this.setData({ maskRegions: [], maskRegionStyles: [], maskDraft: null, maskDraftStyle: '', maskError: '' });
  },

  async saveMaskRegions() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    const image = this.data.maskImage;
    if (!image || this.data.maskSaving) return;
    const version = Number(this.data.item.contentVersion || 1);
    this.setData({ maskSaving: true, maskError: '' });
    let saved = false;
    try {
      const response = await api.maskCaseImage(this.data.id, image.id, {
        expectedVersion: version,
        regions: this.data.maskRegions
      });
      if (response && response.item) this.applyItem(response.item, { preserveForm: true, review: null });
      else await this.loadCase({ preserveForm: true, silent: true });
      saved = true;
    } catch (error) {
      const messages = this.errorMessages(error);
      this.setData({ maskError: messages.join('；') || '保存失败，请重试' });
    } finally {
      this.setData({ maskSaving: false });
    }
    if (!saved) return;
    // 连续处理：还有入选图片没生成公开副本时直接打开下一张，省去逐张返回列表再点开。
    const next = this.data.imageCandidates.find((entry) => !entry.excluded && !entry.hasPublicCopy && entry.id);
    if (next) {
      this.openMask({ currentTarget: { dataset: { source: next.sourcePhotoId } } });
      return;
    }
    this.setData({ maskVisible: false, maskImage: null });
    wx.showToast({ title: '公开副本已生成', icon: 'success' });
  },

  publishSteps(derived, isPublished) {
    const state = derived || {};
    const published = isPublished === undefined
      ? !!(this.data.item && this.data.item.status === 'published') : !!isPublished;
    const steps = [
      { key: 'save', label: '保存内容与图片', done: !state.dirty && !state.summarySaveRequired },
      { key: 'copy', label: '生成安全公开图片', done: state.missingCopyCount === 0 },
      { key: 'review', label: '完成图文检测', done: !!state.reviewPassed },
      { key: 'confirm', label: '预览并确认公开', done: !!state.publishConfirmed }
    ];
    const activeIndex = published ? steps.length : steps.findIndex((step) => !step.done);
    return steps.map((step, index) => ({
      ...step,
      current: !published && index === activeIndex,
      stateText: step.done ? '已完成' : (!published && index === activeIndex ? '当前' : '待完成')
    }));
  },

  normalizePreview(response, expectedVersion) {
    let preview = response && response.preview ? response.preview : response;
    if (preview && preview.item) preview = preview.item;
    if (preview && preview.case) preview = preview.case;
    if (!preview || typeof preview !== 'object') return null;
    const version = Number(preview.contentVersion || (response && response.contentVersion)
      || expectedVersion || this.data.item.contentVersion || 1);
    const amounts = preview.amountSummary || preview.amounts || {};
    const total = amounts.totalCents != null ? amounts.totalCents
      : (preview.price != null ? preview.price : this.data.item.price);
    const images = asArray(preview.images).map((image) => ({
      id: image.id || image.imageId || '',
      url: absoluteMediaUrl(image.publicPreviewUrl || image.publicUrl || image.url || ''),
      caption: text(image.caption),
      sectionKey: image.sectionKey || 'repair',
      sortOrder: image.sortOrder || 0
    })).filter((image) => image.url);
    const sections = asArray(preview.sections)
      .filter((section) => PUBLIC_SECTION_KEYS.includes(section.key || section.sectionKey))
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
      .map((section) => ({
        key: section.key || section.sectionKey,
        title: section.title,
        body: section.body
      }));
    return {
      contentVersion: version,
      title: preview.title || '',
      summary: preview.summary || '',
      questionTitle: preview.questionTitle || '',
      serviceName: preview.serviceName || '',
      vehicle: preview.vehicle || this.data.item.vehicle || '',
      mileageText: preview.mileageKm ? `约 ${Math.round(preview.mileageKm / 1000)} 千公里` : '',
      symptom: preview.symptom || '',
      solution: preview.solution || '',
      priceNote: preview.priceNote || amounts.priceNote || '',
      totalText: formatMoney(total),
      agreedItemCount: amounts.agreedItemCount || 0,
      sections,
      images,
      storeName: preview.store && (preview.store.publicName || preview.store.name) || '',
      storeCity: preview.store && preview.store.city || '',
      faqs: asArray(preview.faq).map((faq, index) => ({
        key: `faq_${index}`,
        question: text(faq.question),
        answer: text(faq.answer)
      })).filter((faq) => faq.question && faq.answer),
      publishedAtText: preview.publishedAt ? text(preview.publishedAt).slice(0, 10) : ''
    };
  },

  async openPreview(options) {
    const settings = options || {};
    if (!this.data.item || this.data.previewLoading) return;
    if (this.data.dirty || this.data.item.summarySaveRequired) {
      const saved = await this.saveCase();
      if (!saved) return;
    }
    const version = Number(this.data.item.contentVersion || 1);
    this.setData({
      previewVisible: true,
      previewLoading: true,
      previewError: '',
      previewData: null,
      previewVersion: version,
      previewCanPublish: false
    });
    try {
      const response = await api.getCasePublicPreview(this.data.id, version);
      const preview = this.normalizePreview(response, version);
      if (!preview) throw new Error('预览返回内容为空');
      if (preview.contentVersion !== version) {
        this.setData({
          previewError: '案例内容已更新，请关闭预览并刷新后重试',
          previewData: preview,
          previewVersion: preview.contentVersion,
          previewCanPublish: false
        });
        return;
      }
      const canPublish = this.data.canEdit && this.data.reviewPassed && this.data.qualityPassed
        && this.data.missingCopyCount === 0 && this.data.certificationApproved;
      this.setData({
        previewData: preview,
        previewCanPublish: canPublish,
        previewError: canPublish ? '' : '当前版本尚未通过全部检测或仍有图片未处理，不能确认公开。'
      });
    } catch (error) {
      this.setData({ previewError: this.errorMessages(error).join('；') || '公开预览读取失败' });
      if (!settings.silent) this.showActionError(error, '预览未完成');
    } finally {
      this.setData({ previewLoading: false });
    }
  },

  closePreview() {
    if (this.data.publishing) return;
    this.setData({ previewVisible: false, previewData: null, previewError: '' });
  },

  async confirmPreviewPublish() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    const item = this.data.item;
    const preview = this.data.previewData;
    const version = Number(item && item.contentVersion || 1);
    if (!preview || preview.contentVersion !== version || this.data.previewVersion !== version) {
      wx.showToast({ title: '请先刷新当前版本预览', icon: 'none' });
      return;
    }
    if (!this.data.previewCanPublish || !this.data.reviewPassed || this.data.dirty) {
      wx.showModal({
        title: '暂时不能公开',
        content: '请先保存当前版本、完成全部检测并处理入选图片。',
        showCancel: false
      });
      return;
    }
    wx.showModal({
      title: '确认公开',
      content: '公开后任何人可见，撤回不能保证已转载内容消失',
      confirmText: '确认公开',
      cancelText: '返回',
      success: (result) => {
        if (result.confirm) this.publishCurrentVersion(version);
      }
    });
  },

  async publishCurrentVersion(version) {
    if (this.data.publishing) return;
    this.setData({ publishing: true, actionErrors: [], errorTitle: '' });
    try {
      if (!this.data.item.publishConfirmed) {
        await api.confirmCasePublication(this.data.id, version);
      }
      const response = await api.publishCase(this.data.id, { expectedVersion: version, confirmed: true });
      const raw = response && response.item ? response.item : response;
      if (raw && raw.status === 'published') this.applyItem(raw, { review: this.data.reviewBatch });
      else await this.loadCase({ silent: true });
      this.setData({ previewVisible: false, previewData: null });
      wx.showToast({ title: '已公开', icon: 'success' });
    } catch (error) {
      this.showActionError(error, '公开未完成，当前输入已保留');
      this.setData({ previewError: this.errorMessages(error).join('；') || '公开未完成' });
      await this.refresh().catch(() => null);
    } finally {
      this.setData({ publishing: false });
      this.refreshDerived();
    }
  },

  async withdraw() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (!this.data.item || this.data.item.status !== 'published') return;
    const confirmed = await new Promise((resolve) => {
      wx.showModal({
        title: '撤回公开？',
        content: '撤回后公开详情和列表立即不可见，内部记录保留；修改后可重新检测发布。',
        confirmText: '撤回',
        confirmColor: '#8E3520',
        success: (result) => resolve(!!result.confirm),
        fail: () => resolve(false)
      });
    });
    if (!confirmed || this.data.withdrawing) return;
    const version = Number(this.data.item.contentVersion || 1);
    this.setData({ withdrawing: true, actionErrors: [] });
    try {
      const response = await api.withdrawCase(this.data.id, version);
      const raw = itemOf(response) || response;
      if (raw && raw.status === 'withdrawn') {
        const review = await this.fetchLatestReview(raw).catch(() => null);
        this.applyItem(raw, { review });
      } else await this.loadCase({ silent: true });
      wx.showToast({ title: '已撤回，可继续修改', icon: 'none' });
    } catch (error) {
      this.showActionError(error, '撤回未完成');
    } finally {
      this.setData({ withdrawing: false });
      this.refreshDerived();
    }
  },

  goBack() {
    wx.navigateBack();
  }
});
