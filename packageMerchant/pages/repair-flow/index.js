const api = require('../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../utils/media-upload')
const { buildFlow } = require('./flow-machine')
const {
  REPAIR_DIAGNOSIS_TRIGGER_LABEL,
  REPAIR_DIAGNOSIS_CONFIRM_COPY,
} = require('../../../constants/repair-order')

const PHOTO_RULES = {
  exterior: { min: 4, max: 9, label: '外观照片' },
  odometer: { min: 1, max: 1, label: '里程表' },
  fuelGauge: { min: 1, max: 1, label: '油量表' },
}
const BELONGING_TEMPLATE = [
  { key: 'spareTire', label: '备胎' },
  { key: 'extinguisher', label: '灭火器' },
  { key: 'mats', label: '脚垫' },
  { key: 'etc', label: 'ETC' },
  { key: 'recorder', label: '记录仪' },
]
const INTAKE_TEXT_FIELDS = ['mileage', 'advisor', 'fuelLevel', 'exteriorNote', 'valuables', 'ownerName']
const INTERVIEW_SYMPTOMS = ['转向异响', '刹车跑偏', '怠速抖动', '漏油', '故障灯', '空调不凉']
const INTAKE_SHOT_SLOTS = [
  { key: 'exterior-0', label: '左前', group: 'exterior', index: 0 },
  { key: 'exterior-1', label: '右前', group: 'exterior', index: 1 },
  { key: 'exterior-2', label: '左后', group: 'exterior', index: 2 },
  { key: 'exterior-3', label: '右后', group: 'exterior', index: 3 },
  { key: 'odometer-0', label: '里程表', group: 'odometer', index: 0 },
  { key: 'fuelGauge-0', label: '油量表', group: 'fuelGauge', index: 0 },
]

function intakeShotsOf(form) {
  const photos = form.photos || {}
  const slots = INTAKE_SHOT_SLOTS.map((slot) => ({
    ...slot,
    url: (photos[slot.group] || [])[slot.index] || '',
  }))
  ;(photos.exterior || []).slice(4).forEach((url, offset) => {
    const index = offset + 4
    slots.push({ key: `exterior-${index}`, label: `外观 ${index + 1}`, group: 'exterior', index, url })
  })
  return slots
}

function belongingStatusOf(belongings) {
  if (!belongings.length || belongings.some((item) => typeof item.present !== 'boolean')) {
    return { label: '待确认', tagClass: 'tag--gray' }
  }
  if (belongings.some((item) => !item.present)) {
    return { label: '有缺失', tagClass: 'tag--orange' }
  }
  return { label: '全在', tagClass: 'tag--green' }
}

function interviewSymptomsOf(description) {
  const text = String(description || '')
  return INTERVIEW_SYMPTOMS.map((label) => ({ label, selected: text.includes(label) }))
}

function imageUrl(value) {
  return typeof value === 'string' ? value : String((value && value.url) || '')
}

function emptyIntakeForm() {
  return {
    mileage: '',
    advisor: '',
    fuelLevel: '',
    exteriorNote: '',
    valuables: '',
    ownerName: '',
    belongings: BELONGING_TEMPLATE.map((item) => ({ ...item, present: null })),
    photos: { exterior: [], odometer: [], fuelGauge: [] },
    signatures: { merchant: '', owner: '' },
    completedAt: '',
  }
}

function normalizeIntakeForm(view) {
  const order = view.order || {}
  const initial = order.initialState || {}
  const intake = initial.intake || {}
  const savedPhotos = initial.photos || {}
  const savedBelongings = Array.isArray(intake.belongings) ? intake.belongings : []
  const belongings = BELONGING_TEMPLATE.map((item) => {
    const saved = savedBelongings.find((row) => row.key === item.key)
    return { ...item, present: saved && typeof saved.present === 'boolean' ? saved.present : null }
  })
  savedBelongings.forEach((row) => {
    if (!BELONGING_TEMPLATE.some((item) => item.key === row.key)) belongings.push({ ...row })
  })
  const photos = {}
  Object.keys(PHOTO_RULES).forEach((group) => {
    photos[group] = (Array.isArray(savedPhotos[group]) ? savedPhotos[group] : []).map(imageUrl).filter(Boolean)
  })
  const signatures = intake.signatures || {}
  return {
    mileage: order.mileage === null || order.mileage === undefined ? '' : String(order.mileage),
    advisor: order.advisor || '',
    fuelLevel: intake.fuelLevel || '',
    exteriorNote: intake.exteriorNote || '',
    valuables: intake.valuables || '',
    ownerName: intake.ownerName || '',
    belongings,
    photos,
    signatures: {
      merchant: imageUrl(signatures.merchant),
      owner: imageUrl(signatures.owner),
    },
    completedAt: intake.completedAt || '',
  }
}

function normalizeInterviewForm(view) {
  const initial = (view.order && view.order.initialState) || {}
  const interview = initial.interview || {}
  return {
    description: interview.description || initial.ownerRequest || '',
    preliminary: interview.preliminary || '',
    route: interview.route || '',
    completedAt: interview.completedAt || '',
  }
}

function intakeLockedOf(view) {
  return (view.quotes || []).some(
    (quote) => quote.kind === 'formal' && ['issued', 'confirmed'].includes(quote.status),
  )
}

function emptyAuthorizationForm() {
  return {
    trigger: '',
    feeYuan: '',
    scope: '',
    riskNote: '',
    estimateMinutes: '',
    status: '',
    triggerLabel: '',
    quoteCode: '',
    requestedAt: '',
    requestedBy: '',
    authorizedAt: '',
    declinedAt: '',
    declineReason: '',
    feeState: '',
  }
}

function normalizeAuthorizationForm(view) {
  const auth = (((view.order || {}).initialState || {}).diagnosisAuthorization) || {}
  const fee = Number(auth.feeAmount)
  return {
    trigger: auth.trigger || '',
    feeYuan: Number.isFinite(fee) && auth.feeAmount !== undefined && auth.feeAmount !== null
      ? String(fee)
      : '',
    scope: auth.scope || '',
    riskNote: auth.riskNote || '',
    estimateMinutes: auth.estimateMinutes ? String(auth.estimateMinutes) : '',
    status: auth.status || '',
    triggerLabel: REPAIR_DIAGNOSIS_TRIGGER_LABEL[auth.trigger] || '',
    quoteCode: auth.quoteCode || '',
    requestedAt: auth.requestedAt || '',
    requestedBy: auth.requestedBy || '',
    authorizedAt: auth.authorizedAt || '',
    declinedAt: auth.declinedAt || '',
    declineReason: auth.declineReason || '',
    feeState: auth.feeState || '',
  }
}

function normalizeInspectionForm(view) {
  const issues = (view.issues || []).filter(
    (issue) => issue.source === 'detection' && issue.status !== 'rejected',
  )
  return {
    items: issues.map((issue) => ({
      key: issue.id,
      id: issue.id,
      title: issue.title || '',
      summary: issue.summary || '',
      diagnosis: issue.diagnosis || '',
      measured: (issue.measured || []).map((row, index) => ({
        key: `${issue.id}-m${index}`,
        label: row.label || '',
        value: row.value || '',
        unit: row.unit || '',
      })),
      photos: (issue.evidence || []).map(imageUrl).filter(Boolean),
    })),
  }
}

function inspectionLockedOf(view) {
  return (view.quotes || []).some(
    (quote) => quote.kind === 'formal' && quote.status !== 'cancelled',
  ) || (view.work || []).some((work) => !work.isVirtual)
}

function quoteSummaryOf(view) {
  const formal = (view.quotes || []).filter(
    (quote) => quote.kind === 'formal' && quote.status !== 'cancelled',
  )
  const quote = formal.length ? formal[formal.length - 1] : null
  if (!quote) return null
  return {
    id: quote.id,
    code: quote.code,
    status: quote.status,
    displayLabel: quote.displayLabel || '待报价',
    totalText: quote.totalText || '',
    lineCount: (quote.lines || []).length,
    entrustConfirmed: !!quote.entrustConfirmed,
  }
}

function authorizationLockedOf(view) {
  const auth = (((view.order || {}).initialState || {}).diagnosisAuthorization) || {}
  if (auth.status === 'authorized') return true
  return (view.quotes || []).some(
    (quote) => quote.kind === 'formal' && ['issued', 'confirmed'].includes(quote.status),
  ) || (view.work || []).some((work) => !work.isVirtual)
}

function feasibilitySummaryOf(view) {
  const feasibility = view.feasibility || {}
  const confirmed = (view.quotes || []).some(
    (quote) => quote.kind === 'formal' && quote.status === 'confirmed',
  )
  return {
    ready: confirmed,
    decision: feasibility.decision || '',
    label:
      feasibility.decision === 'work'
        ? '可继续施工'
        : feasibility.decision === 'restore'
          ? '须复原交车'
          : '待判断',
    conclusion: feasibility.conclusion || '',
    unperformedCount: (feasibility.unperformed || []).length,
    decidedAt: feasibility.decidedAt || '',
  }
}

function restorationSummaryOf(view) {
  const restoration = view.restoration || {}
  return {
    completed: !!restoration.completedAt,
    completedAt: restoration.completedAt || '',
    feeText: restoration.feeText || '',
    photoCount: (restoration.photos || []).length,
  }
}

function workSummaryOf(view) {
  const works = (view.work || []).filter((work) => !work.isVirtual)
  const done = works.filter((work) => work.status === 'done').length
  const working = works.filter((work) => ['working', 'rework'].includes(work.status)).length
  const evidenceCount = works.reduce((sum, work) => sum + (Number(work.evidencePhotoCount) || 0), 0)
  const assignee = (works.find((work) => work.assignee) || {}).assignee || ''
  const addonIssued = (view.quotes || []).find(
    (quote) => quote.kind === 'addon' && quote.status === 'issued',
  )
  const addonConfirmed = (view.quotes || []).filter(
    (quote) => quote.kind === 'addon' && quote.status === 'confirmed',
  )
  const addonTotal = (quote) =>
    (quote.lines || []).reduce((sum, line) => sum + (Number(line.amount) || 0), 0) +
    (Number(quote.processingFee) || 0)
  const addonQuote = addonIssued || (addonConfirmed.length ? addonConfirmed[addonConfirmed.length - 1] : null)
  return {
    total: works.length,
    done,
    working,
    assignee,
    evidenceCount,
    addonPending: !!addonIssued,
    addonTotalText: addonQuote ? `¥${addonTotal(addonQuote).toLocaleString('zh-CN')}` : '',
    label: addonIssued
      ? '增项待确认'
      : works.length && done === works.length
        ? '施工已完成'
        : working
          ? '施工中'
          : works.length
            ? '待施工'
            : '待派工',
  }
}

function inspectionSummaryOf(view) {
  const works = (view.work || []).filter((work) => !work.isVirtual)
  const done = works.filter((work) => work.status === 'done').length
  const inspection = view.finalInspection || {}
  const certificate = view.certificate || null
  const items = inspection.items || []
  const passCount = items.filter((item) => item.result === 'pass').length
  const roadTest = inspection.roadTest || {}
  return {
    worksDone: !!works.length && done === works.length,
    itemsCount: items.length,
    passCount,
    allPass: !!inspection.allPass,
    inspectedAt: inspection.inspectedAt || '',
    roadText:
      roadTest.distanceKm !== undefined && roadTest.result
        ? `${roadTest.distanceKm}km · ${roadTest.result}`
        : '',
    certificateNo: (certificate && certificate.no) || inspection.certificateNo || '',
    issuedAt: (certificate && certificate.issuedAt) || inspection.certificateIssuedAt || '',
    issuedBy: (certificate && certificate.issuedBy) || inspection.inspector || '',
    label: (certificate && certificate.no)
      ? '合格证已签发'
      : inspection.inspectedAt
        ? inspection.allPass
          ? '检验合格'
          : '存在不合格'
        : works.length && done === works.length
          ? '待检验'
          : '待完工',
  }
}

function settlementSummaryOf(view) {
  const settlement = view.settlement || {}
  const amounts = settlement.amounts || {}
  return {
    restore: (view.feasibility || {}).decision === 'restore',
    paid: !!settlement.paidAt,
    paidAt: settlement.paidAt || '',
    totalText: amounts.totalText || '¥0',
    completedCount: (settlement.completedLines || []).length,
    unperformedCount: (settlement.unperformed || []).length,
    invoiceNo: settlement.invoiceNo || '',
  }
}

function deliverySummaryOf(view) {
  const delivery = view.delivery || {}
  const delivered = view.order.status === 'delivered' || !!view.order.deliveredAt
  const warranty = delivery.warrantyCard || {}
  const followUp = delivery.followUp || {}
  return {
    delivered,
    deliveredAt: delivery.deliveredAt || view.order.deliveredAt || '',
    certificateNo: (view.certificate && view.certificate.no) || '',
    warrantyText: warranty.km ? `${warranty.km} 公里或 ${warranty.days} 日` : '',
    followUpPlannedAt: followUp.plannedAt || '',
    followUpDone: followUp.status === 'done',
  }
}

function interviewLockedOf(view) {
  const initial = (view.order && view.order.initialState) || {}
  const authorization = initial.diagnosisAuthorization || {}
  return !!(
    (view.issues || []).length ||
    (view.quotes || []).some((quote) => quote.status !== 'cancelled') ||
    (view.work || []).some((work) => !work.isVirtual) ||
    (view.delivery && view.delivery.generated) ||
    authorization.requestedAt ||
    authorization.authorizedAt
  )
}

function vehicleOf(view, flow) {
  const album = view.album || {}
  const order = view.order || {}
  const delivered = flow.nodes.some((node) => node.key === 'delivery' && node.state === 'done')
  return {
    plate: album.plate || '未登记车牌',
    meta: [
      album.modelLine || album.modelName || '',
      order.mileage !== null && order.mileage !== undefined ? `${order.mileage} km` : '',
    ]
      .filter(Boolean)
      .join(' · '),
    status: delivered ? '已交车' : '服务中',
    delivered,
  }
}

Page({
  data: {
    albumId: '',
    loading: false,
    error: '',
    flow: null,
    vehicle: null,
    activeKey: '',
    nodePickerOpen: false,
    activeNode: null,
    activeStepAnchor: '',
    intakeForm: emptyIntakeForm(),
    intakeShots: intakeShotsOf(emptyIntakeForm()),
    intakePhotoCount: 0,
    belongingStatus: belongingStatusOf(emptyIntakeForm().belongings),
    intakeEditing: true,
    intakeDirty: false,
    intakeLocked: false,
    savingIntake: false,
    uploadingGroup: '',
    signatureState: { merchant: false, owner: false },
    interviewForm: { description: '', preliminary: '', route: '', completedAt: '' },
    interviewSymptoms: interviewSymptomsOf(''),
    interviewEditing: true,
    interviewDirty: false,
    interviewLocked: false,
    savingInterview: false,
    authorizationForm: emptyAuthorizationForm(),
    authorizationLocked: false,
    authorizationDirty: false,
    savingAuthorization: false,
    authEditable: true,
    quoteSummary: null,
    feasibilitySummary: null,
    restorationSummary: null,
    workSummary: null,
    inspectionSummary: null,
    settlementSummary: null,
    deliverySummary: null,
    inspectionForm: { items: [] },
    inspectionEditing: true,
    inspectionDirty: false,
    inspectionLocked: false,
    inspEditable: false,
    savingInspection: false,
    uploadingInspectionItem: -1,
    diagnosisConfirmCopy: REPAIR_DIAGNOSIS_CONFIRM_COPY,
    bottomLeftActions: [],
    bottomRightActions: [],
  },

  onLoad(options) {
    const albumId = String((options && options.albumId) || '').trim()
    this.signaturePads = {}
    this.setData({ albumId, error: albumId ? '' : '缺少工单信息' })
  },

  onReady() {
    this.ensureSignaturePads()
  },

  onShow() {
    if (this.data.albumId) this.refresh()
  },

  async onPullDownRefresh() {
    try {
      await this.refresh()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  async refresh(options = {}) {
    const albumId = this.data.albumId
    if (!albumId || this.data.loading) return false
    this.setData({ loading: true, error: '' })
    try {
      const view = await api.fetchRepairView(albumId)
      const flow = buildFlow(view)
      const patch = {
        flow,
        vehicle: vehicleOf(view, flow),
        intakeLocked: intakeLockedOf(view),
        interviewLocked: interviewLockedOf(view),
        authorizationLocked: authorizationLockedOf(view),
        inspectionLocked: inspectionLockedOf(view),
        quoteSummary: quoteSummaryOf(view),
        feasibilitySummary: feasibilitySummaryOf(view),
        restorationSummary: restorationSummaryOf(view),
        workSummary: workSummaryOf(view),
        inspectionSummary: inspectionSummaryOf(view),
        settlementSummary: settlementSummaryOf(view),
        deliverySummary: deliverySummaryOf(view),
      }
      if (!this.data.savingAuthorization && !this.data.authorizationDirty) {
        patch.authorizationForm = normalizeAuthorizationForm(view)
      }
      if (
        !this.data.savingInspection &&
        !this.data.inspectionDirty &&
        this.data.uploadingInspectionItem < 0
      ) {
        const inspectionForm = normalizeInspectionForm(view)
        patch.inspectionForm = inspectionForm
        patch.inspectionEditing = !patch.inspectionLocked
      }
      if (options.forceIntake || (!this.data.intakeDirty && !this.data.savingIntake && !this.data.uploadingGroup)) {
        const intakeForm = normalizeIntakeForm(view)
        patch.intakeForm = intakeForm
        patch.intakeShots = intakeShotsOf(intakeForm)
        patch.intakePhotoCount = Object.values(intakeForm.photos).reduce((sum, list) => sum + list.length, 0)
        patch.belongingStatus = belongingStatusOf(intakeForm.belongings)
        patch.intakeEditing = !intakeForm.completedAt
        patch.signatureState = {
          merchant: !!intakeForm.signatures.merchant,
          owner: !!intakeForm.signatures.owner,
        }
      }
      if (options.forceInterview || (!this.data.interviewDirty && !this.data.savingInterview)) {
        const interviewForm = normalizeInterviewForm(view)
        patch.interviewForm = interviewForm
        patch.interviewSymptoms = interviewSymptomsOf(interviewForm.description)
        patch.interviewEditing = !interviewForm.completedAt
      }
      const activeKey = options.activeKey || this.data.activeKey || flow.currentKey
      this.setData(patch, () => {
        this.activateNode(activeKey, flow)
        this.ensureSignaturePads()
      })
      return true
    } catch (error) {
      const message = (error && error.message) || '加载失败'
      if (this.data.flow) wx.showToast({ title: message, icon: 'none' })
      else this.setData({ error: message })
      return false
    } finally {
      this.setData({ loading: false })
    }
  },

  activateNode(key, flow) {
    const source = flow || this.data.flow
    if (!source) return
    const node = source.nodes.find((item) => item.key === key) || source.currentNode
    this.setData(
      {
        activeKey: node.key,
        activeNode: node,
        activeStepAnchor: `repair-flow-step-${node.key}`,
      },
      () => {
        this.syncActions()
        this.ensureSignaturePads()
      },
    )
  },

  syncActions() {
    const flow = this.data.flow
    if (!flow) return
    const left = this.data.activeKey !== flow.currentKey
      ? [{ key: 'current', text: '返回当前', type: 'ghost' }]
      : []
    let right = []
    if (this.data.activeKey === 'intake') {
      if (this.intakeEditable()) {
        right = [{
          key: 'saveIntake',
          text: '保存交接单',
          disabled: this.intakeBusy(),
          loading: this.data.savingIntake,
        }]
      } else if (this.data.intakeForm.completedAt && !this.data.intakeLocked) {
        right = [{ key: 'editIntake', text: '修改交接单' }]
      }
    } else if (this.data.activeKey === 'interview') {
      if (this.interviewEditable()) {
        right = [{
          key: 'saveInterview',
          text: this.data.interviewForm.route === 'diagnosis' ? '保存并进入诊断授权' : '保存并进入报价',
          disabled: this.data.savingInterview,
          loading: this.data.savingInterview,
        }]
      } else if (this.data.interviewForm.completedAt && !this.data.interviewLocked) {
        right = [{ key: 'editInterview', text: '修改问诊' }]
      }
    } else if (this.data.activeKey === 'authorization') {
      if (this.data.authorizationForm.status === 'pending') {
        right = [{
          key: 'cancelAuthorization',
          text: '撤回授权',
          type: 'ghost',
          disabled: this.data.savingAuthorization,
          loading: this.data.savingAuthorization,
        }]
      } else if (this.canEditAuthorization()) {
        right = [{
          key: 'saveAuthorization',
          text: '发送授权给车主',
          disabled: this.data.savingAuthorization,
          loading: this.data.savingAuthorization,
        }]
      }
    } else if (this.data.activeKey === 'inspection') {
      if (this.data.inspectionEditing && !this.data.inspectionLocked) {
        right = [{
          key: 'saveInspection',
          text: '保存拆检记录',
          disabled: this.data.savingInspection || this.data.uploadingInspectionItem >= 0,
          loading: this.data.savingInspection,
        }]
      }
    } else if (this.data.activeKey === 'feasibility') {
      right = [{
        key: 'goFeasibility',
        text: this.data.feasibilitySummary && this.data.feasibilitySummary.decision
          ? '查看判断'
          : '进入判断',
      }]
    } else if (this.data.activeKey === 'restoration') {
      right = [{
        key: 'goRestoration',
        text: this.data.restorationSummary && this.data.restorationSummary.completed
          ? '查看复原记录'
          : '进入复原',
      }]
    } else if (this.data.activeKey === 'work') {
      right = [{
        key: 'goWork',
        text: this.data.workSummary && this.data.workSummary.done === this.data.workSummary.total && this.data.workSummary.total
          ? '查看施工'
          : '进入施工',
      }]
    } else if (this.data.activeKey === 'completion') {
      right = [{
        key: 'goCompletion',
        text: this.data.inspectionSummary && this.data.inspectionSummary.certificateNo
          ? '查看合格证'
          : '进入竣工检验',
      }]
    }
    this.setData({
      bottomLeftActions: left,
      bottomRightActions: right,
      authEditable: this.canEditAuthorization(),
      inspEditable: this.canEditInspection(),
    })
  },

  intakeEditable() {
    return this.data.intakeEditing && !this.data.intakeLocked
  },

  intakeBusy() {
    return this.data.savingIntake || !!this.data.uploadingGroup
  },

  interviewEditable() {
    return this.data.interviewEditing && !this.data.interviewLocked
  },

  canEditAuthorization() {
    const status = this.data.authorizationForm.status
    return !this.data.authorizationLocked && (!status || ['declined', 'cancelled'].includes(status))
  },

  onNode(event) {
    this.activateNode(event.currentTarget.dataset.key)
  },

  onOpenNodePicker() {
    if (!this.data.flow) return
    this.setData({ nodePickerOpen: true })
  },

  onCloseNodePicker() {
    this.setData({ nodePickerOpen: false })
  },

  onPickNode(event) {
    const key = event.currentTarget.dataset.key
    this.setData({ nodePickerOpen: false })
    if (key && key !== this.data.activeKey) this.activateNode(key)
  },

  noop() {},

  onGoQuote() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/quote/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  openFeasibility(focus) {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/feasibility/index?albumId=${encodeURIComponent(this.data.albumId)}&focus=${focus || ''}`,
    })
  },

  onGoFeasibility() {
    this.openFeasibility('feasibility')
  },

  onGoRestoration() {
    this.openFeasibility('restoration')
  },

  onGoWork() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/work/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onGoCompletion() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/final/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onGoSettlement() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/delivery/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onGoDelivery() {
    if (!this.data.albumId) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/delivery/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onCurrentNode() {
    if (this.data.flow) this.activateNode(this.data.flow.currentKey)
  },

  onLeftAction(event) {
    if (event.detail.key === 'current') this.onCurrentNode()
  },

  onRightAction(event) {
    const key = event.detail.key
    if (key === 'saveIntake') this.onSaveIntake()
    if (key === 'editIntake') this.onEditIntake()
    if (key === 'saveInterview') this.onSaveInterview()
    if (key === 'editInterview') this.onEditInterview()
    if (key === 'saveAuthorization') this.onRequestAuthorization()
    if (key === 'cancelAuthorization') this.onCancelAuthorization()
    if (key === 'saveInspection') this.onSaveInspection()
    if (key === 'goFeasibility') this.onGoFeasibility()
    if (key === 'goRestoration') this.onGoRestoration()
    if (key === 'goWork') this.onGoWork()
    if (key === 'goCompletion') this.onGoCompletion()
  },

  onRetry() {
    this.refresh()
  },

  /* ----------------------------- 接车交接单 ----------------------------- */

  markIntakeContentChanged(patch) {
    this.invalidateIntakeSignatures()
    this.setData({ ...patch, intakeDirty: true }, () => {
      const form = this.data.intakeForm
      this.setData({
        intakeShots: intakeShotsOf(form),
        intakePhotoCount: Object.values(form.photos).reduce((sum, list) => sum + list.length, 0),
        belongingStatus: belongingStatusOf(form.belongings),
      })
    })
  },

  onIntakeInput(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const field = event.currentTarget.dataset.field
    if (!INTAKE_TEXT_FIELDS.includes(field)) return
    this.markIntakeContentChanged({ [`intakeForm.${field}`]: event.detail.value })
  },

  onBelonging(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const index = Number(event.currentTarget.dataset.index)
    const item = this.data.intakeForm.belongings[index]
    if (!item) return
    const present = event.currentTarget.dataset.value === 'true'
    this.markIntakeContentChanged({ [`intakeForm.belongings[${index}].present`]: present })
  },

  onEditIntake() {
    if (this.data.intakeLocked || this.intakeBusy()) return
    this.invalidateIntakeSignatures()
    this.setData(
      {
        intakeEditing: true,
        intakeDirty: true,
        'intakeForm.completedAt': '',
      },
      () => {
        this.syncActions()
        this.ensureSignaturePads()
      },
    )
  },

  onPickIntakeImage(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const group = event.currentTarget.dataset.group
    const rule = PHOTO_RULES[group]
    if (!rule) return
    const current = this.data.intakeForm.photos[group] || []
    const remain = rule.max - current.length
    if (remain <= 0) return
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploadingGroup: group })
        this.syncActions()
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.map((item) => item.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.intakeForm.photos[group] || []
          this.markIntakeContentChanged({
            [`intakeForm.photos.${group}`]: latest.concat(urls).slice(0, rule.max),
          })
          if (urls.length < paths.length) wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingGroup: '' })
          this.syncActions()
        }
      },
    })
  },

  onRemoveIntakeImage(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const group = event.currentTarget.dataset.group
    const index = Number(event.currentTarget.dataset.index)
    const list = (this.data.intakeForm.photos[group] || []).slice()
    if (!PHOTO_RULES[group] || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.markIntakeContentChanged({ [`intakeForm.photos.${group}`]: list })
  },

  onPreviewIntakeImage(event) {
    const group = event.currentTarget.dataset.group
    const index = Number(event.currentTarget.dataset.index)
    const urls = this.data.intakeForm.photos[group] || []
    if (urls[index]) wx.previewImage({ current: urls[index], urls })
  },

  onIntakeShot(event) {
    if (event.currentTarget.dataset.url) this.onPreviewIntakeImage(event)
    else this.onPickIntakeImage(event)
  },

  validateIntake() {
    const form = this.data.intakeForm
    const required = [
      ['mileage', '请填写进店里程'],
      ['advisor', '请填写服务顾问'],
      ['fuelLevel', '请填写油量读数'],
      ['valuables', '请填写车内贵重物品'],
      ['ownerName', '请填写车主姓名'],
    ]
    for (const [field, message] of required) {
      if (!String(form[field] || '').trim()) {
        wx.showToast({ title: message, icon: 'none' })
        return false
      }
    }
    const mileage = Number(form.mileage)
    if (!Number.isInteger(mileage) || mileage < 0) {
      wx.showToast({ title: '进店里程需为非负整数', icon: 'none' })
      return false
    }
    if (form.belongings.some((item) => typeof item.present !== 'boolean')) {
      wx.showToast({ title: '请逐项确认随车物品有无', icon: 'none' })
      return false
    }
    for (const group of Object.keys(PHOTO_RULES)) {
      const rule = PHOTO_RULES[group]
      const count = (form.photos[group] || []).length
      if (count < rule.min || count > rule.max) {
        wx.showToast({ title: `${rule.label}需 ${rule.min === rule.max ? rule.min : `${rule.min}–${rule.max}`} 张`, icon: 'none' })
        return false
      }
    }
    if (!this.data.signatureState.merchant || !this.data.signatureState.owner) {
      wx.showToast({ title: '请完成双方签字', icon: 'none' })
      return false
    }
    return true
  },

  async onSaveIntake() {
    if (!this.intakeEditable() || this.intakeBusy() || !this.validateIntake()) return
    this.setData({ savingIntake: true })
    this.syncActions()
    wx.showLoading({ title: '上传签名中', mask: true })
    try {
      const signaturePaths = await Promise.all([this.exportSignature('merchant'), this.exportSignature('owner')])
      const uploaded = await uploadImagesBatch(signaturePaths, { skipCompress: true })
      if (uploaded.length !== 2 || uploaded.some((item) => !item.url)) throw new Error('签名上传失败')
      wx.showLoading({ title: '保存中', mask: true })
      const form = this.data.intakeForm
      const savedOrder = await api.updateRepairIntake(this.data.albumId, {
        mileage: form.mileage,
        advisor: form.advisor,
        fuelLevel: form.fuelLevel,
        exteriorNote: form.exteriorNote,
        valuables: form.valuables,
        ownerName: form.ownerName,
        belongings: form.belongings,
        photos: form.photos,
        merchantSignature: uploaded[0].url,
        ownerSignature: uploaded[1].url,
      })
      const savedIntake = (savedOrder.initialStateJson || {}).intake || {}
      const savedSignatures = savedIntake.signatures || {}
      this.setData({
        intakeDirty: false,
        intakeEditing: false,
        'intakeForm.completedAt': savedIntake.completedAt || '',
        'intakeForm.signatures.merchant': (savedSignatures.merchant || {}).url || '',
        'intakeForm.signatures.owner': (savedSignatures.owner || {}).url || '',
      })
      this.signaturePads = {}
      this.syncActions()
      const refreshed = await this.refresh({ forceIntake: true, forceInterview: true, activeKey: 'interview' })
      wx.showToast({ title: refreshed ? '交接单已保存' : '已保存，请下拉刷新', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      wx.hideLoading()
      this.setData({ savingIntake: false })
      this.syncActions()
    }
  },

  onPreviewSignature(event) {
    const role = event.currentTarget.dataset.role
    const url = this.data.intakeForm.signatures[role]
    if (url) wx.previewImage({ current: url, urls: [url] })
  },

  /* ----------------------------- 双方手写签名 ----------------------------- */

  ensureSignaturePads() {
    if (!this.intakeEditable()) {
      this.signaturePads = {}
      return
    }
    if (!this.data.flow || this.data.activeKey !== 'intake') return
    ;['merchant', 'owner'].forEach((role) => {
      if (this.signaturePads[role]) return
      wx.createSelectorQuery()
        .select(`#intake-signature-${role}`)
        .fields({ node: true, size: true })
        .exec((result) => {
          const info = result && result[0]
          if (!info || !info.node) return
          const canvas = info.node
          const context = canvas.getContext('2d')
          const windowInfo = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
          const ratio = windowInfo.pixelRatio || 1
          canvas.width = info.width * ratio
          canvas.height = info.height * ratio
          context.scale(ratio, ratio)
          this.signaturePads[role] = {
            canvas,
            context,
            width: info.width,
            height: info.height,
            drawing: false,
          }
          this.resetSignatureCanvas(role)
        })
    })
  },

  resetSignatureCanvas(role) {
    const pad = this.signaturePads[role]
    if (!pad) return
    pad.context.clearRect(0, 0, pad.width, pad.height)
    pad.context.fillStyle = '#ffffff'
    pad.context.fillRect(0, 0, pad.width, pad.height)
    pad.context.strokeStyle = '#1b2433'
    pad.context.lineWidth = 2
    pad.context.lineCap = 'round'
    pad.context.lineJoin = 'round'
  },

  invalidateIntakeSignatures() {
    ;['merchant', 'owner'].forEach((role) => {
      this.resetSignatureCanvas(role)
      this.setData({
        [`intakeForm.signatures.${role}`]: '',
        [`signatureState.${role}`]: false,
      })
    })
  },

  onClearSignature(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const role = event.currentTarget.dataset.role
    if (!['merchant', 'owner'].includes(role)) return
    this.resetSignatureCanvas(role)
    this.setData({
      [`intakeForm.signatures.${role}`]: '',
      [`signatureState.${role}`]: false,
      intakeDirty: true,
    })
  },

  onSignatureStart(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const role = event.currentTarget.dataset.role
    const pad = this.signaturePads[role]
    const touch = event.touches && event.touches[0]
    if (!pad || !touch) return
    pad.drawing = true
    pad.context.beginPath()
    pad.context.moveTo(touch.x, touch.y)
  },

  onSignatureMove(event) {
    if (!this.intakeEditable() || this.intakeBusy()) return
    const role = event.currentTarget.dataset.role
    const pad = this.signaturePads[role]
    const touch = event.touches && event.touches[0]
    if (!pad || !pad.drawing || !touch) return
    pad.context.lineTo(touch.x, touch.y)
    pad.context.stroke()
    pad.context.beginPath()
    pad.context.moveTo(touch.x, touch.y)
    if (!this.data.signatureState[role]) this.setData({ [`signatureState.${role}`]: true })
  },

  onSignatureEnd(event) {
    const role = event.currentTarget.dataset.role
    const pad = this.signaturePads[role]
    if (pad) pad.drawing = false
  },

  exportSignature(role) {
    const pad = this.signaturePads[role]
    if (!pad || !this.data.signatureState[role]) return Promise.reject(new Error('请完成双方签字'))
    return new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas: pad.canvas,
        success: (result) => resolve(result.tempFilePath),
        fail: () => reject(new Error('签名读取失败')),
      })
    })
  },

  /* ----------------------------- 问诊与初判 ----------------------------- */

  onEditInterview() {
    if (this.data.interviewLocked || this.data.savingInterview) return
    this.setData(
      { interviewEditing: true, interviewDirty: true, 'interviewForm.completedAt': '' },
      () => this.syncActions(),
    )
  },

  onInterviewInput(event) {
    if (!this.interviewEditable() || this.data.savingInterview) return
    const field = event.currentTarget.dataset.field
    if (!['description', 'preliminary'].includes(field)) return
    const patch = { [`interviewForm.${field}`]: event.detail.value, interviewDirty: true }
    if (field === 'description') patch.interviewSymptoms = interviewSymptomsOf(event.detail.value)
    this.setData(patch)
  },

  onInterviewSymptom(event) {
    if (!this.interviewEditable() || this.data.savingInterview) return
    const label = String(event.currentTarget.dataset.label || '')
    if (!INTERVIEW_SYMPTOMS.includes(label)) return
    const current = String(this.data.interviewForm.description || '')
    if (current.includes(label)) return
    const description = `${current.trim()}${current.trim() ? '；' : ''}${label}`.slice(0, 1000)
    this.setData({
      'interviewForm.description': description,
      interviewSymptoms: interviewSymptomsOf(description),
      interviewDirty: true,
    })
  },

  onInterviewRoute(event) {
    if (!this.interviewEditable() || this.data.savingInterview) return
    const route = event.currentTarget.dataset.route
    if (!['direct', 'diagnosis'].includes(route)) return
    this.setData({ 'interviewForm.route': route, interviewDirty: true }, () => this.syncActions())
  },

  async onSaveInterview() {
    if (!this.interviewEditable() || this.data.savingInterview) return
    const form = this.data.interviewForm
    if (!String(form.description || '').trim()) {
      wx.showToast({ title: '请填写问诊记录', icon: 'none' })
      return
    }
    if (!String(form.preliminary || '').trim()) {
      wx.showToast({ title: '请填写初判意见', icon: 'none' })
      return
    }
    if (!['direct', 'diagnosis'].includes(form.route)) {
      wx.showToast({ title: '请选择问诊分流', icon: 'none' })
      return
    }
    this.setData({ savingInterview: true })
    this.syncActions()
    try {
      const savedOrder = await api.updateRepairInterview(this.data.albumId, form)
      const savedInterview = (savedOrder.initialStateJson || {}).interview || {}
      this.setData({
        interviewDirty: false,
        interviewEditing: false,
        'interviewForm.completedAt': savedInterview.completedAt || '',
      })
      this.syncActions()
      const activeKey = form.route === 'diagnosis' ? 'authorization' : 'quote'
      const refreshed = await this.refresh({ forceInterview: true, forceIntake: true, activeKey })
      wx.showToast({ title: refreshed ? '问诊已保存' : '已保存，请下拉刷新', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingInterview: false })
      this.syncActions()
    }
  },

  /* ----------------------------- 诊断授权 ----------------------------- */

  onAuthorizationTrigger(event) {
    if (!this.canEditAuthorization() || this.data.savingAuthorization) return
    const trigger = event.currentTarget.dataset.trigger
    if (!REPAIR_DIAGNOSIS_TRIGGER_LABEL[trigger]) return
    this.setData({ 'authorizationForm.trigger': trigger, authorizationDirty: true }, () =>
      this.syncActions(),
    )
  },

  onAuthorizationInput(event) {
    if (!this.canEditAuthorization() || this.data.savingAuthorization) return
    const field = event.currentTarget.dataset.field
    if (!['feeYuan', 'scope', 'riskNote', 'estimateMinutes'].includes(field)) return
    this.setData({ [`authorizationForm.${field}`]: event.detail.value, authorizationDirty: true })
  },

  async onRequestAuthorization() {
    if (!this.canEditAuthorization() || this.data.savingAuthorization) return
    const form = this.data.authorizationForm
    if (!REPAIR_DIAGNOSIS_TRIGGER_LABEL[form.trigger]) {
      wx.showToast({ title: '请选择触发场景', icon: 'none' })
      return
    }
    const feeYuan = Number(form.feeYuan)
    if (form.feeYuan === '' || !Number.isFinite(feeYuan) || feeYuan < 0) {
      wx.showToast({ title: '请填写诊断费', icon: 'none' })
      return
    }
    if (feeYuan > 1000000) {
      wx.showToast({ title: '诊断费超出范围', icon: 'none' })
      return
    }
    if (!String(form.scope || '').trim()) {
      wx.showToast({ title: '请填写拆检范围', icon: 'none' })
      return
    }
    const minutes = form.estimateMinutes === '' ? 0 : Number(form.estimateMinutes)
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      wx.showToast({ title: '预计用时需为 0–1440 分钟', icon: 'none' })
      return
    }
    this.setData({ savingAuthorization: true })
    this.syncActions()
    try {
      await api.requestRepairAuthorization(this.data.albumId, {
        trigger: form.trigger,
        feeAmount: feeYuan,
        scope: form.scope,
        riskNote: form.riskNote,
        estimateMinutes: minutes,
      })
      this.setData({ authorizationDirty: false })
      const refreshed = await this.refresh({ activeKey: 'authorization' })
      wx.showToast({ title: refreshed ? '授权已发送给车主' : '已发送，请下拉刷新', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '发送失败', icon: 'none' })
    } finally {
      this.setData({ savingAuthorization: false })
      this.syncActions()
    }
  },

  onCancelAuthorization() {
    if (this.data.authorizationForm.status !== 'pending' || this.data.savingAuthorization) return
    wx.showModal({
      title: '撤回诊断授权',
      content: '撤回后需重新发送。',
      success: async (result) => {
        if (!result.confirm) return
        this.setData({ savingAuthorization: true })
        this.syncActions()
        try {
          await api.cancelRepairAuthorization(this.data.albumId)
          this.setData({ authorizationDirty: false })
          const refreshed = await this.refresh({ activeKey: 'authorization' })
          wx.showToast({ title: refreshed ? '已撤回' : '已撤回，请下拉刷新', icon: 'none' })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '撤回失败', icon: 'none' })
        } finally {
          this.setData({ savingAuthorization: false })
          this.syncActions()
        }
      },
    })
  },

  /* ----------------------------- 拆检记录 ----------------------------- */

  canEditInspection() {
    return !!(
      this.data.inspectionEditing &&
      !this.data.inspectionLocked &&
      this.data.authorizationForm.authorizedAt
    )
  },

  markInspectionChanged(patch) {
    this.setData({ ...patch, inspectionDirty: true })
  },

  onInspectionInput(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const field = event.currentTarget.dataset.field
    if (!['title', 'summary', 'diagnosis'].includes(field)) return
    if (!this.data.inspectionForm.items[index]) return
    this.markInspectionChanged({ [`inspectionForm.items[${index}].${field}`]: event.detail.value })
  },

  onMeasuredInput(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const rowIndex = Number(event.currentTarget.dataset.row)
    const field = event.currentTarget.dataset.field
    if (!['label', 'value', 'unit'].includes(field)) return
    const item = this.data.inspectionForm.items[index]
    if (!item || !item.measured[rowIndex]) return
    this.markInspectionChanged({
      [`inspectionForm.items[${index}].measured[${rowIndex}].${field}`]: event.detail.value,
    })
  },

  onAddInspectionItem() {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const items = this.data.inspectionForm.items.slice()
    if (items.length >= 50) return
    items.push({ key: `draft-${Date.now()}`, id: '', title: '', summary: '', diagnosis: '', measured: [], photos: [] })
    this.markInspectionChanged({ 'inspectionForm.items': items })
  },

  onRemoveInspectionItem(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const items = this.data.inspectionForm.items.slice()
    if (index < 0 || index >= items.length) return
    items.splice(index, 1)
    this.markInspectionChanged({ 'inspectionForm.items': items })
  },

  onAddMeasured(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const item = this.data.inspectionForm.items[index]
    if (!item || item.measured.length >= 20) return
    const measured = item.measured.concat([
      { key: `m-${Date.now()}-${item.measured.length}`, label: '', value: '', unit: '' },
    ])
    this.markInspectionChanged({ [`inspectionForm.items[${index}].measured`]: measured })
  },

  onRemoveMeasured(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const rowIndex = Number(event.currentTarget.dataset.row)
    const item = this.data.inspectionForm.items[index]
    if (!item || rowIndex < 0 || rowIndex >= item.measured.length) return
    const measured = item.measured.slice()
    measured.splice(rowIndex, 1)
    this.markInspectionChanged({ [`inspectionForm.items[${index}].measured`]: measured })
  },

  onPickInspectionPhoto(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const item = this.data.inspectionForm.items[index]
    if (!item) return
    const remain = 9 - item.photos.length
    if (remain <= 0) return
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploadingInspectionItem: index })
        this.syncActions()
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.map((row) => row.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.inspectionForm.items[index]
          if (!latest) return
          this.markInspectionChanged({
            [`inspectionForm.items[${index}].photos`]: latest.photos.concat(urls).slice(0, 9),
          })
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingInspectionItem: -1 })
          this.syncActions()
        }
      },
    })
  },

  onRemoveInspectionPhoto(event) {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const index = Number(event.currentTarget.dataset.index)
    const photoIndex = Number(event.currentTarget.dataset.photo)
    const item = this.data.inspectionForm.items[index]
    if (!item || photoIndex < 0 || photoIndex >= item.photos.length) return
    const photos = item.photos.slice()
    photos.splice(photoIndex, 1)
    this.markInspectionChanged({ [`inspectionForm.items[${index}].photos`]: photos })
  },

  onPreviewInspectionPhoto(event) {
    const index = Number(event.currentTarget.dataset.index)
    const photoIndex = Number(event.currentTarget.dataset.photo)
    const item = this.data.inspectionForm.items[index]
    if (!item || !item.photos.length) return
    wx.previewImage({ current: item.photos[photoIndex], urls: item.photos })
  },

  collectInspectionItems() {
    const rows = this.data.inspectionForm.items
      .map((item) => ({
        id: item.id,
        title: String(item.title || '').trim(),
        summary: String(item.summary || '').trim(),
        diagnosis: String(item.diagnosis || '').trim(),
        measured: (item.measured || [])
          .filter((row) => String(row.label || '').trim() || String(row.value || '').trim())
          .map((row) => ({
            label: String(row.label || '').trim(),
            value: String(row.value || '').trim(),
            unit: String(row.unit || '').trim(),
          })),
        photos: item.photos || [],
      }))
      .filter((item) => item.title || item.measured.length || item.photos.length)
    if (!rows.length) {
      wx.showToast({ title: '请填写拆检项', icon: 'none' })
      return null
    }
    for (let index = 0; index < rows.length; index += 1) {
      const item = rows[index]
      if (!item.title) {
        wx.showToast({ title: `第 ${index + 1} 项缺少名称`, icon: 'none' })
        return null
      }
      if (item.measured.some((row) => !row.label || !row.value)) {
        wx.showToast({ title: `第 ${index + 1} 项实测值未填完整`, icon: 'none' })
        return null
      }
    }
    return rows
  },

  async onSaveInspection() {
    if (!this.canEditInspection() || this.data.savingInspection) return
    const items = this.collectInspectionItems()
    if (!items) return
    this.setData({ savingInspection: true })
    this.syncActions()
    try {
      await api.saveRepairInspection(this.data.albumId, { items })
      this.setData({ inspectionDirty: false })
      const refreshed = await this.refresh({ activeKey: 'inspection' })
      wx.showToast({ title: refreshed ? '拆检记录已保存' : '已保存，请下拉刷新', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingInspection: false })
      this.syncActions()
    }
  },
})
