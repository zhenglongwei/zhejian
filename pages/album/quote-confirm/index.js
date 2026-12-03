const { fetchRepairQuote, confirmRepairQuote } = require('../../../services/service-album')

function imageUrl(value) {
  return typeof value === 'string' ? value : String((value && value.url) || '')
}

function measuredRows(list) {
  return (Array.isArray(list) ? list : [])
    .map((row) => ({
      label: (row && row.label) || '',
      value: (row && row.value) || '',
      unit: (row && row.unit) || '',
    }))
    .filter((row) => row.label || row.value)
}

Page({
  data: {
    albumId: '',
    status: 'loading',
    errorMessage: '',
    detail: null,
    lines: [],
    issues: [],
    entrustChecked: false,
    submitting: false,
    subtotalText: '¥0',
    confirmSubtotalText: '¥0',
    confirmTotalText: '¥0',
    upperTotalText: '¥0',
    processingFeeText: '¥0',
    diagnosisDeductText: '¥0',
    diagnosisDeduct: 0,
    totalText: '¥0',
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({ albumId })
    if (!albumId) {
      this.setData({ status: 'error', errorMessage: '相册信息缺失' })
      return
    }
    this.load()
  },

  async load() {
    this.setData({ status: 'loading', errorMessage: '' })
    try {
      const detail = await fetchRepairQuote(this.data.albumId)
      if (!detail || !detail.status || detail.status === 'empty') {
        this.setData({ status: 'empty', detail: null })
        return
      }
      const quote = detail.quote || {}
      const lines = (quote.lines || []).map((line) => ({
        ...line,
        detailText: [
          line.partType,
          line.partBrand,
          Number(line.partFee) ? `材料 ${line.partFeeText}` : '',
          Number(line.laborFee) ? `工时 ${line.laborFeeText}` : '',
        ].filter(Boolean).join(' · '),
        selected: detail.status === 'issued' ? true : line.decision !== 'reject',
      }))
      try {
        const authSel = wx.getStorageSync(`repairAuthSelection_${this.data.albumId}`)
        if (Array.isArray(authSel) && authSel.length) {
          const keep = new Set(authSel)
          lines.forEach((line) => {
            if (!keep.has(line.id)) line.selected = false
          })
          wx.removeStorageSync(`repairAuthSelection_${this.data.albumId}`)
        }
      } catch (e) {
        // ignore：读不到 O0 授权选择时回退默认全选
      }
      const issues = (detail.issues || []).map((issue) => ({
        id: issue.id,
        title: issue.title,
        diagnosis: issue.diagnosis || '',
        measured: measuredRows(issue.measured),
        photos: (issue.evidence || []).map(imageUrl).filter(Boolean),
      }))
      this.setData(
        {
          status: detail.status,
          detail,
          lines,
          issues,
          entrustChecked: detail.status === 'confirmed' ? !!quote.entrustConfirmed : false,
        },
        () => this.recalc(),
      )
    } catch (error) {
      this.setData({
        status: 'error',
        errorMessage: (error && error.message) || '加载失败',
      })
    }
  },

  onRetry() {
    this.load()
  },

  recalc() {
    const quote = (this.data.detail && this.data.detail.quote) || {}
    const selected = this.data.lines.filter((line) => line.selected)
    const confirmSubtotal = selected.reduce((sum, line) => {
      if (line.isFree || line.priceMode === 'tbd') return sum
      return sum + (Number(line.amount) || 0)
    }, 0)
    const upperSubtotal = selected.reduce((sum, line) => {
      if (line.isFree || line.priceMode === 'tbd') return sum
      if (line.priceMode === 'range') {
        return sum + Math.max(Number(line.amount) || 0, Number(line.amountMax) || 0)
      }
      return sum + (Number(line.amount) || 0)
    }, 0)
    const processingFee = selected.length ? Number(quote.processingFee) || 0 : 0
    const diagnosisDeduct = selected.length ? Number(quote.diagnosisDeduct) || 0 : 0
    const confirmTotal = confirmSubtotal + processingFee - diagnosisDeduct
    const upperTotal = upperSubtotal + processingFee - diagnosisDeduct
    this.setData({
      subtotalText: money(confirmSubtotal),
      confirmSubtotalText: money(confirmSubtotal),
      upperSubtotalText: money(upperSubtotal),
      processingFeeText: money(processingFee),
      diagnosisDeduct,
      diagnosisDeductText: money(diagnosisDeduct),
      totalText: money(confirmTotal),
      confirmTotalText: money(confirmTotal),
      upperTotalText: money(upperTotal),
    })
  },

  onSetLine(event) {
    if (this.data.status !== 'issued' || this.data.submitting) return
    const index = Number(event.currentTarget.dataset.index)
    if (!this.data.lines[index]) return
    this.setData(
      { [`lines[${index}].selected`]: event.currentTarget.dataset.value === 'true' },
      () => this.recalc(),
    )
  },

  onToggleEntrust() {
    if (this.data.status !== 'issued' || this.data.submitting) return
    this.setData({ entrustChecked: !this.data.entrustChecked })
  },

  onPreviewPhoto(event) {
    const issueIndex = Number(event.currentTarget.dataset.issue)
    const src = event.currentTarget.dataset.src
    const issue = this.data.issues[issueIndex]
    if (!issue || !issue.photos.length) return
    wx.previewImage({ current: src, urls: issue.photos })
  },

  onPreviewChangeEvidence(event) {
    const src = event.currentTarget.dataset.src
    const quote = (this.data.detail && this.data.detail.quote) || {}
    const urls = quote.changeEvidence || []
    if (src) wx.previewImage({ current: src, urls })
  },

  async onConfirm() {
    if (this.data.submitting) return
    const quote = (this.data.detail && this.data.detail.quote) || {}
    if (quote.kind !== 'addon' && !this.data.lines.some((line) => line.selected)) {
      wx.showToast({ title: '请至少保留一项施工', icon: 'none' })
      return
    }
    if (!this.data.entrustChecked) {
      wx.showToast({ title: '请先勾选维修委托书', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const decisions = this.data.lines.map((line) => ({
        lineId: line.id,
        decision: line.selected ? 'agree' : 'reject',
      }))
      await confirmRepairQuote(this.data.albumId, { decisions, entrustConfirmed: true })
      wx.showToast({ title: '已确认报价', icon: 'none' })
      await this.load()
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '提交失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },
})

function money(value) {
  const amount = Number(value) || 0
  return `¥${amount.toLocaleString('zh-CN')}`
}
