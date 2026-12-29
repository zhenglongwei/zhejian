const api = require('../../services/api');
const { can, rolesOf, PERMISSIONS } = require('../../constants/permissions');

function currentRoles() {
  try {
    const app = getApp();
    const user = app && app.globalData ? (app.globalData.user || {}) : {};
    return rolesOf(user);
  } catch (error) {
    return [];
  }
}

// AI 主动预警面板：每条预警可见、可否决、可留痕。
// 涉及价格或把握程度低的预警必须逐项过目，批量确认只对可批量的预警开放。
const NUDGE_DURATION_MS = 1600;

Component({
  properties: {
    orderId: {
      type: String,
      value: ''
    },
    readOnly: {
      type: Boolean,
      value: false
    },
    title: {
      type: String,
      value: 'AI 主动预警'
    },
    marketCheck: {
      type: Boolean,
      value: true
    },
    reviewMode: {
      type: Boolean,
      value: false
    },
    proceedText: {
      type: String,
      value: '仍要发给车主'
    }
  },

  data: {
    loading: false,
    marketLoading: false,
    marketMessage: '',
    scanned: false,
    aiUsed: false,
    message: '',
    hasError: false,
    alerts: [],
    history: [],
    counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 },
    showHistory: false,
    open: false,
    nudge: false
  },

  lifetimes: {
    detached() {
      if (this._nudgeTimer) {
        clearTimeout(this._nudgeTimer);
        this._nudgeTimer = null;
      }
    }
  },

  methods: {
    // 页面把正在编辑、尚未发出的报价行与交车里程传进来；不带参数时按已保存的单据状态判断。
    // 默认收起，只同步右上角预警入口状态，不自动弹出遮挡表单。
    scan(payload) {
      if (!this.data.orderId || this.data.loading) return Promise.resolve();
      this.lastPayload = payload || {};
      this.setData({ loading: true, hasError: false, message: '' }, () => this.notifyState());
      return api.scanOrderAlerts(this.data.orderId, this.lastPayload)
        .then((view) => {
          this.applyView(view);
        })
        .catch((error) => {
          this.setData({
            message: (error && error.message) || '预警暂不可用，手工流程不受影响',
            hasError: true
          });
        })
        .then(() => {
          this.setData({ loading: false, scanned: true }, () => {
            this.maybeNudge();
            this.notifyState();
          });
        });
    },

    applyView(view) {
      const alerts = ((view && view.alerts) || []).map((item) => Object.assign({}, item, { noteDraft: '' }));
      this.setData({
        alerts,
        history: (view && view.history) || [],
        counts: (view && view.counts) || { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 },
        aiUsed: !!(view && view.aiUsed),
        marketMessage: (view && view.marketMessage) || '',
        message: '',
        hasError: false
      });
    },

    // 提交报价/交车前预检发现问题：直接展开抽屉展示明细，由页面底部按钮决定继续发送还是返回修改。
    presentReview(view) {
      this.stopNudge();
      this.applyView(view);
      this.setData({ open: true, loading: false, marketLoading: false }, () => {
        this._pendingIds = (this.data.alerts || [])
          .filter((item) => item.status === 'pending')
          .map((item) => item.judgmentId || item.title);
        this.notifyState();
      });
    },

    onReviewProceed() {
      this.triggerEvent('proceed');
    },

    notifyState() {
      const counts = this.data.counts || {};
      this.triggerEvent('alertstate', {
        pending: Number(counts.pending) || 0,
        loading: !!this.data.loading,
        hasError: !!this.data.hasError,
        nudge: !!this.data.nudge
      });
    },

    // 新出现待处理预警时只短时抖动一次；抽屉已打开或只是已处理项变化时不抖。
    maybeNudge() {
      const currentIds = (this.data.alerts || [])
        .filter((item) => item.status === 'pending')
        .map((item, index) => item.judgmentId || `${item.targetKey || ''}|${item.title || ''}|${index}`);
      const previousIds = this._pendingIds;
      this._pendingIds = currentIds;
      if (!currentIds.length || this.data.open) return;
      const hasNew = !previousIds || currentIds.some((id) => previousIds.indexOf(id) === -1);
      if (hasNew) this.startNudge();
    },

    startNudge() {
      if (this._nudgeTimer) clearTimeout(this._nudgeTimer);
      this.setData({ nudge: true }, () => this.notifyState());
      this._nudgeTimer = setTimeout(() => {
        this._nudgeTimer = null;
        this.setData({ nudge: false }, () => this.notifyState());
      }, NUDGE_DURATION_MS);
    },

    stopNudge() {
      if (this._nudgeTimer) {
        clearTimeout(this._nudgeTimer);
        this._nudgeTimer = null;
      }
      if (this.data.nudge) {
        this.setData({ nudge: false }, () => this.notifyState());
      }
    },

    openPanel() {
      this.stopNudge();
      this.setData({ open: true, nudge: false }, () => this.notifyState());
    },

    closePanel() {
      this.setData({ open: false });
    },

    noop() {},

    requestRescan() {
      this.triggerEvent('rescan');
    },

    // 由页面带回当前正在编辑的最新报价行再触发后端手动查价，不用陈旧缓存草稿里的旧报价。
    onMarketScanTap() {
      if (this.data.marketLoading || this.data.readOnly || !this.data.marketCheck) return;
      this.triggerEvent('marketscan');
    },

    scanMarket(payload) {
      if (!this.data.orderId || this.data.marketLoading) return Promise.resolve();
      this.lastPayload = payload || this.lastPayload || {};
      this.setData({ marketLoading: true, marketMessage: '' });
      return api.scanMarketPrices(this.data.orderId, this.lastPayload)
        .then((view) => {
          this.applyView(view);
          this.setData({ marketMessage: (view && view.marketMessage) || '已按同档常见区间给出参考' });
        })
        .catch((error) => {
          // 查价失败只在抽屉里说明，不把导航栏角标伪装成全局扫描错误。
          this.setData({ marketMessage: (error && error.message) || 'AI 参考均价暂不可用，不影响报价和现有预警' });
        })
        .then(() => {
          this.setData({ marketLoading: false }, () => this.notifyState());
        });
    },

    toggleHistory() {
      this.setData({ showHistory: !this.data.showHistory });
    },

    onNoteInput(event) {
      const index = Number(event.currentTarget.dataset.index);
      if (!Number.isInteger(index)) return;
      this.setData({ [`alerts[${index}].noteDraft`]: event.detail.value });
    },

    canDecide() {
      return can(currentRoles(), PERMISSIONS.AI_JUDGMENT_WRITE);
    },

    decide(event) {
      if (this.data.readOnly || this.data.loading) return;
      if (!this.canDecide()) {
        wx.showToast({ title: '当前角色无此操作权限', icon: 'none' });
        return;
      }
      const judgmentId = event.currentTarget.dataset.judgmentId;
      const action = event.currentTarget.dataset.action;
      if (!judgmentId || (action !== 'accept' && action !== 'reject')) return;
      const index = this.data.alerts.findIndex((item) => item.judgmentId === judgmentId);
      const note = index > -1 ? String(this.data.alerts[index].noteDraft || '').trim() : '';
      this.setData({ loading: true });
      api.decideAiJudgment(this.data.orderId, judgmentId, { action, note })
        .then(() => {
          wx.showToast({ title: action === 'accept' ? '已确认并留痕' : '已否决，AI 不再重试', icon: 'none' });
          this.setData({ loading: false });
          return this.scan(this.lastPayload);
        })
        .catch((error) => {
          wx.showToast({ title: (error && error.message) || '操作失败，请重试', icon: 'none' });
          this.setData({ loading: false });
        });
    },

    // 批量确认只提交可批量的预警；涉及价格或把握低的预警由后端拦截，必须逐项确认。
    decideBatch() {
      if (this.data.readOnly || this.data.loading) return;
      if (!this.canDecide()) {
        wx.showToast({ title: '当前角色无此操作权限', icon: 'none' });
        return;
      }
      const ids = this.data.alerts
        .filter((item) => item.status === 'pending' && !item.requiresIndividualReview && item.judgmentId)
        .map((item) => item.judgmentId);
      if (!ids.length) return;
      this.setData({ loading: true });
      api.decideAiJudgments(this.data.orderId, { judgmentIds: ids, action: 'accept' })
        .then(() => {
          wx.showToast({ title: `已批量确认 ${ids.length} 条预警`, icon: 'none' });
          this.setData({ loading: false });
          return this.scan(this.lastPayload);
        })
        .catch((error) => {
          wx.showToast({ title: (error && error.message) || '批量确认失败，请逐项确认', icon: 'none' });
          this.setData({ loading: false });
        });
    }
  }
});
