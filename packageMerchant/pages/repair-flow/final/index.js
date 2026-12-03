const api = require('../../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../../utils/media-upload')

const CHECK_KEYS = ['torque', 'roadTest', 'cleaning']

function formatDateTime(value) {
  if (!value) return ''
  const text = String(value)
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return text
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    plate: '',
    modelLine: '',
    works: [],
    worksDone: false,
    checks: { torque: false, roadTest: false, cleaning: false },
    roadDistance: '',
    roadResult: '',
    inspector: '',
    certIssued: '',
    certPhoto: '',
    declared: false,
    certificateIssued: false,
    certificateNo: '',
    certificateIssuedAt: '',
    inspectedAt: '',
    saving: false,
    uploading: false,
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
      const checks = inspection.checks || {}
      const roadTest = inspection.roadTest || {}
      const declared = !!inspection.declared
      this.setData({
        loading: false,
        plate: (view.album && view.album.plate) || '',
        modelLine: (view.album && view.album.modelLine) || '',
        works,
        worksDone: !!works.length && works.every((work) => work.status === 'done'),
        checks: {
          torque: checks.torque === true,
          roadTest: checks.roadTest === true,
          cleaning: checks.cleaning === true,
        },
        roadDistance:
          roadTest.distanceKm === undefined || roadTest.distanceKm === null
            ? ''
            : String(roadTest.distanceKm),
        roadResult: roadTest.result || '',
        inspector: inspection.inspector || '',
        certIssued: declared ? (inspection.certificateIssued ? 'yes' : 'no') : '',
        certPhoto: inspection.certificatePhoto || (certificate && certificate.photo) || '',
        declared,
        certificateIssued: !!inspection.certificateIssued,
        certificateNo: inspection.certificateNo || (certificate && certificate.no) || '',
        certificateIssuedAt: formatDateTime(
          inspection.certificateIssuedAt || (certificate && certificate.issuedAt) || '',
        ),
        inspectedAt: formatDateTime(inspection.inspectedAt || ''),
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

  onToggleCheck(event) {
    if (this.data.declared || this.data.saving) return
    const key = event.currentTarget.dataset.key
    if (!CHECK_KEYS.includes(key)) return
    this.setData({ [`checks.${key}`]: !this.data.checks[key] })
  },

  onRoadInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['roadDistance', 'roadResult'].includes(field)) return
    this.setData({ [field]: event.detail.value })
  },

  onInspectorInput(event) {
    this.setData({ inspector: event.detail.value })
  },

  onCertMode(event) {
    if (this.data.declared || this.data.saving) return
    const value = event.currentTarget.dataset.value
    if (!['yes', 'no'].includes(value)) return
    this.setData({ certIssued: value })
  },

  async onPickCertPhoto() {
    if (this.data.declared || this.data.uploading || this.data.saving) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploading: true })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const url = uploaded[0] && uploaded[0].url
          if (!url) throw new Error('上传失败')
          this.setData({ certPhoto: url })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: false })
        }
      },
    })
  },

  onRemoveCertPhoto() {
    if (this.data.declared || this.data.saving) return
    this.setData({ certPhoto: '' })
  },

  onPreviewCertPhoto() {
    if (this.data.certPhoto) {
      wx.previewImage({ current: this.data.certPhoto, urls: [this.data.certPhoto] })
    }
  },

  onGoSettlement() {
    if (!this.data.declared) return
    this.goSettlement()
  },

  goSettlement() {
    wx.redirectTo({
      url: `/packageMerchant/pages/repair-flow/delivery/index?albumId=${encodeURIComponent(this.data.albumId)}`,
    })
  },

  async onSubmit() {
    if (this.data.saving || this.data.declared) return
    if (!this.data.worksDone) {
      wx.showToast({ title: '全部施工项完工后才能检验', icon: 'none' })
      return
    }
    if (CHECK_KEYS.some((key) => !this.data.checks[key])) {
      wx.showToast({ title: '请完成 3 项完工自检', icon: 'none' })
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
    if (!['yes', 'no'].includes(this.data.certIssued)) {
      wx.showToast({ title: '请声明合格证有 / 无', icon: 'none' })
      return
    }
    if (this.data.certIssued === 'yes' && !String(this.data.inspector || '').trim()) {
      wx.showToast({ title: '请填写质检员', icon: 'none' })
      return
    }
    this.setData({ saving: true })
    try {
      await api.saveRepairFinalInspection(this.data.albumId, {
        checks: this.data.checks,
        roadTest: { distanceKm: distance, result: this.data.roadResult },
        inspector: this.data.inspector,
        certificate: {
          issued: this.data.certIssued === 'yes',
          photo: this.data.certPhoto,
        },
      })
      await this.load()
      wx.showToast({ title: '检验通过', icon: 'none' })
      this.goSettlement()
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ saving: false })
    }
  },
})
