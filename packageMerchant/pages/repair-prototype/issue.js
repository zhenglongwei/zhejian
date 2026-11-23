const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_EVIDENCE = 9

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
      desc: `${detail.evidence.length || 0} 张留证图`,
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
    mode: 'view',
    form: { title: '', summary: '', diagnosis: '', evidence: [] },
    saving: false,
  },

  onLoad(options) {
    const opts = options || {}
    const mode = opts.mode === 'create' ? 'create' : 'view'
    this.setData({
      albumId: opts.albumId || '',
      issueId: opts.id || '',
      mode,
    })
  },

  onShow() {
    if (!this.data.albumId) return
    if (this.data.mode === 'create') {
      this.setData({ form: { title: '', summary: '', diagnosis: '', evidence: [] } })
      return
    }
    this.refresh()
  },

  async refresh() {
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const detail = adapter.toIssueDetail(view, this.data.issueId)
      if (!detail) {
        this.setData({ d: null, steps: [] })
      } else {
        this.setData({
          d: detail,
          steps: buildSteps(detail),
          form: {
            title: detail.title,
            summary: detail.rawSummary || '',
            diagnosis: detail.diagnosis || '',
            evidence: (detail.evidence || []).map((e) => e.url).filter(Boolean),
          },
        })
      }
    } catch (e) {
      this.setData({ d: null, steps: [] })
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value })
  },

  async onPickImage() {
    const current = this.data.form.evidence || []
    const remain = MAX_EVIDENCE - current.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_EVIDENCE} 张`, icon: 'none' })
      return
    }
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((f) => f.tempFilePath)
        if (!paths.length) return
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((x) => x.url)
          if (!urls.length) throw new Error('上传失败')
          this.setData({ 'form.evidence': current.concat(urls) })
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
        }
      },
    })
  },

  onRemoveImage(e) {
    const index = Number(e.currentTarget.dataset.index)
    const list = (this.data.form.evidence || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ 'form.evidence': list })
  },

  async onSaveIssue() {
    if (this.data.saving) return
    const form = this.data.form
    const title = (form.title || '').trim()
    if (!title) {
      wx.showToast({ title: '请填写问题标题', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      const payload = {
        title,
        summary: (form.summary || '').trim(),
        diagnosis: (form.diagnosis || '').trim(),
        evidence: (form.evidence || []).map((url) => ({ url })),
      }
      if (this.data.mode === 'create') {
        await api.createRepairIssue(this.data.albumId, { ...payload, source: 'detection' })
        wx.showToast({ title: '已新增问题', icon: 'none' })
        setTimeout(() => wx.navigateBack(), 600)
      } else {
        await api.updateRepairIssue(this.data.albumId, this.data.issueId, payload)
        this.refresh()
        wx.showToast({ title: '已保存', icon: 'none' })
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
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
