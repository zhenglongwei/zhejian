const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { vehicleFieldsOf, nonEmptyFields, sameAgentFields, joinLines } = require('../../utils/agent-scene');
const tempFiles = require('../../utils/temp-files');
const { refreshPermissions, ensurePermission, can, rolesOf, PERMISSIONS } = require('../../constants/permissions');
const { createPhotoUploadQueue } = require('../../utils/photo-upload-queue');
const validation = require('../../utils/form-validation');
const { workRequiresFinishPhoto, workNeedsTorquePhoto } = require('../../constants/completion-checks');
const { cleanStation, effectiveFinishPhoto, shareableFinishPhoto } = require('../../constants/work-evidence');
const { createApplier, emptyUndo, rememberUndoItem, rememberUndoPhoto, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../utils/assistant-draft');


const GROUPS = [
  { kind: 'finish', label: '完工照', actionText: '拍完工照', required: true, primary: true },
  { kind: 'new_part', label: '新件 / 配件标识', actionText: '拍新件', required: true, primary: true, partsOnly: true },
  { kind: 'old_part', label: '旧件照', actionText: '拍旧件', required: true, primary: true, partsOnly: true, alternative: 'orNote' },
  { kind: 'assembly', label: '装配 / 修复过程', actionText: '拍过程', optional: true },
  { kind: 'torque', label: '扭矩复紧 / 标记', actionText: '拍扭矩/标记', optional: true, torqueOnly: true }
];

// 含配件项目把完工照和新件标识合成一个入口：一张照片同时证明装好状态和配件身份。
const WORK_RESULT_KIND = 'work_result';
const FINISH_KINDS = ['finish', WORK_RESULT_KIND];
const NEW_PART_KINDS = ['new_part', WORK_RESULT_KIND];

function groupAcceptsKind(groupKind, actualKind) {
  const kind = actualKind || 'finish';
  if (groupKind === WORK_RESULT_KIND) return FINISH_KINDS.includes(kind) || NEW_PART_KINDS.includes(kind);
  if (groupKind === 'assembly') return kind === 'assembly' || kind === 'before';
  return kind === groupKind;
}

function itemPhotoKind(photo, group) {
  return (photo && photo.evidenceKind) || (group && group.kind) || 'finish';
}

const OLD_PART_LABELS = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件' };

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

function withGroupPhotos(group, photos) {
  return Object.assign({}, group, {
    photos,
    visiblePhotos: group.expanded ? photos : photos.slice(0, 3),
    hiddenPhotoCount: Math.max(0, photos.length - 3)
  });
}

function relatedItemName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  return shorter.length >= 4 && (a.includes(shorter) || b.includes(shorter));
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
    workStation: '',
    showWorkStation: false,
    completedCount: 0,
    workProgressStyle: 'width: 0%;',
    showNextStep: false,
    nextStepLabel: '下一步：提交竣工检验',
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
      canAssist: false,
      canDecide: false
    },
    assistantContext: { items: [] },
    assistantApplied: null,
    agentScene: { node: 'work', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canWrite: perm.repairWrite });
    if (this._reloadOnShow && this.data.orderId) {
      this._reloadOnShow = false;
      this.loadOrder();
    }
  },

  onLoad(options) {
    this._photoQueue = createPhotoUploadQueue((job) => this.runUpload(job), 3);
    this.setData({ orderId: options.id });
    this.draft = orderDraft.create(this, {
      node: 'work',
      getOrder: () => this.data.order,
      isLocked: () => this.data.locked,
      customSnapshot: () => this.serializeDraftItems(),
      isSnapshotEmpty: (snap) => !snap || !Array.isArray(snap.items) || !snap.items.length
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
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
  },

  loadOrder(options = {}) {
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
      const rawItems = lines.map((line) => this.makeItem(order, line, perm.repairWrite && !locked));
      const stationValues = [...new Set(rawItems.map((item) => cleanStation(item.station)).filter(Boolean))];
      const workStation = stationValues[0] || '';
      const items = rawItems.map((item) => {
        const station = cleanStation(item.station) || (item.editable ? workStation : '');
        return Object.assign({}, item, {
          station,
          stationOverride: !!station && !!workStation && station !== workStation
        });
      });
      this.setData({ order, items, workStation, locked, loading: false }, () => {
        this.refreshOldPartsBulk();
        if (options.skipDraft && this.draft) this.draft.clear();
        const draft = options.skipDraft ? null : (this.draft && this.draft.read());
        if (draft && !locked && !order.deliveredAt && !order.cancelledAt && this.applyDraftItems(draft)) {
          wx.showToast({ title: '已恢复上次未保存的施工记录', icon: 'none', duration: 2000 });
        }
        this.syncWorkStationFromItems();
        (this.data.items || []).forEach((item, index) => {
          if (item.editable) this.refreshShareState(index);
        });
        this.refreshNextStep();
        this.syncAgentScene();
        this.refreshAssist();
      });
    }).catch((error) => {
      wx.showToast({ title: error.message || '施工记录加载失败', icon: 'none' });
    });
  },

  buildAgentScene() {
    const order = this.data.order || {};
    const items = this.data.items || [];
    const completed = items.filter((item) => item.completedAt).length;
    const pendingNames = items.filter((item) => !item.completedAt).slice(0, 3).map((item) => item.name).filter(Boolean);
    const summary = [
      items.length ? `施工项目 ${items.length} 个，已完工 ${completed} 个${pendingNames.length ? '（待完工：' + pendingNames.join('、') + (items.length - completed > pendingNames.length ? '等' : '') + '）' : ''}` : '还没有可施工项目',
      order.qualityStatus === 'rework' ? '竣工检验打回返工中' : (order.qualityStatus === 'passed' ? '竣工检验已通过' : '待竣工检验'),
      order.repairCompletedAt ? '已提交竣工检验' : ''
    ].filter(Boolean).join('；');
    const itemsDetail = joinLines(items.map((it, index) => `${index + 1}. ${it.name || ''}${it.partText ? `（${it.partText}）` : ''}：${it.completedAt ? '已完工' : '未完工'}${it.station ? `，工位 ${it.station}` : ''}${it.note ? `，施工说明：${it.note}` : ''}${it.oldPartsStatus ? `，旧件状态：${it.oldPartsStatus}` : ''}${it.oldPartsNote ? `，旧件备注：${it.oldPartsNote}` : ''}${it.missingText ? `，当前缺：${it.missingText}` : ''}`));
    return {
      node: 'work',
      focusItem: '',
      focusField: '',
      summary,
      fields: Object.assign(vehicleFieldsOf(order), nonEmptyFields({
        '负责人（派工）': order.assignedToName,
        '质检状态': order.qualityStatus,
        '返工原因': order.reworkReason,
        '全部配件旧件去向（批量设置当前值）': this.data.oldPartsBulkText || ''
      }), {
        '施工项目当前页面明细（全部，含未保存说明）': itemsDetail || '页面暂无施工项目'
      }),
      ready: !!this.data.orderId && !!order.id && !this.data.loading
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
    if (!this.data.orderId) return;
    const prevOrder = this.data.order || {};
    const draft = this.draft ? this.draft.read() : null;
    return this.loadOrder({ skipDraft: true }).then(() => {
      if (!draft || !draft.payload || !Array.isArray(draft.payload.items) || !draft.payload.items.length) return;
      const prevLines = this.workMap(prevOrder);
      const nextLines = this.workMap(this.data.order || {});
      const changed = new Set();
      nextLines.forEach((work, lineId) => {
        const before = prevLines.get(lineId);
        const keys = ['note', 'oldPartsStatus', 'oldPartsNote', 'station', 'completedAt'];
        const changedLine = !before || keys.some((key) => String((before && before[key]) || '') !== String(work[key] || ''));
        const beforePhotos = Array.isArray(before && before.oldPartPhotoIds) ? before.oldPartPhotoIds.join(',') : '';
        const nextPhotos = Array.isArray(work.oldPartPhotoIds) ? work.oldPartPhotoIds.join(',') : '';
        if (changedLine || beforePhotos !== nextPhotos) changed.add(lineId);
      });
      // AI 写过的项目以服务端刚写入的结果为准；其它项目店员尚未保存的说明/照片草稿继续保留。
      const remaining = draft.payload.items.filter((item) => item && !changed.has(item.quoteLineId));
      if (!remaining.length) return;
      if (this.data.locked) return;
      this.applyDraftItems({ version: draft.version, payload: { items: remaining } });
      this.flushDraft();
    });
  },

  workMap(order) {
    const map = new Map();
    ((order && order.works) || []).forEach((work) => {
      if (work && work.quoteLineId) map.set(work.quoteLineId, work);
    });
    return map;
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
    const completed = items.filter((item) => item.completedAt).length;
    const progress = items.length ? Math.round((completed / items.length) * 100) : 0;
    this.setData({
      completedCount: completed,
      workProgressStyle: `width: ${progress}%;`,
      showWorkStation: items.some((item) => item.requiresFinish),
      showNextStep: allCompleted && !this.data.locked && this.data.canWrite
        && !['pending', 'passed'].includes(order.qualityStatus),
      nextStepLabel: reworkSince ? '下一步：返工后提交竣工检验' : '下一步：提交竣工检验'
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
      wx.showToast({ title: '已提交竣工检验', icon: 'success' });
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
    const hasOwnFinish = photos.some((photo) => FINISH_KINDS.includes(photo.evidenceKind));
    const hasOwnNewPart = photos.some((photo) => NEW_PART_KINDS.includes(photo.evidenceKind));
    const shareCandidate = requiresFinish && !hasOwnFinish && !sharedFinish
      ? shareableFinishPhoto(order.photos || [], order.works || [], { workId: work.id || '', station })
      : null;
    // 扭矩照只在涉及螺栓复紧的项目出现；已保存的历史扭矩照仍保留展示。
    const showTorque = workNeedsTorquePhoto(line)
      || photos.some((photo) => photo.evidenceKind === 'torque');
    const isParts = supplyType === 'parts';
    const groups = GROUPS
      .filter((group) => (!group.partsOnly || isParts) && (!group.torqueOnly || showTorque))
      // 含配件项目只保留一个「完工 / 新件标识」入口，不再单列新件入口。
      .filter((group) => !(isParts && group.kind === 'new_part'))
      .map((baseGroup) => {
        const combined = isParts && baseGroup.kind === 'finish';
        const kind = combined ? WORK_RESULT_KIND : baseGroup.kind;
        // 施工前状态不再单列：历史施工前照片并入过程组，检查原图仍在上方只读区。
        const groupPhotos = photos.filter((photo) => groupAcceptsKind(kind, photo.evidenceKind || (combined ? 'finish' : baseGroup.kind)));
        const savedPhotos = groupPhotos.map((photo) => Object.assign({}, photo, {
          clientId: photo.id,
          isNew: false,
          saved: true,
          uploading: false
        }));
        if (editable) {
          (order.pendingPhotos || [])
            .filter((photo) => (photo.stage || 'repair') === 'repair' && photo.pendingRef === line.id)
            .filter((photo) => groupAcceptsKind(kind, photo.evidenceKind || (combined ? 'finish' : baseGroup.kind)))
            .forEach((photo) => {
              if (savedPhotos.some((entry) => entry.url === photo.url)) return;
              savedPhotos.push({
                id: photo.id,
                photoId: photo.id,
                clientId: 'srv_pending_' + photo.id,
                url: photo.url,
                previewUrl: photo.previewUrl || photo.url,
                caption: photo.caption === '待配文' ? '' : (photo.caption || ''),
                evidenceKind: photo.evidenceKind || (combined ? 'finish' : kind),
                isNew: true,
                saved: false,
                uploading: false,
                uploadError: false
              });
            });
        }
        if (baseGroup.kind === 'old_part') savedPhotos.push(...oldPartReferences);
        if (baseGroup.kind === 'finish' && sharedFinish) {
          savedPhotos.push(Object.assign({}, sharedFinish, {
            clientId: sharedFinish.id,
            isNew: false,
            saved: true,
            shared: true,
            uploading: false,
            uploadError: false
          }));
        }
        return Object.assign({}, baseGroup, {
          kind,
          label: combined ? '完工 / 新件标识' : baseGroup.label,
          actionText: combined ? '拍装好后的新件和标识' : baseGroup.actionText,
          required: baseGroup.kind === 'finish' ? requiresFinish : (isParts ? !!baseGroup.required : false),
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
    const note = String(work.note || '').trim();
    if (!note) missing.push('施工说明');
    else if (findNotePlaceholder(work.note)) missing.push('施工说明中的待补内容');
    if (!work.completedAt) missing.push('逐项完工确认');
    const finishSatisfied = hasOwnFinish || !!sharedFinish;
    if (isParts) {
      if (!finishSatisfied && !hasOwnNewPart) missing.push('完工 / 新件标识');
      else {
        if (!finishSatisfied) missing.push('完工照');
        if (!hasOwnNewPart) missing.push('新件标识');
      }
      const oldPartReference = oldPartReferences.length > 0;
      if (!['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) missing.push('旧件去向');
      if (!photos.some((photo) => photo.evidenceKind === 'old_part') && !oldPartReference
        && work.oldPartsStatus !== 'not_applicable') {
        missing.push('旧件依据或选择无旧件');
      }
    } else if (requiresFinish && !finishSatisfied) {
      missing.push('完工照');
    }
    const partText = supplyType === 'parts'
      ? ['含配件', sourceLabel(line.partSource || (line.partInfo && line.partInfo.partSource)), line.partBrand, line.partModel, line.warranty ? '质保：' + line.warranty : '']
        .filter(Boolean).join(' · ')
      : '';
    const partMeta = supplyType === 'parts' ? {
      detail: [
        sourceLabel(line.partSource || (line.partInfo && line.partInfo.partSource)),
        String(line.partBrand || '').trim(),
        String(line.partModel || '').trim()
      ].filter(Boolean).join(' · '),
      warranty: line.warranty ? '质保 ' + String(line.warranty).trim() : ''
    } : null;
    const reworking = order.qualityStatus === 'rework' && !order.repairCompletedAt;
    return {
      quoteLineId: line.id,
      workId: work.id || '',
      name: line.name,
      qty: line.qty,
      supplyType,
      requiresFinish,
      station,
      stationOverride: false,
      shareCandidate: shareCandidate ? {
        photoId: shareCandidate.photo.id,
        url: shareCandidate.photo.previewUrl || shareCandidate.photo.url,
        sourceName: shareCandidate.source.name || '',
        station: cleanStation(shareCandidate.source.station)
      } : null,
      reworking,
      partText,
      partMeta,
      note: work.note || '',
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsNote: work.oldPartsNote || '',
      // 已保存到服务端的基线值：草稿只保留与基线不同的未保存内容，保存单项后该项自动从草稿移除。
      savedBaseline: {
        note: work.note || '',
        oldPartsStatus: work.oldPartsStatus || '',
        oldPartsNote: work.oldPartsNote || '',
        oldPartPhotoIds: oldPartPhotoIds.slice(),
        station
      },
      completedAt: work.completedAt || null,
      editable: editable && (!work.completedAt || reworking),
      saving: false,
      noteAiState: '',
      noteAiMessage: '',
      noteAiProposal: '',
      noteAiApplied: false,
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

  makeItemKeepingUi(order, line, editable, prev) {
    const item = this.makeItem(order, line, editable);
    if (prev && prev.stationOverride
      && cleanStation(item.station) !== cleanStation(this.data.workStation)) {
      item.stationOverride = true;
    }
    return item;
  },

  // 序列化需要缓存的施工项内容：仅用户填写的说明/旧件信息 + 已上传但未保存的照片 url
  serializeDraftItems() {
    const result = [];
    this.data.items.forEach((item) => {
      const unsavedPhotos = (item.groups || []).reduce((acc, group) => acc.concat(
        (group.photos || [])
          .filter((photo) => !photo.saved && photo.url && !photo.uploadError)
          .map((photo) => ({
            kind: group.kind, url: photo.url, previewUrl: photo.previewUrl, clientId: photo.clientId, photoId: photo.photoId || ''
          }))
      ), []);
      // 没上传完的照片：保留本地临时路径，下次进来重新排队上传。
      const pendingPhotos = (item.groups || []).reduce((acc, group) => acc.concat(
        (group.photos || [])
          .filter((photo) => !photo.saved && !photo.url && photo.localPath)
          .map((photo) => ({
            kind: group.kind, localPath: photo.localPath, previewUrl: photo.previewUrl || photo.localPath, clientId: photo.clientId
          }))
      ), []);
      const base = item.savedBaseline || {};
      const noteDirty = String(item.note || '') !== String(base.note || '');
      const oldStatusDirty = String(item.oldPartsStatus || '') !== String(base.oldPartsStatus || '');
      const oldNoteDirty = String(item.oldPartsNote || '') !== String(base.oldPartsNote || '');
      const oldIdsDirty = JSON.stringify(item.oldPartPhotoIds || []) !== JSON.stringify(base.oldPartPhotoIds || []);
      const stationDirty = cleanStation(item.station) !== cleanStation(base.station);
      const hasContent = unsavedPhotos.length
        || pendingPhotos.length
        || noteDirty
        || oldStatusDirty
        || oldNoteDirty
        || oldIdsDirty
        || stationDirty;
      if (hasContent) {
        result.push({
          quoteLineId: item.quoteLineId,
          note: item.note || '',
          oldPartPhotoIds: item.oldPartPhotoIds || [],
          oldPartsStatus: item.oldPartsStatus || '',
          oldPartsNote: item.oldPartsNote || '',
          station: item.station || '',
          photos: unsavedPhotos,
          pendingPhotos
        });
      }
    });
    return { items: result };
  },

  // 按 quoteLineId 把本地未保存内容合并回服务端生成的 items（不覆盖已保存项）
  applyDraftItems(draft) {
    const order = this.data.order || {};
    const list = (draft && draft.payload && draft.payload.items) || [];
    if (!list.length) return false;
    const byId = new Map(list.map((entry) => [entry.quoteLineId, entry]));
    let changed = false;
    let missingPending = 0;
    const nextItems = this.data.items.map((item) => {
      const saved = byId.get(item.quoteLineId);
      if (!saved) return item;
      const patch = {};
      if (saved.note !== undefined && saved.note !== item.note) { patch.note = saved.note; changed = true; }
      if (saved.oldPartPhotoIds !== undefined
        && JSON.stringify(saved.oldPartPhotoIds) !== JSON.stringify(item.oldPartPhotoIds || [])) {
        const ids = Array.isArray(saved.oldPartPhotoIds) ? saved.oldPartPhotoIds : [];
        const refs = (order.photos || []).filter((photo) => ids.includes(photo.id) && ['intake', 'inspect'].includes(photo.stage));
        const ownOldPartPhotos = item.groups.find((group) => group.kind === 'old_part').photos
          .filter((photo) => !photo.referenced);
        patch.oldPartPhotoIds = ids;
        patch.groups = item.groups.map((group) => group.kind === 'old_part'
          ? withGroupPhotos(group, ownOldPartPhotos.concat(refs.map((photo) => ({
            ...photo, clientId: photo.id, saved: true, referenced: true
          }))))
          : group);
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
          const toAdd = draftPhotos.filter((ph) => groupAcceptsKind(group.kind, ph.kind))
            .filter((ph) => !group.photos.some((p) => p.url === ph.url || (ph.clientId && p.clientId === ph.clientId)));
          if (!toAdd.length) return group;
          changed = true;
          return withGroupPhotos(group, group.photos.concat(toAdd.map((ph) => ({
            clientId: ph.clientId || ('draft_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
            photoId: ph.photoId || '',
            url: ph.url,
            previewUrl: ph.previewUrl || ph.url,
            localPath: '',
            evidenceKind: ph.kind || group.kind,
            isNew: true,
            saved: false,
            uploading: false,
            uploadError: false
          }))));
        });
        patch.groups = groups;
      }
      // 上次没上传完的照片：临时文件还在就恢复并重新排队上传，被清理掉的丢弃并提示重拍。
      const draftPending = saved.pendingPhotos || [];
      if (draftPending.length) {
        const baseGroups = patch.groups || item.groups || [];
        const groups = baseGroups.map((group) => {
          const candidates = draftPending.filter((ph) => groupAcceptsKind(group.kind, ph.kind) && ph.localPath)
            .filter((ph) => !group.photos.some((p) => (ph.clientId && p.clientId === ph.clientId)
              || (ph.localPath && p.localPath === ph.localPath)));
          const toAdd = candidates.filter((ph) => tempFiles.exists(ph.localPath));
          missingPending += candidates.length - toAdd.length;
          if (!toAdd.length) return group;
          changed = true;
          return withGroupPhotos(group, group.photos.concat(toAdd.map((ph) => ({
            clientId: ph.clientId || ('draft_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
            url: '',
            previewUrl: ph.previewUrl || ph.localPath,
            localPath: ph.localPath,
            evidenceKind: ph.kind || group.kind,
            isNew: true,
            saved: false,
            uploading: true,
            uploadError: false
          }))));
        });
        patch.groups = groups;
      }
      return Object.keys(patch).length ? Object.assign({}, item, patch) : item;
    });
    const anyChanged = nextItems.some((it, index) => it !== this.data.items[index]);
    if (anyChanged) {
      this.setData({ items: nextItems }, () => {
        nextItems.forEach((item, index) => {
          this.refreshShareState(index);
          (item.groups || []).forEach((group) => {
            (group.photos || [])
              .filter((photo) => photo.localPath && !photo.url && photo.uploading && !photo.saved)
              .forEach((photo) => this.enqueueUpload(index, group.kind, photo));
          });
        });
      });
    }
    if (missingPending) {
      wx.showToast({ title: `有 ${missingPending} 张照片没能恢复，请重新拍摄`, icon: 'none', duration: 2600 });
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
    if (!String(item.note || '').trim()) {
      const noteKey = this.workFieldKey(index, 'note');
      validation.showErrors(this, [{
        key: noteKey,
        label: '施工说明',
        target: `work-note-${index}`,
        message: '请填写实际施工内容和验证结果，方便车主看懂'
      }], {
        title: '请补充施工说明',
        beforeScroll: () => this.setData({ noteFocus: null }),
        afterScroll: () => this.focusNoteInput(index)
      });
      return false;
    }
    const placeholder = findNotePlaceholder(item.note);
    if (placeholder) {
      const noteKey = this.workFieldKey(index, 'note');
      validation.showErrors(this, [{
        key: noteKey,
        label: '待补施工说明',
        target: `work-note-${index}`,
        message: `请将“${placeholder}”替换为实际施工和验证结果`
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
      noteAiState: '',
      noteAiMessage: '',
      noteAiProposal: '',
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
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds,
      station: item.station || '',
      complete: false,
      photos: this.collectPhotos(item)
    }).then((order) => {
      const refreshed = this.makeItemKeepingUi(order, this.findLine(order, item.quoteLineId), true, item);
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

  // 整单只填一次施工工位；只有确实换工位的项目才在本项里单独改。
  syncWorkStationFromItems() {
    const items = this.data.items || [];
    const stationValues = [...new Set(items
      .filter((item) => item.editable)
      .map((item) => cleanStation(item.station))
      .filter(Boolean))];
    let workStation = cleanStation(this.data.workStation);
    if (!workStation && stationValues.length) workStation = stationValues[0];
    const nextItems = items.map((item) => {
      const station = cleanStation(item.station) || (item.editable ? workStation : '');
      return Object.assign({}, item, {
        station,
        stationOverride: !!station && !!workStation && station !== workStation
      });
    });
    const changed = nextItems.some((item, index) => item.station !== items[index].station
      || item.stationOverride !== items[index].stationOverride);
    if (changed || workStation !== this.data.workStation) {
      this.setData({ items: nextItems, workStation });
    }
  },

  onWorkStationInput(event) {
    if (!this.data.canWrite || this.data.locked) return;
    const value = cleanStation(event.detail.value);
    const items = (this.data.items || []).map((item) => {
      if (!item.editable) return item;
      return Object.assign({}, item, { station: value, stationOverride: false });
    });
    this.setData({ workStation: value, items }, () => {
      items.forEach((item, index) => {
        if (item.editable) this.refreshShareState(index);
      });
      if (this.draft) this.draft.schedule();
    });
  },

  openStationOverride(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, { stationOverride: true });
  },

  clearStationOverride(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, {
      station: cleanStation(this.data.workStation),
      stationOverride: false
    }, () => this.refreshShareState(index));
  },

  // 工位与同工位共用完工照：共用只引用原图，不复制照片。
  onStationInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, { station: cleanStation(event.detail.value), stationOverride: true }, () => this.refreshShareState(index));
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
    const hasFinish = (item.groups || []).some((group) => (group.photos || []).some((photo) => {
      return photo.url && !photo.uploadError && FINISH_KINDS.includes(itemPhotoKind(photo, group));
    }));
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
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds: item.oldPartPhotoIds || [],
      station: item.station || '',
      complete: false,
      photos: this.collectPhotos(item)
    }, patch)).then((order) => {
      const refreshed = this.makeItemKeepingUi(order, this.findLine(order, item.quoteLineId), true, item);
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
    const photos = (item.groups || []).reduce((result, group) => result.concat((group.photos || [])
      .filter((photo) => photo.url && !photo.uploadError)
      .map((photo) => ({ ...photo, evidenceKind: itemPhotoKind(photo, group) }))), []);
    const note = String(item.note || '').trim();
    if (!note) missing.push('施工说明');
    else if (findNotePlaceholder(item.note)) missing.push('施工说明中的待补内容');
    const hasFinish = photos.some((photo) => FINISH_KINDS.includes(photo.evidenceKind));
    const hasNewPart = photos.some((photo) => NEW_PART_KINDS.includes(photo.evidenceKind));
    if (item.supplyType === 'parts') {
      if (!hasFinish && !hasNewPart) missing.push('完工 / 新件标识');
      else {
        if (!hasFinish) missing.push('完工照');
        if (!hasNewPart) missing.push('新件标识');
      }
      if (!['take', 'keep', 'not_applicable'].includes(item.oldPartsStatus)) missing.push('旧件去向');
      const hasOldPartReference = (item.oldPartPhotoIds || []).length > 0;
      if (!photos.some((photo) => photo.evidenceKind === 'old_part')
        && !hasOldPartReference && item.oldPartsStatus !== 'not_applicable') {
        missing.push('旧件依据或选择无旧件');
      }
    } else if (item.requiresFinish !== false && !hasFinish) {
      missing.push('完工照');
    }
    return { missing };
  },

  // AI 识图只读取当前项目自己上传的照片：检查图引用和同工位共用照不属于本项目施工现场。
  collectOwnWorkAiPhotos(item) {
    const photos = [];
    const seen = new Set();
    let uploading = false;
    let failed = false;
    (item.groups || []).forEach((group) => {
      (group.photos || []).forEach((photo) => {
        if (!photo || photo.referenced || photo.shared) return;
        if (photo.uploading) uploading = true;
        if (photo.uploadError) failed = true;
        if (!photo.url || photo.uploadError) return;
        const ref = photo.clientId || photo.id || photo.url;
        if (seen.has(ref)) return;
        seen.add(ref);
        if (photo.saved) {
          photos.push({
            clientId: photo.clientId || photo.id || ref,
            id: photo.id || photo.clientId || ref,
            saved: true,
            url: photo.url,
            evidenceKind: itemPhotoKind(photo, group)
          });
        } else {
          photos.push({
            clientId: photo.clientId || '',
            id: photo.photoId || photo.id || '',
            url: photo.url,
            evidenceKind: itemPhotoKind(photo, group)
          });
        }
      });
    });
    return { photos, uploading, failed };
  },

  workAiPayload(item, action) {
    return {
      action,
      quoteLineId: item.quoteLineId,
      note: item.note || '',
      oldPartsStatus: item.oldPartsStatus || '',
      oldPartsNote: item.oldPartsNote || '',
      photos: this.collectOwnWorkAiPhotos(item).photos
    };
  },

  recognizeWorkNote(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving || item.auditLoading || item.noteAiState === 'loading') return;
    const collected = this.collectOwnWorkAiPhotos(item);
    if (collected.uploading) {
      wx.showToast({ title: '照片正在上传，请稍候', icon: 'none' });
      return;
    }
    if (collected.failed) {
      wx.showToast({ title: '有图片上传失败，请重试或删除', icon: 'none' });
      return;
    }
    if (!collected.photos.length) {
      wx.showToast({ title: '请先上传施工照片，再使用 AI 识图', icon: 'none' });
      return;
    }
    const photos = collected.photos.slice(0, 12);
    const partial = collected.photos.length > photos.length ? `（仅识别前 ${photos.length} 张）` : '';
    const seq = this.nextWorkAiToken(item.quoteLineId);
    this.updateItem(index, {
      noteAiState: 'loading',
      noteAiMessage: (photos.length > 1 ? `正在综合识别 ${photos.length} 张照片…` : '正在识别施工照片…') + partial,
      noteAiProposal: ''
    });
    api.workAi(this.data.orderId, {
      action: 'recognize',
      quoteLineId: item.quoteLineId,
      note: item.note || '',
      photos
    }).then((result) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]
        || this.data.items[index].quoteLineId !== item.quoteLineId
        || this.data.items[index].noteAiState !== 'loading') return;
      const current = this.data.items[index];
      const suggestion = String((result && result.note) || '').trim();
      const caution = String((result && result.message) || '').trim();
      if (!result || result.unclear || !suggestion) {
        this.updateItem(index, {
          noteAiState: 'error',
          noteAiMessage: caution || '照片中无法确认具体施工内容，请补拍清晰照片或直接手工填写',
          noteAiProposal: ''
        });
        return;
      }
      const currentNote = String(current.note || '').trim();
      const hasWritten = !!currentNote && !findNotePlaceholder(currentNote);
      if (hasWritten && currentNote !== suggestion) {
        this.updateItem(index, {
          noteAiState: 'review',
          noteAiMessage: caution ? `已有手写内容，未覆盖；${caution}` : '已有手写内容，未覆盖；可采用建议',
          noteAiProposal: suggestion,
          noteAiApplied: true
        });
        return;
      }
      if (hasWritten) {
        this.updateItem(index, {
          noteAiState: 'success',
          noteAiMessage: caution ? `识别结果与当前施工说明一致；${caution}` : '识别结果与当前施工说明一致，无需修改',
          noteAiProposal: '',
          noteAiApplied: true
        });
        return;
      }
      const suggestionPlaceholder = findNotePlaceholder(suggestion);
      this.updateItem(index, {
        note: suggestion,
        noteAiState: suggestionPlaceholder ? 'error' : 'success',
        noteAiMessage: suggestionPlaceholder
          ? `已填入，请将“${suggestionPlaceholder}”改为实际施工内容`
          : (caution ? `已填入，请核对；${caution}` : '已结合照片和手写内容生成施工说明，请核对后保存'),
        noteAiProposal: '',
        noteAiApplied: true
      }, () => {
        if (suggestionPlaceholder) {
          this.focusWorkNote(index, `请将“${suggestionPlaceholder}”替换为实际施工和验证结果后再完工`);
        } else {
          validation.clearFieldError(this, this.workFieldKey(index, 'note'));
        }
      });
    }).catch((error) => {
      if (!this.isWorkAiCurrent(item.quoteLineId, seq) || !this.data.items[index]
        || this.data.items[index].quoteLineId !== item.quoteLineId
        || this.data.items[index].noteAiState !== 'loading') return;
      this.updateItem(index, {
        noteAiState: 'error',
        noteAiMessage: (error && error.message) || '暂时无法识别，请直接手工填写',
        noteAiProposal: ''
      });
    });
  },

  applyNoteAiProposal(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    const suggestion = String(item.noteAiProposal || '').trim();
    if (!suggestion) return;
    const placeholder = findNotePlaceholder(suggestion);
    this.updateItem(index, {
      note: suggestion,
      noteAiState: placeholder ? 'error' : 'success',
      noteAiMessage: placeholder
        ? `已采用建议，请将“${placeholder}”改为实际施工内容`
        : '已采用 AI 建议，请核对后保存',
      noteAiProposal: '',
      noteAiApplied: true
    }, () => {
      if (placeholder) {
        this.focusWorkNote(index, `请将“${placeholder}”替换为实际施工和验证结果后再完工`);
      } else {
        validation.clearFieldError(this, this.workFieldKey(index, 'note'));
      }
    });
  },

  ignoreNoteAiProposal(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || !item.editable || item.saving) return;
    this.updateItem(index, {
      noteAiState: 'success',
      noteAiMessage: '已保留手写内容',
      noteAiProposal: '',
      noteAiApplied: true
    });
  },

  auditWorkEvidence(event) {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    const index = Number(event.currentTarget.dataset.index);
    const item = this.data.items[index];
    if (!item || item.saving || item.auditLoading || item.noteAiState === 'loading') return;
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
        items[index] = this.makeItemKeepingUi(order || latestOrder, this.findLine(order || latestOrder, current.quoteLineId), true, current);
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
    const item = this.data.items[itemIndex] || {};
    this._photoQueue.enqueue(photo.clientId, { itemIndex, quoteLineId: item.quoteLineId || '', kind, photo });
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
    const { itemIndex, quoteLineId, kind, photo } = job;
    const liveIndex = this.data.items.findIndex((entry) => entry.quoteLineId === (quoteLineId || this.data.items[itemIndex]?.quoteLineId));
    const targetIndex = liveIndex >= 0 ? liveIndex : itemIndex;
    const refLineId = quoteLineId || this.data.items[targetIndex]?.quoteLineId || '';
    return api.uploadImage(photo.localPath, 'repair', {
      orderId: this.data.orderId,
      stage: 'repair',
      pendingRef: refLineId,
      evidenceKind: kind
    }).then((uploaded) => {
      this.updatePhotoById(targetIndex, kind, photo.clientId, {
        url: uploaded.url,
        previewUrl: uploaded.previewUrl || uploaded.url,
        photoId: uploaded.id || '',
        uploading: false,
        uploadError: false
      });
    }).catch((error) => {
      const stillExists = this.updatePhotoById(targetIndex, kind, photo.clientId, {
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
    const removeLocal = () => {
      const currentPhotos = this.data.items[itemIndex]?.groups?.[groupIndex]?.photos || [];
      const nextPhotos = currentPhotos.filter((entry) => entry.clientId !== photoId);
      this.setGroupPhotos(itemIndex, kind, nextPhotos);
    };
    if (photo.photoId) {
      api.deletePendingPhoto(this.data.orderId, photo.photoId)
        .then(removeLocal)
        .catch((error) => wx.showToast({ title: error.message || '删除照片失败，请重试', icon: 'none' }));
      return;
    }
    removeLocal();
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
      .map((photo) => Object.assign({
        url: photo.url,
        evidenceKind: itemPhotoKind(photo, group),
        caption: ''
      }, photo.photoId ? { id: photo.photoId } : {}))), []);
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
      oldPartsStatus: item.oldPartsStatus,
      oldPartsNote: item.oldPartsNote,
      oldPartPhotoIds: item.oldPartPhotoIds || [],
      station: item.station || '',
      complete,
      photos: this.collectPhotos(item)
    }).then((order) => {
      const refreshed = this.makeItemKeepingUi(order, this.findLine(order, item.quoteLineId), true, item);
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

  // ---------- 悬浮 AI 对话框：施工记录 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  // 对话加载完成后把每条回复的应用结果接回来：重新进入页面仍能处理待选择的冲突与撤回。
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

  // 本节点全部施工项目连同当前记录一起给模型：已有内容也要照实给结论，不一致由页面处理。
  buildAssistantContext() {
    const order = this.data.order || {};
    return {
      plate: order.plateNumber || '',
      items: (this.data.items || []).map((item) => ({
        name: item.name,
        checklistKey: item.quoteLineId,
        // 占位提示词不算记录：没写实质内容的项按空记录给模型。
        note: findNotePlaceholder(item.note) ? '' : String(item.note || ''),
        station: item.station || '',
        oldPartsStatus: item.oldPartsStatus || '',
        oldPartsNote: item.oldPartsNote || ''
      }))
    };
  },

  async onAssistantApply(event) {
    if (this.data.locked || !this.data.canWrite) return;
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
    // 应用结果写回这条回复并记审计：没有实际填入时服务端不记审计。
    api.assistantTrace(this.data.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  // 店员对「与原来不一致」的内容做出选择：采用新内容才写回页面，保留原内容只更新状态。
  async onAssistantResolve(event) {
    if (this.data.locked || !this.data.canWrite) return;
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
    // 采用新内容也记进这条回复的撤回快照：撤回后回到原来的记录。
    const undo = this.assistantUndoOf(messageId);
    if (detail.decision === 'accept' && undoHasChanges(undo)) {
      summary.undoable = true;
      summary.undo = undo;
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

  // 采用新内容：写回对应施工项目的说明、工位或旧件去向；写不回去时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const index = this.data.items.findIndex((item) => (conflict.checklistKey && item.quoteLineId === conflict.checklistKey)
      || (conflict.name && item.name === conflict.name));
    if (index < 0) return '施工项目已不在清单里';
    const item = this.data.items[index];
    if (item.locked) return '这一项已锁定，不能修改';
    if (!item.editable) return '这一项已完工，不能再修改';
    const field = String(conflict.field || '');
    const value = String(conflict.value || '').trim();
    if (!field || !value) return '这条内容已失效';
    const patch = {};
    // 采用前先记原值：这条回复仍可撤回。
    rememberUndoItem(this.assistantUndoOf(messageId || ''), this.workUndoItem(item));
    if (field === 'station') {
      patch[`items[${index}].station`] = cleanStation(value);
    } else if (field === 'oldPartsStatus') {
      patch[`items[${index}].oldPartsStatus`] = value;
    } else if (field === 'note' || field === 'oldPartsNote') {
      patch[`items[${index}].${field}`] = value;
    } else {
      return '这条内容已失效';
    }
    this.setData(patch, () => {
      this.refreshLocalAudit(index);
      this.refreshOldPartsBulk();
      if (this.draft) this.draft.schedule();
    });
    return '';
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能提交竣工检验 ----------
  // 缺口口径与「逐项完工 → 提交竣工检验」的校验一致，只是不改页面状态、不弹面板。
  assistantGaps() {
    const gaps = [];
    const order = this.data.order || {};
    // 已经送检（或已通过竣工检验）就不再有施工缺口。
    if (['pending', 'passed'].includes(order.qualityStatus)) return gaps;
    const items = this.data.items || [];
    if (!items.length) {
      gaps.push({ blocking: true, text: '还没有可施工项目：报价经车主确认后才会生成施工记录' });
      return gaps;
    }
    const reworkSince = order.qualityStatus === 'rework' && order.qualityCheckedAt
      ? Number(order.qualityCheckedAt)
      : 0;
    const unfinished = [];
    const missingByName = {};
    const uploading = [];
    items.forEach((item) => {
      const completedAt = Number(item.completedAt || 0);
      if (!completedAt || (reworkSince && completedAt < reworkSince)) unfinished.push(item.name);
      // 逐项完工的必填项与页面留证审核同一口径：说明、完工照、旧件去向。
      const missing = this.computeLocalAudit(item).missing;
      if (missing.length) {
        const key = missing.join('、');
        missingByName[key] = (missingByName[key] || []).concat(item.name);
      }
      if ((item.groups || []).some((group) => (group.photos || []).some((photo) => photo.uploading))) {
        uploading.push(item.name);
      }
    });
    const names = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ' 等' : '');
    if (unfinished.length) {
      gaps.push({ blocking: true, text: `未完工 ${unfinished.length} 项（${names(unfinished)}）：需逐项填写说明并确认完工` });
    }
    Object.keys(missingByName).forEach((key) => {
      gaps.push({ blocking: true, text: `「${names(missingByName[key])}」缺${key}` });
    });
    if (uploading.length) {
      gaps.push({ blocking: true, text: `「${names(uploading)}」的照片还在上传，传完再确认完工` });
    }
    return gaps;
  },

  // 进度说明与提交竣工检验的按钮状态：满足全部完工条件时主动提醒提交竣工检验。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const order = this.data.order || {};
    const submitted = ['pending', 'passed'].includes(order.qualityStatus);
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项施工内容`);
    if (done.items) doneParts.push(`更新 ${done.items} 项施工记录`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    if (submitted) parts.push('已提交竣工检验，等待检验结果');
    else if (blocking.length) parts.push(`还不能提交竣工检验：${blocking.map((gap) => gap.text).join('；')}`);
    else parts.push('施工已全部完工，可以提交竣工检验');
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance: {
        status: submitted ? 'done' : (blocking.length ? 'blocked' : 'ready'),
        choices: submitted ? [] : (blocking.length ? ['continue'] : ['next']),
        nextLabel: '提交竣工检验',
        hint: submitted
          ? '施工已提交竣工检验，等待检验结果再往下走'
          : (blocking.length
            ? '施工还没全部完工：补齐上面列出的缺口后再提交竣工检验'
            : '施工已全部完工，可以提交竣工检验')
      }
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求进入下一步：先按本页校验盘点，再交由页面原有的「提交竣工检验」执行。
  async onAssistantAdvance(event) {
    if (this.data.locked || !this.data.canWrite) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续施工：补齐上面列出的缺口后再提交竣工检验', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      this.refreshNextStep();
      const submitted = ['pending', 'passed'].includes((this.data.order || {}).qualityStatus);
      if (submitted) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: { status: 'done', choices: [], hint: '施工已提交竣工检验，等待检验结果再往下走' }
        });
        return;
      }
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'blocked',
            choices: ['continue'],
            hint: '施工还没全部完工：补齐上面列出的缺口后再提交竣工检验'
          }
        });
        return;
      }
      // 提交仍走页面原有的「提交竣工检验」：校验、状态推进与留痕都不变。
      this.submitForQuality();
      const started = this.data.completing === true;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? { status: 'done', choices: [], hint: '已提交竣工检验，等待检验结果' }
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

  // ---------- 改判与撤回：改完告知，随时能撤回 ----------
  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    if (!this.assistantUndo[messageId]) this.assistantUndo[messageId] = emptyUndo();
    return this.assistantUndo[messageId];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  // 页面上这一项当前的记录（占位提示词不算记录）。
  workRecordOf(item) {
    return {
      note: findNotePlaceholder(item.note) ? '' : String(item.note || ''),
      station: item.station || '',
      oldPartsStatus: item.oldPartsStatus || '',
      oldPartsNote: item.oldPartsNote || ''
    };
  },

  // 撤回快照：改动前的原值逐字记下，占位提示词也照原样还原。
  workUndoItem(item) {
    return {
      checklistKey: item.quoteLineId || '',
      name: item.name,
      note: String(item.note || ''),
      station: item.station || '',
      oldPartsStatus: item.oldPartsStatus || '',
      oldPartsNote: item.oldPartsNote || ''
    };
  },

  workRecordText(entry) {
    const parts = [];
    if (entry.note) parts.push(`说明「${entry.note}」`);
    if (entry.station) parts.push(`工位「${entry.station}」`);
    if (entry.oldPartsStatus) parts.push(`旧件去向「${OLD_PART_LABELS[entry.oldPartsStatus] || entry.oldPartsStatus}」`);
    if (entry.oldPartsNote) parts.push(`旧件说明「${entry.oldPartsNote}」`);
    return parts.join('，') || '未记录';
  },

  // 撤回某条回复的改动：按快照恢复施工记录，撤掉这次新增的照片。
  async undoAssistantApply(messageId) {
    const summary = (this.assistantSummaries || {})[messageId] || {};
    const snapshot = (this.assistantUndo || {})[messageId] || summary.undo || null;
    if (!snapshot) return { done: false, reason: '这条回复没有可撤回的改动', names: [] };
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了', names: [] };
    }
    if (this.data.locked || !this.data.canWrite) {
      return { done: false, reason: '当前不能修改施工记录，不能撤回', names: [] };
    }

    const patch = {};
    const names = [];
    const touched = new Set();
    let nextItems = (this.data.items || []).slice();
    (snapshot.items || []).forEach((entry) => {
      if (!entry || (!entry.checklistKey && !entry.name)) return;
      const index = nextItems.findIndex((item) => (entry.checklistKey && item.quoteLineId === entry.checklistKey)
        || (entry.name && item.name === entry.name));
      if (index < 0) return;
      const item = nextItems[index];
      if (item.locked || !item.editable) {
        names.push(`${item.name}（${item.locked ? '已锁定' : '已完工'}，未撤回）`);
        return;
      }
      nextItems[index] = Object.assign({}, item, {
        note: entry.note || '',
        station: entry.station || '',
        oldPartsStatus: OLD_PART_LABELS[entry.oldPartsStatus] ? entry.oldPartsStatus : '',
        oldPartsNote: entry.oldPartsNote || ''
      });
      touched.add(index);
      names.push(item.name);
    });

    // 这次新增的照片撤掉；原本就在页面上的照片保留。
    const addedPhotos = snapshot.photoUrls || [];
    let photosChanged = false;
    if (addedPhotos.length) {
      nextItems = nextItems.map((item, index) => {
        let itemChanged = false;
        const groups = (item.groups || []).map((group) => {
          const list = group.photos || [];
          const kept = list.filter((photo) => !(photo.isNew && addedPhotos.includes(photo.url)));
          if (kept.length === list.length) return group;
          itemChanged = true;
          photosChanged = true;
          return Object.assign({}, group, {
            photos: kept,
            visiblePhotos: kept.slice(0, 3),
            hiddenPhotoCount: Math.max(0, kept.length - 3)
          });
        });
        if (!itemChanged) return item;
        touched.add(index);
        return Object.assign({}, item, { groups });
      });
    }
    if (touched.size && (snapshot.items || []).length) patch.items = nextItems;
    else if (photosChanged) patch.items = nextItems;

    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, resolve));
      touched.forEach((index) => {
        this.refreshLocalAudit(index);
        this.refreshShareState(index);
      });
      this.refreshOldPartsBulk();
      this.refreshNextStep();
      if (this.draft) this.draft.schedule();
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关记录已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  // 店员在对话里点「撤回这次改动」。
  async onAssistantUndo(event) {
    const messageId = ((event && event.detail) || {}).messageId || '';
    if (!messageId || this.data.locked || !this.data.canWrite) return;
    const outcome = await this.undoAssistantApply(messageId);
    wx.showToast({
      title: outcome.done ? '已撤回这次改动' : outcome.reason,
      icon: 'none'
    });
  },

  // 把对话框草稿落到施工页：字段先填、照片归到项目、改判与删除只动被点名项，清单外发现只提示不建项。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const patch = {};
    const stagedPhotos = {};
    const touched = new Set();
    const receipts = [];
    const WORK_KEYS = ['note', 'station', 'oldPartsStatus', 'oldPartsNote'];
    const at = (index, field) => `items[${index}].${field}`;
    const indexOf = (draft) => {
      // 草稿条目用 key，冲突记录用 checklistKey，两种来源都要认。
      const key = String(draft.checklistKey || draft.key || '').trim();
      if (key) {
        const byKey = this.data.items.findIndex((item) => item.quoteLineId === key);
        if (byKey >= 0) return byKey;
      }
      const name = String(draft.name || '').trim();
      return name ? this.data.items.findIndex((item) => item.name === name) : -1;
    };
    const writeField = (index, field, value) => {
      const item = this.data.items[index];
      if (item) rememberUndoItem(undo, this.workUndoItem(item));
      if (field === 'station') {
        patch[at(index, 'station')] = cleanStation(value);
      } else {
        patch[at(index, field)] = value;
      }
      touched.add(index);
    };

    (result.items || []).forEach((draft) => {
      const index = indexOf(draft);
      // 施工项来自已确认报价，不在对话框里新建；对不上的只提示，不静默丢掉。
      if (index < 0) {
        applier.addReview(`${draft.name}（施工项来自已确认报价，需另行确认）`);
        return;
      }
      const item = this.data.items[index];
      const blocked = item.locked ? '已锁定' : (!item.editable ? '已完工，不能修改' : '');
      if (blocked) {
        applier.addSkipped(`${item.name}（${blocked}）`);
        return;
      }

      // 施工说明：占位提示词视为空白；已有内容与这次看到的不一致时生成待选。
      const noteValue = String(draft.note || '').trim();
      if (noteValue) {
        const currentNote = findNotePlaceholder(item.note) ? '' : String(item.note || '').trim();
        applier.field({
          label: `${item.name}施工说明`,
          key: 'note',
          name: item.name,
          checklistKey: item.quoteLineId,
          value: noteValue,
          current: currentNote,
          originIndex: draft.sourceIndex,
          write: (value) => writeField(index, 'note', value)
        });
      }
      if (draft.station) {
        applier.field({
          label: `${item.name}工位`,
          key: 'station',
          name: item.name,
          checklistKey: item.quoteLineId,
          value: draft.station,
          current: item.station,
          same: (a, b) => cleanStation(a) === cleanStation(b),
          originIndex: draft.sourceIndex,
          write: (value) => writeField(index, 'station', value)
        });
      }
      if (draft.oldPartsStatus) {
        applier.field({
          label: `${item.name}旧件去向`,
          key: 'oldPartsStatus',
          name: item.name,
          checklistKey: item.quoteLineId,
          value: OLD_PART_LABELS[draft.oldPartsStatus] || '',
          current: OLD_PART_LABELS[item.oldPartsStatus] || '',
          originIndex: draft.sourceIndex,
          conflictValue: draft.oldPartsStatus,
          write: () => writeField(index, 'oldPartsStatus', draft.oldPartsStatus)
        });
      }
      if (draft.oldPartsNote) {
        applier.field({
          label: `${item.name}旧件说明`,
          key: 'oldPartsNote',
          name: item.name,
          checklistKey: item.quoteLineId,
          value: draft.oldPartsNote,
          current: item.oldPartsNote,
          originIndex: draft.sourceIndex,
          write: (value) => writeField(index, 'oldPartsNote', value)
        });
      }
    });

    // 改判：只动被点名的那一项，没点名的施工项保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix || fix.kind === 'field') return;
      const index = indexOf(fix);
      if (index < 0) {
        applier.addSkipped(`${fix.name || '施工项目'}（不在施工清单里，未改判）`);
        return;
      }
      const item = this.data.items[index];
      if (item.locked || !item.editable) {
        applier.addSkipped(`${item.name}（${item.locked ? '已锁定' : '已完工'}，未改判）`);
        return;
      }
      const before = this.workRecordOf(item);
      const next = {};
      WORK_KEYS.forEach((key) => {
        let value = fix[key] == null ? '' : String(fix[key]);
        if (key === 'oldPartsStatus' && value && !OLD_PART_LABELS[value]) value = '';
        if (key === 'station') value = cleanStation(value);
        // 改判里没提到的字段留空表示保持原值。
        next[key] = value || before[key];
      });
      const changed = WORK_KEYS.filter((key) => next[key] !== before[key]);
      if (!changed.length) {
        applier.addSkipped(`${item.name}（与页面记录一致，未改动）`);
        return;
      }
      changed.forEach((key) => writeField(index, key, next[key]));
      receipts.push(correctionReceipt('correct', item.name, this.workRecordText(before), this.workRecordText(next), fix.reason));
    });

    // 删除：清空被点名那一项的施工记录，施工项目本身保留在清单里。
    (result.removals || []).forEach((entry) => {
      if (!entry || entry.kind === 'field') return;
      const index = indexOf(entry);
      if (index < 0) {
        applier.addSkipped(`${entry.name || '施工项目'}（不在施工清单里）`);
        return;
      }
      const item = this.data.items[index];
      if (item.locked || !item.editable) {
        applier.addSkipped(`${item.name}（${item.locked ? '已锁定' : '已完工'}，未删除）`);
        return;
      }
      const before = this.workRecordOf(item);
      if (!WORK_KEYS.some((key) => before[key])) {
        applier.addSkipped(`${item.name}（页面本来就没有记录）`);
        return;
      }
      WORK_KEYS.forEach((key) => writeField(index, key, ''));
      receipts.push(correctionReceipt('remove', item.name, this.workRecordText(before), '已清空这一项的施工记录', entry.reason));
    });

    // 这次发来的照片按类别归到对应施工项目；归不上的留作其它项目的照片。
    (result.photos || []).forEach((entry) => {
      const photo = applier.photoAt(entry.sourceIndex);
      if (!photo || !photo.url) return;
      const index = indexOf(entry);
      if (index < 0) return;
      const item = this.data.items[index];
      let kind = entry.kind === 'before' ? 'assembly' : entry.kind;
      if (item.supplyType === 'parts' && (kind === 'finish' || kind === 'new_part')) kind = WORK_RESULT_KIND;
      if (kind === 'torque' && !(item.groups || []).some((group) => group.kind === 'torque')) kind = 'assembly';
      const groupIndex = (item.groups || []).findIndex((group) => group.kind === kind);
      if (groupIndex < 0) return;
      if (item.locked || !item.editable) {
        applier.addSkipped(`${item.name}（${item.locked ? '已锁定' : '已完工'}，照片未挂上）`);
        return;
      }
      const stageKey = `${index}|${kind}`;
      if (!stagedPhotos[stageKey]) {
        stagedPhotos[stageKey] = { index, groupIndex, photos: (item.groups[groupIndex].photos || []).slice() };
      }
      const bucket = stagedPhotos[stageKey];
      if (bucket.photos.some((photo2) => photo2.url === photo.url)) return;
      bucket.photos.push({
        clientId: 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        url: photo.url,
        previewUrl: photo.previewUrl || photo.url,
        localPath: '',
        evidenceKind: kind,
        isNew: true,
        saved: false,
        uploading: false,
        uploadError: false
      });
      rememberUndoPhoto(undo, photo.url);
      touched.add(index);
      applier.addEvidence(`${item.name}${((item.groups || []).find((group) => group.kind === kind) || {}).label || ''}`);
    });
    Object.keys(stagedPhotos).forEach((stageKey) => {
      const bucket = stagedPhotos[stageKey];
      patch[`items[${bucket.index}].groups[${bucket.groupIndex}].photos`] = bucket.photos;
      patch[`items[${bucket.index}].groups[${bucket.groupIndex}].visiblePhotos`] = bucket.photos.slice(0, 3);
      patch[`items[${bucket.index}].groups[${bucket.groupIndex}].hiddenPhotoCount`] = Math.max(0, bucket.photos.length - 3);
    });

    // 清单之外的发现不能丢：施工项不能自建，只在对话里点名让店员确认。
    (result.custom || []).forEach((entry) => {
      applier.addReview(`${entry.name}${entry.note ? `（${entry.note}）` : ''}（清单外发现，需另行确认是否增项）`);
    });

    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    const counts = { fields: outcome.fields.length, items: outcome.items.length, custom: outcome.custom.length, photos: (photos || []).length };

    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, resolve));
      touched.forEach((index) => {
        this.refreshLocalAudit(index);
        this.refreshShareState(index);
      });
      this.refreshOldPartsBulk();
      this.refreshNextStep();
      if (this.draft) this.draft.schedule();
    }
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能提交竣工检验。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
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
    this.setData({ 'assist.canDecide': canDecide });
    return api.getWorkAssist(this.data.orderId).then((view) => {
      if (!this.isAssistCurrent(token)) return;
      this.applyAssistView(view);
    }).catch(() => {});
  },

  applyAssistView(view) {
    if (this._unloaded || !view) return;
    this.setData({ 'assist.canAssist': !!view.canAssist });
  },

  findLine(order, quoteLineId) {
    for (const quote of order.quotes || []) {
      const line = (quote.lines || []).find((entry) => entry.id === quoteLineId);
      if (line) return line;
    }
    return { id: quoteLineId, name: '维修项目', supplyType: 'service' };
  }
});
