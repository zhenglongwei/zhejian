const {
  getMerchantAlbumReviewById,
  replyMerchantAlbumReview,
} = require('../../../../services/merchant-album-review')
const {
  fetchMerchantProfile,
  MERCHANT_STATUS,
} = require('../../../../services/merchant')
const { REVIEW_DIMENSIONS } = require('../../../../constants/review-dimensions')
const { ALL_REVIEW_DIMENSIONS } = require('../../../../constants/album-review-dimensions')
const { formatUpdatedAtDisplay } = require('../../../../utils/album-summary')
const { stripTagOnlyReviewContent, buildReviewImageList } = require('../../../../utils/review-display')

function buildScoreRows(scores = {}) {
  const dims = scores.repairAttitude != null ? ALL_REVIEW_DIMENSIONS : REVIEW_DIMENSIONS
  return dims.map((dim) => ({
    label: dim.label,
    hint: dim.hint || '',
    value: scores[dim.key] || 0,
  })).filter((row) => row.value > 0)
}

/** vehicleLine 是后端拼好的「车牌 · 车型」，拆开才能给车牌单独排版 */
function decorateReview(review) {
  if (!review) return review
  const parts = String(review.vehicleLine || '').split(' · ')
  const scoreText = (value) => (Number(value) ? Number(value).toFixed(1) : '')
  return {
    ...review,
    content: stripTagOnlyReviewContent(review.content || '', review.tags),
    images: buildReviewImageList(review.images),
    followUpImages: buildReviewImageList(review.followUpImages),
    createdAtText: formatUpdatedAtDisplay(review.createdAt),
    merchantReplyAtText: formatUpdatedAtDisplay(review.merchantReplyAt),
    followUpAtText: formatUpdatedAtDisplay(review.followUpAt),
    plate: parts[0] || '',
    model: parts.slice(1).filter(Boolean).join(' · '),
    repairScoreRounded: Math.round(Number(review.repairScore) || 0),
    albumScoreRounded: Math.round(Number(review.albumScore) || 0),
    repairScoreText: scoreText(review.repairScore),
    albumScoreText: scoreText(review.albumScore),
  }
}

Page({
  data: {
    status: 'loading',
    errorMessage: '',
    review: null,
    scoreRows: [],
    starRange: [1, 2, 3, 4, 5],
    replyDraft: '',
    replyLength: 0,
    submitting: false,
    storeId: '',
  },

  onLoad(options) {
    this.reviewId = options.id || ''
    if (!this.reviewId) {
      this.setData({
        status: 'error',
        errorMessage: '评价不存在',
      })
      return
    }
    this.ensureMerchant()
  },

  async ensureMerchant() {
    const profile = await fetchMerchantProfile()
    if (!profile || profile.status !== MERCHANT_STATUS.APPROVED) {
      this.setData({
        status: 'error',
        errorMessage: '请先完成商家入驻',
      })
      return
    }
    this.storeId = profile.storeId || ''
    this.setData({ storeId: this.storeId })
    this.loadDetail()
  },

  async loadDetail() {
    this.setData({ status: 'loading', errorMessage: '' })
    try {
      const review = await getMerchantAlbumReviewById(this.reviewId, this.storeId)
      if (!review) {
        this.setData({ status: 'error', errorMessage: '评价不存在' })
        return
      }
      this.setData({
        status: 'normal',
        review: decorateReview(review),
        scoreRows: buildScoreRows(review.scores),
        replyDraft: review.merchantReply || '',
        replyLength: (review.merchantReply || '').length,
      })
    } catch (e) {
      this.setData({
        status: 'error',
        errorMessage: (e && e.message) || '加载失败',
      })
    }
  },

  onReplyInput(e) {
    const value = e.detail.value || ''
    this.setData({ replyDraft: value, replyLength: value.length })
  },

  onPreviewReviewImage(e) {
    const dataset = e.currentTarget.dataset || {}
    const review = this.data.review || {}
    const urls =
      dataset.source === 'followUp' ? review.followUpImages || [] : review.images || []
    if (!urls.length) return
    const index = Number(dataset.index) || 0
    wx.previewImage({ current: urls[index] || urls[0], urls })
  },

  async onSubmitReply() {
    if (this.data.submitting) return
    const reply = String(this.data.replyDraft || '').trim()
    if (!reply) {
      wx.showToast({ title: '请填写回复', icon: 'none' })
      return
    }
    if (reply.length > 500) {
      wx.showToast({ title: '回复不超过 500 字', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const review = await replyMerchantAlbumReview(this.reviewId, this.storeId, reply)
      this.setData({ review: decorateReview(review), replyDraft: review.merchantReply || reply })
      wx.showToast({ title: '回复已提交', icon: 'success' })
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '提交失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onRetry() {
    this.loadDetail()
  },
})
