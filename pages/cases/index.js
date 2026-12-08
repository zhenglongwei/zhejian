const api = require('../../services/api');
const { CASE_TABS } = require('../../constants/enums');
const { formatMoney, formatDate } = require('../../utils/format');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

Page({
  data: {
    tabs: CASE_TABS,
    active: 'draft',
    cases: [],
    certificationStatus: 'none',
    certificationApproved: false,
    loading: true
  },

  onShow() {
    syncTabBar(2);
    refreshPermissions(this);
    this.refresh();
  },

  refresh() {
    refreshPermissions(this);
    const certificationStatus = (getApp().globalData.store && getApp().globalData.store.certificationStatus) || 'none';
    this.setData({
      loading: true,
      certificationStatus,
      certificationApproved: certificationStatus === 'approved'
    });
    api.listCases(this.data.active).then((cases) => {
      this.setData({
        cases: cases.map((item) => Object.assign({}, item, {
          priceText: formatMoney(item.price),
          publishedText: item.publishedAt ? formatDate(item.publishedAt) : '未公开',
          scoreText: item.qualityScore + ' 分',
          statusText: item.status === 'published' ? '已公开' : '草稿',
          statusClass: item.status === 'published' ? 'pill--success' : 'pill--warning'
        })),
        loading: false
      });
    }).catch(() => {
      this.setData({ loading: false });
    });
  },

  onTab(event) {
    const key = event.currentTarget.dataset.key;
    if (key === this.data.active) return;
    this.setData({ active: key }, () => this.refresh());
  },

  goCertification() {
    if (!ensurePermission(this, PERMISSIONS.EMPLOYEE_MANAGE)) return;
    wx.navigateTo({ url: '/pages/certification/index' });
  },

  publish(event) {
    if (!ensurePermission(this, PERMISSIONS.CASE_PUBLISH)) return;
    if (!this.data.certificationApproved) {
      wx.showModal({
        title: '门店尚未通过资质认证',
        content: '认证不影响内部工单和私密案例；完成营业执照与法人身份证校验后才可公开案例。',
        confirmText: '去认证',
        success: (res) => { if (res.confirm) this.goCertification(); }
      });
      return;
    }
    const id = event.currentTarget.dataset.id;
    wx.showModal({
      title: '公开前检查',
      content: 'M0 演示：正式版会先执行整车照、人物、精确时间脱敏和机审，通过后才能公开。现在仅演示流程。',
      confirmText: '继续公开',
      success: (res) => {
        if (!res.confirm) return;
        api.publishCase(id).then(() => {
          wx.showToast({ title: '已公开', icon: 'success' });
          this.refresh();
        });
      }
    });
  },

  goCase(event) {
    wx.navigateTo({
      url: '/pages/case/detail/index?id=' + event.currentTarget.dataset.id
    });
  }
});
