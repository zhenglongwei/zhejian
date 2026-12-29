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
  // 新版案例状态
  generating: '生成中',
  needs_edit: '待编辑',
  ready: '可发布',
  failed: '生成失败',
  // 旧版案例状态（历史数据继续可读）
  draft: '草稿',
  needs_review: '待检测',
  reviewing: '检测中',
  review_failed: '待处理',
  published: '已公开',
  withdrawn: '已撤回'
};
const STATUS_CLASS = {
  generating: 'pill--primary',
  needs_edit: 'pill--warning',
  ready: 'pill--success',
  failed: 'pill--danger',
  review_failed: 'pill--danger',
  reviewing: 'pill--primary',
  published: 'pill--success'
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
          let nextText = published ? '只读 · 可撤回' : withdrawn ? '可修改后重新发布'
            : displayStatus === 'generating' ? '生成完会自动刷新'
              : displayStatus === 'ready' ? '确认后发布到案例库'
                : displayStatus === 'failed' ? '去重新生成'
                  : '检查标题、常见问题和图片';
          if (!perm.casePublish) nextText = published ? '公开只读' : '内部查看';
          else if (item.summarySaveRequired) nextText = '先保存并更新汇总';
          return Object.assign({}, item, {
            cover: absoluteMediaUrl(item.cover),
            priceText: formatMoney(item.price != null ? item.price : item.priceCents),
            publishedText: item.publishedAt ? formatDate(item.publishedAt) : '未公开',
            statusText: STATUS_TEXT[displayStatus] || (published ? '已公开' : '待编辑'),
            statusClass: STATUS_CLASS[displayStatus] || '',
            nextText,
            nextStrong: ['generating', 'ready', 'failed'].indexOf(displayStatus) >= 0,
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
