const api = require('../../../../services/merchant-repair')
const { uploadImagesBatch } = require('../../../../utils/media-upload')
const {
  money,
  REPAIR_FEASIBILITY_QUESTIONS,
  REPAIR_FEASIBILITY_DECISION_LABEL,
  REPAIR_RESTORATION_RISK_COPY,
} = require('../../../../constants/repair-order')

function emptyAnswers() {
  return REPAIR_FEASIBILITY_QUESTIONS.map((question) => ({
    key: question.key,
    label: question.label,
    pass: null,
    note: '',
  }))
}

function answerFormOf(feasibility) {
  const saved = Array.isArray(feasibility && feasibility.answers) ? feasibility.answers : []
  return REPAIR_FEASIBILITY_QUESTIONS.map((question) => {
    const row = saved.find((item) => item.key === question.key)
    return {
      key: question.key,
      label: question.label,
      pass: row && typeof row.pass === 'boolean' ? row.pass : null,
      note: (row && row.note) || '',
    }
  })
}

function emptyRestoration() {
  return {
    photos: [],
    torque: [{ key: 'torque_seed', label: '', value: '' }],
    roadDistance: '',
    roadResult: '',
    riskText: REPAIR_RESTORATION_RISK_COPY,
    signature: '',
    feeCollected: false,
  }
}

function restorationFormOf(restoration) {
  const torque =
    Array.isArray(restoration.torque) && restoration.torque.length
      ? restoration.torque.map((row, index) => ({
          key: `torque_saved_${index}`,
          label: row.label || '',
          value: row.value || '',
        }))
      : [{ key: 'torque_seed', label: '', value: '' }]
  const roadTest = restoration.roadTest || {}
  const riskNotice = restoration.riskNotice || {}
  return {
    photos: Array.isArray(restoration.photos) ? restoration.photos.slice() : [],
    torque,
    roadDistance:
      roadTest.distanceKm === undefined || roadTest.distanceKm === null
        ? ''
        : String(roadTest.distanceKm),
    roadResult: roadTest.result || '',
    riskText: riskNotice.text || REPAIR_RESTORATION_RISK_COPY,
    signature: riskNotice.signature || '',
    feeCollected: !!restoration.diagnosisFeeCollected,
  }
}

function previewOf(answers) {
  if (!answers.length || answers.some((row) => typeof row.pass !== 'boolean')) {
    return { decision: '', text: '三问未完成' }
  }
  const allPass = answers.every((row) => row.pass === true)
  return allPass
    ? { decision: 'work', text: '三问全过，可继续施工' }
    : { decision: 'restore', text: '存在未通过项，须复原后交车' }
}

Page({
  data: {
    albumId: '',
    loading: true,
    error: '',
    focus: '',
    plate: '',
    modelLine: '',
    lines: [],
    answers: emptyAnswers(),
    conclusion: '',
    decision: '',
    decisionLabel: '',
    decidedAt: '',
    previewDecision: '',
    previewText: '三问未完成',
    unperformed: [],
    feeAmount: 0,
    feeText: '¥0',
    restoreLevel: 0,
    restoreBaseFee: 0,
    restorePartsValue: 0,
    restoreLaborValue: 0,
    restorePartsText: '¥0',
    restoreLaborText: '¥0',
    restorePayableText: '¥0',
    restore: emptyRestoration(),
    restoredAt: '',
    savingFeasibility: false,
    savingRestoration: false,
    uploading: '',
  },

  onLoad(options = {}) {
    const albumId = String(options.albumId || '').trim()
    this.setData({
      albumId,
      focus: String(options.focus || ''),
      error: albumId ? '' : '缺少工单信息',
      loading: !!albumId,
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
      const confirmed = (view.quotes || []).filter(
        (quote) => quote.kind === 'formal' && quote.status === 'confirmed',
      )
      const quote = confirmed.length ? confirmed[confirmed.length - 1] : null
      const lines = ((quote && quote.lines) || [])
        .filter((line) => line.createsWork)
        .map((line) => ({
          id: line.id,
          name: line.name,
          partType: line.partType || '',
          partBrand: line.partBrand || '',
          decision: line.decision,
          decisionLabel: line.decisionLabel || '',
        }))
      const feasibility = view.feasibility || {}
      const restoration = view.restoration || {}
      const answers = answerFormOf(feasibility)
      const preview = previewOf(answers)
      const patch = {
        loading: false,
        plate: (view.album && view.album.plate) || '',
        modelLine: (view.album && view.album.modelLine) || '',
        lines,
        answers,
        conclusion: feasibility.conclusion || '',
        decision: feasibility.decision || '',
        decisionLabel: REPAIR_FEASIBILITY_DECISION_LABEL[feasibility.decision] || '',
        decidedAt: feasibility.decidedAt || '',
        previewDecision: preview.decision,
        previewText: preview.text,
        unperformed: restoration.unperformed || feasibility.unperformed || [],
        feeAmount: Number(restoration.feeAmount) || 0,
        feeText: restoration.feeText || money(restoration.feeAmount || 0),
        restoreLevel: Number(feasibility.level) === 1 ? 1 : 0,
        restoreBaseFee: Number(restoration.feeAmount) || 0,
        restorePartsValue: Number(restoration.partsFee) || 0,
        restoreLaborValue: Number(restoration.laborFee) || 0,
        restorePartsText: restoration.partsFeeText || money(restoration.partsFee || 0),
        restoreLaborText: restoration.laborFeeText || money(restoration.laborFee || 0),
        restorePayableText:
          restoration.payableText ||
          money(Number(restoration.payable) || Number(restoration.feeAmount) || 0),
        restore: restorationFormOf(restoration),
        restoredAt: restoration.completedAt || '',
      }
      this.setData(patch, () => {
        if (this.data.focus === 'restoration' && patch.decision === 'restore') {
          wx.pageScrollTo({ selector: '#restoration-section', duration: 200 })
        }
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

  /* ----------------------------- 可行性判断 ----------------------------- */

  onAnswer(event) {
    const index = Number(event.currentTarget.dataset.index)
    const answer = this.data.answers[index]
    if (!answer) return
    const answers = this.data.answers.slice()
    answers[index] = { ...answer, pass: event.currentTarget.dataset.value === 'true' }
    const preview = previewOf(answers)
    this.setData({
      answers,
      previewDecision: preview.decision,
      previewText: preview.text,
    })
  },

  onAnswerNote(event) {
    const index = Number(event.currentTarget.dataset.index)
    const answer = this.data.answers[index]
    if (!answer) return
    const answers = this.data.answers.slice()
    answers[index] = { ...answer, note: event.detail.value }
    this.setData({ answers })
  },

  onConclusion(event) {
    this.setData({ conclusion: event.detail.value })
  },

  async onSaveFeasibility() {
    if (this.data.savingFeasibility || this.data.uploading) return
    if (!this.data.lines.length) {
      wx.showToast({ title: '报价尚未确认', icon: 'none' })
      return
    }
    if (this.data.answers.some((row) => typeof row.pass !== 'boolean')) {
      wx.showToast({ title: '请完成三问判断', icon: 'none' })
      return
    }
    this.setData({ savingFeasibility: true })
    try {
      await api.saveRepairFeasibility(this.data.albumId, {
        answers: this.data.answers,
        conclusion: this.data.conclusion,
        level: this.data.restoreLevel,
      })
      await this.load()
      wx.showToast({
        title: this.data.decision === 'restore' ? '已转复原' : '判断已保存',
        icon: 'none',
      })
      if (this.data.decision === 'restore') {
        wx.pageScrollTo({ selector: '#restoration-section', duration: 200 })
      }
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingFeasibility: false })
    }
  },

  /* ----------------------------- 复原记录 ----------------------------- */

  onPickRestoreLevel(event) {
    if (this.data.savingFeasibility) return
    const level = Number(event.currentTarget.dataset.level) === 1 ? 1 : 0
    const payable =
      this.data.restoreBaseFee +
      (level === 1 ? this.data.restorePartsValue + this.data.restoreLaborValue : 0)
    this.setData({ restoreLevel: level, restorePayableText: money(payable) })
  },

  async onSaveRestoreLevel() {
    if (this.data.savingFeasibility) return
    this.setData({ savingFeasibility: true })
    try {
      await api.saveRepairFeasibility(this.data.albumId, {
        answers: this.data.answers,
        conclusion: this.data.conclusion,
        level: this.data.restoreLevel,
      })
      await this.load()
      wx.showToast({ title: '级别已保存', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingFeasibility: false })
    }
  },

  onTorqueInput(event) {
    const index = Number(event.currentTarget.dataset.index)
    const field = event.currentTarget.dataset.field
    const row = this.data.restore.torque[index]
    if (!row || !['label', 'value'].includes(field)) return
    const torque = this.data.restore.torque.slice()
    torque[index] = { ...row, [field]: event.detail.value }
    this.setData({ 'restore.torque': torque })
  },

  onAddTorque() {
    if (this.data.restore.torque.length >= 20) return
    this.setData({
      'restore.torque': this.data.restore.torque.concat([
        { key: `torque_${Date.now()}`, label: '', value: '' },
      ]),
    })
  },

  onRemoveTorque(event) {
    const index = Number(event.currentTarget.dataset.index)
    const torque = this.data.restore.torque.slice()
    if (index < 0 || index >= torque.length) return
    torque.splice(index, 1)
    this.setData({
      'restore.torque': torque.length ? torque : [{ key: 'torque_seed', label: '', value: '' }],
    })
  },

  onRoadInput(event) {
    const field = event.currentTarget.dataset.field
    if (!['roadDistance', 'roadResult'].includes(field)) return
    this.setData({ [`restore.${field}`]: event.detail.value })
  },

  onRiskInput(event) {
    this.setData({ 'restore.riskText': event.detail.value })
  },

  onToggleFee() {
    this.setData({ 'restore.feeCollected': !this.data.restore.feeCollected })
  },

  onPickRestorePhoto() {
    if (this.data.uploading || this.data.savingRestoration) return
    const remain = 9 - this.data.restore.photos.length
    if (remain <= 0) return
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploading: 'photos' })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths)
          const urls = uploaded.map((item) => item.url).filter(Boolean)
          if (!urls.length) throw new Error('上传失败')
          this.setData({
            'restore.photos': this.data.restore.photos.concat(urls).slice(0, 9),
          })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: '' })
        }
      },
    })
  },

  onRemoveRestorePhoto(event) {
    if (this.data.uploading || this.data.savingRestoration) return
    const index = Number(event.currentTarget.dataset.index)
    const photos = this.data.restore.photos.slice()
    if (index < 0 || index >= photos.length) return
    photos.splice(index, 1)
    this.setData({ 'restore.photos': photos })
  },

  onPreviewRestorePhoto(event) {
    const index = Number(event.currentTarget.dataset.index)
    const urls = this.data.restore.photos
    if (urls[index]) wx.previewImage({ current: urls[index], urls })
  },

  onPickSignature() {
    if (this.data.uploading || this.data.savingRestoration) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        this.setData({ uploading: 'signature' })
        wx.showLoading({ title: '上传中', mask: true })
        try {
          const uploaded = await uploadImagesBatch(paths, { skipCompress: true })
          const url = uploaded[0] && uploaded[0].url
          if (!url) throw new Error('上传失败')
          this.setData({ 'restore.signature': url })
        } catch (error) {
          wx.showToast({ title: (error && error.message) || '上传失败', icon: 'none' })
        } finally {
          wx.hideLoading()
          this.setData({ uploading: '' })
        }
      },
    })
  },

  onPreviewSignature() {
    if (this.data.restore.signature) {
      wx.previewImage({ current: this.data.restore.signature, urls: [this.data.restore.signature] })
    }
  },

  validateRestoration() {
    const restore = this.data.restore
    if (restore.photos.length < 3 || restore.photos.length > 9) {
      wx.showToast({ title: '复原照片需 3–9 张', icon: 'none' })
      return false
    }
    if (restore.torque.some((row) => !String(row.label || '').trim() || !String(row.value || '').trim())) {
      wx.showToast({ title: '请填写完整扭矩记录', icon: 'none' })
      return false
    }
    const distance = Number(restore.roadDistance)
    if (restore.roadDistance === '' || !Number.isFinite(distance) || distance < 0 || distance > 1000) {
      wx.showToast({ title: '请填写路试里程', icon: 'none' })
      return false
    }
    if (!String(restore.roadResult || '').trim()) {
      wx.showToast({ title: '请填写路试结论', icon: 'none' })
      return false
    }
    if (!String(restore.riskText || '').trim()) {
      wx.showToast({ title: '请填写风险告知书', icon: 'none' })
      return false
    }
    if (!restore.signature) {
      wx.showToast({ title: '请上传车主签字', icon: 'none' })
      return false
    }
    if (this.data.feeAmount > 0 && !restore.feeCollected) {
      wx.showToast({ title: '请确认诊断费已收款', icon: 'none' })
      return false
    }
    return true
  },

  async onSaveRestoration() {
    if (this.data.savingRestoration || this.data.uploading) return
    if (this.data.decision !== 'restore') {
      wx.showToast({ title: '可行性判断未转入复原', icon: 'none' })
      return
    }
    if (!this.validateRestoration()) return
    const restore = this.data.restore
    this.setData({ savingRestoration: true })
    try {
      await api.saveRepairRestoration(this.data.albumId, {
        photos: restore.photos,
        torque: restore.torque,
        roadTest: {
          distanceKm: Number(restore.roadDistance),
          result: restore.roadResult,
        },
        riskNotice: {
          text: restore.riskText,
          signature: restore.signature,
        },
        diagnosisFeeCollected: restore.feeCollected,
      })
      await this.load()
      wx.showToast({ title: this.data.restoredAt ? '复原记录已保存' : '已保存', icon: 'none' })
    } catch (error) {
      wx.showToast({ title: (error && error.message) || '保存失败', icon: 'none' })
    } finally {
      this.setData({ savingRestoration: false })
    }
  },
})
