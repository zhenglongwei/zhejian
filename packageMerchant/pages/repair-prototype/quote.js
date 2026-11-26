const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const aiHelper = require('./ai-helper')
const { REPAIR_SERVICE_ITEMS } = require('../../../constants/repair-service-items')
const { BUSINESS_TYPE_OPTIONS, BUSINESS_TYPE_LABEL } = require('../../../constants/repair-order')

function btLabel(key) {
  return BUSINESS_TYPE_LABEL[key] || '维修'
}

function btIndex(key) {
  const i = BUSINESS_TYPE_OPTIONS.findIndex((o) => o.key === (key || 'repair'))
  return i < 0 ? 0 : i
}

function emptyLine(name, businessType) {
  const bt = businessType || 'repair'
  return {
    name: name || '',
    businessType: bt,
    businessTypeLabel: btLabel(bt),
    businessTypeIndex: btIndex(bt),
    plan: '',
    partBrand: '',
    partFee: '0',
    laborFee: '',
    amount: 0,
    isFree: false,
    locked: false, // 已同意的来源行在编辑器内置灰，不可删改
  }
}

function lineAmount(line) {
  const laborFee = Number(line.laborFee) || 0
  const partFee = Number(line.partFee) || 0
  return laborFee + partFee
}

/** 把后端行转成编辑器行：已同意的行锁住，保持 originLineId 以便后端识别未改动 */
function lineToEditor(l) {
  const bt = l.businessType || 'repair'
  return {
    originLineId: l.originLineId || l.id,
    name: l.name || '',
    businessType: bt,
    businessTypeLabel: btLabel(bt),
    businessTypeIndex: btIndex(bt),
    plan: l.plan || '',
    partBrand: l.partBrand || '',
    partFee: String(Number(l.partFee) || 0),
    laborFee: l.laborFee ? String(l.laborFee) : '',
    amount: lineAmount(l),
    isFree: !!l.isFree,
    locked: l.decision === 'agree',
  }
}

Page({
  data: {
    d: null,
    activeQuoteId: '',
    albumId: '',
    repairPlans: ['换配件', '修复'],
    businessTypeOptions: BUSINESS_TYPE_OPTIONS,
    businessTypeLabels: BUSINESS_TYPE_OPTIONS.map((o) => o.label),
    serviceItems: REPAIR_SERVICE_ITEMS,
    editor: {
      open: false,
      quoteId: '',
      copyFromCode: '',
      lines: [],
    },
    saving: false,
    aiLoading: false,
    aiSuggestions: [],
    aiReason: '',
  },

  onLoad(options) {
    const opts = options || {}
    this.setData({
      albumId: opts.albumId || '',
      activeQuoteId: opts.quoteId || '',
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
      const d = adapter.toQuotePage(view, this.data.activeQuoteId)
      this.setData({ activeQuoteId: d.activeQuoteId, d })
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
      this.setData({ d: adapter.toQuotePage(this._view, quoteId) })
    }
  },

  onNewQuote() {
    const d = this.data.d
    const draft = (d.versions || []).find((v) => v.rawStatus === 'draft')
    if (draft) {
      wx.showToast({ title: `已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    // 未发送的草稿走编辑；已发出的版本复制项目后生成下一版（已同意行锁定）
    const previous = d.detail
    const lines =
      previous && previous.lines.length
        ? previous.lines.map(lineToEditor)
        : [emptyLine('', 'repair')]
    this.setData({
      editor: {
        open: true,
        quoteId: '',
        copyFromCode: previous ? previous.code : '',
        lines,
      },
    })
  },

  onEditDraft() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    const lines = (detail.lines || []).map(lineToEditor)
    this.setData({
      editor: {
        open: true,
        quoteId: detail.id,
        copyFromCode: '',
        lines: lines.length ? lines : [emptyLine('', 'repair')],
      },
    })
  },

  onCloseEditor() {
    this.setData({
      editor: { open: false, quoteId: '', copyFromCode: '', lines: [] },
    })
  },

  onAddLine() {
    const lines = (this.data.editor.lines || []).concat(emptyLine('', 'repair'))
    this.setData({ 'editor.lines': lines })
  },

  /** 常用项目点一下加一行，价格留空由门店填写 */
  onQuickItem(e) {
    if (!this.data.editor.open || this.data.saving) return
    const item = (this.data.serviceItems || [])[Number(e.currentTarget.dataset.index)]
    if (!item) return
    const line = { ...emptyLine(item.name, item.businessType), plan: item.plan }
    const filled = (this.data.editor.lines || []).filter((l) => (l.name || '').trim())
    this.setData({ 'editor.lines': filled.concat(line) })
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.editor.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    const remove = () => {
      lines.splice(index, 1)
      this.setData({ 'editor.lines': lines })
    }
    if (lines[index] && lines[index].locked) {
      wx.showModal({
        title: '删除已同意项目',
        content: '该项目车主已同意。从新版本删除后，需车主重新确认报价。确定删除？',
        confirmText: '删除',
        success: (res) => {
          if (res.confirm) remove()
        },
      })
      return
    }
    remove()
  },

  onLinePlan(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (this.data.editor.lines[index] && this.data.editor.lines[index].locked) return
    const plan = this.data.repairPlans[Number(e.detail.value)]
    if (!plan) return
    const line = { ...this.data.editor.lines[index], plan }
    line.amount = lineAmount(line)
    this.setData({ [`editor.lines[${index}]`]: line })
  },

  onLineBusinessType(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (this.data.editor.lines[index] && this.data.editor.lines[index].locked) return
    const option = this.data.businessTypeOptions[Number(e.detail.value)]
    if (!option) return
    const line = { ...this.data.editor.lines[index], businessType: option.key, businessTypeLabel: option.label, businessTypeIndex: Number(e.detail.value) }
    this.setData({ [`editor.lines[${index}]`]: line })
  },

  onLineInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (this.data.editor.lines[index] && this.data.editor.lines[index].locked) return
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
    if (!line || line.locked) return
    const isFree = !line.isFree
    const next = isFree
      ? { ...line, isFree: true, partFee: '0', laborFee: '0', amount: 0 }
      : { ...line, isFree: false }
    this.setData({ [`editor.lines[${index}]`]: next })
  },

  async onSaveDraft() {
    if (this.data.saving) return
    const sourceLines = this.data.editor.lines || []
    const lines = sourceLines.map((l) => ({
      originLineId: l.originLineId || '',
      name: (l.name || '').trim(),
      businessType: l.businessType || 'repair',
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
          issueId: '',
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
      content: '发送后该版本冻结，等待车主勾选确认；要修改请生成新版本，原版留档。',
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
