const api = require('../../services/api');

const EMPTY_METRICS = {
  mentionRateText: '—',
  coreMentionRateText: '—',
  citedCount: 0,
  deltaAnswered: '待首轮监测',
  deltaCore: '待首轮监测'
};

function pad2(value) {
  return value < 10 ? `0${value}` : `${value}`;
}

function formatDateLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function formatShortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function formatDateTimeLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

Page({
  data: {
    storeName: '',
    loading: true,
    status: 'empty',
    statusText: '待确认',
    statusValue: '—',
    sectionRange: '待首轮监测',
    generating: false,
    generateError: false,
    confirming: false,
    running: false,
    runProgressText: '',
    lastRunLabel: '',
    questions: [],
    metrics: EMPTY_METRICS,
    platforms: [],
    trend: [],
    skeletonRows: [1, 2, 3],
    chartLines: [1, 2, 3, 4],
    advicePlaceholders: [
      { key: 'advice_1', titleWidth: 58, bodyWidth: 84 },
      { key: 'advice_2', titleWidth: 44, bodyWidth: 72 },
      { key: 'advice_3', titleWidth: 66, bodyWidth: 90 }
    ],
    billing: null,
    visibilityActive: false,
    visibilityRemaining: 0,
    visibilityQuotaText: ''
  },

  async onLoad() {
    const app = getApp();
    try {
      await app.globalData.ready;
    } catch (error) {
      // ready 已兜底
    }
    if (!app.globalData.bound) {
      wx.reLaunch({ url: '/pages/bind/index' });
      return;
    }
    const store = app.globalData.store || {};
    this.setData({ storeName: store.name || '' });
    await this.loadOverview(true);
    this._loaded = true;
  },

  onShow() {
    const app = getApp();
    if (!app.globalData.bound || !this._loaded) return;
    this.loadOverview(false);
  },

  onHide() {
    this.clearPoll();
  },

  onUnload() {
    this.clearPoll();
  },

  clearPoll() {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  },

  schedulePoll() {
    this.clearPoll();
    if (!this.data.running) return;
    this._pollTimer = setTimeout(async () => {
      this._pollTimer = null;
      if (!this.data.running) return;
      try {
        const result = await api.getAiVisibility();
        this.applyOverview(result);
      } catch (error) {
        this.schedulePoll();
      }
    }, 3000);
  },

  applyOverview(result) {
    const source = result || {};
    const status = source.status || 'empty';
    const running = status === 'running' || !!(source.run && source.run.status === 'running');
    const lastRunLabel = formatDateLabel(source.lastRunAt);
    const metricsSource = source.metrics || {};
    const expanded = this._expanded || {};
    const questions = (Array.isArray(source.questions) ? source.questions : []).map((item) => ({
      ...item,
      key: item.id,
      expanded: expanded[item.id] === true
    }));
    const trend = (Array.isArray(source.trend) ? source.trend : []).map((item) => ({
      ...item,
      label: formatShortDate(item.finishedAt),
      height: Math.max(8, Math.round((Number(item.mentionRate) || 0) / 100 * 140))
    }));
    const platforms = (Array.isArray(source.platforms) ? source.platforms : []).map((item) => ({
      ...item,
      barWidth: Math.max(0, Math.min(100, Number(item.rate) || 0)),
      rateText: item.rateText || '—'
    }));
    const answeredCount = Number(metricsSource.answeredCount) || 0;
    const coreAnsweredCount = Number(metricsSource.coreAnsweredCount) || 0;
    const metrics = {
      mentionRateText: metricsSource.mentionRateText || '—',
      coreMentionRateText: metricsSource.coreMentionRateText || '—',
      citedCount: Number(metricsSource.citedCount) || 0,
      deltaAnswered: answeredCount ? `${Number(metricsSource.mentionCount) || 0}/${answeredCount} 次提及` : '待首轮监测',
      deltaCore: coreAnsweredCount ? `${Number(metricsSource.coreMentionCount) || 0}/${coreAnsweredCount} 次提及` : '待首轮监测'
    };
    let statusText = '待确认';
    let statusValue = '—';
    if (status === 'running') {
      statusText = '监测中';
      statusValue = source.run && source.run.totalCalls
        ? `${source.run.completedCalls || 0}/${source.run.totalCalls}`
        : '监测中';
    } else if (status === 'ready') {
      statusText = '已更新';
      statusValue = lastRunLabel || '已更新';
    } else if (status === 'failed') {
      statusText = '监测失败';
      statusValue = '待重试';
    } else if (status === 'pending_confirmation') {
      statusText = '待确认';
      statusValue = `${questions.length} 个问题`;
    } else if (this.data.generating) {
      statusText = '生成中';
      statusValue = '生成问题';
    }
    const run = source.run || {};
    const runProgressText = running ? `${run.completedCalls || 0}/${run.totalCalls || 0}` : '';
    const sectionRange = lastRunLabel ? `${lastRunLabel} 更新` : '待首轮监测';
    const billing = source.billing || this.data.billing || null;
    const visBilling = (billing && billing.visibility) || {};
    if (status !== 'running' && visBilling.active === false) {
      statusText = '未开通';
      statusValue = '待开通';
    }
    const nextData = {
      loading: false,
      status,
      statusText,
      statusValue,
      sectionRange,
      statusRunning: running,
      running,
      runProgressText,
      lastRunLabel,
      questions,
      metrics,
      platforms,
      trend,
      billing,
      visibilityActive: visBilling.active === true,
      visibilityRemaining: Number(visBilling.remaining) || 0,
      visibilityQuotaText: visBilling.quotaText || ''
    };
    this._questions = questions;
    this.setData(nextData, () => {
      if (running) this.schedulePoll();
      else this.clearPoll();
    });
  },

  async loadOverview(autoGenerate) {
    if (this._overviewLoading) return;
    this._overviewLoading = true;
    try {
      const result = await api.getAiVisibility();
      this.setData({ loading: false, generateError: false });
      this.applyOverview(result);
      if (autoGenerate && result && result.status === 'empty' && !this._generating) {
        this.generateQuestions();
      }
    } catch (error) {
      const message = (error && error.message) || '加载失败，请稍后重试';
      wx.showToast({ title: message, icon: 'none' });
    } finally {
      this._overviewLoading = false;
    }
  },

  async generateQuestions() {
    if (this._generating) return;
    this._generating = true;
    this.setData({ generating: true, generateError: false, statusText: '生成中', statusValue: '生成问题' });
    try {
      const result = await api.generateAiVisibilityQuestions();
      this.setData({ generating: false });
      this.applyOverview(result);
    } catch (error) {
      this.setData({ generating: false, generateError: true, statusText: '生成失败', statusValue: '待重试' });
      wx.showToast({ title: (error && error.message) || '问题生成失败，请重试', icon: 'none' });
    } finally {
      this._generating = false;
    }
  },

  onQuestionInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    const value = event.detail.value;
    if (!Number.isInteger(index) || index < 0 || index >= this.data.questions.length) return;
    this.setData({ [`questions[${index}].text`]: value });
  },

  toggleCore(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.questions.length) return;
    if (this.data.status === 'pending_confirmation' || this.data.status === 'empty') {
      const next = !this.data.questions[index].isCore;
      this.setData({ [`questions[${index}].isCore`]: next });
    }
  },

  removeQuestion(event) {
    const index = Number(event.currentTarget.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.questions.length) return;
    const questions = this.data.questions.slice();
    questions.splice(index, 1);
    this.setData({ questions });
  },

  addQuestion() {
    const questions = this.data.questions.slice();
    if (questions.length >= 20) {
      wx.showToast({ title: '最多 20 个问题', icon: 'none' });
      return;
    }
    questions.push({
      key: `new_${Date.now()}`,
      text: '',
      category: 'custom',
      categoryLabel: '其他',
      isCore: false
    });
    this.setData({ questions });
  },

  async confirmQuestions() {
    if (this.data.confirming) return;
    const questions = (this.data.questions || []).map((item) => ({
      text: String(item.text || '').trim(),
      category: item.category || 'service',
      isCore: item.isCore === true
    }));
    if (!questions.length) {
      wx.showToast({ title: '请至少保留一个问题', icon: 'none' });
      return;
    }
    if (questions.some((item) => !item.text || item.text.length < 4)) {
      wx.showToast({ title: '问题需填写完整', icon: 'none' });
      return;
    }
    if (questions.filter((item) => item.isCore).length < 2) {
      wx.showToast({ title: '至少保留 2 个特色问题', icon: 'none' });
      return;
    }
    this.setData({ confirming: true });
    try {
      await api.confirmAiVisibilityQuestions(questions);
      wx.showToast({ title: '已开始首轮监测', icon: 'none' });
      this.setData({ confirming: false });
      await this.loadOverview(false);
    } catch (error) {
      this.setData({ confirming: false });
      if (await this.handleBillingError(error)) return;
      wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
    }
  },

  async startRun() {
    if (this.data.running || this.data.statusRunning) return;
    if (!this.data.visibilityActive) {
      this.goSubscribe('开通 AI 可见度后开始监测');
      return;
    }
    if (this.data.visibilityRemaining <= 0 && this.data.status === 'ready') {
      wx.showToast({ title: '本周已监测，下周一自动更新', icon: 'none' });
      return;
    }
    try {
      await api.startAiVisibilityRun();
      wx.showToast({ title: '已开始监测', icon: 'none' });
      await this.loadOverview(false);
    } catch (error) {
      if (await this.handleBillingError(error)) return;
      wx.showToast({ title: (error && error.message) || '启动失败，请重试', icon: 'none' });
    }
  },

  async handleBillingError(error) {
    const code = error && error.code;
    if (code === 'MVP_VISIBILITY_WEEKLY_LIMIT') {
      wx.showToast({ title: '本周已监测，下周一自动更新', icon: 'none' });
      await this.loadOverview(false);
      return true;
    }
    if (code === 'MVP_VISIBILITY_PAY_REQUIRED' || (error && error.statusCode === 402)) {
      this.goSubscribe((error && error.message) || '开通 AI 可见度后开始监测');
      return true;
    }
    return false;
  },

  openSubscribe() {
    this.goSubscribe();
  },

  goSubscribe(tip) {
    const content = typeof tip === 'string' && tip ? tip : '100元/月，每周自动监测 1 轮';
    wx.showModal({
      title: '开通 AI 可见度',
      content,
      confirmText: '去开通',
      cancelText: '暂不',
      success: (res) => {
        if (res.confirm) wx.navigateTo({ url: '/pages/subscribe/index' });
      }
    });
  },

  toggleQuestion(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    const questions = (this.data.questions || []).map((item) => ({
      ...item,
      expanded: item.id === id ? !item.expanded : item.expanded
    }));
    this._expanded = this._expanded || {};
    const target = questions.find((item) => item.id === id);
    if (target) this._expanded[id] = !!target.expanded;
    this.setData({ questions });
  }
});
