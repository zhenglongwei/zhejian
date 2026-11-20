const {
  fetchAlbumReviewContext,
  submitAlbumReview,
  submitAlbumReviewFollowUp,
} = require('../../../services/album-review')
const { fetchAlbumPartVerifyContext } = require('../../../services/album-part-verify')
const { fetchServiceAlbum } = require('../../../services/service-album')
const { persistLocalImages } = require('../../../utils/media-upload')
const { checkAuth } = require('../../../utils/auth')
const {
  ALBUM_REVIEW_GROUPS,
  emptyAlbumReviewScores,
} = require('../../../constants/album-review-dimensions')
const { clearAlbumReviewNudge } = require('../../../utils/album-review-nudge')
const {
  toggleReviewTag,
  reconcileTagsForPool,
  buildTagItems,
} = require('../../../utils/review-tag-fill')
const {
  calcRepairScore,
  calcAlbumScore,
} = require('../../../utils/album-review-score')
const {
  validateAlbumReviewForm,
  buildAlbumReviewPayload,
  resolveReviewTagPool,
} = require('../../../utils/album-review-form')
const {
  albumAuthShareData,
  buildAlbumActionState,
  createAlbumAuthShareHandlers,
} = require('../../../utils/album-auth-share-handlers')
const {
  buildAlbumGateBanner,
  buildGateActionButtons,
  runGateUserAction,
} = require('../../../utils/album-gate-actions')
const { formatUpdatedAtDisplay } = require('../../../utils/album-summary')
const { stripTagOnlyReviewContent, normalizeReviewTags, buildReviewImageList } = require('../../../utils/review-display')

function buildStarList(score) {
  const filled = Math.max(0, Math.min(5, Math.round(Number(score) || 0)))
  return [1, 2, 3, 4, 5].map((index) => ({ key: index, active: index <= filled }))
}

/** 查看态与填写态用同一组细项，避免提交四维、回来看只剩两域分 */
function buildRatingGroups(review) {
  const scores = (review && review.scores) || {}
  return ALBUM_REVIEW_GROUPS.map((group) => ({
    key: group.key,
    title: group.title,
    rows: group.dimensions
      .map((dim) => ({ key: dim.key, label: dim.label, score: Number(scores[dim.key]) || 0 }))
      .filter((row) => row.score > 0)
      .map((row) => ({
        ...row,
        stars: buildStarList(row.score),
        scoreText: row.score.toFixed(1),
      })),
  })).filter((group) => group.rows.length)
}

const authShareHandlers = createAlbumAuthShareHandlers({
  onAuthChanged() {
    return this.loadContext(this.data.albumTitle)
  },
})

Page({
  data: {
    status: 'loading',
    errorMessage: '',
    albumId: '',
    albumTitle: '',
    eligible: false,
    ineligibleReason: '',
    hasReview: false,
    existingRatingGroups: [],
    existingCreatedAt: '',
    existingContent: '',
    existingTags: [],
    existingImages: [],
    merchantReply: '',
    merchantReplyAt: '',
    hasFollowUp: false,
    canFollowUp: false,
    followUpContent: '',
    followUpImages: [],
    followUpAt: '',
    followUpDraft: '',
    followUpDraftLength: 0,
    followUpForm: {
      images: [],
    },
    followUpSubmitting: false,
    hasParts: false,
    partVerifySummary: '',
    reviewGroups: ALBUM_REVIEW_GROUPS,
    scores: emptyAlbumReviewScores(),
    repairScore: 0,
    albumScore: 0,
    content: '',
    contentLength: 0,
    selectedTags: [],
    tagInsertions: {},
    tagItems: [],
    form: {
      images: [],
    },
    submitting: false,
    loginSheetVisible: false,
    gateBanner: '',
    gateActions: [],
    ...albumAuthShareData(),
  },

  ...authShareHandlers,

  onLoad(options) {
    const albumId = String(options.albumId || '').trim()
    const albumTitle = decodeURIComponent(options.albumTitle || '')
    if (!albumId) {
      this.setData({
        status: 'error',
        errorMessage: '缺少相册信息，请从服务相册详情进入',
      })
      return
    }
    this.actionAlbumId = albumId
    this.setData({
      albumId,
      albumTitle,
      tagItems: buildTagItems(resolveReviewTagPool({}), []),
    })
    if (!checkAuth().ok) {
      this.setData({ loginSheetVisible: true })
    }
    this.loadContext(albumTitle)
  },

  async loadContext(fallbackTitle = '') {
    this.setData({ status: 'loading', errorMessage: '' })
    try {
      const [reviewCtx, partCtx, albumDetail] = await Promise.all([
        fetchAlbumReviewContext(this.data.albumId),
        fetchAlbumPartVerifyContext(this.data.albumId).catch(() => null),
        fetchServiceAlbum(this.data.albumId).catch(() => null),
      ])
      const review = reviewCtx.review || null
      const hasReview = Boolean(review && review.id)
      if (hasReview) {
        clearAlbumReviewNudge(this.data.albumId)
      }
      const actionState = albumDetail ? buildAlbumActionState(albumDetail) : {}
      const gateBanner = albumDetail ? buildAlbumGateBanner(albumDetail) : ''
      const gateActions = albumDetail ? buildGateActionButtons(albumDetail) : []
      const albumTitle = reviewCtx.albumTitle || fallbackTitle || '我的服务相册'
      wx.setNavigationBarTitle({
        title: hasReview ? '评价已提交' : '评价与反馈',
      })
      const reviewTags = review
        ? normalizeReviewTags(review.tags || review.tagsJson)
        : []
      this.setData({
        status: 'normal',
        albumTitle,
        eligible: Boolean(reviewCtx.eligible),
        ineligibleReason: reviewCtx.ineligibleReason || '',
        hasReview,
        existingRatingGroups: buildRatingGroups(review),
        existingCreatedAt: review ? formatUpdatedAtDisplay(review.createdAt) : '',
        existingTags: reviewTags,
        existingImages: review ? buildReviewImageList(review.images) : [],
        existingContent: review
          ? stripTagOnlyReviewContent(review.content || '', reviewTags)
          : '',
        merchantReply: review ? review.merchantReply || '' : '',
        merchantReplyAt: review ? formatUpdatedAtDisplay(review.merchantReplyAt) : '',
        hasFollowUp: Boolean(review && review.hasFollowUp),
        canFollowUp: Boolean(review && review.canFollowUp),
        followUpContent: review ? review.followUpContent || '' : '',
        followUpImages: review ? buildReviewImageList(review.followUpImages) : [],
        followUpAt: review ? formatUpdatedAtDisplay(review.followUpAt) : '',
        followUpDraft: '',
        followUpDraftLength: 0,
        followUpForm: { images: [] },
        hasParts: false,
        partVerifySummary: (partCtx && partCtx.summary && partCtx.summary.label) || '',
        gateBanner,
        gateActions,
        actionDetail: albumDetail,
        ...actionState,
      })
    } catch (e) {
      this.setData({
        status: 'error',
        errorMessage: (e && e.message) || '加载失败',
      })
    }
  },

  onRetry() {
    this.loadContext(this.data.albumTitle)
  },

  onBack() {
    wx.navigateBack({ delta: 1 })
  },

  ensureAuth() {
    const auth = checkAuth()
    if (!auth.ok) {
      this.setData({ loginSheetVisible: true })
      return false
    }
    return true
  },

  closeLoginSheet() {
    this.setData({ loginSheetVisible: false })
  },

  onLoginSuccess() {
    this.closeLoginSheet()
    this.loadContext(this.data.albumTitle)
  },

  buildBaseQuery() {
    const { albumId, albumTitle } = this.data
    return (
      `albumId=${encodeURIComponent(albumId)}` +
      `&albumTitle=${encodeURIComponent(albumTitle)}`
    )
  },

  onOpenFeedback() {
    if (!this.ensureAuth()) return
    wx.navigateTo({
      url: `/pages/album/feedback/index?${this.buildBaseQuery()}`,
    })
  },

  onOpenOwnerSharePage() {
    if (!this.ensureAuth()) return
    const albumId = this.data.albumId
    if (!albumId) return
    wx.navigateTo({
      url: `/pages/album/owner-share/index?albumId=${encodeURIComponent(albumId)}`,
    })
  },

  /** 发布/分享统一走体验官模板页，不用通用分享面板 */
  onOpenAuthorize() {
    this.onOpenOwnerSharePage()
  },

  onOpenShareSheet() {
    this.onOpenOwnerSharePage()
  },

  onOpenPartVerify() {
    if (!this.ensureAuth()) return
    wx.navigateTo({
      url: `/pages/album/part-verify/index?${this.buildBaseQuery()}`,
    })
  },

  onScoresChange(e) {
    const scores = { ...this.data.scores, ...((e.detail && e.detail.values) || {}) }
    const repairScore = calcRepairScore(scores)
    const albumScore = calcAlbumScore(scores)
    this.setData({
      scores,
      repairScore,
      albumScore,
      showContentHint: (repairScore > 0 || albumScore > 0) && !this.data.content.trim(),
    })
    this.syncTagPool(scores)
  },

  syncTagPool(scores) {
    const pool = resolveReviewTagPool(scores)
    const reconciled = reconcileTagsForPool({
      selectedTags: this.data.selectedTags,
      nextPool: pool,
    })
    this.setData({
      tagItems: buildTagItems(pool, reconciled.selectedTags),
      selectedTags: reconciled.selectedTags,
    })
  },

  onContentInput(e) {
    const value = e.detail.value || ''
    this.setData({
      content: value,
      contentLength: value.length,
      showContentHint: (this.data.repairScore > 0 || this.data.albumScore > 0) && !value.trim(),
    })
  },

  onTagTap(e) {
    const tag = (e.detail && e.detail.text) || ''
    if (!tag) return
    const result = toggleReviewTag({
      tag,
      selectedTags: this.data.selectedTags,
    })
    const pool = this.data.tagItems.map((item) => item.text)
    this.setData({
      selectedTags: result.selectedTags,
      tagItems: buildTagItems(pool, result.selectedTags),
    })
  },

  onImagesChange(e) {
    this.setData({ 'form.images': e.detail.images || [] })
  },

  onPreviewReviewImage(e) {
    const dataset = e.currentTarget.dataset || {}
    const urls =
      dataset.source === 'followUp' ? this.data.followUpImages : this.data.existingImages
    if (!urls.length) return
    const index = Number(dataset.index) || 0
    wx.previewImage({ current: urls[index] || urls[0], urls })
  },

  onFollowUpInput(e) {
    const value = e.detail.value || ''
    this.setData({ followUpDraft: value, followUpDraftLength: value.length })
  },

  onFollowUpImagesChange(e) {
    this.setData({ 'followUpForm.images': e.detail.images || [] })
  },

  async onSubmitFollowUp() {
    if (this.data.followUpSubmitting || !this.data.hasReview || !this.data.canFollowUp) return
    if (!this.ensureAuth()) return
    const content = String(this.data.followUpDraft || '').trim()
    const images = this.data.followUpForm.images || []
    if (!content && !images.length) {
      wx.showToast({ title: '请填写追评或添加配图', icon: 'none' })
      return
    }
    if (content.length > 300) {
      wx.showToast({ title: '追评不超过 300 字', icon: 'none' })
      return
    }
    this.setData({ followUpSubmitting: true })
    try {
      let payload = { content, images }
      if (images.length) {
        const persisted = await persistLocalImages(images)
        if (persisted.droppedStaleCount > 0) {
          wx.showToast({ title: '部分图片已失效，请重新选择', icon: 'none' })
        }
        payload = { ...payload, images: persisted.images }
      }
      await submitAlbumReviewFollowUp(this.data.albumId, payload)
      wx.showToast({ title: '追评已提交', icon: 'success' })
      await this.loadContext(this.data.albumTitle)
    } catch (e) {
      wx.showToast({
        title: (e && e.message) || '提交失败，请稍后重试',
        icon: 'none',
      })
    } finally {
      this.setData({ followUpSubmitting: false })
    }
  },

  async onSubmit() {
    if (this.data.submitting || this.data.hasReview) return
    if (!this.ensureAuth()) return
    if (!this.data.eligible) {
      wx.showToast({
        title: this.data.ineligibleReason || '暂不可评价',
        icon: 'none',
      })
      return
    }

    const form = {
      scores: this.data.scores,
      content: this.data.content,
      selectedTags: this.data.selectedTags,
      images: this.data.form.images,
      consent: true,
    }
    const validation = validateAlbumReviewForm(form)
    if (!validation.ok) {
      wx.showToast({ title: validation.message, icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    try {
      let payload = buildAlbumReviewPayload(form)
      if (payload.images.length) {
        const { images, droppedStaleCount } = await persistLocalImages(payload.images)
        if (droppedStaleCount > 0) {
          wx.showToast({ title: '部分图片已失效，请重新选择', icon: 'none' })
        }
        payload = { ...payload, images }
      }
      await submitAlbumReview(this.data.albumId, payload)
      wx.setNavigationBarTitle({ title: '评价已提交' })
      this.setData({ hasReview: true })
      await this.loadContext(this.data.albumTitle)
      wx.showToast({ title: '评价已提交', icon: 'success' })
    } catch (e) {
      wx.showToast({
        title: (e && e.message) || '提交失败，请稍后重试',
        icon: 'none',
      })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onGateActionTap(e) {
    const key =
      (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key) ||
      (e.detail && e.detail.key) ||
      ''
    if (!key) return
    runGateUserAction(this, key, this.data.actionDetail || {})
  },

  onShareAppMessage() {
    return this.buildShareAppMessagePayload()
  },
})
