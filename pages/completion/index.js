const api = require('../../services/api');
const orderDraft = require('../../utils/order-draft');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

const CHECK_DEFS = [
  { key: 'torque', label: '扭矩复紧', hint: '按维修要求复紧，扭矩/防松标记已核对' },
  { key: 'roadTest', label: '路试', hint: '按实际路试情况填写里程与结论；未路试不能勾选' },
  { key: 'cleaning', label: '车内清洁', hint: '车内已清洁，工具和随车物品无遗留' }
];

Page({
  data: {
    orderId: '',
    order: null,
    loading: true,
    canWrite: false,
    readOnly: false,
    declared: false,
    checks: CHECK_DEFS.map((item) => ({ ...item, checked: false })),
    roadTestDistance: '',
    roadTestResult: '',
    inspector: '',
    certificateMode: '',
    certificateNo: '',
    certificateNote: '',
    certificatePhoto: null,
    uploading: false,
    submitting: false
  },

  onShow() {
    const perm = refreshPermissions(this);
    this.setData({ canWrite: perm.qualityWrite });
  },

  onLoad(options) {
    this.setData({ orderId: options.id });
    this.draft = orderDraft.create(this, {
      node: 'completion',
      keys: ['checks', 'roadTestDistance', 'roadTestResult', 'inspector', 'certificateMode', 'certificateNo', 'certificateNote', 'certificatePhoto'],
      getOrder: () => this.data.order,
      isLocked: () => this.data.readOnly
    });
    this.load();
  },

  onUnload() {
    if (this.draft) this.draft.flush();
  },

  onBack() {
    wx.navigateBack();
  },

  load() {
    api.getOrder(this.data.orderId).then((order) => {
      const inspection = order.finalInspection || {};
      const declared = !!inspection.declared;
      const savedChecks = inspection.checks || {};
      const checks = CHECK_DEFS.map((item) => ({ ...item, checked: !!savedChecks[item.key] }));
      const certIssued = inspection.certificateIssued;
      this.setData({
        order,
        declared,
        readOnly: declared || order.deliveredAt,
        checks,
        roadTestDistance: inspection.roadTestDistanceKm === null || inspection.roadTestDistanceKm === undefined
          ? '' : String(inspection.roadTestDistanceKm),
        roadTestResult: inspection.roadTestResult || '',
        inspector: inspection.inspector || order.assignedToName || '',
        certificateMode: certIssued === true ? 'yes' : (certIssued === false ? 'no' : ''),
        certificateNo: inspection.certificateNo || '',
        certificateNote: inspection.certificateNote || '',
        certificatePhoto: inspection.certificatePhotoUrl ? {
          id: '',
          url: inspection.certificatePhotoUrl,
          previewUrl: inspection.certificatePhotoUrl,
          saved: true
        } : null,
        loading: false
      }, () => {
        if (this.draft && this.draft.apply()) {
          wx.showToast({ title: '已恢复上次未保存的竣工内容', icon: 'none', duration: 2000 });
        }
      });
    }).catch((error) => {
      this.setData({ loading: false });
      wx.showToast({ title: error.message || '竣工记录加载失败', icon: 'none' });
    });
  },

  toggleCheck(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const index = Number(event.currentTarget.dataset.index);
    const key = this.data.checks[index] && this.data.checks[index].key;
    if (!key) return;
    this.setData({ [`checks[${index}].checked`]: !this.data.checks[index].checked });
    if (this.draft) this.draft.schedule();
  },

  onInput(event) {
    if (this.data.readOnly) return;
    const field = event.currentTarget.dataset.field;
    if (!['roadTestDistance', 'roadTestResult', 'inspector', 'certificateNo', 'certificateNote'].includes(field)) return;
    this.setData({ [field]: event.detail.value });
    if (this.draft) this.draft.schedule();
  },

  selectCertificateMode(event) {
    if (this.data.readOnly || !this.data.canWrite) return;
    const mode = event.currentTarget.dataset.value;
    if (!['yes', 'no'].includes(mode)) return;
    this.setData({ certificateMode: mode });
    if (this.draft) this.draft.schedule();
  },

  chooseCertificatePhoto() {
    if (this.data.readOnly || this.data.uploading || !this.data.canWrite) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (result) => {
        const file = result.tempFiles && result.tempFiles[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ uploading: true });
        api.uploadImage(file.tempFilePath, 'completion').then((uploaded) => {
          this.setData({
            certificatePhoto: {
              id: '',
              url: uploaded.url,
              previewUrl: uploaded.previewUrl || uploaded.url,
              saved: false
            }
          });
          if (this.draft) this.draft.schedule();
        }).catch((error) => wx.showToast({ title: error.message || '照片上传失败', icon: 'none' }))
          .finally(() => this.setData({ uploading: false }));
      }
    });
  },

  previewCertificatePhoto() {
    const photo = this.data.certificatePhoto;
    if (photo && (photo.previewUrl || photo.url)) {
      wx.previewImage({ current: photo.previewUrl || photo.url, urls: [photo.previewUrl || photo.url] });
    }
  },

  removeCertificatePhoto() {
    if (this.data.readOnly) return;
    this.setData({ certificatePhoto: null });
    if (this.draft) this.draft.schedule();
  },

  submit() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    if (this.data.submitting || this.data.readOnly) return;
    if (!this.data.order || this.data.order.qualityStatus !== 'passed') {
      wx.showToast({ title: '质检合格后才能填写竣工声明', icon: 'none' });
      return;
    }
    const missing = this.data.checks.find((item) => !item.checked);
    if (missing) {
      wx.showToast({ title: `请确认「${missing.label}」`, icon: 'none' });
      return;
    }
    const distance = Number(this.data.roadTestDistance);
    if (this.data.roadTestDistance === '' || !Number.isFinite(distance) || distance < 0 || distance > 1000) {
      wx.showToast({ title: '请填写真实路试里程（0–1000 公里）', icon: 'none' });
      return;
    }
    if (!this.data.roadTestResult.trim()) {
      wx.showToast({ title: '请填写路试结论', icon: 'none' });
      return;
    }
    if (!this.data.certificateMode) {
      wx.showToast({ title: '请声明合格证已签发或未签发', icon: 'none' });
      return;
    }
    if (this.data.certificateMode === 'yes' && !this.data.certificateNo.trim()) {
      wx.showToast({ title: '请填写纸质合格证证号', icon: 'none' });
      return;
    }
    if (this.data.certificateMode === 'yes' && !this.data.inspector.trim()) {
      wx.showToast({ title: '请填写质检员姓名', icon: 'none' });
      return;
    }
    if (this.data.certificateMode === 'no' && !this.data.certificateNote.trim()) {
      wx.showToast({ title: '请填写未签发的实际原因', icon: 'none' });
      return;
    }
    const photo = this.data.certificatePhoto;
    this.setData({ submitting: true });
    api.saveCompletion(this.data.orderId, {
      checks: this.data.checks.reduce((result, item) => {
        result[item.key] = item.checked;
        return result;
      }, {}),
      roadTestDistanceKm: distance,
      roadTestResult: this.data.roadTestResult.trim(),
      inspector: this.data.inspector.trim(),
      certificateIssued: this.data.certificateMode === 'yes',
      certificateNo: this.data.certificateNo.trim(),
      certificateNote: this.data.certificateNote.trim(),
      certificatePhoto: this.data.certificateMode === 'yes' && photo && photo.url ? {
        id: photo.saved ? (photo.id || '') : '',
        url: photo.url,
        caption: '竣工出厂合格证留档'
      } : null
    }).then(() => {
      if (this.draft) this.draft.clear();
      wx.showToast({ title: '竣工记录已留档', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 650);
    }).catch((error) => {
      this.setData({ submitting: false });
      wx.showToast({ title: error.message || '保存失败', icon: 'none', duration: 2600 });
    });
  },

  goSettlement() {
    wx.navigateTo({ url: '/pages/settlement/index?id=' + this.data.orderId });
  }
});
