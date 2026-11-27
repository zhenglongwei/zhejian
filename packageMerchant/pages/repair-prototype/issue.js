const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const aiMock = require('./ai-mock')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_EVIDENCE = 9

let aiSeq = 0
function nextKey() {
  aiSeq += 1
  return `ai_${Date.now()}_${aiSeq}`
}

/** 单问题当前最该做的一步：按真实数据推导，不画线性进度 */
function computeIssueAction(detail) {
  const projects = detail.projects || []
  const works = detail.works || []
  if (!projects.length) return { label: '去报价', action: 'quote' }
  const confirmed = projects.some((p) => p.quoteStatus === 'confirmed')
  if (!confirmed) return { label: '去报价', action: 'quote' }
  if (!works.length) return { label: '进入施工', action: 'work' }
  const activeWorks = works.filter((w) => ['pending', 'working', 'rework'].includes(w.status))
  if (activeWorks.length) return { label: '推进施工', action: 'work' }
  const doneWorks = works.filter((w) => w.status === 'done')
  if (works.length && doneWorks.length === works.length) return { label: '完工验证', action: 'work' }
  return null
}

Page({
  data: {
    d: null,
    primaryAction: null,
    issueId: '',
    albumId: '',
    mode: 'view',
    form: { title: '', diagnosis: '', evidence: [] },
    dirty: false,
    saving: false,
    uploading: false,
    aiRecognizing: false,
    aiPhase: 'form',
    aiItems: [],
    aiCheckedCount: 0,
  },

  onLoad(options) {
    const opts = options || {}
    const mode = opts.mode === 'create' ? 'create' : opts.mode === 'edit' ? 'edit' : 'view'
    // 从检测清单「转检测发现」带入时预填问题名称与检查情况
    const decoded = (v) => {
      if (!v) return ''
      try {
        return decodeURIComponent(v)
      } catch (_) {
        return String(v)
      }
    }
    this.setData({
      albumId: opts.albumId || '',
      issueId: opts.id || '',
      mode,
      form: {
        title: mode === 'create' ? decoded(opts.title) : '',
        diagnosis: mode === 'create' ? decoded(opts.diagnosis) : '',
        evidence: [],
      },
      dirty: false,
    })
    const titleMap = { create: '记录检测发现', edit: '编辑问题', view: '维修问题详情' }
    wx.setNavigationBarTitle({ title: titleMap[mode] || '维修问题详情' })
  },

  onShow() {
    if (!this.data.albumId || this.data.mode === 'create') return
    if (!this.data.dirty && !this.data.saving && !this.data.uploading) this.refresh()
  },

  async refresh(options = {}) {
    if (this.data.dirty && !options.force) return
    wx.showLoading({ title: '加载中', mask: true })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const detail = adapter.toIssueDetail(view, this.data.issueId)
      if (!detail) {
        this.setData({ d: null, primaryAction: null })
      } else {
        this.setData({
          d: detail,
          primaryAction: computeIssueAction(detail),
          form: {
            title: detail.title,
            diagnosis: detail.diagnosis || '',
            evidence: (detail.evidence || []).map((e) => e.url).filter(Boolean),
          },
          dirty: false,
        })
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '加载失败', icon: 'none' })
    } finally {
      wx.hideLoading()
    }
  },

  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value, dirty: true })
  },

  async onPickImage() {
    if (this.data.saving || this.data.uploading) return
    const current = this.data.form.evidence || []
    const remain = MAX_EVIDENCE - current.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_EVIDENCE} 张`, icon: 'none' })
      return
    }
    const wasDirty = this.data.dirty
    this.setData({ dirty: true, uploading: true })
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((f) => f.tempFilePath)
        if (!paths.length) {
          this.setData({ uploading: false, dirty: wasDirty })
          return
        }
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((x) => x.url)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.form.evidence || []
          this.setData({ 'form.evidence': latest.concat(urls).slice(0, MAX_EVIDENCE), dirty: true })
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: false })
        }
      },
      fail: () => {
        this.setData({ uploading: false, dirty: wasDirty })
      },
    })
  },

  onRemoveImage(e) {
    if (this.data.saving || this.data.uploading) return
    const index = Number(e.currentTarget.dataset.index)
    const list = (this.data.form.evidence || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= list.length) return
    list.splice(index, 1)
    this.setData({ 'form.evidence': list, dirty: true })
  },

  /** 悬浮 AI 分析：用当前已传照片识别，1 项回填表单，多项展开结果列表 */
  async onAiAnalyze() {
    if (this.data.aiRecognizing || this.data.saving || this.data.uploading) return
    const evidence = this.data.form.evidence || []
    if (!evidence.length) {
      wx.showToast({ title: '先上传现场照片，AI 才能识别', icon: 'none' })
      return
    }
    this.setData({ aiRecognizing: true })
    try {
      const guesses = await aiMock.visionBatch(evidence)
      const items = (guesses || []).map((g) => ({
        key: nextKey(),
        photo: g.photo || '',
        title: g.title || '',
        diagnosis: g.diagnosis || '',
        checked: true,
      }))
      if (!items.length) {
        wx.showToast({ title: '未识别出异常，可手动填写', icon: 'none' })
        return
      }
      if (items.length === 1) {
        this.setData({
          'form.title': items[0].title,
          'form.diagnosis': items[0].diagnosis,
          dirty: true,
        })
        wx.showToast({ title: 'AI 已生成，可修改后保存', icon: 'none' })
      } else {
        this.setData({ aiPhase: 'result', aiItems: items, aiCheckedCount: items.length })
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '识别失败，请重试', icon: 'none' })
    } finally {
      this.setData({ aiRecognizing: false })
    }
  },

  onAiItemInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field || !this.data.aiItems[index]) return
    this.setData({ [`aiItems[${index}].${field}`]: e.detail.value })
  },

  onAiToggle(e) {
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.aiItems[index]
    if (!item) return
    this.setData({ [`aiItems[${index}].checked`]: !item.checked })
    this.refreshAiChecked()
  },

  onAiRemove(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = (this.data.aiItems || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= items.length) return
    items.splice(index, 1)
    this.setData({ aiItems: items })
    this.refreshAiChecked()
    if (!items.length) this.setData({ aiPhase: 'form' })
  },

  refreshAiChecked() {
    const n = (this.data.aiItems || []).filter((i) => i.checked).length
    this.setData({ aiCheckedCount: n })
  },

  onAiBack() {
    this.setData({ aiPhase: 'form' })
  },

  async onAiSave() {
    if (this.data.saving) return
    const rows = (this.data.aiItems || []).filter((i) => i.checked && (i.title || '').trim())
    if (!rows.length) {
      wx.showToast({ title: '至少保留一项有名称的发现', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    let done = 0
    try {
      for (const row of rows) {
        await api.createRepairIssue(this.data.albumId, {
          title: row.title.trim(),
          diagnosis: (row.diagnosis || '').trim(),
          evidence: row.photo ? [{ url: row.photo }] : [],
          source: 'detection',
        })
        done += 1
      }
      this.setData({ dirty: false })
      wx.showToast({ title: `已生成 ${done} 项检测发现`, icon: 'none' })
      setTimeout(() => wx.navigateBack(), 600)
    } catch (e) {
      this.setData({ saving: false })
      const prefix = done ? `已保存 ${done} 项，其余失败：` : ''
      wx.showToast({ title: prefix + ((e && e.message) || '保存失败'), icon: 'none' })
    }
  },

  async onSaveIssue() {
    if (this.data.saving) return
    if (this.data.uploading) {
      wx.showToast({ title: '请等待图片上传完成', icon: 'none' })
      return
    }
    const form = this.data.form
    const title = (form.title || '').trim()
    if (!title) {
      wx.showToast({ title: '请填写问题名称', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      const payload = {
        title,
        diagnosis: (form.diagnosis || '').trim(),
        evidence: (form.evidence || []).map((url) => ({ url })),
      }
      if (this.data.mode === 'create') {
        const created = await api.createRepairIssue(this.data.albumId, {
          ...payload,
          source: 'detection',
        })
        if (!created || !created.id) throw new Error('保存结果异常，请返回后刷新')
        this.setData({ dirty: false })
        wx.showToast({ title: '已新增问题', icon: 'none' })
        setTimeout(
          () =>
            wx.redirectTo({
              url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${created.id}`,
            }),
          600,
        )
      } else {
        await api.updateRepairIssue(this.data.albumId, this.data.issueId, payload)
        this.setData({ dirty: false })
        wx.showToast({ title: '已保存', icon: 'none' })
        setTimeout(() => wx.navigateBack(), 600)
      }
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  onEdit() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${this.data.issueId}&mode=edit`,
    })
  },

  onPrimaryAction(e) {
    const action = e.currentTarget.dataset.action
    if (action === 'work') return this.onWork()
    this.onQuote()
  },

  onQuote() {
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}&issueId=${this.data.issueId}`,
    })
  },

  onWork() {
    wx.navigateTo({ url: `/packageMerchant/pages/repair-prototype/work?albumId=${this.data.albumId}` })
  },
})
