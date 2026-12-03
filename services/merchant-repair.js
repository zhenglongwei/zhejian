/**
 * 维修主线 · 商家端 API 封装
 * 后端：/api/v1/merchant/service-albums/:albumId/repair/*
 * 真源：backend/src/routes/merchant-repair.js
 */
const { get, post, put, patch, del } = require('./request')

function base(albumId) {
  return `/merchant/service-albums/${albumId}/repair`
}

function fetchRepairView(albumId) {
  return get(`${base(albumId)}`)
}

function updateRepairOrder(albumId, patch) {
  return put(`${base(albumId)}/order`, patch || {})
}

function updateRepairIntake(albumId, input) {
  return put(`${base(albumId)}/order/intake`, input || {})
}

function updateRepairInterview(albumId, input) {
  return put(`${base(albumId)}/order/interview`, input || {})
}

function requestRepairAuthorization(albumId, input) {
  return put(`${base(albumId)}/order/authorization`, input || {})
}

function cancelRepairAuthorization(albumId) {
  return post(`${base(albumId)}/order/authorization/cancel`, {})
}

function saveRepairInspection(albumId, input) {
  return put(`${base(albumId)}/order/inspection`, input || {})
}

function saveRepairFeasibility(albumId, input) {
  return put(`${base(albumId)}/order/feasibility`, input || {})
}

function saveRepairRestoration(albumId, input) {
  return put(`${base(albumId)}/order/restoration`, input || {})
}

function createRepairIssue(albumId, input) {
  return post(`${base(albumId)}/issues`, input || {})
}

function updateRepairIssue(albumId, issueId, patch) {
  return put(`${base(albumId)}/issues/${issueId}`, patch || {})
}

function deleteRepairIssue(albumId, issueId) {
  return del(`${base(albumId)}/issues/${issueId}`)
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

/** 批量发出报价：一次性把多张「已报价未通知」的草稿发给车主。quoteIds 为选中的草稿 id。 */
function batchIssueRepairQuote(albumId, quoteIds) {
  return post(`${base(albumId)}/quotes/batch-send`, { quoteIds: quoteIds || [] })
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
    paperUrl: opts.paperUrl || '',
  })
}

function saveRepairOvernight(albumId, input) {
  return put(`${base(albumId)}/order/overnight`, input || {})
}

function startRepairWork(albumId, workId) {
  return post(`${base(albumId)}/works/${workId}/start`, {})
}

function dispatchRepairWorks(albumId, input) {
  return put(`${base(albumId)}/works/dispatch`, input || {})
}

function saveRepairWorkEvidence(albumId, workId, input) {
  return put(`${base(albumId)}/works/${workId}/evidence`, input || {})
}

function finishRepairWork(albumId, workId, input) {
  return post(`${base(albumId)}/works/${workId}/finish`, input || {})
}

function saveRepairFinalInspection(albumId, input) {
  return put(`${base(albumId)}/order/final-inspection`, input || {})
}

function confirmRepairSettlementPaid(albumId, input) {
  return post(`${base(albumId)}/order/settlement/paid`, input || {})
}

function saveRepairDelivery(albumId, input) {
  return put(`${base(albumId)}/order/delivery`, input || {})
}

function recordRepairFollowUp(albumId, input) {
  return post(`${base(albumId)}/order/follow-up`, input || {})
}

function completeRepairWork(albumId, workId, images) {
  return post(`${base(albumId)}/works/${workId}/complete`, {
    images: Array.isArray(images) ? images : undefined,
  })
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

/* ----------------------------- 检测清单（v1） ----------------------------- */

function fetchRepairInspection(albumId, opts = {}) {
  return get(`${base(albumId)}/inspection`, {
    ownerRequest: opts.ownerRequest,
  })
}

function recognizeRepairInspection(albumId, input = {}) {
  return post(`${base(albumId)}/inspection/recognize`, {
    images: input.images || [],
    ownerRequest: input.ownerRequest || '',
    currentTitle: input.currentTitle || '',
  }, { timeout: 120000 })
}

/* ----------------------------- AI 建议（P0） ----------------------------- */

function generateRepairAi(albumId, stage, opts = {}) {
  return post(`${base(albumId)}/ai/${stage}`, {
    issueId: opts.issueId,
    quoteId: opts.quoteId,
    workId: opts.workId,
    kind: opts.kind,
    force: opts.force === true,
  })
}

function listRepairAi(albumId, opts = {}) {
  return get(`${base(albumId)}/ai`, {
    stage: opts.stage,
    quoteId: opts.quoteId,
    workId: opts.workId,
    kind: opts.kind,
  })
}

function acceptRepairAi(albumId, suggestionId) {
  return patch(`${base(albumId)}/ai/${suggestionId}`, { action: 'accept' })
}

function ignoreRepairAi(albumId, suggestionId) {
  return patch(`${base(albumId)}/ai/${suggestionId}`, { action: 'ignore' })
}

module.exports = {
  fetchRepairView,
  updateRepairOrder,
  updateRepairIntake,
  updateRepairInterview,
  requestRepairAuthorization,
  cancelRepairAuthorization,
  saveRepairInspection,
  saveRepairFeasibility,
  saveRepairRestoration,
  saveRepairOvernight,
  createRepairIssue,
  updateRepairIssue,
  deleteRepairIssue,
  createRepairQuote,
  updateRepairQuoteDraft,
  sendRepairQuote,
  batchIssueRepairQuote,
  cancelRepairQuote,
  decideRepairLines,
  confirmRepairQuote,
  startRepairWork,
  dispatchRepairWorks,
  saveRepairWorkEvidence,
  finishRepairWork,
  saveRepairFinalInspection,
  confirmRepairSettlementPaid,
  saveRepairDelivery,
  recordRepairFollowUp,
  completeRepairWork,
  createRepairRework,
  finishRepairRework,
  generateRepairReport,
  deliverRepairReport,
  confirmRepairReport,
  createRepairFollowUp,
  fetchRepairInspection,
  recognizeRepairInspection,
  generateRepairAi,
  listRepairAi,
  acceptRepairAi,
  ignoreRepairAi,
}
