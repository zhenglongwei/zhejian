// 竣工能力层：读取竣工检验要求，一次提交逐项检验与合格证记录，或打回返工。
const workflowService = require('../workflow-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  loadOrderFor,
  validatePhotoUrl,
  normalizeEvidencePhotos
} = require('./stage-helpers');
const { badRequest, conflict } = require('../../lib/http-error');
const pendingContext = require('./pending-photo-context');
const {
  QUALITY_CHECK_LABELS,
  completionCheckDefinitions,
  normalizeFinalChecks,
  completionDeclared
} = require('../../domain/evidence');
const { qualityDimensionsForProjects } = require('../../../../constants/completion-checks');

function resolveServices(services) {
  const source = services || {};
  return {
    workflow: serviceOf(source, 'workflowService', workflowService),
    orderService: orderServiceOf(source)
  };
}

function projectDefinitions(order) {
  return completionCheckDefinitions(order).projects.map((project) => ({
    quoteLineId: project.quoteLineId,
    name: project.name,
    methodKey: project.methodKey,
    methodLabel: project.methodLabel || '',
    hint: project.hint || '',
    roadTest: !!project.roadTest,
    qualityDimensions: project.qualityDimensions || ['function']
  }));
}

function certificatePhotoUrlOf(order) {
  if (!order || !order.certificatePhotoId) return '';
  const photo = (order.photos || []).find((item) => item && item.id === order.certificatePhotoId);
  return photo ? photo.url || '' : '';
}

function normalizeCertificateIssued(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function normalizeRoadTestDistance(value) {
  if (value === '' || value === null || value === undefined) return null;
  const distance = Number(value);
  return Number.isFinite(distance) ? distance : value;
}

function completionRoadTestText(roadTestChecked, distanceKm) {
  if (distanceKm !== null && distanceKm !== undefined && Number(distanceKm) > 0) {
    return `路试 ${distanceKm} 公里`;
  }
  return roadTestChecked ? '已路试（未登记里程）' : '未路试（已说明原因）';
}

function completionCertificateText(certificateIssued, certificateNo, certificateNote) {
  if (certificateIssued === true) return `已登记合格证 ${certificateNo}`;
  if (certificateIssued === false) return `未签发说明：${certificateNote}`;
  return '本单无需签发合格证';
}

async function readCompletionState(orderId, auth, services) {
  const order = await loadOrderFor(orderId, auth, services);
  const definitions = completionCheckDefinitions(order);
  const projects = projectDefinitions(order);
  const declared = completionDeclared(order);
  const inspectionPassed = order.qualityStatus === 'passed';
  const settled = !!(order.settlement && order.settlement.status === 'settled');
  const dims = definitions.mode === 'projects'
    ? qualityDimensionsForProjects(definitions.projects)
    : qualityDimensionsForProjects([]);
  return {
    qualityStatus: order.qualityStatus || '',
    repairCompleted: !!order.repairCompletedAt,
    canInspect: !!(order.repairCompletedAt && !inspectionPassed && order.qualityStatus !== 'rework'
      && !order.deliveredAt && !order.report && !settled),
    canDeclare: inspectionPassed && !order.deliveredAt && !order.report && !settled,
    declared,
    inspectionDone: inspectionPassed && declared,
    rework: order.qualityStatus === 'rework',
    reworkReason: order.reworkReason || '',
    reworkCount: order.reworkCount || 0,
    mode: definitions.mode,
    projects,
    checkLabels: QUALITY_CHECK_LABELS,
    qualityDimensions: dims,
    inspection: {
      note: order.qualityNote || '',
      checkedAt: order.qualityCheckedAt || null,
      checks: order.qualityChecks || null,
      projectResults: order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
        ? order.qualityChecks.projectResults : []
    },
    roadTestRequired: definitions.roadTestRequired,
    saved: {
      checks: order.finalChecks || null,
      roadTestDistanceKm: order.roadTestDistanceKm === undefined ? null : order.roadTestDistanceKm,
      roadTestResult: order.roadTestResult || '',
      inspector: order.completionInspector || '',
      certificateIssued: order.certificateIssued === undefined ? null : order.certificateIssued,
      certificateNo: order.certificateNo || '',
      certificateNote: order.certificateNote || '',
      certificateIssuedAt: order.certificateIssuedAt || null,
      certificatePhotoUrl: certificatePhotoUrlOf(order)
    },
    intakeMileage: order.intakeMileage || 0,
    assignedToName: order.assignedTo ? order.assignedTo.name : (order.assignedToName || ''),
    staffName: auth.actorName || auth.name || '',
    ...pendingContext.listForNode(order, 'completion')
  };
}

function buildInspectionProjects(input, order) {
  const definitions = completionCheckDefinitions(order).projects;
  if (!definitions.length) return null;
  const raw = Array.isArray(input.projects) ? input.projects : [];
  return definitions.map((project) => {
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
      throw badRequest(`「${project.name}」检验结果只能是 passed / issue / not_checked`);
    }
    return {
      quoteLineId: project.quoteLineId,
      result,
      note: cleanText(target && target.note, 300)
    };
  });
}

function buildStandardChecks(rawChecks) {
  const source = rawChecks && typeof rawChecks === 'object' ? rawChecks : {};
  const dims = qualityDimensionsForProjects([]);
  const result = {};
  Object.keys(QUALITY_CHECK_LABELS).forEach((key) => {
    const item = source[key];
    if (item !== undefined && item !== null) {
      const value = cleanText(item.result, 20);
      if (!['passed', 'na'].includes(value)) {
        throw badRequest(`「${QUALITY_CHECK_LABELS[key]}」检验结果只能是 passed 或 na`);
      }
      const note = cleanText(item.note, 300);
      if (value === 'na' && !note) throw badRequest(`「${QUALITY_CHECK_LABELS[key]}」不适用时请说明原因`);
      result[key] = { result: value, note };
      return;
    }
    if (dims[key] === false) {
      result[key] = { result: 'na', note: '本单无相关作业，无需检查' };
      return;
    }
    throw badRequest(`请完成「${QUALITY_CHECK_LABELS[key]}」检验`);
  });
  return result;
}

function normalizeCertificatePhoto(input) {
  if (!input.certificatePhoto) return null;
  const photo = input.certificatePhoto;
  const url = validatePhotoUrl(typeof photo === 'string' ? photo : (photo.url || photo.photoUrl), input.storeId);
  return {
    ...(photo && typeof photo === 'object' && photo.id ? { id: cleanText(photo.id, 80) } : {}),
    url,
    caption: cleanText(photo && photo.caption, 200) || '竣工出厂合格证留档'
  };
}

async function submitInspection(orderId, input, order, definitions, auth, resolved) {
  if (order.qualityStatus === 'rework') {
    throw conflict('竣工检验已打回返工，请先完成返工并重新提交施工完工');
  }
  if (!order.repairCompletedAt) throw conflict('施工完工后才能进行竣工检验');
  if (order.deliveredAt || order.report) throw conflict('工单已交车，不能修改竣工记录');
  const rawChecks = input.checks && typeof input.checks === 'object' ? input.checks : {};
  const checks = {
    torque: rawChecks.torque === true,
    roadTest: rawChecks.roadTest === true,
    projects: {}
  };
  let projectChecks = null;
  if (definitions.mode === 'projects') {
    projectChecks = buildInspectionProjects(input, order);
    projectChecks.forEach((item) => {
      checks.projects[item.quoteLineId] = item.result === 'passed';
    });
  } else {
    Object.assign(checks, buildStandardChecks(rawChecks));
  }
  const photos = normalizeEvidencePhotos(input.photos, auth.storeId, {
    allowedKinds: ['quality'],
    defaultKind: 'quality',
    captionMax: 200,
    max: 30,
    allowQuoteLineId: true
  });
  const certificateIssued = normalizeCertificateIssued(input.certificateIssued);
  const roadTestDistanceKm = normalizeRoadTestDistance(input.roadTestDistanceKm);
  const payload = {
    passed: true,
    note: cleanText(input.note, 500),
    reason: '',
    checks,
    photos,
    roadTestDistanceKm,
    roadTestResult: cleanText(input.roadTestResult, 300),
    inspector: cleanText(input.inspector, 40) || order.assignedTo?.name || auth.actorName || auth.name || '',
    certificateIssued,
    certificateNo: cleanText(input.certificateNo, 80),
    certificateNote: cleanText(input.certificateNote, 200),
    certificatePhoto: certificateIssued === true
      ? normalizeCertificatePhoto({ ...input, storeId: auth.storeId })
      : null
  };
  if (projectChecks) payload.projectChecks = projectChecks;
  await resolved.workflow.submitCompletionInspection(orderId, payload, auth);
  const roadText = completionRoadTestText(checks.roadTest, roadTestDistanceKm);
  const certificateText = completionCertificateText(certificateIssued, payload.certificateNo, payload.certificateNote);
  const inspectionText = projectChecks
    ? `${projectChecks.filter((item) => item.result === 'passed').length}/${projectChecks.length} 个施工项目检验正常`
    : '标准检验通过';
  const photoText = photos.length ? `，留存 ${photos.length} 张检验照片` : '';
  return {
    ok: true,
    receipt: `竣工检验通过并已留档：${inspectionText}；${roadText}；${certificateText}${photoText}`,
    data: {
      passed: true,
      qualityStatus: 'passed',
      declared: true,
      projects: projectChecks || [],
      checks: payload.checks,
      roadTestDistanceKm,
      certificateIssued,
      certificateNo: certificateIssued === true ? payload.certificateNo : '',
      photos: photos.map((photo) => photo.url)
    },
    cues: [
      { type: 'passed', stage: 'completion' },
      { type: 'declared', stage: 'completion' },
      { type: 'refresh', stage: 'completion' }
    ]
  };
}

async function saveCompletion(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const order = await loadOrderFor(orderId, auth, services);
  const definitions = completionCheckDefinitions(order);
  if (input.passed === false) {
    const reason = cleanText(input.reason, 500);
    if (!reason) throw badRequest('竣工检验打回返工必须填写返工原因');
    await resolved.workflow.submitCompletionInspection(orderId, { passed: false, reason }, auth);
    return {
      ok: true,
      receipt: `竣工检验已打回返工：${reason}`,
      data: { passed: false, qualityStatus: 'rework', reworkReason: reason },
      cues: [{ type: 'rework', stage: 'completion' }, { type: 'refresh', stage: 'completion' }]
    };
  }
  if (order.qualityStatus !== 'passed') {
    return submitInspection(orderId, input, order, definitions, auth, resolved);
  }
  const rawChecks = input.checks && typeof input.checks === 'object' ? input.checks : {};
  const certificateIssued = normalizeCertificateIssued(input.certificateIssued);
  const roadTestDistanceKm = normalizeRoadTestDistance(input.roadTestDistanceKm);
  const payload = {
    checks: {
      torque: rawChecks.torque === true,
      roadTest: rawChecks.roadTest === true,
      projects: {}
    },
    roadTestDistanceKm,
    roadTestResult: cleanText(input.roadTestResult, 300),
    inspector: cleanText(input.inspector, 40) || order.assignedTo?.name || auth.actorName || auth.name || '',
    certificateIssued,
    certificateNo: cleanText(input.certificateNo, 80),
    certificateNote: cleanText(input.certificateNote, 200),
    certificatePhoto: null
  };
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
  if (certificateIssued === true && input.certificatePhoto) {
    payload.certificatePhoto = normalizeCertificatePhoto({ certificatePhoto: input.certificatePhoto, storeId: auth.storeId });
  }
  await resolved.workflow.saveCompletion(orderId, payload, auth);
  const roadText = completionRoadTestText(payload.checks.roadTest, roadTestDistanceKm);
  const certificateText = completionCertificateText(certificateIssued, payload.certificateNo, payload.certificateNote);
  return {
    ok: true,
    receipt: `竣工检验声明已保存并留档（${roadText}；${certificateText}）`,
    data: {
      declared: true,
      certificateIssued,
      certificateNo: certificateIssued === true ? payload.certificateNo : '',
      checks: payload.checks,
      roadTestDistanceKm
    },
    cues: [{ type: 'declared', stage: 'completion' }, { type: 'refresh', stage: 'completion' }]
  };
}

module.exports = {
  readCompletionState,
  saveCompletion
};
