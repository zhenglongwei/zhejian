/**
 * 车主评价配图：他自己拍、他自己发，平台不代他判断隐私，不打码也不核对。
 * 公开与否只认车主那一个授权开关 authorizePublic；撤回授权，配图随之下线。
 */
const { resolveClientReadableMediaUrls, assertPersistentImageUrl } = require('../lib/media-storage')
const { stripUrlQuery } = require('../lib/media-signed-url')
const { MAX_REVIEW_IMAGES } = require('../constants/album-review')

/**
 * 写库前剥掉上传接口发的短期门票（exp/sig 默认 2 小时），库里只留裸 URL。
 * 存门票会让配图在两小时后 403，读侧签的新票也救不回来。
 */
function sanitizeStoredReviewImages(images) {
  if (!Array.isArray(images)) return []
  return images
    .slice(0, MAX_REVIEW_IMAGES)
    .map((url) => stripUrlQuery(assertPersistentImageUrl(url)))
    .filter(Boolean)
}

function parseRawReviewImages(imagesJson) {
  if (!Array.isArray(imagesJson)) return []
  return imagesJson
    .map((item) => {
      if (typeof item === 'string') return item.trim()
      if (item && typeof item === 'object' && item.raw) return String(item.raw).trim()
      return ''
    })
    .filter(Boolean)
}

/** 公网 <img> 带不了 Bearer，原图必须按当前密钥现签 */
function getPublicReviewImages(row = {}) {
  const images = resolveClientReadableMediaUrls(parseRawReviewImages(row.imagesJson))
  const imagesApproved = images.length > 0 && Boolean(row.authorizePublic)
  return { images: imagesApproved ? images : [], imagesApproved }
}

/** 追评配图与主评同一口径：车主授权过就随评价公开 */
function getPublicFollowUpImages(row = {}) {
  const images = resolveClientReadableMediaUrls(parseRawReviewImages(row.followUpImagesJson))
  const imagesApproved = images.length > 0 && Boolean(row.authorizePublic)
  return { images: imagesApproved ? images : [], imagesApproved }
}

module.exports = {
  sanitizeStoredReviewImages,
  parseRawReviewImages,
  getPublicReviewImages,
  getPublicFollowUpImages,
}
