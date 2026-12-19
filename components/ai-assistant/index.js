const api = require('../../services/api');

const MAX_PHOTOS = 9;
const FIELD_LABELS = { plate: '车牌', vin: '车架号', ownerName: '车主姓名', mileage: '里程', fuelLevel: '油量' };
const CONFIDENCE_LABELS = { high: '高', medium: '中', low: '低' };

function sourceLabel(sourceIndex) {
  return sourceIndex > 0 ? `第 ${sourceIndex} 张照片` : '店员文字';
}

// 悬浮 AI 助手：角落按钮 + 点击展开的面板。只负责取草稿与展示，填入页面由宿主页面决定。
Component({
  properties: {
    node: {
      type: String,
      value: 'precheck'
    },
    orderId: {
      type: String,
      value: ''
    },
    context: {
      type: Object,
      value: { items: [] }
    }
  },

  data: {
    open: false,
    maxPhotos: MAX_PHOTOS,
    photos: [],
    photoFull: false,
    text: '',
    loading: false,
    error: '',
    result: null,
    // 识别之后又改了照片或文字：结果已过期，按钮改为「识别新内容」。
    dirty: false,
    vehicleFields: [],
    pendingText: ''
  },

  methods: {
    open() {
      if (this.data.loading) return;
      this.setData({ open: true, error: '' });
      // 宿主页面在打开时刷新清单上下文，保证草稿对得上当前页面状态。
      this.triggerEvent('open');
    },

    close() {
      if (this.data.loading) return;
      this.setData({ open: false });
    },

    noop() {},

    choosePhotos() {
      if (this.data.loading) return;
      const remain = MAX_PHOTOS - this.data.photos.length;
      if (remain <= 0) {
        wx.showToast({ title: `一次最多 ${MAX_PHOTOS} 张，先删一张再添加`, icon: 'none' });
        return;
      }
      wx.chooseMedia({
        count: remain,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['compressed'],
        success: (res) => {
          (res.tempFiles || []).forEach((file) => this.addPhoto(file.tempFilePath));
        }
      });
    },

    addPhoto(tempFilePath) {
      const photo = {
        id: 'ap_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        localPath: tempFilePath,
        url: '',
        previewUrl: tempFilePath,
        uploading: true,
        uploadError: false
      };
      this.setPhotos(this.data.photos.concat([photo]));
      this.uploadPhoto(photo.id, tempFilePath);
    },

    setPhotos(photos) {
      this.setData({
        photos,
        photoFull: photos.length >= MAX_PHOTOS,
        dirty: this.data.result ? true : this.data.dirty
      });
    },

    uploadPhoto(id, filePath) {
      api.uploadImage(filePath, 'inspection').then((uploaded) => {
        this.patchPhoto(id, {
          url: uploaded.url,
          previewUrl: uploaded.previewUrl || filePath,
          uploading: false,
          uploadError: false
        });
      }).catch(() => {
        this.patchPhoto(id, { uploading: false, uploadError: true });
      });
    },

    patchPhoto(id, patch) {
      const index = this.data.photos.findIndex((photo) => photo.id === id);
      if (index < 0) return;
      const next = {};
      Object.keys(patch).forEach((key) => { next[`photos[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    retryPhoto(event) {
      const photo = this.data.photos[Number(event.currentTarget.dataset.index)];
      if (!photo || photo.uploading) return;
      this.patchPhoto(photo.id, { uploading: true, uploadError: false });
      this.uploadPhoto(photo.id, photo.localPath);
    },

    removePhoto(event) {
      if (this.data.loading) return;
      const photos = this.data.photos.slice();
      photos.splice(Number(event.currentTarget.dataset.index), 1);
      this.setPhotos(photos);
    },

    onTextInput(event) {
      this.setData({ text: event.detail.value, dirty: this.data.result ? true : this.data.dirty });
    },

    recognize() {
      if (this.data.loading) return;
      const photos = this.data.photos;
      if (!photos.length && !String(this.data.text || '').trim()) {
        wx.showToast({ title: '请先选择照片或输入文字', icon: 'none' });
        return;
      }
      if (photos.some((photo) => photo.uploading)) {
        wx.showToast({ title: '照片正在上传，请稍候', icon: 'none' });
        return;
      }
      const ready = photos.filter((photo) => photo.url && !photo.uploadError);
      if (photos.length && !ready.length) {
        wx.showToast({ title: '照片上传失败，请重试', icon: 'none' });
        return;
      }
      this.setData({ loading: true, error: '' });
      api.assistantRecognize(this.data.orderId, {
        node: this.data.node,
        text: this.data.text,
        images: ready.map((photo) => ({ url: photo.url })),
        context: this.data.context || { items: [] }
      }).then((result) => {
        this.applyResult(result, ready);
      }).catch((error) => {
        this.setData({ error: (error && error.message) || 'AI 暂不可用，请手工填写' });
      }).then(() => {
        this.setData({ loading: false });
      });
    },

    applyResult(result, photos) {
      const view = result || {};
      const vehicle = view.vehicle || {};
      const vehicleFields = Object.keys(FIELD_LABELS)
        .filter((key) => vehicle[key] && vehicle[key].value)
        .map((key) => ({
          key,
          label: FIELD_LABELS[key],
          value: vehicle[key].value,
          sourceLabel: sourceLabel(vehicle[key].sourceIndex),
          confidenceLabel: CONFIDENCE_LABELS[vehicle[key].confidence] || '中'
        }));
      const decoded = view.decoded || null;
      if (decoded && (decoded.brand || decoded.model)) {
        vehicleFields.push({
          key: 'model',
          label: '车型',
          value: [decoded.brand, decoded.model].filter(Boolean).join(' '),
          sourceLabel: '车架号解析',
          confidenceLabel: '高'
        });
      }
      const checked = (view.checked || []).map((item) => Object.assign({}, item, {
        sourceLabel: sourceLabel(item.sourceIndex),
        confidenceLabel: CONFIDENCE_LABELS[item.confidence] || '中',
        applied: false
      }));
      // 来源照片按识别时的顺序保留，填入页面时用于挂证据。
      this.resultPhotos = photos.map((photo) => ({ url: photo.url, previewUrl: photo.previewUrl }));
      this.setData({
        result: Object.assign({}, view, { checked }),
        vehicleFields,
        pendingText: (view.pending || []).join('、'),
        error: '',
        dirty: false
      });
    },

    applyAll() {
      const result = this.data.result;
      if (!result || !result.aiUsed) return;
      const itemNames = (result.checked || [])
        .filter((item) => !item.requiresIndividualReview)
        .map((item) => item.name);
      this.emitApply(itemNames);
      this.setData({ open: false });
    },

    // 涉及安全或把握较低的项目只能逐项填入，不参与批量确认。
    applyItem(event) {
      const index = Number(event.currentTarget.dataset.index);
      const item = ((this.data.result || {}).checked || [])[index];
      if (!item || item.applied) return;
      this.emitApply([item.name]);
      this.setData({ [`result.checked[${index}].applied`]: true });
    },

    emitApply(itemNames) {
      this.triggerEvent('apply', {
        result: this.data.result,
        itemNames,
        photos: this.resultPhotos || []
      });
    },

    discard() {
      this.triggerEvent('discard');
      this.setData({ result: null, vehicleFields: [], pendingText: '', error: '', dirty: false, open: false });
    }
  }
});
