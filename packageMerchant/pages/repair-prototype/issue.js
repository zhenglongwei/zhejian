const api = require('../../../services/merchant-repair')
const adapter = require('./adapter')
const aiMock = require('./ai-mock')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_EVIDENCE = 9

/** 处理链按后端真实数据推导，不预设尚未发生的状态 */
function buildSteps(detail) {
  const evidence = detail.evidence || []
  const works = detail.works || []
  const projects = detail.projects || []
  const hasDiagnosis = !!(detail.diagnosis || '').trim()
  const plan = (detail.plan || '').trim()
  const checkDesc = [detail.diagnosis, plan ? `方案：${plan}` : '']
    .filter((x) => (x || '').trim())
    .join('；')
  const hasCheck = hasDiagnosis || !!plan || evidence.length > 0

  const agreedProjects = projects.filter((p) => p.decision === 'agree').length
  const activeWorks = works.filter((w) => w.status === 'working' || w.status === 'pending')
  const doneWorks = works.filter((w) => w.status === 'done')

  let quoteStep
  const allConfirmed =
    projects.length > 0 && projects.every((p) => p.quoteStatus === 'confirmed')
  if (!projects.length) {
    quoteStep = { status: '待形成报价', tone: 'gray', desc: '只记录了问题，尚未形成报价项目' }
  } else if (!allConfirmed) {
    quoteStep = {
      status: '待确认',
      tone: 'orange',
      desc: `${projects.length} 个项目待车主确认报价`,
    }
  } else if (agreedProjects) {
    quoteStep = { status: '已确认', tone: 'green', desc: `${agreedProjects} 个项目已同意` }
  } else {
    quoteStep = { status: '已确认', tone: 'gray', desc: '车主已确认报价，无施工项目' }
  }

  let workStep
  if (!works.length) {
    workStep = { status: '未开始', tone: 'gray', desc: '报价确认后生成施工项' }
  } else if (activeWorks.length) {
    workStep = { status: '施工中', tone: 'blue', desc: `${activeWorks.length} 个施工项进行中` }
  } else if (doneWorks.length === works.length) {
    workStep = { status: '已完成', tone: 'green', desc: `${doneWorks.length} 个施工项已完工` }
  } else {
    workStep = { status: '已暂停', tone: 'gray', desc: '施工项已暂缓或拒绝' }
  }

  let verifyStep
  if (works.length && doneWorks.length === works.length) {
    verifyStep = { status: '已完成', tone: 'green', desc: '全部施工项已完工，可生成交车报告' }
  } else {
    verifyStep = { status: '待施工完成', tone: 'gray', desc: '施工完成后记录完工留证图' }
  }

  const steps = [
    {
      no: 1,
      title: '发现的问题',
      status: detail.title ? '已记录' : '待填写',
      tone: detail.title ? 'green' : 'orange',
      desc: detail.title || '点击补充问题名称',
      editable: true,
      done: !!detail.title,
    },
    {
      no: 2,
      title: '检查情况',
      status: hasCheck ? '已记录' : '待补充',
      tone: hasCheck ? 'green' : 'orange',
      desc: checkDesc || '点击补充检查情况与照片',
      evidence,
      editable: true,
      done: hasCheck,
    },
    {
      no: 3,
      title: '报价确认',
      ...quoteStep,
      done: allConfirmed,
    },
    {
      no: 4,
      title: '施工',
      ...workStep,
      evidence: works.reduce(
        (list, w) => list.concat((w.images || []).map((url) => ({ url }))),
        [],
      ),
      done: works.length > 0 && doneWorks.length === works.length,
    },
    {
      no: 5,
      title: '完工验证',
      ...verifyStep,
      done: works.length > 0 && doneWorks.length === works.length,
    },
  ]

  let marked = false
  return steps.map((step) => {
    if (step.done) return { ...step, marker: 'done' }
    if (!marked) {
      marked = true
      return { ...step, marker: 'current' }
    }
    return { ...step, marker: '' }
  })
}

Page({
  data: {
    d: null,
    steps: [],
    issueId: '',
    albumId: '',
    mode: 'view',
    form: { title: '', diagnosis: '', evidence: [] },
    aiText: '',
    aiLoading: false,
    aiFilled: false,
    dirty: false,
    saving: false,
    uploading: false,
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
      aiText: '',
      aiLoading: false,
      aiFilled: false,
    })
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
        this.setData({ d: null, steps: [] })
      } else {
        this.setData({
          d: detail,
          steps: buildSteps(detail),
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

  onAiInput(e) {
    this.setData({ aiText: e.detail.value })
  },

  /** 交互预览：本地模拟 AI 把一句话整理成问题名与检查情况，接入后端后替换为真实接口 */
  async onAiFill() {
    const text = (this.data.aiText || '').trim()
    if (!text) {
      wx.showToast({ title: '先用一句话描述发现', icon: 'none' })
      return
    }
    if (this.data.aiLoading) return
    this.setData({ aiLoading: true })
    try {
      const guess = await aiMock.parseIssue(text)
      this.setData({
        'form.title': guess.title,
        'form.diagnosis': guess.diagnosis,
        aiLoading: false,
        aiFilled: true,
        dirty: true,
      })
    } catch (e) {
      this.setData({ aiLoading: false })
      wx.showToast({ title: 'AI 生成失败，请手动填写', icon: 'none' })
    }
  },

  onAiReset() {
    this.setData({
      'form.title': '',
      'form.diagnosis': '',
      aiFilled: false,
      dirty: true,
    })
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
        let autoFill = false
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.filter(Boolean).map((x) => x.url)
          if (!urls.length) throw new Error('上传失败')
          const latest = this.data.form.evidence || []
          this.setData({ 'form.evidence': latest.concat(urls).slice(0, MAX_EVIDENCE), dirty: true })
          // 表单还空着时，按照片预填一次，避免覆盖店员已写内容
          autoFill = !(this.data.form.title || '').trim() && !(this.data.form.diagnosis || '').trim()
          if (urls.length < paths.length) {
            wx.showToast({ title: `已上传 ${urls.length}/${paths.length} 张`, icon: 'none' })
          }
        } catch (err) {
          wx.showToast({ title: (err && err.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: false })
        }
        if (autoFill) {
          try {
            const guess = await aiMock.visionIssue()
            this.setData({
              'form.title': guess.title,
              'form.diagnosis': guess.diagnosis,
              aiFilled: true,
              dirty: true,
            })
            wx.showToast({ title: 'AI 已按照片预填，可修改', icon: 'none' })
          } catch (e) {
            // 预填失败不打扰店员，保持手动填写
          }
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

  onChainTap(e) {
    if (!e.currentTarget.dataset.editable) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&id=${this.data.issueId}&mode=edit`,
    })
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
