const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const aiHelper = require('./ai-helper')
const aiMock = require('./ai-mock')
const { REPAIR_SERVICE_ITEMS } = require('../../../constants/repair-service-items')

function emptyLine(issueId, name) {
  return {
    issueId: issueId || '',
    name: name || '',
    plan: '',
    partBrand: '',
    partFee: '0',
    laborFee: '',
    amount: 0,
    isFree: false,
  }
}

function lineAmount(line) {
  const laborFee = Number(line.laborFee) || 0
  const partFee = Number(line.partFee) || 0
  return laborFee + partFee
}

Page({
  data: {
    d: null,
    activeQuoteId: '',
    albumId: '',
    prefillIssueId: '',
    repairPlans: ['换配件', '修复'],
    serviceItems: REPAIR_SERVICE_ITEMS,
    editor: {
      open: false,
      quoteId: '',
      issueId: '',
      issueLabel: '',
      copyFromCode: '',
      lines: [],
    },
    saving: false,
    aiText: '',
    aiLoadingQuote: false,
    aiLoading: false,
    aiSuggestions: [],
    aiReason: '',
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
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onSelectIssue(e) {
    const issueId = e.currentTarget.dataset.id
    if (!issueId || issueId === this.data.d.activeIssueId) return
    this.setData({ activeQuoteId: '' })
    if (this._view) {
      this.setData({ d: adapter.toQuotePage(this._view, '', issueId) })
    }
  },

  onSelectVersion(e) {
    const quoteId = e.currentTarget.dataset.id
    if (!quoteId || quoteId === this.data.activeQuoteId) return
    this.setData({ activeQuoteId: quoteId })
    if (this._view) {
      this.setData({
        d: adapter.toQuotePage(this._view, quoteId, this.data.d.activeIssueId),
      })
    }
  },

  onNewQuote() {
    const d = this.data.d
    // 无维修问题（常规保养）也允许直接开报价
    const issueId = (d && d.activeIssueId) || ''
    const draft = (d.versions || []).find((v) => v.rawStatus === 'draft')
    if (draft) {
      wx.showToast({ title: `已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    // 未发送的草稿走编辑，不生成新版本；已发出的版本复制项目后生成下一版
    const previous = d.detail
    const lines = previous && previous.lines.length
      ? previous.lines.map((l) => ({
          issueId,
          originLineId: l.originLineId || l.id,
          name: l.name || '',
          plan: l.plan || '',
          partBrand: l.partBrand || '',
          partFee: String(Number(l.partFee) || 0),
          laborFee: l.laborFee ? String(l.laborFee) : '',
          amount: lineAmount(l),
          isFree: !!l.isFree,
        }))
      : [emptyLine(issueId, d.activeIssueLabel)]
    this.setData({
      editor: {
        open: true,
        quoteId: '',
        issueId,
        issueLabel: d.activeIssueLabel || '常规保养',
        copyFromCode: previous ? previous.code : '',
        lines,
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
        originLineId: l.originLineId || '',
        name: l.name || '',
        plan: l.plan || '',
        partBrand: l.partBrand || '',
        partFee: String(Number(l.partFee) || 0),
        laborFee: l.laborFee ? String(l.laborFee) : '',
        amount: 0,
        isFree: !!l.isFree,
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
        copyFromCode: '',
        lines: lines.length ? lines : [emptyLine(detail.issueId)],
      },
    })
  },

  onCloseEditor() {
    this.setData({
      editor: { open: false, quoteId: '', issueId: '', issueLabel: '', copyFromCode: '', lines: [] },
    })
  },

  onAddLine() {
    const lines = (this.data.editor.lines || []).concat(emptyLine(this.data.editor.issueId))
    this.setData({ 'editor.lines': lines })
  },

  /** 常用项目点一下加一行，价格留空由门店填写 */
  onQuickItem(e) {
    if (!this.data.editor.open || this.data.saving) return
    const item = (this.data.serviceItems || [])[Number(e.currentTarget.dataset.index)]
    if (!item) return
    const line = { ...emptyLine(this.data.editor.issueId), name: item.name, plan: item.plan }
    const filled = (this.data.editor.lines || []).filter((l) => (l.name || '').trim())
    this.setData({ 'editor.lines': filled.concat(line) })
  },

  onAiInput(e) {
    this.setData({ aiText: e.detail.value })
  },

  /** 交互预览：本地模拟 AI 生成报价行，接入后端后替换为真实接口 */
  async onAiFillQuote() {
    const text = (this.data.aiText || '').trim()
    if (!text) {
      wx.showToast({ title: '先描述要修什么', icon: 'none' })
      return
    }
    if (!this.data.editor.open) {
      wx.showToast({ title: '请先新建报价', icon: 'none' })
      return
    }
    if (this.data.aiLoadingQuote || this.data.saving) return
    this.setData({ aiLoadingQuote: true })
    try {
      const guesses = await aiMock.parseQuote(text)
      const issueId = this.data.editor.issueId
      const existing = (this.data.editor.lines || []).filter((l) => (l.name || '').trim())
      const added = guesses.map((guess) => {
        const line = { ...emptyLine(issueId), ...guess }
        line.amount = lineAmount(line)
        return line
      })
      const lines = existing.concat(added).slice(0, 8)
      this.setData({
        'editor.lines': lines.length ? lines : [emptyLine(issueId)],
        aiLoadingQuote: false,
      })
    } catch (e) {
      this.setData({ aiLoadingQuote: false })
      wx.showToast({ title: 'AI 生成失败，请手动录入', icon: 'none' })
    }
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.editor.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    lines.splice(index, 1)
    this.setData({ 'editor.lines': lines })
  },

  onLinePlan(e) {
    const index = Number(e.currentTarget.dataset.index)
    const plan = this.data.repairPlans[Number(e.detail.value)]
    if (!plan) return
    const line = { ...this.data.editor.lines[index], plan }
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

  /** 免费项必须显式选择：勾选后价格清零并锁住输入 */
  onToggleFree(e) {
    const index = Number(e.currentTarget.dataset.index)
    const line = this.data.editor.lines[index]
    if (!line) return
    const isFree = !line.isFree
    const next = isFree
      ? { ...line, isFree: true, partFee: '0', laborFee: '0', amount: 0 }
      : { ...line, isFree: false }
    this.setData({ [`editor.lines[${index}]`]: next })
  },

  async onSaveDraft() {
    if (this.data.saving) return
    const issueId = this.data.editor.issueId || ''
    const sourceLines = this.data.editor.lines || []
    const lines = sourceLines.map((l) => ({
      issueId,
      originLineId: l.originLineId || '',
      name: (l.name || '').trim(),
      plan: l.plan || '',
      partBrand: (l.partBrand || '').trim(),
      partFee: l.isFree ? 0 : Number(l.partFee) || 0,
      laborFee: l.isFree ? 0 : Number(l.laborFee) || 0,
      amount: l.isFree ? 0 : lineAmount(l),
      isFree: !!l.isFree,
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
    if (lines.some((l) => !l.isFree && !(l.amount > 0))) {
      wx.showToast({ title: '请填写价格，或标记为免费', icon: 'none' })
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
        wx.showToast({ title: created && created.code ? `已生成 ${created.code}` : '已保存', icon: 'none' })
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

  onAiCheckQuote() {
    const detail = this.data.d && this.data.d.detail
    if (!detail || detail.rawStatus !== 'draft') {
      wx.showToast({ title: '仅草稿可 AI 检查', icon: 'none' })
      return
    }
    aiHelper.generate(this, this.data.albumId, 'quote', { quoteId: detail.id })
  },

  onAiPanelTap(e) {
    const { action, id } = e.currentTarget.dataset
    if (!id) return
    if (action === 'accept') aiHelper.accept(this, this.data.albumId, id)
    else if (action === 'ignore') aiHelper.ignore(this, this.data.albumId, id)
  },
})
