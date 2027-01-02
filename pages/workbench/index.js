const api = require('../../services/api');
const { formatDate } = require('../../utils/format');
const { subscriptionSummary } = require('../../utils/subscription-view');
const { syncTabBar } = require('../../utils/tabbar');
const { refreshPermissions, ensurePermission, PERMISSIONS } = require('../../constants/permissions');
const { buildReportPicker } = require('../../utils/quote-report');
const { plateOf } = require('../../utils/intake-draft');
const { presentList, todayKey } = require('../../utils/reminders');

const OWNER_LINK_TIPS = {
  quote: '车主打开后可逐项同意、暂缓或不做，并由本人确认。链接 7 天内有效。',
  supplement: '车主可核对项目、原因和照片，并由本人确认。链接 7 天内有效。',
  precheck: '车主可只读查看车辆检查情况、问题理由、证据照片和未检查范围，不能在报告中确认施工。链接 30 天内有效。'
};

// 首页只渲染卡片和「下一步」按钮；报告与报价明细只在点「发车主确认」时用于配对报告版本。
// 这里只带配对需要的字段，不把整份报告摘要和报价行塞进 setData，避免首页首屏传输过大。
function reportPickerOf(report) {
  return {
    id: report.id,
    version: report.version,
    scope: report.scope || 'precheck',
    scopeLabel: report.scopeLabel || '',
    publishedAt: report.publishedAt || null
  };
}

function quotePickerOf(quote) {
  return {
    id: quote.id,
    kind: quote.kind || 'main',
    status: quote.status || '',
    precheckReportId: quote.precheckReportId || ''
  };
}

function pendingQuoteOf(order) {
  if (!order) return null;
  if (order.workflowStatus === 'supplement_pending') {
    return (order.supplements || []).find((quote) => quote.status === 'sent') || null;
  }
  return order.mainQuote && order.mainQuote.status === 'sent' ? order.mainQuote : null;
}

function statusFor(order) {
  if (order.cancelledAt) return { text: '已结束', cls: 'pill--gray' };
  if (order.deliveredAt) return { text: '已交车', cls: 'pill--success' };
  if (order.workflowStatus === 'supplement_pending' || (order.supplements || []).some((q) => q.status === 'sent')) {
    return { text: '报价单待确认', cls: 'pill--warning' };
  }
  if (order.workflowStatus === 'quote_pending') return { text: '报价待确认', cls: 'pill--danger' };
  if (order.workflowStatus === 'quality_pending') return { text: '待竣工检验', cls: 'pill--warning' };
  if (order.workflowStatus === 'rework') return { text: '返工中', cls: 'pill--danger' };
  if (order.workflowStatus === 'completion_pending') return { text: '待竣工检验', cls: 'pill--warning' };
  if (order.workflowStatus === 'settlement_pending') return { text: '待结算', cls: 'pill--warning' };
  if (order.workflowStatus === 'paid') return { text: '待交车', cls: 'pill--primary' };
  if (order.workflowStatus === 'diagnosis_delivery') return { text: '待复原提车', cls: 'pill--primary' };
  if (order.workflowStatus === 'assignment_pending') return { text: '待派工', cls: 'pill--warning' };
  if (order.workflowStatus === 'ready_to_start') return { text: '待开工', cls: 'pill--primary' };
  if (order.workflowStatus === 'repairing') return { text: '施工中', cls: 'pill--primary' };
  if (order.workflowStatus === 'supplement_ready') return { text: '待报价', cls: 'pill--warning' };
  if (order.precheckCompletedAt) return { text: '待报价', cls: 'pill--warning' };
  return { text: '预检中', cls: 'pill--primary' };
}

// 优先处理卡只留一个主按钮，直接写下一步动作，店员不用先判断点哪个。
const NEXT_ACTIONS = {
  quote_ready: '去报价',
  quote_rejected: '重新报价',
  supplement_ready: '去报价',
  quote_pending: '发车主确认',
  supplement_pending: '发报价单',
  assignment_pending: '去派工',
  ready_to_start: '开始施工',
  repairing: '施工留证',
  rework: '返工留证',
  quality_pending: '竣工检验',
  completion_pending: '竣工检验',
  settlement_pending: '结算收款',
  paid: '办理交车',
  diagnosis_delivery: '复原提车'
};

function nextActionFor(order) {
  if (!order.precheckCompletedAt) return '继续预检';
  return NEXT_ACTIONS[order.workflowStatus] || '处理工单';
}

function descFor(order) {
  if (order.cancelledAt) return order.cancelReason || '工单已结束归档';
  if (order.deliveredAt) return '已交车归档';
  if (order.workflowStatus === 'quote_pending') return '报价单已生成，待发给车主确认';
  if (order.workflowStatus === 'supplement_pending') return '报价单已生成，待发给车主确认，不计入已确认报价';
  if (order.workflowStatus === 'quality_pending') return '施工已完工，请完成竣工检验';
  if (order.workflowStatus === 'rework') return '竣工检验返工：' + (order.reworkReason || '待处理');
  if (order.workflowStatus === 'completion_pending') return '竣工检验已通过，待完善留档信息';
  if (order.workflowStatus === 'settlement_pending') return '竣工检验已完成，应收 ' + ((order.amounts && order.amounts.due || 0) / 100).toFixed(2) + ' 元';
  if (order.workflowStatus === 'paid') return '已收款，可办理交车';
  if (order.workflowStatus === 'diagnosis_delivery') return '诊断/拆检费已结清，请确认车辆复原后由车主提车';
  if (order.workflowStatus === 'assignment_pending') return '车主已确认，等待安排施工人员';
  if (order.workflowStatus === 'ready_to_start') return (order.assignedToName || '施工人员') + ' 待开始施工';
  if (order.workflowStatus === 'repairing') return '施工中，可随时发起报价';
  if (order.workflowStatus === 'supplement_ready') return '拆检已完成，请先报价给车主确认后再施工';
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
    loading: true,
    creatingOrder: false,
    subscription: null,
    subBadge: '',
    subTone: 'none',
    subState: '',
    ownerLink: null,
    ownerLinkTitle: '',
    ownerLinkTip: '',
    ownerLinkOrderId: '',
    ownerLinkQuoteId: '',
    ownerLinkCanFaceConfirm: false,
    ownerLinkSubmitting: false,
    availableReports: [],
    selectedReportIndex: 0,
    selectedReportId: '',
    selectedReportLabel: '',
    selectedReportPublishedAtText: '',
    reminderSummary: null,
    reminderPreview: [],
    reminderPopup: null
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
    Promise.all([
      api.listTodo(),
      api.getOverview(),
      api.listAppointments(),
      api.getSubscription().catch(() => null),
      (typeof api.listReminders === 'function' ? api.listReminders({ filter: 'open' }) : Promise.resolve(null)).catch(() => null)
    ]).then((result) => {
      // 待办与统计都只走摘要接口：不再拉「已交车」全量历史回来自己数。
      const todoResult = result[0];
      const orders = Array.isArray(todoResult) ? todoResult : (todoResult.items || []);
      const overview = result[1] || {};
      const subscription = (result[3] && result[3].subscription) || null;
      const summary = subscriptionSummary(subscription);
      if (subscription) {
        const app = getApp();
        if (app && app.globalData && app.globalData.store && typeof app.setStore === 'function') {
          app.setStore(Object.assign({}, app.globalData.store, { subscription }));
        }
      }
      const appointmentResult = result[2];
      const appointments = (appointmentResult.appointments || appointmentResult || [])
        .filter((item) => item.status === 'booked')
        .slice(0, 3)
        .map((item) => {
          const date = new Date(item.scheduledAt);
          const pad = (n) => String(n).padStart(2, '0');
          return Object.assign({}, item, { timeText: `${pad(date.getHours())}:${pad(date.getMinutes())}` });
        });
      const focusOrder = orders.find((order) => ['quote_pending', 'supplement_pending'].includes(order.workflowStatus))
        || orders.find((order) => order.workflowStatus === 'supplement_ready')
        || orders[0] || null;
      const todoOrders = orders.filter((order) => !focusOrder || order.id !== focusOrder.id).slice(0, 4);

      let focus = null;
      if (focusOrder) {
        const status = statusFor(focusOrder);
        const pendingQuote = pendingQuoteOf(focusOrder);
        focus = {
          id: focusOrder.id,
          workflowStatus: focusOrder.workflowStatus,
          plate: plateOf(focusOrder),
          brand: focusOrder.brand,
          model: focusOrder.model,
          mileage: focusOrder.mileage,
          statusText: status.text,
          statusClass: status.cls,
          tipText: descFor(focusOrder),
          quoteId: pendingQuote ? pendingQuote.id : '',
          precheckReports: (focusOrder.precheckReports || []).map(reportPickerOf),
          reportPublished: (focusOrder.precheckReports || []).length > 0,
          quotes: (focusOrder.quotes || []).map(quotePickerOf),
          primaryText: nextActionFor(focusOrder)
        };
      }

      const now = new Date();
      const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const dateText = `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
      const doneToday = Number(overview.doneToday) || 0;
      const counts = overview.counts || {
        confirm: orders.filter((order) => ['quote_pending', 'supplement_pending'].includes(order.workflowStatus)).length,
        quote: orders.filter((order) => ['quote_ready', 'supplement_ready'].includes(order.workflowStatus)).length,
        repair: orders.filter((order) => ['repairing', 'rework', 'quality_pending'].includes(order.workflowStatus)).length,
        settlement: orders.filter((order) => ['completion_pending', 'settlement_pending', 'paid'].includes(order.workflowStatus)).length
      };
      const confirmCount = counts.confirm || 0;
      const quoteCount = counts.quote || 0;
      const repairCount = counts.repair || 0;
      const settlementCount = counts.settlement || 0;
      const activeCount = Number(overview.activeCount) || orders.length;
      const reminderPresented = result[4]
        ? presentList(result[4])
        : { reminders: [], summary: { total: 0, needsAction: 0, overdue: 0, due: 0 } };
      const reminderPreview = reminderPresented.reminders.slice(0, 3);

      this.setData({
        heroCount: activeCount < 10 ? '0' + activeCount : String(activeCount),
        dateText,
        heroMeta: `待确认 ${confirmCount} · 待报价 ${quoteCount} · 施工/检验 ${repairCount} · 待结算/交车 ${settlementCount}`,
        focus,
        appointments,
        todo: todoOrders.map((order) => {
          const status = statusFor(order);
          return {
            id: order.id,
            plate: plateOf(order),
            name: `${order.brand} ${order.model}`,
            desc: descFor(order),
            statusText: status.text,
            statusClass: status.cls
          };
        }),
        doneCount: doneToday,
        subscription,
        subBadge: summary.badge,
        subTone: summary.tone,
        subState: summary.state,
        reminderSummary: reminderPresented.summary,
        reminderPreview,
        loading: false
      });
      this.syncReminderBadge(reminderPresented.summary);
      this.maybePopupReminders(reminderPresented.summary, reminderPreview);
    }).catch(() => this.setData({ loading: false }));
  },

  // 底栏「工作台」角标 = 待跟进（已到期/已通知）的售后提醒数。
  syncReminderBadge(summary) {
    if (typeof this.getTabBar !== 'function') return;
    const tabBar = this.getTabBar();
    if (!tabBar || typeof tabBar.setData !== 'function') return;
    const count = (summary && summary.needsAction) || 0;
    tabBar.setData({ badge: count > 0 ? count : 0 });
  },

  // 当天第一次进工作台且有到期提醒时弹一次，按门店+日期只弹一次。
  maybePopupReminders(summary, preview) {
    if (!summary || !(summary.needsAction > 0)) return;
    const app = getApp();
    const store = (app && app.globalData && app.globalData.store) || {};
    const storeId = store.id || 'default';
    const key = `reminder_popup_${storeId}_${todayKey(new Date())}`;
    try {
      if (wx.getStorageSync(key)) return;
      wx.setStorageSync(key, 1);
    } catch (error) {
      // storage 不可用时仍弹一次
    }
    const first = (preview || []).find((item) => item.needsAction) || (preview || [])[0] || null;
    this.setData({ reminderPopup: { count: summary.needsAction, first } });
  },

  goReminders() {
    this.setData({ reminderPopup: null });
    wx.navigateTo({ url: '/pages/reminders/index' });
  },

  closeReminderPopup() {
    this.setData({ reminderPopup: null });
  },

  goSubscription() {
    wx.navigateTo({ url: '/pages/subscription/index' });
  },

  goNewOrder() {
    if (!ensurePermission(this, PERMISSIONS.ORDER_CREATE)) return;
    if (this.data.subscription && this.data.subscription.state === 'expired') {
      wx.showToast({ title: '门店服务已到期，续费后可开新单', icon: 'none', duration: 2600 });
      this.goSubscription();
      return;
    }
    // 连点会叠出多个建单页，每个页面都会发一次建单请求：这里锁住，只放行第一次点击。
    if (this._creatingOrder) return;
    this._creatingOrder = true;
    this.setData({ creatingOrder: true });
    wx.navigateTo({
      url: '/pages/order/detail/index?id=new',
      complete: () => {
        setTimeout(() => {
          this._creatingOrder = false;
          this.setData({ creatingOrder: false });
        }, 800);
      }
    });
  },

  goAppointments() {
    wx.navigateTo({ url: '/pages/appointment/index' });
  },

  goOrder(event) {
    wx.navigateTo({ url: '/pages/order/detail/index?id=' + event.currentTarget.dataset.id });
  },

  goFocus() {
    if (!this.data.focus) return;
    const focus = this.data.focus;
    if (['quote_pending', 'supplement_pending'].includes(focus.workflowStatus)) {
      this.openOwnerQuoteLink(focus.id, focus.quoteId, focus.workflowStatus === 'supplement_pending');
      return;
    }
    this.goOrder({ currentTarget: { dataset: { id: focus.id } } });
  },

  sendFocusReport() {
    const focus = this.data.focus;
    if (!focus || this.data.ownerLinkSubmitting) return;
    if (!ensurePermission(this, PERMISSIONS.ORDER_READ)) return;
    const orderId = focus.id;
    const needsPublish = !focus.reportPublished && !(focus.precheckReports || []).length;
    this.setData({ ownerLinkSubmitting: true });
    wx.showLoading({ title: needsPublish ? '发布检测报告' : '生成分享入口', mask: true });
    const ready = needsPublish
      ? api.publishPrecheckReport(orderId).then(() => {
          this.setData({ 'focus.reportPublished': true });
          wx.showLoading({ title: '生成分享入口', mask: true });
        })
      : Promise.resolve();
    ready.then(() => api.createOwnerLink(orderId, 'precheck')).then((link) => {
      const sharePath = link.token
        ? `/pages/owner/precheck/index?token=${encodeURIComponent(link.token)}`
        : (link.path || '');
      this.setData({
        ownerLink: Object.assign({}, link, { path: sharePath }),
        ownerLinkTitle: '发送车辆检查报告',
        ownerLinkTip: OWNER_LINK_TIPS.precheck,
        ownerLinkOrderId: orderId,
        ownerLinkQuoteId: '',
        ownerLinkCanFaceConfirm: false,
        availableReports: [],
        selectedReportIndex: 0,
        selectedReportId: '',
        selectedReportLabel: '',
        selectedReportPublishedAtText: ''
      });
    }).catch((error) => {
      wx.hideLoading();
      const message = (error && error.message) || '请先补齐异常项处理结论后再发送';
      if (needsPublish) {
        wx.showModal({
          title: '暂时无法发送检测报告',
          content: message,
          confirmText: '去处理',
          cancelText: '取消',
          success: (res) => {
            if (res.confirm) wx.navigateTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(orderId) });
          },
          fail: () => wx.showToast({ title: message, icon: 'none', duration: 2600 })
        });
      } else {
        wx.showToast({ title: (error && error.message) || '暂时无法生成分享入口', icon: 'none', duration: 2600 });
      }
    }).finally(() => {
      wx.hideLoading();
      this.setData({ ownerLinkSubmitting: false });
    });
  },

  goFocusOrder() {
    const focus = this.data.focus;
    if (!focus) return;
    this.setData({ ownerLink: null });
    this.goOrder({ currentTarget: { dataset: { id: focus.id } } });
  },

  openOwnerQuoteLink(orderId, quoteId, isSupplement) {
    if (!orderId || this.data.ownerLinkSubmitting) return;
    if (!ensurePermission(this, PERMISSIONS.QUOTE_READ)) return;
    const focus = this.data.focus || {};
    if (!(focus.precheckReports || []).length) {
      this.promptPublishReport(orderId);
      return;
    }
    const quote = (focus.quotes || []).find((item) => item.id === quoteId) || null;
    const picker = buildReportPicker({ precheckReports: focus.precheckReports, quotes: focus.quotes }, quote);
    // 发报价时同步把最新的检测报告一起发给车主；店员仍可在面板里改选其他版本。
    const latestOption = (picker.availableReports || [])[0];
    if (latestOption) {
      picker.selectedReportIndex = 0;
      picker.selectedReportId = latestOption.id;
      picker.selectedReportLabel = latestOption.scopeLabel || '';
      picker.selectedReportPublishedAtText = latestOption.publishedAtText || '';
    }
    const reportId = picker.selectedReportId || '';
    this.setData({ ownerLinkSubmitting: true });
    wx.showLoading({ title: '生成分享入口', mask: true });
    api.createOwnerLink(orderId, 'quote', quoteId || '', '', reportId).then((link) => {
      this.setData(Object.assign({
        ownerLink: link,
        ownerLinkTitle: '发送报价单给车主本人确认',
        ownerLinkTip: OWNER_LINK_TIPS[isSupplement ? 'supplement' : 'quote'],
        ownerLinkOrderId: orderId,
        ownerLinkQuoteId: quoteId || '',
        ownerLinkCanFaceConfirm: !!this.data.perm.quoteConfirm
      }, picker));
    }).catch((error) => {
      if (this.isReportRequiredError(error)) this.promptPublishReport(orderId);
      else wx.showToast({ title: error.message || '暂时无法生成分享入口', icon: 'none', duration: 2600 });
    }).finally(() => {
      wx.hideLoading();
      this.setData({ ownerLinkSubmitting: false });
    });
  },

  isReportRequiredError(error) {
    return !!error && (error.code === 'REPORT_REQUIRED_FOR_QUOTE'
      || /请先发布车辆检查报告/.test(error.message || ''));
  },

  promptPublishReport(orderId) {
    wx.showModal({
      title: '请先发布检查报告',
      content: '报价需要附带一份已发布的检查报告，车主才能看到报价依据。',
      confirmText: '去发布',
      cancelText: '稍后',
      success: (res) => {
        if (res.confirm) {
          wx.navigateTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(orderId) });
        }
      },
      fail: () => wx.showToast({ title: '弹窗未打开，请重试', icon: 'none' })
    });
  },

  onReportChange(event) {
    const index = Number(event.detail.value);
    const report = this.data.availableReports[index];
    const orderId = this.data.ownerLinkOrderId;
    if (!report || !orderId) return;
    const quoteId = this.data.ownerLinkQuoteId || '';
    this.setData({
      selectedReportIndex: index,
      selectedReportId: report.id,
      selectedReportLabel: report.scopeLabel || '',
      selectedReportPublishedAtText: report.publishedAtText || ''
    });
    api.createOwnerLink(orderId, 'quote', quoteId, '', report.id).then((link) => {
      this.setData({ ownerLink: link });
    }).catch((error) => {
      wx.showToast({ title: error.message || '附带报告切换失败，请重试', icon: 'none' });
    });
  },

  closeOwnerLink() {
    this.setData({ ownerLink: null });
  },

  copyOwnerPath() {
    if (!this.data.ownerLink || !this.data.ownerLink.path) return;
    wx.setClipboardData({
      data: this.data.ownerLink.path,
      success: () => wx.showToast({ title: '车主页面路径已复制', icon: 'none' })
    });
  },

  goFaceConfirm() {
    if (!this.data.ownerLinkOrderId || !ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    const query = this.data.ownerLinkQuoteId ? '&quoteId=' + encodeURIComponent(this.data.ownerLinkQuoteId) : '';
    this.setData({ ownerLink: null });
    wx.navigateTo({
      url: '/pages/confirm/index?id=' + encodeURIComponent(this.data.ownerLinkOrderId) + '&mode=face' + query
    });
  },

  noop() {},

  onShareAppMessage() {
    const link = this.data.ownerLink;
    if (link && link.path) {
      return {
        title: this.data.ownerLinkTitle || '请车主确认报价',
        path: link.path
      };
    }
    return { title: '辙见门店工作台', path: '/pages/workbench/index' };
  }
});
