const api = require('../../services/api');
const { formatMoney, formatRelative, formatDate } = require('../../utils/format');
const { ORDER_TABS, STAGE_LABELS } = require('../../constants/enums');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions } = require('../../constants/permissions');

function orderStatus(order) {
  if (order.deliveredAt) return { text: '已交车归档', cls: 'pill--success' };
  if (order.cancelledAt) return { text: order.workflowLabel || '已结束', cls: 'pill--gray' };
  if (order.workflowLabel) {
    const warning = ['quote_pending', 'supplement_pending', 'quality_pending', 'rework', 'settlement_pending', 'assignment_pending'].includes(order.workflowStatus);
    return { text: order.workflowLabel, cls: warning ? 'pill--warning' : 'pill--primary' };
  }
  return { text: STAGE_LABELS[order.stage] || '进行中', cls: 'pill--primary' };
}

Page({
  data: {
    tabs: ORDER_TABS,
    active: 'all',
    orders: [],
    loading: true
  },

  onShow() {
    syncTabBar(1);
    refreshPermissions(this);
    this.refresh();
  },

  refresh() {
    refreshPermissions(this);
    this.setData({ loading: true });
    api.listOrders(this.data.active).then((orders) => {
      this.setData({
        orders: orders.map((order) => {
          const status = orderStatus(order);
          return Object.assign({}, order, {
            stageLabel: STAGE_LABELS[order.stage] || order.stage,
            statusText: status.text,
            statusClass: status.cls,
            amountText: order.mainQuote && order.mainQuote.total ? formatMoney(order.mainQuote.total) : '待报价',
            timeText: formatRelative(order.intakeAt),
            expectedText: order.expectedDeliveryAt ? formatDate(order.expectedDeliveryAt, true) : '待定'
          });
        }),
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

  goOrder(event) {
    wx.navigateTo({
      url: '/pages/order/detail/index?id=' + event.currentTarget.dataset.id
    });
  }
});
