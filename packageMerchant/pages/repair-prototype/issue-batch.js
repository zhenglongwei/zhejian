const api = require('../../../services/merchant-repair')
const aiMock = require('./ai-mock')
const { uploadImagesBatch } = require('../../../utils/media-upload')

const MAX_PHOTOS = 9

let seq = 0
function nextKey() {
  seq += 1
  return `row_${Date.now()}_${seq}`
}

Page({
  data: {
    albumId: '',
    phase: 'pick',
    photos: [],
    picked: [],
    items: [],
    checkedCount: 0,
    saving: false,
  },

  onLoad(options) {
    this.setData({ albumId: (options && options.albumId) || '' })
  },

  /** 不拍照时直接进单条填写 */
  onManual() {
    wx.redirectTo({
      url: `/packageMerchant/pages/repair-prototype/issue?albumId=${this.data.albumId}&mode=create`,
    })
  },

  /** 无异常保养单，跳过检测直接开报价 */
  onBareQuote() {
    wx.redirectTo({
      url: `/packageMerchant/pages/repair-prototype/quote?albumId=${this.data.albumId}`,
    })
  },

  onPick() {
    if (this.data.phase === 'uploading' || this.data.phase === 'recognizing') return
    const current = this.data.picked || []
    const remain = MAX_PHOTOS - current.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_PHOTOS} 张`, icon: 'none' })
      return
    }
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      success: (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        const picked = current.concat(paths).slice(0, MAX_PHOTOS)
        this.setData({ phase: 'picked', picked })
      },
    })
  },

  /** 选好照片后才触发上传 + 识别，与原型「开始 AI 识别」对应 */
  onRecognize() {
    const picked = this.data.picked || []
    if (!picked.length) return
    this.runRecognize(picked)
  },

  /** 清空已选，回到初始选择态 */
  onResetPick() {
    this.setData({ phase: 'pick', picked: [] })
  },

  /** 上传后同步等待识别结果，店员只需在结果上勾选和微调 */
  async runRecognize(paths) {
    this.setData({ phase: 'uploading', photos: [], items: [] })
    try {
      const uploaded = await uploadImagesBatch(paths)
      const urls = uploaded.filter(Boolean).map((item) => item.url)
      if (!urls.length) throw new Error('照片上传失败')
      this.setData({ phase: 'recognizing', photos: urls })
      const guesses = await aiMock.visionBatch(urls)
      const items = guesses.map((guess) => ({
        key: nextKey(),
        photo: guess.photo,
        title: guess.title,
        diagnosis: guess.diagnosis,
        checked: true,
      }))
      this.setData({ phase: 'review', items, checkedCount: items.length })
    } catch (e) {
      this.setData({ phase: 'pick', picked: [] })
      wx.showToast({ title: (e && e.message) || '识别失败，请重试', icon: 'none' })
    }
  },

  onItemInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    if (!field || !this.data.items[index]) return
    this.setData({ [`items[${index}].${field}`]: e.detail.value })
  },

  onToggleItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const item = this.data.items[index]
    if (!item) return
    this.setData({ [`items[${index}].checked`]: !item.checked })
    this.refreshChecked()
  },

  onRemoveItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = (this.data.items || []).slice()
    if (Number.isNaN(index) || index < 0 || index >= items.length) return
    items.splice(index, 1)
    this.setData({ items })
    this.refreshChecked()
  },

  onAddManual() {
    const items = (this.data.items || []).concat({
      key: nextKey(),
      photo: '',
      title: '',
      diagnosis: '',
      checked: true,
    })
    this.setData({ items })
    this.refreshChecked()
  },

  refreshChecked() {
    const counts = (this.data.items || []).filter((item) => item.checked).length
    this.setData({ checkedCount: counts })
  },

  async onSave() {
    if (this.data.saving) return
    const rows = (this.data.items || []).filter((item) => item.checked && (item.title || '').trim())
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
      wx.showToast({ title: `已生成 ${done} 项检测发现`, icon: 'none' })
      setTimeout(() => wx.navigateBack(), 600)
    } catch (e) {
      this.setData({ saving: false })
      const prefix = done ? `已保存 ${done} 项，其余失败：` : ''
      wx.showToast({ title: prefix + ((e && e.message) || '保存失败'), icon: 'none' })
    }
  },
})
