const api = require('../../../services/api');
const { formatDate } = require('../../../utils/format');

Page({
  data: {
    token: '',
    loading: true,
    refreshing: false,
    error: '',
    completion: null,
    checks: [],
    qualityChecks: [],
    declaredAtText: '',
    qualityCheckedAtText: '',
    issuedAtText: '',
    photos: []
  },

  onLoad(options = {}) {
    this.setData({ token: options.token || '' });
    this.load();
  },

  onBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
  },

  onRetry() {
    this.load();
  },

  onRefresh() {
    this.setData({ refreshing: true });
    this.load(true);
  },

  load(silent) {
    if (!this.data.token) {
      this.setData({ loading: false, error: '链接缺少访问凭证，请联系门店重新发送' });
      return;
    }
    if (!silent) this.setData({ loading: true, error: '' });
    api.getOwnerCompletion(this.data.token).then((completion) => {
      this.setData({
        completion,
        checks: completion.checks || [],
        qualityChecks: completion.qualityChecks || [],
        photos: completion.photos || [],
        declaredAtText: completion.declaredAt ? formatDate(new Date(completion.declaredAt).getTime(), true) : '',
        qualityCheckedAtText: completion.qualityCheckedAt ? formatDate(new Date(completion.qualityCheckedAt).getTime(), true) : '',
        issuedAtText: completion.certificate && completion.certificate.issuedAt
          ? formatDate(new Date(completion.certificate.issuedAt).getTime(), true) : '',
        loading: false,
        refreshing: false,
        error: ''
      });
    }).catch((error) => {
      this.setData({ loading: false, refreshing: false, error: error.message || '完工记录加载失败' });
    });
  },

  previewPhoto(event) {
    const current = event.currentTarget.dataset.url;
    if (!current) return;
    const urls = this.data.photos.map((photo) => photo.url).filter(Boolean);
    wx.previewImage({ current, urls });
  },

  onShareAppMessage() {
    return {
      title: `完工验收 · ${this.data.completion ? this.data.completion.plate : '辙见'}`,
      path: `/pages/owner/completion/index?token=${encodeURIComponent(this.data.token)}`
    };
  }
});
