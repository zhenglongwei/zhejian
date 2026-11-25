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
    items: [],
    checkedCount: 0,
    saving: false,
  },

  onLoad(options) {
    this.setData({ albumId: (options && options.albumId) || '' })
  },

  onPick() {
    if (this.data.phase === 'uploading' || this.data.phase === 'recognizing') return
    wx.chooseMedia({
      count: MAX_PHOTOS,
      mediaType: ['image'],
      success: async (res) => {
        const paths = (res.tempFiles || []).map((file) => file.tempFilePath).filter(Boolean)
        if (!paths.length) return
        await this.runRecognize(paths)
      },
    })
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
      this.setData({ phase: 'pick' })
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
