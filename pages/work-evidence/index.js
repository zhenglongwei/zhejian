const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { refreshPermissions, ensurePermission, can, rolesOf, PERMISSIONS } = require('../../constants/permissions');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');
const validation = require('../../utils/form-validation');
const { workNeedsActionBasis, workRequiresFinishPhoto, generatedWorkNote } = require('../../constants/completion-checks');
const { allowedPhotoKinds, photoKindLabel } = require('../../constants/work-assist');
const { cleanStation, effectiveFinishPhoto, shareableFinishPhoto } = require('../../constants/work-evidence');

const ACTION_BASIS_OPTIONS = [
  { value: 'confirmed_fault', label: '检测确认故障', hint: '沿用检查 / 拆检依据' },
  { value: 'replaced_recovered', label: '处理后恢复，未鉴定故障件', hint: '只记录恢复结果' },
  { value: 'owner_request', label: '车主要求更换 / 升级', hint: '预防性更换或车主要求' },
  { value: 'other', label: '其他情况', hint: '补充实际原因' }
];
const ACTION_BASIS_LABELS = Object.fromEntries(ACTION_BASIS_OPTIONS.map((option) => [option.value, option.label]));

// 没有预检异常依据时按项目类型给出默认处理依据，店员可在卡片上修改
function defaultActionBasis(line) {
  if (!workNeedsActionBasis(line)) return '';
  if (/修复|翻新|重装/.test(String(line && line.name || ''))) return 'replaced_recovered';
  return 'owner_request';
}

const GROUPS = [
  { kind: 'finish', label: '完工照', actionText: '拍完工照', required: true, primary: true },
  { kind: 'new_part', label: '新件 / 配件标识', actionText: '拍新件', required: true, primary: true, partsOnly: true },
  { kind: 'old_part', label: '旧件照', actionText: '拍旧件', required: true, primary: true, partsOnly: true, alternative: 'orNote' },
  { kind: 'assembly', label: '装配 / 修复过程', actionText: '拍过程', optional: true },
  { kind: 'torque', label: '扭矩 / 标记（如适用）', actionText: '拍扭矩/标记', optional: true },
  { kind: 'before', label: '施工前状态', actionText: '拍施工前', optional: true, hiddenUpload: true }
];

function sourceLabel(value) {
  return { store: '门店提供', customer: '车主自带', other: '其他来源' }[value] || '';
}

function normalizedItemName(value) {
  return String(value || '').replace(/[\s·、，,。/\\-]/g, '');
}

function isDiagnosisLine(line) {
  return line.kind === 'inspection' || /深度诊断|深度检测|诊断|拆检/.test(String(line.name || ''));
}

function findNotePlaceholder(value) {
  const text = String(value || '');
  const pattern = /待(?:补充|补填|补齐|补拍|填写|填|确认|核实|核对|完善|登记|记录|说明|检测|验证)|请(?:在此|自行|根据实际|补充|填写)|此处(?:填写|补充|记录)|TODO|TBD/ig;
  let match;
  while ((match = pattern.exec(text))) {
    const prefix = text.slice(Math.max(0, match.index - 8), match.index);
    if (/(?:无|没|没有|暂无|不存在|无需|无须|不需|不用)(?:其他|其它|任何|额外|新增)?$/.test(prefix)
      || /(?:无需|无须|不需|不用|暂无|无)等$/.test(prefix)) continue;
    return match[0];
  }
  return '';
}

function relatedItemName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  return shorter.length >= 4 && (a.includes(shorter) || b.includes(shorter));
}

// 只自动带出有明确预检异常和本次处理结论的项目。
// 名称匹配或报价照片关联只是定位依据，不能把“处理后恢复”推定为“已确诊故障”。
function suggestedActionBasis(order, line) {
  const items = Array.isArray(order.inspectionItems) ? order.inspectionItems : [];
  if (!items.length) return { value: '', item: null };
  const targetName = normalizedItemName(line.name);
  const quotePhotoId = line.evidence && line.evidence.photoId;
  const photoItemIds = new Set((order.photos || [])
    .filter((photo) => photo.id === quotePhotoId && photo.inspectionItemId)
    .map((photo) => photo.inspectionItemId));
  const candidates = items.filter((item) => {
    return photoItemIds.has(item.id) || relatedItemName(targetName, normalizedItemName(item.name));
  });
  const confirmed = candidates.find((item) => {
    return item.result === 'abnormal' && item.handling === 'now';
  });
  return confirmed ? { value: 'confirmed_fault', item: confirmed } : { value: '', item: null };
}

// 深度诊断/拆检没有独立照片库：可能挂在检查项、后续补检或报价依据上。
// 这里只聚合已有只读依据，不把它们混入本项待上传/待保存的施工照片。
function buildBeforeEvidence(order, line) {
  const photos = Array.isArray(order.photos) ? order.photos : [];
  const photoById = new Map(photos.map((photo) => [photo.id, photo]));
  const items = Array.isArray(order.inspectionItems) ? order.inspectionItems : [];
  const targetName = normalizedItemName(line.name);
  const matchedItemIds = new Set(items
    .filter((item) => relatedItemName(targetName, normalizedItemName(item.name)))
    .map((item) => item.id));
  const diagnosisItemIds = new Set(items
    .filter((item) => /深度诊断|深度检测|诊断|拆检/.test(String(item.name || '') + String(item.groupName || '')))
    .map((item) => item.id));
  const quoteLines = (order.quotes || []).reduce((result, quote) => result.concat(quote.lines || []), []);
  const evidenceIds = [];
  const addPhotoId = (photoId) => {
    if (photoId && !evidenceIds.includes(photoId)) evidenceIds.push(photoId);
  };
  const addQuoteLine = (quoteLine, diagnose) => {
    if (!quoteLine) return;
    const sameLine = quoteLine.id === line.id
      || (targetName && targetName === normalizedItemName(quoteLine.name));
    if (!sameLine && !diagnose) return;
    addPhotoId(quoteLine.evidence && quoteLine.evidence.photoId);
  };

  addQuoteLine(line, isDiagnosisLine(line));
  quoteLines.forEach((quoteLine) => {
    const diagnose = isDiagnosisLine(quoteLine);
    addQuoteLine(quoteLine, diagnose);
  });
  items.forEach((item) => {
    if (matchedItemIds.has(item.id) || diagnosisItemIds.has(item.id)) addPhotoId(item.photoId);
  });

  const candidates = evidenceIds.map((id) => photoById.get(id)).filter(Boolean);
  photos.forEach((photo) => {
    if (photo.workId) return;
    const stage = photo.stage || 'intake';
    if (!['intake', 'inspect'].includes(stage) && photo.evidenceKind !== 'before') return;
    if (matchedItemIds.has(photo.inspectionItemId) || diagnosisItemIds.has(photo.inspectionItemId)) {
      candidates.push(photo);
    }
  });

  const seen = new Set();
  return candidates.filter((photo) => {
    const key = photo.id || photo.url;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((photo) => ({
    id: photo.id,
    url: photo.url,
    previewUrl: photo.previewUrl || photo.url,
    caption: photo.caption || photo.bodyPart || '检查 / 拆检照片'
  }));
}

Page({
  data: {
    orderId: '',
    order: null,
    items: [],
    canWrite: false,
    locked: false,
    oldPartsBulkStatus: '',
    oldPartsBulkText: '',
    oldPartsBulkApplying: false,
    showNextStep: false,
    nextStepLabel: '下一步：完工送检',
    completing: false,
    loading: true,
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    noteFocus: null,
    assist: {
      loading: false,
      scanned: false,
      canAssist: false,
      canDecide: false,
      drafting: false,
      message: '',
      gaps: [],
      history: [],
      showHistory: false
    },
    attribution: {
      expanded: false,
      uploading: false,
      attributing: false,
      visionUsed: false,
      message: '',
      tray: [],
      pickerClientId: '',
      pickerLineId: '',
      pickerKind: '',
      pickerLines: [],
      pickerKinds: []
    }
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
    if (this.__formErrorFocusTimer) clearTimeout(this.__formErrorFocusTimer);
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
        this.refreshOldPartsBulk();
        const draft = this.draft && this.draft.read();
        if (draft && !locked && !order.deliveredAt && !order.cancelledAt && this.applyDraftItems(draft)) {
          wx.showToast({ title: '已恢复上次未保存的施工记录', icon: 'none', duration: 2000 });
        }
        this.refreshNextStep();
        this.refreshAssist().then(() => this.maybeAutoDraftNotes());
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '施工记录加载失败', icon: 'none' });
    });
  },

  // 全部项目完工后给出唯一的下一步动作，避免店员自己回工单详情找入口
  refreshNextStep() {
    const order = this.data.order || {};
    const items = this.data.items || [];
    const reworkSince = order.qualityStatus === 'rework' && order.qualityCheckedAt
      ? Number(order.qualityCheckedAt)
      : 0;
    const allCompleted = items.length > 0 && items.every((item) => {
      const completedAt = Number(item.completedAt || 0);
      if (!completedAt) return false;
      return !reworkSince || completedAt >= reworkSince;
    });
    this.setData({
      showNextStep: allCompleted && !this.data.locked && this.data.canWrite
        && !['pending', 'passed'].includes(order.qualityStatus),
      nextStepLabel: reworkSince ? '下一步：返工送检' : '下一步：完工送检'
    });
  },

  submitForQuality() {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    if (this.data.completing || !this.data.showNextStep) return;
    if (this.data.items.some((item) => item.saving)) {
      wx.showToast({ title: '有项目正在提交，请稍候', icon: 'none' });
      return;
    }
    this.setData({ completing: true });
    api.completeRepair(this.data.orderId).then(() => {
      wx.showToast({ title: '已提交质检', icon: 'success' });
      setTimeout(() => this.backToOrder(), 500);
    }).catch((error) => {
      this.setData({ completing: false });
      wx.showToast({ title: error.message || '提交失败', icon: 'none', duration: 2600 });
    });
  },

  backToOrder() {
    const pages = getCurrentPages();
    const previous = pages.length > 1 ? pages[pages.length - 2] : null;
    if (previous && previous.route === 'pages/order/detail/index') {
      wx.navigateBack();
      return;
    }
    wx.redirectTo({ url: '/pages/order/detail/index?id=' + this.data.orderId });
  },

  makeItem(order, line, editable) {
    const work = (order.works || []).find((item) => item.quoteLineId === line.id) || {};
    // work.id 为空时不能匹配未分配的预检照片（那些照片的 workId 同样可能为空）。
    const photos = work.id
      ? (order.photos || []).filter((photo) => photo.workId === work.id)
      : [];
    const oldPartPhotoIds = Array.isArray(work.oldPartPhotoIds) ? work.oldPartPhotoIds : [];
    const oldPartReferences = (order.photos || [])
      .filter((photo) => oldPartPhotoIds.includes(photo.id) && ['intake', 'inspect'].includes(photo.stage))
      .map((photo) => ({
        ...photo,
        clientId: photo.id,
        saved: true,
        referenced: true,
        uploading: false,
        uploadError: false
      }));
    const supplyType = line.supplyType || (line.partInfo && line.partInfo.supplyType) || 'service';
    // 留证门槛放宽：纯工时项目可免完工照；同工位连续施工的项目可共用一张完工照。
    const requiresFinish = workRequiresFinishPhoto(line);
    const station = cleanStation(work.station);
    const sharedFinish = work.id && work.sharedFinishPhotoId
      ? effectiveFinishPhoto(order.photos || [], order.works || [], work)
      : null;
    const stationOptions = [...new Set((order.works || []).map((item) => cleanStation(item.station)).filter(Boolean))];
    const hasOwnFinish = photos.some((photo) => photo.evidenceKind === 'finish');
    const shareCandidate = requiresFinish && !hasOwnFinish && !sharedFinish
      ? shareableFinishPhoto(order.photos || [], order.works || [], { workId: work.id || '', station })
      : null;
    const groups = GROUPS.filter((group) => !group.partsOnly || supplyType === 'parts').map((group) => {
      const groupPhotos = photos.filter((photo) => (photo.evidenceKind || 'finish') === group.kind);
      const savedPhotos = groupPhotos.map((photo) => Object.assign({}, photo, {
        clientId: photo.id,
        isNew: false,
        saved: true,
        uploading: false
      }));
      if (group.kind === 'old_part') savedPhotos.push(...oldPartReferences);
      if (group.kind === 'finish' && sharedFinish) {
        savedPhotos.push(Object.assign({}, sharedFinish, {
          clientId: sharedFinish.id,
          isNew: false,
          saved: true,
          shared: true,
          uploading: false,
          uploadError: false
        }));
      }
      return Object.assign({}, group, {
        required: group.kind === 'finish' ? requiresFinish : (supplyType === 'parts' ? !!group.required : false),
        photos: savedPhotos,
        visiblePhotos: savedPhotos.slice(0, 3),
        hiddenPhotoCount: Math.max(0, savedPhotos.length - 3),
        expanded: false
      });
    });
    const beforePhotos = buildBeforeEvidence(order, line);
    const oldPartCandidates = beforePhotos
      .filter((photo) => photo.stage !== 'repair')
      .filter((photo) => !oldPartPhotoIds.includes(photo.id))
      .map((photo) => ({
        id: photo.id,
        previewUrl: photo.previewUrl || photo.url,
        caption: photo.caption || '检查照片',
        selected: false
      }));
    const missing = [];
    if (findNotePlaceholder(work.note)) missing.push('施工说明中的待补内容');
    if (!work.completedAt) missing.push('逐项完工确认');
    if (requiresFinish && !hasOwnFinish && !sharedFinish) missing.push('完工照');
    if (supplyType === 'parts') {
      if (!photos.some((photo) => photo.evidenceKind === 'new_part')) missing.push('新件照');
      if (!['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) missing.push('旧件去向');
      if (!photos.some((photo) => photo.evidenceKind === 'old_part') && !oldPartReferences.length
        && work.oldPartsStatus !== 'not_applicable') {
        missing.push('旧件依据或选择无旧件');
      }
    }
    const partText = supplyType === 'parts'
      ? ['含配件', sourceLabel(line.partSource || (line.partInfo && line.partInfo.partSource)), line.partBrand, line.partModel, line.warranty ? '质保：' + line.warranty : '']
        .filter(Boolean).join(' · ')
      : '';
    const reworking = order.qualityStatus === 'rework' && !order.repairCompletedAt;
    const canSuggestBasis = editable && (!work.completedAt || reworking);
    const suggestedBasis = canSuggestBasis ? suggestedActionBasis(order, line) : { value: '', item: null };
    const defaultBasis = canSuggestBasis && !work.actionBasis && !suggestedBasis.value
      ? defaultActionBasis(line)
      : '';
    const actionBasis = work.actionBasis || suggestedBasis.value || defaultBasis;
    const actionBasisSourceName = suggestedBasis.item
      ? (suggestedBasis.item.bodyPart || suggestedBasis.item.name || '')
      : '';
    return {
      quoteLineId: line.id,
      workId: work.id || '',
      name: line.name,
      qty: line.qty,
      supplyType,
      requiresFinish,
      station,
      stationOptions,
      shareCandidate: shareCandidate ? {
        photoId: shareCandidate.photo.id,
        url: shareCandidate.photo.previewUrl || shareCandidate.photo.url,
        sourceName: shareCandidate.source.name || '',
        station: cleanStation(shareCandidate.source.station)
      } : null,
      reworking,
      partText,
      note: work.note || '',
      generatedNote: generatedWorkNote(line),
      noteExpanded: false,
      moreToolsExpanded: false,
      needsActionBasis: workNeedsActionBasis(line),
      actionBasis,
      actionBasisLabel: ACTION_BASIS_LABELS[actionBasis] || '',
      actionBasisNote: work.actionBasisNote || '',
      actionBasisOptions: ACTION_BASIS_OPTIONS,
      actionBasisExpanded: false,
      actionBasisAuto: !work.actionBasis && !!actionBasis,
      actionBasisDefault: !!defaultBasis,
      actionBasisSourceName,
      actionBasisAutoText: work.actionBasis
        ? ''
        : (suggestedBasis.value
          ? `已按预检异常“${actionBasisSourceName}”带出，可修改`
          : (defaultBasis ? '未发现预检异常依据，默认带出，可修改' : '')),
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsNote: work.oldPartsNote || '',
      completedAt: work.completedAt || null,
      editable: editable && (!work.completedAt || reworking),
      saving: false,
      aiNoteLoading: false,
      noteDraft: null,
      noteDraftBusy: false,
      auditLoading: false,
      aiMessage: '',
      aiError: false,
      auditMissing: [],
      showAudit: false,
      photoChecks: [],
      visionMessage: '',
      groups,
      oldPartPhotoIds,
      oldPartCandidates,
      showOldPartPicker: false,
      beforePhotos,
      showBeforeEvidence: false,
      showExtraPhotos: false,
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
        || String(item.actionBasis || '')
        || String(item.actionBasisNote || '').trim()
        || String(item.oldPartsNote || '').trim()
        || (item.oldPartPhotoIds || []).length
        || String(item.station || '').trim()
        || item.oldPartsStatus;
      if (hasContent) {
        result.push({
          quoteLineId: item.quoteLineId,
          note: item.note || '',
          actionBasis: item.actionBasis || '',
          actionBasisNote: item.actionBasisNote || '',
          actionBasisAuto: !!item.actionBasisAuto,
          actionBasisDefault: !!item.actionBasisDefault,
          actionBasisAutoText: item.actionBasisAutoText || '',
          oldPartPhotoIds: item.oldPartPhotoIds || [],
          oldPartsStatus: item.oldPartsStatus || '',
          oldPartsNote: item.oldPartsNote || '',
          station: item.station || '',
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
      if (saved.actionBasis !== undefined && saved.actionBasis !== item.actionBasis) {
        patch.actionBasis = saved.actionBasis;
        patch.actionBasisLabel = ACTION_BASIS_LABELS[saved.actionBasis] || '';
        changed = true;
      }
      if (saved.actionBasisNote !== undefined && saved.actionBasisNote !== item.actionBasisNote) { patch.actionBasisNote = saved.actionBasisNote; changed = true; }
      if (saved.actionBasisAuto !== undefined) patch.actionBasisAuto = !!saved.actionBasisAuto;
      if (saved.actionBasisDefault !== undefined) patch.actionBasisDefault = !!saved.actionBasisDefault;
      if (saved.actionBasisAutoText !== undefined) patch.actionBasisAutoText = saved.actionBasisAutoText || '';
      if (saved.oldPartPhotoIds !== undefined
        && JSON.stringify(saved.oldPartPhotoIds) !== JSON.stringify(item.oldPartPhotoIds || [])) {
        const ids = Array.isArray(saved.oldPartPhotoIds) ? saved.oldPartPhotoIds : [];
        const refs = (order.photos || []).filter((photo) => ids.includes(photo.id) && ['intake', 'inspect'].includes(photo.stage));
        const ownOldPartPhotos = item.groups.find((group) => group.kind === 'old_part').photos
          .filter((photo) => !photo.referenced);
        patch.oldPartPhotoIds = ids;
        patch.groups = item.groups.map((group) => group.kind === 'old_part' ? {
          ...group,
          photos: ownOldPartPhotos.concat(refs.map((photo) => ({
            ...photo, clientId: photo.id, saved: true, referenced: true
          })))
        } : group);
        changed = true;
      }
      if (saved.oldPartsStatus !== undefined && saved.oldPartsStatus !== item.oldPartsStatus) { patch.oldPartsStatus = saved.oldPartsStatus; changed = true; }
      if (saved.station !== undefined && cleanStation(saved.station) !== item.station) {
        patch.station = cleanStation(saved.station);
        changed = true;
      }
      if (saved.oldPartsNote !== undefined && saved.oldPartsNote !== item.oldPartsNote) { patch.oldPartsNote = saved.oldPartsNote; changed = true; }
      const draftPhotos = saved.photos || [];
      if (draftPhotos.length) {
        const groups = (patch.groups || item.groups || []).map((group) => {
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
    if (anyChanged) {
      this.setData({ items: nextItems }, () => {
        nextItems.forEach((item, index) => this.refreshShareState(index));
      });
    }
    if (this.draft) this.draft.markApplied();
    return anyChanged;
  },

  setGroupPhotos(itemIndex, kind, photos, extra = {}, callback) {
    const item = this.data.items[itemIndex];
    const groupIndex = item ? item.groups.findIndex((entry) => entry.kind === kind) : -1;
    if (groupIndex < 0) return;
    const group = item.groups[groupIndex];
    const expanded = extra.expanded === undefined ? group.expanded : extra.expanded;
    const patch = {
      [`items[${itemIndex}].groups[${groupIndex}].photos`]: photos,
      [`items[${itemIndex}].groups[${groupIndex}].visiblePhotos`]: expanded ? photos : photos.slice(0, 3),
      [`items[${itemIndex}].groups[${groupIndex}].hiddenPhotoCount`]: Math.max(0, photos.length - 3),
      [`items[${itemIndex}].groups[${groupIndex}].expanded`]: expanded
    };
    Object.keys(extra).forEach((key) => {
      if (key !== 'expanded') patch[`items[${itemIndex}].groups[${groupIndex}].${key}`] = extra[key];
    });
    this.setData(patch, () => {
      this.refreshLocalAudit(itemIndex);
      if (this.draft) this.draft.schedule();
      if (callback) callback();
    });
  },

  toggleGroupPhotos(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const kind = event.currentTarget.dataset.kind;
    const item = this.data.items[itemIndex];
    const group = item && this.findGroup(item, kind);
    if (!group) return;
    this.setGroupPhotos(itemIndex, kind, group.photos, { expanded: !group.expanded });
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

  toggleNoteEditor(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item) return;
    this.setData({ [`items[${index}].noteExpanded`]: !item.noteExpanded });
  },

  toggleMoreTools(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item) return;
    this.setData({ [`items[${index}].moreToolsExpanded`]: !item.moreToolsExpanded });
  },

  workFieldKey(index, field) {
    return `work_${index}_${field}`;
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || (event.currentTarget && event.currentTarget.dataset.error);
    const match = error && /^work-note-(\d+)$/.exec(error.target || '');
    validation.locate(this, error, match ? {
      beforeScroll: () => this.setData({ noteFocus: null }),
      afterScroll: () => this.focusNoteInput(Number(match[1]))
    } : {});
  },

  validateWorkItem(index, complete) {
    if (!complete) return true;
    const item = this.data.items[index];
    if (item.needsActionBasis && !item.actionBasis) {
      this.setData({ [`items[${index}].actionBasisExpanded`]: true });
      wx.showToast({ title: '请选择处理依据', icon: 'none' });
      validation.locate(this, { target: `action-basis-${index}` });
      return false;
    }
    if (item.actionBasis === 'other' && !String(item.actionBasisNote || '').trim()) {
      this.setData({ [`items[${index}].actionBasisExpanded`]: true });
      wx.showToast({ title: '请补充其他处理依据', icon: 'none' });
      validation.locate(this, { target: `action-basis-${index}` });
      return false;
    }
    // 空白说明由后端生成客观记录；只有已填写的占位草稿需要店员处理。
    const placeholder = findNotePlaceholder(item.note);
    if (placeholder) {
      const noteKey = this.workFieldKey(index, 'note');
      this.setData({ [`items[${index}].noteExpanded`]: true });
      validation.showErrors(this, [{
        key: noteKey,
        label: '待补施工说明',
        target: `work-note-${index}`,
        message: `请将“${placeholder}”替换为实际施工结果，或清空后由系统记录`
      }], {
        title: '施工说明待完善',
        beforeScroll: () => this.setData({ noteFocus: null }),
        afterScroll: () => this.focusNoteInput(index)
      });
      return false;
    }
    return true;
  },

  onNoteInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const value = event.detail.value;
    const patch = {
      note: value,
      aiMessage: '',
      aiError: false
    };
    const noteKey = this.workFieldKey(index, 'note');
    const placeholder = findNotePlaceholder(value);
    if (!placeholder) {
      validation.clearFieldError(this, noteKey);
    } else if (this.data.fieldErrors[noteKey]) {
      validation.setFieldError(this, noteKey, `请将“${placeholder}”替换为实际施工和验证结果后再完工`);
    }
    this.updateItem(index, patch);
  },

  focusNoteInput(index) {
    this.setData({ noteFocus: index });
  },

  focusWorkNote(index, message) {
    const target = `work-note-${index}`;
    if (message) {
      const key = this.workFieldKey(index, 'note');
      this.setData({
        [`fieldErrors.${key}`]: message,
        formErrors: [],
        formErrorVisible: false
      });
    }
    validation.locate(this, { target }, {
      beforeScroll: () => this.setData({ noteFocus: null }),
      afterScroll: () => this.focusNoteInput(index)
    });
  },

  toggleOldPartPicker(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.setData({ [`items[${index}].showOldPartPicker`]: !item.showOldPartPicker });
  },

  toggleOldPartCandidate(event) {
    const index = Number(event.currentTarget.dataset.index);
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    const candidates = (item.oldPartCandidates || []).map((photo) => {
      return photo.id === photoId ? { ...photo, selected: !photo.selected } : photo;
    });
    this.setData({ [`items[${index}].oldPartCandidates`]: candidates });
  },

  saveOldPartReferences(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    if (item.groups.some((group) => group.photos.some((photo) => photo.uploading))) {
      wx.showToast({ title: '图片正在上传，请稍候', icon: 'none' });
      return;
    }
    const selectedIds = (item.oldPartCandidates || []).filter((photo) => photo.selected).map((photo) => photo.id);
    if (!selectedIds.length) {
      wx.showToast({ title: '请先点选检查照片', icon: 'none' });
      return;
    }
    this.persistOldPartReferences(index, [...new Set((item.oldPartPhotoIds || []).concat(selectedIds))]);
  },

  removeOldPartReference(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[itemIndex];
    if (!item || !item.editable || item.saving) return;
    this.persistOldPartReferences(itemIndex, (item.oldPartPhotoIds || []).filter((id) => id !== photoId));
  },

  persistOldPartReferences(index, oldPartPhotoIds) {
    const item = this.data.items[index];
    this.updateItem(index, { saving: true });
    api.saveWorkEvidence(this.data.orderId, {
      quoteLineId: item.quoteLineId,
      note: item.note,
      actionBasis: item.actionBasis,
      actionBasisNote: item.actionBasisNote,
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds,
      station: item.station || '',
      complete: false,
      photos: this.collectPhotos(item)
    }).then((order) => {
      const refreshed = this.makeItem(order, this.findLine(order, item.quoteLineId), true);
      refreshed.noteExpanded = item.noteExpanded;
      refreshed.moreToolsExpanded = item.moreToolsExpanded;
      this.setData({
        order,
        [`items[${index}]`]: refreshed
      });
      wx.showToast({ title: '已保存检查图引用', icon: 'success' });
    }).catch((error) => {
      this.updateItem(index, { saving: false });
      wx.showToast({ title: error.message || '选用失败，请重试', icon: 'none' });
    });
  },

  // 工位与同工位共用完工照：共用只引用原图，不复制照片。
  onStationInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, { station: cleanStation(event.detail.value) }, () => this.refreshShareState(index));
  },

  pickStation(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, { station: cleanStation(event.currentTarget.dataset.value) }, () => this.refreshShareState(index));
  },

  refreshShareState(index) {
    const item = this.data.items[index];
    if (!item) return;
    const order = this.data.order || {};
    const finishGroup = this.findGroup(item, 'finish') || { photos: [] };
    const hasFinish = finishGroup.photos.some((photo) => photo.url && !photo.uploadError);
    const candidate = item.requiresFinish && !hasFinish
      ? shareableFinishPhoto(order.photos || [], order.works || [], { workId: item.workId || '', station: item.station })
      : null;
    this.setData({
      [`items[${index}].shareCandidate`]: candidate ? {
        photoId: candidate.photo.id,
        url: candidate.photo.previewUrl || candidate.photo.url,
        sourceName: candidate.source.name || '',
        station: cleanStation(candidate.source.station)
      } : null
    });
  },

  useSharedFinish(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving || !item.shareCandidate) return;
    this.persistSharedFinish(index, {
      station: item.station || item.shareCandidate.station,
      sharedFinishPhotoId: item.shareCandidate.photoId
    }, '已沿用同工位完工照');
  },

  clearSharedFinish(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.persistSharedFinish(index, { sharedFinishPhotoId: '' }, '已取消共用');
  },

  persistSharedFinish(index, patch, toastTitle) {
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    if (item.groups.some((group) => group.photos.some((photo) => photo.uploading))) {
      wx.showToast({ title: '图片正在上传，请稍候', icon: 'none' });
      return;
    }
    this.updateItem(index, { saving: true });
    api.saveWorkEvidence(this.data.orderId, Object.assign({
      quoteLineId: item.quoteLineId,
      note: item.note,
      actionBasis: item.actionBasis,
      actionBasisNote: item.actionBasisNote,
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds: item.oldPartPhotoIds || [],
      station: item.station || '',
      complete: false,
      photos: this.collectPhotos(item)
    }, patch)).then((order) => {
      const refreshed = this.makeItem(order, this.findLine(order, item.quoteLineId), true);
      refreshed.noteExpanded = item.noteExpanded;
      refreshed.moreToolsExpanded = item.moreToolsExpanded;
      this.setData({ order, [`items[${index}]`]: refreshed }, () => {
        if (this.draft) this.draft.flush();
        this.refreshOldPartsBulk();
        this.refreshAssist();
      });
      wx.showToast({ title: toastTitle, icon: 'success' });
    }).catch((error) => {
      this.updateItem(index, { saving: false });
      wx.showToast({ title: error.message || '操作失败，请重试', icon: 'none' });
    });
  },

  computeLocalAudit(item) {
    const missing = [];
    const photos = (item.groups || []).reduce((result, group) => result.concat(group.photos
      .filter((photo) => photo.url && !photo.uploadError)
      .map((photo) => ({ ...photo, evidenceKind: group.kind }))), []);
    if (findNotePlaceholder(item.note)) missing.push('施工说明中的待补内容');
    if (item.needsActionBasis && !item.actionBasis) missing.push('本次处理依据');
    if (item.actionBasis === 'other' && !String(item.actionBasisNote || '').trim()) missing.push('其他处理依据说明');
    if (item.requiresFinish !== false && !photos.some((photo) => photo.evidenceKind === 'finish')) missing.push('完工照');
    if (item.supplyType === 'parts') {
      if (!photos.some((photo) => photo.evidenceKind === 'new_part')) missing.push('新件照');
      if (!['take', 'keep', 'not_applicable'].includes(item.oldPartsStatus)) missing.push('旧件去向');
      const hasOldPartReference = (item.oldPartPhotoIds || []).length > 0;
      if (!photos.some((photo) => photo.evidenceKind === 'old_part')
        && !hasOldPartReference && item.oldPartsStatus !== 'not_applicable') {
        missing.push('旧件依据或选择无旧件');
      }
    }
    return { missing };
  },

  workAiPayload(item, action) {
    return {
      action,
      quoteLineId: item.quoteLineId,
      note: item.note || '',
      actionBasis: item.actionBasis || '',
      actionBasisNote: item.actionBasisNote || '',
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

  // 默认起草之外的重新起草入口：与自动起草走同一条留痕链路，店员确认后才进入施工记录。
  generateWorkNote(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving || item.aiNoteLoading) return;
    if (item.auditLoading) return;
    const seq = this.nextWorkAiToken(item.quoteLineId);
    this.nextAssistToken();
    this.updateItem(index, { aiNoteLoading: true, aiError: false });
    api.draftWorkNotes(this.data.orderId, { quoteLineId: item.quoteLineId }).then((view) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]
        || this.data.items[index].quoteLineId !== item.quoteLineId) return;
      this.updateItem(index, { aiNoteLoading: false, aiMessage: '', aiError: false });
      this.applyAssistView(view, { onlyLineId: item.quoteLineId });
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
        showAudit: true,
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

  toggleActionBasis(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || (!item.editable && !item.actionBasis)) return;
    this.setData({ [`items[${index}].actionBasisExpanded`]: !item.actionBasisExpanded });
  },

  setActionBasis(event) {
    const index = Number(event.currentTarget.dataset.index);
    const value = event.currentTarget.dataset.value;
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    if (!ACTION_BASIS_OPTIONS.some((option) => option.value === value)) return;
    this.updateItem(index, {
      actionBasis: value,
      actionBasisLabel: ACTION_BASIS_LABELS[value],
      actionBasisAuto: false,
      actionBasisDefault: false,
      actionBasisAutoText: '',
      actionBasisExpanded: false
    });
  },

  onActionBasisNoteInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.updateItem(index, { actionBasisNote: event.detail.value });
  },

  refreshOldPartsBulk() {
    const targets = (this.data.items || []).filter((item) => item.supplyType === 'parts' && item.editable);
    if (targets.length < 2) {
      this.setData({ oldPartsBulkStatus: '', oldPartsBulkText: '' });
      return;
    }
    const labels = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件' };
    const statuses = [...new Set(targets.map((item) => item.oldPartsStatus || ''))];
    const selectedStatuses = statuses.filter(Boolean);
    const unified = statuses.length === 1 && !!statuses[0];
    this.setData({
      oldPartsBulkStatus: unified ? statuses[0] : '',
      oldPartsBulkText: unified
        ? labels[statuses[0]]
        : (selectedStatuses.length ? '各项不同，可统一修改' : '请选择')
    });
  },

  applyOldPartsToAll(event) {
    const status = event.currentTarget.dataset.value;
    if (!['take', 'keep', 'not_applicable'].includes(status) || this.data.oldPartsBulkApplying) return;
    const targets = this.data.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.supplyType === 'parts' && item.editable && !item.completedAt);
    if (!targets.length) return;
    this.setData({ oldPartsBulkApplying: true });
    Promise.all(targets.map(({ item, index }) => api.saveWorkEvidence(this.data.orderId, {
      quoteLineId: item.quoteLineId,
      note: item.note,
      actionBasis: item.actionBasis,
      actionBasisNote: item.actionBasisNote,
      oldPartsStatus: status,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds: item.oldPartPhotoIds || [],
      complete: false,
      photos: []
    }).then((order) => ({ index, order })))).then((results) => {
      const latestOrder = results[results.length - 1].order;
      const items = this.data.items.slice();
      results.forEach(({ index, order }) => {
        const current = items[index];
        items[index] = this.makeItem(order || latestOrder, this.findLine(order || latestOrder, current.quoteLineId), true);
      });
      this.setData({ order: latestOrder, items, oldPartsBulkApplying: false });
      this.refreshOldPartsBulk();
      wx.showToast({ title: `已统一设为${{ take: '车主带走', keep: '门店留存', not_applicable: '无旧件' }[status]}`, icon: 'none' });
    }).catch((error) => {
      this.setData({ oldPartsBulkApplying: false });
      wx.showToast({ title: error.message || '统一设置失败，请逐项修改', icon: 'none' });
    });
  },

  setOldParts(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    const status = event.currentTarget.dataset.value;
    const changed = item.oldPartsStatus !== status;
    this.updateItem(index, { oldPartsStatus: status });
    if (changed) {
      validation.clearFieldError(this, this.workFieldKey(index, 'note'));
    }
    this.refreshOldPartsBulk();
  },

  toggleExtraPhotos(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`items[${index}].showExtraPhotos`]: !this.data.items[index].showExtraPhotos });
  },

  toggleBeforeEvidence(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`items[${index}].showBeforeEvidence`]: !this.data.items[index].showBeforeEvidence });
  },

  goInspectionEvidence() {
    if (!ensurePermission(this, PERMISSIONS.ORDER_READ)) return;
    wx.navigateTo({ url: '/pages/inspect/index?id=' + encodeURIComponent(this.data.orderId) });
  },

  previewBeforePhoto(event) {
    const itemIndex = Number(event.currentTarget.dataset.itemIndex);
    const photoId = event.currentTarget.dataset.photoId;
    const item = this.data.items[itemIndex];
    if (!item) return;
    const photos = item.beforePhotos || [];
    const current = photos.find((photo) => photo.id === photoId);
    const urls = photos.map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    if (!current || !urls.length) return;
    wx.previewImage({ current: current.previewUrl || current.url, urls });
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
        this.setGroupPhotos(index, kind, currentPhotos.concat(queued));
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
    this.setGroupPhotos(itemIndex, kind, nextPhotos);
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
    this.setGroupPhotos(itemIndex, kind, photos);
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
    if (!this.validateWorkItem(index, complete)) return;

    this.updateItem(index, { saving: true });
    api.saveWorkEvidence(this.data.orderId, {
      quoteLineId: item.quoteLineId,
      note: item.note,
      actionBasis: item.actionBasis,
      actionBasisNote: item.actionBasisNote,
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds: item.oldPartPhotoIds || [],
      station: item.station || '',
      complete,
      photos: this.collectPhotos(item)
    }).then((order) => {
      const refreshed = this.makeItem(order, this.findLine(order, item.quoteLineId), true);
      refreshed.noteExpanded = item.noteExpanded;
      refreshed.moreToolsExpanded = item.moreToolsExpanded;
      refreshed.actionBasisExpanded = item.actionBasisExpanded;
      const items = this.data.items.slice();
      items[index] = refreshed;
      this.setData({ order, items }, () => {
        if (this.draft) this.draft.flush();
        this.refreshOldPartsBulk();
        this.refreshNextStep();
        this.refreshAssist();
      });
      wx.showToast({ title: complete ? '本项已完工' : '记录已保存', icon: 'success' });
    }).catch((error) => {
      this.updateItem(index, { saving: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none', duration: 2600 });
    });
  },

  canDecideJudgments() {
    let user = {};
    try {
      const app = getApp();
      user = (app && app.globalData && app.globalData.user) || {};
    } catch (error) {
      user = {};
    }
    return can(rolesOf(user), PERMISSIONS.AI_JUDGMENT_WRITE);
  },

  // 页面正在编辑、尚未保存的照片与旧件去向也参与缺口判断，避免刚拍完就催。
  assistItemsPayload() {
    return (this.data.items || []).map((item) => ({
      quoteLineId: item.quoteLineId,
      note: item.note || '',
      oldPartsStatus: item.oldPartsStatus || '',
      station: item.station || '',
      photos: (item.groups || []).reduce((result, group) => result.concat(
        (group.photos || [])
          .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
          .map((photo) => ({ url: photo.url, evidenceKind: group.kind }))
      ), [])
    }));
  },

  nextAssistToken() {
    this._assistToken = (this._assistToken || 0) + 1;
    return this._assistToken;
  },

  isAssistCurrent(token) {
    return !this._unloaded && this._assistToken === token;
  },

  refreshAssist() {
    const order = this.data.order;
    if (this._unloaded || !order || this.data.locked || !order.startedAt) return Promise.resolve();
    const canDecide = this.canDecideJudgments();
    const token = this.nextAssistToken();
    const request = canDecide
      ? api.scanWorkAssist(this.data.orderId, { items: this.assistItemsPayload() })
      : api.getWorkAssist(this.data.orderId);
    this.setData({ 'assist.loading': true, 'assist.canDecide': canDecide });
    return request.then((view) => {
      if (!this.isAssistCurrent(token)) return;
      this.applyAssistView(view);
    }).catch((error) => {
      if (!this.isAssistCurrent(token)) return;
      this.setData({ 'assist.message': (error && error.message) || '留证助手暂不可用，手工流程不受影响' });
    }).then(() => {
      if (this._unloaded) return;
      this.setData({ 'assist.loading': false, 'assist.scanned': true });
    });
  },

  // onlyLineId：只更新该项目的说明初稿，避免较早的单项响应清掉其他项目更新的初稿。
  applyAssistView(view, options = {}) {
    if (this._unloaded || !view) return;
    const onlyLineId = options.onlyLineId || '';
    const notesByLine = new Map((view.notes || []).map((note) => [note.quoteLineId, note]));
    const items = (this.data.items || []).map((item) => {
      if (onlyLineId && item.quoteLineId !== onlyLineId) return item;
      const note = notesByLine.get(item.quoteLineId);
      if (!note || !note.judgmentId) {
        return item.noteDraft ? Object.assign({}, item, { noteDraft: null }) : item;
      }
      const draft = {
        judgmentId: note.judgmentId,
        note: note.note || '',
        reason: note.reason || '',
        confidenceLabel: note.confidenceLabel || '',
        status: note.status,
        statusLabel: note.statusLabel || '',
        decidedByName: note.decidedByName || ''
      };
      // 已完工或已锁定的项目不再展示待核对的初稿。
      const hidden = !item.editable && draft.status === 'pending';
      return Object.assign({}, item, { noteDraft: hidden ? null : draft });
    });
    this.setData({
      items,
      'assist.canAssist': !!view.canAssist,
      'assist.gaps': view.gaps || [],
      'assist.history': view.history || []
    });
  },

  // 施工说明默认起草：打开页面就写好，店员只做核对；AI 不可用时静默降级，手工填写不受影响。
  maybeAutoDraftNotes() {
    if (this._unloaded || this._autoDraftTried) return Promise.resolve();
    if (!this.data.assist.canAssist || !this.data.assist.canDecide) return Promise.resolve();
    const needs = (this.data.items || []).some((item) => {
      return item.editable && !String(item.note || '').trim() && !item.noteDraft;
    });
    if (!needs) return Promise.resolve();
    this._autoDraftTried = true;
    const token = this.nextAssistToken();
    this.setData({ 'assist.drafting': true });
    return api.draftWorkNotes(this.data.orderId, {}).then((view) => {
      if (!this.isAssistCurrent(token)) return;
      this.applyAssistView(view);
      if (view && view.message) this.setData({ 'assist.message': view.message });
    }).catch((error) => {
      if (!this.isAssistCurrent(token)) return;
      this.setData({ 'assist.message': (error && error.message) || 'AI 起草暂不可用，可手工填写' });
    }).then(() => {
      if (this._unloaded) return;
      this.setData({ 'assist.drafting': false });
    });
  },

  decideNoteDraft(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const action = event.currentTarget.dataset.action;
    const item = this.data.items[index];
    if (!item || !item.noteDraft || !item.noteDraft.judgmentId || item.noteDraftBusy) return;
    if (!['accept', 'reject', 'override'].includes(action)) return;
    const payload = { action, note: '' };
    if (action === 'override') {
      if (!String(item.note || '').trim()) {
        wx.showToast({ title: '请先写下你的施工说明', icon: 'none' });
        return;
      }
      payload.draftNote = item.note;
    }
    this.nextAssistToken();
    this.updateItem(index, { noteDraftBusy: true });
    api.decideWorkAssist(this.data.orderId, item.noteDraft.judgmentId, payload).then((result) => {
      if (this._unloaded) return;
      const current = this.data.items[index];
      if (!current || current.quoteLineId !== item.quoteLineId) return;
      const patch = { noteDraftBusy: false };
      let placeholder = '';
      if (action === 'accept') {
        const note = item.noteDraft.note;
        placeholder = findNotePlaceholder(note);
        patch.note = note;
        patch.noteExpanded = true;
        patch.aiMessage = placeholder ? `已采用初稿，请将“${placeholder}”改为实际内容` : '已采用初稿，请核对后保存';
        patch.aiError = !!placeholder;
      }
      this.updateItem(index, patch);
      if (action === 'accept') {
        // 含占位的初稿不能直接完工：定位到说明，等店员改成实际内容。
        if (placeholder) {
          this.focusWorkNote(index, `请将“${placeholder}”替换为实际施工和验证结果后再完工`);
        } else {
          validation.clearFieldError(this, this.workFieldKey(index, 'note'));
        }
      }
      this.applyAssistView(result && result.assist);
    }).catch((error) => {
      if (this._unloaded) return;
      this.updateItem(index, { noteDraftBusy: false });
      wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
    });
  },

  decideGap(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const judgmentId = event.currentTarget.dataset.judgmentId;
    const action = event.currentTarget.dataset.action;
    if (!judgmentId || !['accept', 'reject'].includes(action) || this.data.assist.loading) return;
    this.nextAssistToken();
    this.setData({ 'assist.loading': true });
    api.decideWorkAssist(this.data.orderId, judgmentId, { action, note: '' }).then(() => {
      if (this._unloaded) return;
      wx.showToast({ title: action === 'accept' ? '已确认并留痕' : '已否决，AI 不再重试', icon: 'none' });
      return this.refreshAssist();
    }).catch((error) => {
      if (this._unloaded) return;
      this.setData({ 'assist.loading': false });
      wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
    });
  },

  toggleAssistHistory() {
    this.setData({ 'assist.showHistory': !this.data.assist.showHistory });
  },

  toggleAttributionPanel() {
    this.setData({ 'attribution.expanded': !this.data.attribution.expanded });
  },

  findTray(clientId) {
    return (this.data.attribution.tray || []).find((photo) => photo.clientId === clientId) || null;
  },

  patchTray(clientId, patch) {
    if (this._unloaded) return false;
    const tray = this.data.attribution.tray || [];
    const index = tray.findIndex((photo) => photo.clientId === clientId);
    if (index < 0) return false;
    const next = tray.slice();
    next[index] = Object.assign({}, next[index], patch);
    this.setData({ 'attribution.tray': next });
    return true;
  },

  chooseAttributionPhotos() {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    if (this.data.attribution.uploading || this.data.attribution.attributing) return;
    wx.chooseMedia({
      count: 6,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = res.tempFiles || [];
        if (!files.length) return;
        const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const queued = files.map((file, fileIndex) => ({
          clientId: `attr_${batchId}_${fileIndex}`,
          url: '',
          previewUrl: file.tempFilePath,
          localPath: file.tempFilePath,
          uploading: true,
          uploadError: false,
          requested: false,
          proposal: null,
          judgmentId: '',
          status: '',
          statusLabel: '',
          reason: '',
          confidenceLabel: '',
          decidedByName: '',
          unassignedReason: ''
        }));
        this.setData({
          'attribution.tray': (this.data.attribution.tray || []).concat(queued),
          'attribution.uploading': true,
          'attribution.message': ''
        });
        Promise.all(queued.map((photo) => this.uploadTrayPhoto(photo.clientId))).then(() => {
          if (this._unloaded) return;
          this.setData({ 'attribution.uploading': false });
          this.requestAttribution();
        });
      }
    });
  },

  uploadTrayPhoto(clientId) {
    const photo = this.findTray(clientId);
    if (!photo || !photo.localPath) return Promise.resolve();
    return api.uploadImage(photo.localPath, 'repair').then((uploaded) => {
      this.patchTray(clientId, {
        url: uploaded.url,
        previewUrl: uploaded.previewUrl || uploaded.url,
        uploading: false,
        uploadError: false
      });
    }).catch((error) => {
      this.patchTray(clientId, { uploading: false, uploadError: true });
      wx.showToast({ title: (error && error.message) || '图片上传失败', icon: 'none' });
    });
  },

  retryTrayUpload(event) {
    const clientId = event.currentTarget.dataset.clientId;
    const photo = this.findTray(clientId);
    if (!photo || !photo.localPath || photo.uploading) return;
    if (!this.patchTray(clientId, { uploading: true, uploadError: false })) return;
    this.uploadTrayPhoto(clientId).then(() => {
      if (this._unloaded) return;
      this.requestAttribution();
    });
  },

  removeTrayPhoto(event) {
    const clientId = event.currentTarget.dataset.clientId;
    const photo = this.findTray(clientId);
    if (!photo || photo.uploading) return;
    // 已有待确认判断的照片不能悄悄移除：要么确认、要么否决。
    if (photo.judgmentId && photo.status === 'pending') return;
    this.dropTrayPhoto(clientId);
  },

  dropTrayPhoto(clientId) {
    this.setData({
      'attribution.tray': (this.data.attribution.tray || []).filter((photo) => photo.clientId !== clientId)
    });
    if (this.data.attribution.pickerClientId === clientId) this.closeOverridePicker();
  },

  // 照片自动归属：上传后由 AI 判断项目与用途，店员核对确认后才进入施工记录。
  requestAttribution() {
    const pending = (this.data.attribution.tray || []).filter((photo) => {
      return photo.url && !photo.uploading && !photo.uploadError && !photo.requested;
    });
    if (!pending.length || this.data.attribution.attributing) return Promise.resolve();
    this.nextAssistToken();
    this.setData({ 'attribution.attributing': true, 'attribution.message': '' });
    return api.attributeWorkPhotos(this.data.orderId, {
      photos: pending.map((photo) => ({ clientId: photo.clientId, url: photo.url })),
      items: this.assistItemsPayload()
    }).then((view) => {
      if (this._unloaded) return;
      const byClient = new Map(((view && view.attributions) || []).map((item) => [item.clientId, item]));
      const tray = (this.data.attribution.tray || []).map((photo) => {
        const result = byClient.get(photo.clientId);
        if (!result) return photo;
        return Object.assign({}, photo, {
          requested: true,
          proposal: result.proposal,
          unassignedReason: result.unassignedReason || '',
          judgmentId: result.judgmentId || '',
          status: result.status || '',
          statusLabel: result.statusLabel || '',
          reason: result.reason || '',
          confidenceLabel: result.confidenceLabel || '',
          decidedByName: result.decidedByName || ''
        });
      });
      this.setData({
        'attribution.tray': tray,
        'attribution.attributing': false,
        'attribution.visionUsed': !!(view && view.visionUsed)
      });
      this.applyAssistView(view);
    }).catch((error) => {
      if (this._unloaded) return;
      this.setData({
        'attribution.attributing': false,
        'attribution.message': (error && error.message) || 'AI 归属暂不可用，请手动选择项目与用途'
      });
    });
  },

  canPlacePhoto(quoteLineId, kind) {
    const index = (this.data.items || []).findIndex((item) => item.quoteLineId === quoteLineId);
    if (index < 0) return -1;
    const item = this.data.items[index];
    if (!item.editable || item.saving) return -1;
    return item.groups.findIndex((group) => group.kind === kind) < 0 ? -1 : index;
  },

  placePhotoInItem(quoteLineId, kind, photo) {
    const index = this.canPlacePhoto(quoteLineId, kind);
    if (index < 0) return false;
    const group = this.data.items[index].groups.find((entry) => entry.kind === kind);
    this.setGroupPhotos(index, kind, group.photos.concat([{
      clientId: photo.clientId,
      url: photo.url,
      previewUrl: photo.previewUrl || photo.url,
      localPath: '',
      evidenceKind: kind,
      isNew: true,
      saved: false,
      uploading: false,
      uploadError: false
    }]));
    return true;
  },

  decideAttribution(event) {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const clientId = event.currentTarget.dataset.clientId;
    const action = event.currentTarget.dataset.action;
    const photo = this.findTray(clientId);
    if (!photo || !photo.judgmentId || photo.status !== 'pending') return;
    if (!['accept', 'reject'].includes(action)) return;
    if (action === 'accept') {
      if (!photo.proposal) return;
      if (this.canPlacePhoto(photo.proposal.quoteLineId, photo.proposal.evidenceKind) < 0) {
        wx.showToast({ title: '该项目已完工或不支持这种用途', icon: 'none' });
        return;
      }
    }
    api.decideWorkAssist(this.data.orderId, photo.judgmentId, { action, note: '' }).then(() => {
      if (this._unloaded) return;
      if (action === 'accept') {
        this.placePhotoInItem(photo.proposal.quoteLineId, photo.proposal.evidenceKind, photo);
        this.dropTrayPhoto(clientId);
        wx.showToast({ title: '已归入施工记录，记得保存', icon: 'none' });
      } else {
        this.patchTray(clientId, { status: 'rejected', statusLabel: '已否决' });
      }
      this.refreshAssist();
    }).catch((error) => {
      if (this._unloaded) return;
      wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
    });
  },

  openOverridePicker(event) {
    const clientId = event.currentTarget.dataset.clientId;
    const photo = this.findTray(clientId);
    if (!photo || photo.uploading || photo.uploadError) return;
    const lines = (this.data.items || [])
      .filter((item) => item.editable && !item.saving)
      .map((item) => ({ quoteLineId: item.quoteLineId, name: item.name, supplyType: item.supplyType }));
    if (!lines.length) {
      wx.showToast({ title: '没有可施工的项目', icon: 'none' });
      return;
    }
    this.setData({
      'attribution.pickerClientId': clientId,
      'attribution.pickerLines': lines,
      'attribution.pickerLineId': '',
      'attribution.pickerKind': '',
      'attribution.pickerKinds': []
    });
  },

  pickOverrideLine(event) {
    const quoteLineId = event.currentTarget.dataset.lineId;
    const item = (this.data.items || []).find((entry) => entry.quoteLineId === quoteLineId);
    if (!item) return;
    this.setData({
      'attribution.pickerLineId': quoteLineId,
      'attribution.pickerKind': '',
      'attribution.pickerKinds': allowedPhotoKinds(item.supplyType).map((kind) => ({ kind, label: photoKindLabel(kind) }))
    });
  },

  pickOverrideKind(event) {
    this.setData({ 'attribution.pickerKind': event.currentTarget.dataset.kind });
  },

  closeOverridePicker() {
    this.setData({
      'attribution.pickerClientId': '',
      'attribution.pickerLineId': '',
      'attribution.pickerKind': '',
      'attribution.pickerLines': [],
      'attribution.pickerKinds': []
    });
  },

  confirmOverride() {
    if (!ensurePermission(this, PERMISSIONS.AI_JUDGMENT_WRITE)) return;
    const picker = this.data.attribution;
    const photo = this.findTray(picker.pickerClientId);
    if (!photo) {
      this.closeOverridePicker();
      return;
    }
    if (!picker.pickerLineId || !picker.pickerKind) {
      wx.showToast({ title: '请选择项目和照片用途', icon: 'none' });
      return;
    }
    if (this.canPlacePhoto(picker.pickerLineId, picker.pickerKind) < 0) {
      wx.showToast({ title: '该项目已完工或不支持这种用途', icon: 'none' });
      return;
    }
    const place = () => {
      this.placePhotoInItem(picker.pickerLineId, picker.pickerKind, photo);
      this.dropTrayPhoto(photo.clientId);
      this.closeOverridePicker();
      wx.showToast({ title: '已按你的选择归入，记得保存', icon: 'none' });
      this.refreshAssist();
    };
    // AI 没有给出归属的照片由店员直接指定，不产生判断记录。
    if (!photo.judgmentId || photo.status !== 'pending') {
      place();
      return;
    }
    api.decideWorkAssist(this.data.orderId, photo.judgmentId, {
      action: 'override',
      quoteLineId: picker.pickerLineId,
      evidenceKind: picker.pickerKind,
      note: ''
    }).then(() => {
      if (this._unloaded) return;
      place();
    }).catch((error) => {
      if (this._unloaded) return;
      wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
    });
  },

  previewTrayPhoto(event) {
    const photo = this.findTray(event.currentTarget.dataset.clientId);
    if (!photo) return;
    const url = photo.previewUrl || photo.url;
    if (!url) return;
    wx.previewImage({ current: url, urls: [url] });
  },

  findLine(order, quoteLineId) {
    for (const quote of order.quotes || []) {
      const line = (quote.lines || []).find((entry) => entry.id === quoteLineId);
      if (line) return line;
    }
    return { id: quoteLineId, name: '维修项目', supplyType: 'service' };
  }
});
