const api = require('../../services/api');
const { DELIVERY_PENDING_REF, mergePhotos } = require('../../utils/pending-photos');
const orderDraft = require('../../utils/order-draft');
const { vehicleFieldsOf, sameAgentFields, yesNo, joinLines } = require('../../utils/agent-scene');
const tempFiles = require('../../utils/temp-files');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const { handlingLabel } = require('../../constants/precheck-report');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');
const validation = require('../../utils/form-validation');
const { handoverReadiness } = require('../../utils/handover-readiness');
const { uncheckedNoticeOf } = require('../../utils/unchecked-follow-up');
const { createApplier, emptyUndo, rememberUndoField, rememberUndoPhoto, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../utils/assistant-draft');

const OLD_PART_LABELS = { take: '全部车主带走', keep: '全部门店留存', not_applicable: '无旧件 / 不适用', mixed: '按各项目登记（混合）', none: '无旧件 / 不适用' };
const PAYMENT_LABELS = { wechat: '微信支付', alipay: '支付宝', cash: '现金', card: '刷卡', other: '其他' };
// 对话框只允许协助填写这 4 个字段；勾选确认仍由店员本人完成，事实报告段由后端自动汇总。
const ASSISTANT_FIELDS = {
  warrantyNote: { label: '质保与后续', max: 500 },
  note: { label: '补充说明', max: 2000 },
  finalMileage: { label: '交车里程', max: 20 },
  fuelLevel: { label: '交车油量', max: 30 }
};

function mileageDigits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function moneyText(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

Page({
  data: {
    orderId: '',
    order: null,
    alertPending: 0,
    alertLoading: false,
    alertError: false,
    alertNudge: false,
    report: null,
    diagnosisOnly: false,
    oldParts: 'take',
    oldPartsSummary: '',
    cleaned: false,
    cleaningDone: false,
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
    completionSummary: [],
    photos: [],
    pendingItems: [],
    uncheckedNotice: null,
    unhandledItems: [],
    reportPreviewSections: [],
    reportPreviewOpen: false,
    submitting: false,
    alertChecking: false,
    alertReviewMode: false,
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
    navOffset: 68,
    submitChecklist: [],
    submitPendingCount: 0,
    canSubmitHandover: false,
    assistantContext: { items: [], fields: [] },
    assistantApplied: null,
    agentScene: { node: 'delivery', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canHandover: perm.handoverWrite, canQuality: perm.qualityWrite });
    // 从竣工检验页返回时只刷新声明摘要与旧件去向，不覆盖顾问尚未提交的交车表单。
    if (this.data.order && this.data.orderId && !this.data.delivered) {
      api.getOrder(this.data.orderId).then((latest) => {
        const patch = {
          order: latest,
          oldParts: this.deriveOldParts(latest).value,
          oldPartsSummary: OLD_PART_LABELS[this.deriveOldParts(latest).value] || '按施工登记',
          completionSummary: this.buildCompletionSummary(latest)
        };
        this.setData(patch, () => {
          this.refreshDerivedLists();
          this.refreshReadiness(latest);
          this.refreshSubmitState();
        });
      }).catch(() => {});
    }
  },

  onUnload() {
    this._unloaded = true;
    if (this._alertScanTimer) clearTimeout(this._alertScanTimer);
    if (this._photoQueue) this._photoQueue.clear();
    if (this.draft) this.draft.flush();
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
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
    this.setData({ orderId: options.id, navOffset });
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
      const savedDeliveryPhotos = (order.photos || [])
        .filter((photo) => photo.stage === 'delivery')
        .map((photo) => Object.assign({}, photo, {
          clientId: photo.id,
          saved: true,
          uploading: false,
          uploadError: false
        }));
      const serverPendingPhotos = (order.pendingPhotos || [])
        .filter((photo) => (photo.stage || 'delivery') === 'delivery')
        .map((photo) => ({
          id: photo.id,
          photoId: photo.id,
          clientId: 'srv_pending_' + photo.id,
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          evidenceKind: photo.evidenceKind || 'delivery',
          saved: false,
          isNew: true,
          uploading: false,
          uploadError: false
        }));
      const photos = mergePhotos(savedDeliveryPhotos, serverPendingPhotos);
      const pendingItems = this.buildPendingItems(order);
      const uncheckedNotice = this.buildUncheckedNotice(order);
      const oldPartsState = this.deriveOldParts(order);
      const warrantyNote = report
        ? report.warrantyNote || ''
        : (diagnosisOnly ? '' : this.buildWarrantyDraft(order, diagnosisOnly));
      this.setData({
        order,
        report,
        diagnosisOnly,
        readiness: handoverReadiness(order),
        formUnlocked: !!order.deliveredAt || handoverReadiness(order).ready,
        oldParts: report ? report.oldParts : (diagnosisOnly ? 'none' : oldPartsState.value),
        oldPartsSummary: OLD_PART_LABELS[report ? report.oldParts : oldPartsState.value] || '按施工登记',
        cleaned: report ? !!report.cleaned : diagnosisOnly,
        cleaningDone: report ? !!report.cleaningDone : false,
        pendingConfirmed: report ? !!report.pendingConfirmed : false,
        warrantyConfirmed: report ? !!report.warrantyConfirmed : false,
        ownerConfirmed: report ? !!report.ownerConfirmed : false,
        warrantyNote,
        // 交车里程不再默认预填进店里程，按当前仪表盘实际读数填写。
        finalMileage: report && report.finalMileage ? String(report.finalMileage) : '',
        intakeMileage: mileageDigits(order.mileage || order.intakeMileage || ''),
        fuelLevel: report ? report.fuelLevel || '' : (order.fuelLevel || ''),
        note: report ? report.note || '' : '',
        completionSummary: this.buildCompletionSummary(order),
        photos,
        pendingItems,
        uncheckedNotice,
        delivered,
        caseId: order.caseDraftId || ''
      }, () => {
        this.refreshDerivedLists();
        this.refreshReadiness(order);
        const draft = options.skipDraft ? null : (this.draft && this.draft.read());
        if (draft && !delivered && !order.cancelledAt && this.applyDraftData(draft)) {
          wx.showToast({ title: '已恢复上次未提交的交车信息', icon: 'none', duration: 2000 });
        }
        this.refreshDerivedLists();
        this.refreshMileageHint();
        this.refreshSubmitState();
        this.syncAgentScene();
      });
    }).catch((error) => wx.showToast({ title: error.message || '交车信息加载失败', icon: 'none' }));
  },

  // 交车页顶部和报告预览共用的竣工结论摘要（只读引用，不重填）。
  buildCompletionSummary(order) {
    if (!order) return [];
    const finalInspection = order.finalInspection || {};
    const items = [];
    items.push({
      label: '竣工检验',
      text: finalInspection.declared || order.qualityStatus === 'passed' ? '已完成并留档' : '待完成'
    });
    const distance = finalInspection.roadTestDistanceKm !== undefined && finalInspection.roadTestDistanceKm !== null
      ? finalInspection.roadTestDistanceKm
      : order.roadTestDistanceKm;
    const result = finalInspection.roadTestResult || order.roadTestResult || '';
    if (distance !== null && distance !== undefined && distance !== '') {
      items.push({ label: '路试', text: `${distance} km${result ? ` · ${result}` : ''}` });
    } else if (result) {
      items.push({ label: '路试', text: result });
    }
    return items;
  },

  buildAgentScene() {
    const order = this.data.order || {};
    const readiness = this.data.readiness || {};
    const summary = [
      this.data.delivered ? '已交车归档' : (this.data.formUnlocked ? '前置条件已满足，可填写提车交接' : `交车前置条件还差 ${readiness.pendingCount || 0} 项`),
      this.data.finalMileage ? `交车里程 ${this.data.finalMileage} km` : '交车里程未填',
      this.data.diagnosisOnly ? '' : (this.data.warrantyConfirmed ? '质保已告知确认' : '质保告知待确认'),
      this.data.ownerConfirmed ? '车主现场确认已记录' : '车主现场确认未记录'
    ].filter(Boolean).join('；');
    const readinessText = joinLines((this.data.readinessItems || []).map((it) => {
      const label = it.label || it.name || it.title || it.key || '';
      const done = it.done !== undefined ? it.done : (it.ok !== undefined ? it.ok : it.passed);
      return `${label}${done === undefined ? '' : (done ? '（已满足）' : '（未满足）')}`;
    }));
    const fields = Object.assign(vehicleFieldsOf(order), {
      '交车里程（页面当前值）': this.data.finalMileage || '未填',
      '接车里程': this.data.intakeMileage || '未填',
      '交车油量': this.data.fuelLevel || '未填',
      '工具无遗留，随车物品已核对': yesNo(this.data.cleaned, '已勾选', '未勾选'),
      '车内外已清洁': yesNo(this.data.cleaningDone, '已勾选', '未勾选'),
      '旧件去向': this.data.oldPartsSummary || this.data.oldParts || '未填',
      '质保告知确认': yesNo(this.data.warrantyConfirmed, '已确认', '未确认'),
      '质保说明': this.data.warrantyNote || '未填',
      '已与车主逐项说明未检查/未施工项目': yesNo(this.data.pendingConfirmed, '已勾选', '未勾选'),
      '车主现场确认': yesNo(this.data.ownerConfirmed, '已确认', '未记录'),
      '交车备注（页面当前值）': this.data.note || '未填',
      '交车前置条件明细': readinessText || '无'
    });
    return {
      node: 'delivery',
      focusItem: '',
      focusField: '',
      summary,
      fields,
      ready: !!(this.data.orderId && order.id)
    };
  },

  syncAgentScene() {
    if (!this.data.orderId) return;
    const scene = this.buildAgentScene();
    const last = this.data.agentScene || {};
    if (last.summary === scene.summary && last.ready === scene.ready
      && sameAgentFields(last.fields, scene.fields)) return;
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

  refreshMileageHint() {
    const intake = mileageDigits(this.data.intakeMileage);
    const final = mileageDigits(this.data.finalMileage);
    let hint = intake ? `进店里程 ${intake} km · 请按当前仪表盘填写` : '请按当前仪表盘读数填写';
    let warn = false;
    if (final && intake && Number(final) < Number(intake)) {
      hint = `交车里程不能小于进店里程 ${intake} km`;
      warn = true;
    } else if (final && intake && final === intake) {
      hint = `进店里程 ${intake} km · 与进店相同，仅车辆确实未移动时适用`;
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
      formUnlocked: delivered || readiness.ready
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
      quality: '请先在工单顶部完成竣工检验',
      repair: '请先在工单顶部完成派工、开工和施工送检'
    };
    setTimeout(() => wx.showToast({ title: hints[action] || '请先完成该项准备', icon: 'none', duration: 2400 }), 250);
  },

  // 序列化需要缓存的交车表单内容
  serializeDraftData() {
    const photos = (this.data.photos || [])
      .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
      .map((photo) => ({ url: photo.url, previewUrl: photo.previewUrl, evidenceKind: photo.evidenceKind, clientId: photo.clientId, photoId: photo.photoId || '' }));
    const pendingPhotos = (this.data.photos || [])
      .filter((photo) => !photo.saved && !photo.url && photo.localPath)
      .map((photo) => ({
        localPath: photo.localPath, previewUrl: photo.previewUrl || photo.localPath,
        evidenceKind: photo.evidenceKind, clientId: photo.clientId
      }));
    return {
      cleaned: this.data.cleaned,
      cleaningDone: this.data.cleaningDone,
      pendingConfirmed: this.data.pendingConfirmed,
      warrantyConfirmed: this.data.warrantyConfirmed,
      ownerConfirmed: this.data.ownerConfirmed,
      warrantyNote: this.data.warrantyNote,
      finalMileage: this.data.finalMileage,
      fuelLevel: this.data.fuelLevel,
      note: this.data.note,
      photos,
      pendingPhotos
    };
  },

  // 把本地未提交内容合并回页面（不覆盖已交车的服务端数据；旧草稿中的报告段落不再恢复）
  applyDraftData(draft) {
    const payload = draft && draft.payload;
    if (!payload) return false;
    const patch = {};
    ['cleaned', 'cleaningDone', 'pendingConfirmed', 'warrantyConfirmed', 'ownerConfirmed', 'warrantyNote', 'finalMileage', 'fuelLevel', 'note'].forEach((key) => {
      if (payload[key] !== undefined && payload[key] !== this.data[key]) patch[key] = payload[key];
    });
    // 兼容旧草稿：若旧草稿只把质保存在段落数组里，取回质保文字（不带回逐段确认状态）。
    if (patch.warrantyNote === undefined && !String(this.data.warrantyNote || '').trim() && Array.isArray(payload.sections)) {
      const legacyWarranty = payload.sections.find((section) => section && section.key === 'warranty');
      if (legacyWarranty && legacyWarranty.value) patch.warrantyNote = legacyWarranty.value;
    }
    const draftPhotos = payload.photos || [];
    if (draftPhotos.length) {
      const toAdd = draftPhotos.filter((photo) => !this.data.photos.some((item) => item.url === photo.url || (photo.clientId && item.clientId === photo.clientId)));
      if (toAdd.length) {
        patch.photos = this.data.photos.concat(toAdd.map((photo) => ({
          clientId: photo.clientId || ('hd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
          photoId: photo.photoId || '',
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
      if (this.draft && this.draft.markApplied) this.draft.markApplied();
      if (missingPending) wx.showToast({ title: `有 ${missingPending} 张照片没能恢复，请重新拍摄`, icon: 'none', duration: 2600 });
      return false;
    }
    this.setData(patch, () => {
      (patch.photos || []).filter((photo) => photo.localPath && !photo.url && photo.uploading).forEach((photo) => this.enqueueUpload(photo));
      this.refreshDerivedLists();
      this.refreshMileageHint();
      this.refreshSubmitState();
    });
    if (this.draft && this.draft.markApplied) this.draft.markApplied();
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
    return lines.length ? lines.join('\n') : '具体质保范围与期限以门店和车主实际确认为准。';
  },

  // 与后端 derivedOldParts 对齐：交车页只读展示施工登记的旧件去向，不再提供会被后端打回的选择按钮。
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
    const allWorks = order.works || order.repairWorks || [];
    if (!allWorks.length) return { value: 'take', fixed: false };
    if (allRepairLines.length && !partsLineIds.size) return { value: 'not_applicable', fixed: true };
    const works = allWorks.filter((work) => partsLineIds.has(work.quoteLineId));
    if (!works.length) return { value: 'not_applicable', fixed: true };
    const statuses = new Set(works.map((work) => work.oldPartsStatus).filter(Boolean));
    if (statuses.size > 1) return { value: 'mixed', fixed: true };
    const only = [...statuses][0];
    if (only === 'not_applicable' && works.every((work) => work.oldPartsStatus === 'not_applicable')) {
      return { value: 'not_applicable', fixed: true };
    }
    return { value: ['take', 'keep', 'not_applicable'].includes(only) ? only : 'take', fixed: true };
  },

  buildPendingItems(order) {
    const items = [];
    const push = (key, name, statusText, reason) => {
      if (!name || items.some((entry) => entry.name === name && entry.statusText === statusText)) return;
      items.push({ key, name, statusText, reason: reason || '' });
    };
    (order.inspectionItems || []).forEach((item) => {
      if (item.result === 'abnormal' && item.handling === 'observe') {
        push('observe_' + item.id, item.name, handlingLabel('observe'), item.note);
      }
    });
    const works = order.works || order.repairWorks || [];
    (order.quotes || []).filter((quote) => quote.status === 'confirmed').forEach((quote) => {
      (quote.lines || []).forEach((line) => {
        if ((line.kind || 'repair') !== 'repair') return;
        if (['defer', 'reject'].includes(line.decision)) {
          push('decision_' + line.id, line.name, line.decision === 'defer' ? '车主暂缓' : '车主选择不做', line.decisionNote);
        } else if ((line.decision || 'agree') === 'agree') {
          const done = works.some((work) => work.quoteLineId === line.id && work.completedAt);
          if (!done && works.length) push('unfinished_' + line.id, line.name, '本次未施工', line.decisionNote);
        }
      });
    });
    const rejected = (order.quotes || []).filter((quote) => quote.status === 'rejected' && quote.kind === 'supplement')
      .concat(order.supplements || []);
    const seenRejected = new Set();
    rejected.forEach((quote) => {
      if (!quote || quote.status !== 'rejected' || seenRejected.has(quote.id)) return;
      seenRejected.add(quote.id);
      (quote.lines || []).forEach((line) => {
        push('rejected_' + line.id, line.name, '本次不施工', quote.reason || quote.rejectionReason);
      });
    });
    return items;
  },

  buildUncheckedNotice(order) {
    return uncheckedNoticeOf(order);
  },

  // 合并「未检查/待补检」与「未施工/暂缓/观察」为一张清单，交车前只需核对说明一次。
  refreshDerivedLists() {
    const order = this.data.order || {};
    const pendingItems = this.buildPendingItems(order);
    const unhandledItems = pendingItems.slice();
    const progress = order.uncheckedProgress;
    const ackStatus = order.uncheckedAckStatus || '';
    if (progress && Array.isArray(progress.items)) {
      progress.items.forEach((item) => {
        if (!item || item.status === 'done') return;
        const statusText = ackStatus === 'acknowledged' ? '未检查' : (item.statusLabel || '未检查');
        const key = `${item.name}::${statusText}`;
        if (unhandledItems.some((entry) => `${entry.name}::${entry.statusText}` === key)) return;
        unhandledItems.push({
          key: 'unchecked_' + (item.id || item.name),
          name: item.name,
          statusText,
          reason: item.reason || item.note || ''
        });
      });
    }
    const report = this.data.report;
    const reportPreviewSections = this.buildReportPreviewSections(order, report, unhandledItems);
    this.setData({
      pendingItems,
      unhandledItems,
      uncheckedNotice: this.buildUncheckedNotice(order),
      reportPreviewSections
    });
  },

  formatUnprocessedBody(items, diagnosisOnly) {
    if (diagnosisOnly) return '';
    return items.length
      ? items.map((item) => `· ${item.name}（${item.statusText}）${item.reason ? `：${item.reason}` : ''}`).join('\n')
      : '本次无未检查、未施工或暂缓项目。';
  },

  buildReportPreviewSections(order, report, unhandledItems) {
    if (report) {
      return [
        { key: 'completed', title: '已完成项目', body: report.completedItems || '本段无内容。' },
        { key: 'quality', title: '竣工检验与路试', body: report.reworkQuality || '本段无内容。' },
        { key: 'unprocessed', title: '本次未处理与未检查项', body: report.unprocessed || '本次无未检查、未施工或暂缓项目。' },
        { key: 'warranty', title: '质保与后续', body: report.warrantyNote || this.data.warrantyNote || '本段无内容。' },
        { key: 'settlement', title: '费用与结算说明', body: report.settlementNote || '本段无内容。' }
      ];
    }
    const works = order.works || order.repairWorks || [];
    const done = [];
    const pending = [];
    (order.quotes || []).filter((quote) => quote.status === 'confirmed').forEach((quote) => {
      (quote.lines || []).forEach((line) => {
        if ((line.kind || 'repair') !== 'repair' || (line.decision || 'agree') !== 'agree') return;
        const work = works.find((entry) => entry.quoteLineId === line.id);
        if (work && work.completedAt) {
          done.push(`· ${line.name}${work.note ? `：${work.note}` : '：已完成施工，具体记录以本单施工档案为准'}`);
        } else {
          pending.push(line.name);
        }
      });
    });
    const summary = this.buildCompletionSummary(order);
    const roadItem = summary.find((entry) => entry.label === '路试');
    const settlement = order.settlement || {};
    const hasDiscount = Number(settlement.inspectionDiscount) || Number(settlement.otherDiscount);
    const warrantyBody = this.data.diagnosisOnly ? '' : (this.data.warrantyNote || this.buildWarrantyDraft(order, false));
    return [
      { key: 'completed', title: '已完成项目', body: (done.length ? done.join('\n') : '· 暂无已登记完工的施工项目') + (pending.length ? `\n待人工核对：${pending.join('、')}` : '') },
      {
        key: 'quality',
        title: '竣工检验与路试',
        body: [
          `竣工检验：${order.qualityStatus === 'passed' || (order.finalInspection && order.finalInspection.declared) ? '已记录竣工检验通过' : '未记录'}`,
          order.qualityNote ? `检验说明：${order.qualityNote}` : '',
          `路试记录：${roadItem ? roadItem.text : '本次未单独记录路试结论'}`,
          `返工记录：${order.reworkCount ? `本单登记返工 ${order.reworkCount} 次` : '本单未登记返工'}`
        ].filter(Boolean).join('\n')
      },
      { key: 'unprocessed', title: '本次未处理与未检查项', body: this.formatUnprocessedBody(unhandledItems || [], this.data.diagnosisOnly) },
      { key: 'warranty', title: '质保与后续', body: warrantyBody || '按门店质保政策执行。' },
      {
        key: 'settlement',
        title: '费用与结算说明',
        body: [
          settlement.kind === 'diagnosis_only' ? '本次为诊断/拆检费用结算。' : '',
          `应收 ${moneyText(settlement.due)} 元，实收 ${moneyText(settlement.paid)} 元，支付方式：${PAYMENT_LABELS[settlement.paymentMethod] || settlement.paymentMethod || '待补充'}。`,
          hasDiscount ? `优惠：检测减免 ${moneyText(settlement.inspectionDiscount)} 元，其他优惠 ${moneyText(settlement.otherDiscount)} 元${settlement.discountReason ? `（${settlement.discountReason}）` : ''}。` : ''
        ].filter(Boolean).join('\n')
      }
    ];
  },

  toggleReportPreview() {
    this.setData({
      reportPreviewOpen: !this.data.reportPreviewOpen,
      reportPreviewSections: this.buildReportPreviewSections(this.data.order || {}, this.data.report, this.data.unhandledItems)
    });
  },

  setOldParts() {
    // 旧件去向由施工登记决定，交车页不再手工改写。
  },

  toggleCleaned() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ cleaned: !this.data.cleaned }, () => this.refreshSubmitState());
    if (this.data.cleaned) validation.clearFieldError(this, 'cleaned');
    if (this.draft) this.draft.schedule();
  },

  toggleCleaningDone() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ cleaningDone: !this.data.cleaningDone }, () => this.refreshSubmitState());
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
        key: 'warrantyNote',
        label: '质保与后续',
        message: '请先核对或填写质保与后续注意事项，再确认已告知车主',
        target: 'handover-warranty-note'
      }], { title: '质保说明待完善' });
      return;
    }
    const warrantyConfirmed = !this.data.warrantyConfirmed;
    this.setData({ warrantyConfirmed }, () => {
      this.refreshSubmitState();
      if (this.draft) this.draft.schedule();
    });
    if (warrantyConfirmed) validation.clearFieldError(this, 'warrantyConfirmed');
  },

  toggleOwnerConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    const ownerConfirmed = !this.data.ownerConfirmed;
    const patch = { ownerConfirmed };
    // 仅诊断提车单：确认车主核对复原与物品交接即代表复原已完成，物品核对随确认一并记为已完成。
    if (this.data.diagnosisOnly && ownerConfirmed) patch.cleaned = true;
    this.setData(patch, () => this.refreshSubmitState());
    if (ownerConfirmed) validation.clearFieldError(this, 'ownerConfirmed');
    if (this.draft) this.draft.schedule();
  },

  // 预警按当前填写的交车里程判断：与进店里程相同时提醒核对。
  scanAlerts() {
    if (!this.selectComponent) return;
    const panel = this.selectComponent('#ai-alerts');
    if (!panel) {
      if (this.alertScanRetried) return;
      this.alertScanRetried = true;
      setTimeout(() => this.scanAlerts(), 200);
      return;
    }
    panel.scan({ finalMileage: this.data.finalMileage });
  },

  onAlertsRescan() {
    this.scanAlerts();
  },

  onMarketScan() {
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.scanMarket === 'function') panel.scanMarket({ finalMileage: this.data.finalMileage });
  },

  onAlertState(event) {
    const detail = (event && event.detail) || {};
    this.setData({
      alertPending: Number(detail.pending) || 0,
      alertLoading: !!detail.loading,
      alertError: !!detail.hasError,
      alertNudge: !!detail.nudge
    });
  },

  openAiAlerts() {
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.openPanel === 'function') panel.openPanel();
  },

  onFieldInput(event) {
    if (this.data.delivered || this.data.submitting) return;
    const field = event.currentTarget.dataset.field;
    let value = event.detail.value;
    if (field === 'finalMileage') value = mileageDigits(value);
    const patch = { [field]: value, alertReviewMode: false };
    if (field === 'warrantyNote') {
      patch.warrantyNote = value;
    }
    this.setData(patch, () => {
      if (field === 'warrantyNote' && this.data.reportPreviewSections.length) {
        this.setData({ reportPreviewSections: this.buildReportPreviewSections(this.data.order || {}, this.data.report, this.data.unhandledItems) });
      }
      if (field === 'finalMileage') this.refreshMileageHint();
      this.refreshSubmitState();
    });
    validation.clearOnInput(this, event);
    if (field === 'warrantyNote') validation.clearFieldError(this, 'warrantyNote');
    if (this.draft) this.draft.schedule();
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.locate(this, error, {
      offset: this.data.navOffset + 52,
      beforeScroll: () => this.revealError(error)
    });
  },

  revealError() {},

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
    return api.uploadImage(photo.localPath, 'delivery', {
      orderId: this.data.orderId,
      stage: 'delivery',
      pendingRef: DELIVERY_PENDING_REF,
      evidenceKind: photo.evidenceKind || 'delivery'
    }).then((uploaded) => {
      this.updatePhoto(photo.clientId, {
        url: uploaded.url,
        previewUrl: uploaded.previewUrl || uploaded.url,
        photoId: uploaded.id || '',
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
    const removeLocal = () => {
      this.setData({ photos: this.data.photos.filter((item) => item.clientId !== clientId) }, () => this.refreshSubmitState());
      if (this.draft) this.draft.schedule();
    };
    if (photo && photo.photoId) {
      api.deletePendingPhoto(this.data.orderId, photo.photoId)
        .then(removeLocal)
        .catch((error) => wx.showToast({ title: error.message || '删除照片失败，请重试', icon: 'none' }));
      return;
    }
    removeLocal();
  },

  // ---------- 悬浮 AI 对话框：只协助填写里程油量、质保说明与补充说明，勾选确认由店员本人完成 ----------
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
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  assistantFieldKey(rawKey) {
    const key = String(rawKey || '');
    if (key === 'warranty' || key === 'warrantySummary') return 'warrantyNote';
    if (Object.prototype.hasOwnProperty.call(ASSISTANT_FIELDS, key)) return key;
    return '';
  },

  buildAssistantContext() {
    const keys = this.data.diagnosisOnly
      ? ['note', 'finalMileage', 'fuelLevel']
      : ['warrantyNote', 'note', 'finalMileage', 'fuelLevel'];
    return {
      plate: (this.data.order || {}).plate || '',
      items: [],
      fields: keys.map((key) => ({
        key,
        label: ASSISTANT_FIELDS[key].label,
        value: String(this.data[key] || '').slice(0, ASSISTANT_FIELDS[key].max)
      }))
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
    (undo.fields || []).forEach((entry) => {
      const key = this.assistantFieldKey(entry && entry.path);
      if (!key) return;
      const raw = String(entry.value == null ? '' : entry.value);
      patch[key] = raw;
      names.push(ASSISTANT_FIELDS[key].label);
    });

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
        if (this.data.reportPreviewSections.length) {
          this.setData({ reportPreviewSections: this.buildReportPreviewSections(this.data.order || {}, this.data.report, this.data.unhandledItems) });
        }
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

  applyAssistantConflict(conflict, messageId) {
    const key = this.assistantFieldKey(conflict && conflict.field);
    const value = String(conflict && conflict.value || '').trim();
    if (!key || !value) return '这条内容已失效或该段由系统自动汇总，不能由对话框改写';
    const undo = this.assistantUndoOf(messageId || '');
    rememberUndoField(undo, key, String(this.data[key] || ''));
    this.setData({ [key]: key === 'finalMileage' ? mileageDigits(value) : value }, () => {
      this.refreshMileageHint();
      this.refreshSubmitState();
      if (this.draft) this.draft.schedule();
    });
    validation.clearFieldError(this, key);
    return '';
  },

  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const plain = {};
    const receipts = [];
    const factSectionKeys = new Set(['completedItems', 'reworkQuality', 'unprocessed', 'settlementNote', 'completed', 'quality', 'unprocessed', 'settlement']);
    const resolveKey = (rawKey) => this.assistantFieldKey(rawKey);

    (result.fields || []).forEach((draft) => {
      if (!draft) return;
      const key = resolveKey(draft.key);
      if (!key) {
        if (factSectionKeys.has(draft.key)) applier.addSkipped('已完成、检验、未处理与费用段由系统自动汇总，未手工改写');
        return;
      }
      const meta = ASSISTANT_FIELDS[key];
      applier.field({
        label: meta.label,
        key,
        value: key === 'finalMileage' ? mileageDigits(draft.value) : String(draft.value == null ? '' : draft.value).slice(0, meta.max),
        current: this.data[key],
        same: key === 'finalMileage' ? (a, b) => mileageDigits(a) === mileageDigits(b) : undefined,
        originIndex: draft.sourceIndex,
        write: (next) => {
          rememberUndoField(undo, key, String(this.data[key] || ''));
          plain[key] = key === 'finalMileage' ? mileageDigits(next) : next;
        }
      });
    });

    (result.corrections || []).forEach((fix) => {
      if (!fix) return;
      const key = resolveKey(fix.key || fix.field);
      if (!key) return;
      const label = ASSISTANT_FIELDS[key].label;
      const value = String(fix.value == null ? '' : fix.value).trim();
      const current = String(this.data[key] || '');
      if (!value || value === current) {
        applier.addSkipped(`${label}（与页面记录一致，未改动）`);
        return;
      }
      rememberUndoField(undo, key, current);
      plain[key] = key === 'finalMileage' ? mileageDigits(value) : value.slice(0, ASSISTANT_FIELDS[key].max);
      receipts.push(correctionReceipt('correct', label, current ? `原来是「${current}」` : '原来未填', `现在是「${plain[key]}」`, fix.reason));
    });

    (result.removals || []).forEach((entry) => {
      if (!entry) return;
      const key = resolveKey(entry.key || entry.field);
      if (!key) return;
      const label = ASSISTANT_FIELDS[key].label;
      const current = String(this.data[key] || '');
      if (!current) {
        applier.addSkipped(`${label}（页面本来就没有内容）`);
        return;
      }
      rememberUndoField(undo, key, current);
      plain[key] = '';
      receipts.push(correctionReceipt('remove', label, `原来是「${current}」`, '已清空', entry.reason));
    });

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
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  assistantGaps() {
    const gaps = [];
    if (this.data.delivered) return gaps;
    const readiness = this.data.readiness;
    if (!this.data.formUnlocked && readiness && !readiness.ready) {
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

  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项交车内容`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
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

  async onAssistantAdvance(event) {
    if (this.data.delivered || !this.data.canHandover) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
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
      this.submit();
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
    if (!this.data.diagnosisOnly && this.data.unhandledItems.length && !this.data.pendingConfirmed) {
      add('pendingConfirmed', '未处理项目说明', '请确认已向车主说明本次未检查、未施工或暂缓项目', 'handover-pending-confirm');
    }
    if (!this.data.diagnosisOnly) {
      if (!String(this.data.warrantyNote || '').trim()) {
        add('warrantyNote', '质保与后续', '请核对或填写质保与后续注意事项', 'handover-warranty-note');
      } else if (!this.data.warrantyConfirmed) {
        add('warrantyConfirmed', '质保告知', '请确认已向车主告知质保与后续事项', 'handover-warranty-confirm');
      }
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
      add('finalMileage', '交车里程', '请按仪表盘填写交车里程', 'handover-mileage');
    } else if (this.data.intakeMileage && Number(this.data.finalMileage) < Number(this.data.intakeMileage)) {
      add('finalMileage', '交车里程', `交车里程不能小于进店里程 ${this.data.intakeMileage} km`, 'handover-mileage');
    }
    if (!this.data.diagnosisOnly && !this.data.cleaned) {
      add('cleaned', '物品与工具核对', '请确认工具无遗留、随车物品已核对', 'handover-cleaned');
    }
    if (!this.data.ownerConfirmed) {
      add('ownerConfirmed', '车主现场确认', '请确认车主已在现场核对并同意接车', 'handover-owner-confirm');
    }
    return errors;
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
        : '信息已齐全，可确认交车'
    });
  },

  validateBeforeSubmit() {
    const errors = this.collectSubmitErrors();
    if (!errors.length) return true;
    validation.showErrors(this, errors, {
      title: `交车前待完善（${errors.length}）`,
      toast: false,
      offset: this.data.navOffset + 52,
      beforeScroll: () => this.revealError(errors[0])
    });
    this.refreshSubmitState();
    return false;
  },

  // 页面直接确认交车，不再弹一次重复汇总弹窗。
  requestSubmit() {
    this.submit();
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    if (this.data.submitting || this.data.delivered) return;
    if (!this.data.formUnlocked) {
      wx.showToast({ title: '请先完成上方交车准备事项', icon: 'none', duration: 2400 });
      return;
    }
    if (!this.validateBeforeSubmit()) return;
    this.runHandoverAlertCheck();
  },

  // 确认交车时才跑 AI 预警：无待处理预警直接交车，有问题打开抽屉由店员决定继续或返回修改。
  runHandoverAlertCheck() {
    this.setData({ submitting: true, alertChecking: true, alertReviewMode: false });
    if (wx.showLoading) wx.showLoading({ title: 'AI 检查中…', mask: true });
    Promise.resolve().then(() => api.scanOrderAlerts(this.data.orderId, { finalMileage: this.data.finalMileage }))
      .then((view) => {
        if (wx.hideLoading) wx.hideLoading();
        const pending = Number(view && view.counts && view.counts.pending) || 0;
        const panel = this.selectComponent && this.selectComponent('#ai-alerts');
        if (pending > 0) {
          this.setData({ submitting: false, alertChecking: false, alertReviewMode: true }, () => {
            if (panel && typeof panel.presentReview === 'function') {
              panel.presentReview(view);
            } else if (panel) {
              panel.applyView(view);
              panel.openPanel();
            }
          });
          return;
        }
        if (panel && typeof panel.applyView === 'function') {
          panel.applyView(view);
          if (typeof panel.notifyState === 'function') panel.notifyState();
        }
        this.setData({ submitting: false, alertChecking: false }, () => this.performSubmit());
      })
      .catch((error) => {
        if (wx.hideLoading) wx.hideLoading();
        this.setData({ submitting: false, alertChecking: false, alertReviewMode: false });
        wx.showModal({
          title: 'AI 检查未完成',
          content: ((error && error.message) || '网络异常') + '，还未交车。',
          confirmText: '直接交车',
          cancelText: '返回修改',
          success: (res) => {
            if (res && res.confirm) this.performSubmit();
          }
        });
      });
  },

  onAlertReviewProceed() {
    if (this.data.submitting || this.data.delivered) return;
    const panel = this.selectComponent && this.selectComponent('#ai-alerts');
    if (panel && typeof panel.closePanel === 'function') panel.closePanel();
    this.setData({ alertReviewMode: false });
    this.performSubmit();
  },

  performSubmit() {
    if (this.data.submitting || this.data.delivered) return;
    const diagnosisOnly = this.data.diagnosisOnly;
    const oldParts = diagnosisOnly ? 'none' : this.deriveOldParts(this.data.order || {}).value;
    this.setData({ submitting: true, alertChecking: false, alertReviewMode: false });
    api.handover(this.data.orderId, {
      oldParts: oldParts || this.data.oldParts || 'not_applicable',
      cleaned: diagnosisOnly ? true : this.data.cleaned,
      cleaningDone: this.data.cleaningDone,
      // 结算状态由后端按结算单核验并写入，页面不再勾选“已结算”。
      settled: true,
      note: (this.data.note || '').trim(),
      finalMileage: Number(this.data.finalMileage),
      fuelLevel: (this.data.fuelLevel || '').trim(),
      pendingConfirmed: diagnosisOnly || !this.data.unhandledItems.length ? true : this.data.pendingConfirmed,
      warrantyConfirmed: diagnosisOnly ? true : this.data.warrantyConfirmed,
      ownerConfirmed: this.data.ownerConfirmed,
      sectionsConfirmed: true,
      warrantyNote: diagnosisOnly ? '' : this.data.warrantyNote.trim(),
      photos: this.data.photos.map((photo) => Object.assign({
        url: photo.url,
        evidenceKind: photo.evidenceKind || 'delivery',
        caption: ''
      }, photo.photoId ? { id: photo.photoId } : {}))
    }).then((order) => {
      const unhandledItems = this.data.unhandledItems;
      this.setData({
        delivered: true,
        submitting: false,
        order,
        report: order.report,
        caseId: order.caseDraftId || '',
        reportPreviewOpen: true,
        reportPreviewSections: this.buildReportPreviewSections(order || this.data.order, order.report || this.data.report, unhandledItems)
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
