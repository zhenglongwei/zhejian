const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

function emptyLine(issueId) {
  return {
    issueId: issueId || '',
    name: '',
    plan: '',
    partBrand: '',
    partFee: '',
    laborFee: '',
    amount: 0,
  }
}

function lineAmount(line) {
  const laborFee = Number(line.laborFee) || 0
  if (line.plan === '修复') return laborFee
  if (line.plan === '换配件') return laborFee + (Number(line.partFee) || 0)
  return 0
}

Page({
  data: {
    d: null,
    activeQuoteId: '',
    albumId: '',
    prefillIssueId: '',
    repairPlans: ['换配件', '修复'],
    editor: { open: false, quoteId: '', issueId: '', issueLabel: '', issueLocked: false, lines: [] },
    saving: false,
  },

  onLoad(options) {
    const opts = options || {}
    this.setData({
      albumId: opts.albumId || '',
      activeQuoteId: opts.quoteId || '',
      prefillIssueId: opts.issueId || '',
    })
  },

  onShow() {
    if (this.data.albumId && !this.data.saving) this.refresh()
  },

  async refresh() {
    if (!this.data.albumId) {
      this.setData({ d: null })
      return
    }
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      this._view = view
      const d = adapter.toQuotePage(view, this.data.activeQuoteId, this.data.prefillIssueId)
      this.setData({ activeQuoteId: d.activeQuoteId, d })
      if (!this._prefillUsed && this.data.prefillIssueId) {
        this._prefillUsed = true
        this.onNewQuote()
      }
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onSelectVersion(e) {
    const quoteId = e.currentTarget.dataset.id
    if (!quoteId || quoteId === this.data.activeQuoteId) return
    this.setData({ activeQuoteId: quoteId })
    if (this._view) {
      this.setData({
        d: adapter.toQuotePage(this._view, quoteId, this.data.prefillIssueId),
      })
    }
  },

  onNewQuote() {
    const issues = (this.data.d && this.data.d.issues) || []
    const detail = this.data.d && this.data.d.detail
    const pref = issues.find((i) => i.id === this.data.prefillIssueId)
    const current = issues.find((i) => detail && i.id === detail.issueId)
    const selected = pref || current || (issues.length === 1 ? issues[0] : null)
    const issueId = selected ? selected.id : ''
    const draft = ((this.data.d && this.data.d.versions) || []).find(
      (v) => v.rawStatus === 'draft' && v.issueId === issueId,
    )
    if (draft) {
      wx.showToast({ title: `已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    this.setData({
      editor: {
        open: true,
        quoteId: '',
        issueId,
        issueLabel: selected ? selected.label : '',
        issueLocked: !!pref,
        lines: [emptyLine(issueId)],
      },
    })
  },

  onEditDraft() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    if (!detail.issueId) {
      wx.showToast({ title: '历史跨问题报价仅保留查看', icon: 'none' })
      return
    }
    const option = ((this.data.d && this.data.d.issueOptions) || []).find(
      (o) => o.id === detail.issueId,
    )
    const lines = (detail.lines || []).map((l) => {
      const line = {
        issueId: detail.issueId,
        name: l.name || '',
        plan: l.plan || '',
        partBrand: l.partBrand || '',
        partFee: l.partFee ? String(l.partFee) : '',
        laborFee: l.laborFee ? String(l.laborFee) : '',
        amount: 0,
      }
      line.amount = lineAmount(line)
      return line
    })
    this.setData({
      editor: {
        open: true,
        quoteId: detail.id,
        issueId: detail.issueId,
        issueLabel: option ? option.label : detail.issueTitle,
        issueLocked: true,
        lines: lines.length ? lines : [emptyLine(detail.issueId)],
      },
    })
  },

  onCloseEditor() {
    this.setData({
      editor: { open: false, quoteId: '', issueId: '', issueLabel: '', issueLocked: false, lines: [] },
    })
  },

  onAddLine() {
    const lines = (this.data.editor.lines || []).concat(emptyLine(this.data.editor.issueId))
    this.setData({ 'editor.lines': lines })
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.editor.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    lines.splice(index, 1)
    this.setData({ 'editor.lines': lines })
  },

  onQuoteIssue(e) {
    if (this.data.editor.issueLocked) return
    const option = ((this.data.d && this.data.d.issueOptions) || [])[Number(e.detail.value)]
    if (!option) return
    const draft = ((this.data.d && this.data.d.versions) || []).find(
      (v) => v.rawStatus === 'draft' && v.issueId === option.id,
    )
    if (draft) {
      wx.showToast({ title: `该问题已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    const lines = (this.data.editor.lines || []).map((line) => ({ ...line, issueId: option.id }))
    this.setData({
      'editor.issueId': option.id,
      'editor.issueLabel': option.label,
      'editor.lines': lines,
    })
  },

  onLinePlan(e) {
    const index = Number(e.currentTarget.dataset.index)
    const plan = this.data.repairPlans[Number(e.detail.value)]
    if (!plan) return
    const line = { ...this.data.editor.lines[index], plan }
    if (plan === '修复') {
      line.partBrand = ''
      line.partFee = ''
    }
    line.amount = lineAmount(line)
    this.setData({ [`editor.lines[${index}]`]: line })
  },

  onLineInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field) return
    const line = { ...this.data.editor.lines[index], [field]: e.detail.value }
    if (field === 'laborFee' || field === 'partFee') line.amount = lineAmount(line)
    this.setData({ [`editor.lines[${index}]`]: line })
  },

  async onSaveDraft() {
    if (this.data.saving) return
    const issueId = this.data.editor.issueId
    if (!issueId) {
      wx.showToast({ title: '请选择关联问题', icon: 'none' })
      return
    }
    const sourceLines = this.data.editor.lines || []
    const lines = sourceLines.map((l) => ({
      issueId,
      name: (l.name || '').trim(),
      plan: l.plan || '',
      partBrand: l.plan === '修复' ? '' : (l.partBrand || '').trim(),
      partFee: l.plan === '换配件' ? Number(l.partFee) || 0 : 0,
      laborFee: Number(l.laborFee) || 0,
      amount: lineAmount(l),
      createsWork: true,
    }))
    if (!lines.length || lines.some((l) => !l.name)) {
      wx.showToast({ title: '请填写名称', icon: 'none' })
      return
    }
    if (lines.some((l) => !l.plan)) {
      wx.showToast({ title: '请选择维修方案', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      if (this.data.editor.quoteId) {
        await api.updateRepairQuoteDraft(this.data.albumId, this.data.editor.quoteId, { lines })
        wx.showToast({ title: '草稿已更新', icon: 'none' })
      } else {
        const created = await api.createRepairQuote(this.data.albumId, {
          kind: 'formal',
          issueId,
          lines,
        })
        if (created && created.id) this.setData({ activeQuoteId: created.id })
        wx.showToast({ title: '草稿已保存', icon: 'none' })
      }
      this.onCloseEditor()
      await this.refresh()
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  onSend() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    wx.showModal({
      title: `发送 ${detail.code}`,
      content: '发送后该版本冻结，等待车主逐项决定；后续变更需新建版本，不覆盖本次报价。',
      confirmText: '确认发送',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.sendRepairQuote(this.data.albumId, detail.id)
          await this.refresh()
          wx.showToast({ title: `${detail.code} 已发送`, icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
        }
      },
    })
  },

  async onDecideLine(e) {
    const lineId = e.currentTarget.dataset.id
    const decision = e.currentTarget.dataset.decision
    const detail = this.data.d && this.data.d.detail
    if (!lineId || !decision || !detail) return
    try {
      await api.decideRepairLines(
        this.data.albumId,
        detail.id,
        [{ lineId, decision }],
        'merchant',
      )
      await this.refresh()
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '提交失败', icon: 'none' })
    }
  },

  onConfirmQuote() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    wx.showModal({
      title: '代车主确认报价',
      content: '请确认已获得车主授权',
      confirmText: '已获授权',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.confirmRepairQuote(this.data.albumId, detail.id, { channel: 'merchant' })
          await this.refresh()
          wx.showToast({ title: '报价已确认', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '确认失败', icon: 'none' })
        }
      },
    })
  },

  onCancelDraft() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    wx.showModal({
      title: `作废 ${detail.code}`,
      content: '作废后该草稿不再用于报价，需要重新创建。',
      success: async (res) => {
        if (!res.confirm) return
        try {
          await api.cancelRepairQuote(this.data.albumId, detail.id)
          await this.refresh()
          wx.showToast({ title: '草稿已作废', icon: 'none' })
        } catch (e) {
          wx.showToast({ title: (e && e.message) || '操作失败', icon: 'none' })
        }
      },
    })
  },

  onOwner() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/owner-progress?albumId=${this.data.albumId}` })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },
})
