// 竣工能力层：读取竣工核验要求并保存竣工自检与合格证声明。
const workflowService = require('../workflow-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  loadOrderFor,
  validatePhotoUrl
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');
const {
  completionCheckDefinitions,
  normalizeFinalChecks,
  completionDeclared
} = require('../../domain/evidence');

function resolveServices(services) {
  const source = services || {};
  return {
    workflow: serviceOf(source, 'workflowService', workflowService),
    orderService: orderServiceOf(source)
  };
}

async function readCompletionState(orderId, auth, services) {
  const order = await loadOrderFor(orderId, auth, services);
  const definitions = completionCheckDefinitions(order);
  return {
    qualityStatus: order.qualityStatus || '',
    canDeclare: order.qualityStatus === 'passed' && !order.deliveredAt && !order.report,
    declared: completionDeclared(order),
    mode: definitions.mode,
    projects: definitions.projects.map((project) => ({
      quoteLineId: project.quoteLineId,
      name: project.name,
      methodKey: project.methodKey
    })),
    cleaningRequired: definitions.cleaningRequired,
    roadTestRequired: definitions.roadTestRequired,
    saved: {
      checks: order.finalChecks || null,
      roadTestDistanceKm: order.roadTestDistanceKm === undefined ? null : order.roadTestDistanceKm,
      roadTestResult: order.roadTestResult || '',
      inspector: order.completionInspector || '',
      certificateIssued: order.certificateIssued === undefined ? null : order.certificateIssued,
      certificateNo: order.certificateNo || '',
      certificateNote: order.certificateNote || '',
      certificateIssuedAt: order.certificateIssuedAt || null
    },
    intakeMileage: order.intakeMileage || 0,
    assignedToName: order.assignedTo ? order.assignedTo.name : (order.assignedToName || ''),
    staffName: auth.actorName || auth.name || ''
  };
}

async function saveCompletion(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const order = await loadOrderFor(orderId, auth, services);
  const definitions = completionCheckDefinitions(order);
  const rawChecks = input.checks && typeof input.checks === 'object' ? input.checks : {};
  const payload = {
    checks: {
      torque: rawChecks.torque === true,
      roadTest: rawChecks.roadTest === true,
      cleaning: rawChecks.cleaning === true,
      projects: {}
    },
    roadTestDistanceKm: Number(input.roadTestDistanceKm),
    roadTestResult: cleanText(input.roadTestResult, 300),
    inspector: cleanText(input.inspector, 40) || order.assignedTo?.name || auth.actorName || auth.name || '',
    certificateIssued: input.certificateIssued === true,
    certificateNo: cleanText(input.certificateNo, 80),
    certificateNote: cleanText(input.certificateNote, 200),
    certificatePhoto: null
  };
  if (input.roadTestDistanceKm === undefined || input.roadTestDistanceKm === null || input.roadTestDistanceKm === '') {
    throw badRequest('请填写路试里程；未路试请填 0 并说明原因');
  }
  if (definitions.mode === 'projects') {
    const submitted = rawChecks.projects && typeof rawChecks.projects === 'object' ? rawChecks.projects : {};
    payload.checks.projects = submitted;
    const normalized = normalizeFinalChecks(payload.checks, order);
    const map = {};
    definitions.projects.forEach((project) => {
      const verified = normalized.projects.find((item) => item.quoteLineId === project.quoteLineId);
      map[project.quoteLineId] = verified ? !!verified.checked : submitted[project.quoteLineId] === true;
    });
    payload.checks.projects = map;
  } else {
    payload.checks.projects = {};
  }
  if (payload.certificateIssued && input.certificatePhoto) {
    const photo = input.certificatePhoto;
    const url = validatePhotoUrl(typeof photo === 'string' ? photo : (photo.url || photo.photoUrl), auth.storeId);
    payload.certificatePhoto = {
      url,
      caption: cleanText(photo && photo.caption, 200) || '竣工出厂合格证留档'
    };
  }
  await resolved.workflow.saveCompletion(orderId, payload, auth);
  const certificateText = payload.certificateIssued
    ? `已登记合格证 ${payload.certificateNo}`
    : `未签发说明：${payload.certificateNote}`;
  return {
    ok: true,
    receipt: `竣工自检已保存并声明（${certificateText}）`,
    data: {
      declared: true,
      certificateIssued: payload.certificateIssued,
      certificateNo: payload.certificateNo,
      checks: payload.checks,
      roadTestDistanceKm: payload.roadTestDistanceKm
    },
    cues: [{ type: 'declared', stage: 'completion' }, { type: 'refresh', stage: 'completion' }]
  };
}

module.exports = {
  readCompletionState,
  saveCompletion
};
