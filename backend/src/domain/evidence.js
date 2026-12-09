const { badRequest, conflict } = require('../lib/http-error');
const { lineDecision } = require('./owner-decisions');

const WORK_PHOTO_KINDS = ['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'];
const QUALITY_CHECK_LABELS = {
  function: '功能与路试验证',
  safety: '安全部位复紧',
  leak: '油液与渗漏检查'
};
const FINAL_CHECK_LABELS = {
  torque: '扭矩复紧并做标记',
  roadTest: '路试并记录真实结论',
  cleaning: '车内清洁、工具无遗留'
};

function confirmedRepairLines(order) {
  const quotes = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  return quotes
    .slice()
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .flatMap((quote) => (quote.lines || [])
      .filter((line) => (line.kind || 'repair') === 'repair')
      .filter((line) => lineDecision(line, quote) === 'agree')
      .map((line) => ({ quote, line })));
}

function linePartInfo(line) {
  if (!line) return null;
  if (line.partInfo && typeof line.partInfo === 'object') return line.partInfo;
  return {
    supplyType: line.supplyType || 'service',
    partSource: line.partSource || '',
    brand: line.partBrand || '',
    model: line.partModel || '',
    warranty: line.warranty || ''
  };
}

function photosForWork(order, workId) {
  return (order.photos || []).filter((photo) => photo.workId === workId);
}

function workMissingEvidence(line, work, photos) {
  const missing = [];
  const part = linePartInfo(line);
  const hasPhoto = (kind) => photos.some((photo) => {
    return photo.evidenceKind === kind && photo.url && photo.captionStatus !== 'rejected';
  });

  if (!work || !String(work.note || '').trim()) missing.push('施工说明');
  if (!work || !work.completedAt) missing.push('逐项完工确认');
  if (!hasPhoto('finish')) missing.push('完工照');
  if (part.supplyType === 'parts') {
    if (!hasPhoto('new_part')) missing.push('新件照');
    if (!work || !['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) {
      missing.push('旧件去向');
    }
    const oldHandled = work && (
      hasPhoto('old_part')
      || (work.oldPartsStatus === 'not_applicable' && String(work.oldPartsNote || '').trim())
    );
    if (!oldHandled) missing.push('旧件照或“无旧件”原因');
  }
  return missing;
}

function assertAllWorkEvidence(order) {
  const lines = confirmedRepairLines(order);
  if (!lines.length) throw conflict('报价中没有可施工的维修项目');
  const works = order.repairWorks || [];
  const missingByLine = [];

  for (const { line } of lines) {
    const work = works.find((item) => item.quoteLineId === line.id);
    const photos = work ? photosForWork(order, work.id) : [];
    const missing = workMissingEvidence(line, work, photos);
    if (missing.length) missingByLine.push({ name: line.name, missing });
  }

  if (missingByLine.length) {
    const first = missingByLine[0];
    throw conflict(`「${first.name}」还缺${first.missing.join('、')}，请补齐后再完工提交质检`);
  }
}

function normalizeQualityChecks(checks) {
  const result = {};
  for (const key of Object.keys(QUALITY_CHECK_LABELS)) {
    const item = checks && checks[key];
    result[key] = {
      result: item && item.result === 'na' ? 'na' : 'passed',
      note: item && item.note ? String(item.note).trim().slice(0, 300) : ''
    };
  }
  return result;
}

function assertQualityEvidence(payload) {
  for (const [key, label] of Object.entries(QUALITY_CHECK_LABELS)) {
    const item = payload.checks && payload.checks[key];
    if (!item || !['passed', 'na'].includes(item.result)) {
      throw badRequest(`请完成「${label}」核验`);
    }
    if (item.result === 'na' && !String(item.note || '').trim()) {
      throw badRequest(`「${label}」不适用时请说明原因`);
    }
  }
  const photos = payload.photos || [];
  if (!photos.some((photo) => !photo.id && photo.url && (!photo.evidenceKind || photo.evidenceKind === 'quality'))) {
    throw badRequest('本次质检至少上传一张核验照片，不能使用上一轮或其他节点的照片代替');
  }
}

function normalizeFinalChecks(checks) {
  const result = {};
  for (const key of Object.keys(FINAL_CHECK_LABELS)) {
    result[key] = !!(checks && checks[key] === true);
  }
  return result;
}

function assertCompletionPayload(payload) {
  const checks = normalizeFinalChecks(payload.checks);
  for (const [key, label] of Object.entries(FINAL_CHECK_LABELS)) {
    if (!checks[key]) throw badRequest(`请确认「${label}」`);
  }
  const rawDistance = payload.roadTestDistanceKm;
  const distance = Number(rawDistance);
  if (rawDistance === '' || rawDistance === null || rawDistance === undefined
    || !Number.isFinite(distance) || distance < 0 || distance > 1000) {
    throw badRequest('路试里程应为 0–1000 公里；未路试请不要勾选该项');
  }
  if (!String(payload.roadTestResult || '').trim()) {
    throw badRequest('请填写真实路试结论');
  }
  if (payload.certificateIssued !== true && payload.certificateIssued !== false) {
    throw badRequest('请声明本店是否签发竣工出厂合格证');
  }
  if (payload.certificateIssued) {
    if (!String(payload.certificateNo || '').trim()) {
      throw badRequest('已签发合格证请填写纸质证号');
    }
    if (!String(payload.inspector || '').trim()) {
      throw badRequest('请填写质检员姓名');
    }
  } else if (!String(payload.certificateNote || '').trim()) {
    throw badRequest('未签发合格证请填写实际情况说明');
  }
}

function completionDeclared(order) {
  return !!(order.completionDeclaredAt && order.certificateIssued !== null && order.certificateIssued !== undefined);
}

function assertCompletionReady(order) {
  if (!completionDeclared(order)) {
    throw conflict('请先完成竣工自检并声明合格证有/无，再办理交车');
  }
}

function derivedOldParts(order) {
  const repairLines = confirmedRepairLines(order);
  const allWorks = order.repairWorks || [];
  if (!allWorks.length) return '';
  const parts = repairLines.filter(({ line }) => linePartInfo(line).supplyType === 'parts');
  if (repairLines.length && !parts.length) return 'not_applicable';
  const partsLineIds = new Set(parts.map(({ line }) => line.id));
  const works = allWorks.filter((work) => partsLineIds.has(work.quoteLineId));
  if (!works.length) return '';
  const statuses = new Set(works.map((work) => work.oldPartsStatus).filter(Boolean));
  if (statuses.size > 1) return 'mixed';
  const only = [...statuses][0];
  return ['take', 'keep', 'not_applicable'].includes(only) ? only : '';
}

function parseFinalMileage(value, intakeMileage) {
  const digits = String(value === undefined || value === null ? '' : value).replace(/[^0-9]/g, '');
  if (!digits) throw badRequest('请填写交车里程');
  const mileage = Number(digits);
  if (!Number.isSafeInteger(mileage) || mileage <= 0) throw badRequest('交车里程不正确');
  if (intakeMileage > 0 && mileage < intakeMileage) {
    throw badRequest('交车里程不能小于进店里程，请核对');
  }
  return mileage;
}

module.exports = {
  WORK_PHOTO_KINDS,
  QUALITY_CHECK_LABELS,
  FINAL_CHECK_LABELS,
  normalizeFinalChecks,
  assertCompletionPayload,
  completionDeclared,
  assertCompletionReady,
  confirmedRepairLines,
  linePartInfo,
  photosForWork,
  workMissingEvidence,
  assertAllWorkEvidence,
  normalizeQualityChecks,
  assertQualityEvidence,
  derivedOldParts,
  parseFinalMileage
};
