const api = require('../../../services/api');
const { STAGES, STAGE_LABELS } = require('../../../constants/enums');
const { formatMoney, formatDate, maskPhone } = require('../../../utils/format');
const { handlingLabel } = require('../../../constants/precheck-report');
const { buildReportPicker } = require('../../../utils/quote-report');
const { refreshPermissions, ensurePermission, can, PERMISSIONS } = require('../../../constants/permissions');

const ACTION_PERMISSIONS = {
  inspect: PERMISSIONS.PRECHECK_WRITE,
  quote: PERMISSIONS.QUOTE_WRITE,
  ownerQuote: PERMISSIONS.QUOTE_READ,
  confirm: PERMISSIONS.QUOTE_CONFIRM,
  confirmFace: PERMISSIONS.QUOTE_CONFIRM,
  rejectSupplement: PERMISSIONS.QUOTE_CONFIRM,
  supplement: PERMISSIONS.QUOTE_WRITE,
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
    tip: '车主可核对车况照片、里程油量、随车物品、诉求和已有诊断/拆检费用约定，并保存确认快照。该操作不替代后续维修报价确认。链接 30 天内有效。'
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
    tip: '车主可查看逐项施工状态、现场照片和增项变更原因，并直接确认或暂不处理增项。链接 30 天内有效。'
  },
  completion: {
    title: '发送完工验收', shareTitle: '完工验收',
    tip: '车主可查看三项完工自检、真实路试结论、质检验证和合格证有/无声明。链接 30 天内有效。'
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
    employees: [],
    workflowActions: [],
    showAssignment: false,
    showQuality: false,
    qualityPassed: true,
    qualityNote: '',
    qualityChecks: [],
    qualityPhotos: [],
    qualityUploading: false,
    workItems: [],
    workSummary: { total: 0, completed: 0, missingCount: 0 },
    nodePhotoGroups: [],
    precheckPhotos: [],
    qualityCheckViews: [],
    showEnd: false,
    endReason: '',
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
    perm: {},
    roles: [],
    roleLabel: ''
  },

  onBack() {
    wx.navigateBack();
  },

  onLoad(options) {
    this.orderId = options.id;
    if (options.id === 'new') {
      if (!ensurePermission(this, PERMISSIONS.ORDER_CREATE)) {
        this.setData({ loading: false });
        return;
      }
      wx.showLoading({ title: '正在建预检单', mask: true });
      api.createOrder().then((order) => {
        wx.hideLoading();
        wx.redirectTo({ url: '/pages/inspect/index?id=' + order.id });
      }).catch((error) => {
        wx.hideLoading();
        this.setData({ loading: false });
        wx.showToast({ title: error.message || '新建失败，请重试', icon: 'none' });
      });
    } else {
      this.refresh();
    }
  },

  onShow() {
    refreshPermissions(this);
    if (this.data.order) this.applyOrder(this.data.order);
    if (this.orderId && this.orderId !== 'new') this.refresh();
  },

  refresh() {
    refreshPermissions(this);
    if (!this.orderId) return;
    api.getOrder(this.orderId).then((order) => {
      this.applyOrder(order, false);
    }).catch(() => {
      this.setData({ loading: false });
      wx.showToast({ title: '维修单不存在', icon: 'none' });
    });
  },

  applyOrder(order) {
    refreshPermissions(this);
    const perm = this.data.perm;
    const inspectState = order.inspectState || 'none';
    const visibleStages = STAGES;
    const stageKey = STAGE_KEY_ALIAS[order.stage] || order.stage;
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
      ? order.mainQuote.lines.map((line) => Object.assign({}, line, {
          amountText: formatMoney(line.qty * line.price),
          decisionText: order.mainQuote.status === 'confirmed' ? (decisionLabels[line.decision] || '已同意') : ''
        }))
      : [];
    const showFindings = INSPECT_VISIBLE.indexOf(inspectState) > -1;
    const recordsLocked = !!order.recordsLocked || !!(order.mainQuote && ['sent', 'confirmed'].includes(order.mainQuote.status));

    const workflowActions = this.buildWorkflowActions(order);
    const amounts = order.amounts || {};
    const moneyText = (cents) => formatMoney(Number(cents || 0));
    const formattedAmounts = {
      quoteTotalText: moneyText(amounts.quoteTotal),
      discountTotalText: moneyText(Number(amounts.inspectionDiscount || 0) + Number(amounts.otherDiscount || 0)),
      paidText: moneyText(amounts.paid)
    };
    const supplements = (order.supplements || []).map((quote) => Object.assign({}, quote, {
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
    this.setData({
      workflowActions,
      canDiagnosisEnd,
      showIntakeEntry,
      supplements,
      intakeConfirmation,
      ownerPaymentNotice,
      formattedAmounts,
      workItems: evidence.workItems,
      workSummary: evidence.workSummary,
      nodePhotoGroups: evidence.nodePhotoGroups,
      precheckPhotos: evidence.precheckPhotos,
      qualityCheckViews: evidence.qualityCheckViews,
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
        timeline: (order.timeline || []).map((item) => Object.assign({}, item, {
          timeText: formatDate(item.at, true)
        }))
      }),
      stageIndex,
      visibleStages,
      inspectState,
      inspectActionLabel: order.precheckCompletedAt ? '补充预检' : '开始预检',
      showInspectAction: !!perm.precheckWrite && !order.deliveredAt && !order.cancelledAt,
      canEditIntake: !!perm.precheckWrite && !order.intakeLocked && !order.deliveredAt && !order.cancelledAt,
      canAddPhotos: !!perm.precheckWrite && !order.deliveredAt && !order.cancelledAt,
      canViewQuote: !!perm.quoteRead,
      canWriteQuote: !!perm.quoteWrite && !order.deliveredAt && !order.cancelledAt,
      canConfirmQuote: !!perm.quoteConfirm,
      canHandover: !!perm.handoverWrite,
      pendingCaption: photos.filter((photo) => !photo.caption || photo.caption === '待配文').length,
      showFindings,
      quoteStatusText,
      quoteStatusClass,
      loading: false
    });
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
      if (!work || !work.note) missing.push('施工说明');
      if (!work || !work.completedAt) missing.push('完工确认');
      if (!workPhotos.some((photo) => photo.evidenceKind === 'finish')) missing.push('完工照');
      if (supplyType === 'parts') {
        if (!workPhotos.some((photo) => photo.evidenceKind === 'new_part')) missing.push('新件照');
        if (!workPhotos.some((photo) => photo.evidenceKind === 'old_part')
          && !(work && work.oldPartsStatus === 'not_applicable' && work.oldPartsNote)) missing.push('旧件依据');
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
    const nodeDefinitions = [
      { key: 'repair', title: '施工留证', hint: '旧件、新件、装配、扭矩与完工影像', stages: ['repair'] },
      { key: 'quality', title: '质检验证', hint: '本轮功能、安全与渗漏核验影像', stages: ['quality'] },
      { key: 'delivery', title: '交车与车况', hint: '最终车况、里程及物品交接影像', stages: ['delivery'] }
    ];
    const nodePhotoGroups = nodeDefinitions.map((definition) => Object.assign({}, definition, {
      photos: photos.filter((photo) => definition.stages.includes(photo.stage))
    })).filter((group) => group.photos.length);
    const qualityCheckViews = Object.keys(QUALITY_CHECK_LABELS).map((key) => {
      const saved = order.qualityChecks && order.qualityChecks[key];
      return {
        key,
        label: QUALITY_CHECK_LABELS[key],
        result: saved ? (saved.result === 'na' ? '不适用' : '已核验合格') : '',
        note: saved ? (saved.note || '') : ''
      };
    });
    return {
      workItems,
      workSummary: {
        total: workItems.length,
        completed: workItems.filter((item) => item.completedAt).length,
        missingCount: workItems.filter((item) => item.missing.length).length
      },
      nodePhotoGroups,
      precheckPhotos: photos.filter((photo) => ['intake', 'inspect'].includes(photo.stage || 'intake')),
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
        { key: 'ownerQuote', label: '发增项确认', style: 'primary', scope: 'quote', quoteId: supplement?.id || '' },
        { key: 'confirmFace', label: '当面确认', style: 'secondary', quoteId: supplement?.id || '' },
        { key: 'rejectSupplement', label: '暂不处理', style: 'ghost' }
      ];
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
        { key: 'supplement', label: '新增增项', style: 'ghost' }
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
      return [{ key: 'quality', label: '质检', style: 'primary' }];
    }
    if (status === 'settlement_pending') {
      const declared = !!(order.finalInspection && order.finalInspection.declared);
      return [
        { key: 'settlement', label: '结算收款', style: declared ? 'primary' : 'secondary' },
        { key: 'completion', label: declared ? '竣工记录' : '竣工自检', style: declared ? 'secondary' : 'primary' }
      ];
    }
    if (status === 'paid' || status === 'diagnosis_delivery') {
      const actions = [{ key: 'handover', label: status === 'diagnosis_delivery' ? '复原提车' : '办理交车', style: 'primary' }];
      if (order.qualityStatus === 'passed') actions.push({ key: 'completion', label: '竣工记录', style: 'secondary' });
      return actions;
    }
    return [];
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
    if (key === 'supplement') return wx.navigateTo({ url: '/pages/quote/edit/index?id=' + this.orderId + '&kind=supplement' });
    if (key === 'assign') return this.openAssignment();
    if (key === 'start') return this.runWorkflowAction('startRepair', '已开工');
    if (key === 'workEvidence') return this.goWorkEvidence();
    if (key === 'complete') return this.runWorkflowAction('completeRepair', '已提交质检');
    if (key === 'quality') return this.openQuality(true);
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
      this.setData({ employees: result.employees || [], showAssignment: true });
    }).catch((error) => wx.showToast({ title: error.message || '师傅列表加载失败', icon: 'none' }));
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
    const qualityChecks = Object.keys(QUALITY_CHECK_LABELS).map((key) => ({
      key,
      label: QUALITY_CHECK_LABELS[key],
      result: 'passed',
      note: ''
    }));
    this.setData({
      showQuality: true,
      qualityPassed: passed,
      qualityNote: '',
      qualityChecks,
      qualityPhotos: [],
      qualityUploading: false
    });
  },

  setQualityCheck(event) {
    const key = event.currentTarget.dataset.key;
    const result = event.currentTarget.dataset.value;
    const qualityChecks = this.data.qualityChecks.map((item) => item.key === key
      ? Object.assign({}, item, { result, note: result === 'passed' ? '' : item.note })
      : item);
    this.setData({ qualityChecks });
  },

  onQualityCheckNote(event) {
    const key = event.currentTarget.dataset.key;
    const note = event.detail.value;
    this.setData({
      qualityChecks: this.data.qualityChecks.map((item) => item.key === key ? Object.assign({}, item, { note }) : item)
    });
  },

  chooseQualityPhoto() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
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
        this.setData({ qualityPhotos: this.data.qualityPhotos.concat(photos) });
        photos.forEach((photo) => {
          api.uploadImage(photo.localPath, 'quality').then((uploaded) => {
            this.updateQualityPhoto(photo.clientId, {
              url: uploaded.url,
              previewUrl: uploaded.previewUrl || uploaded.url,
              uploading: false,
              uploadError: false
            });
          }).catch(() => this.updateQualityPhoto(photo.clientId, { uploading: false, uploadError: true }));
        });
      }
    });
  },

  updateQualityPhoto(clientId, patch) {
    this.setData({
      qualityPhotos: this.data.qualityPhotos.map((photo) => photo.clientId === clientId
        ? Object.assign({}, photo, patch)
        : photo)
    });
  },

  removeQualityPhoto(event) {
    const clientId = event.currentTarget.dataset.id;
    this.setData({ qualityPhotos: this.data.qualityPhotos.filter((photo) => photo.clientId !== clientId) });
  },

  closeQuality() {
    this.setData({ showQuality: false });
  },

  onQualityInput(event) {
    this.setData({ qualityNote: event.detail.value });
  },

  submitQuality() {
    if (!ensurePermission(this, PERMISSIONS.QUALITY_WRITE)) return;
    const passed = this.data.qualityPassed;
    if (!passed && !this.data.qualityNote.trim()) {
      wx.showToast({ title: '请填写返工原因', icon: 'none' });
      return;
    }
    if (passed) {
      const missingNa = this.data.qualityChecks.find((item) => item.result === 'na' && !item.note.trim());
      if (missingNa) {
        wx.showToast({ title: `请填写「${missingNa.label}」不适用原因`, icon: 'none' });
        return;
      }
      if (!this.data.qualityPhotos.length) {
        wx.showToast({ title: '请至少上传一张本轮质检照片', icon: 'none' });
        return;
      }
      if (this.data.qualityPhotos.some((photo) => photo.uploading)) {
        wx.showToast({ title: '质检照片正在上传，请稍候', icon: 'none' });
        return;
      }
      if (this.data.qualityPhotos.some((photo) => photo.uploadError || !photo.url)) {
        wx.showToast({ title: '请删除上传失败的照片或重新选择', icon: 'none' });
        return;
      }
    }
    this.setData({ showQuality: false });
    this.runWorkflowAction('qualityCheck', passed ? '质检合格' : '已退回返工', {
      passed,
      note: passed ? this.data.qualityNote.trim() : '',
      reason: passed ? '' : this.data.qualityNote.trim(),
      checks: passed ? this.data.qualityChecks.reduce((result, item) => {
        result[item.key] = { result: item.result, note: item.note.trim() };
        return result;
      }, {}) : {},
      photos: passed ? this.data.qualityPhotos.map((photo) => ({
        url: photo.url,
        evidenceKind: 'quality',
        caption: ''
      })) : []
    });
  },

  rejectSupplement(quoteId) {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_CONFIRM)) return;
    const targetId = quoteId || ((this.data.supplements || []).find((q) => q.status === 'sent') || {}).id;
    wx.showModal({
      title: '本次不处理增项',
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
  },

  closeEnd() {
    this.setData({ showEnd: false });
  },

  submitEnd() {
    if (!ensurePermission(this, PERMISSIONS.SETTLEMENT_WRITE)) return;
    const reason = this.data.endReason.trim();
    if (!reason) {
      wx.showToast({ title: '请填写结束原因', icon: 'none' });
      return;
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

  goInspect() {
    if (!ensurePermission(this, PERMISSIONS.PRECHECK_WRITE)) return;
    if (this.data.order.deliveredAt || this.data.order.cancelledAt) return;
    wx.navigateTo({ url: '/pages/inspect/index?id=' + this.orderId });
  },

  goPrecheckReport() {
    if (!this.data.order) return;
    wx.navigateTo({ url: '/pages/precheck-report/index?id=' + this.orderId });
  },

  // 普通报价和增项使用同一个编辑页，确认后主报价不可覆盖。
  goQuote() {
    if (!ensurePermission(this, PERMISSIONS.QUOTE_WRITE)) return;
    if (this.data.order.deliveredAt || this.data.order.cancelledAt) return;
    wx.navigateTo({ url: '/pages/quote/edit/index?id=' + this.orderId });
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

  goHandover() {
    const delivered = !!(this.data.order && this.data.order.deliveredAt);
    if (!delivered && !ensurePermission(this, PERMISSIONS.HANDOVER_WRITE)) return;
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
