const api = require('../../../services/merchant-repair')

function emptyLine(issueId, name) {
  return {
    issueId: issueId || '',
    originLineId: '',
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

/** 后端报价行 → 表单行（保留原始 id 以便新版本对应到同一项目） */
function toFormLine(l, issueId) {
  const line = {
    issueId: l.issueId || issueId || '',
    originLineId: l.originLineId || l.id || '',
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
}

Page({
  data: {
    albumId: '',
    issueId: '',
    title: '报价录入',
    ready: false,
    saving: false,
    dirty: false,
    repairPlans: ['换配件', '修复'],
    // draft：编辑已有草稿；copy：基于已发出报价生成新版本；new：全新报价
    mode: 'new',
    quoteId: '',
    copyFromCode: '',
    lines: [],
  },

  onLoad(options) {
    const opts = options || {}
    this.setData({
      albumId: opts.albumId || '',
      issueId: opts.issueId || '',
      quoteId: opts.quoteId || '',
    })
  },

  onShow() {
    // 首次进入才拉取预填，返回页面不覆盖已输入内容
    if (!this._loaded) {
      this._loaded = true
      this.load()
    }
  },

  async load() {
    const { albumId, issueId, quoteId } = this.data
    if (!albumId) return
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(albumId)
      const issues = view.issues || []
      const issue = issues.find((i) => i.id === issueId)
      const title = (issue && issue.title) || '常规保养'
      const quotes = (view.quotes || []).filter((q) => (q.issueId || '') === issueId)
      // 优先编辑该行项目已有草稿；否则基于已发出/已确认版本生成新版本
      const draft =
        quotes.find((q) => quoteId && q.id === quoteId && q.status === 'draft') ||
        quotes.find((q) => q.status === 'draft') ||
        null
      const latestIssued =
        [...quotes].reverse().find((q) => ['issued', 'confirmed'].includes(q.status)) || null

      let mode = 'new'
      let copyFromCode = ''
      let sourceLines = []
      if (draft) {
        mode = 'draft'
        sourceLines = draft.lines || []
      } else if (latestIssued) {
        mode = 'copy'
        copyFromCode = latestIssued.code
        sourceLines = latestIssued.lines || []
      }
      const lines = sourceLines.length
        ? sourceLines.map((l) => toFormLine(l, issueId))
        : [emptyLine(issueId, title)]

      wx.setNavigationBarTitle({ title })
      this.setData({
        ready: true,
        title,
        mode,
        quoteId: (draft && draft.id) || '',
        copyFromCode,
        lines,
      })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  /** 有未保存修改时，拦截返回/侧滑，避免误触丢内容 */
  markDirty() {
    if (this.data.dirty) return
    this.setData({ dirty: true })
    if (wx.enableAlertBeforeUnload) {
      try {
        wx.enableAlertBeforeUnload({ message: '修改尚未保存，离开将丢失' })
      } catch (e) {}
    }
  },

  clearDirty() {
    if (!this.data.dirty) return
    this.setData({ dirty: false })
    if (wx.disableAlertBeforeUnload) {
      try {
        wx.disableAlertBeforeUnload()
      } catch (e) {}
    }
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    lines.splice(index, 1)
    this.setData({ lines })
    this.markDirty()
  },

  onLinePlan(e) {
    const index = Number(e.currentTarget.dataset.index)
    const plan = this.data.repairPlans[Number(e.detail.value)]
    if (!plan) return
    const line = { ...this.data.lines[index], plan }
    line.amount = lineAmount(line)
    this.setData({ [`lines[${index}]`]: line })
    this.markDirty()
  },

  onLineInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field) return
    const line = { ...this.data.lines[index], [field]: e.detail.value }
    if (field === 'laborFee' || field === 'partFee') line.amount = lineAmount(line)
    this.setData({ [`lines[${index}]`]: line })
    this.markDirty()
  },

  /** 免费项必须显式选择：勾选后价格清零并锁住输入 */
  onToggleFree(e) {
    const index = Number(e.currentTarget.dataset.index)
    const line = this.data.lines[index]
    if (!line) return
    const isFree = !line.isFree
    const next = isFree
      ? { ...line, isFree: true, partFee: '0', laborFee: '0', amount: 0 }
      : { ...line, isFree: false }
    this.setData({ [`lines[${index}]`]: next })
    this.markDirty()
  },

  onCancel() {
    if (this.data.dirty) {
      wx.showModal({
        title: '修改尚未保存',
        content: '离开后修改将丢失，确定离开吗？',
        confirmText: '离开',
        confirmColor: '#1269f2',
        success: (res) => {
          if (res.confirm) {
            this.clearDirty()
            wx.navigateBack()
          }
        },
      })
      return
    }
    wx.navigateBack()
  },

  async onSave() {
    if (this.data.saving) return
    const issueId = this.data.issueId || ''
    const sourceLines = this.data.lines || []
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
      if (this.data.mode === 'draft' && this.data.quoteId) {
        await api.updateRepairQuoteDraft(this.data.albumId, this.data.quoteId, { lines })
        wx.showToast({ title: '草稿已更新', icon: 'none' })
      } else {
        const created = await api.createRepairQuote(this.data.albumId, {
          kind: 'formal',
          issueId,
          lines,
        })
        wx.showToast({
          title: created && created.code ? `已生成 ${created.code}` : '已保存',
          icon: 'none',
        })
      }
      this.clearDirty()
      setTimeout(() => wx.navigateBack(), 400)
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },
})
