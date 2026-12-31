const api = require('../../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');

const STATUS_TEXT = {
  generating: '生成中',
  needs_edit: '待编辑',
  ready: '可发布',
  published: '已发布',
  withdrawn: '已撤回',
  failed: '生成失败'
};
const STATUS_CLASS = {
  generating: 'pill--primary',
  needs_edit: 'pill--warning',
  ready: 'pill--success',
  published: 'pill--success',
  withdrawn: '',
  failed: 'pill--danger'
};
const POLL_INTERVAL = 2500;
const POLL_MAX = 80;
const INVOICE_FAQ = '能不能开票？';
const DEFAULT_INVOICE_ANSWER = '可以开票。维修行业通常都能开票；票种、税率和开票信息以门店确认为准。';
const STAGE_NODE_KEY = { inspect: 'inspect', repair: 'repair', quality: 'delivery' };

function nodeKeyForStage(stage) {
  return STAGE_NODE_KEY[String(stage || '')] || 'repair';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 案例页展示「2026 年 3 月」，月份选择器用「2026-03」。
function monthToPicker(value) {
  const match = /^(\d{4}) 年 (1[0-2]|[1-9]) 月$/.exec(text(value));
  return match ? `${match[1]}-${pad2(match[2])}` : '';
}

function pickerToMonth(value) {
  const match = /^(\d{4})-(\d{2})$/.exec(text(value));
  return match ? `${match[1]} 年 ${Number(match[2])} 月` : '';
}

function yuan(cents) {
  const value = Number(cents) || 0;
  return `${(value / 100).toFixed(2)} 元`;
}

// 报价行的补充信息：数量×单价、配件/工时/其他费用构成、质保，让工时费能单独看见。
function quoteDetailText(entry) {
  const parts = [];
  const qty = Number(entry.qty) || 0;
  const unit = text(entry.unit).trim();
  if (qty > 0 && (qty !== 1 || unit)) {
    const qtyText = String(Math.round(qty * 100) / 100);
    parts.push(`${qtyText}${unit ? ' ' + unit : ''} × ${yuan(entry.priceCents)}`);
  }
  if (text(entry.partTierLabel).trim()) parts.push(text(entry.partTierLabel).trim());
  if (text(entry.partBasisLabel).trim()) parts.push('选择依据 ' + text(entry.partBasisLabel).trim());
  const split = entry.feeSplit;
  if (split) {
    const fees = [];
    if (Number(split.partsFeeCents) > 0) fees.push('配件 ' + yuan(split.partsFeeCents));
    if (Number(split.laborFeeCents) > 0) fees.push('工时 ' + yuan(split.laborFeeCents));
    if (Number(split.otherFeeCents) > 0) fees.push('其他 ' + yuan(split.otherFeeCents));
    if (fees.length) parts.push(fees.join(' + '));
  }
  if (text(entry.warranty).trim()) parts.push('质保 ' + text(entry.warranty).trim());
  return parts.join(' · ');
}

// 车主逐项确认的项数（同意 / 暂缓 / 不做），和公开页显示同一句话。
function quoteConfirmationText(confirmation) {
  const source = confirmation || {};
  const count = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const agreed = count(source.agreed);
  const deferred = count(source.deferred);
  const rejected = count(source.rejected);
  const parts = [];
  if (agreed) parts.push('同意 ' + agreed + ' 项');
  if (deferred) parts.push('暂缓 ' + deferred + ' 项');
  if (rejected) parts.push('不做 ' + rejected + ' 项');
  if (!parts.length) return '';
  return (source.ownerLink === true ? '车主本人经专属链接逐项确认：' : '车主逐项确认：') + parts.join('、');
}

function moneyFields(quote) {
  const source = quote || {};
  const dueCents = source.dueCents == null
    ? Math.max(0, (Number(source.totalCents) || 0) - (Number(source.discountCents) || 0))
    : Number(source.dueCents) || 0;
  return Object.assign({}, source, {
    dueCents,
    confirmationText: quoteConfirmationText(source.confirmation),
    items: asArray(source.items).map((entry) => Object.assign({}, entry, {
      amountText: yuan(entry.amountCents),
      detailText: quoteDetailText(entry)
    })),
    paidCents: Number(source.paidCents) || dueCents,
    paidText: yuan(Number(source.paidCents) || dueCents)
  });
}

function text(value) {
  return value == null ? '' : String(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function absoluteMediaUrl(url) {
  const value = text(url);
  if (!value || /^(?:https?:|wxfile:|cloud:|data:|blob:|storage:)/i.test(value)) return value;
  try {
    const app = getApp();
    const apiBase = app && app.globalData && app.globalData.apiBase || '';
    const origin = String(apiBase).match(/^https?:\/\/[^/]+/i);
    if (origin && value.startsWith('/')) return origin[0] + value;
    if (origin && /^api\/v1\//i.test(value)) return origin[0] + '/' + value;
  } catch (error) {
    return value;
  }
  return value;
}

Page({
  data: {
    id: '',
    loading: true,
    loadError: '',
    item: null,
    canEdit: false,
    canPublish: false,
    certificationApproved: true,
    statusText: '',
    statusClass: '',
    metaText: '',
    storeText: '',
    serviceMonthInput: '',
    serviceMonthSystem: '',
    serviceMonthOverridden: false,
    serviceMonthPicker: '',
    durationInput: '',
    durationSystem: '',
    durationOverridden: false,
    timingText: '',
    currentMonth: '',
    titleInput: '',
    bodyNodes: [],
    faq: [],
    images: [],
    generating: false,
    aiStep: '',
    aiError: '',
    aiFallback: false,
    blockers: [],
    geoScore: 0,
    geoReady: 0,
    geoTotal: 0,
    geoHints: [],
    geoWarnings: [],
    maskWarning: '',
    needsMaskCount: 0,
    selectedCount: 0,
    nodes: [],
    unselectedImages: [],
    galleryImages: [],
    inspectOpen: false,
    dirty: false,
    saving: false,
    publishing: false,
    copying: false,
    regenerating: false,
    maskVisible: false,
    maskImage: null,
    maskRegions: [],
    maskRegionStyles: [],
    maskDraft: null,
    maskDraftStyle: '',
    maskImageStyle: '',
    maskImageFit: 'width',
    maskError: '',
    maskSaving: false,
    maskAutoDetecting: false,
    maskAutoHint: ''
  },

  onLoad(options) {
    const now = new Date();
    this.setData({
      id: text(options && options.id),
      currentMonth: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`
    });
    this.load();
  },

  onShow() {
    // 从认证页返回时刷新认证状态，避免一直卡在「未认证」。
    if (this.data.item) this.refreshDerived();
  },

  onUnload() {
    this.stopPoll();
  },

  onBack() {
    wx.navigateBack();
  },

  onRefresh() {
    this.load();
  },

  async load() {
    if (!this.data.id) {
      this.setData({ loading: false, loadError: '缺少案例 ID' });
      return;
    }
    this.setData({ loading: true, loadError: '' });
    try {
      const item = await api.getCase(this.data.id);
      this.applyItem(item);
    } catch (error) {
      this.setData({ loading: false, loadError: error.message || '案例读取失败' });
    }
  },

  applyItem(item) {
    if (!item) return;
    const photos = {};
    asArray(item.evidenceGroups).forEach((group) => {
      asArray(group.photos).forEach((photo) => {
        photos[photo.id] = {
          url: photo.previewUrl || photo.url || '',
          stage: photo.stage || ''
        };
      });
    });
    const images = asArray(item.images)
      .map((image, index) => {
        const source = photos[image.sourcePhotoId] || {};
        return {
          id: image.id || '',
          sourcePhotoId: image.sourcePhotoId,
          selected: !image.excluded,
          excluded: !!image.excluded,
          needsMask: !!image.needsMask,
          caption: image.caption || '',
          sortOrder: image.sortOrder == null ? index : image.sortOrder,
          maskRegions: asArray(image.maskRegions),
          hasPublicCopy: !!image.hasPublicCopy,
          // 图片所属正文节点；旧数据可能为空，选入后按拍摄环节自动归组。
          sectionKey: image.sectionKey || '',
          // 图片跟着具体项目：inspection=检查项，work=施工项。
          refType: image.refType || '',
          refKey: image.refKey || '',
          stage: source.stage || '',
          // 未发布时公开图地址不可用，缩略图优先用门店私有原图签名地址。
          thumb: source.url || image.publicPreviewUrl || '',
          original: source.url || image.publicPreviewUrl || ''
        };
      })
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const faq = asArray(item.faq).map((entry, index) => ({
      key: `faq_${index}`,
      question: entry.question,
      answer: entry.answer,
      fixed: !!entry.fixed
    }));
    // 每条案例都必须能回答开票；旧案例没有这条时先补一个可编辑的固定项。
    if (!faq.some((entry) => entry.fixed || entry.question === INVOICE_FAQ)) {
      faq.push({ key: 'faq_invoice', question: INVOICE_FAQ, answer: DEFAULT_INVOICE_ANSWER, fixed: true });
    }
    const perm = refreshPermissions(this);
    const store = (getApp().globalData && getApp().globalData.store) || {};
    const canEdit = item.status !== 'published';
    const geo = item.geoQuality || {};
    const geoItems = asArray(geo.items);
    const geoHints = geoItems.filter((entry) => !entry.ok).map((entry) => ({
      key: entry.key || entry.label,
      label: entry.label || '',
      fix: entry.fix || ''
    }));
    const geoWarnings = asArray(geo.warnings).map((entry, index) => ({
      key: entry.key || `warning_${index}`,
      label: entry.label || '',
      detail: entry.detail || ''
    }));
    this.setData({
      geoScore: Number(geo.score) || 0,
      geoTotal: geoItems.length,
      geoReady: geoItems.filter((entry) => entry.ok).length,
      geoHints,
      geoWarnings,
      loading: false,
      loadError: '',
      item,
      canEdit,
      canPublish: canEdit && !!perm.casePublish,
      certificationApproved: store.certificationStatus === 'approved',
      statusText: STATUS_TEXT[item.displayStatus] || '待编辑',
      statusClass: STATUS_CLASS[item.displayStatus] || '',
      metaText: [
        [item.vehicle, item.modelYear].filter(Boolean).join(' '),
        item.mileageText
      ].filter(Boolean).join(' · '),
      storeText: [
        item.storeProfile && item.storeProfile.name,
        item.storeProfile && item.storeProfile.city
      ].filter(Boolean).join(' · '),
      // 施工时间与耗时：系统按工单时间戳算好预填，门店可改，改过以门店为准。
      serviceMonthInput: item.serviceMonthOverridden ? text(item.serviceMonth) : '',
      serviceMonthSystem: text(item.serviceMonthSystem),
      serviceMonthOverridden: !!item.serviceMonthOverridden,
      serviceMonthPicker: monthToPicker(item.serviceMonthOverridden ? item.serviceMonth : item.serviceMonthSystem),
      durationInput: item.durationOverridden ? text(item.durationText) : '',
      durationSystem: text(item.durationSystem),
      durationOverridden: !!item.durationOverridden,
      timingText: [
        item.serviceMonth ? `${item.serviceMonth}施工` : '',
        item.durationText ? `耗时${item.durationText}` : ''
      ].filter(Boolean).join(' · '),
      titleInput: item.title || '',
      bodyNodes: asArray(item.bodyNodes),
      faq,
      images,
      generating: item.aiStatus === 'pending' || item.aiStatus === 'running',
      aiStep: item.aiStep || '',
      aiError: item.aiError || '',
      aiFallback: !!item.aiFallback,
      dirty: false,
      saving: false
    }, () => {
      this.refreshDerived();
      if (this.data.generating) this.startPoll();
      else this.stopPoll();
    });
  },

  refreshDerived() {
    const item = this.data.item || {};
    const blockers = asArray(item.publishBlockers)
      .filter((entry) => !/图片需要打码/.test(entry));
    const pendingMask = this.data.images.filter((image) => image.selected && image.needsMask).length;
    if (this.data.dirty) blockers.unshift('有修改还没保存');
    // 打码只提醒、不拦发布：车牌能自动打，人脸/单据这类没法自动框，交给店员决定。
    // 不报具体张数：公开页是已发布快照，可能和当前草稿的图片数不一致，报数字反而让人对不上。
    const maskWarning = pendingMask
      ? '有图片可能含人脸、单据等敏感信息，还没打码'
      : '';
    // 图片按正文节点分组渲染：正文节点下面直接看到该节点的图。
    const selected = [];
    const unselected = [];
    this.data.images.forEach((image, index) => {
      const entry = Object.assign({}, image, { index });
      if (image.selected) selected.push(entry);
      else unselected.push(entry);
    });
    const nodes = asArray(item.bodyNodes).map((node) => {
      const refType = node.key === 'inspect' ? 'inspection' : 'work';
      // 图片跟着具体项目：检查项/施工项各自带自己的图，剩下的才挂节点。
      const items = asArray(node.items).map((entry) => ({
        key: entry.key,
        name: entry.name,
        result: entry.result,
        note: entry.note,
        images: selected.filter((image) => image.refType === refType && image.refKey === entry.key)
      }));
      const assigned = new Set(items.flatMap((entry) => entry.images.map((image) => image.id)));
      return Object.assign({}, node, {
        items,
        images: selected.filter((image) => image.sectionKey === node.key && !assigned.has(image.id)),
        // 检测节点展示折叠的全部检查项目，报价节点展示金额明细；正文文本只写结论。
        inspection: node.key === 'inspect' ? (item.caseFacts && item.caseFacts.inspection || null) : null,
        quote: node.key === 'quote' ? moneyFields(item.caseFacts && item.caseFacts.quote) : null
      });
    });
    const nodeKeys = nodes.map((node) => node.key);
    const galleryImages = selected.filter((image) => !image.sectionKey || nodeKeys.indexOf(image.sectionKey) < 0);
    this.setData({
      blockers,
      maskWarning,
      needsMaskCount: pendingMask,
      selectedCount: selected.length,
      nodes,
      unselectedImages: unselected,
      galleryImages
    });
  },

  startPoll() {
    this.stopPoll();
    let count = 0;
    this._pollTimer = setInterval(async () => {
      count += 1;
      if (count > POLL_MAX) {
        this.stopPoll();
        this.setData({ generating: false, aiError: '生成时间较长，请稍后刷新' });
        return;
      }
      try {
        const item = await api.getCase(this.data.id);
        this.applyItem(item);
      } catch (error) {
        // 网络抖动时继续轮询，不打断生成。
      }
    }, POLL_INTERVAL);
  },

  stopPoll() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this._pollTimer = null;
  },

  showError(error) {
    const data = error && error.data;
    const reasons = data && (data.reasons || (data.reason ? [data.reason] : null));
    const message = Array.isArray(reasons) && reasons.length
      ? reasons.join('；')
      : (error && (error.message || error.errMsg) || '操作失败，请重试');
    wx.showToast({ title: message.slice(0, 40), icon: 'none' });
  },

  onTitleInput(event) {
    this.setData({ titleInput: event.detail.value });
    this.markDirty();
  },

  onServiceMonthChange(event) {
    if (!this.data.canEdit) return;
    const month = pickerToMonth(event.detail.value);
    if (!month) return;
    this.setData({
      serviceMonthInput: month,
      serviceMonthOverridden: true,
      serviceMonthPicker: monthToPicker(month)
    }, () => this.markDirty());
  },

  resetServiceMonth() {
    if (!this.data.canEdit || !this.data.serviceMonthOverridden) return;
    this.setData({
      serviceMonthInput: '',
      serviceMonthOverridden: false,
      serviceMonthPicker: monthToPicker(this.data.serviceMonthSystem)
    }, () => this.markDirty());
  },

  onDurationInput(event) {
    if (!this.data.canEdit) return;
    const value = text(event.detail.value).slice(0, 20);
    this.setData({
      durationInput: value,
      durationOverridden: !!value.trim()
    }, () => this.markDirty());
  },

  resetDuration() {
    if (!this.data.canEdit || !this.data.durationOverridden) return;
    this.setData({ durationInput: '', durationOverridden: false }, () => this.markDirty());
  },

  markDirty() {
    this.setData({ dirty: true }, () => this.refreshDerived());
  },

  onFaqQuestionInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const entry = this.data.faq[index];
    if (!entry || entry.fixed) return;
    this.setData({ [`faq[${index}].question`]: event.detail.value }, () => this.markDirty());
  },

  onFaqAnswerInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!this.data.faq[index]) return;
    this.setData({ [`faq[${index}].answer`]: event.detail.value }, () => this.markDirty());
  },

  addFaq() {
    if (!this.data.canEdit) return;
    if (this.data.faq.length >= 12) {
      wx.showToast({ title: '最多 12 条', icon: 'none' });
      return;
    }
    this.setData({
      faq: this.data.faq.concat([{ key: `faq_new_${Date.now()}`, question: '', answer: '', fixed: false }])
    }, () => this.markDirty());
  },

  removeFaq(event) {
    const index = Number(event.currentTarget.dataset.index);
    const entry = this.data.faq[index];
    if (!entry) return;
    if (entry.fixed) {
      wx.showToast({ title: '开票问题不能删，可以改答案', icon: 'none' });
      return;
    }
    const faq = this.data.faq.slice();
    faq.splice(index, 1);
    this.setData({ faq }, () => this.markDirty());
  },

  toggleImage(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    const image = this.data.images[index];
    if (!image) return;
    const images = this.data.images.slice();
    const selected = !image.selected;
    images[index] = Object.assign({}, image, {
      selected,
      excluded: !selected,
      // 选入时按拍摄环节归到对应正文节点，图片就直接出现在那一段下面。
      sectionKey: selected ? (image.sectionKey || nodeKeyForStage(image.stage)) : image.sectionKey
    });
    this.setData({ images }, () => this.markDirty());
  },

  onCaptionInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!this.data.images[index]) return;
    this.setData({ [`images[${index}].caption`]: event.detail.value }, () => this.markDirty());
  },

  deleteImage(event) {
    if (!this.data.canEdit) return;
    const index = Number(event.currentTarget.dataset.index);
    const image = this.data.images[index];
    if (!image) return;
    const images = this.data.images.slice();
    images[index] = Object.assign({}, image, { selected: false, excluded: true });
    this.setData({ images }, () => this.markDirty());
  },

  toggleInspect() {
    this.setData({ inspectOpen: !this.data.inspectOpen });
  },

  async save(settings = {}) {
    if (!this.data.canEdit || this.data.saving) return false;
    this.setData({ saving: true });
    try {
      const payload = {
        expectedVersion: this.data.item.contentVersion,
        title: this.data.titleInput,
        serviceMonth: this.data.serviceMonthInput,
        durationText: text(this.data.durationInput).trim(),
        faq: this.data.faq
          .map((entry) => ({ question: text(entry.question).trim(), answer: text(entry.answer).trim() }))
          .filter((entry) => entry.question && entry.answer),
        images: this.data.images.map((image, index) => ({
          sourcePhotoId: image.sourcePhotoId,
          excluded: !image.selected,
          sortOrder: index,
          caption: image.caption || '',
          sectionKey: image.sectionKey || ''
        }))
      };
      const item = await api.updateCase(this.data.id, payload);
      this.applyItem(item);
      if (!settings.silent) wx.showToast({ title: '已保存', icon: 'success' });
      return true;
    } catch (error) {
      this.showError(error);
      return false;
    } finally {
      this.setData({ saving: false });
    }
  },

  // ---- 打码 ----

  async openMask(event) {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    const index = Number(event.currentTarget.dataset.index);
    let image = this.data.images[index];
    if (!image) return;
    if (!image.selected) {
      wx.showToast({ title: '先选入案例再打码', icon: 'none' });
      return;
    }
    if (this.data.dirty || !image.id) {
      const saved = await this.save({ silent: true });
      if (!saved) return;
    }
    const sourceId = image.sourcePhotoId;
    image = this.data.images.find((entry) => entry.sourcePhotoId === sourceId);
    if (!image || !image.id) {
      wx.showToast({ title: '请先保存该图片选择', icon: 'none' });
      return;
    }
    const regions = asArray(image.maskRegions).map((region) => ({
      x: Number(region.x),
      y: Number(region.y),
      width: Number(region.width),
      height: Number(region.height),
      type: region.type || 'solid',
      color: region.color || '#20242b'
    })).filter((region) => [region.x, region.y, region.width, region.height].every(Number.isFinite));
    this._maskRect = null;
    this._maskStart = null;
    this.setData({
      maskVisible: true,
      maskImage: image,
      maskRegions: regions,
      maskRegionStyles: regions.map((region) => this.regionStyle(region)),
      maskDraft: null,
      maskDraftStyle: '',
      maskImageStyle: '',
      maskImageFit: 'width',
      maskError: '',
      maskSaving: false,
      maskAutoDetecting: false,
      maskAutoHint: ''
    });
    // 先把整张图等比缩到可视区里，保证一进来就能看到全貌，不用滚动。
    this.fitMaskImage(image.original || image.thumb);
    if (!regions.length && image.id) this.autoDetectMaskRegions(image.id);
  },

  fitMaskImage(src) {
    const value = text(src);
    if (!value || typeof wx.getImageInfo !== 'function') return;
    let windowInfo = {};
    try {
      windowInfo = (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()) || {};
    } catch (error) {
      windowInfo = {};
    }
    const windowWidth = Number(windowInfo.windowWidth) || 375;
    const windowHeight = Number(windowInfo.windowHeight) || 667;
    // 两侧各留 20px 边距；高度扣掉弹窗标题、提示和底部操作区。
    const maxWidth = Math.max(120, windowWidth - 40);
    const maxHeight = Math.max(160, Math.round(windowHeight * 0.9) - 250);
    wx.getImageInfo({
      src: value,
      success: (info) => {
        const width = Number(info && info.width) || 0;
        const height = Number(info && info.height) || 0;
        if (!width || !height) return;
        const scale = Math.min(maxWidth / width, maxHeight / height);
        const displayWidth = Math.round(width * scale);
        const displayHeight = Math.round(height * scale);
        if (!this.data.maskVisible) return;
        this.setData({
          maskImageFit: 'scale',
          maskImageStyle: `width:${displayWidth}px;height:${displayHeight}px;`
        });
      }
    });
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
        maskAutoHint: detected.length ? '车牌框好了，看一眼对不对' : '没识别到车牌，自己框需要遮挡的地方'
      };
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
      this.setData({ maskAutoDetecting: false, maskAutoHint: '自动识别用不了，自己框' });
    }
  },

  closeMask() {
    if (this.data.maskSaving) return;
    this._maskAutoToken = (this._maskAutoToken || 0) + 1;
    this.setData({
      maskVisible: false,
      maskImage: null,
      maskDraft: null,
      maskAutoDetecting: false,
      maskAutoHint: '',
      maskImageStyle: '',
      maskImageFit: 'width'
    });
  },

  noop() {},

  onMaskImageLoad() {
    wx.nextTick(() => this.measureMaskImage());
  },

  measureMaskImage(callback) {
    wx.createSelectorQuery().in(this).select('#mask-image').boundingClientRect((rect) => {
      this._maskRect = rect && rect.width && rect.height ? rect : null;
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
    const start = { clientX: touch.clientX, clientY: touch.clientY };
    const token = (this._maskTouchToken || 0) + 1;
    this._maskTouchToken = token;
    this._maskStart = null;
    this._maskRect = null;
    // 弹窗滚动和图片加载都会改变视口坐标，以本次落指时的位置为准。
    this.measureMaskImage((rect) => {
      if (this._maskTouchToken !== token || !this.data.maskVisible) return;
      if (!rect || !rect.width || !rect.height) return;
      const point = this.pointFromTouch(start);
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
      this.setData({ maskError: '单张图片最多 20 处，请先撤销或保存' });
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
    this.setData({ maskSaving: true, maskError: '' });
    try {
      await api.maskCaseImage(this.data.id, image.id, {
        expectedVersion: this.data.item.contentVersion,
        regions: this.data.maskRegions
      });
      await this.load();
      const next = this.data.images.find((entry) => entry.selected && entry.needsMask && entry.id);
      if (next) {
        this.setData({ maskVisible: false, maskImage: null });
        const index = this.data.images.findIndex((entry) => entry.sourcePhotoId === next.sourcePhotoId);
        this.openMask({ currentTarget: { dataset: { index } } });
        return;
      }
      this.setData({ maskVisible: false, maskImage: null });
      wx.showToast({ title: '公开副本已生成', icon: 'success' });
    } catch (error) {
      const message = (error && error.message) || '保存失败，请重试';
      this.setData({ maskError: message });
    } finally {
      this.setData({ maskSaving: false });
    }
  },

  // ---- 发布 / 复制 / 重新生成 ----

  goCertification() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    wx.navigateTo({ url: '/pages/certification/index' });
  },

  async regenerate() {
    if (!this.data.canPublish || this.data.regenerating) return;
    if (this.data.dirty && !(await this.save({ silent: true }))) return;
    wx.showModal({
      title: '重新生成正文？',
      content: '标题、正文、FAQ 和图片筛选都会按最新工单事实重写，手工改过的内容会丢失。',
      confirmText: '重新生成',
      success: async (res) => {
        if (!res.confirm) return;
        this.setData({ regenerating: true });
        try {
          const state = await api.generateCaseContent(this.data.id);
          this.setData({
            generating: true,
            aiStep: state.aiStep || '整理工单事实',
            aiError: '',
            aiFallback: false
          });
          this.startPoll();
        } catch (error) {
          this.showError(error);
        } finally {
          this.setData({ regenerating: false });
        }
      }
    });
  },

  async publish() {
    if (!this.data.canPublish || this.data.publishing) return;
    if (!this.data.certificationApproved) {
      wx.showModal({
        title: '门店还没通过资质认证',
        content: '认证通过后才能发布到辙见案例库；现在可以先复制文案和图片发到其他平台。',
        confirmText: '去认证',
        success: (res) => { if (res.confirm) this.goCertification(); }
      });
      return;
    }
    if (this.data.blockers.length) {
      wx.showToast({ title: this.data.blockers[0], icon: 'none' });
      return;
    }
    if (this.data.dirty && !(await this.save({ silent: true }))) return;
    const maskTip = this.data.maskWarning
      ? `${this.data.maskWarning}，公开后这些图会直接对外展示，建议先打码。\n\n`
      : '';
    wx.showModal({
      title: '发布到辙见案例库？',
      content: `${maskTip}公开页会显示车主逐项确认的项数（含暂缓、不做）。发布后所有人可见；撤回也不能保证已经被转载的内容消失。`,
      confirmText: '确认发布',
      success: async (res) => {
        if (!res.confirm) return;
        this.setData({ publishing: true });
        try {
          const item = await api.publishCase(this.data.id, {
            expectedVersion: this.data.item.contentVersion,
            confirmed: true
          });
          this.applyItem(item);
          wx.showToast({ title: '已发布', icon: 'success' });
        } catch (error) {
          this.showError(error);
        } finally {
          this.setData({ publishing: false });
        }
      }
    });
  },

  withdraw() {
    if (this.data.publishing) return;
    wx.showModal({
      title: '撤回案例？',
      content: '撤回后公开页立即不可见，案例回到可编辑状态。',
      confirmText: '撤回',
      success: async (res) => {
        if (!res.confirm) return;
        this.setData({ publishing: true });
        try {
          const item = await api.withdrawCase(this.data.id, this.data.item.contentVersion);
          this.applyItem(item);
          wx.showToast({ title: '已撤回', icon: 'success' });
        } catch (error) {
          this.showError(error);
        } finally {
          this.setData({ publishing: false });
        }
      }
    });
  },

  downloadAndSave(url) {
    return new Promise((resolve, reject) => {
      wx.downloadFile({
        url,
        success: (res) => {
          if (res.statusCode !== 200) {
            reject(new Error('图片下载失败'));
            return;
          }
          wx.saveImageToPhotosAlbum({ filePath: res.tempFilePath, success: resolve, fail: reject });
        },
        fail: reject
      });
    });
  },

  async copyAll() {
    if (this.data.copying) return;
    this.setData({ copying: true });
    try {
      if (this.data.dirty && !(await this.save({ silent: true }))) return;
      if (this.data.maskWarning) {
        const confirmed = await new Promise((resolve) => {
          wx.showModal({
            title: '图片还没打码',
            content: `${this.data.maskWarning}，复制出去的图片会包含这些内容。仍要继续吗？`,
            confirmText: '继续复制',
            success: (res) => resolve(!!res.confirm),
            fail: () => resolve(false)
          });
        });
        if (!confirmed) return;
      }
      const pack = await api.getCaseCopyPack(this.data.id);
      await new Promise((resolve, reject) => {
        wx.setClipboardData({ data: pack.text || '', success: resolve, fail: reject });
      });
      const urls = asArray(pack.images).map((image) => absoluteMediaUrl(image.url)).filter(Boolean);
      let done = 0;
      let failed = 0;
      for (const url of urls) {
        try {
          await this.downloadAndSave(url);
          done += 1;
        } catch (error) {
          failed += 1;
        }
      }
      wx.showModal({
        title: '文案已复制',
        content: urls.length
          ? `图片已存相册 ${done} 张${failed ? `，${failed} 张保存失败` : ''}。打开其他平台粘贴即可。`
          : '本案例还没有公开图片。',
        showCancel: false
      });
    } catch (error) {
      this.showError(error);
    } finally {
      this.setData({ copying: false });
    }
  },

  previewImage(event) {
    const url = text(event.currentTarget.dataset.url);
    if (!url) return;
    const urls = this.data.images.map((image) => image.thumb).filter(Boolean);
    wx.previewImage({ current: url, urls: urls.length ? urls : [url] });
  }
});
