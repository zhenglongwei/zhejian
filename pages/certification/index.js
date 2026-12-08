const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

Page({
  data: {
    hasAccess: false,
    loading: true,
    submitting: false,
    certification: null,
    statusText: '未认证',
    statusDesc: '认证仅用于案例公开，不影响接车、报价、施工和结算。',
    fields: [
      { key: 'licenseImage', kind: 'license', label: '营业执照', hint: '需清晰显示主体名称、法人和统一社会信用代码', previewUrl: '' },
      { key: 'idFrontImage', kind: 'idFront', label: '身份证人像面', hint: '仅用于核对法人姓名', previewUrl: '' },
      { key: 'idBackImage', kind: 'idBack', label: '身份证国徽面', hint: '请确保证件在有效期内', previewUrl: '' }
    ]
  },

  onShow() {
    const perm = refreshPermissions(this);
    const hasAccess = perm.employeeManage;
    this.setData({ hasAccess });
    if (hasAccess) this.load();
    else this.setData({ loading: false });
  },

  onBack() {
    wx.navigateBack();
  },

  sessionScope() {
    const app = getApp();
    return {
      storeId: app.globalData.store && app.globalData.store.id,
      employeeId: app.globalData.user && app.globalData.user.id
    };
  },

  isCurrentScope(scope) {
    const current = this.sessionScope();
    return !!scope.storeId && current.storeId === scope.storeId
      && current.employeeId === scope.employeeId;
  },

  async load() {
    const scope = this.sessionScope();
    this.setData({ loading: true });
    try {
      const result = await api.getCertification();
      if (!this.isCurrentScope(scope)) return;
      this.applyCertification(result.certification);
    } catch (error) {
      if (this.isCurrentScope(scope)) wx.showToast({ title: error.message || '认证状态加载失败', icon: 'none' });
    } finally {
      if (this.isCurrentScope(scope)) this.setData({ loading: false });
    }
  },

  applyCertification(certification) {
    const statusMap = {
      none: ['未认证', '上传三张证件后提交 OCR 校验；可稍后补充。'],
      pending: ['识别中', '正在识别证件并核对法人信息，请勿重复提交。'],
      approved: ['已通过', '资质信息一致性校验已通过；案例公开仍需通过隐私机审。'],
      rejected: ['未通过', certification.rejectReason || '请根据原因重新上传后提交。']
    };
    const status = certification.status || 'none';
    const fields = this.data.fields.map((field) => Object.assign({}, field, {
      previewUrl: certification.images ? certification.images[field.kind] : ''
    }));
    this.setData({
      certification,
      fields,
      statusText: statusMap[status][0],
      statusDesc: statusMap[status][1]
    });
    const app = getApp();
    if (app.globalData.store && app.globalData.store.id) {
      app.setStore(Object.assign({}, app.globalData.store, { certificationStatus: status }));
      app.globalData.stores = (app.globalData.stores || []).map((item) => item.store.id === app.globalData.store.id
        ? Object.assign({}, item, { store: Object.assign({}, item.store, { certificationStatus: status }) })
        : item);
    }
  },

  chooseImage(event) {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    const index = Number(event.currentTarget.dataset.index);
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (file) this.upload(index, file.tempFilePath);
      }
    });
  },

  async upload(index, filePath) {
    const scope = this.sessionScope();
    wx.showLoading({ title: '上传中', mask: true });
    try {
      const result = await api.uploadCertification(filePath, this.data.fields[index].kind);
      if (!this.isCurrentScope(scope)) return;
      this.setData({
        [`fields[${index}].previewUrl`]: result.previewUrl
      });
      // 换证件后后端会立即收回 approved 状态，页面同步刷新公开资格。
      await this.load();
    } catch (error) {
      if (this.isCurrentScope(scope)) wx.showModal({ title: '上传失败', content: error.message || '请重新选择清晰图片', showCancel: false });
    } finally {
      wx.hideLoading();
    }
  },

  async submit() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE) || this.data.submitting) return;
    const payload = {};
    for (const field of this.data.fields) {
      if (!field.previewUrl) {
        wx.showToast({ title: `请先上传${field.label}`, icon: 'none' });
        return;
      }
      payload[field.key] = field.kind;
    }
    const scope = this.sessionScope();
    this.setData({ submitting: true });
    try {
      const result = await api.submitCertification(payload);
      if (!this.isCurrentScope(scope)) return;
      this.applyCertification(result.certification);
      const app = getApp();
      app.globalData.store.certificationStatus = result.certification.status;
      wx.showToast({ title: '认证已通过', icon: 'success' });
    } catch (error) {
      if (!this.isCurrentScope(scope)) return;
      if (error.data && error.data.certificationStatus) this.load();
      wx.showModal({ title: '认证未通过', content: error.message || '请检查资料后重试', showCancel: false });
      await this.load();
    } finally {
      if (this.isCurrentScope(scope)) this.setData({ submitting: false });
    }
  }
});
