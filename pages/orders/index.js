const api = require('../../services/api');
const { formatMoney, formatRelative, formatDate } = require('../../utils/format');
const { ORDER_TABS, STAGE_LABELS } = require('../../constants/enums');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions } = require('../../constants/permissions');
const { plateOf } = require('../../utils/intake-draft');

const PAGE_SIZE = 20;
const PAGE_MAX = 50;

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
    const warning = ['quote_pending', 'supplement_pending', 'quality_pending', 'rework', 'settlement_pending', 'assignment_pending', 'supplement_ready'].includes(order.workflowStatus);
    return { text: order.workflowLabel, cls: warning ? 'pill--warning' : 'pill--primary' };
  }
  return { text: STAGE_LABELS[order.stage] || '进行中', cls: 'pill--primary' };
}

// 卡片只保留这 11 个字段：接口本身返回摘要，但页面 data 里也不留多余字段，避免 setData 反复复制整份工单。
function cardOf(order) {
  const status = orderStatus(order);
  return {
    id: order.id,
    plate: plateOf(order),
    model: order.model,
    ownerName: order.ownerName,
    mileage: order.mileage,
    timeText: formatRelative(order.intakeAt),
    statusText: status.text,
    statusClass: status.cls,
    amountText: orderAmountText(order),
    stageLabel: STAGE_LABELS[order.stage] || order.stage,
    expectedLabel: order.deliveredAt ? '实际交车' : (order.cancelledAt ? '结束时间' : '预计交车'),
    expectedText: formatDate(order.deliveredAt || order.cancelledAt || order.expectedDeliveryAt, true) || '待定'
  };
}

Page({
  data: {
    tabs: ORDER_TABS,
    active: 'all',
    orders: [],
    loading: true,
    loadingMore: false,
    hasMore: false,
    truncated: false,
    cursor: ''
  },

  onShow() {
    syncTabBar(1);
    refreshPermissions(this);
    this.refresh();
  },

  onReachBottom() {
    this.loadMore();
  },

  refresh() {
    // 返回列表时按已载入条数重取第一屏，避免整页回跳；服务端单页上限 50。
    const limit = Math.min(PAGE_MAX, Math.max(PAGE_SIZE, this._loaded || PAGE_SIZE));
    this._loaded = 0;
    this.setData({ loading: true, loadingMore: false, cursor: '', hasMore: false });
    return this.fetchPage('', limit, true);
  },

  loadMore() {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.setData({ loadingMore: true });
    this.fetchPage(this.data.cursor, PAGE_SIZE, false);
  },

  fetchPage(cursor, limit, reset) {
    const seq = (this._seq || 0) + 1;
    this._seq = seq;
    const active = this.data.active;
    return api.listOrders(active, { cursor, limit }).then((result) => {
      if (seq !== this._seq) return;
      // 兼容旧返回（数组）与分页返回（{ items, nextCursor }）。
      const list = Array.isArray(result) ? result : (result.items || []);
      const nextCursor = Array.isArray(result) ? '' : (result.nextCursor || '');
      const cards = list.map(cardOf);
      const orders = reset ? cards : this.data.orders.concat(cards);
      this._loaded = orders.length;
      this.setData({
        orders,
        loading: false,
        loadingMore: false,
        hasMore: !!nextCursor,
        truncated: !!(result && result.truncated),
        cursor: nextCursor
      });
    }).catch(() => {
      if (seq !== this._seq) return;
      this.setData({ loading: false, loadingMore: false });
    });
  },

  onTab(event) {
    const key = event.currentTarget.dataset.key;
    if (key === this.data.active) return;
    this._loaded = 0;
    this.setData({ active: key, orders: [], cursor: '', hasMore: false }, () => this.refresh());
  },

  goOrder(event) {
    wx.navigateTo({
      url: '/pages/order/detail/index?id=' + event.currentTarget.dataset.id
    });
  }
});
