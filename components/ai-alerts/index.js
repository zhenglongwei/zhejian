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
    }
  },

  data: {
    loading: false,
    scanned: false,
    aiUsed: false,
    message: '',
    alerts: [],
    history: [],
    counts: { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 },
    showHistory: false
  },

  methods: {
    // 页面把正在编辑、尚未发出的报价行与交车里程传进来；不带参数时按已保存的单据状态判断。
    scan(payload) {
      if (!this.data.orderId || this.data.loading) return Promise.resolve();
      this.lastPayload = payload || {};
      this.setData({ loading: true });
      return api.scanOrderAlerts(this.data.orderId, this.lastPayload)
        .then((view) => {
          this.applyView(view);
        })
        .catch((error) => {
          this.setData({ message: (error && error.message) || '预警暂不可用，手工流程不受影响' });
        })
        .then(() => {
          this.setData({ loading: false, scanned: true });
        });
    },

    applyView(view) {
      const alerts = ((view && view.alerts) || []).map((item) => Object.assign({}, item, { noteDraft: '' }));
      this.setData({
        alerts,
        history: (view && view.history) || [],
        counts: (view && view.counts) || { total: 0, pending: 0, accepted: 0, rejected: 0, batchable: 0 },
        aiUsed: !!(view && view.aiUsed),
        message: ''
      });
    },

    requestRescan() {
      this.triggerEvent('rescan');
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
