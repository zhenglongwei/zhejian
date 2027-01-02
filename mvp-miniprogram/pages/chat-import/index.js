const api = require('../../services/api');

const MAX_IMAGES = 9;
const MAX_TEXT = 12000;
const EMPTY_FIELDS = {
  plate: '', vin: '', brand: '', model: '', modelYear: '', vehicle: '',
  mileage: '', ownerName: '', ownerPhone: '',
  symptom: '', inspection: '', repair: '', result: '', costNote: '', warranty: '',
  maintenanceDueAt: '', insuranceDueAt: '', inspectionDueAt: '', summary: ''
};

function pad(value) {
  return String(value).padStart(2, '0');
}

function todayText() {
  const date = new Date();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fieldsFromResult(raw) {
  const source = raw || {};
  const fields = Object.assign({}, EMPTY_FIELDS);
  Object.keys(EMPTY_FIELDS).forEach((key) => {
    if (key === 'mileage') fields[key] = source.mileage ? String(source.mileage) : '';
    else fields[key] = source[key] === undefined || source[key] === null ? '' : String(source[key]);
  });
  return fields;
}

Page({
  data: {
    chatText: '',
    maxText: MAX_TEXT,
    images: [],
    maxImages: MAX_IMAGES,
    recording: false,
    recordSeconds: 0,
    recordTimeText: '00:00',
    transcribing: false,
    analyzing: false,
    applying: false,
    analyzed: false,
    fields: null,
    today: todayText()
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
    this.setupRecorder();
  },

  onUnload() {
    this._unloaded = true;
    this.stopRecordTimer();
    if (this._recorder && this.data.recording) {
      try { this._recorder.stop(); } catch (error) { /* ignore */ }
    }
  },

  setupRecorder() {
    if (this._recorder) return;
    if (typeof wx.getRecorderManager !== 'function') return;
    const recorder = wx.getRecorderManager();
    recorder.onStart(() => {
      this.setData({ recording: true, recordSeconds: 0, recordTimeText: '00:00' });
      this.startRecordTimer();
    });
    recorder.onStop((res) => {
      this.stopRecordTimer();
      if (this._unloaded) return;
      this.setData({ recording: false });
      const filePath = res && res.tempFilePath;
      const duration = Number(res && res.duration) || 0;
      if (!filePath) return;
      if (duration && duration < 600) {
        wx.showToast({ title: '说话时间太短，请重试', icon: 'none' });
        return;
      }
      this.transcribe(filePath);
    });
    recorder.onError(() => {
      this.stopRecordTimer();
      if (this._unloaded) return;
      this.setData({ recording: false, transcribing: false });
      wx.showToast({ title: '录音失败，请检查麦克风权限', icon: 'none', duration: 2600 });
    });
    this._recorder = recorder;
  },

  startRecordTimer() {
    this.stopRecordTimer();
    this._recordTimer = setInterval(() => {
      const seconds = this.data.recordSeconds + 1;
      this.setData({
        recordSeconds: seconds,
        recordTimeText: `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`
      });
    }, 1000);
  },

  stopRecordTimer() {
    if (this._recordTimer) {
      clearInterval(this._recordTimer);
      this._recordTimer = null;
    }
  },

  appendText(text) {
    const extra = String(text || '').trim();
    if (!extra) return '';
    const current = String(this.data.chatText || '').trim();
    return (current ? `${current}\n${extra}` : extra).slice(0, MAX_TEXT);
  },

  readClipboard() {
    wx.getClipboardData({
      success: (res) => {
        const text = String((res && res.data) || '').trim();
        if (!text) {
          wx.showToast({ title: '剪贴板里没有文字', icon: 'none' });
          return;
        }
        const next = this.appendText(text);
        this.setData({ chatText: next, analyzed: false });
        wx.showToast({ title: '已粘贴聊天文字', icon: 'success' });
      },
      fail: () => {
        wx.showToast({ title: '读取剪贴板失败，请长按输入框粘贴', icon: 'none', duration: 2400 });
      }
    });
  },

  onTextInput(event) {
    this.setData({ chatText: event.detail.value || '', analyzed: false });
  },

  clearText() {
    if (this.data.analyzing) return;
    this.setData({ chatText: '', analyzed: false });
  },

  syncImages(images) {
    this.setData({ images, analyzed: false });
  },

  chooseImages() {
    if (this.data.analyzing || this.data.applying) return;
    const remain = MAX_IMAGES - this.data.images.length;
    if (remain <= 0) {
      wx.showToast({ title: `最多添加 ${MAX_IMAGES} 张聊天截图`, icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const files = (res.tempFiles || []).slice(0, remain).map((file, index) => ({
          id: `img_${Date.now()}_${index}`,
          localPath: file.tempFilePath,
          previewUrl: '',
          key: '',
          uploading: true
        }));
        if (!files.length) return;
        const images = this.data.images.concat(files);
        this.syncImages(images);
        this.uploadImages(files);
      }
    });
  },

  updateImage(id, updater) {
    const images = this.data.images.map((item) => (item.id === id ? updater(item) : item));
    this.syncImages(images);
  },

  async uploadImages(files) {
    let failed = 0;
    const uploadOne = async (file) => {
      try {
        const result = await api.uploadChatImage(file.localPath);
        this.updateImage(file.id, (item) => Object.assign({}, item, {
          key: result.key,
          previewUrl: result.previewUrl || '',
          uploading: false
        }));
      } catch (error) {
        failed += 1;
        this.syncImages(this.data.images.filter((item) => item.id !== file.id));
      }
    };
    for (let i = 0; i < files.length; i += 3) {
      await Promise.all(files.slice(i, i + 3).map(uploadOne));
    }
    if (failed) wx.showToast({ title: `${failed} 张截图上传失败`, icon: 'none' });
  },

  removeImage(event) {
    if (this.data.analyzing || this.data.applying) return;
    const id = event.currentTarget.dataset.id;
    this.syncImages(this.data.images.filter((item) => item.id !== id));
  },

  previewImage(event) {
    const index = Number(event.currentTarget.dataset.index);
    const urls = this.data.images.map((item) => item.localPath || item.previewUrl).filter(Boolean);
    if (!urls.length) return;
    wx.previewImage({ current: urls[index] || urls[0], urls });
  },

  toggleRecording() {
    if (this.data.transcribing || this.data.analyzing || this.data.applying) return;
    if (!this._recorder) {
      wx.showToast({ title: '当前环境不支持录音', icon: 'none' });
      return;
    }
    if (this.data.recording) {
      try { this._recorder.stop(); } catch (error) { /* ignore */ }
      return;
    }
    try {
      this._recorder.start({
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

  async transcribe(filePath) {
    if (this.data.transcribing) return;
    this.setData({ transcribing: true });
    try {
      const result = await api.transcribeChatAudio(filePath);
      const text = String((result && result.text) || '').trim();
      if (!text) {
        wx.showToast({ title: '没有听清录音，请重试', icon: 'none' });
        return;
      }
      this.setData({ chatText: this.appendText(text), analyzed: false });
      wx.showToast({ title: '语音已转成文字', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: error.message || '语音识别失败，请直接粘贴文字', icon: 'none', duration: 2800 });
    } finally {
      this.setData({ transcribing: false });
    }
  },

  async analyze() {
    if (this.data.analyzing || this.data.transcribing || this.data.applying) return;
    if (this.data.images.some((item) => item.uploading)) {
      wx.showToast({ title: '聊天截图上传中，请稍候', icon: 'none' });
      return;
    }
    const text = String(this.data.chatText || '').trim();
    const images = this.data.images.filter((item) => item.key).map((item) => ({ key: item.key }));
    if (!text && !images.length) {
      wx.showToast({ title: '请粘贴聊天文字或添加聊天截图', icon: 'none' });
      return;
    }
    this.setData({ analyzing: true });
    try {
      const result = await api.analyzeChat({ text, images });
      this.setData({ fields: fieldsFromResult(result && result.fields), analyzed: true });
      setTimeout(() => {
        wx.pageScrollTo({ selector: '#result-card', duration: 250, fail: () => {} });
      }, 80);
    } catch (error) {
      wx.showModal({
        title: '识别未完成',
        content: error.message || '聊天识别失败，请稍后重试',
        showCancel: false
      });
    } finally {
      this.setData({ analyzing: false });
    }
  },

  reanalyze() {
    this.analyze();
  },

  onFieldInput(event) {
    const key = event.currentTarget.dataset.key;
    if (!key || !this.data.fields) return;
    let value = event.detail.value || '';
    if (key === 'mileage') value = value.replace(/[^0-9]/g, '').slice(0, 7);
    this.setData({ [`fields.${key}`]: value });
  },

  onDueDateChange(event) {
    const key = event.currentTarget.dataset.key;
    if (!key || !this.data.fields) return;
    this.setData({ [`fields.${key}`]: event.detail.value });
  },

  clearDueDate(event) {
    const key = event.currentTarget.dataset.key;
    if (!key) return;
    this.setData({ [`fields.${key}`]: '' });
  },

  async apply() {
    if (this.data.applying || this.data.analyzing || !this.data.fields) return;
    this.setData({ applying: true });
    try {
      const result = await api.applyChat(this.data.fields);
      const app = getApp();
      app.globalData.casePrefill = (result && result.prefill) || null;
      app.globalData.casePrefillNotice = '已生成工单并带入案例';
      wx.switchTab({ url: '/pages/index/index' });
    } catch (error) {
      wx.showModal({
        title: '生成未完成',
        content: error.message || '请补充车辆信息后重试',
        showCancel: false
      });
    } finally {
      this.setData({ applying: false });
    }
  }
});
