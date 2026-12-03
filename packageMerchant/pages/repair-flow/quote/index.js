const api = require('../../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../../utils/media-upload')
const {
  money,
  QUOTE_STAGE_LABEL,
  REPAIR_QUOTE_PART_TYPE_OPTIONS,
  REPAIR_QUOTE_PRICE_MODE_OPTIONS,
  REPAIR_QUOTE_PRICE_MODE_LABEL,
} = require('../../../../constants/repair-order')

function lineNameOf(issue) {
  const advice = String((issue && issue.plan) || '').trim()
  const source = /补拍|补检|补充检测/.test(advice)
    ? (issue && issue.title) || ''
    : advice || (issue && issue.title) || ''
  return (
    String(source)
      .replace(/^建议\s*/, '')
      .replace(/^(?:需处理|需要处理|暂不处理|无需处理|需补充检测|需补检)\s*[:：]?\s*/, '')
      .replace(/^(?:更换|维修|修复|拆装|拆卸|清洗|调整|紧固|加注|补充|处理|校正|打磨)/, '')
      .replace(/[。；;，,\s]+$/, '')
      .trim() || String(source).trim()
  )
}

function amountOf(line) {
  if (line.isFree || line.priceMode === 'tbd') return 0
  return (Number(line.partFee) || 0) + (Number(line.laborFee) || 0)
}

function amountMaxOf(line) {
  if (line.priceMode !== 'range') return amountOf(line)
  return Math.max(amountOf(line), Number(line.amountMax) || 0)
}

function priceTextOf(line) {
  if (line.isFree) return '免费'
  if (line.priceMode === 'tbd') return '待定价'
  if (line.priceMode === 'range') {
    return `${money(amountOf(line))}–${money(amountMaxOf(line))}`
  }
  return money(amountOf(line))
}

function buildTotals(lines, processingFee, diagnosisDeduct) {
  const subtotal = (lines || []).reduce((sum, line) => sum + amountOf(line), 0)
  const upperSubtotal = (lines || []).reduce((sum, line) => sum + amountMaxOf(line), 0)
  const processing = Number(processingFee) || 0
  const deduct = Number(diagnosisDeduct) || 0
  const total = subtotal + processing - deduct
  const upper = upperSubtotal + processing - deduct
  return {
    subtotal,
    subtotalText: money(subtotal),
    upper,
    upperText: money(upper),
    processing,
    processingFeeText: money(processing),
    diagnosisDeduct: deduct,
    diagnosisDeductText: money(deduct),
    total,
    totalText: money(total),
  }
}

function withAmount(line) {
  return {
    ...line,
    amount: amountOf(line),
    amountText: priceTextOf(line),
  }
}

function emptyAuthorization() {
  return {
    status: 'none',
    label: '未授权',
    tone: 'gray',
    quoteId: '',
    quoteCode: '',
    amountText: '¥0',
    upperText: '¥0',
    paperUrl: '',
    authorizedAt: '',
    authorizedBy: '',
  }
}

function authNoteOf(authorization) {
  if (!authorization) return '还没拿到授权 → 报价推不出去。'
  if (authorization.status === 'owner') return '车主已逐项确认，带操作留痕。本单可以推。'
  if (authorization.status === 'proxy') {
    const who = authorization.authorizedBy ? ` · 操作人 ${authorization.authorizedBy}` : ''
    const paper = authorization.paperUrl ? ' · 已上传纸质件' : ''
    return `店员代确认${who}${paper}。本单可以推。`
  }
  if (authorization.status === 'pending') return '已发到车主手机，等他逐项勾。'
  return '还没拿到授权 → 报价推不出去。'
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    saving: false,
    sending: false,
    editing: true,
    mode: 'new',
    draftId: '',
    baseVersionId: '',
    code: '',
    stage: 'prequote',
    stageLabel: '',
    processingFee: '',
    lines: [],
    totals: buildTotals([], '', 0),
    pendingIssues: [],
    current: null,
    diagnosisDeduct: 0,
    diagnosisDeductText: '¥0',
    quoteAuth: emptyAuthorization(),
    authNoteText: authNoteOf(null),
    authPanel: false,
    paperUrl: '',
    paperUploading: false,
    proxySaving: false,
    partTypeOptions: REPAIR_QUOTE_PART_TYPE_OPTIONS,
    priceModeOptions: REPAIR_QUOTE_PRICE_MODE_OPTIONS,
    priceModeLabels: REPAIR_QUOTE_PRICE_MODE_LABEL,
    bottomLeftActions: [],
    bottomRightActions: [],
  },

  onLoad(options = {}) {
    this.lineSeq = 0
    this.dirty = false
    const albumId = String(options.albumId || '').trim()
    this.setData({ albumId, error: albumId ? '' : '缺少工单信息' })
    if (!albumId) this.setData({ loading: false })
  },

  onShow() {
    if (this.data.albumId) this.load()
  },

  async onPullDownRefresh() {
    this.dirty = false
    try {
      await this.load()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  emptyLine() {
    this.lineSeq += 1
    return withAmount({
      key: `line_${this.lineSeq}`,
      id: '',
      originLineId: '',
      sourceIssueId: '',
      sourceLabel: '',
      name: '',
      plan: '修复',
      lineType: 'labor',
      priceMode: 'fixed',
      priceModeIndex: 0,
      priceNote: '',
      amountMax: '',
      partType: '',
      partTypeIndex: -1,
      partBrand: '',
      partFee: '',
      laborFee: '',
      isFree: false,
    })
  },

  lineFromIssue(issue) {
    this.lineSeq += 1
    const name = lineNameOf(issue)
    const isPart = /更换|配件/.test(`${issue.plan || ''}${name}`)
    return withAmount({
      key: `issue_${issue.id}_${this.lineSeq}`,
      id: '',
      originLineId: '',
      sourceIssueId: issue.id,
      sourceLabel: issue.title || '',
      name,
      plan: isPart ? '换配件' : '修复',
      lineType: isPart ? 'part' : 'labor',
      priceMode: 'fixed',
      priceModeIndex: 0,
      priceNote: '',
      amountMax: '',
      partType: isPart ? REPAIR_QUOTE_PART_TYPE_OPTIONS[0] : '',
      partTypeIndex: isPart ? 0 : -1,
      partBrand: '',
      partFee: '',
      laborFee: '',
      isFree: false,
    })
  },

  lineFromQuote(line, copy) {
    this.lineSeq += 1
    const partFee = Number(line.partFee) || 0
    const savedLabor = Number(line.laborFee) || 0
    const amount = Number(line.amount) || 0
    const laborFee = partFee + savedLabor === 0 && amount > 0 ? amount : savedLabor
    const partType = line.partType || ''
    const priceMode = ['fixed', 'range', 'tbd'].includes(line.priceMode) ? line.priceMode : 'fixed'
    return withAmount({
      key: `${copy ? 'copy' : 'draft'}_${line.id || this.lineSeq}`,
      id: '',
      originLineId: copy ? line.id || '' : line.originLineId || '',
      sourceIssueId: line.sourceIssueId || line.issueId || '',
      sourceLabel: line.issueTitle || '',
      name: line.name || '',
      plan: line.plan || (line.lineType === 'part' ? '换配件' : '修复'),
      lineType: line.lineType || 'labor',
      priceMode,
      priceModeIndex: REPAIR_QUOTE_PRICE_MODE_OPTIONS.indexOf(REPAIR_QUOTE_PRICE_MODE_LABEL[priceMode]),
      priceNote: line.priceNote || '',
      amountMax: Number(line.amountMax) > 0 ? String(line.amountMax) : '',
      partType,
      partTypeIndex: REPAIR_QUOTE_PART_TYPE_OPTIONS.indexOf(partType),
      partBrand: line.partBrand || '',
      partFee: partFee ? String(partFee) : '',
      laborFee: laborFee ? String(laborFee) : '',
      isFree: !!line.isFree,
    })
  },

  normalizeCurrent(quote) {
    if (!quote) return null
    return {
      id: quote.id,
      code: quote.code,
      versionNo: Number(quote.versionNo) || 0,
      status: quote.status,
      displayLabel:
        quote.displayLabel ||
        (quote.status === 'confirmed' ? '已确认' : quote.status === 'issued' ? '待车主确认' : '草稿'),
      stage: quote.stage,
      stageLabel: quote.stageLabel || QUOTE_STAGE_LABEL[quote.stage] || '',
      totalText: quote.totalText || money(quote.total),
      processingFeeText:
        quote.processingFeeText ||
        money(quote.processingFee),
      entrustConfirmed: !!quote.entrustConfirmed,
      confirmedAt: quote.confirmedAt || '',
      lineCount: (quote.lines || []).length,
      lines: (quote.lines || []).map((line) => {
        const details = []
        if (Number(line.partFee) > 0) details.push(`材料 ${money(line.partFee)}`)
        if (Number(line.laborFee) > 0) details.push(`工时 ${money(line.laborFee)}`)
        if (line.partType) details.push([line.partType, line.partBrand].filter(Boolean).join(' · '))
        if (line.priceNote) details.push(line.priceNote)
        if (line.decisionLabel) details.push(line.decisionLabel)
        const mode = ['fixed', 'range', 'tbd'].includes(line.priceMode) ? line.priceMode : 'fixed'
        const amountText =
          mode === 'tbd'
            ? '待定价'
            : mode === 'range'
              ? `${money(line.amount)}–${money(line.amountMax)}`
              : line.amountText || money(line.amount)
        return {
          id: line.id,
          name: line.name,
          amountText,
          priceLabel: REPAIR_QUOTE_PRICE_MODE_LABEL[mode],
          priceModeClass: `st-${mode}`,
          detailText: details.join(' · '),
        }
      }),
    }
  },

  async load() {
    if (!this.data.albumId || this._busy) return
    this._busy = true
    this.setData({ loading: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      this._view = view
      const formal = (view.quotes || []).filter(
        (quote) => quote.kind === 'formal' && quote.status !== 'cancelled',
      )
      const latest = formal.length ? formal[formal.length - 1] : null
      const current = this.normalizeCurrent(latest)

      const covered = new Set()
      if (latest) {
        ;(latest.lines || []).forEach((line) => {
          if (line.sourceIssueId) covered.add(line.sourceIssueId)
          if (line.issueId) covered.add(line.issueId)
        })
      }
      const detection = (view.issues || []).filter(
        (issue) => issue.source === 'detection' && issue.status !== 'rejected',
      )
      const pending = detection
        .filter((issue) => !covered.has(issue.id))
        .map((issue) => ({
          id: issue.id,
          title: issue.title,
          plan: issue.plan || '',
          diagnosis: issue.diagnosis || '',
        }))

      const maxVersion = formal.reduce((max, quote) => {
        const matched = /^V(\d+)$/.exec(quote.code || '')
        return matched ? Math.max(max, Number(matched[1])) : max
      }, 0)
      const authorization = (((view.order || {}).initialState || {})).diagnosisAuthorization || {}
      const diagnosisDeduct =
        authorization.status === 'authorized' && Number(authorization.feeAmount) > 0
          ? Number(authorization.feeAmount)
          : 0

      const quoteAuth = view.quoteAuthorization || emptyAuthorization()
      const patch = {
        loading: false,
        current,
        pendingIssues: pending,
        diagnosisDeduct,
        diagnosisDeductText: money(diagnosisDeduct),
        quoteAuth,
        authNoteText: authNoteOf(quoteAuth),
        paperUrl: quoteAuth.paperUrl || '',
        paperUploading: false,
      }

      if (!this.dirty) {
        if (latest && latest.status === 'draft') {
          const processingFee = latest.processingFee ? String(latest.processingFee) : ''
          const lines = (latest.lines || []).map((line) => this.lineFromQuote(line, false))
          Object.assign(patch, {
            editing: true,
            mode: 'draft',
            draftId: latest.id,
            baseVersionId: latest.baseVersionId || '',
            code: latest.code,
            stage: latest.stage || 'disassembly',
            stageLabel: latest.stageLabel || QUOTE_STAGE_LABEL[latest.stage] || '',
            processingFee,
            lines,
            totals: buildTotals(lines, processingFee, diagnosisDeduct),
          })
        } else if (!latest) {
          const lines = pending.length
            ? pending.map((issue) => this.lineFromIssue(issue))
            : [this.emptyLine()]
          const stage = detection.length ? 'disassembly' : 'prequote'
          Object.assign(patch, {
            editing: true,
            mode: 'new',
            draftId: '',
            baseVersionId: '',
            code: `V${maxVersion + 1}`,
            stage,
            stageLabel: QUOTE_STAGE_LABEL[stage],
            processingFee: '',
            lines,
            totals: buildTotals(lines, '', diagnosisDeduct),
          })
        } else {
          Object.assign(patch, {
            editing: false,
            mode: 'view',
            draftId: '',
            baseVersionId: '',
            lines: [],
            totals: buildTotals([], '', diagnosisDeduct),
          })
        }
      }

      this.setData(patch, () => this.syncActions())
    } catch (error) {
      this.setData({ loading: false, error: (error && error.message) || '加载失败' })
    } finally {
      this._busy = false
      if (this.data.loading) this.setData({ loading: false })
    }
  },

  syncActions() {
    if (this.data.loading) return
    if (this.data.editing) {
      const left =
        this.data.mode === 'draft'
          ? [{ key: 'cancel', text: '作废草稿', type: 'ghost' }]
          : [{ key: 'back', text: '返回', type: 'ghost' }]
      this.setData({
        bottomLeftActions: left,
        bottomRightActions: [
          {
            key: 'save',
            text: '保存草稿',
            type: 'secondary',
            disabled: this.data.saving || this.data.sending,
            loading: this.data.saving,
          },
          {
            key: 'send',
            text: '发车主确认',
            disabled: this.data.saving || this.data.sending,
            loading: this.data.sending,
          },
        ],
      })
      return
    }
    this.setData({
      bottomLeftActions: [{ key: 'back', text: '返回', type: 'ghost' }],
      bottomRightActions: [{ key: 'copy', text: '重新报价' }],
    })
  },

  onBack() {
    wx.navigateBack()
  },

  onLeftAction(event) {
    const key = event.detail.key
    if (key === 'back') this.onBack()
    if (key === 'cancel') this.onCancelDraft()
  },

  onRightAction(event) {
    const key = event.detail.key
    if (key === 'save') this.onSave()
    if (key === 'send') this.onSend()
    if (key === 'copy') this.onStartCopy()
  },

  applyLines(lines, extra = {}) {
    this.dirty = true
    this.setData({
      lines,
      totals: buildTotals(lines, this.data.processingFee, this.data.diagnosisDeduct),
      ...extra,
    }, () => this.syncActions())
  },

  onStartCopy() {
    const current = this.data.current
    if (!current) return
    const source = ((this._view && this._view.quotes) || []).find((quote) => quote.id === current.id)
    const lines = ((source && source.lines) || []).map((line) => this.lineFromQuote(line, true))
    const processingFee = source && source.processingFee ? String(source.processingFee) : ''
    this.dirty = true
    this.setData({
      editing: true,
      mode: 'copy',
      draftId: '',
      baseVersionId: current.id,
      code: `V${((source && source.versionNo) || current.versionNo || 0) + 1}`,
      stage: (source && source.stage) || 'disassembly',
      stageLabel: (source && source.stageLabel) || QUOTE_STAGE_LABEL.disassembly,
      processingFee,
      lines,
      totals: buildTotals(lines, processingFee, this.data.diagnosisDeduct),
      quoteAuth: emptyAuthorization(),
      authNoteText: authNoteOf(null),
      authPanel: false,
      paperUrl: '',
    }, () => this.syncActions())
  },

  onAddIssue(event) {
    const id = event.currentTarget.dataset.id
    const issue = this.data.pendingIssues.find((item) => item.id === id)
    if (!issue) return
    const onlyBlank =
      this.data.lines.length === 1 && !this.data.lines[0].name && !this.data.lines[0].sourceIssueId
    const lines = onlyBlank ? [] : this.data.lines.slice()
    if (lines.some((line) => line.sourceIssueId === id)) return
    lines.push(this.lineFromIssue(issue))
    this.applyLines(lines, {
      pendingIssues: this.data.pendingIssues.filter((item) => item.id !== id),
    })
  },

  onAddLine() {
    this.applyLines(this.data.lines.concat(this.emptyLine()))
  },

  onRemoveLine(event) {
    const index = Number(event.currentTarget.dataset.index)
    const lines = this.data.lines.slice()
    lines.splice(index, 1)
    this.applyLines(lines.length ? lines : [this.emptyLine()])
  },

  onLineInput(event) {
    const index = Number(event.currentTarget.dataset.index)
    const field = event.currentTarget.dataset.field
    if (!['name', 'partBrand', 'partFee', 'laborFee', 'amountMax', 'priceNote'].includes(field)) return
    const line = this.data.lines[index]
    if (!line) return
    const lines = this.data.lines.slice()
    lines[index] = withAmount({ ...line, [field]: event.detail.value })
    this.applyLines(lines)
  },

  onPriceMode(event) {
    const index = Number(event.currentTarget.dataset.index)
    const line = this.data.lines[index]
    if (!line) return
    const priceModeIndex = Number(event.detail.value)
    const priceMode = ['fixed', 'range', 'tbd'][priceModeIndex] || 'fixed'
    const lines = this.data.lines.slice()
    lines[index] = withAmount({ ...line, priceMode, priceModeIndex })
    this.applyLines(lines)
  },

  onPartType(event) {
    const index = Number(event.currentTarget.dataset.index)
    const line = this.data.lines[index]
    if (!line) return
    const partTypeIndex = Number(event.detail.value)
    const partType = REPAIR_QUOTE_PART_TYPE_OPTIONS[partTypeIndex] || ''
    const lines = this.data.lines.slice()
    lines[index] = withAmount({
      ...line,
      partType,
      partTypeIndex,
      lineType: partType ? 'part' : line.lineType,
      plan: partType ? '换配件' : line.plan,
    })
    this.applyLines(lines)
  },

  onToggleFree(event) {
    const index = Number(event.currentTarget.dataset.index)
    const line = this.data.lines[index]
    if (!line) return
    const lines = this.data.lines.slice()
    lines[index] = withAmount({ ...line, isFree: !line.isFree })
    this.applyLines(lines)
  },

  onProcessingFee(event) {
    const processingFee = event.detail.value
    this.dirty = true
    this.setData({
      processingFee,
      totals: buildTotals(this.data.lines, processingFee, this.data.diagnosisDeduct),
    })
  },

  validate() {
    const lines = this.data.lines
    if (!lines.length) {
      wx.showToast({ title: '请至少添加一个项目', icon: 'none' })
      return false
    }
    for (const line of lines) {
      if (!String(line.name || '').trim()) {
        wx.showToast({ title: '请填写项目名称', icon: 'none' })
        return false
      }
      if (line.priceMode !== 'tbd' && !line.isFree && amountOf(line) <= 0) {
        wx.showToast({ title: '请填写金额，或标记为免费 / 待拆检', icon: 'none' })
        return false
      }
      if (line.priceMode === 'range' && amountMaxOf(line) < amountOf(line)) {
        wx.showToast({ title: '区间上限不能低于下限', icon: 'none' })
        return false
      }
      if (!line.isFree && line.priceMode !== 'tbd' && Number(line.partFee) > 0 && !line.partType) {
        wx.showToast({ title: '请选择配件属性', icon: 'none' })
        return false
      }
    }
    const processingFee = Number(this.data.processingFee)
    if (this.data.processingFee !== '' && (!Number.isFinite(processingFee) || processingFee < 0)) {
      wx.showToast({ title: '请填写有效加工费', icon: 'none' })
      return false
    }
    return true
  },

  buildPayload() {
    const lines = this.data.lines.map((line) => {
      const amount = amountOf(line)
      return {
        name: String(line.name || '').trim(),
        amount: line.isFree || line.priceMode === 'tbd' ? 0 : amount,
        priceMode: line.priceMode || 'fixed',
        amountMax: line.priceMode === 'range' ? amountMaxOf(line) : 0,
        priceNote: String(line.priceNote || '').trim(),
        partFee: line.isFree || line.priceMode === 'tbd' ? 0 : Number(line.partFee) || 0,
        laborFee: line.isFree || line.priceMode === 'tbd' ? 0 : Number(line.laborFee) || 0,
        plan: line.plan || '',
        partType: line.partType || '',
        partBrand: String(line.partBrand || '').trim(),
        lineType: line.lineType || 'labor',
        sourceIssueId: line.sourceIssueId || '',
        originLineId: line.originLineId || '',
        isFree: !!line.isFree,
        createsWork: line.priceMode !== 'tbd',
      }
    })
    return {
      stage: this.data.stage,
      processingFee: Number(this.data.processingFee) || 0,
      lines,
    }
  },

  async saveDraft() {
    if (!this.validate()) return null
    this.setData({ saving: true }, () => this.syncActions())
    try {
      const payload = this.buildPayload()
      let quote
      if (this.data.mode === 'draft' && this.data.draftId) {
        quote = await api.updateRepairQuoteDraft(this.data.albumId, this.data.draftId, payload)
      } else {
        quote = await api.createRepairQuote(this.data.albumId, {
          kind: 'formal',
          stage: payload.stage,
          processingFee: payload.processingFee,
          baseVersionId: this.data.baseVersionId || '',
          lines: payload.lines,
        })
      }
      this.dirty = false
      this.setData({
        mode: 'draft',
        draftId: quote.id,
        code: quote.code || this.data.code,
      }, () => this.syncActions())
      return quote
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
      return null
    } finally {
      this.setData({ saving: false }, () => this.syncActions())
    }
  },

  async onSave() {
    if (this.data.saving || this.data.sending) return
    const quote = await this.saveDraft()
    if (!quote) return
    wx.showToast({ title: '草稿已保存', icon: 'none' })
    await this.load()
  },

  async onSend() {
    if (this.data.saving || this.data.sending) return
    const quote = await this.saveDraft()
    if (!quote) return
    this.setData({ sending: true }, () => this.syncActions())
    try {
      await api.sendRepairQuote(this.data.albumId, quote.id)
      wx.showToast({ title: '已发给车主', icon: 'none' })
      await this.load()
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '发送失败', icon: 'none' })
    } finally {
      this.setData({ sending: false }, () => this.syncActions())
    }
  },

  onCancelDraft() {
    if (!this.data.draftId || this.data.saving || this.data.sending) return
    wx.showModal({
      title: `作废 ${this.data.code}`,
      content: '作废后可重新创建报价。',
      success: async (result) => {
        if (!result.confirm) return
        try {
          await api.cancelRepairQuote(this.data.albumId, this.data.draftId)
          this.dirty = false
          wx.showToast({ title: '草稿已作废', icon: 'none' })
          await this.load()
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },

  async onSendAuth() {
    if (this.data.saving || this.data.sending || this.data.proxySaving) return
    if (['owner', 'proxy'].includes(this.data.quoteAuth.status)) {
      wx.showToast({ title: '本单已授权', icon: 'none' })
      return
    }
    if (this.data.editing) {
      await this.onSend()
      return
    }
    if (this.data.quoteAuth.status === 'pending') {
      wx.showToast({ title: '已发到车主手机', icon: 'none' })
      return
    }
    wx.showToast({ title: '请先推送报价单', icon: 'none' })
  },

  async onToggleAuthPanel() {
    if (this.data.saving || this.data.sending || this.data.proxySaving) return
    if (this.data.authPanel) {
      this.setData({ authPanel: false })
      return
    }
    if (this.data.editing && !this.data.draftId) {
      const quote = await this.saveDraft()
      if (!quote) return
    }
    this.setData({ authPanel: true })
  },

  onPickPaper() {
    if (this.data.paperUploading || this.data.proxySaving) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ paperUploading: true })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const url = uploaded[0] && uploaded[0].url
          if (!url) throw new Error('上传失败')
          this.setData({ paperUrl: url })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ paperUploading: false })
        }
      },
    })
  },

  onRemovePaper() {
    if (this.data.proxySaving) return
    this.setData({ paperUrl: '' })
  },

  onPreviewPaper() {
    if (this.data.paperUrl) {
      wx.previewImage({ current: this.data.paperUrl, urls: [this.data.paperUrl] })
    }
  },

  async onProxyConfirm() {
    if (this.data.proxySaving) return
    if (!this.data.paperUrl) {
      wx.showToast({ title: '请先拍下纸质委托书', icon: 'none' })
      return
    }
    let quoteId = this.data.editing ? '' : (this.data.current && this.data.current.id) || ''
    this.setData({ proxySaving: true })
    try {
      if (this.data.editing) {
        const quote = await this.saveDraft()
        if (!quote) return
        quoteId = quote.id
      }
      if (!quoteId) {
        wx.showToast({ title: '请先保存报价', icon: 'none' })
        return
      }
      await api.confirmRepairQuote(this.data.albumId, quoteId, {
        channel: 'merchant_proxy',
        channelNote: '店员代确认 · 已上传纸质委托书',
        paperUrl: this.data.paperUrl,
        authNote: this.data.paperUrl,
      })
      this.dirty = false
      this.setData({ authPanel: false, paperUrl: '' })
      wx.showToast({ title: '已代确认授权', icon: 'none' })
      await this.load()
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '代确认失败', icon: 'none' })
    } finally {
      this.setData({ proxySaving: false })
    }
  },

  onRetry() {
    this.dirty = false
    this.setData({ error: '' })
    this.load()
  },
})
