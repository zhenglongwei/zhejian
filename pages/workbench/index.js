const api = require('../../services/api');
const { formatDate } = require('../../utils/format');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');

function statusFor(order) {
  if (order.cancelledAt) return { text: '已结束', cls: 'pill--gray' };
  if (order.deliveredAt) return { text: '已交车', cls: 'pill--success' };
  if (order.workflowStatus === 'supplement_pending' || (order.supplements || []).some((q) => q.status === 'sent')) {
    return { text: '增项待确认', cls: 'pill--warning' };
  }
  if (order.workflowStatus === 'quote_pending') return { text: '报价待确认', cls: 'pill--danger' };
  if (order.workflowStatus === 'quality_pending') return { text: '待质检', cls: 'pill--warning' };
  if (order.workflowStatus === 'rework') return { text: '返工中', cls: 'pill--danger' };
  if (order.workflowStatus === 'settlement_pending') return { text: '待结算', cls: 'pill--warning' };
  if (order.workflowStatus === 'paid') return { text: '待交车', cls: 'pill--primary' };
  if (order.workflowStatus === 'diagnosis_delivery') return { text: '待复原提车', cls: 'pill--primary' };
  if (order.workflowStatus === 'assignment_pending') return { text: '待派工', cls: 'pill--warning' };
  if (order.workflowStatus === 'ready_to_start') return { text: '待开工', cls: 'pill--primary' };
  if (order.workflowStatus === 'repairing') return { text: '施工中', cls: 'pill--primary' };
  if (order.precheckCompletedAt) return { text: '待报价', cls: 'pill--warning' };
  return { text: '预检中', cls: 'pill--primary' };
}

function descFor(order) {
  if (order.cancelledAt) return order.cancelReason || '工单已结束归档';
  if (order.deliveredAt) return '已交车归档';
  if (order.workflowStatus === 'quote_pending') return '报价已发出，等待车主确认';
  if (order.workflowStatus === 'supplement_pending') return '补充报价待车主确认，不计入原报价';
  if (order.workflowStatus === 'quality_pending') return '施工已完工，等待质检';
  if (order.workflowStatus === 'rework') return '质检返工：' + (order.reworkReason || '待处理');
  if (order.workflowStatus === 'settlement_pending') return '质检已通过，应收 ' + ((order.amounts && order.amounts.due || 0) / 100).toFixed(2) + ' 元';
  if (order.workflowStatus === 'paid') return '已收款，可办理交车';
  if (order.workflowStatus === 'diagnosis_delivery') return '诊断/拆检费已结清，请确认车辆复原后由车主提车';
  if (order.workflowStatus === 'assignment_pending') return '车主已确认，等待安排师傅';
  if (order.workflowStatus === 'ready_to_start') return (order.assignedToName || '师傅') + ' 待开始施工';
  if (order.workflowStatus === 'repairing') return '施工中，可随时发起增项确认';
  if (order.precheckCompletedAt) return '预检已完成，可生成报价';
  return '车辆资料、环车检查与隐患记录统一在预检中完成';
}

Page({
  data: {
    store: {},
    heroCount: '00',
    dateText: '',
    heroMeta: '',
    focus: null,
    todo: [],
    appointments: [],
    doneCount: 0,
    loading: true
  },

  onLoad() {
    const app = getApp();
    this.setData({ store: app.globalData.store || {} });
  },

  onShow() {
    syncTabBar(0);
    refreshPermissions(this);
    this.refresh();
  },

  refresh() {
    refreshPermissions(this);
    this.setData({ loading: true });
    Promise.all([api.listTodo(), api.listOrders('done'), api.listAppointments()]).then((result) => {
      const orders = result[0];
      const done = result[1];
      const appointmentResult = result[2];
      const appointments = (appointmentResult.appointments || appointmentResult || [])
        .filter((item) => item.status === 'booked')
        .slice(0, 3)
        .map((item) => {
          const date = new Date(item.scheduledAt);
          const pad = (n) => String(n).padStart(2, '0');
          return Object.assign({}, item, { timeText: `${pad(date.getHours())}:${pad(date.getMinutes())}` });
        });
      const focusOrder = orders.find((order) => ['quote_pending', 'supplement_pending'].includes(order.workflowStatus)) || orders[0] || null;
      const todoOrders = orders.filter((order) => !focusOrder || order.id !== focusOrder.id).slice(0, 4);

      let focus = null;
      if (focusOrder) {
        const status = statusFor(focusOrder);
        const quotePending = ['quote_pending', 'supplement_pending'].includes(focusOrder.workflowStatus);
        const canConfirmFocus = !!this.data.perm.quoteConfirm;
        focus = {
          id: focusOrder.id,
          workflowStatus: focusOrder.workflowStatus,
          plate: focusOrder.plate,
          brand: focusOrder.brand,
          model: focusOrder.model,
          mileage: focusOrder.mileage,
          statusText: status.text,
          statusClass: status.cls,
          tipText: descFor(focusOrder),
          primaryText: quotePending ? (canConfirmFocus ? '请车主确认' : '查看报价') : '处理工单'
        };
      }

      const now = new Date();
      const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const dateText = `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
      const doneToday = done.filter((order) => {
        if (!order.deliveredAt) return false;
        const d = new Date(order.deliveredAt);
        return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      }).length;
      const confirmCount = orders.filter((order) => ['quote_pending', 'supplement_pending'].includes(order.workflowStatus)).length;
      const quoteCount = orders.filter((order) => order.workflowStatus === 'quote_ready').length;
      const repairCount = orders.filter((order) => ['repairing', 'rework', 'quality_pending'].includes(order.workflowStatus)).length;

      this.setData({
        heroCount: orders.length < 10 ? '0' + orders.length : String(orders.length),
        dateText,
        heroMeta: `待确认 ${confirmCount} · 待报价 ${quoteCount} · 施工/质检 ${repairCount}`,
        focus,
        appointments,
        todo: todoOrders.map((order) => {
          const status = statusFor(order);
          return {
            id: order.id,
            plate: order.plate,
            name: `${order.brand} ${order.model}`,
            desc: descFor(order),
            statusText: status.text,
            statusClass: status.cls
          };
        }),
        doneCount: doneToday,
        loading: false
      });
    }).catch(() => this.setData({ loading: false }));
  },

  goNewOrder() {
    if (!ensurePermission(this, PERMISSIONS.ORDER_CREATE)) return;
    wx.navigateTo({ url: '/pages/order/detail/index?id=new' });
  },

  goAppointments() {
    wx.navigateTo({ url: '/pages/appointment/index' });
  },

  goOrder(event) {
    wx.navigateTo({ url: '/pages/order/detail/index?id=' + event.currentTarget.dataset.id });
  },

  goFocus() {
    if (!this.data.focus) return;
    if (['quote_pending', 'supplement_pending'].includes(this.data.focus.workflowStatus) && this.data.perm.quoteConfirm) {
      wx.navigateTo({ url: '/pages/confirm/index?id=' + this.data.focus.id + '&mode=face' });
      return;
    }
    this.goOrder({ currentTarget: { dataset: { id: this.data.focus.id } } });
  }
});
