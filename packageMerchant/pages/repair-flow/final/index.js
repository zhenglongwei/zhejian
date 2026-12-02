const api = require('../../../../services/merchant-repair')

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    plate: '',
    modelLine: '',
    works: [],
    worksDone: false,
    items: [],
    roadDistance: '',
    roadResult: '',
    inspector: '',
    inspectedAt: '',
    allPass: false,
    certificateNo: '',
    certificate: null,
    saving: false,
    issuing: false,
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({
      albumId,
      loading: !!albumId,
      error: albumId ? '' : '缺少工单信息',
    })
  },

  onShow() {
    if (this.data.albumId) this.load()
  },

  async onPullDownRefresh() {
    try {
      await this.load()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  async load() {
    if (!this.data.albumId || this._busy) return
    this._busy = true
    this.setData({ loading: true, error: '' })
    try {
      const view = await api.fetchRepairView(this.data.albumId)
      const works = (view.work || []).filter((work) => !work.isVirtual)
      const inspection = view.finalInspection || {}
      const certificate = view.certificate || null
      const savedItems = Array.isArray(inspection.items) ? inspection.items : []
      const items = works.map((work) => {
        const saved = savedItems.find((item) => item.workId === work.id)
        return {
          workId: work.id,
          name: work.name,
          statusLabel: work.statusLabel || '',
          result: (saved && saved.result) || '',
          note: (saved && saved.note) || '',
        }
      })
      const roadTest = inspection.roadTest || {}
      this.setData({
        loading: false,
        plate: (view.album && view.album.plate) || '',
        modelLine: (view.album && view.album.modelLine) || '',
        works,
        worksDone: !!works.length && works.every((work) => work.status === 'done'),
        items,
        roadDistance:
          roadTest.distanceKm === undefined || roadTest.distanceKm === null
            ? ''
            : String(roadTest.distanceKm),
        roadResult: roadTest.result || '',
        inspector: inspection.inspector || '',
        inspectedAt: inspection.inspectedAt || '',
        allPass: !!inspection.allPass,
        certificateNo: inspection.certificateNo || (certificate && certificate.no) || '',
        certificate,
      })
    } catch (error) {
      this.setData({ loading: false, error: (error && error.message) || '加载失败' })
    } finally {
      this._busy = false
    }
  },

  onRetry() {
    this.load()
  },

  onGoSettlement() {
    if (!this.data.certificateNo) return
    wx.navigateTo({
      url: `/packageMerchant/pages/repair-flow/delivery/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  onItemResult(event) {
    const index = Number(event.currentTarget.dataset.index)
    const item = this.data.items[index]
    if (!item) return
    const items = this.data.items.slice()
    items[index] = { ...item, result: event.currentTarget.dataset.value }
    this.setData({ items })
  },

  onItemNote(event) {
    const index = Number(event.currentTarget.dataset.index)
    const item = this.data.items[index]
    if (!item) return
    const items = this.data.items.slice()
    items[index] = { ...item, note: event.detail.value }
    this.setData({ items })
  },

  onRoadInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['roadDistance', 'roadResult'].includes(field)) return
    this.setData({ [field]: event.detail.value })
  },

  onInspectorInput(event) {
    this.setData({ inspector: event.detail.value })
  },

  async onSaveInspection() {
    if (this.data.saving || this.data.certificateNo) return
    if (!this.data.worksDone) {
      wx.showToast({ title: '全部施工项完工后才能检验', icon: 'none' })
      return
    }
    if (this.data.items.some((item) => !['pass', 'fail'].includes(item.result))) {
      wx.showToast({ title: '请完成全部检验项', icon: 'none' })
      return
    }
    const distance = Number(this.data.roadDistance)
    if (this.data.roadDistance === '' || !Number.isFinite(distance) || distance < 0) {
      wx.showToast({ title: '请填写路试里程', icon: 'none' })
      return
    }
    if (!String(this.data.roadResult || '').trim()) {
      wx.showToast({ title: '请填写路试结论', icon: 'none' })
      return
    }
    if (!String(this.data.inspector || '').trim()) {
      wx.showToast({ title: '请填写质检员', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      await api.saveRepairFinalInspection(this.data.albumId, {
        items: this.data.items.map((item) => ({
          workId: item.workId,
          name: item.name,
          result: item.result,
          note: item.note,
        })),
        roadTest: { distanceKm: distance, result: this.data.roadResult },
        inspector: this.data.inspector,
      })
      await this.load()
      wx.showToast({ title: this.data.allPass ? '检验合格' : '检验已保存', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },

  async onIssueCertificate() {
    if (this.data.issuing || this.data.certificateNo) return
    if (!this.data.allPass) {
      wx.showToast({ title: '存在不合格项，不能签发', icon: 'none' })
      return
    }
    this.setData({ issuing: true })
    try {
      await api.issueRepairCertificate(this.data.albumId, {})
      await this.load()
      wx.showToast({ title: '合格证已签发', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '签发失败', icon: 'none' })
    } finally {
      this.setData({ issuing: false })
    }
  },
})
