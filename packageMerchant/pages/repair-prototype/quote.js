const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

function emptyLine() {
  return { issueId: '', issueLabel: '不关联问题', name: '', amount: '' }
}

Page({
  data: {
    d: null,
    activeCode: '',
    albumId: '',
    prefillIssueId: '',
    editor: { open: false, quoteId: '', lines: [] },
    saving: false,
  },

  onLoad(options) {
    const opts = options || {}
    this.setData({
      albumId: opts.albumId || '',
      activeCode: opts.code || '',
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
      const active =
        this.data.activeCode || ((view.quotes || [])[0] && (view.quotes || [])[0].code) || ''
      this.setData({ activeCode: active, d: adapter.toQuotePage(view, active) })
      if (!this._prefillUsed && this.data.prefillIssueId) {
        this._prefillUsed = true
        const existing = (view.quotes || []).filter((q) => q.status !== 'cancelled')
        if (!existing.length) this.onNewQuote()
      }
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onSelectVersion(e) {
    const code = e.currentTarget.dataset.code
    if (!code || code === this.data.activeCode) return
    this.setData({ activeCode: code })
    if (this._view) {
      this.setData({ d: adapter.toQuotePage(this._view, code) })
    }
  },

  onNewQuote() {
    const draft = ((this.data.d && this.data.d.versions) || []).find(
      (v) => v.rawStatus === 'draft',
    )
    if (draft) {
      wx.showToast({ title: `已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    const lines = [emptyLine()]
    const pref = (this.data.d && this.data.d.issues || []).find(
      (i) => i.id === this.data.prefillIssueId,
    )
    if (pref) {
      lines[0].issueId = pref.id
      lines[0].issueLabel = pref.label
      lines[0].name = pref.title
    }
    this.setData({ editor: { open: true, quoteId: '', lines } })
  },

  onEditDraft() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    const options = (this.data.d && this.data.d.issueOptions) || []
    const lines = (detail.lines || []).map((l) => {
      const option = options.find((o) => o.id === (l.issueId || ''))
      return {
        issueId: l.issueId || '',
        issueLabel: option ? option.label : '不关联问题',
        name: l.name,
        amount: String(l.amount || 0),
      }
    })
    this.setData({
      editor: { open: true, quoteId: detail.id, lines: lines.length ? lines : [emptyLine()] },
    })
  },

  onCloseEditor() {
    this.setData({ editor: { open: false, quoteId: '', lines: [] } })
  },

  onAddLine() {
    this.setData({ 'editor.lines': (this.data.editor.lines || []).concat(emptyLine()) })
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.editor.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    lines.splice(index, 1)
    this.setData({ 'editor.lines': lines })
  },

  onLineIssue(e) {
    const index = Number(e.currentTarget.dataset.index)
    const option = ((this.data.d && this.data.d.issueOptions) || [])[Number(e.detail.value)]
    if (!option) return
    const patch = {
      [`editor.lines[${index}].issueId`]: option.id || '',
      [`editor.lines[${index}].issueLabel`]: option.label,
    }
    if (option.id && !(this.data.editor.lines[index].name || '').trim()) {
      patch[`editor.lines[${index}].name`] = option.title
    }
    this.setData(patch)
  },

  onLineInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`editor.lines[${index}].${field}`]: e.detail.value })
  },

  async onSaveDraft() {
    if (this.data.saving) return
    const lines = (this.data.editor.lines || []).map((l) => ({
      issueId: l.issueId || null,
      name: (l.name || '').trim(),
      amount: Number(l.amount) || 0,
      createsWork: true,
    }))
    if (!lines.length || lines.some((l) => !l.name)) {
      wx.showToast({ title: '请填写项目和名称', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      if (this.data.editor.quoteId) {
        await api.updateRepairQuoteDraft(this.data.albumId, this.data.editor.quoteId, { lines })
        wx.showToast({ title: '草稿已更新', icon: 'none' })
      } else {
        const created = await api.createRepairQuote(this.data.albumId, { kind: 'formal', lines })
        if (created && created.code) this.setData({ activeCode: created.code })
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

  async onResetLine(e) {
    const lineId = e.currentTarget.dataset.id
    const detail = this.data.d && this.data.d.detail
    if (!lineId || !detail) return
    try {
      await api.decideRepairLines(
        this.data.albumId,
        detail.id,
        [{ lineId, decision: 'pending' }],
        'merchant',
      )
      await this.refresh()
      wx.showToast({ title: '已撤销', icon: 'none' })
    } catch (err) {
      wx.showToast({ title: (err && err.message) || '撤销失败', icon: 'none' })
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
