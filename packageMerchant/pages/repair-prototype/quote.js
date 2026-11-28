const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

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
    navTitle: '报价',
    activeQuoteId: '',
    albumId: '',
    prefillIssueId: '',
    repairPlans: ['换配件', '修复'],
    editor: {
      open: false,
      quoteId: '',
      issueId: '',
      issueLabel: '',
      copyFromCode: '',
      lines: [],
      dirty: false,
    },
    saving: false,
    sending: false,
    sendSheet: { open: false, items: [], checked: {}, checkedCount: 0 },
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
      this.setData({ activeQuoteId: d.activeQuoteId, d, navTitle: d.activeIssueLabel || '报价' })
      this.maybeAutoOpen(d)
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
        d: adapter.toQuotePage(this._view, quoteId, this.data.d.activeIssueId),
      })
    }
  },

  /** 进入页面或切到下一项时，若该行项目还没报价，自动展开录入表单 */
  maybeAutoOpen(d) {
    if (this._forceOpen) {
      this._forceOpen = false
      if (d && d.activeIssueId) this.openEditor(d.activeIssueId, d)
      return
    }
    if (this._didAutoOpen) return
    this._didAutoOpen = true
    if (d && d.activeIssueId && !(d.versions && d.versions.length)) {
      this.openEditor(d.activeIssueId, d)
    }
  },

  /** 打开报价录入：有旧版本则复制项目生成新版本，否则用行项目名预填一行。
   *  d 传最新视图（setData 尚未 flush 时避免读到旧 issue 的数据）。 */
  openEditor(issueId, d) {
    d = d || this.data.d
    issueId = issueId || (d && d.activeIssueId) || ''
    const previous = d && d.detail
    const lines = previous && previous.lines && previous.lines.length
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
      : [emptyLine(issueId, (d && d.activeIssueLabel) || '')]
    this.setData({
      editor: {
        open: true,
        quoteId: '',
        issueId,
        issueLabel: (d && d.activeIssueLabel) || '常规保养',
        copyFromCode: previous ? previous.code : '',
        lines,
        dirty: false,
      },
    })
  },

  onNewQuote() {
    const d = this.data.d
    const draft = ((d && d.versions) || []).find((v) => v.rawStatus === 'draft')
    if (draft) {
      wx.showToast({ title: `已有草稿 ${draft.code}，请先编辑或作废`, icon: 'none' })
      return
    }
    // 无行项目（常规保养）也允许直接开报价
    this.openEditor((d && d.activeIssueId) || '')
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
        dirty: false,
      },
    })
  },

  onCloseEditor() {
    this.setData({
      editor: { open: false, quoteId: '', issueId: '', issueLabel: '', copyFromCode: '', lines: [], dirty: false },
    })
  },

  /** 详情卡整卡点击：草稿→编辑；已发出/已确认→修改报价（生成新版本）；已作废→不响应 */
  onCardTap() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    const status = detail.rawStatus
    if (status === 'draft') return this.onEditDraft()
    if (status === 'issued' || status === 'confirmed') return this.onNewQuote()
  },

  /** 自定义导航栏返回：编辑中有未保存修改时先确认，避免丢内容 */
  onBackNav() {
    const editor = this.data.editor
    if (editor && editor.open && editor.dirty) {
      wx.showModal({
        title: '有未保存的修改',
        content: '离开后修改将丢失，确定离开吗？',
        confirmText: '离开',
        confirmColor: '#1269f2',
        success: (res) => {
          if (res.confirm) this.leavePage()
        },
      })
      return
    }
    this.leavePage()
  },

  leavePage() {
    const pages = getCurrentPages()
    if (pages.length > 1) {
      wx.navigateBack()
    } else {
      wx.reLaunch({ url: '/pages/mine/index' })
    }
  },

  onRemoveLine(e) {
    const index = Number(e.currentTarget.dataset.index)
    const lines = (this.data.editor.lines || []).slice()
    if (lines.length <= 1) return
    if (Number.isNaN(index) || index < 0 || index >= lines.length) return
    lines.splice(index, 1)
    this.setData({ 'editor.lines': lines, 'editor.dirty': true })
  },

  onLinePlan(e) {
    const index = Number(e.currentTarget.dataset.index)
    const plan = this.data.repairPlans[Number(e.detail.value)]
    if (!plan) return
    const line = { ...this.data.editor.lines[index], plan }
    line.amount = lineAmount(line)
    this.setData({ [`editor.lines[${index}]`]: line, 'editor.dirty': true })
  },

  onLineInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field) return
    const line = { ...this.data.editor.lines[index], [field]: e.detail.value }
    if (field === 'laborFee' || field === 'partFee') line.amount = lineAmount(line)
    this.setData({ [`editor.lines[${index}]`]: line, 'editor.dirty': true })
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
    this.setData({ [`editor.lines[${index}]`]: next, 'editor.dirty': true })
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

  /** 打开「发送给车主」勾选弹层：已报价未通知的草稿默认全选 */
  onOpenSendSheet() {
    const items = (this.data.d && this.data.d.unsentDrafts) || []
    if (!items.length) {
      wx.showToast({ title: '没有可发送的报价', icon: 'none' })
      return
    }
    const checked = {}
    items.forEach((it) => { checked[it.id] = true })
    this.setData({ sendSheet: { open: true, items, checked, checkedCount: items.length } })
  },

  onSendSheetChange(e) {
    const values = (e && e.detail && e.detail.value) || []
    const checked = {}
    values.forEach((id) => { checked[id] = true })
    this.setData({ 'sendSheet.checked': checked, 'sendSheet.checkedCount': values.length })
  },

  onCloseSendSheet() {
    if (this.data.sending) return
    this.setData({ 'sendSheet.open': false })
  },

  async onConfirmSendSheet() {
    if (this.data.sending) return
    const checked = this.data.sendSheet.checked || {}
    const ids = Object.keys(checked).filter((id) => checked[id])
    if (!ids.length) {
      wx.showToast({ title: '请至少选择一项', icon: 'none' })
      return
    }
    this.setData({ sending: true })
    try {
      const res = await api.batchIssueRepairQuote(this.data.albumId, ids)
      const sent = (res && res.sent) || []
      const skipped = (res && res.skipped) || []
      this.setData({ 'sendSheet.open': false })
      await this.refresh()
      let msg = sent.length ? `已发送 ${sent.length} 项` : '发送完成'
      if (skipped.length) msg += `，${skipped.length} 项未发出`
      wx.showToast({ title: msg, icon: 'none' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
    } finally {
      this.setData({ sending: false })
    }
  },

  /** 跳到下一个还没报价的行项目并自动展开录入 */
  onNextQuote() {
    const next = this.data.d && this.data.d.nextIssueToQuoteId
    if (!next) return
    this._forceOpen = true
    this.setData({ prefillIssueId: next, activeQuoteId: '' })
    this.refresh()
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
