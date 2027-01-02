const api = require('../../services/api');

const MAX_PHOTOS = 18;
const MAX_PICK_PER_TIME = 9;
const MAX_CHAT_IMAGES = 9;
const MAX_CHAT_TEXT = 12000;
const VALID_VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
const NARRATIVE_KEYS = ['symptom', 'inspection', 'repair', 'result', 'costNote', 'warranty'];
// 文案里的“处理思路/处理过程”是生成结果，不回写到工单的检测/施工输入框。
const DIAGNOSIS_ANSWER_KEY = { inspection: 'analysis', repair: 'process' };
const EXTRA_ANSWER_KEYS = ['analysis', 'process'];
const PHOTO_GROUPS = [
  { key: 'intake', label: '接车资料', limit: 4 },
  { key: 'inspection', label: '检测照片', limit: 9 },
  { key: 'work', label: '施工照片', limit: 9 },
  { key: 'quote', label: '报价单 / 费用资料', limit: 4 },
  { key: 'warranty', label: '质保资料', limit: 4 }
];
const CARD_TEXT_KEYS = {
  symptom: ['symptom'],
  inspection: ['inspection'],
  work: ['repair', 'result'],
  cost: ['costNote'],
  warranty: ['warranty']
};
const GROUP_CARD_KEY = {
  intake: 'symptom',
  inspection: 'inspection',
  work: 'work',
  quote: 'cost',
  warranty: 'warranty'
};
const ANSWER_CARD_KEY = {
  symptom: 'symptom',
  inspection: 'inspection',
  repair: 'work',
  result: 'work',
  costNote: 'cost',
  warranty: 'warranty'
};
const SECTIONS = [
  { key: 'symptom', label: '客户需求' },
  { key: 'inspection', label: '处理思路' },
  { key: 'repair', label: '处理过程' },
  { key: 'result', label: '修后结果' },
  { key: 'costNote', label: '费用说明' },
  { key: 'warranty', label: '质保说明' }
];
const PUBLIC_IMAGE_GROUPS = [
  { key: 'inspection', label: '处理过程', sectionKey: 'repair', defaultSelected: true },
  { key: 'work', label: '处理过程', sectionKey: 'repair', defaultSelected: true },
  { key: 'intake', label: '客户需求', sectionKey: 'symptom', defaultSelected: false },
  { key: 'chat', label: '聊天截图', sectionKey: 'symptom', defaultSelected: false },
  { key: 'quote', label: '费用资料', sectionKey: 'quote', defaultSelected: false },
  { key: 'warranty', label: '质保资料', sectionKey: 'warranty', defaultSelected: false }
];
const ENTERPRISE_FIELDS = [
  { key: 'name', label: '企业名称', min: 2 },
  { key: 'address', label: '企业地址', min: 2 },
  { key: 'contactName', label: '联系人', min: 1 },
  { key: 'phone', label: '联系电话', min: 5 }
];

function missingEnterpriseInfo(store) {
  const source = store || {};
  return ENTERPRISE_FIELDS
    .filter((field) => String(source[field.key] || '').trim().length < field.min)
    .map((field) => field.label);
}

function emptyGroups() {
  return { intake: [], inspection: [], quote: [], work: [], warranty: [] };
}

function cloneGroups(groups) {
  const source = groups || {};
  return {
    intake: (source.intake || []).slice(),
    inspection: (source.inspection || []).slice(),
    quote: (source.quote || []).slice(),
    work: (source.work || []).slice(),
    warranty: (source.warranty || []).slice()
  };
}

function countPhotos(groups) {
  return PHOTO_GROUPS.reduce((sum, group) => sum + ((groups[group.key] || []).length), 0);
}

function normalizeVin(value) {
  return String(value || '').toUpperCase().replace(/\s+/g, '').slice(0, 17);
}

const VEHICLE_DETAIL_KEYS = ['brand', 'series', 'model', 'modelYear', 'engineModel', 'displacement', 'gearbox', 'chassisCode', 'fuelType'];
const FUEL_LABELS = { petrol: '汽油', diesel: '柴油', hev: '油电混动', phev: '插电混动', bev: '纯电' };

function pickVehicleDetails(decoded) {
  const source = decoded || {};
  const details = {};
  VEHICLE_DETAIL_KEYS.forEach((key) => {
    const value = String(source[key] || '').trim();
    if (value && value !== 'unknown') details[key] = value;
  });
  return details;
}

function buildVehicleSpecText(details) {
  const source = details || {};
  const parts = [];
  if (source.displacement) parts.push(`排量 ${source.displacement}`);
  if (source.gearbox) parts.push(`变速箱 ${source.gearbox}`);
  if (source.engineModel) parts.push(`发动机 ${source.engineModel}`);
  if (source.chassisCode) parts.push(`底盘 ${source.chassisCode}`);
  if (source.fuelType && FUEL_LABELS[source.fuelType]) parts.push(FUEL_LABELS[source.fuelType]);
  return parts.join(' · ');
}

function formatPublishedDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function clonePlain(value) {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    return value;
  }
}

function buildBlocks(article) {
  return SECTIONS
    .map((section) => ({
      key: section.key,
      label: section.label,
      text: (article && article[section.key]) || ''
    }))
    .filter((section) => section.text);
}

function buildPlainText(article) {
  if (!article) return '';
  const lines = [article.title || ''];
  const meta = [article.vehicle, article.serviceName].filter(Boolean).join(' · ');
  if (meta) lines.push(meta);
  if (article.summary) lines.push('', article.summary);
  SECTIONS.forEach((section) => {
    const text = article[section.key];
    if (!text) return;
    lines.push('', `【${section.label}】`, text);
  });
  if (Array.isArray(article.faq) && article.faq.length) {
    lines.push('', '【常见问题】');
    article.faq.forEach((entry) => {
      lines.push(`问：${entry.question}`, `答：${entry.answer}`);
    });
  }
  return lines.join('\n').trim();
}

Page({
  data: {
    storeName: '',
    activeTab: 'compose',
    stats: { published: 0, views: 0, clicks: 0 },
    statsReady: false,
    history: [],
    historyLoading: false,
    historyError: false,
    maxPhotos: MAX_PHOTOS,
    limits: { intake: 4, inspection: 9, quote: 4, work: 9, warranty: 4 },
    inputModes: {
      symptom: 'text',
      inspection: 'text',
      work: 'text',
      cost: 'text',
      warranty: 'text'
    },
    photoGroups: emptyGroups(),
    photoTotal: 0,
    uploading: false,
    hasContent: false,
    vin: '',
    vinError: '',
    vinNote: '',
    vehicle: '',
    vehicleDetails: {},
    vehicleSpecText: '',
    decodedVin: '',
    decodingVehicle: false,
    recognizingVin: false,
    mileage: '',
    recognizingMileage: false,
    generating: false,
    article: null,
    diagnosis: [],
    blocks: [],
    geo: null,
    geoMissing: [],
    workOrderMeta: null,
    workOrderSaved: null,
    workOrderError: '',
    hasResult: false,
    resultTitle: '',
    resultMeta: '',
    answers: {},
    exporting: false,
    publishing: false,
    published: null,
    publishSheetOpen: false,
    publishImages: [],
    billing: null,
    billingText: '',
    chatText: '',
    maxChatText: MAX_CHAT_TEXT,
    chatImages: [],
    maxChatImages: MAX_CHAT_IMAGES,
    chatUploading: false,
    chatRecording: false,
    chatRecordSeconds: 0,
    chatRecordTimeText: '00:00',
    chatRecordButtonText: '录音转文字',
    chatTranscribing: false,
    chatAnalyzing: false
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    if (!app.globalData.bound) {
      wx.reLaunch({ url: '/pages/bind/index' });
      return;
    }
    const store = app.globalData.store || {};
    this.setData({ storeName: store.name || '' });
    this.setupChatRecorder();
    this.loadHistory();
    this.loadBilling();
  },

  onShow() {
    this._chatPageHidden = false;
    const app = getApp();
    if (app.globalData.bound) {
      const store = app.globalData.store || {};
      if (store.name && store.name !== this.data.storeName) this.setData({ storeName: store.name });
      if (this._loadedOnce) this.loadBilling();
    }
    this._loadedOnce = true;
    if (app.globalData.casePrefill) {
      const prefill = app.globalData.casePrefill;
      const notice = app.globalData.casePrefillNotice || '';
      app.globalData.casePrefill = null;
      app.globalData.casePrefillNotice = '';
      this.applyCasePrefill(prefill);
      wx.showToast({ title: notice || '已带入聊天信息', icon: 'success' });
    }
    this.syncCachedResult();
  },

  onHide() {
    this._chatPageHidden = true;
    this.stopChatRecord();
  },

  onUnload() {
    this._unloadedChat = true;
    this._chatPageHidden = true;
    this.stopChatTimer();
    if (this._chatRecorder && this.data.chatRecording) {
      try { this._chatRecorder.stop(); } catch (error) { /* ignore */ }
    }
  },

  applyCasePrefill(prefill) {
    const source = prefill || {};
    const answersInput = source.answers || {};
    const answers = Object.assign({}, this.data.answers);
    NARRATIVE_KEYS.forEach((key) => {
      if (answersInput[key] !== undefined) answers[key] = String(answersInput[key] || '');
    });
    const vehicleDetails = Object.assign({}, this.data.vehicleDetails || {}, source.vehicleDetails || {});
    const inputModes = Object.assign({}, this.data.inputModes, {
      symptom: 'text',
      inspection: 'text',
      work: 'text',
      cost: 'text',
      warranty: 'text'
    });
    const vin = normalizeVin(source.vin || '');
    const vehicle = String(source.vehicle || '').trim();
    const mileage = String(source.mileage || '').trim();
    const patch = {
      activeTab: 'compose',
      vin,
      vinError: '',
      vinNote: '',
      decodedVin: vin && vin === this.data.decodedVin ? vin : '',
      vehicle,
      vehicleDetails,
      vehicleSpecText: buildVehicleSpecText(vehicleDetails),
      mileage,
      answers,
      inputModes,
      article: null,
      diagnosis: [],
      blocks: [],
      geo: null,
      geoMissing: [],
      published: null
    };
    patch.hasContent = this.computeHasContent(patch);
    this.setData(patch);
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  setupChatRecorder() {
    if (this._chatRecorder) return;
    if (typeof wx.getRecorderManager !== 'function') return;
    const recorder = wx.getRecorderManager();
    recorder.onStart(() => {
      if (this._unloadedChat || this._chatPageHidden) return;
      this.setData({
        chatRecording: true,
        chatRecordSeconds: 0,
        chatRecordTimeText: '00:00',
        chatRecordButtonText: '录音中 00:00 · 点按结束'
      });
      this.startChatTimer();
    });
    recorder.onStop((res) => {
      this.stopChatTimer();
      if (this._unloadedChat || this._chatPageHidden) return;
      this.setData({ chatRecording: false, chatRecordButtonText: '录音转文字' });
      const filePath = res && res.tempFilePath;
      const duration = Number(res && res.duration) || 0;
      if (!filePath) return;
      if (duration && duration < 600) {
        wx.showToast({ title: '说话时间太短，请重试', icon: 'none' });
        return;
      }
      this.transcribeChat(filePath);
    });
    recorder.onError(() => {
      this.stopChatTimer();
      if (this._unloadedChat || this._chatPageHidden) return;
      this.setData({ chatRecording: false, chatTranscribing: false, chatRecordButtonText: '录音转文字' });
      wx.showToast({ title: '录音失败，请检查麦克风权限', icon: 'none', duration: 2600 });
    });
    this._chatRecorder = recorder;
  },

  startChatTimer() {
    this.stopChatTimer();
    this._chatTimer = setInterval(() => {
      const seconds = this.data.chatRecordSeconds + 1;
      const text = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
      this.setData({
        chatRecordSeconds: seconds,
        chatRecordTimeText: text,
        chatRecordButtonText: `录音中 ${text} · 点按结束`
      });
    }, 1000);
  },

  stopChatTimer() {
    if (this._chatTimer) {
      clearInterval(this._chatTimer);
      this._chatTimer = null;
    }
  },

  stopChatRecord() {
    this.stopChatTimer();
    if (this._chatRecorder && this.data.chatRecording) {
      try { this._chatRecorder.stop(); } catch (error) { /* ignore */ }
    }
    if (this.data.chatRecording) {
      this.setData({ chatRecording: false, chatRecordButtonText: '录音转文字' });
    }
  },

  appendChatText(text) {
    const extra = String(text || '').trim();
    if (!extra) return this.data.chatText || '';
    const current = String(this.data.chatText || '').trim();
    return (current ? `${current}\n${extra}` : extra).slice(0, MAX_CHAT_TEXT);
  },

  readChatClipboard() {
    if (this.data.chatAnalyzing) return;
    wx.getClipboardData({
      success: (res) => {
        const text = String((res && res.data) || '').trim();
        if (!text) {
          wx.showToast({ title: '剪贴板里没有文字', icon: 'none' });
          return;
        }
        const current = String(this.data.chatText || '').trim();
        if (current && (current === text || current.endsWith(`\n${text}`))) {
          wx.showToast({ title: '这条已粘贴，复制下一条再点', icon: 'none', duration: 2200 });
          return;
        }
        this.setData({ chatText: this.appendChatText(text) });
        wx.showToast({ title: '已粘贴，可继续复制下一条', icon: 'none', duration: 1800 });
      },
      fail: () => {
        wx.showToast({ title: '读取剪贴板失败，请长按输入框粘贴', icon: 'none', duration: 2400 });
      }
    });
  },

  onChatTextInput(event) {
    this.setData({ chatText: event.detail.value || '' });
  },

  clearChatText() {
    if (this.data.chatAnalyzing || this.data.chatRecording || this.data.chatTranscribing) return;
    this.setData({ chatText: '' });
  },

  toggleChatRecording() {
    if (this.data.chatTranscribing || this.data.chatAnalyzing) return;
    if (!this._chatRecorder) {
      wx.showToast({ title: '当前环境不支持录音', icon: 'none' });
      return;
    }
    if (this.data.chatRecording) {
      try { this._chatRecorder.stop(); } catch (error) { /* ignore */ }
      return;
    }
    try {
      this._chatRecorder.start({
        duration: 60000,
        format: 'mp3',
        sampleRate: 16000,
        numberOfChannels: 1,
        encodeBitRate: 48000
      });
    } catch (error) {
      wx.showToast({ title: '录音启动失败，请重试', icon: 'none' });
    }
  },

  async transcribeChat(filePath) {
    if (this.data.chatTranscribing) return;
    this.setData({ chatTranscribing: true });
    try {
      const result = await api.transcribeChatAudio(filePath);
      const text = String((result && result.text) || '').trim();
      if (!text) {
        wx.showToast({ title: '没有听清录音，请重试', icon: 'none' });
        return;
      }
      this.setData({ chatText: this.appendChatText(text) });
      wx.showToast({ title: '语音已转成文字', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: error.message || '语音识别失败，请直接粘贴文字', icon: 'none', duration: 2800 });
    } finally {
      this.setData({ chatTranscribing: false });
    }
  },

  applyChatFields(rawFields) {
    const fields = rawFields || {};
    const answers = Object.assign({}, this.data.answers);
    delete answers.analysis;
    delete answers.process;
    NARRATIVE_KEYS.forEach((key) => {
      const value = String(fields[key] || '').trim();
      if (value) answers[key] = value.slice(0, 1200);
    });
    const inputModes = Object.assign({}, this.data.inputModes, {
      symptom: 'text',
      inspection: 'text',
      work: 'text',
      cost: 'text',
      warranty: 'text'
    });
    const srcVin = normalizeVin(fields.vin || '');
    const vin = srcVin || this.data.vin;
    let vehicle = String(fields.vehicle || '').trim();
    if (!vehicle) {
      vehicle = [fields.brand, fields.model, fields.modelYear ? `${fields.modelYear}款` : '']
        .filter(Boolean).join(' ').trim();
    }
    const mileage = fields.mileage ? String(fields.mileage) : this.data.mileage;
    const vehicleDetails = Object.assign({}, this.data.vehicleDetails || {});
    if (fields.brand) vehicleDetails.brand = fields.brand;
    if (fields.model) vehicleDetails.model = fields.model;
    if (fields.modelYear) vehicleDetails.modelYear = fields.modelYear;
    const patch = {
      activeTab: 'compose',
      answers,
      inputModes,
      vin,
      vinError: '',
      vinNote: '',
      decodedVin: srcVin
        ? (srcVin === this.data.decodedVin ? srcVin : '')
        : this.data.decodedVin,
      vehicle: vehicle || this.data.vehicle || '',
      vehicleDetails,
      vehicleSpecText: buildVehicleSpecText(vehicleDetails),
      mileage,
      article: null,
      diagnosis: [],
      blocks: [],
      geo: null,
      geoMissing: [],
      workOrderMeta: {
        plate: String(fields.plate || '').trim(),
        brand: String(fields.brand || '').trim(),
        model: String(fields.model || '').trim(),
        modelYear: String(fields.modelYear || '').trim(),
        ownerName: String(fields.ownerName || '').trim(),
        ownerPhone: String(fields.ownerPhone || '').trim(),
        maintenanceDueAt: String(fields.maintenanceDueAt || '').trim(),
        insuranceDueAt: String(fields.insuranceDueAt || '').trim(),
        inspectionDueAt: String(fields.inspectionDueAt || '').trim()
      },
      published: null
    };
    patch.hasContent = this.computeHasContent(patch);
    this.setData(patch);
    return patch;
  },

  async analyzeChat() {
    if (this.data.chatAnalyzing || this.data.chatTranscribing || this.data.chatRecording) return;
    const text = String(this.data.chatText || '').trim();
    if (this.data.chatUploading) {
      wx.showToast({ title: '聊天截图上传中，请稍候', icon: 'none' });
      return;
    }
    const images = (this.data.chatImages || [])
      .filter((item) => item.key && !item.uploading)
      .map((item) => ({ key: item.key }));
    if (!text && !images.length) {
      wx.showToast({ title: '请先粘贴聊天文字或添加聊天截图', icon: 'none' });
      return;
    }
    this.setData({ chatAnalyzing: true });
    try {
      const result = await api.analyzeChat({ text, images });
      const fields = (result && result.fields) || {};
      const hasAny = NARRATIVE_KEYS.some((key) => String(fields[key] || '').trim())
        || fields.vin || fields.vehicle || fields.brand || fields.model || fields.mileage;
      this.applyChatFields(fields);
      if (!hasAny) {
        wx.showToast({ title: '没有识别到可填入的信息', icon: 'none' });
        return;
      }
      wx.showToast({ title: '已识别并填入', icon: 'success' });
      setTimeout(() => {
        wx.pageScrollTo({ selector: '.info-card', duration: 250, fail: () => {} });
      }, 80);
    } catch (error) {
      wx.showModal({
        title: '识别未完成',
        content: error.message || '聊天识别失败，请稍后重试',
        showCancel: false
      });
    } finally {
      this.setData({ chatAnalyzing: false });
    }
  },

  syncChatImages(images) {
    const chatUploading = images.some((item) => item.uploading);
    this.setData({
      chatImages: images,
      chatUploading,
      hasContent: this.computeHasContent({ chatImages: images })
    });
  },

  chooseChatImages() {
    if (this.data.chatAnalyzing || this.data.generating) return;
    const remainChat = MAX_CHAT_IMAGES - this.data.chatImages.length;
    const remainTotal = MAX_PHOTOS - this.data.photoTotal - this.data.chatImages.length;
    const remain = Math.min(remainChat, remainTotal);
    if (remain <= 0) {
      wx.showToast({
        title: remainTotal <= 0 ? `最多上传 ${MAX_PHOTOS} 张` : `最多添加 ${MAX_CHAT_IMAGES} 张聊天截图`,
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
          id: `chat_${Date.now()}_${index}`,
          localPath: file.tempFilePath,
          previewUrl: '',
          key: '',
          uploading: true
        }));
        if (!files.length) return;
        const images = this.data.chatImages.concat(files);
        this.syncChatImages(images);
        this.uploadChatImages(files);
      }
    });
  },

  updateChatImage(id, updater) {
    const images = this.data.chatImages.map((item) => (item.id === id ? updater(item) : item));
    this.syncChatImages(images);
  },

  async uploadChatImages(files) {
    let failed = 0;
    const uploadOne = async (file) => {
      try {
        const result = await api.uploadChatImage(file.localPath);
        this.updateChatImage(file.id, (item) => Object.assign({}, item, {
          key: result.key,
          previewUrl: result.previewUrl || result.url || '',
          uploading: false
        }));
      } catch (error) {
        failed += 1;
        this.syncChatImages(this.data.chatImages.filter((item) => item.id !== file.id));
      }
    };
    for (let i = 0; i < files.length; i += 3) {
      await Promise.all(files.slice(i, i + 3).map(uploadOne));
    }
    if (failed) wx.showToast({ title: `${failed} 张聊天截图上传失败`, icon: 'none' });
  },

  removeChatImage(event) {
    if (this.data.chatAnalyzing || this.data.generating) return;
    const id = event.currentTarget.dataset.id;
    this.syncChatImages(this.data.chatImages.filter((item) => item.id !== id));
  },

  previewChatImage(event) {
    const index = Number(event.currentTarget.dataset.index);
    const urls = this.data.chatImages.map((item) => item.localPath || item.previewUrl).filter(Boolean);
    if (!urls.length) return;
    wx.previewImage({ current: urls[index] || urls[0], urls });
  },

  async loadBilling() {
    try {
      const billing = await api.getMvpBilling();
      const info = (billing && billing.case) || {};
      let billingText = '';
      if (billing && billing.freeMode) billingText = '全部免费';
      else if (info.state === 'trial') billingText = `免费体验剩余 ${info.remaining}/${info.trialLimit} 次`;
      else if (info.state === 'active') billingText = `本月剩余 ${info.remaining}/${info.monthlyLimit} 个`;
      else billingText = info.active ? '本月额度已用完' : '免费体验已用完';
      this.setData({ billing, billingText });
    } catch (error) {
      // 计费信息失败不阻塞写案例
    }
  },

  goSubscribe() {
    wx.navigateTo({ url: '/pages/subscribe/index' });
  },

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab;
    if (!tab || tab === this.data.activeTab) return;
    this.setData({ activeTab: tab });
    wx.pageScrollTo({ scrollTop: 0, duration: 160 });
    if (tab === 'history') this.loadHistory();
  },

  async loadHistory() {
    if (this.data.historyLoading) return;
    this.setData({ historyLoading: true, historyError: false });
    try {
      const result = await api.listCases();
      const rawItems = Array.isArray(result && result.items) ? result.items : [];
      const history = rawItems.map((item) => Object.assign({}, item, {
        publishedDate: formatPublishedDate(item.publishedAt),
        viewCount: Number(item.viewCount) || 0,
        clickCount: Number(item.clickCount) || 0
      }));
      const sourceStats = (result && result.stats) || {};
      const stats = {
        published: Number(sourceStats.published) || history.length,
        views: Number(sourceStats.views) || history.reduce((sum, item) => sum + item.viewCount, 0),
        clicks: Number(sourceStats.clicks) || history.reduce((sum, item) => sum + item.clickCount, 0)
      };
      this.setData({ history, stats, statsReady: true, historyError: false });
    } catch (error) {
      this.setData({ historyError: true, statsReady: false });
    } finally {
      this.setData({ historyLoading: false });
    }
  },

  copyHistoryLink(event) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    wx.setClipboardData({
      data: url,
      success() {
        wx.showToast({ title: '案例链接已复制', icon: 'success' });
      }
    });
  },

  computeHasContent(patch) {
    const data = Object.assign({}, this.data, patch || {});
    if (((data.chatImages) || []).length) return true;
    const modes = data.inputModes || {};
    const hasActivePhoto = PHOTO_GROUPS.some((group) => (
      modes[GROUP_CARD_KEY[group.key]] === 'photo'
      && ((data.photoGroups && data.photoGroups[group.key]) || []).length > 0
    ));
    if (hasActivePhoto) return true;
    const answers = data.answers || {};
    return Object.keys(CARD_TEXT_KEYS).some((card) => (
      modes[card] === 'text'
      && CARD_TEXT_KEYS[card].some((key) => String(answers[key] || '').trim().length > 0)
    ));
  },

  switchInputMode(event) {
    if (this.data.generating || this.data.publishing) return;
    const card = event.currentTarget.dataset.key;
    const mode = event.currentTarget.dataset.mode;
    if (!card || !mode || !this.data.inputModes || this.data.inputModes[card] === mode) return;
    const inputModes = Object.assign({}, this.data.inputModes, { [card]: mode });
    this.setData({
      inputModes,
      hasContent: this.computeHasContent({ inputModes })
    });
  },

  syncGroups(groups) {
    const next = cloneGroups(groups);
    const uploading = PHOTO_GROUPS.some((group) => next[group.key].some((item) => item.uploading));
    this.setData({
      photoGroups: next,
      photoTotal: countPhotos(next),
      uploading,
      hasContent: this.computeHasContent({ photoGroups: next })
    });
  },

  choosePhotos(event) {
    if (this.data.generating || this.data.publishing) return;
    const groupKey = event.currentTarget.dataset.group;
    const group = PHOTO_GROUPS.find((item) => item.key === groupKey);
    if (!group) return;
    const current = this.data.photoGroups[groupKey] || [];
    const remainGroup = group.limit - current.length;
    const remainTotal = MAX_PHOTOS - this.data.photoTotal - this.data.chatImages.length;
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
          key: '',
          previewUrl: '',
          uploading: true
        }));
        if (!files.length) return;
        const groups = cloneGroups(this.data.photoGroups);
        groups[groupKey] = groups[groupKey].concat(files);
        this.syncGroups(groups);
        this.uploadPhotos(files);
      }
    });
  },

  updatePhoto(id, updater) {
    const groups = cloneGroups(this.data.photoGroups);
    let changed = false;
    PHOTO_GROUPS.forEach((group) => {
      groups[group.key] = groups[group.key].map((item) => {
        if (item.id !== id) return item;
        changed = true;
        return updater(item);
      });
    });
    return changed ? groups : null;
  },

  removePhotoById(id) {
    const groups = cloneGroups(this.data.photoGroups);
    PHOTO_GROUPS.forEach((group) => {
      groups[group.key] = groups[group.key].filter((item) => item.id !== id);
    });
    return groups;
  },

  async uploadPhotos(files) {
    let failed = 0;
    const uploadOne = async (file) => {
      try {
        const result = await api.uploadImage(file.localPath);
        const groups = this.updatePhoto(file.id, (item) => Object.assign({}, item, {
          key: result.key,
          previewUrl: result.previewUrl || result.url || '',
          uploading: false
        }));
        if (groups) this.syncGroups(groups);
      } catch (error) {
        failed += 1;
        this.syncGroups(this.removePhotoById(file.id));
      }
    };
    for (let i = 0; i < files.length; i += 3) {
      await Promise.all(files.slice(i, i + 3).map(uploadOne));
    }
    if (failed) wx.showToast({ title: `${failed} 张图片上传失败`, icon: 'none' });
  },

  removePhoto(event) {
    if (this.data.generating || this.data.publishing) return;
    const id = event.currentTarget.dataset.id;
    this.syncGroups(this.removePhotoById(id));
  },

  previewPhoto(event) {
    const groupKey = event.currentTarget.dataset.group;
    const index = Number(event.currentTarget.dataset.index);
    const list = this.data.photoGroups[groupKey] || [];
    const urls = list.map((item) => item.localPath || item.previewUrl).filter(Boolean);
    if (!urls.length) return;
    wx.previewImage({ current: urls[index], urls });
  },

  onVinInput(event) {
    const vin = normalizeVin(event.detail.value);
    this.setData({
      vin,
      vinError: '',
      vinNote: '',
      vehicle: '',
      vehicleDetails: {},
      vehicleSpecText: '',
      decodedVin: ''
    });
  },

  onVehicleInput(event) {
    this.setData({ vehicle: event.detail.value });
  },

  decodeVinFor(vin) {
    if (!VALID_VIN.test(vin)) return Promise.resolve();
    const seq = (this._decodeSeq || 0) + 1;
    this._decodeSeq = seq;
    const task = (async () => {
      this.setData({ decodingVehicle: true, vinNote: '' });
      try {
        const decoded = await api.decodeVin(vin);
        if (seq !== this._decodeSeq || normalizeVin(this.data.vin) !== vin) return;
        const model = decoded.model || [
          decoded.series,
          decoded.modelYear ? `${decoded.modelYear}款` : ''
        ].filter(Boolean).join(' ');
        const vehicle = [decoded.brand, model].filter(Boolean).join(' ').trim();
        if (!vehicle) {
          this.setData({ vehicle: '', decodedVin: '', vehicleDetails: {}, vehicleSpecText: '', vinNote: '未解析到车型，可直接生成' });
          return;
        }
        const details = pickVehicleDetails(decoded);
        this.setData({
          vehicle,
          decodedVin: vin,
          vehicleDetails: details,
          vehicleSpecText: buildVehicleSpecText(details),
          vinError: '',
          vinNote: ''
        });
      } catch (error) {
        if (seq === this._decodeSeq && normalizeVin(this.data.vin) === vin) {
          this.setData({ vehicle: '', decodedVin: '', vehicleDetails: {}, vehicleSpecText: '', vinNote: error.message || '车型解析失败，可直接生成' });
        }
      } finally {
        if (seq === this._decodeSeq) this.setData({ decodingVehicle: false });
      }
    })();
    this._decodePromise = task;
    task.then(() => {
      if (this._decodePromise === task) this._decodePromise = null;
    });
    return task;
  },

  onVinBlur() {
    const vin = normalizeVin(this.data.vin);
    if (!vin) return;
    if (!VALID_VIN.test(vin)) {
      this.setData({ vinError: '请输入 17 位车架号' });
      return;
    }
    if (this.data.decodedVin === vin && this.data.vehicle) return;
    this.decodeVinFor(vin);
  },

  chooseVinPhoto() {
    if (this.data.generating || this.data.recognizingVin) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: async (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ recognizingVin: true });
        try {
          const result = await api.recognizeVehicleImage(file.tempFilePath, 'vin');
          const vin = normalizeVin(result && result.vin);
          if (!vin) {
            wx.showToast({ title: '未识别到车架号，请手填', icon: 'none' });
            return;
          }
          this.setData({
            vin,
            vinError: '',
            vinNote: '',
            vehicle: '',
            vehicleDetails: {},
            vehicleSpecText: '',
            decodedVin: ''
          });
          if (VALID_VIN.test(vin)) {
            await this.decodeVinFor(vin);
          } else {
            this.setData({ vinError: '识别结果不是 17 位车架号，请核对' });
          }
        } catch (error) {
          wx.showToast({ title: error.message || '未识别到车架号，请手填', icon: 'none', duration: 2500 });
        } finally {
          this.setData({ recognizingVin: false });
        }
      }
    });
  },

  onMileageInput(event) {
    this.setData({ mileage: event.detail.value });
  },

  chooseMileagePhoto() {
    if (this.data.generating || this.data.recognizingMileage) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: async (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ recognizingMileage: true });
        try {
          const result = await api.recognizeVehicleImage(file.tempFilePath, 'odometer', ['mileage']);
          if (result && result.mileage !== undefined && result.mileage !== null && result.mileage !== '') {
            this.setData({ mileage: String(result.mileage) });
          } else {
            wx.showToast({ title: '未识别到里程，请手填', icon: 'none' });
          }
        } catch (error) {
          wx.showToast({ title: error.message || '未识别到里程，请手填', icon: 'none', duration: 2500 });
        } finally {
          this.setData({ recognizingMileage: false });
        }
      }
    });
  },

  onAnswerInput(event) {
    const key = event.currentTarget.dataset.key;
    const source = event.currentTarget.dataset.source;
    const value = event.detail.value;
    const answerKey = source === 'diagnosis' ? (DIAGNOSIS_ANSWER_KEY[key] || key) : key;
    const answers = Object.assign({}, this.data.answers, { [answerKey]: value });
    const diagnosis = this.data.diagnosis.map((item) => (
      item.key === key ? Object.assign({}, item, { value }) : item
    ));
    const geoMissing = (this.data.geoMissing || []).map((item) => (
      item.key === key ? Object.assign({}, item, { value }) : item
    ));
    const patch = { answers, diagnosis, geoMissing };
    if (source === 'diagnosis') {
      const card = ANSWER_CARD_KEY[key];
      if (card && this.data.inputModes[card] !== 'text') {
        patch.inputModes = Object.assign({}, this.data.inputModes, { [card]: 'text' });
      }
    }
    patch.hasContent = this.computeHasContent(patch);
    this.setData(patch);
  },

  currentStoreId() {
    const app = getApp();
    const store = (app && app.globalData && app.globalData.store) || {};
    return String(store.id || store.storeId || '');
  },

  syncCachedResult() {
    const app = getApp();
    const cache = app && app.globalData ? app.globalData.caseResultCache : null;
    if (!cache || !cache.draft) {
      if (this.data.hasResult) this.setData({ hasResult: false, resultTitle: '', resultMeta: '' });
      return;
    }
    const storeId = this.currentStoreId();
    if (cache.storeId && storeId && cache.storeId !== storeId) {
      app.globalData.caseResultCache = null;
      this.setData({ hasResult: false, resultTitle: '', resultMeta: '' });
      return;
    }
    const draft = cache.draft;
    const saved = draft.workOrderSaved || this.data.workOrderSaved || null;
    const metaParts = [];
    if (saved && saved.plateText) metaParts.push(saved.plateText);
    if (saved && saved.dateText) metaParts.push(saved.dateText);
    this.setData({
      hasResult: true,
      resultTitle: (draft.article && draft.article.title) || '案例与工单',
      resultMeta: metaParts.join(' · '),
      workOrderSaved: saved,
      workOrderError: draft.workOrderError || ''
    });
  },

  openCachedResult() {
    const app = getApp();
    const cache = app && app.globalData ? app.globalData.caseResultCache : null;
    if (!cache || !cache.draft) {
      this.syncCachedResult();
      return;
    }
    const draft = cache.draft;
    if (draft.workOrderSaved) {
      this.setData({ workOrderSaved: draft.workOrderSaved, workOrderError: draft.workOrderError || '' });
    }
    app.globalData.caseResultDraft = clonePlain(draft);
    wx.navigateTo({
      url: '/pages/result/index',
      fail: () => {
        app.globalData.caseResultDraft = null;
        wx.showModal({ title: '页面打开失败', content: '案例和工单仍在，请重试', showCancel: false });
      }
    });
  },

  buildGeneratePayload() {
    const vin = normalizeVin(this.data.vin);
    const inputModes = this.data.inputModes || {};
    const images = {};
    PHOTO_GROUPS.forEach((group) => {
      const card = GROUP_CARD_KEY[group.key];
      if (inputModes[card] !== 'photo') {
        images[group.key] = [];
        return;
      }
      images[group.key] = (this.data.photoGroups[group.key] || [])
        .filter((item) => item.key)
        .map((item) => ({ key: item.key }));
    });
    images.chat = (this.data.chatImages || [])
      .filter((item) => item.key)
      .map((item) => ({ key: item.key }));
    const answers = {};
    Object.keys(CARD_TEXT_KEYS).forEach((card) => {
      if (inputModes[card] !== 'text') return;
      CARD_TEXT_KEYS[card].forEach((key) => {
        const value = String(this.data.answers[key] || '').trim();
        if (value) answers[key] = value;
      });
    });
    EXTRA_ANSWER_KEYS.forEach((key) => {
      const value = String(this.data.answers[key] || '').trim();
      if (value && !answers[key]) answers[key] = value;
    });
    return {
      vin,
      vehicle: this.data.vehicle || '',
      vehicleDetails: this.data.vehicleDetails || {},
      mileage: String(this.data.mileage || '').trim(),
      images,
      answers,
      workOrder: this.buildWorkOrderPayload()
    };
  },

  buildGenerateFingerprint(payload) {
    const source = payload || {};
    const workOrder = source.workOrder || {};
    return stableStringify({
      vin: source.vin || '',
      vehicle: source.vehicle || '',
      vehicleDetails: source.vehicleDetails || {},
      mileage: source.mileage || '',
      images: source.images || {},
      answers: source.answers || {},
      workOrder: {
        plate: workOrder.plate || '',
        brand: workOrder.brand || '',
        model: workOrder.model || '',
        modelYear: workOrder.modelYear || '',
        ownerName: workOrder.ownerName || '',
        ownerPhone: workOrder.ownerPhone || '',
        maintenanceDueAt: workOrder.maintenanceDueAt || '',
        insuranceDueAt: workOrder.insuranceDueAt || '',
        inspectionDueAt: workOrder.inspectionDueAt || '',
        source: workOrder.source || ''
      }
    });
  },

  buildWorkOrderPayload() {
    const meta = this.data.workOrderMeta || {};
    const details = this.data.vehicleDetails || {};
    const saved = this.data.workOrderSaved || null;
    const hasChat = Boolean(
      String(this.data.chatText || '').trim()
      || (this.data.chatImages || []).length
      || meta.plate || meta.ownerName || meta.ownerPhone
      || meta.maintenanceDueAt || meta.insuranceDueAt || meta.inspectionDueAt
    );
    const hasPhoto = this.data.photoTotal > 0 || (this.data.chatImages || []).length > 0;
    let source = 'manual';
    if (hasChat) source = hasPhoto ? 'chat+photo' : 'chat';
    else if (hasPhoto) source = 'photo';
    return {
      orderId: saved && saved.orderId ? saved.orderId : '',
      plate: meta.plate || '',
      brand: details.brand || meta.brand || '',
      model: details.model || meta.model || '',
      modelYear: details.modelYear || meta.modelYear || '',
      ownerName: meta.ownerName || '',
      ownerPhone: meta.ownerPhone || '',
      maintenanceDueAt: meta.maintenanceDueAt || '',
      insuranceDueAt: meta.insuranceDueAt || '',
      inspectionDueAt: meta.inspectionDueAt || '',
      source
    };
  },

  openWorkOrderCustomer() {
    const saved = this.data.workOrderSaved;
    if (!saved || !saved.vehicleId) return;
    wx.navigateTo({ url: `/pages/customer-detail/index?vehicleId=${encodeURIComponent(saved.vehicleId)}` });
  },

  async generate() {
    if (this.data.generating || this.data.uploading || this.data.chatUploading || this.data.chatAnalyzing) return;
    const vin = normalizeVin(this.data.vin);
    if (vin && !VALID_VIN.test(vin)) {
      this.setData({ vinError: '请输入 17 位车架号' });
      wx.showToast({ title: '请核对车架号', icon: 'none' });
      return;
    }
    if (this._decodePromise) {
      try {
        await this._decodePromise;
      } catch (error) {
        // 车型解析失败不阻塞生成
      }
    }
    const payload = this.buildGeneratePayload();
    const { images, answers } = payload;
    if (countPhotos(this.data.photoGroups || {}) + images.chat.length > MAX_PHOTOS) {
      wx.showToast({ title: `一次最多上传 ${MAX_PHOTOS} 张照片`, icon: 'none' });
      return;
    }
    const hasNarrative = NARRATIVE_KEYS.some((key) => String(answers[key] || '').trim().length > 0)
      || EXTRA_ANSWER_KEYS.some((key) => String(answers[key] || '').trim().length > 0);
    if (!countPhotos(images) && !images.chat.length && !hasNarrative) {
      wx.showToast({ title: '请填写信息或上传照片', icon: 'none' });
      return;
    }
    const fingerprint = this.buildGenerateFingerprint(payload);
    const app = getApp();
    const cache = app && app.globalData ? app.globalData.caseResultCache : null;
    const storeId = this.currentStoreId();
    const cacheMatchesStore = cache && (!cache.storeId || !storeId || cache.storeId === storeId);
    if (cacheMatchesStore && cache.fingerprint === fingerprint && cache.draft && cache.draft.article) {
      this.openCachedResult();
      return;
    }
    this.setData({ generating: true });
    try {
      const result = await api.generateCase(payload);
      const article = result.article || {};
      article.faq = Array.isArray(article.faq) ? article.faq : [];
      const diagnosis = (result.diagnosis || []).map((item) => Object.assign({}, item, {
        value: this.data.answers[DIAGNOSIS_ANSWER_KEY[item.key] || item.key] || ''
      }));
      const geo = result.geo || null;
      const diagByKey = {};
      diagnosis.forEach((item) => { diagByKey[item.key] = item; });
      const geoMissing = geo && Array.isArray(geo.checks)
        ? geo.checks.filter((item) => !item.passed).map((item) => {
          const diag = diagByKey[item.key];
          return Object.assign({}, item, {
            editable: !!diag,
            required: !!(diag && diag.required),
            question: diag ? diag.question : '',
            value: diag ? diag.value : ''
          });
        })
        : [];
      const workOrder = result.workOrder || null;
      const workOrderSaved = workOrder
        ? {
          orderId: workOrder.orderId || '',
          vehicleId: workOrder.vehicleId || '',
          plateText: workOrder.plateText || workOrder.plate || '待登记',
          pending: !!workOrder.pending,
          created: !!workOrder.created,
          dateText: formatPublishedDate(workOrder.createdAt || new Date())
        }
        : null;
      const workOrderError = workOrderSaved ? '' : (result.workOrderError || '工单保存失败，请稍后重试');
      const photos = cloneGroups(this.data.photoGroups);
      photos.chat = (this.data.chatImages || []).slice();
      const meta = this.data.workOrderMeta || {};
      const details = this.data.vehicleDetails || {};
      const recordSource = Object.assign({}, this.data.answers || {});
      const draft = {
        orderId: workOrderSaved ? workOrderSaved.orderId : '',
        vehicleId: workOrderSaved ? workOrderSaved.vehicleId : '',
        workOrderSaved,
        workOrderError,
        article,
        diagnosis,
        geo,
        geoMissing,
        storeName: this.data.storeName || '',
        workOrder: {
          record: {
            symptom: recordSource.symptom || article.symptom || '',
            inspection: recordSource.inspection || article.inspection || '',
            repair: recordSource.repair || article.repair || '',
            result: recordSource.result || article.result || '',
            costNote: recordSource.costNote || article.costNote || '',
            warranty: recordSource.warranty || article.warranty || '',
            analysis: recordSource.analysis || '',
            process: recordSource.process || ''
          },
          vehicle: {
            plate: meta.plate || '',
            vin,
            brand: details.brand || meta.brand || '',
            model: details.model || meta.model || '',
            modelYear: details.modelYear || meta.modelYear || '',
            ownerName: meta.ownerName || '',
            ownerPhone: meta.ownerPhone || '',
            mileage: String(this.data.mileage || '')
          }
        },
        photos
      };
      if (app && app.globalData) {
        app.globalData.caseResultCache = {
          storeId: this.currentStoreId(),
          fingerprint,
          draft: clonePlain(draft)
        };
        app.globalData.caseResultDraft = clonePlain(draft);
      }
      this.setData({
        article: null,
        diagnosis: [],
        blocks: [],
        geo: null,
        geoMissing: [],
        workOrderSaved,
        workOrderError,
        published: null,
        hasResult: true,
        resultTitle: article.title || '案例与工单',
        resultMeta: [workOrderSaved && workOrderSaved.plateText, workOrderSaved && workOrderSaved.dateText].filter(Boolean).join(' · ')
      });
      wx.navigateTo({
        url: '/pages/result/index',
        fail: () => {
          wx.showModal({
            title: '页面打开失败',
            content: '案例和工单已生成，请返回重试',
            showCancel: false
          });
        }
      });
      this.loadBilling();
    } catch (error) {
      if (error && (error.statusCode === 402 || error.code === 'MVP_CASE_TRIAL_EXHAUSTED' || error.code === 'MVP_CASE_MONTHLY_LIMIT')) {
        if (error.data && error.data.billing) this.setData({ billing: error.data.billing });
        wx.showModal({
          title: error.code === 'MVP_CASE_MONTHLY_LIMIT' ? '本月额度已用完' : '免费体验已用完',
          content: error.message || '开通后继续生成案例文案',
          confirmText: '去开通',
          cancelText: '暂不',
          success: (res) => {
            if (res.confirm) wx.navigateTo({ url: '/pages/subscribe/index' });
          }
        });
        return;
      }
      wx.showModal({
        title: '生成未完成',
        content: error.message || 'AI 写文案失败，请稍后重试',
        showCancel: false
      });
    } finally {
      this.setData({ generating: false });
    }
  },

  copyArticle() {
    const text = buildPlainText(this.data.article);
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success() {
        wx.showToast({ title: '全文已复制', icon: 'success' });
      }
    });
  },

  async downloadDocx() {
    if (this.data.exporting || !this.data.article) return;
    this.setData({ exporting: true });
    try {
      const result = await api.exportDocx(this.data.article);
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

  goCompany() {
    wx.navigateTo({ url: '/pages/company/index' });
  },

  goDashboard() {
    wx.navigateTo({ url: '/pages/dashboard/index' });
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
    PUBLIC_IMAGE_GROUPS.forEach((group) => {
      const list = group.key === 'chat'
        ? (this.data.chatImages || [])
        : ((this.data.photoGroups && this.data.photoGroups[group.key]) || []);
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
    if (this.data.publishing || this.data.generating || !this.data.article) return;
    const images = this.data.publishImages
      .filter((item) => item.selected && item.key)
      .map((item) => ({ key: item.key, sectionKey: item.sectionKey }));
    this.setData({ publishing: true });
    try {
      const result = await api.publishCase(this.data.article, images);
      this.setData({ published: result, publishSheetOpen: false });
      wx.showToast({ title: result.imageCount ? `已发布 · ${result.imageCount} 张图` : '已发布到案例站', icon: 'success' });
      this.loadHistory();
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
    const blocking = this.data.diagnosis.filter((item) => item.required);
    if (blocking.length) {
      wx.showModal({
        title: '还缺必补信息',
        content: `请补充「${blocking.map((item) => item.label).join('、')}」后，再点“补全并更新文案”。`,
        showCancel: false
      });
      return;
    }
    const app = getApp();
    const missing = missingEnterpriseInfo(app.globalData.store || {});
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
  }
});
