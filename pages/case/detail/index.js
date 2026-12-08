const api = require('../../../services/api');
const { formatMoney, formatDate } = require('../../../utils/format');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../../constants/permissions');

Page({
  data: {
    id: '',
    item: null,
    published: false,
    certificationApproved: false,
    submitting: false
  },

  onBack() {
    wx.navigateBack();
  },

  onLoad(options) {
    this.setData({ id: options.id });
    refreshPermissions(this);
    this.refresh();
  },

  onShow() {
    refreshPermissions(this);
    const status = getApp().globalData.store && getApp().globalData.store.certificationStatus;
    this.setData({ certificationApproved: status === 'approved' });
  },

  goCertification() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    wx.navigateTo({ url: '/pages/certification/index' });
  },

  refresh() {
    refreshPermissions(this);
    api.getCase(this.data.id).then((item) => {
      this.setData({
        item: Object.assign({}, item, {
          priceText: formatMoney(item.price),
          publishedText: item.publishedAt ? formatDate(item.publishedAt) : '未公开',
          scoreText: item.qualityScore + ' 分'
        }),
        published: item.status === 'published'
      });
    }).catch(() => {
      wx.showToast({ title: '案例不存在', icon: 'none' });
    });
  },

  previewEvidence(event) {
    const url = event.currentTarget.dataset.url;
    const groups = this.data.item && this.data.item.evidenceGroups || [];
    const urls = groups.reduce((result, group) => result.concat(group.photos.map((photo) => photo.previewUrl || photo.url)), []);
    if (url && urls.length) wx.previewImage({ current: url, urls });
  },

  publish() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (!this.data.certificationApproved) {
      wx.showModal({
        title: '门店尚未通过资质认证',
        content: '完成资质认证后才可公开案例；内部记录不受影响。',
        confirmText: '去认证',
        success: (res) => { if (res.confirm) this.goCertification(); }
      });
      return;
    }
    if (this.data.submitting) return;
    wx.showModal({
      title: '公开前检查',
      content: 'M0 演示：正式版会先执行整车照、人物、精确时间脱敏和机审，通过后才能公开。现在仅演示流程。',
      confirmText: '继续公开',
      success: (res) => {
        if (res.confirm) this.doPublish();
      }
    });
  },

  doPublish() {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    this.setData({ submitting: true });
    api.publishCase(this.data.id).then(() => {
      this.setData({ submitting: false });
      wx.showToast({ title: '已公开', icon: 'success' });
      this.refresh();
    }).catch(() => {
      this.setData({ submitting: false });
      wx.showToast({ title: '公开失败', icon: 'none' });
    });
  },

  goBack() {
    wx.navigateBack();
  }
});
