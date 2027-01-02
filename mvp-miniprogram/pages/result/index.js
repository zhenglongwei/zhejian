const api = require('../../services/api');
const { WORK_ORDER_STAGES } = require('../../constants/work-order-template');

const MAX_PHOTOS = 18;
const MAX_PICK_PER_TIME = 9;
const CASE_SECTIONS = [
  { key: 'symptom', label: '客户需求', placeholder: '车主报修时的症状、场景或送修需求', max: 2000 },
  { key: 'inspection', label: '处理思路', placeholder: '看到故障后的总结性故障分析', max: 2500 },
  { key: 'repair', label: '处理过程', placeholder: '检测、报价、施工的完整过程', max: 3000 },
  { key: 'result', label: '修后结果', placeholder: '质检、路试或交车状态', max: 2000 },
  { key: 'costNote', label: '费用说明', placeholder: '费用汇总、配件选择或报价口径', max: 1000 },
  { key: 'warranty', label: '质保说明', placeholder: '质保范围与期限', max: 800 }
];
const WORK_SECTIONS = WORK_ORDER_STAGES.reduce((list, stage) => list.concat(stage.fields), []);
const PHOTO_GROUPS = [
  { key: 'intake', label: '接车资料', limit: 4, sectionKey: 'symptom', defaultSelected: false },
  { key: 'inspection', label: '检测照片', limit: 9, sectionKey: 'repair', defaultSelected: true },
  { key: 'work', label: '施工照片', limit: 9, sectionKey: 'repair', defaultSelected: true },
  { key: 'quote', label: '报价资料', limit: 4, sectionKey: 'quote', defaultSelected: false },
  { key: 'warranty', label: '质保资料', limit: 4, sectionKey: 'warranty', defaultSelected: false },
  { key: 'chat', label: '聊天截图', limit: 9, sectionKey: 'symptom', defaultSelected: false }
];
const ARTICLE_TEXT_KEYS = ['title', 'vehicle', 'serviceName', 'summary', 'symptom', 'inspection', 'repair', 'result', 'costNote', 'warranty'];
const RECORD_TEXT_KEYS = ['symptom', 'inspection', 'repair', 'notDone', 'result', 'costNote', 'warranty', 'analysis', 'process'];
const ENTERPRISE_FIELDS = [
  { key: 'name', label: '企业名称', min: 2 },
  { key: 'address', label: '企业地址', min: 2 },
  { key: 'contactName', label: '联系人', min: 1 },
  { key: 'phone', label: '联系电话', min: 5 }
];

function cleanText(value, max) {
  const text = String(value == null ? '' : value);
  return max ? text.slice(0, max) : text;
}

function clonePlain(value) {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    return value;
  }
}

function normalizeArticle(input) {
  const source = input && typeof input === 'object' ? input : {};
  const article = {};
  ARTICLE_TEXT_KEYS.forEach((key) => { article[key] = cleanText(source[key], key === 'title' ? 120 : 3000); });
  if (!article.title) article.title = '维修案例';
  article.faq = Array.isArray(source.faq)
    ? source.faq.map((item, index) => ({
      id: `faq_${index}_${cleanText(item && item.question, 40)}`,
      question: cleanText(item && item.question, 120),
      answer: cleanText(item && item.answer, 1200)
    }))
    : [];
  return article;
}

function normalizeRecord(input, article) {
  const source = input && typeof input === 'object' ? input : {};
  const record = {};
  RECORD_TEXT_KEYS.forEach((key) => {
    record[key] = cleanText(source[key] !== undefined && source[key] !== null ? source[key] : article[key], key === 'repair' ? 3000 : 2000);
  });
  if (!record.symptom) record.symptom = article.symptom || '';
  if (!record.inspection) record.inspection = article.inspection || '';
  if (!record.repair) record.repair = article.repair || '';
  if (!record.result) record.result = article.result || '';
  if (!record.costNote) record.costNote = article.costNote || '';
  if (!record.warranty) record.warranty = article.warranty || '';
  return record;
}

function normalizeVehicleForm(input, saved) {
  const source = input && typeof input === 'object' ? input : {};
  const fallback = saved && typeof saved === 'object' ? saved : {};
  return {
    plate: cleanText(source.plate || '', 20),
    vin: cleanText(source.vin || '', 17).toUpperCase(),
    brand: cleanText(source.brand || '', 40),
    model: cleanText(source.model || '', 80),
    modelYear: cleanText(source.modelYear || '', 20),
    ownerName: cleanText(source.ownerName || '', 40),
    ownerPhone: cleanText(source.ownerPhone || '', 30),
    mileage: source.mileage !== undefined && source.mileage !== null && source.mileage !== ''
      ? String(source.mileage)
      : cleanText(fallback.mileage || '', 20)
  };
}

function buildWorkCover(vehicleForm, record) {
  const vehicle = vehicleForm || {};
  const source = record || {};
  const modelLine = [vehicle.brand, vehicle.model, vehicle.modelYear]
    .map((part) => cleanText(part || '', 40).trim())
    .filter(Boolean)
    .join(' ');
  const ownerLine = [vehicle.ownerName, vehicle.ownerPhone]
    .map((part) => cleanText(part || '', 40).trim())
    .filter(Boolean)
    .join(' · ');
  const mileage = cleanText(vehicle.mileage || '', 20).trim();
  return {
    plate: cleanText(vehicle.plate || '', 20).trim() || '待登记车辆',
    modelLine,
    ownerLine,
    mileageText: mileage ? `${mileage} km` : '',
    progress: WORK_ORDER_STAGES.map((stage) => ({
      key: stage.key,
      label: stage.label,
      filled: stage.fields.some((field) => cleanText(source[field.key] || '', 3000).trim().length > 0)
    }))
  };
}

function emptyPhotos() {
  return { intake: [], inspection: [], work: [], quote: [], warranty: [], chat: [] };
}

function normalizePhotos(input) {
  const source = input && typeof input === 'object' ? input : {};
  const out = emptyPhotos();
  PHOTO_GROUPS.forEach((group) => {
    const list = Array.isArray(source[group.key]) ? source[group.key] : [];
    out[group.key] = list.map((item, index) => {
      const photo = item && typeof item === 'object' ? item : {};
      return {
        id: photo.id || `${group.key}_${index}_${photo.key || Date.now()}`,
        key: cleanText(photo.key || '', 500),
        previewUrl: cleanText(photo.previewUrl || photo.url || '', 2000),
        localPath: cleanText(photo.localPath || '', 2000),
        uploading: !!photo.uploading
      };
    }).filter((item) => item.key || item.localPath);
  });
  return out;
}

function clonePhotos(input) {
  const source = input || {};
  const out = emptyPhotos();
  PHOTO_GROUPS.forEach((group) => {
    out[group.key] = (source[group.key] || []).map((item) => Object.assign({}, item));
  });
  return out;
}

function countPhotos(photos) {
  return PHOTO_GROUPS.reduce((sum, group) => sum + ((photos && photos[group.key]) || []).length, 0);
}

function buildPhotoGroupsView(photos) {
  return PHOTO_GROUPS.map((group) => {
    const items = ((photos && photos[group.key]) || []).map((item) => Object.assign({}, item, { group: group.key }));
    return {
      key: group.key,
      label: group.label,
      limit: group.limit,
      items,
      count: items.length,
      canAdd: items.length < group.limit
    };
  });
}

function deriveGeoMissing(geo, diagnosis) {
  const diagByKey = {};
  (diagnosis || []).forEach((item) => { diagByKey[item.key] = item; });
  if (!geo || !Array.isArray(geo.checks)) return [];
  return geo.checks.filter((item) => !item.passed).map((item) => {
    const diag = diagByKey[item.key];
    return Object.assign({}, item, {
      required: !!(diag && diag.required),
      question: diag ? diag.question : ''
    });
  });
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function buildPlainText(article) {
  if (!article) return '';
  const lines = [article.title || ''];
  const meta = [article.vehicle, article.serviceName].filter(Boolean).join(' · ');
  if (meta) lines.push(meta);
  if (article.summary) lines.push('', article.summary);
  CASE_SECTIONS.forEach((section) => {
    const text = article[section.key];
    if (!text) return;
    lines.push('', `【${section.label}】`, text);
  });
  if (Array.isArray(article.faq) && article.faq.length) {
    lines.push('', '【常见问题】');
    article.faq.forEach((entry) => {
      if (!entry.question || !entry.answer) return;
      lines.push(`问：${entry.question}`, `答：${entry.answer}`);
    });
  }
  return lines.join('\n').trim();
}

function missingEnterpriseInfo(store) {
  const source = store || {};
  return ENTERPRISE_FIELDS
    .filter((field) => String(source[field.key] || '').trim().length < field.min)
    .map((field) => field.label);
}

Page({
  data: {
    loading: false,
    error: '',
    activeTab: 'case',
    storeName: '',
    orderId: '',
    vehicleId: '',
    workOrderSaved: null,
    workOrderError: '',
    article: normalizeArticle({}),
    record: normalizeRecord({}, normalizeArticle({})),
    vehicleForm: normalizeVehicleForm({}),
    diagnosis: [],
    geo: null,
    geoMissing: [],
    photos: emptyPhotos(),
    photoGroupsView: buildPhotoGroupsView(emptyPhotos()),
    photoTotal: 0,
    maxPhotos: MAX_PHOTOS,
    caseSections: CASE_SECTIONS,
    workStages: WORK_ORDER_STAGES,
    workSections: WORK_SECTIONS,
    workCover: buildWorkCover(normalizeVehicleForm({}), normalizeRecord({}, normalizeArticle({}))),
    dirty: false,
    saving: false,
    savedText: '',
    exporting: false,
    publishing: false,
    published: null,
    publishSheetOpen: false,
    publishImages: [],
    publishSelectedCount: 0
  },

  onLoad(options) {
    const app = getApp();
    this._app = app;
    const store = (app && app.globalData && app.globalData.store) || {};
    const draft = app && app.globalData ? app.globalData.caseResultDraft : null;
    if (draft) {
      app.globalData.caseResultDraft = null;
      this._fromIndexDraft = true;
      this.applyDraft(draft, store.name || '');
      return;
    }
    const orderId = (options && options.orderId) || '';
    if (orderId) {
      this.setData({ orderId, storeName: store.name || '' });
      this.loadOrder(orderId);
      return;
    }
    this.setData({ error: '缺少案例结果，请返回重新生成' });
  },

  buildCacheDraft() {
    return clonePlain({
      orderId: this.data.orderId,
      vehicleId: this.data.vehicleId,
      workOrderSaved: this.data.workOrderSaved,
      workOrderError: this.data.workOrderError,
      article: this.data.article,
      diagnosis: this.data.diagnosis,
      geo: this.data.geo,
      geoMissing: this.data.geoMissing,
      storeName: this.data.storeName,
      workOrder: {
        record: this.data.record,
        vehicle: this.data.vehicleForm
      },
      photos: this.data.photos,
      published: this.data.published,
      dirty: this.data.dirty,
      savedText: this.data.savedText
    });
  },

  syncResultCache() {
    if (!this._fromIndexDraft) return;
    const app = this._app || getApp();
    if (!app || !app.globalData) return;
    const cache = app.globalData.caseResultCache;
    if (!cache) return;
    cache.draft = this.buildCacheDraft();
    app.globalData.caseResultCache = cache;
  },

  onHide() {
    this.syncResultCache();
  },

  onUnload() {
    this.syncResultCache();
  },

  applyDraft(draft, storeName) {
    const source = draft || {};
    const article = normalizeArticle(source.article);
    const record = normalizeRecord(source.workOrder && source.workOrder.record, article);
    const vehicleForm = normalizeVehicleForm(source.workOrder && source.workOrder.vehicle, source.workOrderSaved);
    const photos = normalizePhotos(source.photos);
    const diagnosis = Array.isArray(source.diagnosis) ? source.diagnosis : [];
    const geo = source.geo || null;
    const saved = source.workOrderSaved || null;
    this.setData({
      loading: false,
      error: '',
      storeName: storeName || source.storeName || '',
      orderId: source.orderId || (saved && saved.orderId) || '',
      vehicleId: source.vehicleId || (saved && saved.vehicleId) || '',
      workOrderSaved: saved,
      workOrderError: source.workOrderError || '',
      article,
      record,
      vehicleForm,
      workCover: buildWorkCover(vehicleForm, record),
      diagnosis,
      geo,
      geoMissing: deriveGeoMissing(geo, diagnosis),
      photos,
      photoGroupsView: buildPhotoGroupsView(photos),
      photoTotal: countPhotos(photos),
      dirty: !!source.dirty,
      savedText: source.savedText !== undefined ? source.savedText : (saved ? '工单已保存' : ''),
      published: source.published || null
    });
  },

  applyOrderResult(result, saved) {
    const source = result || {};
    const article = normalizeArticle(source.article || this.data.article);
    const record = normalizeRecord(source.record || this.data.record, article);
    const vehicleForm = normalizeVehicleForm(source.vehicle || this.data.vehicleForm, saved || this.data.workOrderSaved);
    const photos = source.images ? normalizePhotos(source.images) : this.data.photos;
    const diagnosis = Array.isArray(source.diagnosis) ? source.diagnosis : this.data.diagnosis;
    const geo = source.geo || this.data.geo;
    const nextSaved = Object.assign({}, this.data.workOrderSaved || {}, {
      orderId: source.orderId || this.data.orderId,
      vehicleId: source.vehicleId || this.data.vehicleId,
      plateText: source.plateText || (source.vehicle && source.vehicle.plateText) || (this.data.workOrderSaved && this.data.workOrderSaved.plateText) || '待登记',
      pending: source.pending !== undefined ? !!source.pending : !!(this.data.workOrderSaved && this.data.workOrderSaved.pending),
      dateText: (this.data.workOrderSaved && this.data.workOrderSaved.dateText) || formatDate(source.createdAt || new Date())
    });
    this.setData({
      orderId: nextSaved.orderId || '',
      vehicleId: nextSaved.vehicleId || '',
      workOrderSaved: nextSaved,
      workOrderError: '',
      article,
      record,
      vehicleForm,
      workCover: buildWorkCover(vehicleForm, record),
      diagnosis,
      geo,
      geoMissing: deriveGeoMissing(geo, diagnosis),
      photos,
      photoGroupsView: buildPhotoGroupsView(photos),
      photoTotal: countPhotos(photos)
    });
  },

  async loadOrder(orderId) {
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.getWorkOrder(orderId);
      const saved = {
        orderId: result.orderId || orderId,
        vehicleId: result.vehicleId || '',
        plateText: (result.vehicle && result.vehicle.plateText) || result.plateText || '待登记',
        pending: !!result.pending,
        dateText: formatDate(result.createdAt)
      };
      this.applyOrderResult(result, saved);
      this.setData({ loading: false, savedText: '已加载' });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '加载失败，请重试' });
    }
  },

  retryLoad() {
    if (this.data.orderId) this.loadOrder(this.data.orderId);
  },

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab;
    if (!tab || tab === this.data.activeTab) return;
    this.setData({ activeTab: tab });
    wx.pageScrollTo({ scrollTop: 0, duration: 150 });
  },

  onArticleInput(event) {
    const key = event.currentTarget.dataset.key;
    if (!key) return;
    this.setData({ [`article.${key}`]: event.detail.value, dirty: true, savedText: '' });
  },

  onRecordInput(event) {
    const key = event.currentTarget.dataset.key;
    if (!key) return;
    const nextRecord = Object.assign({}, this.data.record, { [key]: event.detail.value });
    this.setData({
      [`record.${key}`]: event.detail.value,
      workCover: buildWorkCover(this.data.vehicleForm, nextRecord),
      dirty: true,
      savedText: ''
    });
  },

  onVehicleInput(event) {
    const field = event.currentTarget.dataset.field;
    if (!field) return;
    const nextForm = Object.assign({}, this.data.vehicleForm, { [field]: event.detail.value });
    this.setData({
      [`vehicleForm.${field}`]: event.detail.value,
      workCover: buildWorkCover(nextForm, this.data.record),
      dirty: true,
      savedText: ''
    });
  },

  onFaqInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const field = event.currentTarget.dataset.field;
    if (!Number.isInteger(index) || !field) return;
    this.setData({ [`article.faq[${index}].${field}`]: event.detail.value, dirty: true, savedText: '' });
  },

  addFaq() {
    const faq = (this.data.article.faq || []).slice();
    if (faq.length >= 6) {
      wx.showToast({ title: '最多 6 条常见问题', icon: 'none' });
      return;
    }
    faq.push({ id: `faq_${Date.now()}`, question: '', answer: '' });
    this.setData({ 'article.faq': faq, dirty: true, savedText: '' });
  },

  removeFaq(event) {
    const index = Number(event.currentTarget.dataset.index);
    const faq = (this.data.article.faq || []).slice();
    if (!Number.isInteger(index) || index < 0 || index >= faq.length) return;
    faq.splice(index, 1);
    this.setData({ 'article.faq': faq, dirty: true, savedText: '' });
  },

  syncPhotos(photos, options = {}) {
    this.setData({
      photos,
      photoGroupsView: buildPhotoGroupsView(photos),
      photoTotal: countPhotos(photos),
      dirty: options.dirty === undefined ? true : options.dirty,
      savedText: options.dirty === false ? this.data.savedText : ''
    });
  },

  choosePhotos(event) {
    if (this.data.saving || this.data.publishing) return;
    const groupKey = event.currentTarget.dataset.group;
    const group = PHOTO_GROUPS.find((item) => item.key === groupKey);
    if (!group) return;
    const current = (this.data.photos && this.data.photos[groupKey]) || [];
    const remainGroup = group.limit - current.length;
    const remainTotal = MAX_PHOTOS - this.data.photoTotal;
    const remain = Math.min(remainGroup, remainTotal);
    if (remain <= 0) {
      wx.showToast({
        title: remainTotal <= 0 ? `最多上传 ${MAX_PHOTOS} 张` : `${group.label}最多 ${group.limit} 张`,
        icon: 'none'
      });
      return;
    }
    wx.chooseMedia({
      count: Math.min(MAX_PICK_PER_TIME, remain),
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).slice(0, remain).map((file, index) => ({
          id: `p_${Date.now()}_${groupKey}_${index}`,
          group: groupKey,
          localPath: file.tempFilePath,
          previewUrl: '',
          key: '',
          uploading: true
        }));
        if (!files.length) return;
        const photos = clonePhotos(this.data.photos);
        photos[groupKey] = photos[groupKey].concat(files);
        this.syncPhotos(photos);
        this.uploadPhotos(files);
      }
    });
  },

  async uploadPhotos(files) {
    let failed = 0;
    const uploadOne = async (file) => {
      try {
        const result = await api.uploadImage(file.localPath);
        const photos = clonePhotos(this.data.photos);
        PHOTO_GROUPS.forEach((group) => {
          photos[group.key] = photos[group.key].map((item) => (item.id === file.id
            ? Object.assign({}, item, {
              key: result.key,
              previewUrl: result.previewUrl || result.url || '',
              uploading: false
            })
            : item));
        });
        this.syncPhotos(photos);
      } catch (error) {
        failed += 1;
        const photos = clonePhotos(this.data.photos);
        PHOTO_GROUPS.forEach((group) => {
          photos[group.key] = photos[group.key].filter((item) => item.id !== file.id);
        });
        this.syncPhotos(photos);
      }
    };
    for (let i = 0; i < files.length; i += 3) {
      await Promise.all(files.slice(i, i + 3).map(uploadOne));
    }
    if (failed) wx.showToast({ title: `${failed} 张图片上传失败`, icon: 'none' });
  },

  removePhoto(event) {
    if (this.data.saving || this.data.publishing) return;
    const groupKey = event.currentTarget.dataset.group;
    const id = event.currentTarget.dataset.id;
    if (!groupKey || !id) return;
    const photos = clonePhotos(this.data.photos);
    if (!photos[groupKey]) return;
    photos[groupKey] = photos[groupKey].filter((item) => item.id !== id);
    this.syncPhotos(photos);
  },

  previewPhoto(event) {
    const groupKey = event.currentTarget.dataset.group;
    const id = event.currentTarget.dataset.id;
    const list = (this.data.photos && this.data.photos[groupKey]) || [];
    const urls = list.map((item) => item.localPath || item.previewUrl).filter(Boolean);
    if (!urls.length) return;
    const target = list.find((item) => item.id === id);
    const current = target ? (target.localPath || target.previewUrl) : urls[0];
    wx.previewImage({ current: current || urls[0], urls });
  },

  buildArticlePayload() {
    const article = this.data.article || {};
    const payload = {};
    ARTICLE_TEXT_KEYS.forEach((key) => {
      payload[key] = String(article[key] == null ? '' : article[key]).trim();
    });
    payload.title = payload.title || '';
    payload.faq = (article.faq || [])
      .map((item) => ({
        question: String((item && item.question) || '').trim(),
        answer: String((item && item.answer) || '').trim()
      }))
      .filter((item) => item.question && item.answer);
    return payload;
  },

  buildRecordPayload() {
    const record = this.data.record || {};
    const payload = {};
    RECORD_TEXT_KEYS.forEach((key) => {
      payload[key] = String(record[key] == null ? '' : record[key]).trim();
    });
    return payload;
  },

  buildVehiclePayload() {
    const form = this.data.vehicleForm || {};
    return {
      plate: String(form.plate || '').trim(),
      vin: String(form.vin || '').trim().toUpperCase(),
      brand: String(form.brand || '').trim(),
      model: String(form.model || '').trim(),
      modelYear: String(form.modelYear || '').trim(),
      ownerName: String(form.ownerName || '').trim(),
      ownerPhone: String(form.ownerPhone || '').trim(),
      mileage: String(form.mileage || '').trim()
    };
  },

  buildImagesPayload() {
    const source = this.data.photos || {};
    const images = {};
    PHOTO_GROUPS.forEach((group) => {
      images[group.key] = (source[group.key] || [])
        .filter((item) => item.key)
        .map((item) => ({ key: item.key }));
    });
    return images;
  },

  validateBeforeSave() {
    const article = this.data.article || {};
    if (!String(article.title || '').trim()) {
      wx.showToast({ title: '请填写案例标题', icon: 'none' });
      return false;
    }
    const faq = article.faq || [];
    if (faq.some((item) => {
      const q = String((item && item.question) || '').trim();
      const a = String((item && item.answer) || '').trim();
      return (q && !a) || (!q && a);
    })) {
      wx.showToast({ title: '请补全常见问题', icon: 'none' });
      return false;
    }
    if ((this.data.photos && countPhotos(this.data.photos) > MAX_PHOTOS)) {
      wx.showToast({ title: `一次最多上传 ${MAX_PHOTOS} 张照片`, icon: 'none' });
      return false;
    }
    if (PHOTO_GROUPS.some((group) => ((this.data.photos && this.data.photos[group.key]) || []).length > group.limit)) {
      wx.showToast({ title: '图片数量超过上限', icon: 'none' });
      return false;
    }
    return true;
  },

  async persist(options = {}) {
    if (this.data.saving) return null;
    if (!this.data.orderId) {
      if (!options.silent) wx.showToast({ title: '工单未保存，暂时无法保存修改', icon: 'none', duration: 2600 });
      return null;
    }
    if (!options.force && !this.data.dirty) return { unchanged: true };
    if (!this.validateBeforeSave()) return null;
    this.setData({ saving: true });
    try {
      const payload = {
        article: this.buildArticlePayload(),
        record: this.buildRecordPayload(),
        workOrder: this.buildVehiclePayload(),
        images: this.buildImagesPayload()
      };
      const result = await api.updateWorkOrder(this.data.orderId, payload);
      this.applyOrderResult(result, this.data.workOrderSaved);
      this.setData({ dirty: false, savedText: '已保存' });
      this.syncResultCache();
      if (!options.silent) wx.showToast({ title: '已保存', icon: 'success' });
      return result || { unchanged: false };
    } catch (error) {
      wx.showToast({ title: error.message || '保存失败，请重试', icon: 'none', duration: 2600 });
      return null;
    } finally {
      this.setData({ saving: false });
    }
  },

  saveOnly() {
    return this.persist();
  },

  copyArticle() {
    const text = buildPlainText(this.buildArticlePayload());
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success() {
        wx.showToast({ title: '全文已复制', icon: 'success' });
      }
    });
  },

  async downloadDocx() {
    if (this.data.exporting) return;
    if (this.data.orderId && this.data.dirty) {
      const saved = await this.persist({ silent: true });
      if (!saved) return;
    }
    this.setData({ exporting: true });
    try {
      const result = await api.exportDocx(this.buildArticlePayload());
      const filePath = `${wx.env.USER_DATA_PATH}/${result.fileName || '维修案例.docx'}`;
      await new Promise((resolve, reject) => {
        wx.getFileSystemManager().writeFile({
          filePath,
          data: result.base64,
          encoding: 'base64',
          success: resolve,
          fail: reject
        });
      });
      await new Promise((resolve, reject) => {
        wx.openDocument({
          filePath,
          fileType: 'docx',
          showMenu: true,
          success: resolve,
          fail: reject
        });
      });
    } catch (error) {
      wx.showModal({
        title: '下载未完成',
        content: error.message || 'Word 文件生成失败，请重试',
        showCancel: false
      });
    } finally {
      this.setData({ exporting: false });
    }
  },

  promptCompany(missing) {
    const labels = Array.isArray(missing) ? missing : [];
    wx.showModal({
      title: '填写企业信息',
      content: labels.length ? `发布前请补充：${labels.join('、')}` : '发布前请填写企业名称、地址、联系人和电话',
      confirmText: '去填写',
      cancelText: '暂不发布',
      success: (res) => {
        if (!res.confirm) return;
        wx.navigateTo({
          url: '/pages/company/index',
          events: {
            saved: () => {
              if (this.data.article && !this.data.published && !this.data.publishing) this.publish();
            }
          }
        });
      }
    });
  },

  collectPublishImages() {
    const items = [];
    PHOTO_GROUPS.forEach((group) => {
      const list = (this.data.photos && this.data.photos[group.key]) || [];
      list.forEach((photo, index) => {
        if (!photo || !photo.key) return;
        items.push({
          id: `${group.key}:${photo.key || index}`,
          key: photo.key,
          localPath: photo.localPath || '',
          previewUrl: photo.previewUrl || '',
          sectionKey: group.sectionKey,
          groupLabel: group.label,
          selected: !!group.defaultSelected
        });
      });
    });
    const selectedCount = items.filter((item) => item.selected).length;
    return { items, selectedCount };
  },

  openPublishSheet() {
    const { items, selectedCount } = this.collectPublishImages();
    this.setData({
      publishImages: items,
      publishSelectedCount: selectedCount,
      publishSheetOpen: true
    });
  },

  noop() {},

  closePublishSheet() {
    if (this.data.publishing) return;
    this.setData({ publishSheetOpen: false });
  },

  togglePublishImage(event) {
    if (this.data.publishing) return;
    const id = event.currentTarget.dataset.id;
    let selectedCount = 0;
    const images = this.data.publishImages.map((item) => {
      const next = item.id === id ? Object.assign({}, item, { selected: !item.selected }) : item;
      if (next.selected) selectedCount += 1;
      return next;
    });
    this.setData({ publishImages: images, publishSelectedCount: selectedCount });
  },

  async confirmPublish() {
    if (this.data.publishing || this.data.saving || !this.data.article) return;
    const images = this.data.publishImages
      .filter((item) => item.selected && item.key)
      .map((item) => ({ key: item.key, sectionKey: item.sectionKey }));
    this.setData({ publishing: true });
    try {
      const result = await api.publishCase(this.buildArticlePayload(), images);
      this.setData({ published: result, publishSheetOpen: false });
      this.syncResultCache();
      wx.showToast({ title: result.imageCount ? `已发布 · ${result.imageCount} 张图` : '已发布到案例站', icon: 'success' });
    } catch (error) {
      if (error && error.code === 'ENTERPRISE_INFO_REQUIRED') {
        this.setData({ publishSheetOpen: false });
        const labels = error.data && Array.isArray(error.data.missing)
          ? error.data.missing.map((item) => item.label)
          : [];
        this.promptCompany(labels);
        return;
      }
      wx.showModal({
        title: '发布未完成',
        content: error.message || '发布失败，请稍后重试',
        showCancel: false
      });
    } finally {
      this.setData({ publishing: false });
    }
  },

  async publish() {
    if (this.data.publishing || this.data.generating || !this.data.article) return;
    if (this.data.published) {
      this.copyLink();
      return;
    }
    if (this.data.orderId && this.data.dirty) {
      const saved = await this.persist({ silent: true });
      if (!saved) return;
    }
    const blocking = (this.data.diagnosis || []).filter((item) => item.required);
    if (blocking.length) {
      const labels = blocking.map((item) => item.label).join('、');
      wx.showModal({
        title: '还缺必补信息',
        content: `请补充「${labels}」后再保存并发布。`,
        showCancel: false
      });
      return;
    }
    const app = this._app || getApp();
    const missing = missingEnterpriseInfo((app && app.globalData && app.globalData.store) || {});
    if (missing.length) {
      this.promptCompany(missing);
      return;
    }
    this.openPublishSheet();
  },

  copyLink() {
    const published = this.data.published;
    if (!published || !published.url) return;
    wx.setClipboardData({
      data: published.url,
      success() {
        wx.showToast({ title: '案例链接已复制', icon: 'success' });
      }
    });
  },

  openWorkOrderCustomer() {
    const saved = this.data.workOrderSaved || {};
    const vehicleId = saved.vehicleId || this.data.vehicleId;
    if (!vehicleId) return;
    wx.navigateTo({ url: `/pages/customer-detail/index?vehicleId=${encodeURIComponent(vehicleId)}` });
  }
});
