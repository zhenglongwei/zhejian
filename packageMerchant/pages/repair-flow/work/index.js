const api = require('../../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../../utils/media-upload')
const {
  money,
  REPAIR_WORK_EVIDENCE,
  REPAIR_WORK_EVIDENCE_MAX,
  REPAIR_CHANGE_REASONS,
  REPAIR_OVERNIGHT_REASONS,
  WORK_STATUS_LABEL,
  REPAIR_QUOTE_PART_TYPE_OPTIONS,
} = require('../../../../constants/repair-order')

function emptyEvidence() {
  const evidence = {}
  REPAIR_WORK_EVIDENCE.forEach(({ key }) => {
    evidence[key] = []
  })
  return evidence
}

function evidenceFormOf(value) {
  const evidence = emptyEvidence()
  REPAIR_WORK_EVIDENCE.forEach(({ key }) => {
    evidence[key] = Array.isArray(value && value[key]) ? value[key].slice() : []
  })
  return evidence
}

function torqueFormOf(value) {
  return Array.isArray(value) && value.length
    ? value.map((row, index) => ({
        key: `torque_${index}`,
        label: row.label || '',
        value: row.value || '',
      }))
    : [{ key: 'torque_seed', label: '', value: '' }]
}

function workStatusTag(status) {
  if (status === 'done') return 'tag--success'
  if (status === 'rework') return 'tag--warning'
  if (status === 'rejected' || status === 'deferred') return 'tag--history'
  return 'tag--order'
}

function addonOf(quotes) {
  const issued = (quotes || []).find(
    (quote) => quote.kind === 'addon' && quote.status === 'issued',
  )
  if (issued) return issued
  const confirmed = (quotes || []).filter(
    (quote) => quote.kind === 'addon' && quote.status === 'confirmed',
  )
  return confirmed.length ? confirmed[confirmed.length - 1] : null
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    plate: '',
    modelLine: '',
    works: [],
    allWorksDone: false,
    evidenceCategories: REPAIR_WORK_EVIDENCE,
    partTypeOptions: REPAIR_QUOTE_PART_TYPE_OPTIONS,
    dispatch: { assignee: '', assigneeGroup: '', stall: '', plannedHours: '' },
    savingDispatch: false,
    selectedId: '',
    selectedName: '',
    selectedStatusLabel: '',
    selectedCanFinish: false,
    selectedEvidence: emptyEvidence(),
    selectedTorque: torqueFormOf([]),
    selectedNote: '',
    uploadingCategory: '',
    savingEvidence: false,
    finishing: false,
    addonQuote: null,
    addonOpen: false,
    addon: { name: '', partType: REPAIR_QUOTE_PART_TYPE_OPTIONS[0], note: '' },
    addonPartTypeIndex: 0,
    addonReasons: REPAIR_CHANGE_REASONS,
    addonReason: '',
    addonReasonIndex: -1,
    addonEvidence: [],
    addonUploading: false,
    addonChangeNo: 0,
    addonSubmitting: false,
    reworkOpen: false,
    reworkWorkId: '',
    reworkWorkName: '',
    reworkReason: '',
    reworkSubmitting: false,
    overnight: null,
    pauseOpen: false,
    pauseReasons: REPAIR_OVERNIGHT_REASONS,
    pause: { reason: '', keyLocation: '', parkingSpot: '', firstTask: '' },
    savingPause: false,
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({
      albumId,
      loading: !!albumId,
      error: albumId ? '' : '缺少工单信息',
      partTypeOptions: REPAIR_QUOTE_PART_TYPE_OPTIONS,
    })
  },

  onShow() {
    if (this.data.albumId) this.load()
  },

  async onPullDownRefresh() {
    try {
      await this.load()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  async load() {
    if (!this.data.albumId || this._busy) return
    this._busy = true
    this.setData({ loading: true, error: '' })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const works = (view.work || [])
        .filter((work) => !work.isVirtual)
        .map((work) => ({
          id: work.id,
          name: work.name,
          amountText: money(work.amount),
          status: work.status,
          statusLabel: WORK_STATUS_LABEL[work.status] || work.status,
          statusTag: workStatusTag(work.status),
          quoteKind: work.quoteKind || '',
          assignee: work.assignee || '',
          assigneeGroup: work.assigneeGroup || '',
          stall: work.stall || '',
          plannedHours: Number(work.plannedHours) || 0,
          evidence: evidenceFormOf(work.evidence),
          torque: Array.isArray(work.torque) ? work.torque : [],
          evidenceNote: work.evidenceNote || '',
          evidenceCount: Number(work.evidencePhotoCount) || 0,
          canEdit: ['pending_auth', 'pending', 'working', 'rework'].includes(work.status),
          canFinish: ['working', 'rework'].includes(work.status),
        }))
      const current = works.find((work) => work.id === this.data.selectedId)
      const assigned = works.find((work) => work.assignee || work.plannedHours)
      const addonQuote = addonOf(view.quotes)
      const patch = {
        loading: false,
        plate: (view.album && view.album.plate) || '',
        modelLine: (view.album && view.album.modelLine) || '',
        works,
        allWorksDone: works.length > 0 && works.every((work) => work.status === 'done'),
        addonChangeNo:
          (view.quotes || []).filter((quote) => quote.status !== 'cancelled').length + 1,
        addonQuote: addonQuote
          ? {
              id: addonQuote.id,
              code: addonQuote.code,
              status: addonQuote.status,
              statusLabel: addonQuote.status === 'issued' ? '待车主确认' : '已确认',
              statusTag: addonQuote.status === 'issued' ? 'tag--warning' : 'tag--success',
              changeNo: addonQuote.changeNo || 0,
              changeReason: addonQuote.changeReason || '',
              changeEvidence: addonQuote.changeEvidence || [],
              totalText: money(
                (addonQuote.lines || []).reduce(
                  (sum, line) => sum + (Number(line.amount) || 0),
                  0,
                ) + (Number(addonQuote.processingFee) || 0),
              ),
              lines: (addonQuote.lines || []).map((line) => ({
                id: line.id,
                name: line.name,
                amountText: money(line.amount),
                partType: line.partType || '',
                partFeeText: money(line.partFee),
                laborFeeText: money(line.laborFee),
              })),
            }
          : null,
        overnight: view.overnight && view.overnight.savedAt ? view.overnight : null,
        pause:
          view.overnight && view.overnight.savedAt
            ? {
                reason: view.overnight.reason || '',
                keyLocation: view.overnight.keyLocation || '',
                parkingSpot: view.overnight.parkingSpot || '',
                firstTask: view.overnight.firstTask || '',
              }
            : this.data.pause,
        dispatch: assigned
          ? {
              assignee: assigned.assignee || '',
              assigneeGroup: assigned.assigneeGroup || '',
              stall: assigned.stall || '',
              plannedHours: assigned.plannedHours ? String(assigned.plannedHours) : '',
            }
          : this.data.dispatch,
      }
      if (current) {
        patch.selectedStatusLabel = current.statusLabel
        patch.selectedCanFinish = current.canFinish
        patch.selectedEvidence = evidenceFormOf(current.evidence)
        patch.selectedTorque = torqueFormOf(current.torque)
        patch.selectedNote = current.evidenceNote
      } else if (this.data.selectedId) {
        patch.selectedId = ''
      }
      this.setData(patch)
    } catch (error) {
      this.setData({ loading: false, error: (error && error.message) || '加载失败' })
    } finally {
      this._busy = false
    }
  },

  onRetry() {
    this.load()
  },

  onGoCompletion() {
    if (!this.data.allWorksDone || (this.data.addonQuote && this.data.addonQuote.status === 'issued')) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/final/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onDispatchInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['assignee', 'assigneeGroup', 'stall', 'plannedHours'].includes(field)) return
    this.setData({ [`dispatch.${field}`]: event.detail.value })
  },

  async onSaveDispatch() {
    if (this.data.savingDispatch) return
    if (!String(this.data.dispatch.assignee || '').trim()) {
      wx.showToast({ title: '请填写主修技师', icon: 'none' })
      return
    }
    this.setData({ savingDispatch: true })
    try {
      await api.dispatchRepairWorks(this.data.albumId, {
        assignee: this.data.dispatch.assignee,
        assigneeGroup: this.data.dispatch.assigneeGroup,
        stall: this.data.dispatch.stall,
        plannedHours: this.data.dispatch.plannedHours === ''
          ? 0
          : Number(this.data.dispatch.plannedHours),
      })
      await this.load()
      wx.showToast({ title: '派工已保存', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '派工失败', icon: 'none' })
    } finally {
      this.setData({ savingDispatch: false })
    }
  },

  onOpenEvidence(event) {
    const id = event.currentTarget.dataset.id
    const work = this.data.works.find((item) => item.id === id)
    if (!work) return
    this.setData({
      selectedId: work.id,
      selectedName: work.name,
      selectedStatusLabel: work.statusLabel,
      selectedCanFinish: work.canFinish,
      selectedEvidence: evidenceFormOf(work.evidence),
      selectedTorque: torqueFormOf(work.torque),
      selectedNote: work.evidenceNote,
    })
  },

  onCloseEvidence() {
    this.setData({ selectedId: '' })
  },

  onPickEvidence(event) {
    if (this.data.uploadingCategory || this.data.savingEvidence) return
    const category = event.currentTarget.dataset.category
    const current = this.data.selectedEvidence[category] || []
    const remain = REPAIR_WORK_EVIDENCE_MAX - current.length
    if (!category || remain <= 0) return
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploadingCategory: category })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.map((item) => item.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          this.setData({
            [`selectedEvidence.${category}`]: current.concat(urls).slice(0, REPAIR_WORK_EVIDENCE_MAX),
          })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploadingCategory: '' })
        }
      },
    })
  },

  onRemoveEvidence(event) {
    if (this.data.uploadingCategory) return
    const category = event.currentTarget.dataset.category
    const index = Number(event.currentTarget.dataset.index)
    const list = (this.data.selectedEvidence[category] || []).slice()
    if (index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ [`selectedEvidence.${category}`]: list })
  },

  onPreviewEvidence(event) {
    const category = event.currentTarget.dataset.category
    const index = Number(event.currentTarget.dataset.index)
    const urls = this.data.selectedEvidence[category] || []
    if (urls[index]) wx.previewImage({ current: urls[index], urls })
  },

  onTorqueInput(event) {
    const index = Number(event.currentTarget.dataset.index)
    const field = event.currentTarget.dataset.field
    const row = this.data.selectedTorque[index]
    if (!row || !['label', 'value'].includes(field)) return
    const torque = this.data.selectedTorque.slice()
    torque[index] = { ...row, [field]: event.detail.value }
    this.setData({ selectedTorque: torque })
  },

  onAddTorque() {
    if (this.data.selectedTorque.length >= 20) return
    this.setData({
      selectedTorque: this.data.selectedTorque.concat([
        { key: `torque_${Date.now()}`, label: '', value: '' },
      ]),
    })
  },

  onRemoveTorque(event) {
    const index = Number(event.currentTarget.dataset.index)
    const torque = this.data.selectedTorque.slice()
    if (index < 0 || index >= torque.length) return
    torque.splice(index, 1)
    this.setData({
      selectedTorque: torque.length ? torque : [{ key: 'torque_seed', label: '', value: '' }],
    })
  },

  onEvidenceNote(event) {
    this.setData({ selectedNote: event.detail.value })
  },

  torquePayload() {
    const rows = this.data.selectedTorque.filter(
      (row) => String(row.label || '').trim() || String(row.value || '').trim(),
    )
    const incomplete = rows.some(
      (row) => !String(row.label || '').trim() || !String(row.value || '').trim(),
    )
    if (incomplete) {
      wx.showToast({ title: '请填写完整扭矩记录', icon: 'none' })
      return null
    }
    return rows.map((row) => ({ label: row.label, value: row.value }))
  },

  evidencePayload() {
    const evidence = {}
    REPAIR_WORK_EVIDENCE.forEach(({ key }) => {
      evidence[key] = (this.data.selectedEvidence[key] || []).slice()
    })
    return evidence
  },

  async onSaveEvidence() {
    if (this.data.savingEvidence || !this.data.selectedId) return
    const torque = this.torquePayload()
    if (torque === null) return
    this.setData({ savingEvidence: true })
    try {
      await api.saveRepairWorkEvidence(this.data.albumId, this.data.selectedId, {
        evidence: this.evidencePayload(),
        torque,
        evidenceNote: this.data.selectedNote,
      })
      await this.load()
      wx.showToast({ title: '留证已保存', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingEvidence: false })
    }
  },

  async onFinishWork() {
    if (this.data.finishing || !this.data.selectedId) return
    const torque = this.torquePayload()
    if (torque === null) return
    this.setData({ finishing: true })
    try {
      await api.finishRepairWork(this.data.albumId, this.data.selectedId, {
        evidence: this.evidencePayload(),
        torque,
        evidenceNote: this.data.selectedNote,
      })
      const name = this.data.selectedName
      this.setData({ selectedId: '' })
      await this.load()
      wx.showToast({ title: `${name} 已完工`, icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '完工失败', icon: 'none' })
    } finally {
      this.setData({ finishing: false })
    }
  },

  onToggleAddon() {
    this.setData({ addonOpen: !this.data.addonOpen })
  },

  onAddonInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['name', 'partFee', 'laborFee', 'note'].includes(field)) return
    this.setData({ [`addon.${field}`]: event.detail.value })
  },

  onAddonPartType(event) {
    const index = Number(event.detail.value) || 0
    this.setData({
      addonPartTypeIndex: index,
      'addon.partType': REPAIR_QUOTE_PART_TYPE_OPTIONS[index] || REPAIR_QUOTE_PART_TYPE_OPTIONS[0],
    })
  },

  onAddonReason(event) {
    const index = Number(event.detail.value)
    this.setData({
      addonReasonIndex: index,
      addonReason: REPAIR_CHANGE_REASONS[index] || '',
    })
  },

  onPickAddonEvidence() {
    if (this.data.addonUploading || this.data.addonSubmitting) return
    const remain = 9 - this.data.addonEvidence.length
    if (remain <= 0) return
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ addonUploading: true })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.map((item) => item.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          this.setData({ addonEvidence: this.data.addonEvidence.concat(urls).slice(0, 9) })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ addonUploading: false })
        }
      },
    })
  },

  onRemoveAddonEvidence(event) {
    if (this.data.addonUploading) return
    const index = Number(event.currentTarget.dataset.index)
    const list = this.data.addonEvidence.slice()
    if (index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ addonEvidence: list })
  },

  onPreviewAddonEvidence(event) {
    const index = Number(event.currentTarget.dataset.index)
    const urls = this.data.addonEvidence
    if (urls[index]) wx.previewImage({ current: urls[index], urls })
  },

  onPreviewAddonQuoteEvidence(event) {
    const src = event.currentTarget.dataset.src
    const urls = (this.data.addonQuote && this.data.addonQuote.changeEvidence) || []
    if (src) wx.previewImage({ current: src, urls })
  },

  async onSubmitAddon() {
    if (this.data.addonSubmitting) return
    const addon = this.data.addon
    if (!String(addon.name || '').trim()) {
      wx.showToast({ title: '请填写增项名称', icon: 'none' })
      return
    }
    const partFee = Number(addon.partFee) || 0
    const laborFee = Number(addon.laborFee) || 0
    if (partFee < 0 || laborFee < 0 || partFee + laborFee <= 0) {
      wx.showToast({ title: '请填写增项金额', icon: 'none' })
      return
    }
    if (!this.data.addonReason) {
      wx.showToast({ title: '请选择变更原因', icon: 'none' })
      return
    }
    if (!this.data.addonEvidence.length) {
      wx.showToast({ title: '请附变更证据照片', icon: 'none' })
      return
    }
    this.setData({ addonSubmitting: true })
    try {
      const quote = await api.createRepairQuote(this.data.albumId, {
        kind: 'addon',
        stage: 'addon',
        discovery: addon.note || '',
        changeReason: this.data.addonReason,
        changeEvidence: this.data.addonEvidence.slice(),
        lines: [
          {
            name: addon.name,
            partType: addon.partType,
            partFee,
            laborFee,
            amount: partFee + laborFee,
            plan: '换配件',
            lineType: 'part',
            createsWork: true,
          },
        ],
      })
      await api.sendRepairQuote(this.data.albumId, quote.id)
      this.setData({
        addonOpen: false,
        addon: { name: '', partType: REPAIR_QUOTE_PART_TYPE_OPTIONS[0], note: '' },
        addonPartTypeIndex: 0,
        addonReason: '',
        addonReasonIndex: -1,
        addonEvidence: [],
      })
      await this.load()
      wx.showToast({ title: '增项单已推送车主确认', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '增项提交失败', icon: 'none' })
    } finally {
      this.setData({ addonSubmitting: false })
    }
  },

  onOpenRework(event) {
    this.setData({
      reworkOpen: true,
      reworkWorkId: event.currentTarget.dataset.id,
      reworkWorkName: event.currentTarget.dataset.name || '',
      reworkReason: '',
    })
  },

  onCloseRework() {
    this.setData({ reworkOpen: false, reworkWorkId: '', reworkWorkName: '', reworkReason: '' })
  },

  onReworkReason(event) {
    this.setData({ reworkReason: event.detail.value })
  },

  async onSubmitRework() {
    if (this.data.reworkSubmitting) return
    if (!String(this.data.reworkReason || '').trim()) {
      wx.showToast({ title: '请填写返修原因', icon: 'none' })
      return
    }
    this.setData({ reworkSubmitting: true })
    try {
      await api.createRepairRework(this.data.albumId, {
        workId: this.data.reworkWorkId,
        itemNames: [this.data.reworkWorkName],
        reason: this.data.reworkReason,
        amount: 0,
      })
      const name = this.data.reworkWorkName
      this.onCloseRework()
      await this.load()
      wx.showToast({ title: `${name} 已转返修`, icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '返修登记失败', icon: 'none' })
    } finally {
      this.setData({ reworkSubmitting: false })
    }
  },

  onGoRestore() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/feasibility/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onTogglePause() {
    this.setData({ pauseOpen: !this.data.pauseOpen })
  },

  onPauseReasonPick(event) {
    this.setData({ 'pause.reason': event.currentTarget.dataset.value || '' })
  },

  onPauseInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['keyLocation', 'parkingSpot', 'firstTask'].includes(field)) return
    this.setData({ [`pause.${field}`]: event.detail.value })
  },

  async onSavePause() {
    if (this.data.savingPause) return
    const pause = this.data.pause
    if (!pause.reason) {
      wx.showToast({ title: '请选择挂起原因', icon: 'none' })
      return
    }
    if (!String(pause.keyLocation || '').trim()) {
      wx.showToast({ title: '请填写钥匙位置', icon: 'none' })
      return
    }
    if (!String(pause.parkingSpot || '').trim()) {
      wx.showToast({ title: '请填写停车位', icon: 'none' })
      return
    }
    if (!String(pause.firstTask || '').trim()) {
      wx.showToast({ title: '请填写明天第一件事', icon: 'none' })
      return
    }
    this.setData({ savingPause: true })
    try {
      await api.saveRepairOvernight(this.data.albumId, pause)
      this.setData({ pauseOpen: false })
      await this.load()
      wx.showToast({ title: '已挂起过夜', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '挂起失败', icon: 'none' })
    } finally {
      this.setData({ savingPause: false })
    }
  },
})
