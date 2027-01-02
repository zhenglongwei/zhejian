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
    paused: false,
    runActionLoading: false,
    runId: '',
    runActive: false,
    runHasProgress: false,
    runCompleted: 0,
    runTotal: 0,
    runPercent: 0,
    runPlatforms: [],
    runStateTitle: '',
    runStateBadge: '',
    runNote: '',
    showRunCard: false,
    runProgressText: '',
    lastRunLabel: '',
    questionMeta: '',
    coreQuestionCount: 0,
    questions: [],
    metrics: EMPTY_METRICS,
    platforms: [],
    trend: [],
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
    const run = source.run || {};
    const running = status === 'running' || run.status === 'running';
    const paused = status === 'paused' || run.status === 'paused';
    const lastRunLabel = formatDateLabel(source.lastRunAt);
    const metricsSource = source.metrics || {};
    const questions = (Array.isArray(source.questions) ? source.questions : []).map((item) => ({
      ...item,
      key: item.id || item.key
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
      statusValue = run.totalCalls
        ? `${run.completedCalls || 0}/${run.totalCalls}`
        : '监测中';
    } else if (status === 'paused') {
      statusText = '已暂停';
      statusValue = run.totalCalls
        ? `${run.completedCalls || 0}/${run.totalCalls}`
        : '已暂停';
    } else if (status === 'cancelled') {
      statusText = '已取消';
      statusValue = '待重新监测';
    } else if (status === 'confirmed') {
      statusText = '待监测';
      statusValue = `${questions.length} 个问题`;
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
    const runProgressText = (running || paused) ? `${run.completedCalls || 0}/${run.totalCalls || 0}` : '';
    let questionMeta = '';
    if (this.data.generating) {
      questionMeta = '生成中';
    } else if (this.data.generateError) {
      questionMeta = '生成失败，点击重试';
    } else if (status === 'pending_confirmation' || status === 'empty') {
      questionMeta = `${questions.length} 个 · 待确认`;
    } else if (status === 'confirmed') {
      questionMeta = `${questions.length} 个 · 待监测`;
    } else if (running) {
      questionMeta = `${questions.length} 个 · 监测中${runProgressText ? ' ' + runProgressText : ''}`;
    } else if (paused) {
      questionMeta = `${questions.length} 个 · 已暂停`;
    } else if (status === 'cancelled') {
      questionMeta = `${questions.length} 个 · 已取消`;
    } else if (status === 'failed') {
      questionMeta = `${questions.length} 个 · 监测失败`;
    } else {
      questionMeta = `${questions.length} 个 · ${lastRunLabel ? lastRunLabel + ' 采样' : '待监测'}`;
    }
    const coreQuestionCount = questions.filter((item) => item.isCore === true).length;
    const sectionRange = lastRunLabel ? `${lastRunLabel} 更新` : '待首轮监测';
    const billing = source.billing || this.data.billing || null;
    const visBilling = (billing && billing.visibility) || {};
    const visibilityRemaining = Number(visBilling.remaining) || 0;
    if (status !== 'running' && status !== 'paused' && visBilling.active === false) {
      statusText = '未开通';
      statusValue = '待开通';
    }
    const runTotal = Number(run.totalCalls) || 0;
    const runCompleted = Number(run.completedCalls) || 0;
    const runPercent = runTotal
      ? Math.max(0, Math.min(100, Number(run.progressPercent) || Math.round(runCompleted / runTotal * 100)))
      : 0;
    const runPlatforms = (Array.isArray(run.platforms) ? run.platforms : []).map((item) => ({
      ...item,
      completed: Number(item.completed) || 0,
      total: Number(item.total) || 0,
      percent: Math.max(0, Math.min(100, Number(item.percent) || 0))
    }));
    const runActive = running || paused;
    const runHasProgress = ['running', 'paused', 'cancelled', 'failed'].includes(status) && runTotal > 0;
    let runStateTitle = '';
    let runStateBadge = '';
    let runNote = '';
    if (status === 'confirmed') {
      runStateTitle = '准备开始监测';
      runStateBadge = '待监测';
      runNote = `${questions.length} 个问题已确认`;
    } else if (status === 'running') {
      runStateTitle = '正在监测';
      runStateBadge = '进行中';
      runNote = runPlatforms.length ? '' : '正在等待模型回答';
    } else if (status === 'paused') {
      runStateTitle = '监测已暂停';
      runStateBadge = '已暂停';
      runNote = '可继续或取消本轮';
    } else if (status === 'cancelled') {
      runStateTitle = '本轮已取消';
      runStateBadge = '已取消';
      runNote = runTotal ? `已完成 ${runCompleted}/${runTotal} 次采样` : '';
    } else if (status === 'failed') {
      runStateTitle = '本轮监测失败';
      runStateBadge = '未完成';
      runNote = runTotal ? `已完成 ${runCompleted}/${runTotal} 次采样` : '';
    } else if (status === 'ready') {
      runStateTitle = '本轮已完成';
      runStateBadge = lastRunLabel || '已完成';
      runNote = runTotal ? `共 ${runTotal} 次采样` : '';
    }
    const showRunCard = status === 'confirmed'
      || status === 'running'
      || status === 'paused'
      || status === 'cancelled'
      || status === 'failed'
      || status === 'ready';
    const nextData = {
      loading: false,
      status,
      statusText,
      statusValue,
      sectionRange,
      statusRunning: running,
      running,
      paused,
      runProgressText,
      runId: run.id || '',
      runActive,
      runHasProgress,
      runCompleted,
      runTotal,
      runPercent,
      runPlatforms,
      runStateTitle,
      runStateBadge,
      runNote,
      showRunCard,
      lastRunLabel,
      questionMeta,
      coreQuestionCount,
      questions,
      metrics,
      platforms,
      trend,
      billing,
      visibilityActive: visBilling.active === true,
      visibilityRemaining,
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
    this.setData({ generating: true, generateError: false, statusText: '生成中', statusValue: '生成问题', questionMeta: '生成中' });
    try {
      const result = await api.generateAiVisibilityQuestions();
      this.setData({ generating: false });
      this.applyOverview(result);
    } catch (error) {
      this.setData({ generating: false, generateError: true, statusText: '生成失败', statusValue: '待重试', questionMeta: '生成失败，点击重试' });
      wx.showToast({ title: (error && error.message) || '问题生成失败，请重试', icon: 'none' });
    } finally {
      this._generating = false;
    }
  },

  goQuestions() {
    wx.navigateTo({ url: '/pages/questions/index' });
  },

  async startRun() {
    if (this.data.running || this.data.paused || this.data.statusRunning || this.data.runActionLoading) return;
    if (!this.data.visibilityActive) {
      this.goSubscribe('开通 AI 可见度后开始监测');
      return;
    }
    if (this.data.visibilityRemaining <= 0 && (this.data.status === 'ready' || this.data.status === 'confirmed')) {
      wx.showToast({ title: '本周已监测，下周一自动更新', icon: 'none' });
      return;
    }
    this.setData({ runActionLoading: true });
    try {
      await api.startAiVisibilityRun();
      wx.showToast({ title: '已开始监测', icon: 'none' });
      await this.loadOverview(false);
    } catch (error) {
      if (await this.handleBillingError(error)) return;
      wx.showToast({ title: (error && error.message) || '启动失败，请重试', icon: 'none' });
    } finally {
      this.setData({ runActionLoading: false });
    }
  },

  async pauseRun() {
    if (this.data.runActionLoading) return;
    const runId = this.data.runId;
    if (!runId) return;
    this.setData({ runActionLoading: true });
    try {
      await api.pauseAiVisibilityRun(runId);
      wx.showToast({ title: '已暂停', icon: 'none' });
      await this.loadOverview(false);
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '暂停失败，请重试', icon: 'none' });
      await this.loadOverview(false);
    } finally {
      this.setData({ runActionLoading: false });
    }
  },

  async resumeRun() {
    if (this.data.runActionLoading) return;
    const runId = this.data.runId;
    if (!runId) return;
    this.setData({ runActionLoading: true });
    try {
      await api.resumeAiVisibilityRun(runId);
      wx.showToast({ title: '已继续监测', icon: 'none' });
      await this.loadOverview(false);
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '继续失败，请重试', icon: 'none' });
      await this.loadOverview(false);
    } finally {
      this.setData({ runActionLoading: false });
    }
  },

  cancelRun() {
    if (this.data.runActionLoading) return;
    const runId = this.data.runId;
    if (!runId) return;
    wx.showModal({
      title: '取消本轮监测',
      content: '取消后本轮采样将停止',
      confirmText: '取消监测',
      cancelText: '暂不取消',
      confirmColor: '#B4533A',
      success: (res) => {
        if (res.confirm) this.doCancelRun();
      }
    });
  },

  async doCancelRun() {
    if (this.data.runActionLoading) return;
    const runId = this.data.runId;
    if (!runId) return;
    this.setData({ runActionLoading: true });
    try {
      await api.cancelAiVisibilityRun(runId);
      wx.showToast({ title: '已取消本轮监测', icon: 'none' });
      await this.loadOverview(false);
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '取消失败，请重试', icon: 'none' });
      await this.loadOverview(false);
    } finally {
      this.setData({ runActionLoading: false });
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
  }
});
