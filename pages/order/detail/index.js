const api = require('../../../services/api');
const agentExecutor = require('../../../utils/agent-executor');
const { vehicleFieldsOf, sameAgentFields } = require('../../../utils/agent-scene');
const { STAGES, STAGE_LABELS } = require('../../../constants/enums');
const { formatMoney, formatDate, maskPhone } = require('../../../utils/format');
const { lineAmountCents } = require('../../../utils/quote-line');
const { handlingLabel } = require('../../../constants/precheck-report');
const { fuelTypeLabel } = require('../../../constants/vehicle-precheck');
const { buildReportPicker } = require('../../../utils/quote-report');
const { refreshPermissions, ensurePermission, can, roleLabel, PERMISSIONS } = require('../../../constants/permissions');
const { handoverReadiness } = require('../../../utils/handover-readiness');
const validation = require('../../../utils/form-validation');
const { buildProjectCheckDefinitions, qualityDimensionsForProjects, workRequiresFinishPhoto } = require('../../../constants/completion-checks');
const { effectiveFinishPhoto } = require('../../../constants/work-evidence');
const { createApplier, emptyUndo, rememberUndoField, rememberUndoItem, rememberUndoPhoto, undoHasChanges, attachUndo, correctionReceipt, latestUndoable } = require('../../../utils/assistant-draft');

const QUALITY_RESULT_LABELS = { passed: '正常', issue: '异常 / 返工', not_checked: '未执行' };

const ACTION_PERMISSIONS = {
  inspect: PERMISSIONS.PRECHECK_WRITE,
  quote: PERMISSIONS.QUOTE_WRITE,
  ownerQuote: PERMISSIONS.QUOTE_READ,
  confirm: PERMISSIONS.QUOTE_CONFIRM,
  confirmFace: PERMISSIONS.QUOTE_CONFIRM,
  rejectSupplement: PERMISSIONS.QUOTE_CONFIRM,
  supplement: PERMISSIONS.QUOTE_WRITE,
  teardown: PERMISSIONS.ORDER_READ,
  assign: PERMISSIONS.ASSIGNMENT_WRITE,
  start: PERMISSIONS.REPAIR_WRITE,
  workEvidence: PERMISSIONS.REPAIR_WRITE,
  complete: PERMISSIONS.REPAIR_WRITE,
  quality: PERMISSIONS.QUALITY_WRITE,
  completion: PERMISSIONS.QUALITY_WRITE,
  settlement: PERMISSIONS.SETTLEMENT_WRITE,
  handover: PERMISSIONS.HANDOVER_WRITE,
  end: PERMISSIONS.SETTLEMENT_WRITE
};

const METHOD_PERMISSIONS = {
  startRepair: PERMISSIONS.REPAIR_WRITE,
  completeRepair: PERMISSIONS.REPAIR_WRITE,
  qualityCheck: PERMISSIONS.QUALITY_WRITE,
  assignOrder: PERMISSIONS.ASSIGNMENT_WRITE,
  settleOrder: PERMISSIONS.SETTLEMENT_WRITE,
  endOrder: PERMISSIONS.SETTLEMENT_WRITE,
  handover: PERMISSIONS.HANDOVER_WRITE
};

// 车辆资料、环检、举升/路试和隐患记录统一在预检页完成。
const INSPECT_VISIBLE = ['doing', 'done', 'normal', 'skipped'];
const STAGE_KEY_ALIAS = { intake: 'inspect' };
const QUALITY_CHECK_LABELS = {
  function: '功能与路试验证',
  safety: '安全部位复紧',
  leak: '油液与渗漏检查'
};
const PART_SOURCE_LABELS = { store: '门店提供', customer: '车主自带', other: '其他来源' };
const OWNER_SCOPE_LABELS = {
  intake: {
    title: '发送接车确认', shareTitle: '接车确认',
    tip: '车主可核对车况照片、里程油量、随车物品、诉求和已有诊断/拆检费用约定，并保存确认快照。该操作不替代后续报价单确认。链接 30 天内有效。'
  },
  quote: {
    title: '发送报价给车主', shareTitle: '报价确认',
    tip: '车主可逐项选择同意、暂缓或不做；仅同意项目进入施工与结算。链接 7 天内有效。'
  },
  precheck: {
    title: '发送车辆检查报告', shareTitle: '车辆检查报告',
    tip: '车主可只读查看车辆检查情况、问题理由、证据照片和未检查范围，不能在报告中确认施工。链接 30 天内有效。'
  },
  progress: {
    title: '发送施工进度', shareTitle: '施工进度',
    tip: '车主可查看逐项施工状态、现场照片和报价单变更原因，并直接确认或暂不处理新增项目。链接 30 天内有效。'
  },
  completion: {
    title: '发送完工验收', shareTitle: '完工验收',
    tip: '车主可查看竣工检验结果、真实路试结论和合格证记录。链接 30 天内有效。'
  },
  settlement: {
    title: '发送结算单', shareTitle: '结算确认',
    tip: '车主可核对应收、已同意项目、未做项目、减免和门店直收说明，并可告知已在前台付款。告知只提醒门店核账，不会自动改为已结清。链接 30 天内有效。'
  },
  report: {
    title: '发送交车报告', shareTitle: '交车报告',
    tip: '车主可查看本单费用、施工、未处理项目和质保说明，并在线签字确认。链接 30 天内有效。'
  }
};

Page({
  data: {
    order: null,
    stages: STAGES,
    visibleStages: STAGES,
    inspectState: 'none',
    showFindings: true,
    stageIndex: 0,
    quoteStatusText: '未报价',
    quoteStatusClass: 'pill--danger',
    loading: true,
    createError: '',
    loadError: '',
    employees: [],
    workflowActions: [],
    moreActions: [],
    moreActionsOpen: false,
    timelineView: [],
    timelineTotal: 0,
    timelineExpanded: false,
    showAssignment: false,
    showQuality: false,
    qualityPassed: true,
    qualityNote: '',
    qualityChecks: [],
    qualityPhotos: [],
    qualityUploading: false,
    workItems: [],
    workSummary: { total: 0, completed: 0, missingCount: 0 },
    repairPhotos: [],
    qualityStagePhotos: [],
    deliveryPhotos: [],
    precheckPhotos: [],
    qualityCheckViews: [],
    showEnd: false,
    endReason: '',
    sendingReport: false,
    ownerLink: null,
    ownerLinkTitle: '',
    ownerLinkTip: '',
    ownerLinkScope: 'quote',
    availableReports: [],
    selectedReportIndex: 0,
    selectedReportId: '',
    selectedReportLabel: '',
    selectedReportPublishedAtText: '',
    ownerPaymentNotice: null,
    intakeConfirmation: null,
    teardownSummary: { total: 0, authorized: 0, recorded: 0, reportVersion: 0 },
    fieldErrors: {},
    formErrors: [],
    formErrorVisible: false,
    formErrorTitle: '',
    formErrorSummary: '',
    formErrorFocus: '',
    qualityScrollTop: 0,
    qualityStep: 'checks',
    qualityProjectChecks: [],
    qualityLegacyMode: false,
    qualityDimensions: { function: true, safety: false, leak: false },
    qualitySteps: [
      { key: 'checks', label: '核验与照片', target: 'quality-checks' },
      { key: 'note', label: '备注 / 原因', target: 'quality-note' }
    ],
    endScrollTop: 0,
    perm: {},
    roles: [],
    roleLabel: '',
    assistantContext: { items: [] },
    assistantApplied: null,
    agentScene: { node: 'precheck', focusItem: '', focusField: '', summary: '', ready: false }
  },

  onBack() {
    const chat = this.selectComponent('#agent-chat') || this.selectComponent('#order-agent-chat');
    if (chat && chat.data.open) {
      chat.close();
      return;
    }
    wx.navigateBack();
  },

  onLoad(options) {
    this.orderId = options.id;
    if (options.id === 'new') {
      if (!ensurePermission(this, PERMISSIONS.ORDER_CREATE)) {
        this.setData({ loading: false });
        return;
      }
      this.startCreateOrder();
    } else {
      this.refresh();
    }
  },

  // 建单只发一次请求：同一页面实例重复进入（连点、重进）不再重复发，避免一次点击产生 2–3 个重复工单。
  startCreateOrder() {
    if (this._creatingOrder) return;
    this._creatingOrder = true;
    this._createStartedAt = Date.now();
    this.setData({ loading: true, createError: '' });
    wx.showLoading({ title: '正在建预检单', mask: true });
    api.createOrder().then((order) => {
      this.finishCreateOrder();
      wx.redirectTo({ url: '/pages/inspect/index?id=' + encodeURIComponent(order.id) });
    }).catch((error) => {
      // 超时/断网时请求可能已经在后端建好工单：先认领回来，避免店员重试时重复建单。
      this.recoverCreatedOrder(error).then((recovered) => {
        this.finishCreateOrder();
        if (recovered) {
          wx.redirectTo({ url: '/pages/inspect/index?id=' + encodeURIComponent(recovered.id) });
          return;
        }
        this.setData({
          loading: false,
          createError: (error && error.message) || '新建预检单失败，请重试'
        });
        wx.showToast({ title: '建单没成功，可点重试', icon: 'none' });
      });
    });
  },

  finishCreateOrder() {
    this._creatingOrder = false;
    wx.hideLoading();
  },

  retryCreateOrder() {
    if (this._creatingOrder) return;
    this.startCreateOrder();
  },

  backToWorkbench() {
    wx.reLaunch({ url: '/pages/workbench/index' });
  },

  // 只在网络类失败（超时/断网，statusCode 为 0）时才去找；服务端明确报错时直接让店员重试。
  // 只认「本次点击之后新建、还没人动过」的空白工单，避免把别人刚建的工单认领走。
  recoverCreatedOrder(error) {
    if (error && error.statusCode) return Promise.resolve(null);
    return api.listOrders('all').then((orders) => {
      const list = Array.isArray(orders) ? orders : ((orders && orders.items) || []);
      const startedAt = this._createStartedAt || 0;
      return list.find((order) => {
        if (!order || !order.id) return false;
        const intakeAt = Number(order.intakeAt || 0);
        if (!intakeAt || intakeAt < startedAt - 2000) return false;
        if (order.plate && order.plate !== '浙A·待登记') return false;
        // 列表接口返回的是摘要：照片/报价可能只给计数，两种形态都要认。
        if (order.mainQuote || Number(order.quoteCount || (order.quotes || []).length || 0)) return false;
        if (Number(order.photoCount || (order.photos || []).length || 0)) return false;
        if (order.precheckCompletedAt || order.precheckCompleted) return false;
        return true;
      }) || null;
    }).catch(() => null);
  },

  onShow() {
    refreshPermissions(this);
    if (this.orderId && this.orderId !== 'new') this.refresh();
  },

  refresh(options) {
    const silent = !!(options && options.silent);
    refreshPermissions(this);
    if (!this.orderId) return;
    if (!silent) this.setData({ loading: true, loadError: '' });
    return api.getOrder(this.orderId).then((order) => {
      this.applyOrder(order, false);
    }).catch((error) => {
      if (silent) {
        wx.showToast({ title: (error && error.message) || '维修单刷新失败，请重试', icon: 'none' });
        return;
      }
      this.setData({
        loading: false,
        loadError: (error && error.message) || '维修单没打开，请重试'
      });
      wx.showToast({ title: '维修单没打开，可点重新加载', icon: 'none' });
    });
  },

  retryLoad() {
    this.refresh();
  },

  applyOrder(order) {
    refreshPermissions(this);
    const perm = this.data.perm;
    const inspectState = order.inspectState || 'none';
    const teardownActive = !!(order.teardown && order.teardown.active);
    const visibleStages = teardownActive
      ? STAGES.slice(0, 2).concat([{ key: 'teardown', label: '拆检' }], STAGES.slice(2))
      : STAGES;
    const stageKey = order.workflowStatus === 'teardown_pending'
      ? 'teardown'
      : (STAGE_KEY_ALIAS[order.stage] || order.stage);
    const stageIndex = Math.max(0, visibleStages.findIndex((item) => item.key === stageKey));
    let quoteStatusText = '未报价';
    let quoteStatusClass = 'pill--danger';
    if (order.mainQuote && order.mainQuote.status === 'sent') {
      quoteStatusText = '待车主确认';
      quoteStatusClass = 'pill--warning';
    }
    if (order.mainQuote && order.mainQuote.status === 'confirmed') {
      quoteStatusText = '车主已确认';
      quoteStatusClass = 'pill--success';
    }
    if (order.workflowStatus === 'quote_rejected') {
      quoteStatusText = '报价未接受';
      quoteStatusClass = 'pill--gray';
    }
    if (order.cancelledAt) {
      quoteStatusText = '已结束';
      quoteStatusClass = 'pill--gray';
    }
    if (order.deliveredAt) {
      quoteStatusText = '已交车';
      quoteStatusClass = 'pill--success';
    }

    const photos = (order.photos || []).map((photo) => Object.assign({}, photo));
    const inspectionItems = (order.inspectionItems || []).map((item) => {
      const result = item.result
        || (['fix', 'watch'].includes(item.state) ? 'abnormal' : (item.state === 'ok' ? 'normal' : ''));
      const handling = item.handling || (item.state === 'fix' ? 'now' : (item.state === 'watch' ? 'suggest' : ''));
      return Object.assign({}, item, {
        resultLabel: result === 'normal'
          ? '正常'
          : (result === 'na' ? '不适用' : (result === 'abnormal' ? '异常' : '未检查')),
        handlingLabel: result === 'abnormal'
          ? (item.handlingLabel || handlingLabel(handling))
          : ''
      });
    });
    const decisionLabels = { agree: '已同意', defer: '暂缓', reject: '不做' };
    const quoteLines = order.mainQuote && order.mainQuote.lines
      ? order.mainQuote.lines.map((line) => {
          const sourceText = line.partSource === 'customer'
            ? '车主自带'
            : (line.partSource === 'store' ? '门店提供' : (line.partSource === 'other' ? '其他来源' : ''));
          return Object.assign({}, line, {
            unit: line.unit || '',
            amountText: lineAmountCents(line.qty, line.price) === 0 ? '免费' : formatMoney(lineAmountCents(line.qty, line.price)),
            decisionText: order.mainQuote.status === 'confirmed' ? (decisionLabels[line.decision] || '已同意') : '',
            partDetailText: [sourceText, String(line.partBrand || '').trim(), String(line.partModel || '').trim()].filter(Boolean).join(' · ')
          });
        })
      : [];
    const showFindings = INSPECT_VISIBLE.indexOf(inspectState) > -1;
    const inspectSummary = this.buildInspectSummary(inspectionItems);
    const recordsLocked = !!order.recordsLocked || !!(order.mainQuote && ['sent', 'confirmed'].includes(order.mainQuote.status));

    const workflowActions = this.buildWorkflowActions(order);
    const amounts = order.amounts || {};
    const moneyText = (cents) => formatMoney(Number(cents || 0));
    const formattedAmounts = {
      quoteTotalText: moneyText(amounts.quoteTotal),
      discountTotalText: moneyText(Number(amounts.inspectionDiscount || 0) + Number(amounts.otherDiscount || 0)),
      paidText: moneyText(amounts.paid)
    };
    // 作废的中间版本不展示：店员只需要看到当前有效和已确认/已拒绝的增项。
    const supplements = (order.supplements || []).filter((quote) => quote.status !== 'void').map((quote) => Object.assign({}, quote, {
      totalText: quote.total ? formatMoney(quote.total) : ''
    }));
    const intakeConfirmation = order.ownerIntakeConfirmation ? {
      ...order.ownerIntakeConfirmation,
      confirmedAtText: formatDate(order.ownerIntakeConfirmation.confirmedAt, true)
    } : null;
    const settlement = order.settlement || null;
    const ownerPaymentNotice = settlement && settlement.ownerPaymentNotifiedAt ? {
      atText: formatDate(settlement.ownerPaymentNotifiedAt, true),
      note: settlement.ownerPaymentNote || '',
      pendingVerify: !order.amounts.settled
    } : null;
    const evidence = this.buildEvidenceViews(order);
    const hasQuoteDiagnosisFee = (order.quotes || []).some((quote) => quote.status === 'confirmed'
      && (quote.lines || []).some((line) => line.kind === 'inspection' && (line.decision || 'agree') === 'agree'));
    const hasDiagnosisBasis = hasQuoteDiagnosisFee
      || (order.diagnosticAuthorizations || []).some((item) => item.status === 'confirmed')
      || !!(order.settlement && order.settlement.kind === 'diagnosis_only');
    // 是否可仅诊断结束只取决于车辆是否已进入施工/质检及工单是否结清，
    // 不再按报价流程状态设第二套白名单，避免派工、增项等状态出现入口断点。
    const canDiagnosisEnd = !!perm.settlementWrite && hasDiagnosisBasis
      && !order.startedAt && !order.repairCompletedAt && order.qualityStatus !== 'passed'
      && !order.deliveredAt && !order.cancelledAt
      && !(settlement && settlement.status === 'settled');
    // 接车资料只是预检开头的登记环节；报价一旦发出（含后续拒绝/作废）就不再单独提醒。
    const quoteAlreadyIssued = !!(order.mainQuote && (order.mainQuote.issuedAt
      || ['sent', 'confirmed', 'rejected'].includes(order.mainQuote.status)))
      || (order.quotes || []).some((quote) => quote.issuedAt
        || ['sent', 'confirmed', 'rejected'].includes(quote.status));
    const showIntakeEntry = !order.startedAt && !order.deliveredAt && !order.cancelledAt && !quoteAlreadyIssued;
    const handoverReadinessView = handoverReadiness(order);
    const handoverChecklist = handoverReadinessView.items.map((item) => Object.assign({}, item, {
      allowed: !!perm[item.permission]
    }));
    const timeline = (order.timeline || []).map((item) => Object.assign({}, item, {
      timeText: formatDate(item.at, true)
    }));
    this.setData({
      vehicleFuelTypeText: order.fuelType && order.fuelType !== 'unknown' ? fuelTypeLabel(order.fuelType) : '',
      workflowActions,
      moreActions: workflowActions.slice(1),
      moreActionsOpen: false,
      canDiagnosisEnd,
      showIntakeEntry,
      handoverReady: handoverReadinessView.ready,
      handoverDelivered: handoverReadinessView.delivered,
      handoverPendingCount: handoverReadinessView.pendingCount,
      handoverChecklist,
      supplements,
      intakeConfirmation,
      ownerPaymentNotice,
      teardownSummary: this.buildTeardownSummary(order),
      formattedAmounts,
      workItems: evidence.workItems,
      workSummary: evidence.workSummary,
      repairPhotos: evidence.repairPhotos,
      qualityStagePhotos: evidence.qualityStagePhotos,
      deliveryPhotos: evidence.deliveryPhotos,
      precheckPhotos: evidence.precheckPhotos,
      qualityCheckViews: evidence.qualityCheckViews,
      timelineView: this.data.timelineExpanded ? timeline : timeline.slice(0, 3),
      timelineTotal: timeline.length,
      order: Object.assign({}, order, {
        recordsLocked,
        deliveredLocked: !!order.deliveredAt || !!order.report,
        ownerPhoneMasked: maskPhone(order.ownerPhone),
        intakeText: formatDate(order.intakeAt, true),
        expectedText: order.expectedDeliveryAt ? formatDate(order.expectedDeliveryAt, true) : '待定',
        deliveredText: order.deliveredAt ? formatDate(order.deliveredAt, true) : '',
        stageLabel: STAGE_LABELS[order.stage] || order.stage,
        photos,
        inspectionItems,
        quoteLines,
        quoteTotalText: order.mainQuote ? formatMoney(order.mainQuote.total) : '',
        timeline
      }),
      stageIndex,
      visibleStages,
      inspectState,
      canEditIntake: !!perm.precheckWrite && !order.intakeLocked && !order.deliveredAt && !order.cancelledAt,
      canAddPhotos: !!perm.precheckWrite && !order.deliveredAt && !order.cancelledAt,
      canViewQuote: !!perm.quoteRead,
      canWriteQuote: !!perm.quoteWrite && !order.deliveredAt && !order.cancelledAt,
      canConfirmQuote: !!perm.quoteConfirm,
      canHandover: !!perm.handoverWrite,
      pendingCaption: photos.filter((photo) => !photo.caption || photo.caption === '待配文').length,
      showFindings,
      inspectSummary,
      quoteStatusText,
      quoteStatusClass,
      loading: false
    });
    this.syncAgentScene();
  },

  buildAgentScene() {
    const order = this.data.order || {};
    const node = agentExecutor.nodeForOrder(order);
    const parts = [];
    if (order.workflowLabel) parts.push(`当前阶段：${order.workflowLabel}`);
    if (node === 'precheck') {
      const inspect = this.data.inspectSummary || {};
      parts.push(order.precheckCompletedAt ? '预检已完成' : '预检未完成');
      parts.push(order.liftDone ? '已举升' : '未举升');
      if (inspect.total) {
        parts.push(`检查项已记 ${Math.max(0, inspect.total - (inspect.unchecked || 0))}/${inspect.total}，异常 ${inspect.abnormal || 0}`);
      }
      parts.push(order.demand ? `诉求：${order.demand}` : '诉求未登记');
    } else if (node === 'quote') {
      parts.push(order.mainQuote && order.mainQuote.status
        ? `报价单状态：${this.data.quoteStatusText || order.mainQuote.status}`
        : '报价单未创建');
      if (order.demand) parts.push(`诉求：${order.demand}`);
    } else if (node === 'teardown') {
      const summary = this.data.teardownSummary || {};
      parts.push(summary.total ? `拆检部位 ${summary.recorded}/${summary.total} 已记录结果` : '尚未登记拆检部位');
      parts.push(summary.reportVersion ? `拆检报告已发布（第 ${summary.reportVersion} 版）` : '拆检报告未发布');
      parts.push('车主同意报价中的深度诊断/拆检费即视同拆检授权，无需二次授权');
    } else if (node === 'work' || node === 'quality') {
      parts.push(order.assignedToName ? `施工人员：${order.assignedToName}` : '尚未派工');
      parts.push(order.qualityStatus === 'passed' ? '竣工检验已通过' : (order.qualityStatus === 'rework' ? `竣工检验打回返工${order.reworkReason ? '：' + order.reworkReason : ''}` : '竣工检验待提交'));
      if (this.data.workSummary && this.data.workSummary.total) {
        parts.push(`施工项 ${this.data.workSummary.completed}/${this.data.workSummary.total} 已完工`);
      }
    } else if (node === 'completion') {
      if (order.assignedToName) parts.push(`施工人员：${order.assignedToName}`);
      if (order.qualityStatus === 'rework') {
        parts.push(`竣工检验打回返工${order.reworkReason ? '：' + order.reworkReason : ''}`);
      } else if (order.qualityStatus === 'passed') {
        parts.push(order.completionDeclaredAt ? '竣工检验已通过并留档' : '竣工检验已通过，待完善留档信息');
      } else {
        parts.push('竣工检验待完成');
      }
      if (this.data.workSummary && this.data.workSummary.total) {
        parts.push(`施工项 ${this.data.workSummary.completed}/${this.data.workSummary.total} 已完工`);
      }
    } else if (node === 'settlement') {
      if (order.settlement && order.settlement.status) parts.push(`结算状态：${order.settlement.status === 'settled' ? '已结清' : '待收款'}`);
      if (this.data.formattedAmounts && this.data.formattedAmounts.quoteTotalText) {
        parts.push(`已确认项目合计 ${this.data.formattedAmounts.quoteTotalText}`);
      }
    } else if (node === 'delivery') {
      parts.push(order.deliveredAt ? '已交车' : '待交车');
    }
    const fields = Object.assign(vehicleFieldsOf(order), {
      '当前工单节点': node,
      '车主姓名': order.ownerName || '未填',
      '车主电话': order.ownerPhone || '未填',
      '车主诉求': order.demand || order.ownerRequest || '未填',
      '随车物品': order.belongings || '未填',
      '故障出现条件': order.symptomCondition || '未填',
      '负责人（派工）': order.assignedToName || '未派工'
    });
    return {
      node,
      focusItem: '',
      focusField: '',
      summary: parts.filter(Boolean).join('；'),
      fields,
      ready: !!(this.orderId && order.id && !this.data.loading)
    };
  },

  syncAgentScene() {
    if (!this.orderId || this.orderId === 'new') return;
    const scene = this.buildAgentScene();
    const last = this.data.agentScene || {};
    if (last.node === scene.node && last.summary === scene.summary && last.ready === scene.ready
      && sameAgentFields(last.fields, scene.fields)) return;
    this.setData({ agentScene: scene });
  },

  onAgentActions(event) {
    const results = (event && event.detail && event.detail.results) || [];
    const okResults = results.filter((result) => result && result.ok);
    if (!okResults.length) {
      const failed = results.find((result) => result && result.error);
      if (failed) wx.showToast({ title: failed.error, icon: 'none' });
      return;
    }
    return this.refresh({ silent: true });
  },

  // 拆检是独立环节：计数由后端按最新已确认报价范围与有效授权统一算好，前端不拿本地部位缓存凑数。
  buildTeardownSummary(order) {
    const teardown = (order && order.teardown) || {};
    if (teardown.summary) {
      return {
        total: Number(teardown.summary.total) || 0,
        authorized: Number(teardown.summary.authorized) || 0,
        pending: Number(teardown.summary.pending) || 0,
        recorded: Number(teardown.summary.recorded) || 0,
        reportVersion: Number(teardown.summary.reportVersion) || 0
      };
    }
    const items = teardown.items || [];
    const reports = teardown.reports || [];
    return {
      total: items.length,
      authorized: items.filter((item) => item.authorizationStatus === 'confirmed').length,
      pending: 0,
      recorded: items.filter((item) => !!item.result).length,
      reportVersion: reports.length ? Number(reports[0].version) || 0 : 0
    };
  },

  buildInspectSummary(items) {
    const list = items || [];
    const abnormalItems = list.filter((item) => item.result === 'abnormal');
    const count = (result) => list.filter((item) => item.result === result).length;
    const keyFindings = abnormalItems.slice(0, 3).map((item) => ({
      id: item.id,
      name: item.name,
      handlingLabel: item.handlingLabel || '待补处理结论',
      findingText: [item.bodyPart, item.note].filter(Boolean).join(' · ') || item.resultLabel
    }));
    const total = list.length;
    return {
      total,
      abnormal: abnormalItems.length,
      normal: count('normal'),
      na: count('na'),
      unchecked: list.filter((item) => !item.result || item.result === 'unchecked').length,
      keyFindings,
      remainingAbnormal: Math.max(abnormalItems.length - keyFindings.length, 0)
    };
  },

  buildEvidenceViews(order) {
    const confirmedQuotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
    const lines = confirmedQuotes
      .slice()
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .reduce((result, quote) => result.concat((quote.lines || [])
        .filter((line) => (line.kind || 'repair') === 'repair')
        .filter((line) => (line.decision || 'agree') === 'agree')), []);
    const photos = order.photos || [];
    const workItems = lines.map((line) => {
      const work = (order.works || []).find((item) => item.quoteLineId === line.id);
      const workPhotos = work ? photos.filter((photo) => photo.workId === work.id) : [];
      const supplyType = line.supplyType || 'service';
      const missing = [];
      if (!work || !work.completedAt) missing.push('完工确认');
      if (!work || !String(work.note || '').trim()) missing.push('施工说明');
      // 留证门槛与施工页一致：纯工时项目可免完工照；同工位共用的完工照算已留证。
      const sharedFinish = work ? effectiveFinishPhoto(photos, order.works || [], work) : null;
      const hasWorkResult = workPhotos.some((photo) => photo.evidenceKind === 'work_result');
      const hasFinish = workPhotos.some((photo) => photo.evidenceKind === 'finish') || hasWorkResult;
      const hasNewPart = workPhotos.some((photo) => photo.evidenceKind === 'new_part') || hasWorkResult;
      const finishSatisfied = hasFinish || !!sharedFinish;
      if (supplyType === 'parts') {
        if (!finishSatisfied && !hasNewPart) missing.push('完工 / 新件标识');
        else {
          if (!finishSatisfied) missing.push('完工照');
          if (!hasNewPart) missing.push('新件标识');
        }
        if (!work || !['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) missing.push('旧件去向');
        const hasReferencedOldPart = !!(work && (work.oldPartPhotoIds || []).some((id) => photos.some((photo) => {
          return photo.id === id && ['intake', 'inspect'].includes(photo.stage)
            && photo.url && photo.captionStatus !== 'rejected';
        })));
        if (!workPhotos.some((photo) => photo.evidenceKind === 'old_part')
          && !hasReferencedOldPart
          && !(work && work.oldPartsStatus === 'not_applicable')) missing.push('旧件依据');
      } else if (workRequiresFinishPhoto(line) && !finishSatisfied) {
        missing.push('完工照');
      }
      return {
        quoteLineId: line.id,
        name: line.name,
        partText: supplyType === 'parts'
          ? [PART_SOURCE_LABELS[line.partSource], line.partBrand, line.partModel].filter(Boolean).join(' · ')
          : '',
        note: work ? work.note : '',
        completedAt: work ? work.completedAt : null,
        missing,
        missingText: missing.join('、'),
        photoCount: workPhotos.length
      };
    });
    const stagePhotos = (stages) => photos.filter((photo) => stages.includes(photo.stage));
    const nonAbnormalItemIds = new Set((order.inspectionItems || [])
      .filter((item) => item.id && item.result !== 'abnormal')
      .map((item) => item.id));
    const precheckPhotos = photos.filter((photo) => {
      const stage = photo.stage || 'intake';
      if (!['intake', 'inspect'].includes(stage)) return false;
      // 异常改判为正常的旧数据：挂在非异常项上的检查照片不再进预检预览。
      if (stage === 'inspect' && photo.inspectionItemId && nonAbnormalItemIds.has(photo.inspectionItemId)) return false;
      return true;
    });
    const qualityPhotos = stagePhotos(['quality']);
    const projectResults = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
      ? order.qualityChecks.projectResults
      : [];
    const workByLine = new Map((order.works || []).map((work) => [work.quoteLineId, work]));
    const projectQualityViews = projectResults.map((project) => {
      const work = workByLine.get(project.quoteLineId);
      return {
        key: project.quoteLineId,
        label: project.name,
        result: project.result === 'passed'
          ? '复验正常'
          : (project.result === 'issue' ? '存在异常' : (project.result === 'not_checked' ? '未执行' : '')),
        note: project.note || '',
        photos: work ? qualityPhotos.filter((photo) => photo.workId === work.id) : []
      };
    });
    const legacyQualityViews = Object.keys(QUALITY_CHECK_LABELS).map((key) => {
      const saved = order.qualityChecks && order.qualityChecks[key];
      return {
        key,
        label: QUALITY_CHECK_LABELS[key],
        result: saved ? (saved.result === 'na' ? '不适用' : '已核验合格') : '',
        note: saved ? (saved.note || '') : ''
      };
    });
    const qualityCheckViews = projectQualityViews.length ? projectQualityViews : legacyQualityViews;
    const shownProjectPhotoIds = new Set(projectQualityViews.reduce((result, view) => {
      return result.concat(view.photos.map((photo) => photo.id));
    }, []));
    return {
      workItems,
      workSummary: {
        total: workItems.length,
        completed: workItems.filter((item) => item.completedAt).length,
        missingCount: workItems.filter((item) => item.missing.length).length
      },
      repairPhotos: stagePhotos(['repair']),
      qualityStagePhotos: qualityPhotos.filter((photo) => !shownProjectPhotoIds.has(photo.id)),
      deliveryPhotos: stagePhotos(['delivery']),
      precheckPhotos,
      qualityCheckViews
    };
  },

  buildWorkflowActions(order) {
    const actions = this.buildAllWorkflowActions(order);
    return actions.filter((action) => {
      const permission = ACTION_PERMISSIONS[action.key];
      return !permission || can(this.data.currentRoles, permission);
    });
  },

  buildAllWorkflowActions(order) {
    if (order.cancelledAt) return [{ key: 'ended', label: '工单已结束', style: 'secondary', disabled: true }];
    if (order.deliveredAt) return [{ key: 'delivered', label: '已交车归档', style: 'secondary', disabled: true }];
    const status = order.workflowStatus;
    if (!order.precheckCompletedAt) {
      return [
        { key: 'inspect', label: '继续预检', style: 'primary' },
        { key: 'end', label: '放弃 / 结束', style: 'ghost' }
      ];
    }
    if (status === 'quote_ready' || status === 'quote_rejected') {
      return [
        { key: 'quote', label: order.mainQuote ? '重新报价' : '去报价', style: 'primary' },
        { key: 'inspect', label: '补充预检', style: 'ghost' },
        { key: 'end', label: '结束工单', style: 'ghost' }
      ];
    }
    if (status === 'supplement_ready') {
      return [
        { key: 'supplement', label: '去报价', style: 'primary' },
        { key: 'inspect', label: '补充预检', style: 'ghost' },
        { key: 'end', label: '结束工单', style: 'ghost' }
      ];
    }
    if (status === 'quote_pending') {
      return [
        { key: 'ownerQuote', label: '发车主确认', style: 'primary', scope: 'quote' },
        { key: 'confirmFace', label: '当面确认', style: 'secondary' },
        { key: 'quote', label: '改报价', style: 'ghost' },
        { key: 'end', label: '不接受 / 结束', style: 'ghost' }
      ];
    }
    if (status === 'supplement_pending') {
      const supplement = (order.supplements || []).find((q) => q.status === 'sent');
      return [
        { key: 'ownerQuote', label: '发报价单', style: 'primary', scope: 'quote', quoteId: supplement?.id || '' },
        { key: 'confirmFace', label: '当面确认', style: 'secondary', quoteId: supplement?.id || '' },
        { key: 'rejectSupplement', label: '暂不处理', style: 'ghost' }
      ];
    }
    if (status === 'teardown_pending') {
      const actions = [{ key: 'teardown', label: '进入拆检', style: 'primary' }];
      actions.push(order.assignedToId
        ? { key: 'start', label: '开始施工', style: 'ghost' }
        : { key: 'assign', label: '派工', style: 'ghost' });
      actions.push({ key: 'end', label: '结束工单', style: 'ghost' });
      return actions;
    }
    if (status === 'assignment_pending') {
      return [
        { key: 'assign', label: '派工', style: 'primary' },
        { key: 'supplement', label: '新增项目', style: 'ghost' },
        { key: 'end', label: '结束工单', style: 'ghost' }
      ];
    }
    if (status === 'ready_to_start') {
      return [
        { key: 'start', label: '开始施工', style: 'primary' },
        { key: 'assign', label: '改派', style: 'ghost' }
      ];
    }
    if (status === 'repairing') {
      return [
        { key: 'workEvidence', label: '施工留证', style: 'primary' },
        { key: 'complete', label: '完工送检', style: 'secondary' },
        { key: 'supplement', label: '新增报价单', style: 'ghost' }
      ];
    }
    if (status === 'rework') {
      return [
        { key: 'workEvidence', label: '返工留证', style: 'primary' },
        { key: 'complete', label: '返工送检', style: 'secondary' },
        { key: 'supplement', label: '新增项目', style: 'ghost' }
      ];
    }
    if (status === 'quality_pending') {
      return [
        { key: 'quality', label: '竣工检验', style: 'primary' },
        { key: 'supplement', label: '新增报价单', style: 'ghost' }
      ];
    }
    if (status === 'completion_pending') {
      return [
        { key: 'completion', label: '竣工检验', style: 'primary' },
        { key: 'settlement', label: '查看结算', style: 'secondary' }
      ];
    }
    if (status === 'settlement_pending') {
      return [
        { key: 'settlement', label: '结算收款', style: 'primary' },
        { key: 'completion', label: '竣工检验记录', style: 'secondary' }
      ];
    }
    if (status === 'paid' || status === 'diagnosis_delivery') {
      const actions = [{ key: 'handover', label: status === 'diagnosis_delivery' ? '复原提车' : '办理交车', style: 'primary' }];
      if (order.qualityStatus === 'passed') actions.push({ key: 'completion', label: '竣工检验记录', style: 'secondary' });
      return actions;
    }
    return [];
  },

  toggleMoreActions() {
    this.setData({ moreActionsOpen: !this.data.moreActionsOpen });
  },

  toggleTimeline() {
    const expanded = !this.data.timelineExpanded;
    const timeline = (this.data.order && this.data.order.timeline) || [];
    this.setData({
      timelineExpanded: expanded,
      timelineView: expanded ? timeline : timeline.slice(0, 3)
    });
  },

  onWorkflowAction(event) {
    const key = event.currentTarget.dataset.key;
    const quoteId = event.currentTarget.dataset.quoteId;
    const required = ACTION_PERMISSIONS[key];
    if (required && !ensurePermission(this, required)) return;
    if (key === 'inspect') return this.goInspect();
    if (key === 'quote') return this.goQuote();
    if (key === 'ownerQuote') {
      this.openOwnerLink({ currentTarget: { dataset: { scope: 'quote', quoteId: quoteId || '' } } });
      return;
    }
    if (key === 'confirm' || key === 'confirmFace') {
      const query = quoteId ? '&quoteId=' + quoteId : '';
      wx.navigateTo({ url: '/pages/confirm/index?id=' + this.orderId + '&mode=face' + query });
      return;
    }
    if (key === 'rejectSupplement') return this.rejectSupplement(quoteId);
    if (key === 'teardown') return this.goTeardown();
    if (key === 'supplement') return wx.navigateTo({ url: '/pages/quote/edit/index?id=' + this.orderId + '&kind=supplement' });
    if (key === 'assign') return this.openAssignment();
    if (key === 'start') return this.runWorkflowAction('startRepair', '已开工');
    if (key === 'workEvidence') return this.goWorkEvidence();
    if (key === 'complete') return this.runWorkflowAction('completeRepair', '已完工送检');
    if (key === 'quality') return wx.navigateTo({ url: '/pages/completion/index?id=' + this.orderId });
    if (key === 'completion') return wx.navigateTo({ url: '/pages/completion/index?id=' + this.orderId });
    if (key === 'settlement') return wx.navigateTo({ url: '/pages/settlement/index?id=' + this.orderId });
    if (key === 'handover') return this.goHandover();
    if (key === 'end') this.setData({ showEnd: true });
  },

  runWorkflowAction(method, successText, payload) {
    const required = METHOD_PERMISSIONS[method];
    if (required && !ensurePermission(this, required)) return;
    if (this.actionBusy) return;
    this.actionBusy = true;
    wx.showLoading({ title: '处理中', mask: true });
    api[method](this.orderId, payload).then((order) => {
      wx.hideLoading();
      this.actionBusy = false;
      this.applyOrder(order, false);
      wx.showToast({ title: successText, icon: 'success' });
    }).catch((error) => {
      wx.hideLoading();
      this.actionBusy = false;
      wx.showToast({ title: error.message || '操作失败', icon: 'none' });
    });
  },

  openAssignment() {
    if (!ensurePermission(this, PERMISSIONS.ASSIGNMENT_WRITE)) return;
    api.listEmployees().then((result) => {
      const employees = (result.employees || []).map((employee) => Object.assign({}, employee, {
        roleText: roleLabel(employee.roles)
      }));
      this.setData({ employees, showAssignment: true });
    }).catch((error) => wx.showToast({ title: error.message || '员工列表加载失败', icon: 'none' }));
  },

  closeAssignment() {
    this.setData({ showAssignment: false });
  },

  chooseEmployee(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({ showAssignment: false });
    this.runWorkflowAction('assignOrder', '已派工', id);
  },

  openQuality(passed) {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const order = this.data.order || {};
    const lines = (order.quotes || [])
      .filter((quote) => quote.status === 'confirmed')
      .reduce((result, quote) => result.concat(quote.lines || []), []);
    const definitions = buildProjectCheckDefinitions(lines);
    const projectChecks = definitions.map((project) => ({
      ...project,
      result: '',
      note: '',
      photos: []
    }));
    const dimensions = qualityDimensionsForProjects(projectChecks);
    const qualityChecks = Object.keys(QUALITY_CHECK_LABELS).map((key) => ({
      key,
      label: QUALITY_CHECK_LABELS[key],
      result: dimensions[key] === false ? 'na' : '',
      note: dimensions[key] === false ? '本单无相关作业，无需检查' : ''
    }));
    this.setData({
      showQuality: true,
      qualityPassed: passed,
      qualityNote: '',
      qualityChecks,
      qualityProjectChecks: projectChecks,
      qualityDimensions: dimensions,
      qualityLegacyMode: projectChecks.length === 0,
      qualityPhotos: [],
      qualityUploading: false,
      fieldErrors: {},
      formErrors: [],
      formErrorVisible: false,
      qualityScrollTop: 0,
      qualityStep: passed ? 'checks' : 'note'
    });
  },

  qualityErrorTarget(index) {
    return `quality-project-${index}`;
  },

  setProjectVerify(event) {
    const index = Number(event.currentTarget.dataset.index);
    const result = event.currentTarget.dataset.value;
    const project = this.data.qualityProjectChecks[index];
    if (!project || !['passed', 'issue', 'not_checked'].includes(result)) return;
    this.setData({
      [`qualityProjectChecks[${index}].result`]: result,
      ...(result === 'passed' ? { [`qualityProjectChecks[${index}].note`]: '' } : {})
    });
  },

  onProjectVerifyNoteInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`qualityProjectChecks[${index}].note`]: event.detail.value });
  },

  // 把尚未点选的项目一次记为正常；已点选为异常 / 未执行的项目保持不变
  setAllProjectsPassed() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const patch = {};
    this.data.qualityProjectChecks.forEach((item, index) => {
      if (item.result) return;
      patch[`qualityProjectChecks[${index}].result`] = 'passed';
      patch[`qualityProjectChecks[${index}].note`] = '';
    });
    if (Object.keys(patch).length) this.setData(patch);
  },

  jumpQualityStep(event) {
    const step = event.currentTarget.dataset.step;
    const found = this.data.qualitySteps.some((item) => item.key === step);
    if (!found) return;
    const target = `quality-${step}`;
    this.setData({ qualityStep: step, qualityScrollTop: 0 });
    setTimeout(() => this.scrollSheetToError('.quality-sheet', target, 'qualityScrollTop'), 60);
  },

  qualityStepForTarget(target) {
    if (/^quality-project-|^quality-na-|^quality-checks|^quality-photos/.test(target)) return 'checks';
    return 'note';
  },

  setQualityMode(event) {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const passed = event.currentTarget.dataset.passed !== false && event.currentTarget.dataset.passed !== 'false';
    if (passed === this.data.qualityPassed) return;
    this.setData({
      qualityPassed: passed,
      qualityNote: '',
      qualityStep: passed ? 'checks' : 'note',
      fieldErrors: {},
      formErrors: [],
      formErrorVisible: false
    });
  },

  setQualityCheck(event) {
    const key = event.currentTarget.dataset.key;
    const result = event.currentTarget.dataset.value;
    const qualityChecks = this.data.qualityChecks.map((item) => item.key === key
      ? Object.assign({}, item, { result, note: result === 'passed' ? '' : item.note })
      : item);
    this.setData({ qualityChecks });
    if (result !== 'na') validation.clearFieldError(this, `na_${key}`);
  },

  onQualityCheckNote(event) {
    const key = event.currentTarget.dataset.key;
    const note = event.detail.value;
    this.setData({
      qualityChecks: this.data.qualityChecks.map((item) => item.key === key ? Object.assign({}, item, { note }) : item)
    });
    if (note.trim()) validation.clearFieldError(this, `na_${key}`);
  },

  allQualityPhotos() {
    if (!this.data.qualityLegacyMode) {
      return (this.data.qualityProjectChecks || []).reduce((result, item) => {
        return result.concat(item.photos || []);
      }, []);
    }
    return this.data.qualityPhotos || [];
  },

  qualityPhotoPayload() {
    if (this.data.qualityLegacyMode) {
      return (this.data.qualityPhotos || []).map((photo) => ({
        url: photo.url,
        evidenceKind: 'quality',
        caption: ''
      }));
    }
    return (this.data.qualityProjectChecks || []).reduce((result, item) => {
      return result.concat((item.photos || []).map((photo) => ({
        url: photo.url,
        evidenceKind: 'quality',
        caption: '',
        quoteLineId: item.quoteLineId
      })));
    }, []);
  },

  chooseQualityPhoto(event) {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const rawIndex = event && event.currentTarget && event.currentTarget.dataset
      ? event.currentTarget.dataset.index
      : undefined;
    const projectIndex = Number(rawIndex);
    const projectMode = !this.data.qualityLegacyMode;
    if (projectMode && !(Number.isInteger(projectIndex) && projectIndex >= 0 && this.data.qualityProjectChecks[projectIndex])) return;
    wx.chooseMedia({
      count: 6,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const photos = (res.tempFiles || []).map((file, index) => ({
          clientId: `q_${Date.now()}_${index}`,
          localPath: file.tempFilePath,
          previewUrl: file.tempFilePath,
          url: '',
          saved: false,
          uploading: true,
          uploadError: false
        }));
        if (projectMode) {
          const current = (this.data.qualityProjectChecks[projectIndex] || {}).photos || [];
          this.setData({ [`qualityProjectChecks[${projectIndex}].photos`]: current.concat(photos) });
        } else {
          this.setData({ qualityPhotos: (this.data.qualityPhotos || []).concat(photos) });
        }
        photos.forEach((photo) => {
          api.uploadImage(photo.localPath, 'quality').then((uploaded) => {
            this.updateQualityPhoto(photo.clientId, {
              url: uploaded.url,
              previewUrl: uploaded.previewUrl || uploaded.url,
              uploading: false,
              uploadError: false
            }, projectMode ? projectIndex : undefined);
          }).catch(() => this.updateQualityPhoto(photo.clientId, { uploading: false, uploadError: true }, projectMode ? projectIndex : undefined));
        });
      }
    });
  },

  updateQualityPhoto(clientId, patch, projectIndex) {
    if (Number.isInteger(projectIndex) && !this.data.qualityLegacyMode) {
      const item = this.data.qualityProjectChecks[projectIndex];
      if (!item) return;
      this.setData({
        [`qualityProjectChecks[${projectIndex}].photos`]: (item.photos || []).map((photo) => photo.clientId === clientId
          ? Object.assign({}, photo, patch)
          : photo)
      });
    } else {
      this.setData({
        qualityPhotos: (this.data.qualityPhotos || []).map((photo) => photo.clientId === clientId
          ? Object.assign({}, photo, patch)
          : photo)
      });
    }
    if (patch.uploadError === false && patch.uploading === false) validation.clearFieldError(this, 'qualityPhotoFailed');
  },

  removeQualityPhoto(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const clientId = dataset.id;
    if (!this.data.qualityLegacyMode && dataset.index !== undefined) {
      const projectIndex = Number(dataset.index);
      const item = this.data.qualityProjectChecks[projectIndex];
      if (!item) return;
      this.setData({
        [`qualityProjectChecks[${projectIndex}].photos`]: (item.photos || []).filter((photo) => photo.clientId !== clientId)
      });
    } else {
      this.setData({ qualityPhotos: (this.data.qualityPhotos || []).filter((photo) => photo.clientId !== clientId) });
    }
    validation.clearFieldError(this, 'qualityPhotoFailed');
  },

  closeQuality() {
    this.setData({ showQuality: false });
    validation.closeErrors(this);
  },

  // ---------- 悬浮 AI 对话框：质检核验 ----------
  onAssistantOpen() {
    this.setData({ assistantContext: this.buildAssistantContext() });
  },

  // 对话加载完成后把每条回复的应用结果接回来：重新进入页面仍能处理待选择的冲突与撤回。
  onAssistantLoaded(event) {
    const messages = ((event && event.detail) || {}).messages || [];
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    messages.forEach((message) => {
      if (!message || !message.id || !message.applied) return;
      this.assistantSummaries[message.id] = message.applied;
      this.assistantConflicts[message.id] = message.applied.conflicts || [];
      // 撤回快照随回复存回来：重新进入页面后「撤回这次改动」仍然可用。
      if (message.applied.undo) this.assistantUndo[message.id] = message.applied.undo;
    });
  },

  // 本节点全部质检项目连同当前结论一起给模型：已有结论也要照实给，不一致由页面处理。
  buildAssistantContext() {
    return {
      plate: (this.data.order || {}).plateNumber || '',
      items: (this.data.qualityProjectChecks || []).map((item) => ({
        name: item.name,
        checklistKey: item.quoteLineId,
        status: item.result || '',
        note: String(item.note || '').slice(0, 200)
      }))
    };
  },

  async onAssistantApply(event) {
    if (!this.data.showQuality || !this.data.qualityPassed) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const result = detail.result || {};
    // 店员要求撤回上一次的改动：按那次的快照恢复，本次回复只说明撤回结果。
    if (result.intent === 'undo') {
      const targetId = this.latestUndoableMessage();
      if (!targetId) {
        this.pushAssistantApplied(messageId, { skippedText: '这次没有需要撤回的改动' });
        return;
      }
      const outcome = await this.undoAssistantApply(targetId);
      this.pushAssistantApplied(messageId, {
        undoneText: outcome.done
          ? `已撤回上一次改动：${outcome.names.join('、') || '相关记录已恢复原样'}`
          : outcome.reason
      }, outcome.done ? 'undo' : undefined);
      return;
    }
    const applied = await this.applyAssistantDraft(result, Array.isArray(detail.photos) ? detail.photos : [], messageId);

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({ seq: this.assistantSeq, messageId }, applied.summary);
    this.assistantSummaries = this.assistantSummaries || {};
    this.assistantConflicts = this.assistantConflicts || {};
    this.assistantUndo = this.assistantUndo || {};
    this.assistantSummaries[messageId] = summary;
    this.assistantConflicts[messageId] = applied.conflicts;
    if (summary.undo) this.assistantUndo[messageId] = summary.undo;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.orderId, {
      messageId: messageId || undefined,
      fields: applied.fields,
      items: applied.items,
      custom: applied.custom,
      summary
    }).catch(() => {});
  },

  // 店员对「与原来不一致」的结论做出选择：采用新结论才写回，保留原结论只更新状态。
  async onAssistantResolve(event) {
    if (!this.data.showQuality || !this.data.qualityPassed) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const list = (this.assistantConflicts || {})[messageId] || [];
    const conflict = list.find((entry) => entry.id === detail.conflictId);
    if (!conflict || conflict.status !== 'pending') return;

    if (detail.decision === 'accept') {
      const blocked = this.applyAssistantConflict(conflict, messageId);
      if (blocked) {
        wx.showToast({ title: blocked, icon: 'none' });
        return;
      }
      conflict.status = 'accepted';
    } else {
      conflict.status = 'kept';
    }

    this.assistantSeq = (this.assistantSeq || 0) + 1;
    const summary = Object.assign({}, (this.assistantSummaries || {})[messageId] || {}, {
      seq: this.assistantSeq,
      messageId,
      conflicts: list
    });
    // 采用新结论也记进这条回复的撤回快照：撤回后回到原来的结论。
    const undo = this.assistantUndoOf(messageId);
    if (detail.decision === 'accept' && undoHasChanges(undo)) {
      summary.undoable = true;
      summary.undo = undo;
    }
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.orderId, {
      messageId: messageId || undefined,
      event: 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
  },

  // 采用新结论：写回对应质检项目的核验结果与说明；写不回去时返回原因。
  applyAssistantConflict(conflict, messageId) {
    const undo = this.assistantUndoOf(messageId || '');
    // 质检备注与已有内容不一致时，采用新内容接在原备注后面。
    if (conflict.kind === 'field' || conflict.field === 'qualityNote') {
      const value = String(conflict.value || '').trim();
      if (!value) return '这条内容已失效';
      rememberUndoField(undo, 'qualityNote', this.data.qualityNote || '');
      const current = String(this.data.qualityNote || '').trim();
      this.setData({ qualityNote: current ? `${current}；${value}` : value });
      return '';
    }
    const index = this.qualityCheckIndexOf(conflict);
    if (index < 0) return '质检项目已不在清单里';
    const result = conflict.result === 'passed' || conflict.result === 'issue' ? conflict.result : '';
    if (!result) return '这条内容已失效';
    const item = this.data.qualityProjectChecks[index];
    rememberUndoItem(undo, this.qualityUndoItem(item));
    this.setData({
      [`qualityProjectChecks[${index}].result`]: result,
      [`qualityProjectChecks[${index}].note`]: result === 'passed' ? '' : String(conflict.note || '').slice(0, 300)
    });
    return '';
  },

  qualityCheckIndexOf(target) {
    // 草稿条目用 key，冲突记录用 checklistKey，两种来源都要认。
    const key = String((target && (target.checklistKey || target.key)) || '');
    if (key) {
      const byKey = this.data.qualityProjectChecks.findIndex((item) => item.quoteLineId === key);
      if (byKey >= 0) return byKey;
    }
    const name = String((target && target.name) || '').trim();
    return name ? this.data.qualityProjectChecks.findIndex((item) => item.name === name) : -1;
  },

  // 把对话框草稿落到质检页：结论先写、改判与删除只动被点名项、清单外发现进备注、照片按所属施工项目挂到对应行（老工单留在本轮质检照片）。
  async applyAssistantDraft(result, photos, messageId) {
    const applier = createApplier({ photos });
    const undo = this.assistantUndoOf(messageId || '');
    const patch = {};
    const receipts = [];

    (result.items || []).forEach((draft) => {
      const index = this.qualityCheckIndexOf(draft);
      // 对不上本次质检项目的发现不丢弃：在对话里点名，让店员另行确认。
      if (index < 0) {
        applier.addReview(`${draft.name}（不在本次质检项目里，需另行确认）`);
        return;
      }
      const item = this.data.qualityProjectChecks[index];
      const next = draft.status === 'passed' || draft.status === 'issue' ? draft.status : '';
      if (!next) return;
      const current = item.result || '';
      const photo = applier.photoAt(draft.sourceIndex);
      const nextLabel = QUALITY_RESULT_LABELS[next] || next;
      applier.item({
        name: item.name,
        checklistKey: item.quoteLineId,
        state: !current ? 'blank' : (current === next ? 'same' : 'conflict'),
        result: next,
        note: String(draft.note || '').slice(0, 300),
        photo,
        currentText: `原来的质检结论是「${QUALITY_RESULT_LABELS[current] || current}」${item.note ? `，说明「${item.note}」` : ''}`.slice(0, 200),
        nextText: `${applier.originOf(draft.sourceIndex)}，结论是「${nextLabel}」${draft.note ? `，说明「${draft.note}」` : ''}`.slice(0, 200),
        line: `${item.name}（${nextLabel}${draft.note ? `，${draft.note}` : ''}）`,
        review: draft.requiresReview ? `${item.name}（AI 结论，请过目）` : '',
        evidence: next === 'issue' && photo ? `${item.name}现场照片` : '',
        fillBlank: () => {
          if (!String(item.note || '').trim() && draft.note) {
            rememberUndoItem(undo, this.qualityUndoItem(item));
            patch[`qualityProjectChecks[${index}].note`] = String(draft.note).slice(0, 300);
          }
        },
        write: () => {
          rememberUndoItem(undo, this.qualityUndoItem(item));
          patch[`qualityProjectChecks[${index}].result`] = next;
          patch[`qualityProjectChecks[${index}].note`] = next === 'passed' ? '' : String(draft.note || '').slice(0, 300);
        }
      });
    });

    // 改判：只动被点名的那一项，没点名的核验项目保持原样。
    (result.corrections || []).forEach((fix) => {
      if (!fix || fix.kind === 'field') return;
      const index = this.qualityCheckIndexOf(fix);
      if (index < 0) {
        applier.addSkipped(`${fix.name || '质检项目'}（不在本次质检项目里，未改判）`);
        return;
      }
      const item = this.data.qualityProjectChecks[index];
      const before = this.qualityCheckRecord(item);
      const rawStatus = String(fix.status || fix.result || '');
      const nextResult = rawStatus === 'passed' || rawStatus === 'issue' ? rawStatus : before.result;
      const rawNote = String(fix.note || '').slice(0, 300);
      const nextNote = nextResult === 'passed' ? '' : (rawNote || before.note);
      if (nextResult === before.result && nextNote === before.note) {
        applier.addSkipped(`${item.name}（与页面记录一致，未改动）`);
        return;
      }
      rememberUndoItem(undo, this.qualityUndoItem(item));
      patch[`qualityProjectChecks[${index}].result`] = nextResult;
      patch[`qualityProjectChecks[${index}].note`] = nextNote;
      receipts.push(correctionReceipt(
        'correct',
        item.name,
        this.qualityRecordText(before),
        this.qualityRecordText({ result: nextResult, note: nextNote }),
        fix.reason
      ));
    });

    // 删除：清空被点名那一项的核验结论与说明，项目本身保留在清单里。
    (result.removals || []).forEach((entry) => {
      if (!entry || entry.kind === 'field') return;
      const index = this.qualityCheckIndexOf(entry);
      if (index < 0) {
        applier.addSkipped(`${entry.name || '质检项目'}（不在本次质检项目里）`);
        return;
      }
      const item = this.data.qualityProjectChecks[index];
      const before = this.qualityCheckRecord(item);
      if (!before.result && !before.note) {
        applier.addSkipped(`${item.name}（页面本来就没有结论）`);
        return;
      }
      rememberUndoItem(undo, this.qualityUndoItem(item));
      patch[`qualityProjectChecks[${index}].result`] = '';
      patch[`qualityProjectChecks[${index}].note`] = '';
      receipts.push(correctionReceipt('remove', item.name, this.qualityRecordText(before), '已清空这一项的核验结论', entry.reason));
    });

    // 清单之外的发现并进质检备注：空白直接写，已有备注时生成待选，不覆盖。
    const findings = (result.custom || [])
      .map((entry) => `${entry.name}${entry.note ? `（${entry.note}）` : ''}`)
      .filter(Boolean);
    if (findings.length) {
      const text = `清单外发现：${findings.join('；')}`;
      applier.field({
        label: '质检备注',
        key: 'qualityNote',
        value: text,
        current: this.data.qualityNote,
        write: (value) => {
          rememberUndoField(undo, 'qualityNote', this.data.qualityNote || '');
          const current = String(this.data.qualityNote || '').trim();
          patch.qualityNote = current ? `${current}；${value}` : value;
        }
      });
    }

    // 这次发来的照片按所属施工项目挂到对应项目行，已存在的按 url 去重。
    if (this.data.qualityLegacyMode) {
      const nextPhotos = (this.data.qualityPhotos || []).slice();
      let added = 0;
      (photos || []).forEach((photo) => {
        if (!photo || !photo.url) return;
        if (nextPhotos.some((entry) => entry.url === photo.url)) return;
        nextPhotos.push({
          clientId: 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          isNew: true,
          saved: false,
          uploading: false,
          uploadError: false
        });
        rememberUndoPhoto(undo, photo.url);
        added += 1;
      });
      if (added) {
        patch.qualityPhotos = nextPhotos;
        applier.addEvidence(`其余 ${added} 张照片已留在本轮质检照片`);
      }
    } else {
      const projectPhotos = new Map();
      const seenUrls = new Set();
      (this.data.qualityProjectChecks || []).forEach((item) => {
        (item.photos || []).forEach((photo) => seenUrls.add(photo.url));
      });
      const photosOf = (index) => {
        if (!projectPhotos.has(index)) {
          projectPhotos.set(index, ((this.data.qualityProjectChecks[index] || {}).photos || []).slice());
        }
        return projectPhotos.get(index);
      };
      const attachPhoto = (index, photo) => {
        if (!photo || !photo.url || seenUrls.has(photo.url)) return;
        const item = this.data.qualityProjectChecks[index];
        if (!item) return;
        const list = photosOf(index);
        list.push({
          clientId: 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          url: photo.url,
          previewUrl: photo.previewUrl || photo.url,
          isNew: true,
          saved: false,
          uploading: false,
          uploadError: false
        });
        seenUrls.add(photo.url);
        rememberUndoPhoto(undo, photo.url);
        applier.addEvidence(`${item.name}质检照片`);
      };
      const rawPhotos = Array.isArray(photos) ? photos : [];
      const attachedRaw = new Set();
      let unmatched = 0;
      (result.photos || []).forEach((entry) => {
        const raw = applier.photoAt(entry && entry.sourceIndex);
        if (!raw || !raw.url) return;
        attachedRaw.add(raw);
        let index = this.qualityCheckIndexOf(entry);
        if (index < 0) {
          const sourceMatch = (result.items || []).concat(result.corrections || [])
            .find((item) => item && Number(item.sourceIndex) === Number(entry.sourceIndex));
          if (sourceMatch) index = this.qualityCheckIndexOf(sourceMatch);
        }
        if (index < 0 && (this.data.qualityProjectChecks || []).length === 1) index = 0;
        if (index < 0) {
          unmatched += 1;
          return;
        }
        attachPhoto(index, raw);
      });
      rawPhotos.forEach((raw, rawIndex) => {
        if (!raw || !raw.url || attachedRaw.has(raw)) return;
        const sourceMatch = (result.items || []).concat(result.corrections || [])
          .find((item) => item && Number(item.sourceIndex) === rawIndex + 1);
        let index = sourceMatch ? this.qualityCheckIndexOf(sourceMatch) : -1;
        if (index < 0 && (this.data.qualityProjectChecks || []).length === 1) index = 0;
        if (index < 0) {
          unmatched += 1;
          return;
        }
        attachPhoto(index, raw);
      });
      projectPhotos.forEach((list, index) => {
        patch[`qualityProjectChecks[${index}].photos`] = list;
      });
      if (unmatched) applier.addSkipped(`有 ${unmatched} 张照片没对应到质检项目，未挂到项目`);
    }

    applier.addNextSteps(result.nextSteps);
    applier.addUnclear(result.unclear);
    const outcome = applier.result();
    outcome.summary.corrections = receipts;
    const counts = { fields: outcome.fields.length, items: outcome.items.length, custom: outcome.custom.length, photos: (photos || []).length };
    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, resolve));
    }
    return {
      fields: outcome.fields,
      items: outcome.items,
      custom: outcome.custom,
      conflicts: outcome.conflicts,
      // 进度盘点按落地之后的状态算：这次做了什么、还缺什么、为什么还不能进入竣工。
      summary: this.withAssistantProgress(attachUndo(outcome.summary, undo), counts)
    };
  },

  // ---------- 对话框进度盘点：这次做了什么、还缺什么、为什么还不能进入竣工 ----------
  // 缺口口径与质检页「确认提交（合格）」的校验一致，只是不改页面状态、不弹面板。
  assistantGaps() {
    const gaps = [];
    const order = this.data.order || {};
    if (order.qualityStatus === 'passed') return gaps;
    if (!this.data.qualityPassed) {
      gaps.push({ blocking: true, text: '当前填写的是「不合格 · 退回返工」：对话框只在质检合格时提醒并推进到竣工' });
      return gaps;
    }
    const names = (list) => list.slice(0, 5).join('、') + (list.length > 5 ? ' 等' : '');
    if (this.data.qualityLegacyMode) {
      // 没有逐项核验项目的老工单按维度的合格 / 不适用核验。
      const unchecked = [];
      const naWithoutNote = [];
      (this.data.qualityChecks || []).forEach((item) => {
        const label = item.label || item.key;
        if (!item.result) unchecked.push(label);
        else if (item.result === 'na' && !String(item.note || '').trim()) naWithoutNote.push(label);
      });
      if (unchecked.length) {
        gaps.push({ blocking: true, text: `核验项未选择合格或不适用 ${unchecked.length} 项（${names(unchecked)}）` });
      }
      if (naWithoutNote.length) {
        gaps.push({ blocking: true, text: `选择「不适用」未填原因 ${naWithoutNote.length} 项（${names(naWithoutNote)}）` });
      }
    } else {
      const unchecked = [];
      const issues = [];
      const issueWithoutNote = [];
      (this.data.qualityProjectChecks || []).forEach((item) => {
        if (!item.result) unchecked.push(item.name);
        else if (item.result !== 'passed') {
          issues.push(item.name);
          if (!String(item.note || '').trim()) issueWithoutNote.push(item.name);
        }
      });
      if (unchecked.length) {
        gaps.push({ blocking: true, text: `复验结果未选择 ${unchecked.length} 项（${names(unchecked)}）` });
      }
      if (issues.length) {
        gaps.push({
          blocking: true,
          text: `复验未通过 ${issues.length} 项（${names(issues)}）：需返工后重新质检，未全部合格不能进入竣工`
        });
      }
      if (issueWithoutNote.length) {
        gaps.push({ blocking: true, text: `异常项未写实际情况与处理 ${issueWithoutNote.length} 项（${names(issueWithoutNote)}）` });
      }
    }
    const photos = this.allQualityPhotos();
    if (photos.some((photo) => photo.uploading)) gaps.push({ blocking: true, text: '质检照片还在上传，传完再提交' });
    if (photos.some((photo) => photo.uploadError || !photo.url)) {
      gaps.push({ blocking: true, text: '有质检照片上传失败，请删除或重试' });
    }
    return gaps;
  },

  // 进度说明与进入竣工的按钮状态：全部合格时主动提醒提交并进入竣工。
  assistantProgress(counts) {
    const done = counts || {};
    const gaps = this.assistantGaps();
    const blocking = gaps.filter((gap) => gap.blocking);
    const order = this.data.order || {};
    const passed = order.qualityStatus === 'passed';
    const doneParts = [];
    if (done.fields) doneParts.push(`填入 ${done.fields} 项质检内容`);
    if (done.items) doneParts.push(`记录 ${done.items} 项核验结论`);
    if (done.custom) doneParts.push(`点名 ${done.custom} 项清单外发现`);
    if (done.photos) doneParts.push(`留存 ${done.photos} 张质检照片`);
    const parts = [];
    if (counts) parts.push(doneParts.length ? `这次${doneParts.join('、')}` : '这次没有可填入的内容');
    if (gaps.length) parts.push(`还缺：${gaps.map((gap) => gap.text).join('；')}`);
    if (passed) parts.push('质检已合格，可以进入竣工');
    else if (blocking.length) parts.push(`还不能进入竣工：${blocking.map((gap) => gap.text).join('；')}`);
    else parts.push('质检已全部合格，可以提交并进入竣工');
    return {
      text: parts.join('。').slice(0, 400),
      gaps,
      blocking,
      advance: Object.assign({
        status: passed ? 'done' : (blocking.length ? 'blocked' : 'ready'),
        choices: passed ? [] : (blocking.length ? ['continue'] : ['next']),
        nextLabel: '提交质检进入竣工',
        hint: passed
          ? '质检已合格，可以进入竣工'
          : (blocking.length
            ? '质检还没全部通过：补齐上面列出的缺口后再提交，未通过的项需返工后重新质检'
            : '质检已全部合格，可以提交并进入竣工')
      }, passed ? {
        nextUrl: '/pages/completion/index?id=' + this.orderId,
        nextUrlLabel: '去竣工页'
      } : {})
    };
  },

  withAssistantProgress(summary, counts) {
    const progress = this.assistantProgress(counts);
    summary.progressText = progress.text;
    summary.advance = progress.advance;
    return summary;
  },

  // 店员在对话框里要求进入下一步：先按本页校验盘点，再交由页面原有的质检提交执行。
  async onAssistantAdvance(event) {
    if (!this.data.showQuality || !this.data.qualityPassed) return;
    const detail = (event && event.detail) || {};
    const messageId = detail.messageId || '';
    const action = detail.action;
    if (action === 'continue') {
      // 只提示，不改状态：缺口仍按盘点结果留在对话框里。
      wx.showToast({ title: '继续质检：补齐上面列出的缺口后再提交', icon: 'none' });
      return;
    }
    if (action !== 'next') return;
    if (this._assistantAdvancing) return;
    this._assistantAdvancing = true;
    try {
      if ((this.data.order || {}).qualityStatus === 'passed') {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'done',
            choices: [],
            hint: '质检已合格，可以进入竣工',
            nextUrl: '/pages/completion/index?id=' + this.orderId,
            nextUrlLabel: '去竣工页'
          }
        });
        return;
      }
      if (this.assistantGaps().some((gap) => gap.blocking)) {
        this.pushAssistantApplied(messageId, {
          progressText: this.assistantProgress().text,
          advance: {
            status: 'blocked',
            choices: ['continue'],
            hint: '质检还没全部通过：补齐上面列出的缺口后再提交，未通过的项需返工后重新质检'
          }
        });
        return;
      }
      // 提交仍走页面原有的「确认提交」：核验结论、AI 判断留痕与状态推进都不变。
      this.submitQuality();
      // 页面校验没过时会留着质检面板并在页面上列明缺口，据此如实回报是否推进成功。
      const started = this.data.showQuality === false;
      this.pushAssistantApplied(messageId, {
        progressText: this.assistantProgress().text,
        advance: started
          ? {
            status: 'done',
            choices: [],
            hint: '已提交质检合格，进入竣工',
            nextUrl: '/pages/completion/index?id=' + this.orderId,
            nextUrlLabel: '去竣工页'
          }
          : { status: 'blocked', choices: ['continue'], hint: '提交没成功：请按页面提示处理后重试' }
      });
    } finally {
      this._assistantAdvancing = false;
    }
  },

  // 应用结果回到对话框并存回服务端这条回复：按钮状态随之刷新。
  pushAssistantApplied(messageId, patch, event) {
    this.assistantSeq = (this.assistantSeq || 0) + 1;
    this.assistantSummaries = this.assistantSummaries || {};
    const summary = Object.assign({}, this.assistantSummaries[messageId] || {}, patch, {
      seq: this.assistantSeq,
      messageId
    });
    this.assistantSummaries[messageId] = summary;
    this.setData({ assistantApplied: summary, assistantContext: this.buildAssistantContext() });
    api.assistantTrace(this.orderId, {
      messageId: messageId || undefined,
      event: event || 'update',
      fields: [],
      items: [],
      custom: [],
      summary
    }).catch(() => {});
    return summary;
  },

  // ---------- 改判与撤回：改完告知，随时能撤回 ----------
  assistantUndoOf(messageId) {
    this.assistantUndo = this.assistantUndo || {};
    if (!this.assistantUndo[messageId]) this.assistantUndo[messageId] = emptyUndo();
    return this.assistantUndo[messageId];
  },

  latestUndoableMessage() {
    return latestUndoable(this.assistantSummaries || {});
  },

  qualityCheckRecord(item) {
    return { result: item.result || '', note: String(item.note || '') };
  },

  qualityUndoItem(item) {
    return {
      checklistKey: item.quoteLineId || '',
      name: item.name,
      result: item.result || '',
      note: String(item.note || '')
    };
  },

  qualityRecordText(entry) {
    const parts = [];
    if (entry.result) parts.push(`结论「${QUALITY_RESULT_LABELS[entry.result] || entry.result}」`);
    if (entry.note) parts.push(`说明「${entry.note}」`);
    return parts.join('，') || '未记录';
  },

  // 撤回某条回复的改动：按快照恢复质检结论与备注，撤掉这次新增的照片。
  async undoAssistantApply(messageId) {
    const summary = (this.assistantSummaries || {})[messageId] || {};
    const snapshot = (this.assistantUndo || {})[messageId] || summary.undo || null;
    if (!snapshot) return { done: false, reason: '这条回复没有可撤回的改动', names: [] };
    if (summary.undoable === false && summary.undoneText) {
      return { done: false, reason: '这次改动已经撤回过了', names: [] };
    }
    if (!this.data.showQuality || !this.data.qualityPassed) {
      return { done: false, reason: '当前不在质检填写中，不能撤回', names: [] };
    }

    const patch = {};
    const names = [];
    (snapshot.fields || []).forEach((entry) => {
      if (!entry || entry.path !== 'qualityNote') return;
      patch.qualityNote = entry.value || '';
      names.push('质检备注');
    });
    (snapshot.items || []).forEach((entry) => {
      if (!entry) return;
      const index = this.qualityCheckIndexOf(entry);
      if (index < 0) return;
      const item = this.data.qualityProjectChecks[index];
      patch[`qualityProjectChecks[${index}].result`] = entry.result || '';
      patch[`qualityProjectChecks[${index}].note`] = entry.note || '';
      names.push(item.name);
    });
    const addedPhotos = snapshot.photoUrls || [];
    if (addedPhotos.length) {
      const currentPhotos = this.data.qualityPhotos || [];
      const nextPhotos = currentPhotos.filter((photo) => !(photo.isNew && addedPhotos.includes(photo.url)));
      if (nextPhotos.length !== currentPhotos.length) patch.qualityPhotos = nextPhotos;
      (this.data.qualityProjectChecks || []).forEach((item, index) => {
        const current = item.photos || [];
        const next = current.filter((photo) => !(photo.isNew && addedPhotos.includes(photo.url)));
        if (next.length !== current.length) patch[`qualityProjectChecks[${index}].photos`] = next;
      });
    }
    if (Object.keys(patch).length) {
      await new Promise((resolve) => this.setData(patch, resolve));
    }
    this.pushAssistantApplied(messageId, {
      undoable: false,
      undoneText: `已撤回：${names.length ? names.join('、') : '相关记录已恢复原样'}`
    }, 'undo');
    return { done: true, names };
  },

  // 店员在对话里点「撤回这次改动」。
  async onAssistantUndo(event) {
    const messageId = ((event && event.detail) || {}).messageId || '';
    if (!messageId || !this.data.showQuality || !this.data.qualityPassed) return;
    const outcome = await this.undoAssistantApply(messageId);
    wx.showToast({
      title: outcome.done ? '已撤回这次改动' : outcome.reason,
      icon: 'none'
    });
  },

  onQualityInput(event) {
    this.setData({ qualityNote: event.detail.value });
    validation.clearFieldError(this, 'qualityNote');
  },

  closeFormErrors() {
    validation.closeErrors(this);
  },

  locateFormError(event) {
    const error = event.detail || event.currentTarget.dataset.error;
    if (!error) return;
    validation.closeErrors(this);
    if (String(error.target).startsWith('quality-')) {
      const step = this.qualityStepForTarget(error.target);
      const scroll = () => this.scrollSheetToError('.quality-sheet', error.target, 'qualityScrollTop');
      if (step !== this.data.qualityStep) {
        this.setData({ qualityStep: step }, () => setTimeout(scroll, 80));
      } else {
        scroll();
      }
    } else if (String(error.target).startsWith('end-')) {
      this.scrollSheetToError('.end-sheet', error.target, 'endScrollTop');
    } else {
      validation.locate(this, error);
    }
  },

  scrollSheetToError(sheetSelector, target, scrollKey) {
    const query = wx.createSelectorQuery().in(this);
    query.select(sheetSelector).boundingClientRect();
    query.select(sheetSelector).scrollOffset();
    query.select('#' + target).boundingClientRect();
    query.exec((res) => {
      const sheetRect = res && res[0];
      const offset = res && res[1];
      const targetRect = res && res[2];
      if (!sheetRect || !targetRect) return;
      const current = offset && offset.scrollTop ? offset.scrollTop : 0;
      this.setData({ [scrollKey]: Math.max(current + targetRect.top - sheetRect.top - 18, 0), formErrorFocus: target });
      if (this.__sheetFocusTimer) clearTimeout(this.__sheetFocusTimer);
      this.__sheetFocusTimer = setTimeout(() => this.setData({ formErrorFocus: '' }), 2200);
    });
  },

  submitQuality() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const passed = this.data.qualityPassed;
    const errors = [];
    const add = (key, label, message, target) => errors.push({ key, label, message, target });
    if (!passed && !this.data.qualityNote.trim()) {
      add('qualityNote', '返工原因', '请填写不合格原因，便于施工人员返工', 'quality-note');
    }
    if (passed) {
      if (this.data.qualityLegacyMode) {
        this.data.qualityChecks.forEach((item) => {
          if (!item.result) {
            add(item.key, item.label, '请选择核验合格或不适用', `quality-na-${item.key}`);
          } else if (item.result === 'na' && !item.note.trim()) {
            add(`na_${item.key}`, item.label, '选择“不适用”后必须填写原因', `quality-na-${item.key}`);
          }
        });
      } else {
        this.data.qualityProjectChecks.forEach((item, index) => {
          const target = this.qualityErrorTarget(index);
          if (!item.result) {
            add(`project_${item.quoteLineId}`, item.name, '请选择本项目复验结果', target);
          } else if (item.result !== 'passed' && !String(item.note || '').trim()) {
            add(`project_${item.quoteLineId}`, item.name, '异常或未执行时，请填写实际情况和后续处理', target);
          } else if (item.result !== 'passed') {
            add(`project_${item.quoteLineId}`, item.name, '复验未正常，请先返工或按实际情况处理', target);
          }
        });
      }
      const allPhotos = this.allQualityPhotos();
      const photoTarget = (predicate) => {
        if (this.data.qualityLegacyMode) return 'quality-photos';
        const index = (this.data.qualityProjectChecks || [])
          .findIndex((item) => (item.photos || []).some(predicate));
        return index >= 0 ? this.qualityErrorTarget(index) : 'quality-checks';
      };
      if (allPhotos.some((photo) => photo.uploading)) {
        add('qualityUploading', '质检照片', '照片正在上传，请稍候', photoTarget((photo) => photo.uploading));
      }
      if (allPhotos.some((photo) => photo.uploadError || !photo.url)) {
        add('qualityPhotoFailed', '质检照片', '请删除上传失败的照片或重新选择', photoTarget((photo) => photo.uploadError || !photo.url));
      }
    }
    if (errors.length) {
      const firstStep = this.qualityStepForTarget(errors[0].target);
      this.setData({ qualityStep: firstStep, qualityScrollTop: 0 });
      return validation.showErrors(this, errors, { title: '质检资料待完善', toast: false, locate: false });
    }
    this.setData({ showQuality: false });
    this.runWorkflowAction('qualityCheck', passed ? '质检合格' : '已退回返工', {
      passed,
      note: passed ? this.data.qualityNote.trim() : '',
      reason: passed ? '' : this.data.qualityNote.trim(),
      checks: passed ? this.data.qualityChecks.reduce((result, item) => {
        result[item.key] = { result: item.result || 'na', note: item.note.trim() };
        return result;
      }, {}) : {},
      ...(passed && !this.data.qualityLegacyMode ? {
        projectChecks: this.data.qualityProjectChecks.map((item) => ({
          quoteLineId: item.quoteLineId,
          result: item.result,
          note: String(item.note || '').trim()
        }))
      } : {}),
      photos: passed ? this.qualityPhotoPayload() : []
    });
  },

  rejectSupplement(quoteId) {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    const targetId = quoteId || ((this.data.supplements || []).find((q) => q.status === 'sent') || {}).id;
    wx.showModal({
      title: '本次不处理报价单',
      editable: true,
      placeholderText: '可填写原因，如：客户要求后续观察',
      confirmText: '记录拒绝',
      success: (res) => {
        if (!res.confirm) return;
        const reason = (res.content || '').trim() || '车主本次不处理，后续观察';
        api.rejectQuote(this.orderId, targetId, reason).then((order) => {
          this.applyOrder(order, false);
          wx.showToast({ title: '已记录，不计入结算', icon: 'none' });
        }).catch((error) => wx.showToast({ title: error.message || '操作失败', icon: 'none' }));
      }
    });
  },

  onEndReasonInput(event) {
    this.setData({ endReason: event.detail.value });
    validation.clearFieldError(this, 'endReason');
  },

  closeEnd() {
    this.setData({ showEnd: false });
    validation.closeErrors(this);
  },

  submitEnd() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const reason = this.data.endReason.trim();
    if (!reason) {
      return validation.showErrors(this, [{
        key: 'endReason',
        label: '结束原因',
        message: '请填写结束原因，便于后续追溯',
        target: 'end-reason'
      }], { title: '结束原因待填写', toast: false, locate: false });
    }
    wx.showModal({
      title: '确认结束这张工单？',
      content: '无收费诊断/拆检时可直接结束；有未结诊断/拆检费时，请先到结算页单独收款。',
      confirmText: '结束工单',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ showEnd: false });
        this.runWorkflowAction('endOrder', '工单已结束', {
          reason,
          endType: this.data.order.mainQuote ? 'rejected_quote' : 'abandoned',
          settlementMode: 'none'
        });
      }
    });
  },

  goDiagnosisSettlement() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    wx.navigateTo({ url: '/pages/settlement/index?id=' + this.orderId + '&mode=diagnosis' });
  },

  noop() {},

  sendPrecheckReport() {
    if (this._sendingPrecheckReport) return;
    if (!ensurePermission(this, PERMISSIONS.ORDER_READ)) return;
    const order = this.data.order || {};
    const datasets = { currentTarget: { dataset: { scope: 'precheck' } } };
    if ((order.precheckReports || []).length) {
      this.openOwnerLink(datasets);
      return;
    }
    this._sendingPrecheckReport = true;
    this.setData({ sendingReport: true });
    wx.showLoading({ title: '发布检测报告', mask: true });
    api.publishPrecheckReport(this.orderId).then(() => {
      wx.hideLoading();
      this.refresh({ silent: true });
      this.openOwnerLink(datasets);
    }).catch((error) => {
      wx.hideLoading();
      const message = (error && error.message) || '请先补齐异常项处理结论后再发送';
      wx.showModal({
        title: '暂时无法发送检测报告',
        content: message,
        confirmText: '去处理',
        cancelText: '取消',
        success: (res) => {
          if (res.confirm) this.goPrecheckReport();
        },
        fail: () => wx.showToast({ title: message, icon: 'none', duration: 2600 })
      });
    }).finally(() => {
      wx.hideLoading();
      this._sendingPrecheckReport = false;
      this.setData({ sendingReport: false });
    });
  },

  openOwnerLink(event) {
    const requestedScope = event.currentTarget.dataset.scope;
    const scope = OWNER_SCOPE_LABELS[requestedScope] ? requestedScope : 'quote';
    if (scope === 'quote' && !(this.data.order.precheckReports || []).length) {
      this.promptPublishReport();
      return;
    }
    wx.showLoading({ title: '生成分享入口', mask: true });
    const order = this.data.order || {};
    const datasetQuoteId = event.currentTarget.dataset.quoteId || '';
    const quoteId = datasetQuoteId || (scope === 'quote' && order.mainQuote && order.mainQuote.status === 'sent'
      ? order.mainQuote.id : '');
    const picker = scope === 'quote' ? this.reportPickerForQuote(quoteId) : {};
    // 报价已经钉住报告时沿用那一份（车主看到的依据不变，避免重复发送时被静默换成另一份）；
    // 没有钉住时才用默认项。店员仍可在面板里改选其他版本并重新生成链接。
    const reportId = picker.selectedReportId || '';
    api.createOwnerLink(this.orderId, scope, quoteId, '', reportId).then((link) => {
      if (scope === 'precheck' && link.token) {
        link = Object.assign({}, link, {
          path: `/pages/owner/precheck/index?token=${encodeURIComponent(link.token)}`
        });
      }
      this.setData(Object.assign({
        ownerLink: Object.assign({}, link, { quoteId }),
        ownerLinkScope: scope,
        ownerLinkQuoteId: quoteId,
        ownerLinkTitle: OWNER_SCOPE_LABELS[scope].title,
        ownerLinkTip: OWNER_SCOPE_LABELS[scope].tip
      }, picker));
    }).catch((error) => {
      if (scope === 'quote' && this.isReportRequiredError(error)) this.promptPublishReport();
      else wx.showToast({ title: error.message || '暂时无法生成', icon: 'none' });
    })
      .finally(() => wx.hideLoading());
  },

  reportPickerForQuote(quoteId) {
    const order = this.data.order || {};
    const quote = (order.quotes || []).find((item) => item.id === quoteId)
      || (quoteId ? null : (order.mainQuote || null));
    return buildReportPicker(order, quote);
  },

  isReportRequiredError(error) {
    return !!error && (error.code === 'REPORT_REQUIRED_FOR_QUOTE'
      || /请先发布车辆检查报告/.test(error.message || ''));
  },

  promptPublishReport() {
    wx.showModal({
      title: '请先发布检查报告',
      content: '报价需要附带一份已发布的检查报告，车主才能看到报价依据。',
      confirmText: '去发布',
      cancelText: '稍后',
      success: (res) => {
        if (res.confirm) {
          wx.navigateTo({ url: '/pages/precheck-report/index?id=' + encodeURIComponent(this.orderId) });
        }
      },
      fail: () => wx.showToast({ title: '弹窗未打开，请重试', icon: 'none' })
    });
  },

  onReportChange(event) {
    const index = Number(event.detail.value);
    const report = this.data.availableReports[index];
    if (!report || this.data.ownerLinkScope !== 'quote') return;
    const quoteId = (this.data.ownerLink && this.data.ownerLink.quoteId) || this.data.ownerLinkQuoteId || '';
    this.setData({
      selectedReportIndex: index,
      selectedReportId: report.id,
      selectedReportLabel: report.scopeLabel || '',
      selectedReportPublishedAtText: report.publishedAtText || ''
    });
    api.createOwnerLink(this.orderId, 'quote', quoteId, '', report.id).then((link) => {
      this.setData({ ownerLink: Object.assign({}, link, { quoteId }) });
    }).catch((error) => {
      wx.showToast({ title: error.message || '附带报告切换失败，请重试', icon: 'none' });
    });
  },

  closeOwnerLink() {
    this.setData({ ownerLink: null });
  },

  copyOwnerPath() {
    if (!this.data.ownerLink) return;
    wx.setClipboardData({
      data: this.data.ownerLink.path,
      success: () => wx.showToast({ title: '页面路径已复制', icon: 'none' })
    });
  },

  onShareAppMessage() {
    const link = this.data.ownerLink;
    if (link) {
      return {
        title: `${(OWNER_SCOPE_LABELS[link.scope] || OWNER_SCOPE_LABELS.quote).shareTitle} · ${this.data.order.plate}`,
        path: link.path
      };
    }
    return { title: `维修工单 · ${this.data.order ? this.data.order.plate : '辙见'}`, path: '/pages/workbench/index' };
  },

  goVehicleArchive() {
    const vehicleId = this.data.order && this.data.order.vehicleId;
    if (!vehicleId) return;
    wx.navigateTo({ url: '/pages/vehicle/index?vehicleId=' + vehicleId });
  },

  goInspect() {
    const locked = !!(this.data.order && (this.data.order.deliveredAt || this.data.order.cancelledAt));
    const canEdit = !locked && !!(this.data.perm && this.data.perm.precheckWrite);
    // 完整预检同时是只读档案：无编辑权限或工单已结束时，仍允许有读权限的员工查看。
    if (!ensurePermission(this, canEdit ? PERMISSIONS.PRECHECK_WRITE : PERMISSIONS.ORDER_READ)) return;
    wx.navigateTo({ url: '/pages/inspect/index?id=' + this.orderId });
  },

  goPrecheckReport() {
    if (!this.data.order) return;
    wx.navigateTo({ url: '/pages/precheck-report/index?id=' + this.orderId });
  },

  goTeardown() {
    if (!this.data.order) return;
    if (!ensurePermission(this, PERMISSIONS.ORDER_READ)) return;
    wx.navigateTo({ url: '/pages/teardown/index?id=' + this.orderId });
  },

  // 普通报价和补充报价使用同一个编辑页；主报价确认后只能新建补充报价。
  goQuote() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    const order = this.data.order || {};
    if (order.deliveredAt || order.cancelledAt) return;
    const mainConfirmed = !!(order.mainQuote && order.mainQuote.status === 'confirmed');
    wx.navigateTo({ url: '/pages/quote/edit/index?id=' + this.orderId + (mainConfirmed ? '&kind=supplement' : '') });
  },

  // 查看某一版增项（只读）：已确认/已拒绝的那一版保持原样；需要新增费用时从报价页「新建增项」进入。
  openSupplementDetail(event) {
    const quoteId = (event && event.currentTarget && event.currentTarget.dataset.quoteId) || '';
    if (!quoteId || !this.orderId) return;
    wx.navigateTo({
      url: '/pages/quote/edit/index?id=' + encodeURIComponent(this.orderId)
        + '&kind=supplement&quoteId=' + encodeURIComponent(quoteId)
    });
  },

  // 报价发出后的补录仍走预检页，避免把历史接车证据当作可覆盖草稿。
  addPhoto() {
    this.goInspect();
  },

  goConfirm() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    wx.navigateTo({ url: '/pages/confirm/index?id=' + this.orderId + '&mode=face' });
  },

  goWorkEvidence() {
    if (!ensurePermission(this, PERMISSIONS.REPAIR_WRITE)) return;
    wx.navigateTo({ url: '/pages/work-evidence/index?id=' + this.orderId });
  },

  previewNodePhoto(event) {
    const url = event.currentTarget.dataset.url;
    const urls = (this.data.order.photos || []).map((photo) => photo.previewUrl || photo.url).filter(Boolean);
    if (url) wx.previewImage({ current: url, urls });
  },

  goHandoverStep(event) {
    const action = event.currentTarget.dataset.action;
    const order = this.data.order || {};
    if (action === 'ownerQuote') return this.openOwnerLink({ currentTarget: { dataset: { scope: 'quote', quoteId: '' } } });
    if (action === 'quote') return this.goQuote();
    if (action === 'repair') {
      if (!order.startedAt) {
        wx.pageScrollTo({ scrollTop: 0, duration: 200 });
        wx.showToast({ title: '请先在顶部完成派工和开工', icon: 'none', duration: 2400 });
        return;
      }
      return this.goWorkEvidence();
    }
    if (action === 'quality') {
      if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
      return wx.navigateTo({ url: '/pages/completion/index?id=' + this.orderId });
    }
    if (action === 'completion') {
      if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
      return wx.navigateTo({ url: '/pages/completion/index?id=' + this.orderId });
    }
    if (action === 'settlement') {
      if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
      const diagnosisMode = order.settlement && order.settlement.kind === 'diagnosis_only' ? '&mode=diagnosis' : '';
      return wx.navigateTo({ url: '/pages/settlement/index?id=' + this.orderId + diagnosisMode });
    }
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },

  goHandover() {
    const order = this.data.order || {};
    const delivered = !!order.deliveredAt || !!order.report;
    if (!delivered) {
      if (!ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
      const readiness = handoverReadiness(order);
      if (!readiness.ready) {
        wx.showToast({ title: `请先完成：${readiness.firstPending.label}`, icon: 'none', duration: 2600 });
        return;
      }
    }
    wx.navigateTo({ url: '/pages/handover/index?id=' + this.orderId });
  },

  goCaseDraft() {
    const caseId = this.data.order.caseDraftId;
    if (caseId) {
      wx.navigateTo({ url: '/pages/case/detail/index?id=' + caseId });
    } else {
      wx.switchTab({ url: '/pages/cases/index' });
    }
  },

  goCases() {
    wx.switchTab({ url: '/pages/cases/index' });
  }
});
