const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const { handlingLabel } = require('../../constants/precheck-report');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');

const OLD_PART_LABELS = { take: '全部车主带走', keep: '全部门店留存', not_applicable: '无旧件 / 不适用', mixed: '按各项目登记（混合）' };
const REPORT_SECTION_DEFS = [
  { key: 'completed', field: 'completedItems', title: '已完成项目', hint: '按实际施工记录说明完成内容和待核对项', required: true, max: 2000 },
  { key: 'quality', field: 'reworkQuality', title: '返工与质量记录', hint: '如实保留返工、质检和未解决事项', required: true, max: 2000 },
  { key: 'unprocessed', field: 'unprocessed', title: '本次未处理', hint: '暂缓、拒绝和暂时不用管项目需逐项列明', required: true, max: 2000 },
  { key: 'warranty', field: 'warrantyNote', title: '质保与后续', hint: '只写实际已告知车主的质保和注意事项', required: true, max: 500 },
  { key: 'settlement', field: 'settlementNote', title: '费用与结算说明', hint: '金额以结算单为准，这里只补充说明', required: true, max: 2000 }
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
    settled: false,
    pendingConfirmed: false,
    warrantyConfirmed: false,
    ownerConfirmed: false,
    warrantyNote: '',
    finalMileage: '',
    fuelLevel: '',
    note: '',
    reportSections: [],
    reportConfirmedCount: 0,
    reportRequiredCount: 4,
    aiUsedSections: [],
    photos: [],
    pendingItems: [],
    submitting: false,
    delivered: false,
    caseId: '',
    canHandover: false,
    canQuality: false
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canHandover: perm.handoverWrite, canQuality: perm.qualityWrite });
    // 从竣工补录页返回时只刷新声明摘要，不覆盖顾问尚未提交的交车表单。
    if (this.data.order && this.data.orderId && !this.data.delivered) {
      api.getOrder(this.data.orderId).then((latest) => {
        this.setData({
          order: Object.assign({}, this.data.order, {
            qualityStatus: latest.qualityStatus,
            finalInspection: latest.finalInspection
          })
        });
      }).catch(() => {});
    }
  },

  onUnload() {
    this._unloaded = true;
    if (this._photoQueue) this._photoQueue.clear();
    if (this.draft) this.draft.flush();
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

  onLoad(options) {
    this._photoQueue = createPhotoUploadQueue((job) => this.runUpload(job), 3);
    this.setData({ orderId: options.id });
    this.draft = orderDraft.create(this, {
      node: 'handover',
      getOrder: () => this.data.order,
      isLocked: () => this.data.delivered,
      customSnapshot: () => this.serializeDraftData()
    });
    api.getOrder(options.id).then((order) => {
      const diagnosisOnly = !!(order.settlement && order.settlement.kind === 'diagnosis_only');
      const report = order.report || null;
      const delivered = !!order.deliveredAt;
      const photos = (order.photos || [])
        .filter((photo) => photo.stage === 'delivery')
        .map((photo) => Object.assign({}, photo, {
          clientId: photo.id,
          saved: true,
          uploading: false,
          uploadError: false
        }));
      const pendingItems = this.buildPendingItems(order);
      const oldPartsState = this.deriveOldParts(order);
      this.setData({
        order,
        report,
        diagnosisOnly,
        oldParts: report ? report.oldParts : (diagnosisOnly ? 'none' : oldPartsState.value),
        oldPartsSummary: OLD_PART_LABELS[oldPartsState.value] || '请在施工留证中登记',
        oldPartsFixed: report ? report.oldParts === 'not_applicable' : oldPartsState.fixed,
        cleaned: report ? !!report.cleaned : false,
        settled: report ? !!report.settled : false,
        pendingConfirmed: report ? !!report.pendingConfirmed : false,
        warrantyConfirmed: report ? !!report.warrantyConfirmed : false,
        ownerConfirmed: report ? !!report.ownerConfirmed : false,
        warrantyNote: report ? report.warrantyNote || '' : '',
        finalMileage: report
          ? (report.finalMileage ? String(report.finalMileage) : '')
          : mileageDigits(order.mileage),
        fuelLevel: report ? report.fuelLevel || '' : (order.fuelLevel || ''),
        note: report ? report.note : '',
        aiUsedSections: report && Array.isArray(report.aiSectionsUsed) ? report.aiSectionsUsed : [],
        reportSections: this.buildReportSections(order, report, diagnosisOnly),
        photos,
        pendingItems,
        delivered,
        caseId: order.caseDraftId || ''
      }, () => {
        const draft = this.draft && this.draft.read();
        if (draft && !delivered && !order.cancelledAt && this.applyDraftData(draft)) {
          wx.showToast({ title: '已恢复上次未提交的交车信息', icon: 'none', duration: 2000 });
        }
      });
    }).catch((error) => wx.showToast({ title: error.message || '交车信息加载失败', icon: 'none' }));
  },

  // 序列化需要缓存的交车表单内容
  serializeDraftData() {
    const photos = (this.data.photos || [])
      .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
      .map((photo) => ({ url: photo.url, previewUrl: photo.previewUrl, evidenceKind: photo.evidenceKind, clientId: photo.clientId }));
    const sections = (this.data.reportSections || []).map((section) => ({
      key: section.key,
      value: section.value,
      confirmed: section.confirmed,
      usedAi: section.usedAi,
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
      photos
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
    if (!Object.keys(patch).length) {
      if (this.draft) this.draft.markApplied();
      return false;
    }
    this.setData(patch);
    if (this.draft) this.draft.markApplied();
    return true;
  },

  buildReportSections(order, report, diagnosisOnly) {
    return REPORT_SECTION_DEFS.filter((definition) => {
      return !diagnosisOnly || definition.key === 'settlement';
    }).map((definition) => {
      const value = report
        ? (report[definition.field] || (definition.key === 'warranty' ? report.warrantyNote : ''))
        : (definition.key === 'warranty' ? '' : '');
      const historicalMissing = !!report && !value;
      return {
        ...definition,
        value,
        confirmed: !!report,
        historicalMissing,
        aiLoading: false,
        draft: '',
        draftReason: '',
        draftIsLocal: false,
        message: '',
        error: false,
        usedAi: !!(report && Array.isArray(report.aiSectionsUsed) && report.aiSectionsUsed.includes(definition.key))
      };
    });
  },

  syncReportSummary(sections) {
    const required = sections.length;
    const confirmed = sections.filter((section) => section.confirmed && String(section.value || '').trim()).length;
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
    });
  },

  onReportSectionInput(event) {
    if (this.data.delivered || this.data.submitting) return;
    const index = Number(event.currentTarget.dataset.index);
    const section = this.data.reportSections[index];
    const patch = {
      value: event.detail.value,
      confirmed: false,
      message: event.detail.value ? '内容已修改，请重新采用本段' : '',
      error: false
    };
    if (section.key === 'warranty') {
      this.updateReportSection(index, patch);
      this.setData({ warrantyNote: event.detail.value, warrantyConfirmed: false });
    } else {
      this.updateReportSection(index, patch);
    }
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
      error: false
    });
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

  setOldParts(event) {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ oldParts: event.currentTarget.dataset.value });
    if (this.draft) this.draft.schedule();
  },

  toggleCleaned() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ cleaned: !this.data.cleaned });
    if (this.draft) this.draft.schedule();
  },

  toggleSettled() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ settled: !this.data.settled });
    if (this.draft) this.draft.schedule();
  },

  togglePendingConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ pendingConfirmed: !this.data.pendingConfirmed });
    if (this.draft) this.draft.schedule();
  },

  toggleWarrantyConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    if (!this.data.warrantyNote.trim()) {
      wx.showToast({ title: '请先填写实际质保与后续注意事项', icon: 'none' });
      return;
    }
    this.setData({ warrantyConfirmed: !this.data.warrantyConfirmed });
    if (this.draft) this.draft.schedule();
  },

  toggleOwnerConfirmed() {
    if (this.data.delivered || this.data.submitting) return;
    this.setData({ ownerConfirmed: !this.data.ownerConfirmed });
    if (this.draft) this.draft.schedule();
  },

  onFieldInput(event) {
    if (this.data.delivered || this.data.submitting) return;
    const field = event.currentTarget.dataset.field;
    let value = event.detail.value;
    if (field === 'finalMileage') value = mileageDigits(value);
    const patch = { [field]: value };
    this.setData(patch);
    if (this.draft) this.draft.schedule();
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
        this.setData({ photos: this.data.photos.concat(photos) });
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
    this.setData({ photos: this.data.photos.filter((item) => item.clientId !== clientId) });
    if (this.draft) this.draft.schedule();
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

  submit() {
    if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
    if (this.data.submitting || this.data.delivered) return;
    if (!this.data.cleaned || !this.data.settled) {
      wx.showToast({ title: this.data.diagnosisOnly ? '请先确认车辆复原和费用结清' : '请先确认车辆清洁、物品核对和结算', icon: 'none' });
      return;
    }
    if (!this.data.finalMileage) {
      wx.showToast({ title: '请填写交车里程', icon: 'none' });
      return;
    }
    if (!this.data.photos.some((photo) => (photo.evidenceKind || 'delivery') === 'delivery')) {
      wx.showToast({ title: '请至少拍一张车况或交接照，里程/物品照不能替代', icon: 'none', duration: 2400 });
      return;
    }
    if (this.data.photos.some((photo) => photo.uploading)) {
      wx.showToast({ title: '照片正在上传，请稍候', icon: 'none' });
      return;
    }
    if (this.data.photos.some((photo) => photo.uploadError || !photo.url)) {
      wx.showToast({ title: '请重试或删除上传失败的照片', icon: 'none' });
      return;
    }
    if (!this.data.ownerConfirmed) {
      wx.showToast({ title: '请确认车主已在现场核对并同意接车', icon: 'none' });
      return;
    }
    if (!this.data.diagnosisOnly) {
      if (!this.data.pendingConfirmed) {
        wx.showToast({ title: '请先核对并确认未施工 / 暂缓项目', icon: 'none' });
        return;
      }
    }
    const unconfirmedSection = this.data.reportSections.find((section) => {
      return !section.confirmed || !String(section.value || '').trim();
    });
    if (unconfirmedSection) {
      wx.showToast({ title: `请逐段填写并采用“${unconfirmedSection.title}”`, icon: 'none', duration: 2400 });
      return;
    }
    if (!this.data.diagnosisOnly) {
      if (!this.data.warrantyNote.trim()) {
        wx.showToast({ title: '请填写质保与后续注意事项', icon: 'none' });
        return;
      }
      if (!this.data.warrantyConfirmed) {
        wx.showToast({ title: '请确认已向车主告知质保与后续事项', icon: 'none' });
        return;
      }
    }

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
      pendingConfirmed: this.data.diagnosisOnly ? true : this.data.pendingConfirmed,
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
