const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

Page({
  data: {
    d: null,
    activeQuoteId: '',
    albumId: '',
    prefillIssueId: '',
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
    if (this.data.albumId) this.refresh()
  },

  async refresh() {
    if (!this.data.albumId) {
      this.setData({ d: null })
      return
    }
    wx.showLoading({ title: '加载中', mask: true })
    let d = null
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      this._view = view
      d = adapter.toQuotePage(view, this.data.activeQuoteId, this.data.prefillIssueId)
      this.setData({ activeQuoteId: d.activeQuoteId, d })
      wx.setNavigationBarTitle({ title: d.activeIssueLabel || '报价' })
    } catch (e) {
      this.setData({ d: null })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
    if (d) this.maybeAutoEdit(d)
  },

  /** 首次进入且当前行项目还没有报价：直接进编辑页，省掉再点一次 */
  maybeAutoEdit(d) {
    if (this._autoOpened) return
    this._autoOpened = true
    if (d && d.activeIssueId && !d.versions.length) {
      this.gotoEdit(d.activeIssueId)
    }
  },

  /** 报价录入是独立页面：返回只会退回报价页，不会一路退回主线 */
  gotoEdit(issueId) {
    const q = issueId ? `&issueId=${issueId}` : ''
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote-edit?albumId=${this.data.albumId}${q}`,
    })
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

  /** 详情卡整卡点击：草稿→编辑；已发出/已确认→修改报价（生成新版本）；已作废→不响应 */
  onCardTap() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    const status = detail.rawStatus
    if (status === 'draft') return this.onEditDraft()
    if (status === 'issued' || status === 'confirmed') return this.onNewQuote()
  },

  onEditDraft() {
    const detail = this.data.d && this.data.d.detail
    if (!detail) return
    if (!detail.issueId) {
      wx.showToast({ title: '历史跨问题报价仅保留查看', icon: 'none' })
      return
    }
    this.gotoEdit(detail.issueId)
  },

  onNewQuote() {
    const d = this.data.d
    const detail = d && d.detail
    if (detail && !detail.issueId) {
      wx.showToast({ title: '历史跨问题报价仅保留查看', icon: 'none' })
      return
    }
    this.gotoEdit((detail && detail.issueId) || (d && d.activeIssueId) || '')
  },

  /** 继续报价：切到下一个还没报价的行项目并直接进编辑页 */
  onNextQuote() {
    const next = this.data.d && this.data.d.nextIssueToQuoteId
    if (!next) return
    this.setData({ prefillIssueId: next, activeQuoteId: '' })
    this.gotoEdit(next)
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
