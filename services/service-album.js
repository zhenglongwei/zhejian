/**
 * V2.0 用户服务相册 — MOCK: mock/service-albums.js
 * 联调后接 GET /api/user/service-albums/*
 */
const { ENV } = require('./config')
const { get, post } = require('./request')
const {
  mockFetchUserServiceAlbums,
  mockFetchServiceAlbum,
  mockSubmitPartConfirm,
  mockSubmitServiceAlbumAuthorization,
  mockFetchUserAuthorizations,
  mockWithdrawAuthorization,
  mockFetchAlbumClaimPreview,
  mockClaimServiceAlbum,
} = require('../mock/service-albums')
const { createServiceAuthorizeTaskFromPreMask } = require('./desensitize')

async function fetchUserServiceAlbums(options = {}) {
  const { normalizeServiceAlbumListTab } = require('../constants/service-album-status')
  const tab = normalizeServiceAlbumListTab(options.tab)
  if (ENV.mode === 'mock') {
    return mockFetchUserServiceAlbums({ ...options, tab })
  }
  return get('/user/service-albums', { ...options, tab })
}

async function fetchServiceAlbum(albumId) {
  if (ENV.mode === 'mock') {
    return mockFetchServiceAlbum(albumId)
  }
  return get(`/user/service-albums/${albumId}`)
}

async function submitPartConfirm(albumId, confirmId, payload = {}) {
  if (ENV.mode === 'mock') {
    return mockSubmitPartConfirm(albumId, confirmId, payload)
  }
  return post(`/user/service-albums/${albumId}/confirm`, {
    confirmId,
    ...payload,
  })
}

async function submitServiceAlbumAuthorization(albumId, payload = {}) {
  if (ENV.mode === 'mock') {
    return mockSubmitServiceAlbumAuthorization(albumId, payload)
  }
  return post(`/user/service-albums/${albumId}/authorization`, payload)
}

async function prepareServiceAuthorizePreview(albumId) {
  if (ENV.mode === 'mock') {
    const album = await mockFetchServiceAlbum(albumId)
    const task = await createServiceAuthorizeTaskFromPreMask({
      bizId: albumId,
      nodes: album.nodes,
    })
    return {
      taskId: task.taskId,
      albumId,
      fromPreMask: Boolean(task.fromPreMask),
      preMaskTaskId: task.preMaskTaskId || '',
      preMaskVersion: task.preMaskVersion || 0,
    }
  }
  return post(`/user/albums/${albumId}/authorize-preview`)
}

async function fetchUserAuthorizations() {
  if (ENV.mode === 'mock') {
    return mockFetchUserAuthorizations()
  }
  return get('/user/service-albums/authorizations')
}

async function withdrawAuthorization(albumId) {
  if (ENV.mode === 'mock') {
    return mockWithdrawAuthorization(albumId)
  }
  return post(`/user/service-albums/${albumId}/withdraw-authorization`)
}

async function blockPublicCase(albumId, rightsToken = '') {
  return post(`/user/service-albums/${albumId}/public-case/block`, { rightsToken })
}

async function takedownPublicCase(albumId, rightsToken = '') {
  return post(`/user/service-albums/${albumId}/public-case/takedown`, { rightsToken })
}

async function recordAlbumShare(albumId, payload = {}) {
  if (ENV.mode === 'mock') {
    const { mockRecordAlbumShare } = require('../mock/service-albums')
    return mockRecordAlbumShare(albumId, payload)
  }
  return post(`/user/service-albums/${albumId}/share`, payload)
}

async function fetchAlbumClaimPreview(albumId) {
  if (ENV.mode === 'mock') {
    return mockFetchAlbumClaimPreview(albumId)
  }
  return get(`/user/service-albums/${albumId}/claim-preview`)
}

async function claimServiceAlbum(albumId, payload = {}) {
  if (ENV.mode === 'mock') {
    return mockClaimServiceAlbum(albumId, payload)
  }
  return post(`/user/service-albums/${albumId}/claim`, payload)
}

async function fetchSharedAlbum(token) {
  if (ENV.mode === 'mock') {
    const { mockFetchSharedAlbum } = require('../mock/service-albums')
    return mockFetchSharedAlbum(token)
  }
  return get(`/user/shared-albums/${encodeURIComponent(token)}`)
}

/** 短图文：朋友圈 / 小红书 / 抖音 + 打码图 */
async function fetchAlbumSocialCards(albumId, options = {}) {
  if (ENV.mode === 'mock') {
    const { buildSocialCardSet } = require('../utils/album-social-card')
    const detail = await mockFetchServiceAlbum(albumId)
    return buildSocialCardSet({
      audience: 'owner',
      facts: {
        serviceName: detail.serviceName,
        storeName: detail.storeName,
        vehicleLabel: detail.vehicleDisplay,
        notes: (detail.nodes || []).map((node) => node && node.note).filter(Boolean),
      },
      images: [],
    })
  }
  const params = options && options.refresh ? { refresh: '1' } : {}
  return get(`/user/service-albums/${encodeURIComponent(albumId)}/social-cards`, params)
}

/** USER-PUB · 多平台社交媒体长文（车主复制） */
async function fetchAlbumSocialCopy(albumId, platform = 'xiaohongshu') {
  if (ENV.mode === 'mock') {
    const { buildSocialDraft } = require('../utils/album-social-copy')
    const detail = await mockFetchServiceAlbum(albumId)
    const text = buildSocialDraft(detail, platform)
    return {
      status: 'ready',
      platform,
      platformLabel: platform,
      title: '',
      body: text,
      text,
      tips: '',
      source: 'rule',
    }
  }
  return get(`/user/service-albums/${encodeURIComponent(albumId)}/social-copy`, {
    platform,
  })
}

/** PUB-GEO · 主题卡按需 AI 解读 */
async function interpretOwnerAlbumVision(albumId, payload = {}) {
  return post(`/user/service-albums/${encodeURIComponent(albumId)}/vision/interpret`, payload, {
    timeout: 120000,
  })
}

async function confirmOwnerFlowDocument(albumId, nodeId, payload = {}) {
  if (ENV.mode === 'mock') {
    return { node: null, ownerFlow: { docs: [], pendingConfirmCount: 0 } }
  }
  return post(
    `/user/service-albums/${albumId}/flow/nodes/${encodeURIComponent(nodeId)}/confirm`,
    payload,
  )
}

async function rejectOwnerFlowDocument(albumId, nodeId, payload = {}) {
  if (ENV.mode === 'mock') {
    return { ownerFlow: { docs: [], pendingConfirmCount: 0 } }
  }
  return post(
    `/user/service-albums/${albumId}/flow/nodes/${encodeURIComponent(nodeId)}/reject`,
    payload,
  )
}

async function fetchRepairAuthorization(albumId) {
  if (ENV.mode === 'mock') return null
  return get(`/user/service-albums/${encodeURIComponent(albumId)}/repair-authorization`)
}

async function confirmRepairAuthorization(albumId, payload = {}) {
  return post(
    `/user/service-albums/${encodeURIComponent(albumId)}/repair-authorization/confirm`,
    payload,
  )
}

async function confirmRepairScopeAuthorization(albumId, payload = {}) {
  return post(
    `/user/service-albums/${encodeURIComponent(albumId)}/repair-scope-authorization/confirm`,
    payload,
  )
}

async function fetchRepairQuote(albumId) {
  if (ENV.mode === 'mock') return null
  return get(`/user/service-albums/${encodeURIComponent(albumId)}/repair-quote`)
}

async function confirmRepairQuote(albumId, payload = {}) {
  return post(
    `/user/service-albums/${encodeURIComponent(albumId)}/repair-quote/confirm`,
    payload,
  )
}

async function fetchRepairProgress(albumId) {
  if (ENV.mode === 'mock') return null
  return get(`/user/service-albums/${encodeURIComponent(albumId)}/repair-progress`)
}

async function signRepairDelivery(albumId, payload = {}) {
  return post(
    `/user/service-albums/${encodeURIComponent(albumId)}/repair-delivery-sign`,
    payload,
  )
}

module.exports = {
  fetchUserServiceAlbums,
  fetchServiceAlbum,
  submitPartConfirm,
  confirmOwnerFlowDocument,
  rejectOwnerFlowDocument,
  submitServiceAlbumAuthorization,
  prepareServiceAuthorizePreview,
  fetchUserAuthorizations,
  withdrawAuthorization,
  blockPublicCase,
  takedownPublicCase,
  recordAlbumShare,
  fetchSharedAlbum,
  fetchAlbumClaimPreview,
  claimServiceAlbum,
  fetchAlbumSocialCards,
  fetchAlbumSocialCopy,
  interpretOwnerAlbumVision,
  fetchRepairAuthorization,
  confirmRepairAuthorization,
  fetchRepairQuote,
  confirmRepairQuote,
  confirmRepairScopeAuthorization,
  fetchRepairProgress,
  signRepairDelivery,
}
