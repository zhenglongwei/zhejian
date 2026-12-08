const api = require('../../services/api');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

// 检查结果四态：未检查为默认（result 为空串）
const RESULTS = [
  { key: 'normal', label: '正常', short: '正常', icon: '✓' },
  { key: 'abnormal', label: '异常', short: '异常', icon: '!' },
  { key: '', label: '未检查', short: '未检', icon: '○' },
  { key: 'na', label: '不适用', short: '不适用', icon: '—' }
];

// 异常项处理结论三分类
const HANDLING_OPTIONS = [
  { key: 'now', label: '本次要做', desc: '纳入本次施工' },
  { key: 'suggest', label: '建议做', desc: '写入报价建议' },
  { key: 'observe', label: '遗留观察', desc: '暂不处理' }
];

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'abnormal', label: '异常' },
  { key: 'unchecked', label: '未检' },
  { key: 'required', label: '待必检' }
];

const GROUP_CODES = ['A', 'B', 'C', 'D'];
const HANDLING_LABELS = { now: '本次要做', suggest: '建议做', observe: '遗留观察' };

const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_YEAR_CODES = 'ABCDEFGHJKLMNPRSTVWXY123456789';

function isValidVin(value) {
  const vin = normalizeVin(value);
  return VIN_RE.test(vin) && VIN_YEAR_CODES.includes(vin[9]);
}

function normalizeVin(value) {
  return String(value || '').toUpperCase().replace(/[\s-]/g, '');
}

function formatRecognizedPlate(value) {
  const plate = String(value || '').trim().toUpperCase().replace(/[\s·.]/g, '');
  const match = plate.match(/^([\u4e00-\u9fa5][A-Z])([A-Z0-9]{5,6})$/);
  return match ? match[1] + '·' + match[2] : plate;
}

function inspectionPhotoView(photo, recordsLocked, readOnly) {
  const hasCaption = photo.caption && photo.caption !== '待配文';
  return Object.assign({}, photo, {
    caption: photo.caption === '待配文' ? '' : photo.caption,
    captionSource: photo.captionSource || '',
    previewUrl: photo.previewUrl || photo.url,
    uploading: false,
    uploadError: false,
    locked: !photo.isNew && (readOnly || (recordsLocked && (photo.captionStatus === 'confirmed' || (!photo.captionStatus && hasCaption))))
  });
}

function publicPhoto(photo) {
  return {
    id: photo.isNew ? undefined : photo.id,
    url: photo.url,
    caption: photo.caption || '',
    captionSource: photo.captionSource || '',
    stage: photo.stage || 'inspect',
    itemKey: photo.itemKey || '',
    bodyPart: photo.bodyPart || '',
    evidenceKind: photo.evidenceKind || ''
  };
}

// 清单项视图：saved 为服务端已存数据，entry 为清单定义（自由发现项为 null）
function makeItemView(options) {
  const saved = options.saved || {};
  const entry = options.entry || null;
  const liftBlocked = !!(options.liftRequired && !options.liftDone);
  return {
    key: options.key,
    id: saved.id || '',
    name: options.name,
    groupName: options.groupName,
    checklistKey: entry ? entry.key : '',
    result: saved.result || '',
    handling: saved.handling || '',
    handlingLabel: HANDLING_LABELS[saved.handling] || '',
    note: saved.note || '',
    bodyPart: saved.bodyPart || '',
    boundPhotos: [],
    photoCount: 0,
    safety: entry ? !!entry.safety : false,
    quantified: entry ? !!entry.quantified : false,
    quickRequired: entry ? entry.quick === 'required' : false,
    fullRequired: entry ? entry.full === 'required' : false,
    liftRequired: !!options.liftRequired,
    liftBlocked,
    requiredNow: false,
    visible: true,
    invalid: false,
    errorText: '',
    seq: options.seq || '',
    anchor: options.key,
    defaultAction: entry ? entry.defaultAction : 'suggest',
    photoOptional: !!(entry && entry.photoOptional),
    locked: !!options.locked
  };
}

Page({
  data: {
    orderId: '',
    order: null,
    intake: {
      plate: '',
      vin: '',
      brand: '',
      model: '',
      modelYear: '',
      engineModel: '',
      chassisCode: '',
      displacement: '',
      gearbox: '',
      mileage: '',
      demand: '',
      ownerName: '',
      ownerPhone: ''
    },
    results: RESULTS,
    handlingOptions: HANDLING_OPTIONS,
    belongingOptions: [
      { label: '随车工具', selected: false },
      { label: '备胎', selected: false },
      { label: '三角警示牌', selected: false },
      { label: '灭火器', selected: false },
      { label: '儿童座椅', selected: false },
      { label: '贵重物品已带走', selected: false }
    ],
    fuelLevel: '',
    belongings: '',
    precheckCompleted: false,
    precheckMode: 'quick',
    liftDone: false,
    symptomCondition: '',
    checklist: [],
    extras: [],
    filters: FILTERS,
    checkFilter: 'all',
    collapsedGroups: {},
    visibleCount: 0,
    totalCount: 0,
    extrasMeta: { total: 0, doneCount: 0, abnormalCount: 0, visibleCount: 0 },
    progress: {
      checked: 0, total: 0, percent: 0, abnormal: 0, unchecked: 0, na: 0,
      requiredTotal: 0, requiredChecked: 0, requiredLeft: 0, optionalChecked: 0
    },
    unboundPhotos: [],
    completionHint: '',
    navOffset: 76,
    accessDenied: false,
    photos: [],
    recordsLocked: false,
    intakeLocked: false,
    intakeExpanded: true,
    intakeMoreExpanded: false,
    readOnly: false,
    orderLocked: false,
    permissionReadOnly: false,
    plateRecognizing: false,
    vinRecognizing: false,
    vinDecoding: false,
    saving: false,
    captionEditor: {
      visible: false,
      index: -1,
      previewUrl: '',
      itemName: '',
      caption: '',
      originalCaption: '',
      canEdit: false,
      aiLoading: false,
      aiMessage: '',
      aiError: false
    }
  },

  onBack() {
    wx.navigateBack();
  },

  onUnload() {
    this._captionRequestSeq = (this._captionRequestSeq || 0) + 1;
    if (this.onNetworkRestored) wx.offNetworkStatusChange(this.onNetworkRestored);
  },

  onShow() {
    const perm = refreshPermissions(this);
    const permissionReadOnly = !perm.precheckWrite;
    this.setData({
      accessDenied: !perm.orderRead,
      permissionReadOnly,
      readOnly: permissionReadOnly || this.data.orderLocked
    });
  },

  onLoad(options) {
    refreshPermissions(this);
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const statusBarHeight = info.statusBarHeight || 20;
      this.setData({ navOffset: statusBarHeight + 48 + 12 });
    } catch (error) {
      // 使用默认偏移
    }
    if (!options.id) {
      wx.showToast({ title: '缺少工单编号', icon: 'none' });
      return;
    }
    this.setData({ orderId: options.id });
    this.onNetworkRestored = (res) => {
      if (res.isConnected) this.retryFailedUploads();
    };
    wx.onNetworkStatusChange(this.onNetworkRestored);
    this.loadOrder(options.id);
  },

  async loadOrder(orderId) {
    try {
      let order = await api.getOrder(orderId);
      const orderLocked = !!(order.deliveredAt || order.cancelledAt || order.report);
      const permissionReadOnly = !this.data.perm.precheckWrite;
      const readOnly = orderLocked || permissionReadOnly;
      const quoteIssued = !!(order.mainQuote && ['sent', 'confirmed'].includes(order.mainQuote.status));
      const recordsLocked = !!order.recordsLocked || quoteIssued;
      const intakeLocked = !!order.intakeLocked || recordsLocked || readOnly;
      if (!readOnly && !recordsLocked && ['none', 'skipped'].includes(order.inspectState)) {
        order = await api.updateOrder(orderId, {
          inspectState: 'doing',
          timelineText: order.inspectState === 'skipped' ? '报价后补做检测' : '开始预检'
        });
      }

      const liftDone = !!order.liftDone;
      const built = this.buildChecklist(order.inspectionItems || [], liftDone, readOnly, recordsLocked);

      const photos = (order.photos || [])
        .filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake'))
        .map((photo) => inspectionPhotoView(photo, recordsLocked, readOnly));

      // 服务端照片绑定的是检查项 id，映射回客户端 key
      const idToItemKey = new Map();
      built.checklist.forEach((group) => group.items.forEach((item) => {
        if (item.id) idToItemKey.set(item.id, item.key);
      }));
      built.extras.forEach((item) => {
        if (item.id) idToItemKey.set(item.id, item.key);
      });
      photos.forEach((photo) => {
        photo.itemKey = idToItemKey.get(photo.inspectionItemId) || '';
      });
      const appearanceItem = built.checklist[0] && built.checklist[0].items
        .find((item) => item.checklistKey === 'body_parts');
      photos.forEach((photo) => {
        if (photo.evidenceKind) photo.itemKey = '';
        if (!photo.itemKey && !photo.evidenceKind && (photo.stage || 'intake') === 'intake' && appearanceItem) {
          photo.itemKey = appearanceItem.key;
          photo.bodyPart = photo.bodyPart || '车身外观';
          if (!photo.caption) photo.caption = '车身外观与车况留证';
        }
      });
      if (appearanceItem) {
        const appearancePhotos = photos.filter((photo) => photo.itemKey === appearanceItem.key);
        if (!appearanceItem.bodyPart && appearancePhotos.some((photo) => photo.bodyPart)) {
          appearanceItem.bodyPart = appearancePhotos.find((photo) => photo.bodyPart).bodyPart;
        }
      }

      this.setData({
        order,
        intake: {
          plate: order.plate === '浙A·待登记' ? '' : (order.plate || ''),
          vin: order.vin || '',
          brand: order.brand || '',
          model: order.model || '',
          modelYear: order.modelYear || '',
          engineModel: order.engineModel || '',
          chassisCode: order.chassisCode || '',
          displacement: order.displacement || '',
          gearbox: order.gearbox || '',
          mileage: order.mileage || '',
          demand: order.demand || '',
          ownerName: order.ownerName || '',
          ownerPhone: order.ownerPhone || ''
        },
        fuelLevel: order.fuelLevel || '',
        belongings: order.belongings || '',
        belongingOptions: this.belongingOptionsFromText(order.belongings || ''),
        precheckCompleted: !!order.precheckCompletedAt,
        precheckMode: order.precheckMode === 'full' ? 'full' : 'quick',
        liftDone,
        symptomCondition: order.symptomCondition || '',
        checklist: built.checklist,
        extras: built.extras,
        photos,
        recordsLocked,
        intakeLocked,
        orderLocked,
        permissionReadOnly,
        readOnly,
        intakeExpanded: !(order.plate && order.mileage && order.demand)
      }, () => {
        this.applyBodyPartFromPhotos();
        this.syncItemPhotos();
        this.refreshGroupSummaries();
      });
      this.lastDecodedVin = order.vin || '';
      this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
      this.vinDecodePromise = null;
    } catch (error) {
      wx.showToast({ title: error.message || '预检单加载失败', icon: 'none' });
    }
  },

  buildChecklist(savedItems, liftDone, readOnly, recordsLocked) {
    const byKey = new Map();
    const byName = new Map();
    (savedItems || []).forEach((item) => {
      byName.set(item.name, item);
      if (item.checklistKey) byKey.set(item.checklistKey, item);
    });

    let seq = 0;
    const checklist = PRECHECK_CHECKLIST.map((group, gi) => ({
      group: group.group,
      groupName: group.groupName,
      code: GROUP_CODES[gi] || String(gi + 1),
      liftRequired: !!group.liftRequired,
      collapsed: false,
      visibleCount: group.items.length,
      summary: '',
      items: group.items.map((entry) => {
        const saved = byKey.get(entry.key) || byName.get(entry.name) || null;
        seq += 1;
        return makeItemView({
          key: 'c_' + entry.key,
          name: entry.name,
          groupName: group.groupName,
          entry,
          saved,
          seq: String(seq).padStart(2, '0'),
          liftRequired: !!group.liftRequired,
          liftDone,
          locked: readOnly || (recordsLocked && !!(saved && (saved.state || saved.result)))
        });
      })
    }));

    const checklistKeys = new Set(PRECHECK_CHECKLIST.flatMap((group) => group.items.map((item) => item.key)));
    const checklistNames = new Set(PRECHECK_CHECKLIST.flatMap((group) => group.items.map((item) => item.name)));
    const extras = (savedItems || [])
      .filter((item) => !checklistKeys.has(item.checklistKey) && !checklistNames.has(item.name))
      .map((item, index) => makeItemView({
        key: item.id ? 'k_' + item.id : 'new_' + Date.now() + '_' + index,
        name: item.name,
        groupName: '其他发现',
        entry: null,
        saved: item,
        seq: '+' + String(index + 1).padStart(2, '0'),
        locked: readOnly || (recordsLocked && !!(item.state || item.result))
      }));
    return { checklist, extras };
  },

  allItems() {
    return this.data.checklist.reduce((acc, group) => acc.concat(group.items), []).concat(this.data.extras);
  },

  itemPath(list, gi, ii) {
    return list === 'checklist' ? `checklist[${gi}].items[${ii}]` : `extras[${ii}]`;
  },

  findItem(list, gi, ii) {
    if (list === 'checklist') {
      const group = this.data.checklist[Number(gi)];
      return group ? group.items[Number(ii)] : null;
    }
    return this.data.extras[Number(ii)] || null;
  },

  itemRefs() {
    const refs = [];
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      refs.push({ item, list: 'checklist', gi, ii, path: `checklist[${gi}].items[${ii}]` });
    }));
    this.data.extras.forEach((item, ii) => {
      refs.push({ item, list: 'extras', gi: 0, ii, path: `extras[${ii}]` });
    });
    return refs;
  },

  // 照片列表变化后同步各项的绑定照片与照片绑定标记
  syncItemPhotos() {
    const photos = this.data.photos;
    const byItemKey = new Map();
    photos.forEach((photo, index) => {
      const itemKey = photo.itemKey || '';
      if (!itemKey) return;
      if (!byItemKey.has(itemKey)) byItemKey.set(itemKey, []);
      byItemKey.get(itemKey).push(Object.assign({}, photo, { photosIndex: index }));
    });
    const itemNameByKey = new Map();
    this.data.checklist.forEach((group) => group.items.forEach((item) => itemNameByKey.set(item.key, item.name)));
    this.data.extras.forEach((item) => itemNameByKey.set(item.key, item.name));

    const patch = {};
    const nextSignatures = {};
    const last = this.lastBoundSignatures || {};
    const apply = (item, path) => {
      const bound = byItemKey.get(item.key) || [];
      const sig = bound.map((photo) => [photo.id, photo.url, photo.caption || '', photo.captionSource || '', photo.locked ? 1 : 0, photo.uploading ? 1 : 0, photo.uploadError ? 1 : 0].join(':')).join('|');
      nextSignatures[item.key] = sig;
      if (last[item.key] !== sig) {
        patch[path + '.boundPhotos'] = bound;
        patch[path + '.photoCount'] = bound.length;
      }
    };
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => apply(item, `checklist[${gi}].items[${ii}]`)));
    this.data.extras.forEach((item, ei) => apply(item, `extras[${ei}]`));

    const nextPhotoNames = photos.map((photo) => (photo.itemKey ? (itemNameByKey.get(photo.itemKey) || '') : ''));
    const lastPhotoNames = this.lastPhotoNames || [];
    nextPhotoNames.forEach((name, index) => {
      if (lastPhotoNames[index] !== name) patch[`photos[${index}].boundName`] = name;
    });
    this.lastBoundSignatures = nextSignatures;
    this.lastPhotoNames = nextPhotoNames;

    if (Object.keys(patch).length) this.setData(patch, () => this.refreshGroupSummaries());
  },

  isRequiredNow(item) {
    return this.data.precheckMode === 'full' ? item.fullRequired : item.quickRequired;
  },

  itemMatchesFilter(item, filter) {
    if (filter === 'abnormal') return item.result === 'abnormal';
    if (filter === 'unchecked') return item.result === '';
    if (filter === 'required') return item.requiredNow && !item.result;
    return true;
  },

  refreshGroupSummaries() {
    const patch = {};
    const filter = this.data.checkFilter;
    const all = this.allItems();
    const photos = this.data.photos;
    let abnormalAll = 0;
    let evidenceMissing = 0;
    let naMissing = 0;
    let checked = 0;
    let requiredTotal = 0;
    let requiredChecked = 0;
    let requiredLeft = 0;
    let optionalChecked = 0;
    let visibleCount = 0;

    const evidenceOf = (item) => {
      const photoReady = photos.some((photo) => photo.itemKey === item.key && photo.url && !photo.uploadError);
      const bodyReady = !!(item.bodyPart && String(item.bodyPart).trim());
      const noteReady = !!(item.note && String(item.note).trim());
      const handlingReady = !!item.handling;
      return {
        photoReady,
        bodyReady,
        noteReady,
        handlingReady,
        evidenceComplete: photoReady && bodyReady && noteReady && handlingReady
      };
    };

    const updateItemState = (item, path, requiredNow, visible, countsProgress) => {
      const evidence = evidenceOf(item);
      if (item.requiredNow !== requiredNow) patch[path + '.requiredNow'] = requiredNow;
      if (item.visible !== visible) patch[path + '.visible'] = visible;
      Object.keys(evidence).forEach((key) => {
        if (item[key] !== evidence[key]) patch[path + '.' + key] = evidence[key];
      });
      if (visible) visibleCount += 1;
      if (countsProgress && item.result) checked += 1;
      if (item.result === 'abnormal') {
        abnormalAll += 1;
        if (!evidence.evidenceComplete) evidenceMissing += 1;
      }
      if (item.result === 'na' && !evidence.noteReady) naMissing += 1;
    };

    this.data.checklist.forEach((group, gi) => {
      const counts = { normal: 0, abnormal: 0, na: 0, unchecked: 0 };
      let groupRequiredLeft = 0;
      let groupVisible = 0;
      group.items.forEach((item, ii) => {
        const bucket = item.result === 'na' ? 'na' : (counts[item.result] !== undefined ? item.result : 'unchecked');
        counts[bucket] += 1;
        const requiredNow = this.isRequiredNow(item);
        if (requiredNow) {
          requiredTotal += 1;
          if (item.result) requiredChecked += 1;
          else groupRequiredLeft += 1;
        } else if (item.result) {
          optionalChecked += 1;
        }
        const visible = this.itemMatchesFilter(Object.assign({}, item, { requiredNow }), filter);
        if (visible) groupVisible += 1;
        updateItemState(item, `checklist[${gi}].items[${ii}]`, requiredNow, visible, true);
      });
      requiredLeft += groupRequiredLeft;
      const total = group.items.length;
      const summary = '正常 ' + counts.normal + ' · 异常 ' + counts.abnormal + ' · 未检查 ' + counts.unchecked
        + (counts.na ? ' · 不适用 ' + counts.na : '');
      const groupPatch = {
        summary,
        doneCount: counts.normal + counts.abnormal + counts.na,
        abnormalCount: counts.abnormal,
        uncheckedCount: counts.unchecked,
        naCount: counts.na,
        requiredLeft: groupRequiredLeft,
        visibleCount: groupVisible,
        percent: total ? Math.round((counts.normal + counts.abnormal + counts.na) / total * 100) : 0
      };
      Object.keys(groupPatch).forEach((key) => {
        if (group[key] !== groupPatch[key]) patch[`checklist[${gi}].${key}`] = groupPatch[key];
      });
    });

    const extras = this.data.extras;
    const extrasMeta = {
      total: extras.length,
      doneCount: extras.filter((item) => !!item.result).length,
      abnormalCount: extras.filter((item) => item.result === 'abnormal').length,
      visibleCount: 0
    };
    extras.forEach((item, ei) => {
      const visible = this.itemMatchesFilter(Object.assign({}, item, { requiredNow: false }), filter);
      if (visible) extrasMeta.visibleCount += 1;
      updateItemState(item, `extras[${ei}]`, false, visible);
    });

    const total = this.data.checklist.reduce((sum, group) => sum + group.items.length, 0);
    const unchecked = Math.max(total - checked, 0);
    const percent = requiredTotal ? Math.round(requiredChecked / requiredTotal * 100) : 0;
    const issues = [];
    if (requiredLeft) issues.push('必检未选 ' + requiredLeft);
    if (evidenceMissing) issues.push('异常证据待补 ' + evidenceMissing);
    if (naMissing) issues.push('不适用原因待填 ' + naMissing);
    let completionHint = '清单已填完，请核对异常项的处理结论';
    if (issues.length) completionHint = issues.join(' · ');
    else if (!abnormalAll) completionHint = '清单已完成，可以提交预检';
    else completionHint = '检查结果已填，请确认异常项处理与证据';

    const progress = {
      checked,
      total,
      percent,
      abnormal: abnormalAll,
      unchecked,
      na: all.filter((item) => item.result === 'na').length,
      requiredTotal,
      requiredChecked,
      requiredLeft,
      optionalChecked,
      evidenceMissing,
      naMissing
    };
    const oldProgress = this.data.progress || {};
    Object.keys(progress).forEach((key) => {
      if (oldProgress[key] !== progress[key]) patch[`progress.${key}`] = progress[key];
    });
    if (this.data.completionHint !== completionHint) patch.completionHint = completionHint;
    if (this.data.visibleCount !== visibleCount) patch.visibleCount = visibleCount;
    if (JSON.stringify(this.data.extrasMeta) !== JSON.stringify(extrasMeta)) patch.extrasMeta = extrasMeta;

    const filterCounts = {
      all: total + extras.length,
      abnormal: abnormalAll,
      unchecked: unchecked + extras.filter((item) => !item.result).length,
      required: requiredLeft
    };
    const filters = FILTERS.map((entry) => Object.assign({}, entry, { count: filterCounts[entry.key] || 0 }));
    if (JSON.stringify(filters) !== JSON.stringify(this.data.filters)) patch.filters = filters;

    // 未绑定检查项的历史/暂存照片单独保留，避免隐藏统一照片区后无处查看
    const unboundPhotos = this.data.photos
      .map((photo, index) => Object.assign({}, photo, { photosIndex: index }))
      .filter((photo) => !photo.itemKey && !photo.evidenceKind);
    const oldUnbound = this.data.unboundPhotos || [];
    if (unboundPhotos.length !== oldUnbound.length
      || unboundPhotos.some((photo, index) => photo.id !== oldUnbound[index].id
        || photo.url !== oldUnbound[index].url
        || photo.caption !== oldUnbound[index].caption
        || photo.captionSource !== oldUnbound[index].captionSource
        || photo.locked !== oldUnbound[index].locked
        || photo.uploadError !== oldUnbound[index].uploadError)) {
      patch.unboundPhotos = unboundPhotos;
    }
    if (Object.keys(patch).length) this.setData(patch);
  },

  onFilterChange(event) {
    const filter = event.currentTarget.dataset.filter || 'all';
    if (filter === this.data.checkFilter) return;
    // 切换筛选时展开全部分组，避免匹配项被折叠隐藏
    const patch = { checkFilter: filter };
    this.data.checklist.forEach((group, gi) => {
      if (group.collapsed) patch[`checklist[${gi}].collapsed`] = false;
    });
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  toggleGroup(event) {
    const gi = Number(event.currentTarget.dataset.gi);
    const group = this.data.checklist[gi];
    if (!group) return;
    this.setData({ [`checklist[${gi}].collapsed`]: !group.collapsed });
  },

  expandAllGroups() {
    const patch = {};
    this.data.checklist.forEach((group, gi) => {
      if (group.collapsed) patch[`checklist[${gi}].collapsed`] = false;
    });
    if (Object.keys(patch).length) this.setData(patch);
  },

  scrollToItemKey(itemKey) {
    if (!itemKey) return;
    const query = wx.createSelectorQuery();
    query.select('#item-' + itemKey).boundingClientRect();
    query.selectViewport().scrollOffset();
    query.exec((res) => {
      const rect = res && res[0];
      const viewport = res && res[1];
      if (!rect || !viewport) return;
      const top = Math.max(viewport.scrollTop + rect.top - this.data.navOffset, 0);
      wx.pageScrollTo({ scrollTop: top, duration: 260 });
    });
  },

  locateItem(item) {
    if (!item) return;
    const expandAndScroll = () => {
      const patch = {};
      this.data.checklist.forEach((group, gi) => {
        if (group.items.some((entry) => entry.key === item.key) && group.collapsed) {
          patch[`checklist[${gi}].collapsed`] = false;
        }
      });
      this.setData(patch, () => {
        setTimeout(() => this.scrollToItemKey(item.key), 80);
      });
    };
    if (this.data.checkFilter !== 'all') {
      this.setData({ checkFilter: 'all' }, () => {
        this.refreshGroupSummaries();
        expandAndScroll();
      });
    } else {
      expandAndScroll();
    }
  },

  applyBodyPartFromPhotos() {
    const byItemKey = new Map();
    this.data.photos.forEach((photo) => {
      const itemKey = photo.itemKey || '';
      if (itemKey && photo.bodyPart && !byItemKey.has(itemKey)) byItemKey.set(itemKey, photo.bodyPart);
    });
    const patch = {};
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      const bodyPart = byItemKey.get(item.key);
      if (bodyPart && bodyPart !== item.bodyPart) patch[`checklist[${gi}].items[${ii}].bodyPart`] = bodyPart;
    }));
    this.data.extras.forEach((item, ei) => {
      const bodyPart = byItemKey.get(item.key);
      if (bodyPart && bodyPart !== item.bodyPart) patch[`extras[${ei}].bodyPart`] = bodyPart;
    });
    if (Object.keys(patch).length) this.setData(patch);
  },

  onFieldInput(event) {
    const field = event.currentTarget.dataset.field;
    let value = event.detail.value;
    if (field === 'intake.vin') {
      value = normalizeVin(value).slice(0, 17);
      if (value !== this.data.intake.vin) {
        this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
        this.vinDecodePromise = null;
        this.lastDecodedVin = '';
        if (this.data.vinDecoding) this.setData({ vinDecoding: false });
      }
    }
    this.setData({ [field]: value });
  },

  scanVehicleField(event) {
    const type = event.currentTarget.dataset.type;
    const busyKey = type === 'plate' ? 'plateRecognizing' : 'vinRecognizing';
    if (this.data[busyKey] || this.data.intakeLocked) return;

    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        if (file.size && file.size > 8 * 1024 * 1024) {
          wx.showToast({ title: '图片过大，请重新拍摄', icon: 'none' });
          return;
        }
        this.setData({ [busyKey]: true });
        wx.showLoading({ title: '正在识别', mask: true });
        api.recognizeVehicleImage(file.tempFilePath, type).then((result) => {
          wx.hideLoading();
          if (type === 'plate') {
            const plate = formatRecognizedPlate(result.plate);
            if (!plate) throw new Error('未识别到车牌，请手工填写');
            this.setData({ 'intake.plate': plate });
            wx.showToast({ title: '车牌已识别', icon: 'success' });
            return;
          }
          const vin = normalizeVin(result.vin);
          if (!isValidVin(vin)) throw new Error('未识别到完整有效车架号，请重拍或手工核对');
          this.vinRequestSeq = (this.vinRequestSeq || 0) + 1;
          this.vinDecodePromise = null;
          this.lastDecodedVin = '';
          this.setData({ 'intake.vin': vin, vinDecoding: false }, () => {
            this.decodeVinModel({ silent: true });
          });
          wx.showToast({ title: '车架号已识别', icon: 'success' });
        }).catch((error) => {
          wx.hideLoading();
          wx.showToast({ title: error.message || '识别失败，请手工填写', icon: 'none', duration: 2600 });
        }).finally(() => {
          this.setData({ [busyKey]: false });
        });
      }
    });
  },

  onVinBlur() {
    if (this.data.intakeLocked) return;
    const vin = normalizeVin(this.data.intake.vin);
    if (!isValidVin(vin) || vin === this.lastDecodedVin) return;
    this.decodeVinModel({ silent: true });
  },

  decodeVinModel(options) {
    const settings = options && options.currentTarget ? {} : (options || {});
    const vin = normalizeVin(this.data.intake.vin);
    if (!isValidVin(vin)) {
      if (!settings.silent) {
        wx.showToast({ title: '请核对 17 位车架号及第 10 位年份码', icon: 'none' });
      }
      return Promise.resolve(null);
    }
    if (this.data.vinDecoding) return this.vinDecodePromise || Promise.resolve(null);

    const requestSeq = (this.vinRequestSeq || 0) + 1;
    const decodedFields = ['brand', 'model', 'modelYear', 'engineModel', 'chassisCode', 'displacement', 'gearbox'];
    const valuesAtStart = {};
    decodedFields.forEach((field) => { valuesAtStart[field] = this.data.intake[field] || ''; });
    this.vinRequestSeq = requestSeq;
    this.setData({ vinDecoding: true });
    const promise = api.decodeVin(vin).then((result) => {
      if (requestSeq !== this.vinRequestSeq || normalizeVin(this.data.intake.vin) !== vin) return null;
      const model = String(result.model || result.series || '').trim();
      const decoded = Object.assign({}, result, { model });
      const patch = {};
      decodedFields.forEach((field) => {
        const value = String(decoded[field] || '').trim();
        if (value && (this.data.intake[field] || '') === valuesAtStart[field]) {
          patch[`intake.${field}`] = value;
        }
      });
      const brand = String(result.brand || '').trim();
      this.lastDecodedVin = vin;
      this.setData(patch);
      if (!settings.silent) wx.showToast({ title: brand || model ? '车型已带出' : '未查到车型，请手工填写', icon: 'none' });
      return result;
    }).catch((error) => {
      if (requestSeq !== this.vinRequestSeq) return null;
      if (!settings.silent || error.statusCode !== 404) {
        wx.showToast({ title: error.message || '未查到车型，请手工填写', icon: 'none', duration: 2600 });
      }
      return null;
    }).finally(() => {
      if (requestSeq === this.vinRequestSeq) {
        this.setData({ vinDecoding: false });
        this.vinDecodePromise = null;
      }
    });
    this.vinDecodePromise = promise;
    return promise;
  },

  onModeChange(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const mode = event.currentTarget.dataset.mode;
    if (!mode || mode === this.data.precheckMode) return;
    this.setData({ precheckMode: mode }, () => this.refreshGroupSummaries());
  },

  toggleIntake() {
    this.setData({ intakeExpanded: !this.data.intakeExpanded });
  },

  toggleIntakeMore() {
    this.setData({ intakeMoreExpanded: !this.data.intakeMoreExpanded });
  },

  belongingOptionsFromText(text) {
    const selected = String(text || '').split(/[、，,；;\n]/).map((entry) => entry.trim()).filter(Boolean);
    return this.data.belongingOptions.map((option) => Object.assign({}, option, {
      selected: selected.includes(option.label)
    }));
  },

  toggleBelonging(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const index = Number(event.currentTarget.dataset.index);
    const options = this.data.belongingOptions.slice();
    if (!options[index]) return;
    options[index] = Object.assign({}, options[index], { selected: !options[index].selected });
    const common = options.filter((option) => option.selected).map((option) => option.label);
    const custom = String(this.data.belongings || '')
      .split(/[、，,；;\n]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry && !this.data.belongingOptions.some((option) => option.label === entry));
    this.setData({
      belongingOptions: options,
      belongings: common.concat(custom).join('、')
    });
  },

  onBelongingsInput(event) {
    this.setData({ belongings: event.detail.value });
  },

  onLiftChange(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const liftDone = event.detail.value;
    const patch = { liftDone };
    this.data.checklist.forEach((group, gi) => {
      if (!group.liftRequired) return;
      group.items.forEach((item, ii) => {
        patch[`checklist[${gi}].items[${ii}].liftBlocked`] = !liftDone;
        if (!liftDone && (item.result === 'normal' || item.result === 'abnormal')) {
          patch[`checklist[${gi}].items[${ii}].result`] = '';
          patch[`checklist[${gi}].items[${ii}].handling`] = '';
        }
      });
    });
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  onLiftTap(event) {
    if (this.data.recordsLocked || this.data.readOnly) return;
    const disabled = event.currentTarget.dataset.disabled;
    if (disabled) return;
    this.onLiftChange({ detail: { value: !this.data.liftDone } });
  },

  fillLiftGroupNa(event) {
    if (this.data.recordsLocked || this.data.readOnly || this.data.liftDone) return;
    const gi = Number(event.currentTarget.dataset.gi);
    const group = this.data.checklist[gi];
    if (!group || !group.liftRequired) return;
    const pending = group.items.filter((item) => !item.result && !item.locked);
    if (!pending.length) {
      wx.showToast({ title: '本组已填写，请逐项核对', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '整组不适用（' + pending.length + ' 项）',
      editable: true,
      placeholderText: '填写无法举升的原因，如：场地限制',
      confirmText: '确认填写',
      success: (res) => {
        if (!res.confirm) return;
        const reason = String(res.content || '').trim();
        if (!reason) {
          wx.showToast({ title: '请填写无法检查的原因', icon: 'none' });
          return;
        }
        const patch = {};
        group.items.forEach((item, ii) => {
          if (item.result || item.locked) return;
          patch[`checklist[${gi}].items[${ii}].result`] = 'na';
          patch[`checklist[${gi}].items[${ii}].note`] = reason;
          patch[`checklist[${gi}].items[${ii}].handling`] = '';
          patch[`checklist[${gi}].items[${ii}].invalid`] = false;
          patch[`checklist[${gi}].items[${ii}].errorText`] = '';
        });
        this.setData(patch, () => this.refreshGroupSummaries());
        wx.showToast({ title: '已填写 ' + pending.length + ' 项', icon: 'none' });
      }
    });
  },

  setResult(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii);
    if (!item || item.locked) return;
    const result = dataset.result;
    if (item.liftBlocked && (result === 'normal' || result === 'abnormal')) {
      wx.showToast({ title: '未举升时该项只能记未检查或不适用', icon: 'none' });
      return;
    }
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii);
    const nextResult = item.result === result ? '' : result;
    const patch = {};
    patch[path + '.result'] = nextResult;
    if (nextResult === 'abnormal') {
      if (!item.handling) patch[path + '.handling'] = item.defaultAction || 'suggest';
    } else {
      patch[path + '.handling'] = '';
    }
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  setHandling(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii);
    if (!item || item.locked) return;
    const handling = dataset.handling;
    if (!handling || item.handling === handling) return;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii);
    const patch = { [path + '.handling']: handling };
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  onItemNoteInput(event) {
    const dataset = event.currentTarget.dataset;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii);
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii);
    const note = event.detail.value;
    const patch = { [path + '.note']: note };
    if (item && (item.result === 'abnormal' || item.photoOptional)) {
      const caption = [String(item.bodyPart || '').trim(), note.trim()].filter(Boolean).join(' · ');
      this.data.photos.forEach((photo, index) => {
        if (photo.itemKey === item.key && photo.captionSource !== 'manual') {
          patch[`photos[${index}].caption`] = caption;
          patch[`photos[${index}].captionStatus`] = caption ? 'confirmed' : 'pending';
          patch[`photos[${index}].captionSource`] = 'auto';
        }
      });
    }
    if (item && item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  onItemBodyPartInput(event) {
    const dataset = event.currentTarget.dataset;
    const item = this.findItem(dataset.list, dataset.gi, dataset.ii);
    if (!item) return;
    const value = event.detail.value;
    const path = this.itemPath(dataset.list, dataset.gi, dataset.ii);
    const patch = { [path + '.bodyPart']: value };
    if (item.invalid) {
      patch[path + '.invalid'] = false;
      patch[path + '.errorText'] = '';
    }
    this.data.photos.forEach((photo, index) => {
      if (photo.itemKey === item.key) {
        patch[`photos[${index}].bodyPart`] = value;
        if (photo.captionSource !== 'manual') {
          const note = String(item.note || '').trim();
          patch[`photos[${index}].caption`] = note ? [value.trim(), note].filter(Boolean).join(' · ') : value.trim();
          patch[`photos[${index}].captionStatus`] = 'confirmed';
          patch[`photos[${index}].captionSource`] = 'auto';
        }
      }
    });
    this.setData(patch, () => this.refreshGroupSummaries());
  },

  addIntakeEvidencePhoto(event) {
    if (this.data.readOnly || this.data.intakeLocked) return;
    const kind = event.currentTarget.dataset.kind;
    if (!['dashboard', 'belongings'].includes(kind)) return;
    const caption = kind === 'dashboard' ? '进店里程 / 油量留证' : '随车物品交接留证';
    wx.chooseMedia({
      count: 3,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).map((file) => ({ tempFilePath: file.tempFilePath }));
        this.queueUploads('photos', files, 'intake', {
          itemKey: '',
          bodyPart: kind === 'dashboard' ? '仪表里程与油量' : '随车物品',
          evidenceKind: kind,
          caption,
          captionStatus: 'confirmed'
        });
      }
    });
  },

  addItemPhoto(event) {
    if (this.data.readOnly) return;
    const dataset = event.currentTarget.dataset;
    const itemKey = dataset.itemKey;
    if (!itemKey) return;
    const item = this.allItems().find((entry) => entry.key === itemKey);
    const bodyPart = (item && item.bodyPart) || dataset.bodyPart || '';
    const note = item ? String(item.note || '').trim() : '';
    const caption = [String(bodyPart).trim(), note].filter(Boolean).join(' · ');
    wx.chooseMedia({
      count: 3,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).map((file) => ({ tempFilePath: file.tempFilePath }));
        this.queueUploads('photos', files, 'inspect', {
          itemKey,
          bodyPart,
          caption,
          captionStatus: caption ? 'confirmed' : 'pending',
          captionSource: caption ? 'auto' : ''
        });
      }
    });
  },

  addItem() {
    if (this.data.readOnly) return;
    const self = this;
    wx.showModal({
      title: '追加新发现',
      editable: true,
      placeholderText: '例如：右后减震器渗油',
      confirmText: '添加',
      success(res) {
        if (!res.confirm) return;
        const name = (res.content || '').trim();
        if (!name) return;
        if (self.allItems().some((item) => item.name === name)) {
          wx.showToast({ title: '这个检查项已在清单中', icon: 'none' });
          return;
        }
        const extras = self.data.extras.concat([makeItemView({
          key: 'new_' + Date.now(),
          name,
          groupName: '其他发现',
          entry: null,
          saved: null,
          seq: '+' + String(self.data.extras.length + 1).padStart(2, '0')
        })]);
        self.setData({ extras }, () => {
          self.refreshGroupSummaries();
          const added = extras[extras.length - 1];
          self.locateItem(added);
        });
      }
    });
  },

  queueUploads(listKey, files, stage, options) {
    if (!files.length) return;
    const opts = options || {};
    const list = this.data[listKey].slice();
    const queued = files.map((file, index) => ({
      id: 'new_' + listKey + '_' + Date.now() + '_' + index,
      url: '',
      previewUrl: file.tempFilePath,
      localPath: file.tempFilePath,
      caption: opts.caption || '',
      captionStatus: opts.captionStatus || 'pending',
      stage,
      itemKey: opts.itemKey || '',
      bodyPart: opts.bodyPart || '',
      captionSource: opts.captionSource || '',
      evidenceKind: opts.evidenceKind || '',
      isNew: true,
      uploading: true,
      uploadError: false,
      locked: false
    }));
    this.uploadTasks = this.uploadTasks || new Map();
    queued.forEach((photo) => {
      const task = api.uploadImage(photo.localPath, stage === 'intake' ? 'intake' : 'inspection').then((uploaded) => {
        const current = this.data[listKey];
        const index = current.findIndex((item) => item.id === photo.id);
        if (index < 0) return null;
        this.setData({
          [`${listKey}[${index}].url`]: uploaded.url,
          [`${listKey}[${index}].key`]: uploaded.key,
          [`${listKey}[${index}].previewUrl`]: uploaded.previewUrl || uploaded.url,
          [`${listKey}[${index}].uploading`]: false,
          [`${listKey}[${index}].uploadError`]: false
        }, () => {
          if (listKey === 'photos') this.syncItemPhotos();
        });
        return uploaded;
      }).catch((error) => {
        const current = this.data[listKey];
        const index = current.findIndex((item) => item.id === photo.id);
        if (index >= 0) {
          this.setData({
            [`${listKey}[${index}].uploading`]: false,
            [`${listKey}[${index}].uploadError`]: true
          }, () => {
            if (listKey === 'photos') this.syncItemPhotos();
          });
        }
        throw error;
      }).finally(() => {
        this.uploadTasks.delete(photo.id);
      });
      this.uploadTasks.set(photo.id, task);
      task.catch(() => {});
    });
    this.setData({ [listKey]: list.concat(queued) }, () => {
      if (listKey === 'photos') this.syncItemPhotos();
    });
  },

  retryPhoto(listKey, index, photo, silent) {
    if (!photo || !photo.localPath || photo.uploading) return;
    this.setData({
      [`${listKey}[${index}].uploading`]: true,
      [`${listKey}[${index}].uploadError`]: false
    });
    this.uploadTasks = this.uploadTasks || new Map();
    const task = api.uploadImage(photo.localPath, photo.stage === 'intake' ? 'intake' : 'inspection').then((uploaded) => {
      this.setData({
        [`${listKey}[${index}].url`]: uploaded.url,
        [`${listKey}[${index}].key`]: uploaded.key,
        [`${listKey}[${index}].previewUrl`]: uploaded.previewUrl || uploaded.url,
        [`${listKey}[${index}].uploading`]: false,
        [`${listKey}[${index}].uploadError`]: false
      }, () => {
        if (listKey === 'photos') this.syncItemPhotos();
      });
      return uploaded;
    }).catch((error) => {
      this.setData({
        [`${listKey}[${index}].uploading`]: false,
        [`${listKey}[${index}].uploadError`]: true
      }, () => {
        if (listKey === 'photos') this.syncItemPhotos();
      });
      if (!silent) wx.showToast({ title: error.message || '图片上传失败', icon: 'none' });
      throw error;
    }).finally(() => {
      this.uploadTasks.delete(photo.id);
    });
    this.uploadTasks.set(photo.id, task);
    task.catch(() => {});
  },

  retryPhotoUpload(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.retryPhoto('photos', index, this.data.photos[index], false);
  },

  retryFailedUploads() {
    if (this.data.readOnly) return;
    this.data.photos.forEach((photo, index) => {
      if (photo.uploadError && photo.localPath && !photo.uploading) {
        this.retryPhoto('photos', index, photo, true);
      }
    });
  },

  onPhotoImageError(event) {
    const { list, index } = event.currentTarget.dataset;
    const detail = event.detail || {};
    console.warn('[inspect] image load failed', { list, index, errMsg: detail.errMsg || '' });
    wx.showToast({ title: '图片加载失败，请截图反馈', icon: 'none', duration: 2500 });
  },

  previewPhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const list = this.data.photos;
    const current = list[index];
    if (!current) return;
    const urls = list.map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    const currentUrl = current.previewUrl || current.url;
    if (!urls.length || !currentUrl) return;
    wx.previewImage({ current: currentUrl, urls });
  },

  captionDisplayPatch(index, patch) {
    const result = {};
    Object.keys(patch).forEach((key) => {
      result[`photos[${index}].${key}`] = patch[key];
    });
    (this.data.unboundPhotos || []).forEach((photo, unboundIndex) => {
      if (photo.photosIndex !== index) return;
      Object.keys(patch).forEach((key) => {
        result[`unboundPhotos[${unboundIndex}].${key}`] = patch[key];
      });
    });
    return result;
  },

  onCaptionInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const current = this.data.photos[index];
    if (!current || current.locked) return;
    this.setData(this.captionDisplayPatch(index, {
      caption: event.detail.value,
      captionSource: 'manual'
    }));
  },

  openCaptionEditor(event) {
    const index = Number(event.currentTarget.dataset.index);
    const photo = this.data.photos[index];
    if (!photo) return;
    this._captionRequestSeq = (this._captionRequestSeq || 0) + 1;
    const item = this.allItems().find((entry) => entry.key === photo.itemKey);
    this.setData({
      captionEditor: {
        visible: true,
        index,
        photoId: photo.id || '',
        previewUrl: photo.previewUrl || photo.url || '',
        itemName: item ? item.name : (photo.bodyPart || '其他检查照片'),
        caption: photo.caption || '',
        originalCaption: photo.caption || '',
        canEdit: !photo.locked && !this.data.readOnly,
        uploading: !!photo.uploading,
        uploadError: !!photo.uploadError,
        aiLoading: false,
        aiMessage: '',
        aiError: false
      }
    });
  },

  closeCaptionEditor() {
    this._captionRequestSeq = (this._captionRequestSeq || 0) + 1;
    this.setData({ 'captionEditor.visible': false, 'captionEditor.aiLoading': false });
  },

  noop() {},

  onCaptionEditorInput(event) {
    if (!this.data.captionEditor.canEdit) return;
    this.setData({
      'captionEditor.caption': event.detail.value,
      'captionEditor.aiMessage': '',
      'captionEditor.aiError': false
    });
  },

  clearCaptionEditor() {
    if (!this.data.captionEditor.canEdit || this.data.captionEditor.aiLoading) return;
    this.setData({
      'captionEditor.caption': '',
      'captionEditor.aiMessage': '',
      'captionEditor.aiError': false
    });
  },

  previewCaptionPhoto() {
    const url = this.data.captionEditor.previewUrl;
    if (url) wx.previewImage({ current: url, urls: [url] });
  },

  applySuggestedCaption() {
    const editor = this.data.captionEditor;
    if (!editor.canEdit || editor.aiLoading) return;
    const caption = String(editor.caption || '').trim();
    if (!caption) {
      wx.showToast({ title: '请先填写或生成照片说明', icon: 'none' });
      return;
    }
    const index = editor.index;
    const photo = this.data.photos[index];
    if (!photo) {
      this.closeCaptionEditor();
      return;
    }
    this.setData(Object.assign({}, this.captionDisplayPatch(index, {
      caption,
      captionStatus: 'confirmed',
      captionSource: 'manual'
    }), { 'captionEditor.visible': false }));
  },

  generateCaption() {
    const editor = this.data.captionEditor;
    if (!editor.canEdit || editor.aiLoading) return;
    const index = editor.index;
    const photo = this.data.photos[index];
    if (!photo || photo.uploading || photo.uploadError || !photo.url) {
      this.setData({
        'captionEditor.aiMessage': '请等待照片上传成功，或删除后重新选择',
        'captionEditor.aiError': true
      });
      return;
    }
    const item = this.allItems().find((entry) => entry.key === photo.itemKey) || {};
    const requestSeq = (this._captionRequestSeq || 0) + 1;
    this._captionRequestSeq = requestSeq;
    this.setData({
      'captionEditor.aiLoading': true,
      'captionEditor.aiMessage': '',
      'captionEditor.aiError': false
    });
    api.suggestPhotoCaption(this.data.orderId, {
      photoId: photo.isNew ? '' : (photo.id || ''),
      url: photo.url,
      context: {
        itemName: item.name || photo.boundName || '',
        bodyPart: photo.bodyPart || item.bodyPart || '',
        note: item.note || ''
      }
    }).then((result) => {
      if (this._captionRequestSeq !== requestSeq
        || !this.data.captionEditor.visible || this.data.captionEditor.index !== index) return;
      if (!result || result.unclear || !result.caption) {
        this.setData({
          'captionEditor.aiLoading': false,
          'captionEditor.aiMessage': (result && result.message) || '看不清关键细节，请补拍或直接手工描述',
          'captionEditor.aiError': true
        });
        return;
      }
      this.setData({
        'captionEditor.caption': result.caption,
        'captionEditor.aiLoading': false,
        'captionEditor.aiMessage': '已生成，请核对',
        'captionEditor.aiError': false
      });
    }).catch((error) => {
      if (this._captionRequestSeq !== requestSeq
        || !this.data.captionEditor.visible || this.data.captionEditor.index !== index) return;
      this.setData({
        'captionEditor.aiLoading': false,
        'captionEditor.aiMessage': error.message || '暂时无法识别，请直接手工填写',
        'captionEditor.aiError': true
      });
    });
  },

  removePhoto(event) {
    const index = Number(event.currentTarget.dataset.index);
    const current = this.data.photos[index];
    if (!current || current.locked) return;
    const photos = this.data.photos.slice();
    photos.splice(index, 1);
    this.setData({ photos }, () => this.syncItemPhotos());
  },

  hasIntakeDraftContent() {
    const intake = this.data.intake;
    return !!(intake.plate || intake.mileage || intake.demand || intake.vin
      || intake.brand || intake.model || intake.modelYear || intake.engineModel
      || intake.chassisCode || intake.displacement || intake.gearbox
      || intake.ownerName || intake.ownerPhone || this.data.fuelLevel || this.data.belongings);
  },

  validateIntake() {
    if (this.data.intakeLocked) return true;
    const intake = this.data.intake;
    if (!intake.plate || !intake.plate.trim()) {
      wx.showToast({ title: '请填写车牌', icon: 'none' });
      return false;
    }
    if (!intake.mileage) {
      wx.showToast({ title: '请填写进店里程', icon: 'none' });
      return false;
    }
    if (!intake.demand || !intake.demand.trim()) {
      wx.showToast({ title: '请登记车主诉求', icon: 'none' });
      return false;
    }
    if (intake.vin && !isValidVin(intake.vin)) {
      wx.showToast({ title: '请核对 17 位车架号及第 10 位年份码', icon: 'none' });
      return false;
    }
    return true;
  },

  // 完成预检前的清单校验（前端定位到具体项 + 后端兜底）
  validateCompletion() {
    const refs = this.itemRefs();
    const invalidPatch = {};
    let firstError = null;

    const mark = (ref, message, toast) => {
      invalidPatch[ref.path + '.invalid'] = true;
      invalidPatch[ref.path + '.errorText'] = message;
      if (!firstError) firstError = { ref, message, toast };
    };

    refs.forEach((ref) => {
      const item = ref.item;
      let message = '';
      let toast = '';
      if (item.liftBlocked && (item.result === 'normal' || item.result === 'abnormal')) {
        message = '需举升后才能检查，请改为未检查或不适用';
        toast = '需举升后才能检查';
      } else if (item.result === 'abnormal') {
        if (!item.handling) {
          message = '请选择处理结论';
          toast = '请选择处理结论';
        } else if (!this.data.photos.some((photo) => photo.itemKey === item.key && photo.url && !photo.uploadError)) {
          message = '请至少上传 1 张现场照片';
          toast = '异常项至少需要 1 张照片';
        } else if (!item.bodyPart || !String(item.bodyPart).trim()) {
          message = '请注明具体部位';
          toast = '请注明具体部位';
        } else if (!item.note || !String(item.note).trim()) {
          message = '请说明具体现象';
          toast = '请说明具体现象';
        }
      } else if (item.result === 'na' && (!item.note || !String(item.note).trim())) {
        message = '请填写不适用原因';
        toast = '请填写不适用原因';
      } else if (this.isRequiredNow(item) && !item.result) {
        message = '必检项未确认，请选择结果或填写不适用原因';
        toast = '必检项未检查';
      }
      if (message) mark(ref, message, toast);
    });

    // 清除上一轮已恢复项的错误标记
    refs.forEach((ref) => {
      if (!invalidPatch[ref.path + '.invalid'] && ref.item.invalid) {
        invalidPatch[ref.path + '.invalid'] = false;
        invalidPatch[ref.path + '.errorText'] = '';
      }
    });

    if (!firstError) {
      if (Object.keys(invalidPatch).length) this.setData(invalidPatch);
      return true;
    }

    // 先同步提示，再展开、定位，避免用户等待 setData 回调
    wx.showToast({ title: '「' + firstError.ref.item.name + '」' + firstError.toast, icon: 'none', duration: 2400 });
    this.setData(invalidPatch, () => {
      const ref = firstError.ref;
      const expandAndScroll = () => {
        const group = this.data.checklist[ref.gi];
        const expand = group && group.collapsed ? { [`checklist[${ref.gi}].collapsed`]: false } : {};
        this.setData(expand, () => {
          setTimeout(() => this.scrollToItemKey(ref.item.key), 80);
        });
      };
      if (this.data.checkFilter !== 'all') {
        // 先清除筛选并重算 visible，否则目标项仍处于 hidden，选择器查不到位置
        this.setData({ checkFilter: 'all' }, () => {
          this.refreshGroupSummaries();
          expandAndScroll();
        });
      } else {
        expandAndScroll();
      }
    });
    return false;
  },

  countFailedPhotos() {
    const inspectionFailed = this.data.photos.filter((photo) => photo.isNew && (!photo.url || photo.uploadError)).length;
    return { total: inspectionFailed, intake: 0, inspection: inspectionFailed };
  },

  settledPhotos(list) {
    return list.filter((photo) => !photo.isNew || (photo.url && !photo.uploadError));
  },

  async waitUploads() {
    const tasks = [...(this.uploadTasks ? this.uploadTasks.values() : [])];
    if (!tasks.length) return;
    wx.showLoading({ title: '等待图片上传', mask: true });
    try {
      await Promise.all(tasks.map((task) => task.catch(() => null)));
    } finally {
      wx.hideLoading();
    }
  },

  inspectionPhotosPayload(settledOnly) {
    return this.data.photos
      .filter((photo) => !(this.data.recordsLocked && !photo.isNew && (photo.stage || 'intake') === 'intake'))
      .filter((photo) => !settledOnly || !photo.isNew || (photo.url && !photo.uploadError))
      .map(publicPhoto);
  },

  inspectionItemsPayload() {
    const photos = this.data.photos;
    const firstBoundPhotoId = (item) => {
      const bound = photos.find((photo) => photo.itemKey === item.key && photo.url && !photo.uploadError);
      return bound ? bound.id : '';
    };
    return this.allItems().map((item) => ({
      id: item.id || undefined,
      key: item.key,
      name: item.name,
      groupName: item.groupName || '',
      checklistKey: item.checklistKey || '',
      result: item.result || '',
      handling: item.result === 'abnormal' ? (item.handling || '') : '',
      photoId: item.result === 'abnormal' ? firstBoundPhotoId(item) : '',
      note: item.note || ''
    }));
  },

  // 保存成功后用服务端返回刷新照片与检查项（保留未传成功的本地照片）
  applySavedOrder(saved) {
    // 用服务端返回的检查项建立 id → key 映射（新单首存后本地 id 尚未回写）
    const keyByChecklistKey = new Map(this.allItems().map((item) => [item.checklistKey, item.key]));
    const keyByName = new Map(this.allItems().map((item) => [item.name, item.key]));
    const idToItemKey = new Map();
    (saved.inspectionItems || []).forEach((item) => {
      const key = keyByChecklistKey.get(item.checklistKey) || keyByName.get(item.name);
      if (key) idToItemKey.set(item.id, key);
    });
    const savedPhotos = (saved.photos || [])
      .filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake'))
      .map((photo) => {
      const view = inspectionPhotoView(photo, this.data.recordsLocked, this.data.readOnly);
      view.itemKey = idToItemKey.get(photo.inspectionItemId) || '';
      return view;
    });
    const bodyPartsKey = this.allItems().find((item) => item.checklistKey === 'body_parts');
    savedPhotos.forEach((photo) => {
      if (photo.evidenceKind) photo.itemKey = '';
      if (!photo.itemKey && !photo.evidenceKind && (photo.stage || 'intake') === 'intake' && bodyPartsKey) {
        photo.itemKey = bodyPartsKey.key;
        photo.bodyPart = photo.bodyPart || '车身外观';
      }
    });
    const pending = this.data.photos.filter((photo) => photo.isNew && (photo.uploadError || !photo.url));
    const patch = { order: saved, photos: savedPhotos.concat(pending) };

    const byName = new Map((saved.inspectionItems || []).map((item) => [item.name, item]));
    const writeBack = (item, path) => {
      const server = byName.get(item.name);
      if (!server) return;
      patch[path + '.id'] = server.id;
      patch[path + '.result'] = server.result || '';
      patch[path + '.handling'] = server.handling || '';
      patch[path + '.photoId'] = server.photoId || '';
      patch[path + '.note'] = server.note || '';
    };
    this.data.checklist.forEach((group, gi) => group.items.forEach((item, ii) => {
      writeBack(item, `checklist[${gi}].items[${ii}]`);
    }));
    this.data.extras.forEach((item, ei) => writeBack(item, `extras[${ei}]`));

    if (saved && saved.plate && saved.mileage && saved.demand) patch.intakeExpanded = false;
    this.setData(patch, () => {
      this.applyBodyPartFromPhotos();
      this.syncItemPhotos();
      this.refreshGroupSummaries();
    });
  },

  intakePayload() {
    const intake = this.data.intake;
    return {
      plate: formatRecognizedPlate(intake.plate),
      vin: intake.vin,
      brand: intake.brand,
      model: intake.model,
      modelYear: intake.modelYear,
      engineModel: intake.engineModel,
      chassisCode: intake.chassisCode,
      displacement: intake.displacement,
      gearbox: intake.gearbox,
      mileage: intake.mileage,
      demand: intake.demand,
      ownerName: intake.ownerName,
      ownerPhone: intake.ownerPhone,
      expectedDeliveryAt: this.data.order ? this.data.order.expectedDeliveryAt : null
    };
  },

  async saveAll(patch) {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) throw new Error('当前角色不能保存预检记录');
    if (!this.validateIntake()) throw new Error('请先补齐接车必填资料');
    await this.waitUploads();
    const failed = this.countFailedPhotos();
    if (failed.total) {
      throw new Error('有 ' + failed.total + ' 张照片未上传成功，请点击重试或删除后再完成');
    }

    let intake = this.data.intake;
    if (!this.data.intakeLocked) {
      const vinBeforeSave = intake.vin;
      if (this.data.vinDecoding && this.vinDecodePromise) {
        await this.vinDecodePromise;
      } else if (intake.vin && intake.vin !== this.lastDecodedVin && !(intake.brand && intake.model)) {
        await this.decodeVinModel({ silent: true });
      }
      intake = this.data.intake;
      if (intake.vin !== vinBeforeSave) {
        throw new Error('车架号已修改，请核对后重新保存');
      }
      const savedIntake = await api.updateOrder(this.data.orderId, this.intakePayload());
      this.setData({ order: savedIntake });
    }

    const saved = await api.updateOrder(this.data.orderId, Object.assign({
      photos: this.inspectionPhotosPayload(),
      items: this.inspectionItemsPayload(),
      fuelLevel: this.data.fuelLevel,
      belongings: this.data.belongings,
      precheckMode: this.data.precheckMode,
      liftDone: this.data.liftDone,
      symptomCondition: this.data.symptomCondition,
      manageIntakePhotos: true
    }, patch));
    this.applySavedOrder(saved);
    return saved;
  },

  async saveDraft() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.saving || this.data.readOnly) return;
    this.setData({ saving: true });
    try {
      await this.waitUploads();
      if (!this.data.intakeLocked && !this.data.vinDecoding && this.hasIntakeDraftContent()) {
        const savedIntake = await api.updateOrder(this.data.orderId, Object.assign({}, this.intakePayload(), {
          draft: true
        }));
        this.setData({ order: savedIntake });
      }
      const saved = await api.updateOrder(this.data.orderId, {
        photos: this.inspectionPhotosPayload(true),
        items: this.inspectionItemsPayload(),
        fuelLevel: this.data.fuelLevel,
        belongings: this.data.belongings,
        precheckMode: this.data.precheckMode,
        liftDone: this.data.liftDone,
        symptomCondition: this.data.symptomCondition,
        manageIntakePhotos: true
      });
      this.applySavedOrder(saved);
      const failed = this.countFailedPhotos();
      wx.showToast({
        title: failed.total ? ('草稿已保存，' + failed.total + ' 张照片待重试或删除') : '草稿已保存',
        icon: 'none'
      });
    } catch (error) {
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  completePrecheck(options) {
    const opts = options || {};
    if (!this.validateCompletion()) return;
    this.setData({ saving: true });
    const abnormalCount = this.allItems().filter((item) => item.result === 'abnormal').length;
    this.saveAll({
      inspectState: 'done',
      complete: true,
      timelineText: abnormalCount ? ('预检完成，' + abnormalCount + ' 项异常需处理') : '预检完成'
    }).then(() => {
      wx.showToast({ title: '预检已完成', icon: 'success' });
      setTimeout(() => this.backToOrder(), 600);
    }).catch((error) => {
      this.setData({ saving: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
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

  submitPrecheck() {
    if (this.data.saving || this.data.readOnly) return;
    if (this.data.recordsLocked) {
      this.setData({ saving: true });
      this.saveAll({
        inspectState: this.data.order && this.data.order.inspectState === 'normal' ? 'normal' : 'done',
        timelineText: '补充检查发现'
      }).then(() => {
        wx.showToast({ title: '补充发现已保存', icon: 'success' });
        setTimeout(() => this.backToOrder(), 600);
      }).catch((error) => {
        this.setData({ saving: false });
        wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      });
      return;
    }
    this.completePrecheck();
  },

  markNormal() {
    if (this.data.saving || this.data.recordsLocked || this.data.readOnly) return;
    if (this.data.precheckMode !== 'quick') return;
    const candidates = this.data.checklist.reduce((sum, group) => {
      return sum + group.items.filter((item) => !item.result && !item.safety && !item.liftBlocked && !item.locked).length;
    }, 0);
    if (!candidates) {
      wx.showToast({ title: '没有可批量标记的空白项', icon: 'none' });
      return;
    }
    const self = this;
    wx.showModal({
      title: '空白项记为正常',
      content: '将 ' + candidates + ' 个非安全、非举升的空白项记为正常。已填写的异常、不适用和其他发现不会被覆盖，也不会自动提交。',
      confirmText: '确认标记',
      success(res) {
        if (!res.confirm) return;
        const patch = {};
        self.data.checklist.forEach((group, gi) => {
          group.items.forEach((item, ii) => {
            if (!item.result && !item.safety && !item.liftBlocked && !item.locked) {
              patch[`checklist[${gi}].items[${ii}].result`] = 'normal';
              patch[`checklist[${gi}].items[${ii}].handling`] = '';
            }
          });
        });
        self.setData(patch, () => {
          self.refreshGroupSummaries();
          wx.showToast({ title: '已标记 ' + candidates + ' 项，请核对安全项', icon: 'none' });
        });
      }
    });
  }
});
