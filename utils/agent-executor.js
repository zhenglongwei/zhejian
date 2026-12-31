// 节点标签与工单阶段到节点名的推导：页面场景据此告诉对话壳当前处于哪个业务节点。
const NODE_META = {
  precheck: { label: '预检' },
  quote: { label: '报价' },
  teardown: { label: '拆检' },
  work: { label: '施工' },
  quality: { label: '旧版质检' },
  completion: { label: '竣工检验' },
  settlement: { label: '结算' },
  delivery: { label: '交车' },
  case: { label: '案例' }
};

const WORKFLOW_NODE = {
  quote_pending: 'quote',
  quote_rejected: 'quote',
  quote_ready: 'quote',
  supplement_ready: 'quote',
  supplement_pending: 'quote',
  teardown_pending: 'teardown',
  assignment_pending: 'work',
  ready_to_start: 'work',
  repairing: 'work',
  rework: 'work',
  quality_pending: 'completion',
  completion_pending: 'completion',
  settlement_pending: 'settlement',
  paid: 'delivery',
  diagnosis_delivery: 'delivery',
  archived: 'delivery',
  ended: 'delivery'
};

function nodeLabel(node) {
  return (NODE_META[node] && NODE_META[node].label) || node || '';
}

// 按工单实际流程阶段推导当前业务节点；总览页等没有专属节点参数的页面也能给出正确场景。
function nodeForOrder(order) {
  const value = order || {};
  if (value.workflowStatus && WORKFLOW_NODE[value.workflowStatus]) return WORKFLOW_NODE[value.workflowStatus];
  if (value.workflowStatus === 'prechecking') return 'precheck';
  if (!value.precheckCompletedAt) return 'precheck';
  return 'completion';
}

module.exports = {
  NODE_META,
  nodeLabel,
  nodeForOrder
};
