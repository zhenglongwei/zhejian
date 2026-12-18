const api = require('../../services/api');
const { CASE_TABS } = require('../../constants/enums');
const { formatMoney, formatDate } = require('../../utils/format');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

function absoluteMediaUrl(url) {
  const value = url == null ? '' : String(url);
  if (!value || /^(?:https?:|wxfile:|cloud:|data:|blob:|storage:)/i.test(value)) return value;
  try {
    const app = getApp();
    const apiBase = app && app.globalData && app.globalData.apiBase || '';
    const origin = String(apiBase).match(/^https?:\/\/[^/]+/i);
    if (origin && value.startsWith('/')) return origin[0] + value;
    if (origin && /^api\/v1\//i.test(value)) return origin[0] + '/' + value;
  } catch (error) {
    return value;
  }
  return value;
}

const STATUS_TEXT = {
  draft: '草稿',
  needs_review: '待检测',
  reviewing: '检测中',
  review_failed: '待处理',
  ready: '可预览',
  published: '已公开',
  withdrawn: '已撤回'
};

Page({
  data: {
    tabs: CASE_TABS.concat([{ key: 'withdrawn', label: '已撤回' }]),
    active: 'draft',
    cases: [],
    certificationStatus: 'none',
    certificationApproved: false,
    loading: true,
    loadError: ''
  },

  onShow() {
    syncTabBar(2);
    refreshPermissions(this);
    this.refresh();
  },

  refresh() {
    const perm = refreshPermissions(this);
    const certificationStatus = (getApp().globalData.store && getApp().globalData.store.certificationStatus) || 'none';
    this.setData({
      loading: true,
      loadError: '',
      perm,
      certificationStatus,
      certificationApproved: certificationStatus === 'approved'
    });
    const active = this.data.active;
    api.listCases(active === 'draft' ? 'all' : active).then((cases) => {
      let rows = Array.isArray(cases) ? cases : (cases && cases.items) || [];
      if (active === 'draft') {
        rows = rows.filter((item) => item.status !== 'published'
          && item.status !== 'withdrawn' && item.status !== 'offline');
      }
      this.setData({
        cases: rows.map((item) => {
          const displayStatus = item.displayStatus || item.status;
          const published = item.status === 'published';
          const withdrawn = item.status === 'withdrawn' || item.status === 'offline' || displayStatus === 'withdrawn';
          let nextText = published ? '只读 · 可撤回' : withdrawn ? '可修改后重新检测发布' : '继续编辑、检测与预览';
          if (!perm.casePublish) nextText = published ? '公开只读' : '内部查看';
          else if (item.summarySaveRequired) nextText = '先保存并更新汇总';
          else if (displayStatus === 'review_failed') nextText = '查看风险并处理';
          else if (displayStatus === 'ready') nextText = '预览并确认公开';
          return Object.assign({}, item, {
            cover: absoluteMediaUrl(item.cover),
            priceText: formatMoney(item.price != null ? item.price : item.priceCents),
            publishedText: item.publishedAt ? formatDate(item.publishedAt) : '未公开',
            scoreText: item.qualityScore == null ? '未评分' : item.qualityScore + ' 分',
            statusText: STATUS_TEXT[displayStatus] || (published ? '已公开' : '草稿'),
            statusClass: published || displayStatus === 'ready' ? 'pill--success'
              : displayStatus === 'review_failed' ? 'pill--danger'
                : displayStatus === 'reviewing' ? 'pill--primary' : 'pill--warning',
            nextText,
            actionText: published ? '查看 / 撤回' : '继续处理'
          });
        }),
        loading: false
      });
    }).catch((error) => {
      const reasons = error && error.data && error.data.reasons;
      const message = Array.isArray(reasons) && reasons.length ? reasons.join('；') : (error.message || '案例列表读取失败');
      this.setData({ loading: false, loadError: message });
      wx.showToast({ title: '列表未刷新', icon: 'none' });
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

  goCase(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({
      url: '/pages/case/detail/index?id=' + encodeURIComponent(id)
    });
  },

  // 兼容旧事件名：列表不再绕过预览、检测和版本确认直接发布。
  publish(event) {
    this.goCase(event);
  }
});
