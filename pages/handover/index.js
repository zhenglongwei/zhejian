const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const tempFiles = require('../../utils/temp-files');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const { handlingLabel } = require('../../constants/precheck-report');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');
const validation = require('../../utils/form-validation');
const { handoverReadiness } = require('../../utils/handover-readiness');
const { uncheckedNoticeOf } = require('../../utils/unchecked-follow-up');
const { createApplier, emptyUndo, rememberUndoField, rememberUndoPhoto, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../utils/assistant-draft');

const OLD_PART_LABELS = { take: '全部车主带走', keep: '全部门店留存', not_applicable: '无旧件 / 不适用', mixed: '按各项目登记（混合）' };
const REPORT_SECTION_DEFS = [
  { key: 'completed', field: 'completedItems', title: '已完成项目', shortTitle: '已完成', required: false, max: 2000 },
  { key: 'quality', field: 'reworkQuality', title: '返工与质量记录', shortTitle: '返工质量', required: false, max: 2000 },
  { key: 'unprocessed', field: 'unprocessed', title: '本次未处理', shortTitle: '未处理', required: false, max: 2000 },
  { key: 'warranty', field: 'warrantyNote', title: '质保与后续', shortTitle: '质保后续', required: true, max: 500 },
  { key: 'settlement', field: 'settlementNote', title: '费用与结算说明', shortTitle: '费用结算', required: false, max: 2000 }
];

function mileageDigits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

Page({
  data: {
    orderId: '',
    order: null,
    report: null,
    diagnosisOnly: false,
    oldParts: 'take',
    cleaned: false,
    cleaningFromCompletion: false,
    settled: false,
    pendingConfirmed: false,
    warrantyConfirmed: false,
    ownerConfirmed: false,
    warrantyNote: '',
    finalMileage: '',
    intakeMileage: '',
    mileageHint: '',
    mileageWarn: false,
    fuelLevel: '',
    note: '',
    reportSections: [],
    reportConfirmedCount: 0,
    reportRequiredCount: 4,
    reportDrafting: false,
    reportDraftNotice: '',
    aiUsedSections: [],
    photos: [],
    pendingItems: [],
    uncheckedNotice: null,
    submitting: false,
    delivered: false,
    caseId: '',
    canHandover: false,
    canQuality: false,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    readiness: null,
    readinessItems: [],
    formUnlocked: false,
    activeGroup: 'vehicle',
    currentGroup: 'vehicle',
    navOffset: 68,
    sectionNavOffset: 112,
    groupNavItems: [
      { key: 'vehicle', no: '01', label: '车辆物品' },
      { key: 'fees', no: '02', label: '费用与未处理' },
      { key: 'report', no: '03', label: '报告与质保' }
    ],
    activeReportSection: '',
    noteExpanded: false,
    submitChecklist: [],
    submitPendingCount: 0,
    canSubmitHandover: false,
    showSubmitConfirm: false,
    submitSummary: null,
    assistantContext: { items: [] },
    assistantApplied: null,
    agentScene: { node: 'delivery', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canHandover: perm.handoverWrite, canQuality: perm.qualityWrite });
    // 从竣工检验页返回时只刷新声明摘要，不覆盖顾问尚未提交的交车表单。
    if (this.data.order && this.data.orderId && !this.data.delivered) {
      api.getOrder(this.data.orderId).then((latest) => {
        const patch = { order: latest };
        if (!this.data.settled && latest.settlement && latest.settlement.status === 'settled') patch.settled = true;
        // 竣工检验后返回：车容、工具与随车物品已确认就直接引用，不再重复勾选。
        const latestCleaning = this.cleaningFromCompletion(latest);
        patch.cleaningFromCompletion = latestCleaning;
        if (latestCleaning && !this.data.delivered) patch.cleaned = true;
        this.setData(patch, () => {
          this.refreshReadiness(latest);
          this.refreshSubmitState();
        });
      }).catch(() => {});
    }
  },

  onUnload() {
    this._unloaded = true;
    if (this._groupScrollTimer) clearTimeout(this._groupScrollTimer);
    if (this._photoQueue) this._photoQueue.clear();
    if (this.draft) this.draft.flush();
  },

  onPageScroll() {
    if (!this.data.formUnlocked || this.data.delivered || this._groupScrollTimer) return;
    this._groupScrollTimer = setTimeout(() => {
      this._groupScrollTimer = null;
      this.updateCurrentGroup();
    }, 120);
  },

  updateCurrentGroup() {
    if (this._unloaded || typeof wx === 'undefined' || !wx.createSelectorQuery) return;
    const query = wx.createSelectorQuery().in(this);
    query.selectAll('#handover-group-vehicle, #handover-group-fees, #handover-group-report').boundingClientRect();
    query.exec((res) => {
      if (this._unloaded) return;
      const rects = res && res[0];
      if (!Array.isArray(rects)) return;
      const threshold = this.data.navOffset + 76;
      let currentGroup = this.data.currentGroup;
      rects.forEach((rect) => {
        if (rect && rect.top <= threshold) {
          currentGroup = String(rect.id || '').replace('handover-group-', '') || currentGroup;
        }
      });
      if (currentGroup !== this.data.currentGroup) this.setData({ currentGroup });
    });
  },

  nextReportAiToken(sectionKey) {
    this._reportAiTokens = this._reportAiTokens || {};
    const token = (this._reportAiTokens[sectionKey] || 0) + 1;
    this._reportAiTokens[sectionKey] = token;
    return token;
  },

  isReportAiCurrent(sectionKey, token) {
    return !this._unloaded && this._reportAiTokens && this._reportAiTokens[sectionKey] === token;
  },

  onBack() {
    wx.navigateBack();
  },

  // 竣工检验已确认车容、工具与随车物品时，交车页直接引用检修结论，不再重复勾选。
  cleaningFromCompletion(order) {
    const current = order || this.data.order;
    if (!current) return false;
    if (current.settlement && current.settlement.kind === 'diagnosis_only') return false;
    return !!(current.finalInspection && current.finalInspection.cleaningConfirmed);
  },

  onLoad(options) {
    this._photoQueue = createPhotoUploadQueue((job) => this.runUpload(job), 3);
    let navOffset = 68;
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      navOffset = (info.statusBarHeight || 20) + 48;
    } catch (error) {
      // 使用常规顶栏高度
    }
    this.setData({ orderId: options.id, navOffset, sectionNavOffset: navOffset + 48 });
    this.draft = orderDraft.create(this, {
      node: 'handover',
      getOrder: () => this.data.order,
      isLocked: () => this.data.delivered,
      customSnapshot: () => this.serializeDraftData()
    });
    this.loadHandover();
  },

  loadHandover(options = {}) {
    if (options.skipDraft && this.draft) this.draft.clear();
    return api.getOrder(this.data.orderId).then((order) => {
      const diagnosisOnly = !!(order.settlement && order.settlement.kind === 'diagnosis_only');
      const report = order.report || null;
      const delivered = !!order.deliveredAt || !!order.report;
      const photos = (order.photos || [])
        .filter((photo) => photo.stage === 'delivery')
        .map((photo) => Object.assign({}, photo, {
          clientId: photo.id,
          saved: true,
          uploading: false,
          uploadError: false
        }));
      const pendingItems = this.buildPendingItems(order);
      const uncheckedNotice = this.buildUncheckedNotice(order);
      const oldPartsState = this.deriveOldParts(order);
      const cleaningFromCompletion = this.cleaningFromCompletion(order);
      this.setData({
        order,
        report,
        diagnosisOnly,
        cleaningFromCompletion,
        readiness: handoverReadiness(order),
        formUnlocked: !!order.deliveredAt || handoverReadiness(order).ready,
        activeGroup: diagnosisOnly ? 'fees' : 'vehicle',
        oldParts: report ? report.oldParts : (diagnosisOnly ? 'none' : oldPartsState.value),
        oldPartsSummary: OLD_PART_LABELS[oldPartsState.value] || '请在施工留证中登记',
        oldPartsFixed: report ? report.oldParts === 'not_applicable' : oldPartsState.fixed,
        cleaned: report ? !!report.cleaned : cleaningFromCompletion,
        settled: report ? !!report.settled : !!(order.settlement && order.settlement.status === 'settled'),
        pendingConfirmed: report ? !!report.pendingConfirmed : false,
        warrantyConfirmed: report ? !!report.warrantyConfirmed : false,
        ownerConfirmed: report ? !!report.ownerConfirmed : false,
        warrantyNote: report ? report.warrantyNote || '' : this.buildWarrantyDraft(order, diagnosisOnly),
        finalMileage: report
          ? (report.finalMileage ? String(report.finalMileage) : '')
          : mileageDigits(order.mileage),
        intakeMileage: mileageDigits(order.mileage),
        fuelLevel: report ? report.fuelLevel || '' : (order.fuelLevel || ''),
        note: report ? report.note : '',
        aiUsedSections: report && Array.isArray(report.aiSectionsUsed) ? report.aiSectionsUsed : [],
        reportSections: this.buildReportSections(order, report, diagnosisOnly),
        photos,
        pendingItems,
        uncheckedNotice,
        delivered,
        caseId: order.caseDraftId || ''
      }, () => {
        this.refreshReadiness(order);
        this.refreshSubmitState();
        const draft = options.skipDraft ? null : (this.draft && this.draft.read());
        if (draft && !delivered && !order.cancelledAt && this.applyDraftData(draft)) {
          wx.showToast({ title: '已恢复上次未提交的交车信息', icon: 'none', duration: 2000 });
        }
        this.refreshMileageHint();
        this.scanAlerts();
        this.refreshSubmitState();
        this.syncAgentScene();
        if (!options.skipDraft) this.autoDraftReport();
      });
    }).catch((error) => wx.showToast({ title: error.message || '交车信息加载失败', icon: 'none' }));
  },

  buildAgentScene() {
    const order = this.data.order || {};
    const readiness = this.data.readiness || {};
    const summary = [
      this.data.delivered ? '已交车归档' : (this.data.formUnlocked ? '前置条件已满足，可填写交车核验' : `交车前置条件还差 ${readiness.pendingCount || 0} 项`),
      this.data.delivered ? '' : `车容/物品 ${this.data.cleaned ? '已确认' : '未确认'}，费用 ${this.data.settled ? '已结清' : '未结清'}，车主确认 ${this.data.ownerConfirmed ? '已记录' : '未记录'}`,
      this.reportSceneText(),
      this.data.finalMileage ? `交车里程 ${this.data.finalMileage} km` : ''
    ].filter(Boolean).join('；');
    return {
      node: 'delivery',
      focusItem: '',
      focusField: '',
      summary,
      ready: !!(this.data.orderId && order.id)
    };
  },

  // 报告段落现在全部常驻可见，页面上不再写说明文字，还差几段只能由对话框回答，所以把进度同步给模型。
  reportSceneText() {
    if (this.data.delivered) return '';
    const sections = this.data.reportSections || [];
    if (!sections.length) return '';
    const pending = sections.filter((section) => !section.confirmed && String(section.value || '').trim())
      .map((section) => section.shortTitle || section.title);
    const blank = sections.filter((section) => section.required && !String(section.value || '').trim())
      .map((section) => section.shortTitle || section.title);
    const confirmed = sections.filter((section) => section.confirmed && String(section.value || '').trim()).length;
    const leftBlank = sections.length - pending.length - blank.length - confirmed;
    return [
      `报告 ${confirmed}/${sections.length} 段已核对`,
      pending.length ? `待核对：${pending.join('、')}` : '',
      blank.length ? `必填未填：${blank.join('、')}` : '',
      leftBlank > 0 ? `留空待系统整理 ${leftBlank} 段` : ''
    ].filter(Boolean).join('，');
  },

  syncAgentScene() {
    if (!this.data.orderId) return;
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
    return this.loadHandover({ skipDraft: true });
  },

  // 报告全文默认起草：打开交车页就把还没填的段落起草好，店员只做核对。
  // 起草只是草稿：未确认的段落不会写入交车记录；已有内容（服务端、本地草稿、手工填写）不覆盖。
  autoDraftReport() {
    if (this._reportAutoDrafted || this._unloaded) return;
    if (this.data.delivered || this.data.submitting || !this.data.formUnlocked) return;
    const settlement = this.data.order && this.data.order.settlement;
    if (!settlement || settlement.status !== 'settled') return;
    const targets = this.data.reportSections.filter((section) => (
      !String(section.value || '').trim() && !section.aiLoading
    ));
    if (!targets.length) return;
    this._reportAutoDrafted = true;
    this.setData({ reportDrafting: true });
    api.draftDeliveryReport(this.data.orderId, {}).then((result) => {
      if (this._unloaded) return;
      const drafts = new Map(((result && result.sections) || []).map((item) => [item.section, item]));
      let warrantyText = '';
      const sections = this.data.reportSections.map((section) => {
        if (String(section.value || '').trim()) return section;
        const draft = drafts.get(section.key);
        const text = draft && String(draft.text || '').trim();
        if (!text) return section;
        if (section.key === 'warranty') warrantyText = text;
        return Object.assign({}, section, {
          value: text,
          autoDrafted: true,
          autoReason: draft.reason || '',
          draftIsLocal: !!draft.local,
          usedAi: !draft.local,
          confirmed: false,
          aiLoading: false,
          message: draft.local ? '已按本单事实起草初稿，请核对后确认本段' : 'AI 已起草，请核对后确认本段',
          error: false
        });
      });
      const patch = this.syncReportSummary(sections);
      patch.reportDrafting = false;
      patch.reportDraftNotice = (result && (result.fallbackReason || result.notice)) || '';
      if (warrantyText) patch.warrantyNote = warrantyText;
      this.setData(patch, () => {
        if (this.draft) this.draft.schedule();
        this.refreshSubmitState();
      });
    }).catch(() => {
      if (this._unloaded) return;
      // 起草失败不阻塞交车：段落保持原样，店员可手工填写或逐段起草。
      this.setData({ reportDrafting: false });
    });
  },

  // 交车里程与进店里程的对照提示：预填值是进店里程，需店员按实际确认
  refreshMileageHint() {
    const intake = mileageDigits(this.data.intakeMileage);
    const final = mileageDigits(this.data.finalMileage);
    if (!intake) {
      this.setData({ mileageHint: '', mileageWarn: false });
      return;
    }
    let hint = `进店里程 ${intake} km`;
    let warn = false;
    if (final && Number(final) < Number(intake)) {
      hint = `交车里程不能小于进店里程 ${intake} km`;
      warn = true;
    } else if (final && final === intake) {
      hint += ' · 当前与进店相同，车辆未移动可保持';
    }
    this.setData({ mileageHint: hint, mileageWarn: warn });
  },

  refreshReadiness(order) {
    const current = order || this.data.order;
    if (!current) return;
    const readiness = handoverReadiness(current);
    const perm = refreshPermissions(this);
    const readinessItems = readiness.items.map((item) => Object.assign({}, item, {
      allowed: !!perm[item.permission]
    }));
    const delivered = !!current.deliveredAt || !!current.report;
    this.setData({
      readiness,
      readinessItems,
      formUnlocked: delivered || readiness.ready,
      activeGroup: delivered ? 'report' : this.data.activeGroup,
      currentGroup: delivered ? 'report' : this.data.currentGroup
    });
  },

  goReadinessStep(event) {
    const action = event.currentTarget.dataset.action;
    const orderId = this.data.orderId;
    if (action === 'completion') {
      if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
      wx.navigateTo({ url: '/pages/completion/index?id=' + orderId });
      return;
    }
    if (action === 'settlement') {
      if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
      const diagnosisMode = this.data.diagnosisOnly ? '&mode=diagnosis' : '';
      wx.navigateTo({ url: '/pages/settlement/index?id=' + orderId + diagnosisMode });
      return;
    }
    if (action === 'quote') {
      wx.navigateTo({ url: '/pages/quote/edit/index?id=' + orderId });
      return;
    }
    if (action === 'repair' && this.data.order && this.data.order.startedAt) {
      if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
      wx.navigateTo({ url: '/pages/work-evidence/index?id=' + orderId });
      return;
    }
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.redirectTo({ url: '/pages/order/detail/index?id=' + orderId });
    const hints = {
      ownerQuote: '请在工单顶部发送报价给车主本人确认',
      quality: '请在工单顶部完成竣工检验',
      repair: '请先在工单顶部完成派工、开工和施工送检'
    };
    setTimeout(() => wx.showToast({ title: hints[action] || '请先完成该项准备', icon: 'none', duration: 2400 }), 250);
  },

  toggleGroup(event) {
    const group = event.currentTarget.dataset.group;
    const activeGroup = this.data.activeGroup === group ? '' : group;
    this.setData({ activeGroup, currentGroup: group });
  },

  locateGroup(group, options = {}) {
    if (!group) return;
    const target = `handover-group-${group}`;
    this.setData({ activeGroup: group, currentGroup: group }, () => {
      validation.locate(this, { target }, {
        offset: this.data.navOffset + 52,
        delay: 80,
        highlight: false,
        afterScroll: options.afterScroll
      });
    });
  },

  jumpToGroup(event) {
    const group = event.currentTarget.dataset.group;
    this.locateGroup(group);
  },

  jumpToReportSection(event) {
    const key = event.currentTarget.dataset.key;
    if (!key) return;
    this.setData({ activeGroup: 'report', currentGroup: 'report', activeReportSection: key }, () => {
      validation.locate(this, { target: `handover-section-${key}` }, {
        offset: this.data.sectionNavOffset + 48,
        delay: 100,
        highlight: false
      });
    });
  },

  toggleNote() {
    this.setData({ noteExpanded: !this.data.noteExpanded });
  },

  groupForError(error) {
    const key = error && error.key || '';
    if (key === 'settled' || key === 'pendingConfirmed' || key === 'ownerConfirmed') return 'fees';
    if (key === 'photos' || key === 'photoUploading' || key === 'photoFailed'
      || key === 'finalMileage' || key === 'cleaned') return 'vehicle';
    return 'report';
  },

  revealError(error) {
    if (!error) return;
    const group = this.groupForError(error);
    const patch = { activeGroup: group, currentGroup: group, noteExpanded: error.key === 'note' };
    if (String(error.key || '').indexOf('section_') === 0) {
      patch.activeReportSection = String(error.key).replace('section_', '');
    }
    this.setData(patch);
  },

  refreshSubmitState() {
    this.syncAgentScene();
    if (!this.data.formUnlocked || this.data.delivered) return;
    const errors = this.collectSubmitErrors();
    const labels = errors.map((error) => error.label);
    const firstLabels = labels.slice(0, 2).join('、');
    this.setData({
      submitChecklist: errors,
      submitPendingCount: errors.length,
      canSubmitHandover: errors.length === 0,
      submitHint: errors.length
        ? `还需 ${errors.length} 项：${firstLabels}${errors.length > 2 ? '等' : ''}`
        : '信息已齐全，请复核后确认交车'
    });
  },

  showSubmitConfirm() {
    const order = this.data.order || {};
    const oldPartText = OLD_PART_LABELS[this.data.oldParts] || '待核对';
    this.setData({
      showSubmitConfirm: true,
      submitSummary: {
        plate: order.plate || '',
        mileage: this.data.finalMileage ? `${this.data.finalMileage} km` : '未填写',
        fuelLevel: this.data.fuelLevel || '未填写',
        oldParts: this.data.diagnosisOnly ? '无旧件 / 不适用' : oldPartText,
        settlement: this.data.diagnosisOnly ? '诊断/拆检费已结清' : '维修结算已完成',
        ownerConfirmed: this.data.ownerConfirmed ? '已记录车主现场确认' : '尚未确认'
      }
    });
  },

  closeSubmitConfirm() {
    if (this.data.submitting) return;
    this.setData({ showSubmitConfirm: false });
  },

  noop() {},

  confirmSubmit() {
    if (!this.data.showSubmitConfirm || this.data.submitting) return;
    this.setData({ showSubmitConfirm: false });
    this.performSubmit();
  },

  // 序列化需要缓存的交车表单内容
  serializeDraftData() {
    const photos = (this.data.photos || [])
      .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
      .map((photo) => ({ url: photo.url, previewUrl: photo.previewUrl, evidenceKind: photo.evidenceKind, clientId: photo.clientId }));
    // 没上传完的照片：保留本地临时路径，下次进来重新排队上传。
    const pendingPhotos = (this.data.photos || [])
      .filter((photo) => !photo.saved && !photo.url && photo.localPath)
      .map((photo) => ({
        localPath: photo.localPath, previewUrl: photo.previewUrl || photo.localPath,
        evidenceKind: photo.evidenceKind, clientId: photo.clientId
      }));
    const sections = (this.data.reportSections || []).map((section) => ({
      key: section.key,
      value: section.value,
      confirmed: section.confirmed,
      usedAi: section.usedAi,
      autoDrafted: section.autoDrafted,
      autoReason: section.autoReason,
      draft: section.draft,
      draftReason: section.draftReason,
      draftIsLocal: section.draftIsLocal
    }));
    return {
      oldParts: this.data.oldParts,
      cleaned: this.data.cleaned,
      settled: this.data.settled,
      pendingConfirmed: this.data.pendingConfirmed,
      warrantyConfirmed: this.data.warrantyConfirmed,
      ownerConfirmed: this.data.ownerConfirmed,
      warrantyNote: this.data.warrantyNote,
      finalMileage: this.data.finalMileage,
      fuelLevel: this.data.fuelLevel,
      note: this.data.note,
      sections,
      photos,
      pendingPhotos
    };
  },

  // 把本地未提交内容合并回页面（不覆盖已交车的服务端数据）
  applyDraftData(draft) {
    const payload = draft && draft.payload;
    if (!payload) return false;
    const patch = {};
    ['oldParts', 'cleaned', 'settled', 'pendingConfirmed', 'warrantyConfirmed', 'ownerConfirmed', 'warrantyNote', 'finalMileage', 'fuelLevel', 'note'].forEach((key) => {
      if (payload[key] !== undefined && payload[key] !== this.data[key]) patch[key] = payload[key];
    });
    // 本地草稿不能把已引用的竣工结论改回未确认。
    if (this.data.cleaningFromCompletion && patch.cleaned !== undefined && patch.cleaned !== true) {
      if (this.data.cleaned === true) delete patch.cleaned;
      else patch.cleaned = true;
    }
    const draftSections = payload.sections || [];
    if (draftSections.length) {
      const byKey = new Map(draftSections.map((section) => [section.key, section]));
      const nextSections = this.data.reportSections.map((section) => {
        const saved = byKey.get(section.key);
        if (!saved) return section;
        const next = Object.assign({}, section);
        if (saved.value !== undefined) next.value = saved.value;
        if (saved.confirmed !== undefined) next.confirmed = saved.confirmed;
        if (saved.usedAi !== undefined) next.usedAi = saved.usedAi;
        if (saved.autoDrafted !== undefined) next.autoDrafted = saved.autoDrafted;
        if (saved.autoReason !== undefined) next.autoReason = saved.autoReason;
        if (saved.draft !== undefined) next.draft = saved.draft;
        if (saved.draftReason !== undefined) next.draftReason = saved.draftReason;
        if (saved.draftIsLocal !== undefined) next.draftIsLocal = saved.draftIsLocal;
        return next;
      });
      const summary = this.syncReportSummary(nextSections);
      patch.reportSections = summary.reportSections;
      patch.reportRequiredCount = summary.reportRequiredCount;
      patch.reportConfirmedCount = summary.reportConfirmedCount;
    }
    const draftPhotos = payload.photos || [];
    if (draftPhotos.length) {
      const toAdd = draftPhotos.filter((photo) => !this.data.photos.some((item) => item.url === photo.url || (photo.clientId && item.clientId === photo.clientId)));
      if (toAdd.length) {
        patch.photos = this.data.photos.concat(toAdd.map((photo) => ({
          clientId: photo.clientId || ('hd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          localPath: '',
          evidenceKind: photo.evidenceKind || 'delivery',
          saved: false,
          uploading: false,
          uploadError: false
        })));
      }
    }
    // 上次没上传完的照片：临时文件还在就恢复并重新排队上传，被清理掉的丢弃并提示重拍。
    const draftPending = (payload.pendingPhotos || []).filter((photo) => photo && photo.localPath);
    let missingPending = 0;
    if (draftPending.length) {
      const base = patch.photos || this.data.photos || [];
      const candidates = draftPending.filter((photo) => !base.some((item) => (photo.clientId && item.clientId === photo.clientId)
        || (photo.localPath && item.localPath === photo.localPath)));
      const restorable = candidates.filter((photo) => tempFiles.exists(photo.localPath));
      missingPending = candidates.length - restorable.length;
      if (restorable.length) {
        patch.photos = base.concat(restorable.map((photo) => ({
          clientId: photo.clientId || ('hd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
          url: '',
          previewUrl: photo.previewUrl || photo.localPath,
          localPath: photo.localPath,
          evidenceKind: photo.evidenceKind || 'delivery',
          saved: false,
          uploading: true,
          uploadError: false
        })));
      }
    }
    if (!Object.keys(patch).length) {
      if (this.draft) this.draft.markApplied();
      if (missingPending) wx.showToast({ title: `有 ${missingPending} 张照片没能恢复，请重新拍摄`, icon: 'none', duration: 2600 });
      return false;
    }
    this.setData(patch, () => {
      // 恢复出来的待上传照片重新排队。
      (patch.photos || []).filter((photo) => photo.localPath && !photo.url && photo.uploading).forEach((photo) => this.enqueueUpload(photo));
    });
    if (this.draft) this.draft.markApplied();
    if (missingPending) wx.showToast({ title: `有 ${missingPending} 张照片没能恢复，请重新拍摄`, icon: 'none', duration: 2600 });
    return true;
  },

  buildWarrantyDraft(order, diagnosisOnly) {
    if (diagnosisOnly) return '';
    const lines = [];
    (order.quotes || []).filter((quote) => quote.status === 'confirmed').forEach((quote) => {
      (quote.lines || []).forEach((line) => {
        const agreed = (line.decision || 'agree') === 'agree';
        if (agreed && String(line.warranty || '').trim()) {
          lines.push(`${line.name}：${String(line.warranty).trim()}`);
        }
      });
    });
    return lines.length ? lines.join('\n') : '';
  },

  buildReportSections(order, report, diagnosisOnly) {
    return REPORT_SECTION_DEFS.filter((definition) => {
      return !diagnosisOnly || definition.key === 'settlement';
    }).map((definition) => {
      const value = report
        ? (report[definition.field] || (definition.key === 'warranty' ? report.warrantyNote : ''))
        : (definition.key === 'warranty' ? this.buildWarrantyDraft(order, diagnosisOnly) : '');
      const historicalMissing = !!report && !value;
      return {
        ...definition,
        value,
        confirmed: !!report,
        historicalMissing,
        autoDrafted: false,
        autoReason: '',
        aiLoading: false,
        draft: '',
        draftReason: '',
        draftIsLocal: false,
        message: '',
        echo: '',
        error: false,
        usedAi: !!(report && Array.isArray(report.aiSectionsUsed) && report.aiSectionsUsed.includes(definition.key))
      };
    });
  },

  syncReportSummary(sections) {
    const required = sections.filter((section) => section.required).length;
    const confirmed = sections.filter((section) => section.required
      && section.confirmed && String(section.value || '').trim()).length;
    return {
      reportSections: sections,
      reportRequiredCount: required,
      reportConfirmedCount: confirmed
    };
  },

  updateReportSection(index, patch) {
    const sections = this.data.reportSections.map((section, sectionIndex) => {
      return sectionIndex === index ? Object.assign({}, section, patch) : section;
    });
    this.setData(this.syncReportSummary(sections), () => {
      if (this.draft) this.draft.schedule();
      this.refreshSubmitState();
    });
  },

  onReportSectionInput(event) {
    if (this.data.delivered || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    const patch = {
      value: event.detail.value,
      confirmed: false,
      echo: '',
      message: event.detail.value
        ? (section.autoDrafted ? '内容已修改，请重新核对后确认本段' : '内容已修改，请重新采用本段')
        : '',
      error: false
    };
    if (section.key === 'warranty') {
      this.updateReportSection(index, patch);
      this.setData({ warrantyNote: event.detail.value, warrantyConfirmed: false });
    } else {
      this.updateReportSection(index, patch);
    }
    validation.clearFieldError(this, `section_${section.key}`);
  },

  generateReportSection(event) {
    if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    if (this.data.delivered || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    if (!section || section.aiLoading) return;
    const seq = this.nextReportAiToken(section.key);
    this.updateReportSection(index, { aiLoading: true, message: '', error: false, draft: '', draftReason: '' });
    api.suggestDeliveryReport(this.data.orderId, {
      section: section.key,
      draft: section.value || ''
    }).then((result) => {
      if (!this.isReportAiCurrent(section.key, seq)
        || !this.data.reportSections[index]
        || this.data.reportSections[index].key !== section.key) return;
      if (!result || !result.text) throw new Error('暂时无法起草，请直接手工填写');
      this.updateReportSection(index, {
        aiLoading: false,
        draft: result.text,
        draftReason: result.reason || result.notice || '请对照本单事实核对',
        draftIsLocal: !!result.local,
        error: false
      });
    }).catch((error) => {
      if (!this.isReportAiCurrent(section.key, seq) || !this.data.reportSections[index]) return;
      this.updateReportSection(index, {
        aiLoading: false,
        message: error.message || '暂时无法起草，请直接手工填写',
        error: true
      });
    });
  },

  adoptReportSection(event) {
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    if (!section || this.data.delivered || this.data.submitting) return;
    const draft = String(section.draft || '').trim();
    if (!draft) return;
    this.updateReportSection(index, {
      value: draft,
      draft: '',
      draftReason: '',
      confirmed: true,
      message: '本段已采用并核对；修改后需重新确认',
      echo: '',
      error: false,
      usedAi: !section.draftIsLocal
    });
    if (section.key === 'warranty') {
      this.setData({ warrantyNote: draft, warrantyConfirmed: false });
    }
  },

  confirmReportSection(event) {
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    if (!section || this.data.delivered || this.data.submitting) return;
    if (!String(section.value || '').trim()) {
      wx.showToast({ title: '请先填写或生成本段内容', icon: 'none' });
      return;
    }
    this.updateReportSection(index, {
      confirmed: true,
      message: '本段已核对',
      echo: '',
      error: false
    });
    validation.clearFieldError(this, `section_${section.key}`);
  },

  clearReportDraft(event) {
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    if (!section || section.aiLoading) return;
    this.updateReportSection(index, { draft: '', draftReason: '' });
  },

  deriveOldParts(order) {
    const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
    const allRepairLines = [];
    const partsLineIds = new Set();
    confirmedQuotes.forEach((quote) => (quote.lines || []).forEach((line) => {
      if ((line.kind || 'repair') !== 'repair') return;
      if ((line.decision || 'agree') !== 'agree') return;
      allRepairLines.push(line);
      if (line.supplyType === 'parts') partsLineIds.add(line.id);
    }));
    if (!(order.works || []).length) return { value: 'take', fixed: false };
    if (allRepairLines.length && !partsLineIds.size) return { value: 'not_applicable', fixed: true };
    const works = (order.works || []).filter((work) => partsLineIds.has(work.quoteLineId));
    const statuses = new Set(works.map((work) => work.oldPartsStatus).filter(Boolean));
    if (statuses.size > 1) return { value: 'mixed', fixed: true };
    const only = [...statuses][0];
    if (only === 'not_applicable' && works.every((work) => work.oldPartsStatus === 'not_applicable')) {
      return { value: 'not_applicable', fixed: true };
    }
    return { value: ['take', 'keep', 'not_applicable'].includes(only) ? only : 'take', fixed: false };
  },

  buildPendingItems(order) {
    const items = [];
    (order.inspectionItems || []).forEach((item) => {
      if (item.result === 'abnormal' && item.handling === 'observe') {
        items.push({ key: 'observe_' + item.id, name: item.name, statusText: handlingLabel('observe'), reason: item.note || '' });
      }
    });
    (order.quotes || []).filter((quote) => quote.status === 'confirmed').forEach((quote) => {
      (quote.lines || []).forEach((line) => {
        if (!['defer', 'reject'].includes(line.decision)) return;
        items.push({
          key: 'decision_' + line.id,
          name: line.name,
          statusText: line.decision === 'defer' ? '车主暂缓' : '车主选择不做',
          reason: line.decisionNote || ''
        });
      });
    });
    (order.supplements || []).filter((quote) => quote.status === 'rejected').forEach((quote) => {
      (quote.lines || []).forEach((line) => {
        items.push({
          key: 'rejected_' + line.id,
          name: line.name,
          statusText: '本次不施工',
          reason: quote.reason || quote.rejectionReason || ''
        });
      });
    });
    return items;
  },

  // 本次未检查项目：车主已知悉的、要求补检但还没补检的，交车前必须让店员看到，不能默认忽略。
  buildUncheckedNotice(order) {
    return uncheckedNoticeOf(order);
  },

  setOldParts(event) {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ oldParts: event.currentTarget.dataset.value });
    if (this.draft) this.draft.schedule();
  },

  toggleCleaned() {
    if (this.data.delivered || this.data.submitting) return;
    // 已引用竣工检验结论时不再重复勾选。
    if (this.data.cleaningFromCompletion) return;
    this.setData({ cleaned: !this.data.cleaned }, () => this.refreshSubmitState());
    if (this.data.cleaned) validation.clearFieldError(this, 'cleaned');
    if (this.draft) this.draft.schedule();
  },

  toggleSettled() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ settled: !this.data.settled }, () => this.refreshSubmitState());
    if (this.data.settled) validation.clearFieldError(this, 'settled');
    if (this.draft) this.draft.schedule();
  },

  togglePendingConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ pendingConfirmed: !this.data.pendingConfirmed }, () => this.refreshSubmitState());
    if (this.data.pendingConfirmed) validation.clearFieldError(this, 'pendingConfirmed');
    if (this.draft) this.draft.schedule();
  },

  toggleWarrantyConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    if (!this.data.warrantyNote.trim()) {
      validation.showErrors(this, [{
        key: 'section:warranty',
        label: '质保与后续',
        message: '请先填写实际质保与后续注意事项，再确认已告知车主',
        target: 'handover-section-warranty'
      }], { title: '质保说明待完善' });
      return;
    }
    const warrantyConfirmed = !this.data.warrantyConfirmed;
    const sections = this.data.reportSections.map((section) => section.key === 'warranty'
      ? Object.assign({}, section, { confirmed: warrantyConfirmed }) : section);
    this.setData(Object.assign({ warrantyConfirmed }, this.syncReportSummary(sections)), () => this.refreshSubmitState());
    if (warrantyConfirmed) {
      validation.clearFieldError(this, 'warrantyConfirmed');
      validation.clearFieldError(this, 'section_warranty');
    }
    if (this.draft) this.draft.schedule();
  },

  toggleOwnerConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ ownerConfirmed: !this.data.ownerConfirmed }, () => this.refreshSubmitState());
    if (this.data.ownerConfirmed) validation.clearFieldError(this, 'ownerConfirmed');
    if (this.draft) this.draft.schedule();
  },

  // 预警按当前填写的交车里程判断：里程还填着进店里程时主动提醒。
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
    panel.scan({ finalMileage: this.data.finalMileage });
  },

  scheduleAlertScan() {
    if (this.alertScanTimer) clearTimeout(this.alertScanTimer);
    this.alertScanTimer = setTimeout(() => this.scanAlerts(), 400);
  },

  onAlertsRescan() {
    this.scanAlerts();
  },

  onFieldInput(event) {
    if (this.data.delivered || this.data.submitting) return;
    const field = event.currentTarget.dataset.field;
    let value = event.detail.value;
    if (field === 'finalMileage') value = mileageDigits(value);
    const patch = { [field]: value };
    this.setData(patch);
    if (field === 'finalMileage') {
      this.refreshMileageHint();
      this.scheduleAlertScan();
    }
    validation.clearOnInput(this, event);
    this.refreshSubmitState();
    if (this.draft) this.draft.schedule();
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    const group = this.groupForError(error);
    validation.locate(this, error, {
      offset: group === 'report' ? this.data.sectionNavOffset + 48 : this.data.navOffset + 52,
      beforeScroll: () => this.revealError(error)
    });
  },

  choosePhoto(event) {
    if (this.data.delivered || this.data.submitting || !ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    const evidenceKind = event.currentTarget.dataset.kind || 'delivery';
    wx.chooseMedia({
      count: 6,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const photos = (res.tempFiles || []).map((file, index) => ({
          clientId: `d_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
          localPath: file.tempFilePath,
          previewUrl: file.tempFilePath,
          url: '',
          evidenceKind,
          saved: false,
          uploading: true,
          uploadError: false
        }));
        this.setData({ photos: this.data.photos.concat(photos) }, () => this.refreshSubmitState());
        if (this.draft) this.draft.schedule();
        photos.forEach((photo) => this.enqueueUpload(photo));
      }
    });
  },

  enqueueUpload(photo) {
    if (this._photoQueue) this._photoQueue.enqueue(photo.clientId, { photo });
  },

  runUpload(job) {
    const photo = job.photo;
    return api.uploadImage(photo.localPath, 'delivery').then((uploaded) => {
      this.updatePhoto(photo.clientId, {
        url: uploaded.url,
        previewUrl: uploaded.previewUrl || uploaded.url,
        uploading: false,
        uploadError: false
      });
    }).catch(() => this.updatePhoto(photo.clientId, { uploading: false, uploadError: true }));
  },

  updatePhoto(clientId, patch) {
    if (this._unloaded) return false;
    if (!this.data.photos.some((photo) => photo.clientId === clientId)) return false;
    this.setData({
      photos: this.data.photos.map((photo) => photo.clientId === clientId ? Object.assign({}, photo, patch) : photo)
    }, () => {
      if (this.draft) this.draft.schedule();
      this.refreshSubmitState();
    });
    return true;
  },

  retryPhoto(event) {
    const clientId = event.currentTarget.dataset.id;
    const photo = this.data.photos.find((item) => item.clientId === clientId);
    if (this.data.submitting || !photo || !photo.localPath || photo.uploading) return;
    this.updatePhoto(clientId, { uploading: true, uploadError: false });
    this.enqueueUpload(photo);
  },

  removePhoto(event) {
    if (this.data.delivered || this.data.submitting) return;
    const clientId = event.currentTarget.dataset.id;
    const photo = this.data.photos.find((item) => item.clientId === clientId);
    if (photo && photo.saved) return;
    if (this._photoQueue) this._photoQueue.cancel(clientId);
    this.setData({ photos: this.data.photos.filter((item) => item.clientId !== clientId) }, () => this.refreshSubmitState());
    if (this.draft) this.draft.schedule();
  },

  // ---------- 悬浮 AI 对话框：交车报告 ----------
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

  // 报告各段连同当前内容一起给模型：已有内容也要照实给，不一致由页面处理。
  buildAssistantContext() {
    const sections = this.data.reportSections || [];
    const fields = sections.map((section) => ({
      key: section.field,
      label: section.title,
      value: String(section.value || '').slice(0, 2000)
    }));
    fields.push(
      { key: 'finalMileage', label: '交车里程', value: String(this.data.finalMileage || '') },
      { key: 'fuelLevel', label: '交车油量', value: String(this.data.fuelLevel || '') }
    );
    return {
      plate: (this.data.order || {}).plateNumber || '',
      items: sections.map((section) => ({
        name: section.title,
        checklistKey: section.key,
        text: String(section.value || '').slice(0, 500)
      })),
      fields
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

  // 改报告段之前先记原值：内容、确认状态与是否 AI 来源一起记，撤回才能回到原样。
  rememberHandoverSection(undo, section) {
    rememberUndoField(undo, `section.${section.key}`, String(section.value || ''));
    rememberUndoField(undo, `section.${section.key}.confirmed`, section.confirmed ? 'confirmed' : 'draft', section.confirmed ? 'confirmed' : 'draft');
    rememberUndoField(undo, `section.${section.key}.usedAi`, section.usedAi ? 'true' : 'false');
  },

  sectionIndexOfField(key) {
    return (this.data.reportSections || []).findIndex((section) => section.field === key || section.key === key);
  },

  // 撤回最近一次应用：按应用前快照恢复报告段、里程油量与这次带进来的照片。
  async undoAssistantApply(messageId) {
    if (this.data.delivered || !this.data.canHandover) {
      return { done: false, reason: '当前不能修改交车记录，不能撤回' };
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
      if (path.indexOf('section.') !== 0) {
        patch[path] = raw;
        if (path === 'finalMileage') names.push('交车里程');
        if (path === 'fuelLevel') names.push('交车油量');
        return;
      }
      const rest = path.slice('section.'.length);
      const dot = rest.indexOf('.');
      const key = dot >= 0 ? rest.slice(0, dot) : rest;
      const sub = dot >= 0 ? rest.slice(dot + 1) : '';
      if (!key) return;
      if (!sectionRestores[key]) sectionRestores[key] = { flags: {}, touched: false };
      if (sub === 'confirmed') {
        sectionRestores[key].flags.confirmed = (entry.flag || raw) === 'confirmed';
      } else if (sub === 'usedAi') {
        sectionRestores[key].flags.usedAi = raw === 'true';
      } else {
        sectionRestores[key].value = raw;
        sectionRestores[key].touched = true;
      }
    });
    const sectionKeys = Object.keys(sectionRestores);
    if (sectionKeys.length) {
      const sections = this.data.reportSections || [];
      let changed = false;
      const nextSections = sections.map((section) => {
        const restore = sectionRestores[section.key];
        if (!restore) return section;
        changed = true;
        const next = Object.assign({}, section, restore.flags, {
          message: '',
          echo: '',
          error: false
        });
        if (restore.touched) {
          next.value = restore.value;
          names.push(section.title);
          if (section.key === 'warranty') patch.warrantyNote = restore.value;
        }
        return next;
      });
      if (changed) Object.assign(patch, this.syncReportSummary(nextSections));
    }

    const addedPhotos = undo.photoUrls || [];
    if (addedPhotos.length) {
      const nextPhotos = (this.data.photos || []).filter((photo) => !(photo && photo.isNew && addedPhotos.includes(photo.url)));
      const removed = (this.data.photos || []).length - nextPhotos.length;
      if (removed > 0) {
        patch.photos = nextPhotos;
        names.push(`${removed} 张交车照片`);
      }
    }

    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, () => {
        this.refreshMileageHint();
        this.refreshSubmitState();
        if (this.draft) this.draft.schedule();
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
    if (this.data.delivered || !this.data.canHandover) {
      wx.showToast({ title: '当前不能修改交车记录', icon: 'none' });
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
    if (this.data.delivered || !this.data.canHandover) return;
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
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  async onAssistantResolve(event) {
    if (this.data.delivered || !this.data.canHandover) return;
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

  // 采用新内容：写回对应报告段或里程油量；段已不存在时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const key = String(conflict.field || '');
    const value = String(conflict.value || '').trim();
    if (!key || !value) return '这条内容已失效';
    const undo = this.assistantUndoOf(messageId || '');
    if (key === 'finalMileage' || key === 'fuelLevel') {
      rememberUndoField(undo, key, String(this.data[key] || ''));
      this.setData({ [key]: value }, () => {
        this.refreshMileageHint();
        this.refreshSubmitState();
        if (this.draft) this.draft.schedule();
      });
      return '';
    }
    const index = this.sectionIndexOfField(key);
    if (index < 0) return '报告段已不在本单里';
    const section = this.data.reportSections[index];
    this.rememberHandoverSection(undo, section);
    this.updateReportSection(index, {
      value,
      confirmed: true,
      message: '已采用新内容，请核对后确认本段',
      echo: '已采用新内容，请核对本段',
      error: false,
      usedAi: true
    });
    if (section.key === 'warranty') this.setData({ warrantyNote: value });
    validation.clearFieldError(this, `section_${section.key}`);
    return '';
  },

  // 把对话框草稿落到交车页：报告各段先填，里程油量再填，改判与删除只动被点名项，照片全部留到交车照片。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const plain = {};
    const sectionPatches = {};
    const receipts = [];
    const sections = this.data.reportSections || [];

    const sectionOfField = (field) => {
      const index = sections.findIndex((section) => section.field === field || section.key === field);
      return index >= 0 ? { index, section: sections[index] } : null;
    };

    (result.fields || []).forEach((draft) => {
      const target = sectionOfField(draft.key);
      if (target) {
        const { index, section } = target;
        applier.field({
          label: section.title,
          key: section.key,
          value: draft.value,
          current: section.value,
          originIndex: draft.sourceIndex,
          write: (next) => {
            this.rememberHandoverSection(undo, section);
            sectionPatches[index] = {
              value: next,
              confirmed: true,
              message: '已按对话框草稿填入，请核对后确认本段',
              echo: '对话框已填入本段，请核对',
              error: false,
              usedAi: true
            };
          }
        });
        return;
      }
      if (draft.key === 'finalMileage' || draft.key === 'fuelLevel') {
        applier.field({
          label: draft.label || (draft.key === 'finalMileage' ? '交车里程' : '交车油量'),
          key: draft.key,
          value: draft.value,
          current: this.data[draft.key],
          same: (a, b) => mileageDigits(a) === mileageDigits(b),
          originIndex: draft.sourceIndex,
          write: (next) => {
            rememberUndoField(undo, draft.key, String(this.data[draft.key] || ''));
            plain[draft.key] = next;
          }
        });
      }
    });

    // 改判：只动被点名的那一段或里程油量，其余保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const key = String(fix.key || fix.field || '');
      const value = String(fix.value == null ? '' : fix.value).trim();
      if (key === 'finalMileage' || key === 'fuelLevel') {
        const label = key === 'finalMileage' ? '交车里程' : '交车油量';
        const current = String(this.data[key] || '');
        if (!value || value === current) {
          applier.addSkipped(`${label}（与页面记录一致，未改动）`);
          return;
        }
        rememberUndoField(undo, key, current);
        plain[key] = value;
        receipts.push(correctionReceipt('correct', label, current ? `原来是「${current}」` : '原来未填', `现在是「${value}」`, fix.reason));
        return;
      }
      const index = this.sectionIndexOfField(key);
      if (index < 0) {
        applier.addSkipped(`${fix.label || key || '报告段'}（交车页没有这一段，未改判）`);
        return;
      }
      const section = sections[index];
      const current = String(section.value || '');
      if (!value || value === current) {
        applier.addSkipped(`${section.title}（与页面记录一致，未改动）`);
        return;
      }
      this.rememberHandoverSection(undo, section);
      sectionPatches[index] = {
        value,
        confirmed: true,
        message: '已按你的更正改为新内容，请核对后确认本段',
        echo: '已按你的更正改为本段',
        error: false,
        usedAi: true
      };
      receipts.push(correctionReceipt(
        'correct',
        section.title,
        current ? `原来是「${current}」` : '原来未填',
        `现在是「${value}」`,
        fix.reason
      ));
    });

    // 删除：清空被点名段或字段的内容，并取消该段的确认。
    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const key = String(entry.key || entry.field || '');
      if (key === 'finalMileage' || key === 'fuelLevel') {
        const label = key === 'finalMileage' ? '交车里程' : '交车油量';
        const current = String(this.data[key] || '');
        if (!current) {
          applier.addSkipped(`${label}（页面本来就没有内容）`);
          return;
        }
        rememberUndoField(undo, key, current);
        plain[key] = '';
        receipts.push(correctionReceipt('remove', label, `原来是「${current}」`, '已清空', entry.reason));
        return;
      }
      const index = this.sectionIndexOfField(key);
      if (index < 0) {
        applier.addSkipped(`${entry.label || key || '报告段'}（交车页没有这一段）`);
        return;
      }
      const section = sections[index];
      const current = String(section.value || '');
      if (!current.trim()) {
        applier.addSkipped(`${section.title}（页面本来就没有内容）`);
        return;
      }
      this.rememberHandoverSection(undo, section);
      sectionPatches[index] = { value: '', confirmed: false, message: '', echo: '', error: false, usedAi: false };
      receipts.push(correctionReceipt('remove', section.title, `原来是「${current}」`, '已清空并取消确认', entry.reason));
    });

    // 报告段按段落地：段内容被填过的要重新汇总「已确认段数」。
    let changedSections = false;
    const nextSections = sections.map((section, index) => {
      if (!sectionPatches[index]) return section;
      changedSections = true;
      return Object.assign({}, section, sectionPatches[index]);
    });
    if (changedSections) {
      Object.assign(plain, this.syncReportSummary(nextSections));
      const warranty = nextSections.find((section) => section.key === 'warranty');
      const warrantyTouched = sections.some((section, index) => section.key === 'warranty' && sectionPatches[index]);
      if (warranty && warrantyTouched) plain.warrantyNote = warranty.value;
    }

    // 这次发来的照片全部留到交车照片，已存在的按 url 去重。
    const nextPhotos = (this.data.photos || []).slice();
    let added = 0;
    (photos || []).forEach((photo) => {
      if (!photo || !photo.url) return;
      if (nextPhotos.some((entry) => entry.url === photo.url)) return;
      nextPhotos.push({
        clientId: 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        url: photo.url,
        previewUrl: photo.previewUrl || photo.url,
        evidenceKind: 'delivery',
        isNew: true,
        saved: false,
        uploading: false,
        uploadError: false
      });
      rememberUndoPhoto(undo, photo.url);
      added += 1;
    });
    if (added) {
      plain.photos = nextPhotos;
      applier.addEvidence(`${added} 张照片已留在交车照片`);
    }

    (result.custom || []).forEach((entry) => {
      applier.addReview(`${entry.name}${entry.note ? `（${entry.note}）` : ''}（清单外发现，需另行确认）`);
    });

    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    const counts = { fields: outcome.fields.length, items: outcome.items.length, custom: outcome.custom.length, photos: (photos || []).length };
    if (Object.keys(plain).length) {
      await new Promise((resolve) => this.setData(plain, () => {
        this.refreshMileageHint();
        this.refreshSubmitState();
        if (this.draft) this.draft.schedule();
        resolve();
      }));
    }
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能交车。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能交车 ----------
  // 缺口口径与「交车前校验」一致：直接用页面自己的 collectSubmitErrors。
  assistantGaps() {
    const gaps = [];
    if (this.data.delivered) return gaps;
    const readiness = this.data.readiness;
    if (!this.data.formUnlocked && readiness && !readiness.ready) {
      // 交车准备没做完时表单还没解锁，逐个列出还没做的准备事项。
      const pending = (readiness.items || []).filter((item) => !item.done).map((item) => item.label);
      gaps.push({
        blocking: true,
        text: `交车准备未完成 ${pending.length} 项（${pending.join('、')}）：请先在工单里补齐`
      });
      return gaps;
    }
    this.collectSubmitErrors().forEach((error) => {
      gaps.push({ blocking: true, text: `${error.label}：${error.message}` });
    });
    return gaps;
  },

  // 进度说明与交车的按钮状态：满足交车条件时主动提醒确认交车。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项交车内容`);
    if (done.items) doneParts.push(`确认 ${done.items} 项交车核验`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    // 交车是结算之后的一步：交完只剩案例，案例草稿已生成就直接指过去。
    if (this.data.delivered) parts.push(this.data.caseId ? '交车已完成，可以去看本次案例' : '交车已完成，工单可以归档');
    else if (blocking.length) parts.push(`还不能交车：${blocking.map((gap) => gap.text).join('；')}`);
    else parts.push('交车资料已齐全，可以确认交车');
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance: Object.assign({
        status: this.data.delivered ? 'done' : (blocking.length ? 'blocked' : 'ready'),
        choices: this.data.delivered ? [] : (blocking.length ? ['continue'] : ['next']),
        nextLabel: '确认交车',
        hint: this.data.delivered
          ? (this.data.caseId ? '交车已完成，可以去看本次案例' : '交车已完成')
          : (blocking.length
            ? '交车资料还没齐：补齐上面列出的缺口后再确认交车'
            : '交车资料已齐全，可以确认交车')
      }, this.data.delivered ? this.assistantDoneLink() : {})
    };
  },

  // 交车完成后的下一步：有案例草稿去看案例，没有就回工单。
  assistantDoneLink() {
    if (this.data.caseId) {
      return {
        nextUrl: '/pages/case/detail/index?id=' + this.data.caseId,
        nextUrlLabel: '去看案例'
      };
    }
    return {
      nextUrl: '/pages/order/detail/index?id=' + this.data.orderId,
      nextUrlLabel: '回工单'
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求进入下一步：先按本页校验盘点，再交由页面原有的交车提交执行。
  async onAssistantAdvance(event) {
    if (this.data.delivered || !this.data.canHandover) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续补齐交车资料：补齐上面列出的缺口后再确认交车', icon: 'none' });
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
            hint: '交车资料还没齐：补齐上面列出的缺口后再确认交车'
          }
        });
        return;
      }
      // 提交仍走页面原有的「提交」：校验、交车记录与状态推进都不变。
      this.submit();
      // 页面校验没过时不会进入提交中状态，据此如实回报是否推进成功。
      const started = this.data.submitting === true || this.data.delivered === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? Object.assign({
            status: 'done',
            choices: [],
            hint: this.data.caseId ? '交车已完成，可以去看本次案例' : '交车已完成'
          }, this.assistantDoneLink())
          : { status: 'blocked', choices: ['continue'], hint: '提交没成功：请按页面提示处理后重试' }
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

  previewOwnerSignature() {
    const url = this.data.report && this.data.report.ownerSignatureUrl;
    if (url) wx.previewImage({ urls: [url] });
  },

  previewPhoto(event) {
    const clientId = event.currentTarget.dataset.id;
    const current = this.data.photos.find((photo) => photo.clientId === clientId);
    const urls = this.data.photos.map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    if (current && urls.length) wx.previewImage({ current: current.previewUrl || current.url, urls });
  },

  collectSubmitErrors() {
    const errors = [];
    const add = (key, label, message, target) => errors.push({ key, label, message, target });
    if (!this.data.diagnosisOnly && this.data.pendingItems.length && !this.data.pendingConfirmed) {
      add('pendingConfirmed', '未施工项目核对', '请核对并确认未施工 / 暂缓项目', 'handover-pending-confirm');
    }
    this.data.reportSections.forEach((section) => {
      // 自动起草的段落必须经店员核对确认才能写入交车记录；必填段落沿用原有门槛。
      if (!section.required && !section.autoDrafted) return;
      if (!String(section.value || '').trim()) {
        add(`section_${section.key}`, section.title, '请填写本段内容', `handover-section-${section.key}`);
      } else if (!section.confirmed) {
        add(`section_${section.key}`, section.title, '内容已起草，请核对后点击“确认本段”', `handover-section-${section.key}`);
      }
    });
    if (!this.data.diagnosisOnly && !this.data.warrantyConfirmed) {
      add('warrantyConfirmed', '质保告知', '请确认已向车主告知质保与后续事项', 'handover-warranty-confirm');
    }
    if (!this.data.photos.some((photo) => (photo.evidenceKind || 'delivery') === 'delivery')) {
      add('photos', '车况 / 交接照片', '请至少拍一张车况或交接照，里程/物品照不能替代', 'handover-photos');
    }
    if (this.data.photos.some((photo) => photo.uploading)) {
      add('photoUploading', '照片上传', '照片正在上传，请稍候', 'handover-photos');
    }
    if (this.data.photos.some((photo) => photo.uploadError || !photo.url)) {
      add('photoFailed', '照片上传', '请重试或删除上传失败的照片', 'handover-photos');
    }
    if (!this.data.finalMileage) {
      add('finalMileage', '交车里程', '请填写交车里程', 'handover-mileage');
    } else if (this.data.intakeMileage && Number(this.data.finalMileage) < Number(this.data.intakeMileage)) {
      add('finalMileage', '交车里程', `交车里程不能小于进店里程 ${this.data.intakeMileage} km`, 'handover-mileage');
    }
    if (!this.data.cleaned && !this.data.cleaningFromCompletion) {
      add('cleaned', '车况与物品确认', this.data.diagnosisOnly ? '请确认车辆复原和物品交接' : '请确认车辆清洁、随车物品已核对', 'handover-cleaned');
    }
    if (!this.data.settled) {
      add('settled', '费用结清', this.data.diagnosisOnly ? '请确认诊断/拆检费用已结清' : '请确认维修结算已完成', 'handover-settled');
    }
    if (!this.data.ownerConfirmed) {
      add('ownerConfirmed', '车主现场确认', '请确认车主已在现场核对并同意接车', 'handover-owner-confirm');
    }
    return errors;
  },

  validateBeforeSubmit() {
    const errors = this.collectSubmitErrors();
    if (!errors.length) return true;
    const group = this.groupForError(errors[0]);
    this.revealError(errors[0]);
    validation.showErrors(this, errors, {
      title: `交车前待完善（${errors.length}）`,
      toast: false,
      offset: group === 'report' ? this.data.sectionNavOffset + 48 : this.data.navOffset + 52,
      beforeScroll: () => this.revealError(errors[0])
    });
    this.refreshSubmitState();
    return false;
  },

  requestSubmit() {
    if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    if (this.data.submitting || this.data.delivered) return;
    if (!this.data.formUnlocked) {
      wx.showToast({ title: '请先完成上方交车准备事项', icon: 'none', duration: 2400 });
      return;
    }
    if (!this.validateBeforeSubmit()) return;
    this.showSubmitConfirm();
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    if (this.data.submitting || this.data.delivered) return;
    if (!this.validateBeforeSubmit()) return;
    this.performSubmit();
  },

  performSubmit() {
    if (this.data.submitting || this.data.delivered) return;
    const sectionValues = {};
    const aiSectionsUsed = [];
    this.data.reportSections.forEach((section) => {
      if (section.key === 'warranty') sectionValues.warrantyNote = this.data.diagnosisOnly ? '' : section.value.trim();
      else sectionValues[section.field] = section.value.trim();
      if (section.usedAi) aiSectionsUsed.push(section.key);
    });
    this.setData({ submitting: true });
    api.handover(this.data.orderId, {
      oldParts: this.data.diagnosisOnly ? 'none' : this.data.oldParts,
      cleaned: this.data.cleaned,
      settled: this.data.settled,
      note: this.data.note,
      finalMileage: Number(this.data.finalMileage),
      fuelLevel: this.data.fuelLevel.trim(),
      pendingConfirmed: this.data.diagnosisOnly || !this.data.pendingItems.length
        ? true
        : this.data.pendingConfirmed,
      warrantyConfirmed: this.data.diagnosisOnly ? true : this.data.warrantyConfirmed,
      ownerConfirmed: this.data.ownerConfirmed,
      sectionsConfirmed: true,
      aiSectionsUsed,
      ...sectionValues,
      photos: this.data.photos.map((photo) => ({
        url: photo.url,
        evidenceKind: photo.evidenceKind || 'delivery',
        caption: ''
      }))
    }).then((order) => {
      this.setData({
        delivered: true,
        submitting: false,
        order,
        report: order.report,
        caseId: order.caseDraftId || ''
      }, () => {
        if (this.draft) this.draft.clear();
      });
      wx.showToast({ title: '交车完成', icon: 'success' });
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '交车失败', icon: 'none', duration: 2600 });
    });
  },

  goCompletion() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    wx.navigateTo({ url: '/pages/completion/index?id=' + this.orderId });
  },

  goCase() {
    if (this.data.caseId) {
      wx.navigateTo({ url: '/pages/case/detail/index?id=' + this.data.caseId });
    } else {
      wx.switchTab({ url: '/pages/cases/index' });
    }
  },

  back() {
    wx.navigateBack();
  }
});
