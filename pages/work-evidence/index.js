const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');

const GROUPS = [
  { kind: 'old_part', label: '旧件', actionText: '拍旧件', hint: '更换下来的配件；无旧件时在上方说明', partsOnly: true, required: true },
  { kind: 'new_part', label: '新件 / 配件身份', actionText: '拍新件', hint: '包装、品牌型号或零件号清晰可辨', partsOnly: true, required: true },
  { kind: 'finish', label: '完工效果', actionText: '拍完工', hint: '本项目完成后的状态与验证结果', required: true },
  { kind: 'before', label: '施工前', actionText: '拍施工前', hint: '选填，保留拆装前状态' },
  { kind: 'assembly', label: '装配过程', actionText: '拍装配', hint: '选填，关键装配或修复过程' },
  { kind: 'torque', label: '扭矩 / 标记', actionText: '拍扭矩', hint: '选填，按车型和工艺需要留存' }
];

function sourceLabel(value) {
  return { store: '门店提供', customer: '车主自带', other: '其他来源' }[value] || '';
}

Page({
  data: {
    orderId: '',
    order: null,
    items: [],
    canWrite: false,
    locked: false,
    loading: true
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canWrite: perm.repairWrite });
  },

  onLoad(options) {
    this._photoQueue = createPhotoUploadQueue((job) => this.runUpload(job), 3);
    this.setData({ orderId: options.id });
    this.draft = orderDraft.create(this, {
      node: 'work',
      getOrder: () => this.data.order,
      isLocked: () => this.data.locked,
      customSnapshot: () => this.serializeDraftItems()
    });
    this.loadOrder();
  },

  onUnload() {
    this._unloaded = true;
    if (this._photoQueue) this._photoQueue.clear();
    if (this.draft) this.draft.flush();
  },

  nextWorkAiToken(quoteLineId) {
    this._workAiTokens = this._workAiTokens || {};
    const token = (this._workAiTokens[quoteLineId] || 0) + 1;
    this._workAiTokens[quoteLineId] = token;
    return token;
  },

  isWorkAiCurrent(quoteLineId, token) {
    return !this._unloaded && this._workAiTokens && this._workAiTokens[quoteLineId] === token;
  },

  onBack() {
    wx.navigateBack();
  },

  loadOrder() {
    return api.getOrder(this.data.orderId).then((order) => {
      const perm = refreshPermissions(this);
      const locked = !!(order.deliveredAt || order.cancelledAt
        || order.qualityStatus === 'passed'
        || (order.settlement && order.settlement.status === 'settled'));
      const quotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
      const lines = quotes
        .slice()
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        .reduce((result, quote) => result.concat((quote.lines || [])
          .filter((line) => (line.kind || 'repair') === 'repair')
          .filter((line) => (line.decision || 'agree') === 'agree')), []);
      const items = lines.map((line) => this.makeItem(order, line, perm.repairWrite && !locked));
      this.setData({ order, items, locked, loading: false }, () => {
        const draft = this.draft && this.draft.read();
        if (draft && !locked && !order.deliveredAt && !order.cancelledAt && this.applyDraftItems(draft)) {
          wx.showToast({ title: '已恢复上次未保存的施工记录', icon: 'none', duration: 2000 });
        }
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '施工记录加载失败', icon: 'none' });
    });
  },

  makeItem(order, line, editable) {
    const work = (order.works || []).find((item) => item.quoteLineId === line.id) || {};
    // work.id 为空时不能匹配未分配的预检照片（那些照片的 workId 同样可能为空）。
    const photos = work.id
      ? (order.photos || []).filter((photo) => photo.workId === work.id)
      : [];
    const supplyType = line.supplyType || (line.partInfo && line.partInfo.supplyType) || 'service';
    const groups = GROUPS.filter((group) => !group.partsOnly || supplyType === 'parts').map((group) => {
      const groupPhotos = photos.filter((photo) => (photo.evidenceKind || 'finish') === group.kind);
      return Object.assign({}, group, {
        required: supplyType === 'parts' ? group.required : group.kind === 'finish',
        photos: groupPhotos.map((photo) => Object.assign({}, photo, {
          clientId: photo.id,
          isNew: false,
          saved: true,
          uploading: false
        }))
      });
    });
    const missing = [];
    if (!String(work.note || '').trim()) missing.push('施工说明');
    if (!work.completedAt) missing.push('逐项完工确认');
    if (!photos.some((photo) => photo.evidenceKind === 'finish')) missing.push('完工照');
    if (supplyType === 'parts') {
      if (!photos.some((photo) => photo.evidenceKind === 'new_part')) missing.push('新件照');
      if (!['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) missing.push('旧件去向');
      if (!photos.some((photo) => photo.evidenceKind === 'old_part')
        && !(work.oldPartsStatus === 'not_applicable' && String(work.oldPartsNote || '').trim())) {
        missing.push('旧件照或无旧件原因');
      }
    }
    const partText = supplyType === 'parts'
      ? ['含配件', sourceLabel(line.partSource || (line.partInfo && line.partInfo.partSource)), line.partBrand, line.partModel, line.warranty ? '质保：' + line.warranty : '']
        .filter(Boolean).join(' · ')
      : '';
    const reworking = order.qualityStatus === 'rework' && !order.repairCompletedAt;
    return {
      quoteLineId: line.id,
      name: line.name,
      qty: line.qty,
      supplyType,
      reworking,
      partText,
      note: work.note || '',
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsNote: work.oldPartsNote || '',
      completedAt: work.completedAt || null,
      editable: editable && (!work.completedAt || reworking),
      saving: false,
      aiNoteLoading: false,
      auditLoading: false,
      aiSuggestedNote: '',
      aiMessage: '',
      aiError: false,
      auditMissing: [],
      photoChecks: [],
      visionMessage: '',
      groups,
      missing,
      missingText: missing.join('、')
    };
  },

  // 序列化需要缓存的施工项内容：仅用户填写的说明/旧件信息 + 已上传但未保存的照片 url
  serializeDraftItems() {
    const result = [];
    this.data.items.forEach((item) => {
      const unsavedPhotos = (item.groups || []).reduce((acc, group) => acc.concat(
        (group.photos || [])
          .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
          .map((photo) => ({ kind: group.kind, url: photo.url, previewUrl: photo.previewUrl, clientId: photo.clientId }))
      ), []);
      const hasContent = unsavedPhotos.length
        || String(item.note || '').trim()
        || String(item.oldPartsNote || '').trim()
        || item.oldPartsStatus;
      if (hasContent) {
        result.push({
          quoteLineId: item.quoteLineId,
          note: item.note || '',
          oldPartsStatus: item.oldPartsStatus || '',
          oldPartsNote: item.oldPartsNote || '',
          photos: unsavedPhotos
        });
      }
    });
    return { items: result };
  },

  // 按 quoteLineId 把本地未保存内容合并回服务端生成的 items（不覆盖已保存项）
  applyDraftItems(draft) {
    const list = (draft && draft.payload && draft.payload.items) || [];
    if (!list.length) return false;
    const byId = new Map(list.map((entry) => [entry.quoteLineId, entry]));
    let changed = false;
    const nextItems = this.data.items.map((item) => {
      const saved = byId.get(item.quoteLineId);
      if (!saved) return item;
      const patch = {};
      if (saved.note !== undefined && saved.note !== item.note) { patch.note = saved.note; changed = true; }
      if (saved.oldPartsStatus !== undefined && saved.oldPartsStatus !== item.oldPartsStatus) { patch.oldPartsStatus = saved.oldPartsStatus; changed = true; }
      if (saved.oldPartsNote !== undefined && saved.oldPartsNote !== item.oldPartsNote) { patch.oldPartsNote = saved.oldPartsNote; changed = true; }
      const draftPhotos = saved.photos || [];
      if (draftPhotos.length) {
        const groups = (item.groups || []).map((group) => {
          const toAdd = draftPhotos.filter((ph) => ph.kind === group.kind)
            .filter((ph) => !group.photos.some((p) => p.url === ph.url || (ph.clientId && p.clientId === ph.clientId)));
          if (!toAdd.length) return group;
          changed = true;
          return Object.assign({}, group, {
            photos: group.photos.concat(toAdd.map((ph) => ({
              clientId: ph.clientId || ('draft_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
              url: ph.url,
              previewUrl: ph.previewUrl || ph.url,
              localPath: '',
              evidenceKind: group.kind,
              isNew: true,
              saved: false,
              uploading: false,
              uploadError: false
            })))
          });
        });
        patch.groups = groups;
      }
      return Object.keys(patch).length ? Object.assign({}, item, patch) : item;
    });
    const anyChanged = nextItems.some((it, index) => it !== this.data.items[index]);
    if (anyChanged) this.setData({ items: nextItems });
    if (this.draft) this.draft.markApplied();
    return anyChanged;
  },

  updateItem(index, patch, callback) {
    this.setData(Object.keys(patch).reduce((result, key) => {
      result[`items[${index}].${key}`] = patch[key];
      return result;
    }, {}), () => {
      this.refreshLocalAudit(index);
      if (this.draft) this.draft.schedule();
      if (callback) callback();
    });
  },

  refreshLocalAudit(index) {
    const item = this.data.items[index];
    if (!item || (!item.auditMissing.length && !item.photoChecks.length && !item.visionMessage)) return;
    const missing = this.computeLocalAudit(item).missing;
    if (JSON.stringify(missing) !== JSON.stringify(item.auditMissing)) {
      this.setData({ [`items[${index}].auditMissing`]: missing });
    }
  },

  onNoteInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.updateItem(index, {
      note: event.detail.value,
      aiSuggestedNote: '',
      aiMessage: '',
      aiError: false
    });
  },

  applyWorkNoteSuggestion(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || !item.aiSuggestedNote) return;
    this.updateItem(index, {
      note: item.aiSuggestedNote,
      aiSuggestedNote: '',
      aiMessage: '已采用，请核对后保存',
      aiError: false
    });
  },

  computeLocalAudit(item) {
    const missing = [];
    const photos = (item.groups || []).reduce((result, group) => result.concat(group.photos
      .filter((photo) => photo.url && !photo.uploadError)
      .map((photo) => ({ ...photo, evidenceKind: group.kind }))), []);
    if (!String(item.note || '').trim()) missing.push('施工说明');
    if (!photos.some((photo) => photo.evidenceKind === 'finish')) missing.push('完工照');
    if (item.supplyType === 'parts') {
      if (!photos.some((photo) => photo.evidenceKind === 'new_part')) missing.push('新件照');
      if (!['take', 'keep', 'not_applicable'].includes(item.oldPartsStatus)) missing.push('旧件去向');
      if (!photos.some((photo) => photo.evidenceKind === 'old_part')
        && !(item.oldPartsStatus === 'not_applicable' && String(item.oldPartsNote || '').trim())) {
        missing.push('旧件照或无旧件原因');
      }
    }
    return { missing };
  },

  workAiPayload(item, action) {
    return {
      action,
      quoteLineId: item.quoteLineId,
      note: item.note || '',
      oldPartsStatus: item.oldPartsStatus || '',
      oldPartsNote: item.oldPartsNote || '',
      photos: this.collectPhotos(item).concat((item.groups || []).reduce((result, group) => result.concat(group.photos
        .filter((photo) => photo.saved && photo.url)
        .map((photo) => ({
          clientId: photo.clientId,
          id: photo.id || photo.clientId,
          saved: true,
          url: photo.url,
          evidenceKind: group.kind
        }))), []))
    };
  },

  generateWorkNote(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving || item.aiNoteLoading) return;
    if (item.auditLoading) return;
    const seq = this.nextWorkAiToken(item.quoteLineId);
    this.updateItem(index, { aiNoteLoading: true, aiError: false });
    api.workAi(this.data.orderId, this.workAiPayload(item, 'note')).then((result) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]
        || this.data.items[index].quoteLineId !== item.quoteLineId) return;
      if (!result || !result.note) throw new Error('暂时无法生成，请直接填写');
      this.updateItem(index, {
        aiSuggestedNote: result.note,
        aiNoteLoading: false,
        aiMessage: '',
        aiError: false
      });
    }).catch((error) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]) return;
      this.updateItem(index, {
        aiNoteLoading: false,
        aiMessage: error.message || '暂时无法生成，请直接手工填写',
        aiError: true
      });
    });
  },

  auditWorkEvidence(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || item.saving || item.auditLoading || item.aiNoteLoading) return;
    if (item.groups.some((group) => group.photos.some((photo) => photo.uploading))) {
      wx.showToast({ title: '照片正在上传，请稍候', icon: 'none' });
      return;
    }
    const seq = this.nextWorkAiToken(item.quoteLineId);
    this.updateItem(index, { auditLoading: true, aiMessage: '', aiError: false });
    api.workAi(this.data.orderId, this.workAiPayload(item, 'audit')).then((result) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]
        || this.data.items[index].quoteLineId !== item.quoteLineId) return;
      const current = this.data.items[index];
      const local = this.computeLocalAudit(current);
      const checks = (result.photoChecks || []).map((check) => Object.assign({}, check, {
        statusText: check.clear === false ? '建议补拍' : (check.clear === true ? '画面可辨' : '需人工核对')
      }));
      this.updateItem(index, {
        auditLoading: false,
        auditMissing: local.missing,
        completionPending: !current.completedAt,
        photoChecks: checks,
        visionMessage: result.visionMessage || ''
      });
    }).catch((error) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]) return;
      this.updateItem(index, {
        auditLoading: false,
        aiMessage: error.message || '检查暂时不可用，请按页面缺项人工核对',
        aiError: true
      });
    });
  },

  onOldPartsNote(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.updateItem(index, { oldPartsNote: event.detail.value });
  },

  setOldParts(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, { oldPartsStatus: event.currentTarget.dataset.value });
  },

  findGroup(item, kind) {
    return (item.groups || []).find((group) => group.kind === kind);
  },

  choosePhoto(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const kind = event.currentTarget.dataset.kind;
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    wx.chooseMedia({
      count: 6,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = res.tempFiles || [];
        const currentItem = this.data.items[index];
        const groupIndex = currentItem ? currentItem.groups.findIndex((group) => group.kind === kind) : -1;
        if (groupIndex < 0 || !currentItem.editable) return;
        const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const queued = files.map((file, fileIndex) => ({
          clientId: `new_${batchId}_${fileIndex}`,
          url: '',
          previewUrl: file.tempFilePath,
          localPath: file.tempFilePath,
          evidenceKind: kind,
          isNew: true,
          saved: false,
          uploading: true,
          uploadError: false
        }));
        // 必须读取回调时的最新列表，连续两次选图也不能覆盖前一批。
        const currentPhotos = this.data.items[index].groups[groupIndex].photos;
        this.setData({ [`items[${index}].groups[${groupIndex}].photos`]: currentPhotos.concat(queued) });
        if (this.draft) this.draft.schedule();
        queued.forEach((photo) => this.enqueueUpload(index, kind, photo));
      }
    });
  },

  enqueueUpload(itemIndex, kind, photo) {
    if (!this._photoQueue) return;
    this._photoQueue.enqueue(photo.clientId, { itemIndex, kind, photo });
  },

  updatePhotoById(itemIndex, kind, photoId, patch) {
    if (this._unloaded) return false;
    const item = this.data.items[itemIndex];
    const groupIndex = item ? item.groups.findIndex((group) => group.kind === kind) : -1;
    if (groupIndex < 0) return false;
    const photos = item.groups[groupIndex].photos;
    if (!photos.some((entry) => entry.clientId === photoId)) return false;
    const nextPhotos = photos.map((entry) => entry.clientId === photoId ? Object.assign({}, entry, patch) : entry);
    this.setData({ [`items[${itemIndex}].groups[${groupIndex}].photos`]: nextPhotos }, () => {
      this.refreshLocalAudit(itemIndex);
      if (this.draft) this.draft.schedule();
    });
    return true;
  },

  runUpload(job) {
    const { itemIndex, kind, photo } = job;
    return api.uploadImage(photo.localPath, 'repair').then((uploaded) => {
      this.updatePhotoById(itemIndex, kind, photo.clientId, {
        url: uploaded.url,
        previewUrl: uploaded.previewUrl || uploaded.url,
        uploading: false,
        uploadError: false
      });
    }).catch((error) => {
      const stillExists = this.updatePhotoById(itemIndex, kind, photo.clientId, {
        uploading: false,
        uploadError: true
      });
      if (stillExists) wx.showToast({ title: error.message || '图片上传失败', icon: 'none' });
    });
  },

  retryUpload(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const kind = event.currentTarget.dataset.kind;
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[itemIndex];
    const group = item && this.findGroup(item, kind);
    const photo = group && group.photos.find((entry) => entry.clientId === photoId);
    if (!item || item.saving || !photo || !photo.localPath || photo.uploading) return;
    this.updatePhotoById(itemIndex, kind, photoId, { uploading: true, uploadError: false });
    this.enqueueUpload(itemIndex, kind, photo);
  },

  removePhoto(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const kind = event.currentTarget.dataset.kind;
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[itemIndex];
    if (!item || item.saving) return;
    const groupIndex = item.groups.findIndex((group) => group.kind === kind);
    const group = item.groups[groupIndex];
    const photo = group.photos.find((entry) => entry.clientId === photoId);
    if (!photo || photo.saved) return;
    if (this._photoQueue) this._photoQueue.cancel(photoId);
    const photos = group.photos.filter((entry) => entry.clientId !== photoId);
    this.setData({ [`items[${itemIndex}].groups[${groupIndex}].photos`]: photos }, () => {
      this.refreshLocalAudit(itemIndex);
      if (this.draft) this.draft.schedule();
    });
  },

  previewPhoto(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const kind = event.currentTarget.dataset.kind;
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[itemIndex];
    const group = item && this.findGroup(item, kind);
    if (!group) return;
    const urls = group.photos.map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    const current = group.photos.find((photo) => photo.clientId === photoId);
    if (!current || !urls.length) return;
    wx.previewImage({ current: current.previewUrl || current.url, urls });
  },

  collectPhotos(item) {
    return item.groups.reduce((result, group) => result.concat(group.photos
      // 已保存图片由服务端按施工项保留，不随每次说明修改重复提交。
      .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
      .map((photo) => ({
        url: photo.url,
        evidenceKind: group.kind,
        caption: ''
      }))), []);
  },

  saveItem(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const complete = event.currentTarget.dataset.complete === true || event.currentTarget.dataset.complete === 'true';
    const item = this.data.items[index];
    if (!item || item.saving || !item.editable) return;
    if (item.groups.some((group) => group.photos.some((photo) => photo.uploading))) {
      wx.showToast({ title: '图片正在上传，请稍候', icon: 'none' });
      return;
    }
    if (item.groups.some((group) => group.photos.some((photo) => photo.uploadError))) {
      wx.showToast({ title: '有图片上传失败，请重试或删除', icon: 'none' });
      return;
    }
    if (complete && !String(item.note || '').trim()) {
      wx.showToast({ title: '请填写实际施工说明', icon: 'none' });
      return;
    }
    if (complete && item.supplyType === 'parts' && item.oldPartsStatus === 'not_applicable'
      && !String(item.oldPartsNote || '').trim()) {
      wx.showToast({ title: '请填写无旧件 / 不适用原因', icon: 'none' });
      return;
    }

    this.updateItem(index, { saving: true });
    api.saveWorkEvidence(this.data.orderId, {
      quoteLineId: item.quoteLineId,
      note: item.note,
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      complete,
      photos: this.collectPhotos(item)
    }).then((order) => {
      const refreshed = this.makeItem(order, this.findLine(order, item.quoteLineId), true);
      const items = this.data.items.slice();
      items[index] = refreshed;
      this.setData({ order, items }, () => {
        if (this.draft) this.draft.flush();
      });
      wx.showToast({ title: complete ? '本项已完工' : '记录已保存', icon: 'success' });
    }).catch((error) => {
      this.updateItem(index, { saving: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none', duration: 2600 });
    });
  },

  findLine(order, quoteLineId) {
    for (const quote of order.quotes || []) {
      const line = (quote.lines || []).find((entry) => entry.id === quoteLineId);
      if (line) return line;
    }
    return { id: quoteLineId, name: '维修项目', supplyType: 'service' };
  }
});
