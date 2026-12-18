const api = require('../../services/api');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const validation = require('../../utils/form-validation');

Page({
  data: {
    hasAccess: false,
    loading: true,
    submitting: false,
    certification: null,
    statusText: '未认证',
    statusDesc: '认证仅用于案例公开，不影响接车、报价、施工和结算。',
    fields: [
      { key: 'licenseImage', kind: 'license', label: '营业执照', hint: '需清晰显示主体名称、法人和统一社会信用代码', previewUrl: '', localPath: '' },
      { key: 'idFrontImage', kind: 'idFront', label: '身份证人像面', hint: '仅用于核对法人姓名', previewUrl: '', localPath: '' },
      { key: 'idBackImage', kind: 'idBack', label: '身份证国徽面', hint: '请确保证件在有效期内', previewUrl: '', localPath: '' }
    ],
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: ''
  },

  onShow() {
    const perm = refreshPermissions(this);
    const hasAccess = perm.employeeManage;
    this.setData({ hasAccess });
    if (!hasAccess) {
      this.setData({ loading: false });
      return;
    }
    // 选图/拍照返回会触发 onShow，此时本地预览刚写入，不能重新拉后端覆盖。
    if (this._choosingImage) return;
    this.load();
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
      previewUrl: certification.images ? certification.images[field.kind] : '',
      localPath: ''
    }));
    this.setData({
      certification,
      fields,
      statusText: statusMap[status][0],
      statusDesc: statusMap[status][1]
    });
    const app = getApp();
    if (app.globalData.store && app.globalData.store.id) {
      // 同步认证结果到全局门店，老板回到“我的-门店资料”即可看到营业执照号。
      const certPatch = {
        certificationStatus: status,
        creditCode: certification.creditCode || '',
        licenseName: certification.licenseName || ''
      };
      app.setStore(Object.assign({}, app.globalData.store, certPatch));
      app.globalData.stores = (app.globalData.stores || []).map((item) => item.store.id === app.globalData.store.id
        ? Object.assign({}, item, { store: Object.assign({}, item.store, certPatch) })
        : item);
    }
  },

  chooseImage(event) {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    const index = Number(event.currentTarget.dataset.index);
    this._choosingImage = true;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      // 原图动辄 3MB+，上传慢且容易超时；证件识别 1080 宽足够，选压缩图。
      sizeType: ['compressed'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        // 选图仅暂存本地并预览，等用户点击"保存并提交认证"时再统一上传并触发 OCR 校验。
        this.setData({
          [`fields[${index}].previewUrl`]: file.tempFilePath,
          [`fields[${index}].localPath`]: file.tempFilePath
        });
        const field = this.data.fields[index];
        if (field) validation.clearFieldError(this, field.key);
      },
      complete: () => {
        // onShow 先于 complete 触发，延迟清标志确保本次 onShow 已被跳过。
        setTimeout(() => { this._choosingImage = false; }, 200);
      }
    });
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    validation.locate(this, error);
  },

  async submit() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE) || this.data.submitting) return;
    const errors = this.data.fields.filter((field) => !field.previewUrl).map((field) => ({
      key: field.key,
      label: field.label,
      message: `请上传${field.label}`,
      target: 'cert-field-' + field.key
    }));
    if (errors.length) {
      return validation.showErrors(this, errors, { title: '认证资料待补齐' });
    }
    const scope = this.sessionScope();
    this.setData({ submitting: true });
    wx.showLoading({ title: '提交中', mask: true });
    try {
      // 先把本地新选的证件并行上传；后端已有的无需重传。
      const pendingUploads = this.data.fields.filter((field) => field.localPath);
      await Promise.all(pendingUploads.map(
        (field) => api.uploadCertification(field.localPath, field.kind)
      ));
      if (!this.isCurrentScope(scope)) return;
      const payload = {};
      for (const field of this.data.fields) payload[field.key] = field.kind;
      const result = await api.submitCertification(payload);
      if (!this.isCurrentScope(scope)) return;
      this.applyCertification(result.certification);
      const app = getApp();
      app.globalData.store.certificationStatus = result.certification.status;
      wx.showToast({ title: '认证已通过', icon: 'success' });
    } catch (error) {
      if (!this.isCurrentScope(scope)) return;
      wx.showModal({ title: '认证未通过', content: error.message || '请检查资料后重试', showCancel: false });
      await this.load();
    } finally {
      wx.hideLoading();
      if (this.isCurrentScope(scope)) this.setData({ submitting: false });
    }
  }
});
