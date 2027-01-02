const api = require('../../services/api');

function clonePlain(value) {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    return value;
  }
}

function countDueSoon(items) {
  const keys = ['maintenance', 'insurance', 'inspection', 'warranty'];
  let count = 0;
  (Array.isArray(items) ? items : []).forEach((item) => {
    const due = (item && item.due) || {};
    keys.forEach((key) => {
      const entry = due[key];
      if (!entry || !entry.dueDate) return;
      const days = Number(entry.daysLeft);
      if (Number.isFinite(days) && days <= 30) count += 1;
      else if (['overdue', 'due', 'upcoming', 'notified'].includes(entry.stage)) count += 1;
    });
  });
  return count;
}

function summarizeVisibility(result) {
  const source = result || {};
  const status = source.status || 'empty';
  const questions = Array.isArray(source.questions) ? source.questions : [];
  const run = source.run || {};
  const metrics = source.metrics || {};
  const billing = source.billing || {};
  const visBilling = billing.visibility || {};
  if (billing && visBilling.active === false) {
    return { value: '未开通', meta: '进入看板查看' };
  }
  if (status === 'pending_confirmation') {
    return { value: `${questions.length || 10} 题`, meta: '待确认监测问题' };
  }
  if (status === 'confirmed') {
    return { value: `${questions.length || 10} 题`, meta: '已确认 · 待开始监测' };
  }
  if (status === 'running') {
    return { value: '监测中', meta: run.totalCalls ? `进度 ${run.completedCalls || 0}/${run.totalCalls}` : '正在监测' };
  }
  if (status === 'paused') {
    return { value: '已暂停', meta: run.totalCalls ? `进度 ${run.completedCalls || 0}/${run.totalCalls}` : '监测已暂停' };
  }
  if (status === 'ready') {
    return { value: metrics.mentionRateText || '—', meta: '本周 AI 可见度' };
  }
  if (status === 'failed') {
    return { value: '监测失败', meta: '进入看板重试' };
  }
  if (status === 'cancelled') {
    return { value: '已取消', meta: '进入看板重新监测' };
  }
  if (status === 'empty') {
    return { value: '待开始', meta: '生成监测问题' };
  }
  return { value: '看板', meta: '查看 AI 可见度' };
}

Page({
  data: {
    bound: false,
    storeName: '',
    hasResult: false,
    resultTitle: '',
    resultMeta: '',
    customerCount: 0,
    dueSoonCount: 0,
    customersReady: false,
    visibilityValue: '—',
    visibilityMeta: '',
    visibilityReady: false,
    caseStats: { published: 0, views: 0, clicks: 0 },
    casesReady: false
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    this._inited = true;
    this.applySession();
    this.syncCachedResult();
    if (app.globalData.bound) this.loadHome();
  },

  onShow() {
    if (!this._inited) return;
    const app = getApp();
    if (app.globalData.bound) {
      this.applySession();
      this.loadHome();
    }
    this.syncCachedResult();
  },

  applySession() {
    const app = getApp();
    const store = app.globalData.store || {};
    const bound = !!app.globalData.bound;
    const storeName = bound ? (store.name || '我的门店') : '';
    if (bound !== this.data.bound || storeName !== this.data.storeName) {
      this.setData({ bound, storeName });
    }
  },

  async loadHome() {
    if (this._homeLoading) return;
    this._homeLoading = true;
    try {
      const [customersRes, visibilityRes, casesRes] = await Promise.all([
        api.listCustomers().catch(() => null),
        api.getAiVisibility({ autoStart: false }).catch(() => null),
        api.listCases().catch(() => null)
      ]);
      const patch = {};
      if (customersRes) {
        const items = Array.isArray(customersRes.items) ? customersRes.items : [];
        patch.customerCount = items.length;
        patch.dueSoonCount = countDueSoon(items);
        patch.customersReady = true;
      }
      if (visibilityRes) {
        const summary = summarizeVisibility(visibilityRes);
        patch.visibilityValue = summary.value;
        patch.visibilityMeta = summary.meta;
        patch.visibilityReady = true;
      }
      if (casesRes) {
        patch.caseStats = casesRes.stats || {
          published: (casesRes.items || []).length,
          views: 0,
          clicks: 0
        };
        patch.casesReady = true;
      }
      if (Object.keys(patch).length) this.setData(patch);
    } finally {
      this._homeLoading = false;
    }
  },

  currentStoreId() {
    const app = getApp();
    const store = (app && app.globalData && app.globalData.store) || {};
    return String(store.id || store.storeId || '');
  },

  syncCachedResult() {
    const app = getApp();
    const cache = app && app.globalData ? app.globalData.caseResultCache : null;
    if (!cache || !cache.draft) {
      if (this.data.hasResult) this.setData({ hasResult: false, resultTitle: '', resultMeta: '' });
      return;
    }
    const storeId = this.currentStoreId();
    if (cache.storeId && storeId && cache.storeId !== storeId) {
      app.globalData.caseResultCache = null;
      this.setData({ hasResult: false, resultTitle: '', resultMeta: '' });
      return;
    }
    const draft = cache.draft;
    const saved = draft.workOrderSaved || null;
    const metaParts = [];
    if (saved && saved.plateText) metaParts.push(saved.plateText);
    if (saved && saved.dateText) metaParts.push(saved.dateText);
    this.setData({
      hasResult: true,
      resultTitle: (draft.article && draft.article.title) || '案例与工单',
      resultMeta: metaParts.join(' · ')
    });
  },

  openCachedResult() {
    const app = getApp();
    const cache = app && app.globalData ? app.globalData.caseResultCache : null;
    if (!cache || !cache.draft) {
      this.syncCachedResult();
      return;
    }
    const draft = cache.draft;
    app.globalData.caseResultDraft = clonePlain(draft);
    wx.navigateTo({
      url: '/pages/result/index',
      fail: () => {
        app.globalData.caseResultDraft = null;
        wx.showModal({ title: '页面打开失败', content: '案例和工单仍在，请重试', showCancel: false });
      }
    });
  },

  openBind(redirect) {
    const target = redirect === 'case' ? 'case' : 'home';
    wx.navigateTo({ url: `/pages/bind/index?redirect=${target}` });
  },

  goBind() {
    this.openBind('home');
  },

  goCompose() {
    if (!this.data.bound) {
      this.openBind('case');
      return;
    }
    wx.switchTab({ url: '/pages/index/index' });
  },

  openSample() {
    wx.navigateTo({ url: '/pages/sample/index' });
  },

  goCustomers() {
    if (!this.data.bound) {
      this.openBind('home');
      return;
    }
    wx.navigateTo({ url: '/pages/customers/index' });
  },

  goDashboard() {
    if (!this.data.bound) {
      this.openBind('home');
      return;
    }
    wx.navigateTo({ url: '/pages/dashboard/index' });
  },

  goMine() {
    wx.switchTab({ url: '/pages/mine/index' });
  }
});
