// 质检能力层：读取质检前状态、按项目或标准维度提交质检结论，复用流程服务的证据门槛。
const workflowService = require('../workflow-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  loadOrderFor,
  normalizeEvidencePhotos
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');
const pendingContext = require('./pending-photo-context');
const {
  QUALITY_CHECK_LABELS,
  completionCheckDefinitions,
  confirmedRepairLines
} = require('../../domain/evidence');

function resolveServices(services) {
  const source = services || {};
  return {
    workflow: serviceOf(source, 'workflowService', workflowService),
    orderService: orderServiceOf(source)
  };
}

function projectDefinitions(order) {
  return (completionCheckDefinitions(order).projects || []).map((project) => ({
    quoteLineId: project.quoteLineId,
    name: project.name,
    methodKey: project.methodKey,
    qualityDimensions: project.qualityDimensions || []
  }));
}

async function readQualityState(orderId, auth, services) {
  const order = await loadOrderFor(orderId, auth, services);
  const definitions = projectDefinitions(order);
  const checks = order.qualityChecks || null;
  return {
    repairCompleted: !!order.repairCompletedAt,
    qualityStatus: order.qualityStatus || '',
    qualityNote: order.qualityNote || '',
    qualityCheckedAt: order.qualityCheckedAt || null,
    reworkReason: order.reworkReason || '',
    reworkCount: order.reworkCount || 0,
    canQualityCheck: !!order.repairCompletedAt && !['passed', 'rework'].includes(order.qualityStatus || ''),
    mode: definitions.length ? 'projects' : 'standard',
    projects: definitions,
    checkLabels: QUALITY_CHECK_LABELS,
    confirmedLines: confirmedRepairLines(order).map(({ line }) => ({ quoteLineId: line.id, name: line.name })),
    saved: checks || null,
    requiresNewPhoto: false,
    ...pendingContext.listForNode(order, 'quality')
  };
}

function normalizeChecksInput(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const result = {};
  Object.keys(QUALITY_CHECK_LABELS).forEach((key) => {
    const item = raw[key];
    if (!item) return;
    const value = cleanText(item.result, 20);
    if (!['passed', 'na'].includes(value)) throw badRequest(`「${QUALITY_CHECK_LABELS[key]}」结果只能是 passed 或 na`);
    result[key] = { result: value, note: cleanText(item.note, 300) };
  });
  return result;
}

function buildProjectChecks(args, order) {
  const definitions = projectDefinitions(order);
  if (!definitions.length) return null;
  const raw = Array.isArray(args.projects) ? args.projects : [];
  const mapped = definitions.map((project) => {
    const target = raw.find((entry) => entry && (
      entry.quoteLineId === project.quoteLineId
      || cleanText(entry.name, 160) === project.name
    )) || (() => {
      const text = raw.find((entry) => entry && cleanText(entry.name || entry.project, 160));
      if (!text) return null;
      const key = cleanText(text.name || text.project, 160);
      return (project.name.includes(key) || key.includes(project.name)) ? text : null;
    })();
    const result = target ? cleanText(target.result, 20) : '';
    if (target && !['passed', 'issue', 'not_checked'].includes(result)) {
      throw badRequest(`「${project.name}」复验结果只能是 passed / issue / not_checked`);
    }
    return {
      quoteLineId: project.quoteLineId,
      result,
      note: cleanText(target && target.note, 300)
    };
  });
  return mapped;
}

async function qualityCheck(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const order = await loadOrderFor(orderId, auth, services);
  if (!input.passed) {
    const reason = cleanText(input.reason, 500);
    if (!reason) throw badRequest('质检不通过（打回返工）必须填写返工原因');
    await resolved.workflow.qualityCheck(orderId, {
      passed: false,
      note: '',
      reason,
      photos: [],
      checks: {}
    }, auth);
    return {
      ok: true,
      receipt: `质检已打回返工：${reason}`,
      data: { passed: false, qualityStatus: 'rework' },
      cues: [{ type: 'rework', stage: 'quality' }, { type: 'refresh', stage: 'quality' }]
    };
  }
  const definitions = projectDefinitions(order);
  const photos = normalizeEvidencePhotos(input.photos, auth.storeId, {
    allowedKinds: ['quality'],
    defaultKind: 'quality',
    captionMax: 200,
    max: 30,
    allowQuoteLineId: true
  });
  const payload = {
    passed: true,
    note: cleanText(input.note, 500),
    reason: '',
    checks: normalizeChecksInput(input.checks),
    photos
  };
  if (definitions.length) {
    payload.projectChecks = buildProjectChecks(input, order);
  }
  await resolved.workflow.qualityCheck(orderId, payload, auth);
  const projectChecks = payload.projectChecks;
  const photoText = photos.length ? `，已留存 ${photos.length} 张质检验证照片` : '';
  const receipt = projectChecks
    ? `质检合格：${projectChecks.filter((item) => item.result === 'passed').length}/${projectChecks.length} 个施工项目复验正常${photoText}`
    : `质检合格${photoText}`;
  return {
    ok: true,
    receipt,
    data: {
      passed: true,
      qualityStatus: 'passed',
      projects: projectChecks || [],
      photos: photos.map((photo) => photo.url)
    },
    cues: [{ type: 'passed', stage: 'quality' }, { type: 'refresh', stage: 'quality' }]
  };
}

module.exports = {
  readQualityState,
  qualityCheck
};
