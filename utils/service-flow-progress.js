/**
 * DOC-FLOW · 节点解锁与渐进展示
 */
const {
  getFlowKindMeta,
  requiresOwnerConfirm,
  isPhotoFlowNode,
} = require('../constants/service-flow-nodes')

function isFlowNodeDone(node = {}) {
  if (!node || !node.id) return false
  const status = String(node.status || 'pending')
  const doc = node.document
  const kind = node.kind || (doc && doc.docType) || ''
  if (status === 'completed') return true
  if (status === 'skipped' && (kind === 'inspection' || kind === 'inspection_report')) return true

  // 检测报告：送达即完成
  if (kind === 'inspection_report') {
    return Boolean(doc && (doc.status === 'delivered' || doc.status === 'confirmed'))
  }

  // 接车：发给车主即完成本步，并应解锁检测
  if (kind === 'intake' || kind === 'intake_inspection') {
    return Boolean(
      doc &&
        (doc.status === 'delivered' ||
          doc.status === 'pending_confirm' ||
          doc.status === 'confirmed'),
    )
  }

  // 方案确认 / 完工确认：需 confirmed；增项作废视作完成
  if (kind === 'quote_confirm' || kind === 'repair_report' || kind === 'addon_quote_confirm') {
    if (doc && doc.status === 'cancelled' && kind !== 'repair_report') return true
    return Boolean(doc && doc.status === 'confirmed')
  }

  if (doc && typeof doc === 'object') {
    if (doc.status === 'confirmed' || doc.status === 'delivered') return true
    if (requiresOwnerConfirm(node)) return false
    return doc.status === 'sent'
  }

  if (isPhotoFlowNode(node) || node.nodeCategory === 'photo') {
    return status === 'completed'
  }
  return false
}

/** 仅展示：已完成链 + 当前一步（未展示后续） */
function buildVisibleFlowNodes(nodes = []) {
  const sorted = (nodes || [])
    .slice()
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
  const visible = []
  for (let i = 0; i < sorted.length; i += 1) {
    visible.push(sorted[i])
    if (!isFlowNodeDone(sorted[i])) break
  }
  return visible
}

function buildFlowProgressView(nodes = []) {
  const sorted = (nodes || [])
    .slice()
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
  const visible = buildVisibleFlowNodes(sorted)
  const completed = visible.filter((node) => isFlowNodeDone(node))
  const active = visible.find((node) => !isFlowNodeDone(node)) || null
  const totalSteps = sorted.length
  const currentStep = active ? completed.length + 1 : completed.length

  return {
    totalSteps,
    currentStep,
    completedCount: completed.length,
    allDone: sorted.length > 0 && completed.length === sorted.length,
    completedSteps: completed.map((node) => ({
      id: node.id,
      title: node.title,
      summary: node.summary || (node.document && node.document.statusLabel) || '已完成',
      status: 'done',
    })),
    activeNode: active,
    lockedHint: active ? '' : allDoneText(sorted.length),
  }
}

function deliveryReportSent(nodes) {
  const report = (nodes || []).find((node) => node && node.kind === 'repair_report')
  const status = String((report && report.document && report.document.status) || '')
  return status === 'pending_confirm' || status === 'confirmed' || status === 'delivered'
}

function allDoneText(total) {
  if (!total) return ''
  return '全部步骤已完成'
}

function resolveActiveNodeCta(node = {}) {
  if (!node) return { text: '', type: '' }
  // 工单：如实登记施工内容（图文 + 项目用料）
  if (node.kind === 'work') {
    return { text: '登记工单内容', type: 'photo' }
  }
  if (node.kind === 'inquiry') {
    return { text: '登记问诊', type: 'form' }
  }
  if (
    node.nodeCategory === 'photo' ||
    node.kind === 'intake' ||
    node.kind === 'inspection' ||
    node.kind === 'intake_inspection' ||
    node.kind === 'delivery_photos'
  ) {
    return { text: '上传并确认', type: 'photo' }
  }
  const doc = node.document || {}
  if (node.kind === 'inspection_report' && doc.status !== 'delivered') {
    return { text: '通知车主', type: 'notify' }
  }
  if (requiresOwnerConfirm(node) && doc.status !== 'confirmed') {
    return { text: '发送确认', type: 'confirm' }
  }
  return { text: '查看', type: 'document' }
}

module.exports = {
  isFlowNodeDone,
  deliveryReportSent,
  buildVisibleFlowNodes,
  buildFlowProgressView,
  resolveActiveNodeCta,
}
