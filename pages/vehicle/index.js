const api = require('../../services/api');
const { formatMoney } = require('../../utils/format');

function pad2(value) {
  return value < 10 ? '0' + value : '' + value;
}

function dateText(value) {
  if (!value) return '';
  const date = new Date(value);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

Page({
  data: {
    vehicleId: '',
    loading: true,
    error: '',
    vehicle: null,
    summary: null,
    lastVisitText: '',
    totalText: '',
    digest: '',
    orders: []
  },

  onLoad(options) {
    this.setData({ vehicleId: (options && options.vehicleId) || '' });
    this.refresh();
  },

  refresh() {
    if (!this.data.vehicleId) {
      this.setData({ loading: false, error: '缺少车辆编号' });
      return;
    }
    this.setData({ loading: true, error: '' });
    api.vehicleArchive(this.data.vehicleId).then((archive) => {
      const summary = archive.summary || { orderCount: 0, lastVisitAt: null, lastMileage: 0, totalCents: 0 };
      this.setData({
        loading: false,
        vehicle: archive.vehicle || null,
        summary,
        lastVisitText: dateText(summary.lastVisitAt),
        totalText: summary.totalCents ? formatMoney(summary.totalCents) : '',
        digest: archive.digest || '',
        orders: (archive.orders || []).map((order) => ({
          id: order.id,
          dateText: dateText(order.createdAt),
          statusText: order.status === 'delivered' ? '已交车' : '进行中',
          mileageText: order.mileage ? `${order.mileage} km` : '',
          demand: order.demand || '',
          worksText: (order.works || []).map((work) => (work.qty > 1 ? `${work.name}×${work.qty}` : work.name)).join('、'),
          abnormalText: (order.abnormalItems || []).map((item) => (item.bodyPart ? `${item.name}（${item.bodyPart}）` : item.name)).join('、'),
          aiText: order.ai && order.ai.count
            ? `${order.ai.count} 条${order.ai.lastReply ? ' · ' + order.ai.lastReply : ''}`
            : '',
          totalText: order.totalCents ? formatMoney(order.totalCents) : ''
        }))
      });
    }).catch((error) => {
      this.setData({ loading: false, error: (error && error.message) || '档案加载失败' });
    });
  },

  goOrder(event) {
    wx.navigateTo({ url: '/pages/order/detail/index?id=' + event.currentTarget.dataset.id });
  }
});
