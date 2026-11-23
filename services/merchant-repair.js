/**
 * 维修主线 · 商家端 API 封装
 * 后端：/api/v1/merchant/service-albums/:albumId/repair/*
 * 真源：backend/src/routes/merchant-repair.js
 */
const { get, post, put } = require('./request')

function base(albumId) {
  return `/merchant/service-albums/${albumId}/repair`
}

function fetchRepairView(albumId) {
  return get(`${base(albumId)}`)
}

function updateRepairOrder(albumId, patch) {
  return put(`${base(albumId)}/order`, patch || {})
}

function createRepairIssue(albumId, input) {
  return post(`${base(albumId)}/issues`, input || {})
}

function updateRepairIssue(albumId, issueId, patch) {
  return put(`${base(albumId)}/issues/${issueId}`, patch || {})
}

function createRepairQuote(albumId, input) {
  return post(`${base(albumId)}/quotes`, input || {})
}

function updateRepairQuoteDraft(albumId, quoteId, patch) {
  return put(`${base(albumId)}/quotes/${quoteId}`, patch || {})
}

function sendRepairQuote(albumId, quoteId) {
  return post(`${base(albumId)}/quotes/${quoteId}/send`, {})
}

function cancelRepairQuote(albumId, quoteId) {
  return post(`${base(albumId)}/quotes/${quoteId}/cancel`, {})
}

function decideRepairLines(albumId, quoteId, decisions, channel = 'owner') {
  return post(`${base(albumId)}/quotes/${quoteId}/decisions`, { decisions, channel })
}

function confirmRepairQuote(albumId, quoteId, opts = {}) {
  return post(`${base(albumId)}/quotes/${quoteId}/confirm`, {
    channel: opts.channel || 'owner',
    channelNote: opts.channelNote || '',
    decisions: opts.decisions || [],
    authNote: opts.authNote || '',
  })
}

function startRepairWork(albumId, workId) {
  return post(`${base(albumId)}/works/${workId}/start`, {})
}

function completeRepairWork(albumId, workId, images) {
  return post(`${base(albumId)}/works/${workId}/complete`, {
    images: Array.isArray(images) ? images : undefined,
  })
}

function acceptRepairWork(albumId, workId, input) {
  return post(`${base(albumId)}/works/${workId}/acceptance`, input || {})
}

function createRepairRework(albumId, input) {
  return post(`${base(albumId)}/reworks`, input || {})
}

function finishRepairRework(albumId, reworkId) {
  return post(`${base(albumId)}/reworks/${reworkId}/done`, {})
}

function generateRepairReport(albumId, opts = {}) {
  return post(`${base(albumId)}/report/generate`, {
    warrantyPeriod: opts.warrantyPeriod,
    warrantyNotes: opts.warrantyNotes,
    conclusion: opts.conclusion,
  })
}

function deliverRepairReport(albumId) {
  return post(`${base(albumId)}/report/deliver`, {})
}

function confirmRepairReport(albumId) {
  return post(`${base(albumId)}/report/confirm`, {})
}

function createRepairFollowUp(albumId, reason) {
  return post(`${base(albumId)}/follow-up-album`, { reason: reason || '' })
}

module.exports = {
  fetchRepairView,
  updateRepairOrder,
  createRepairIssue,
  updateRepairIssue,
  createRepairQuote,
  updateRepairQuoteDraft,
  sendRepairQuote,
  cancelRepairQuote,
  decideRepairLines,
  confirmRepairQuote,
  startRepairWork,
  completeRepairWork,
  acceptRepairWork,
  createRepairRework,
  finishRepairRework,
  generateRepairReport,
  deliverRepairReport,
  confirmRepairReport,
  createRepairFollowUp,
}
