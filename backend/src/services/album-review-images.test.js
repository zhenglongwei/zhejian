process.env.MEDIA_SIGNED_URLS_ENABLED = 'true'
process.env.MEDIA_SIGNING_SECRET = 'review-image-test-secret'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  sanitizeStoredReviewImages,
  getPublicReviewImages,
  getPublicFollowUpImages,
} = require('./album-review-image.service')
const { mapReviewRow } = require('./album-review.service')
const { verifyMediaSignature } = require('../lib/media-signed-url')
const { parseObjectKeyFromPublicUrl } = require('../lib/media-storage')

const BARE =
  'https://staging.zhejian.simplewin.cn/api/v1/media/files/uploads/2026/11/f768f73398b4202f765063aaf02e1ffa.jpg'
const TICKETED = `${BARE}?exp=1700000000&sig=deadbeef`

function assertFreshTicket(url, label) {
  const parsed = new URL(url)
  const exp = Number(parsed.searchParams.get('exp'))
  const sig = parsed.searchParams.get('sig')
  assert.ok(Number.isFinite(exp) && exp > Math.floor(Date.now() / 1000), `${label} 门票未续期`)
  assert.ok(
    verifyMediaSignature(parseObjectKeyFromPublicUrl(url), exp, sig),
    `${label} 门票签名不通过`,
  )
}

test('写库前剥掉上传返回的短期门票', () => {
  assert.deepEqual(sanitizeStoredReviewImages([TICKETED]), [BARE])
  assert.deepEqual(sanitizeStoredReviewImages([BARE, TICKETED]), [BARE, BARE])
})

test('写库仍然拒绝未上传的本地图片', () => {
  assert.throws(() => sanitizeStoredReviewImages(['wxfile://tmp_9527.jpg']), /未上传的本地图片/)
})

test('车主与商家读到的配图按当前密钥现签，过期门票也救回', () => {
  const mapped = mapReviewRow({
    id: 'arv_test_1',
    albumId: 'alb_test_1',
    userId: 'usr_test_1',
    storeId: 'store_test_1',
    merchantId: 'mch_test_1',
    scoresJson: {
      repairAttitude: 5,
      repairTrust: 5,
      albumSufficiency: 4,
      albumClarity: 4,
    },
    tagsJson: [],
    content: '',
    imagesJson: [BARE],
    followUpImagesJson: [TICKETED],
    createdAt: new Date(),
  })
  assert.equal(mapped.images.length, 1)
  assert.equal(mapped.followUpImages.length, 1)
  assertFreshTicket(mapped.images[0], '主评配图')
  assertFreshTicket(mapped.followUpImages[0], '追评配图')
})

test('公开配图只认 authorizePublic，出图时同样现签', () => {
  const approved = getPublicReviewImages({ imagesJson: [TICKETED], authorizePublic: true })
  assert.equal(approved.imagesApproved, true)
  assertFreshTicket(approved.images[0], '公开主评配图')

  const approvedFollowUp = getPublicFollowUpImages({
    followUpImagesJson: [BARE],
    authorizePublic: true,
  })
  assertFreshTicket(approvedFollowUp.images[0], '公开追评配图')

  const denied = getPublicReviewImages({ imagesJson: [BARE], authorizePublic: false })
  assert.deepEqual(denied.images, [])
  assert.equal(denied.imagesApproved, false)
})
