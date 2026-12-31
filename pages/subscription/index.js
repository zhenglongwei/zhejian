const api = require('../../services/api');
const { refreshPermissions } = require('../../constants/permissions');
const {
  STATE_LABELS,
  formatDay,
  formatTime,
  formatYuan,
  subscriptionSummary
} = require('../../utils/subscription-view');

function toast(title) {
  wx.showToast({ title, icon: 'none', duration: 2600 });
}

Page({
  data: {
    loading: true,
    loadError: '',
    canManageStore: false,
    summary: {},
    subscription: {},
    stateLabel: '',
    stateTone: 'none',
    headline: '',
    subline: '',
    plans: [],
    selectedPlan: 'yearly',
    payable: false,
    orders: [],
    paying: false
  },

  onShow() {
    const perm = refreshPermissions(this) || {};
    this.setData({ canManageStore: !!perm.employeeManage });
    this.refresh();
  },

  refresh() {
    this.setData({ loading: !this.data.subscription.state, loadError: '' });
    return api.getSubscription().then((result) => {
      this.apply(result, true);
    }).catch((error) => {
      this.setData({
        loading: false,
        loadError: (error && error.message) || '加载失败'
      });
    });
  },

  apply(result, syncStore) {
    const payload = result || {};
    const subscription = payload.subscription || {};
    const summary = subscriptionSummary(subscription);
    const selected = this.data.selectedPlan;
    const plans = (payload.plans || []).map((plan) => Object.assign({}, plan, {
      amountText: formatYuan(plan.amount),
      selected: plan.key === selected
    }));
    if (!plans.some((plan) => plan.selected) && plans.length) {
      plans[plans.length - 1].selected = true;
    }
    const orders = (payload.orders || []).map((order) => Object.assign({}, order, {
      amountText: formatYuan(order.amount),
      paidAtText: formatTime(order.paidAt),
      channelText: order.channel === 'offline' ? '线下开通' : '在线开通'
    }));
    const state = subscription.state || '';
    let headline = '';
    let subline = '';
    if (state === 'trial') {
      headline = '试用剩 ' + subscription.daysLeft + ' 天';
      subline = '试用至 ' + formatDay(subscription.periodEndsAt);
    } else if (state === 'active') {
      headline = '有效期至 ' + formatDay(subscription.paidThroughAt || subscription.periodEndsAt);
      subline = '';
    } else if (state === 'grace') {
      headline = '宽限期剩 ' + subscription.daysLeft + ' 天';
      subline = '宽限期至 ' + formatDay(subscription.graceEndsAt);
    } else if (state === 'expired') {
      headline = '已到期';
      subline = '续费后恢复 AI 助手与开新单';
    }
    if (syncStore && subscription.state) {
      const app = getApp();
      if (app && app.globalData && app.globalData.store && typeof app.setStore === 'function') {
        app.setStore(Object.assign({}, app.globalData.store, { subscription }));
      }
    }
    const payable = !!payload.payable;
    this.setData({
      loading: false,
      loadError: '',
      summary,
      subscription,
      stateLabel: STATE_LABELS[state] || '',
      stateTone: state || 'none',
      headline,
      subline,
      // 在线开通未开放时不下发套餐数据，页面只读展示状态与开通记录
      plans: payable ? plans : [],
      selectedPlan: payable && plans.some((plan) => plan.selected) ? plans.find((plan) => plan.selected).key : selected,
      payable,
      orders
    });
  },

  selectPlan(event) {
    if (!this.data.payable) return;
    const key = event.currentTarget.dataset.key;
    if (!key || key === this.data.selectedPlan) return;
    this.setData({
      selectedPlan: key,
      plans: this.data.plans.map((plan) => Object.assign({}, plan, { selected: plan.key === key }))
    });
  },

  pay() {
    if (!this.data.payable || !this.data.canManageStore || this.data.paying) return;
    const plan = this.data.plans.find((item) => item.key === this.data.selectedPlan);
    if (!plan) return;
    this.setData({ paying: true });
    api.createSubscriptionOrder(plan.key).then((order) => {
      return this.requestPayment(order).then((paid) => this.syncResult(order.orderId, paid));
    }).catch((error) => {
      this.setData({ paying: false });
      toast((error && error.message) || '下单失败，请稍后重试');
      if (error && error.code === 'ONLINE_PAY_UNAVAILABLE') this.refresh();
    });
  },

  requestPayment(order) {
    const params = (order && order.payParams) || {};
    return new Promise((resolve) => {
      wx.requestPayment({
        timeStamp: String(params.timeStamp || ''),
        nonceStr: params.nonceStr || '',
        package: params.package || '',
        signType: params.signType || 'RSA',
        paySign: params.paySign || '',
        success: () => resolve(true),
        fail: () => resolve(false)
      });
    });
  },

  syncResult(orderId, paid) {
    return api.syncSubscriptionOrder(orderId).then((result) => {
      const subscription = (result && result.subscription) || {};
      if (subscription.state === 'active') {
        toast('已开通，有效期至 ' + formatDay(subscription.paidThroughAt));
      } else if (paid) {
        toast('支付结果确认中，请稍后查看');
      } else {
        toast('未完成支付');
      }
    }).catch(() => {
      if (paid) toast('支付结果确认中，请稍后查看');
    }).then(() => {
      this.setData({ paying: false });
      return this.refresh();
    });
  }
});
