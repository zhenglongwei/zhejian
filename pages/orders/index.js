const api = require('../../services/api');
const { formatMoney, formatRelative, formatDate } = require('../../utils/format');
const { ORDER_TABS, STAGE_LABELS } = require('../../constants/enums');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions } = require('../../constants/permissions');
const { plateOf } = require('../../utils/intake-draft');

function orderAmountText(order) {
  if (order.settlement && order.settlement.status === 'settled') {
    return formatMoney(order.settlement.paid);
  }
  if (order.mainQuote && order.mainQuote.total) return formatMoney(order.mainQuote.total);
  if (order.cancelledAt) return '未产生报价';
  return '待报价';
}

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
            plate: plateOf(order),
            stageLabel: STAGE_LABELS[order.stage] || order.stage,
            statusText: status.text,
            statusClass: status.cls,
            amountText: orderAmountText(order),
            timeText: formatRelative(order.intakeAt),
            expectedLabel: order.deliveredAt ? '实际交车' : (order.cancelledAt ? '结束时间' : '预计交车'),
            expectedText: formatDate(order.deliveredAt || order.cancelledAt || order.expectedDeliveryAt, true) || '待定'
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
