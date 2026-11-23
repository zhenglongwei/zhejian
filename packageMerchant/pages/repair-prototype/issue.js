const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')

function buildSteps(detail) {
  const issueTotal = (detail.projects || [])
    .filter((p) => p.state !== '已暂缓' && p.state !== '已拒绝')
    .map((p) => `${p.name} ${p.priceText} · ${p.state}`)
    .join('；')
  const done = detail.status === '已完成'
  return [
    {
      no: 1,
      title: '诉求与留证',
      status: '已完成',
      tone: 'green',
      desc: `${detail.evidence.length || 0} 张接车图`,
      evidence: detail.evidence,
    },
    {
      no: 2,
      title: '诊断与拆检授权',
      status: '已确认',
      tone: 'green',
      desc: '授权拆检以查明故障点，不含配件更换',
      evidence: [],
    },
    {
      no: 3,
      title: '技师诊断结论',
      status: '已记录',
      tone: 'green',
      desc: detail.diagnosis || '待诊断',
      ai: true,
      evidence: [],
    },
    {
      no: 4,
      title: '报价与施工',
      status: detail.status,
      tone: detail.tone,
      desc: issueTotal || '尚未形成报价',
      evidence: [],
    },
    {
      no: 5,
      title: '完工验证',
      status: done ? '已完成' : '待复检',
      tone: done ? 'green' : 'orange',
      desc: '施工完成后记录清洁、复检结果与对照图。',
      evidence: [],
    },
  ]
}

Page({
  data: {
    d: null,
    steps: [],
    aiOpen: false,
    issueId: '',
    albumId: '',
  },

  onLoad(options) {
    this.setData({
      albumId: (options && options.albumId) || '',
      issueId: (options && options.id) || '',
    })
  },

  onShow() {
    if (this.data.albumId) this.refresh()
  },

  async refresh() {
    if (!this.data.albumId) {
      this.setData({ d: null, steps: [] })
      return
    }
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const detail = adapter.toIssueDetail(view, this.data.issueId)
      if (!detail) {
        this.setData({ d: null, steps: [] })
      } else {
        this.setData({ d: detail, steps: buildSteps(detail) })
      }
    } catch (e) {
      this.setData({ d: null, steps: [] })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onToggleAi() {
    this.setData({ aiOpen: !this.data.aiOpen })
  },

  onQuote() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}` })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },

  onOwner() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/owner-progress?albumId=${this.data.albumId}` })
  },
})
