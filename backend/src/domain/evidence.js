const { badRequest, conflict } = require('../lib/http-error');
const { lineDecision } = require('./owner-decisions');
const { buildProjectCheckDefinitions, qualityDimensionsForProjects, workNeedsActionBasis } = require('../../../constants/completion-checks');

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

function normalizeOldPartPhotoIds(photoIds, orderPhotos) {
  const ids = [...new Set((photoIds || []).map((id) => String(id || '')).filter(Boolean))];
  for (const photoId of ids) {
    const photo = (orderPhotos || []).find((item) => item.id === photoId);
    if (!photo || !['intake', 'inspect'].includes(photo.stage)) {
      throw badRequest('只能选用本单已有的检查照片作为旧件依据');
    }
    if (photo.captionStatus === 'rejected') {
      throw badRequest('该检查照片未通过说明确认，不能作为旧件依据');
    }
  }
  return ids;
}

function photosForWork(order, workId) {
  const own = (order.photos || []).filter((photo) => photo.workId === workId);
  const work = (order.repairWorks || []).find((item) => item.id === workId);
  const referencedIds = new Set(Array.isArray(work && work.oldPartPhotoIds) ? work.oldPartPhotoIds : []);
  const referenced = (order.photos || []).filter((photo) => referencedIds.has(photo.id));
  const seen = new Set();
  return own.concat(referenced).filter((photo) => {
    if (!photo.id || seen.has(photo.id)) return false;
    seen.add(photo.id);
    return true;
  });
}

const ACTION_BASIS_LABELS = {
  confirmed_fault: '检测确认故障',
  replaced_recovered: '处理后恢复，未单独鉴定故障件',
  owner_request: '车主要求更换 / 升级',
  other: '其他处理依据'
};

const PROJECT_VERIFY_LABELS = {
  passed: '复验正常',
  issue: '存在异常，已返工或待处理',
  not_checked: '未执行 / 无法判断'
};

function normalizeItemName(value) {
  return String(value || '').replace(/[\s·、，,。/\\-]/g, '');
}

function relatedWorkItemName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  return shorter.length >= 4 && (a.includes(shorter) || b.includes(shorter));
}

// 只补全有明确预检异常且本次必须处理的项目，不根据名称推测其他原因。
function suggestWorkActionBasis(order, line) {
  const items = Array.isArray(order.inspectionItems) ? order.inspectionItems : [];
  const targetName = normalizeItemName(line.name);
  const quotePhotoId = line.evidence && line.evidence.photoId;
  const photoItemIds = new Set((order.photos || [])
    .filter((photo) => photo.id === quotePhotoId && photo.inspectionItemId)
    .map((photo) => photo.inspectionItemId));
  const matched = items.filter((item) => {
    return photoItemIds.has(item.id)
      || relatedWorkItemName(targetName, normalizeItemName(item.name));
  });
  return matched.some((item) => item.result === 'abnormal' && item.handling === 'now')
    ? 'confirmed_fault' : '';
}

function workMissingEvidence(line, work, photos, options = {}) {
  const missing = [];
  const part = linePartInfo(line);
  const hasPhoto = (kind) => photos.some((photo) => {
    return photo.evidenceKind === kind && photo.url && photo.captionStatus !== 'rejected';
  });

  if (!options.allowGeneratedNote && (!work || !String(work.note || '').trim())) missing.push('施工说明');
  if (!work || !work.completedAt) missing.push('逐项完工确认');
  if (!hasPhoto('finish')) missing.push('完工照');
  // 新确认完工的更换项目必须说明处理依据；历史已完工记录不在整单提交时追溯。
  if (options.requireActionBasis && workNeedsActionBasis(line)
    && !['confirmed_fault', 'replaced_recovered', 'owner_request', 'other'].includes(work.actionBasis)) {
    missing.push('本次处理依据');
  }
  if (work && work.actionBasis === 'other' && !String(work.actionBasisNote || '').trim()) {
    missing.push('其他处理依据说明');
  }
  if (part.supplyType === 'parts') {
    if (!hasPhoto('new_part')) missing.push('新件照');
    if (!work || !['take', 'keep', 'not_applicable'].includes(work.oldPartsStatus)) {
      missing.push('旧件去向');
    }
    const referencedOldPart = work && Array.isArray(work.oldPartPhotoIds)
      && work.oldPartPhotoIds.some((id) => photos.some((photo) => {
        return photo.id === id && ['intake', 'inspect'].includes(photo.stage)
          && photo.url && photo.captionStatus !== 'rejected';
      }));
    const oldHandled = work && (
      hasPhoto('old_part')
      || referencedOldPart
      // “无旧件/不适用”本身就是明确结论，不再强制写一段重复原因。
      || work.oldPartsStatus === 'not_applicable'
    );
    if (!oldHandled) missing.push('旧件依据或选择无旧件');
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
    const missing = workMissingEvidence(line, work, photos, { allowGeneratedNote: true });
    if (missing.length) missingByLine.push({ name: line.name, missing });
  }

  if (missingByLine.length) {
    const first = missingByLine[0];
    throw conflict(`「${first.name}」还缺${first.missing.join('、')}，请补齐后再完工提交质检`);
  }
}

function normalizeProjectVerifications(payload, order) {
  const definitions = completionCheckDefinitions(order).projects;
  const raw = payload && Array.isArray(payload.projectChecks) ? payload.projectChecks : [];
  return definitions.map((project) => {
    const saved = raw.find((entry) => entry && entry.quoteLineId === project.quoteLineId) || {};
    const result = ['passed', 'issue', 'not_checked'].includes(saved.result) ? saved.result : '';
    const note = String(saved.note || '').trim().slice(0, 300);
    const checks = {};
    for (const dimension of project.qualityDimensions || ['function']) {
      checks[dimension] = result === 'passed'
        ? { result: 'passed', note: '' }
        : (result ? { result: 'issue', note } : null);
    }
    return {
      quoteLineId: project.quoteLineId,
      name: project.name,
      methodKey: project.methodKey,
      result,
      note,
      checked: result === 'passed',
      checks
    };
  });
}

function assertProjectVerifications(verifications) {
  for (const project of verifications) {
    if (!project.result) throw badRequest(`请选择「${project.name}」的复验结果`);
    if (project.result !== 'passed' && !project.note) {
      throw badRequest(`「${project.name}」选择异常或未执行时，请填写实际情况和后续处理`);
    }
    if (project.result !== 'passed') {
      throw badRequest(`「${project.name}」尚未复验正常，不能按质检合格提交；请返工或如实完成后续处理`);
    }
  }
}

function normalizeQualityChecks(checks, order, projectVerifications) {
  const result = {};
  const projects = projectVerifications || [];
  const dimensions = qualityDimensionsForProjects(
    projects.length ? projects : completionCheckDefinitions(order).projects
  );
  for (const key of Object.keys(QUALITY_CHECK_LABELS)) {
    const item = checks && checks[key];
    const applicable = dimensions[key] !== false;
    if (!applicable) {
      result[key] = { result: 'na', note: '本单无相关作业，系统按项目类型标记不适用' };
      continue;
    }
    const projectResults = projects
      .filter((project) => project.checks && project.checks[key])
      .map((project) => project.checks[key]);
    const issue = projectResults.find((entry) => entry.result !== 'passed');
    if (issue) {
      result[key] = { result: 'issue', note: issue.note || '' };
    } else if (projectResults.length && projectResults.every((entry) => entry.result === 'passed')) {
      const notes = projectResults.map((entry) => entry.note).filter(Boolean);
      result[key] = { result: 'passed', note: notes.join('；').slice(0, 300) };
    } else {
      result[key] = {
        result: item && item.result === 'na' ? 'na' : 'passed',
        note: item && item.note ? String(item.note).trim().slice(0, 300) : ''
      };
    }
  }
  return result;
}

function assertQualityEvidence(payload, order) {
  const projectMode = Array.isArray(payload.projectChecks);
  let projectVerifications = [];
  if (projectMode) {
    projectVerifications = normalizeProjectVerifications(payload, order);
    assertProjectVerifications(projectVerifications);
  } else {
    for (const [key, label] of Object.entries(QUALITY_CHECK_LABELS)) {
      const item = payload.checks && payload.checks[key];
      if (!item || !['passed', 'na'].includes(item.result)) {
        throw badRequest(`请完成「${label}」核验`);
      }
      if (item.result === 'na' && !String(item.note || '').trim()) {
        throw badRequest(`「${label}」不适用时请说明原因`);
      }
    }
  }
  const photos = payload.photos || [];
  if (!photos.some((photo) => !photo.id && photo.url && (!photo.evidenceKind || photo.evidenceKind === 'quality'))) {
    throw badRequest('本次质检至少上传一张核验照片，不能使用上一轮或其他节点的照片代替');
  }
  return projectVerifications;
}

function completionProjectLines(order) {
  return confirmedRepairLines(order).map(({ line }) => line);
}

function completionCheckDefinitions(order) {
  const projects = buildProjectCheckDefinitions(completionProjectLines(order));
  if (projects.length) {
    const roadTestRequired = projects.some((project) => project.roadTest);
    return {
      mode: 'projects',
      projects,
      // 路试不是所有项目的强制动作；制动、转向、底盘等项目会提示按需路试。
      // 里程和结论仍保留，未路试填 0 并说明原因。
      roadTestRequired: false,
      cleaningRequired: true
    };
  }
  // 兼容没有结构化报价/施工项目的历史工单，不能让旧单无法完成竣工留档。
  return {
    mode: 'standard',
    projects: [],
    roadTestRequired: false,
    cleaningRequired: true
  };
}

function normalizeFinalChecks(checks, order) {
  if (order && completionCheckDefinitions(order).mode === 'projects') {
    const projects = completionCheckDefinitions(order).projects;
    const qualityProjects = order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
      ? order.qualityChecks.projectResults : [];
    return {
      mode: 'projects',
      projects: projects.map((project) => {
        const quality = qualityProjects.find((item) => item.quoteLineId === project.quoteLineId);
        const checked = quality
          ? quality.result === 'passed'
          : !!(checks && checks.projects && checks.projects[project.quoteLineId] === true);
        return {
          quoteLineId: project.quoteLineId,
          name: project.name,
          methodKey: project.methodKey,
          checked,
          result: quality ? quality.result : (checked ? 'passed' : ''),
          note: quality ? quality.note || '' : ''
        };
      }),
      roadTest: !!(checks && checks.roadTest === true),
      cleaning: !!(checks && checks.cleaning === true)
    };
  }
  const result = {};
  for (const key of Object.keys(FINAL_CHECK_LABELS)) {
    result[key] = !!(checks && checks[key] === true);
  }
  return result;
}

function assertCompletionPayload(payload, order) {
  const definitions = order ? completionCheckDefinitions(order) : { mode: 'standard', projects: [] };
  const checks = normalizeFinalChecks(payload.checks, order);
  if (definitions.mode === 'projects') {
    for (const project of definitions.projects) {
      if (!checks.projects.find((item) => item.quoteLineId === project.quoteLineId && item.checked)) {
        throw badRequest(`请逐项确认「${project.name}」的竣工核验`);
      }
    }
    if (!checks.cleaning) throw badRequest('请确认车辆清洁、工具和随车物品无遗留');
  } else {
    for (const [key, label] of Object.entries(FINAL_CHECK_LABELS)) {
      // 路试允许“未进行”：里程 0 + 未路试原因即为如实记录，不能强制勾选。
      if (key !== 'roadTest' && !checks[key]) throw badRequest(`请确认「${label}」`);
    }
  }
  const rawDistance = payload.roadTestDistanceKm;
  const distance = Number(rawDistance);
  if (rawDistance === '' || rawDistance === null || rawDistance === undefined
    || !Number.isFinite(distance) || distance < 0 || distance > 1000) {
    throw badRequest('路试里程应为 0–1000 公里；未路试请填 0 并说明原因');
  }
  if (!String(payload.roadTestResult || '').trim()) {
    throw badRequest('请填写真实路试结论；未路试时请说明原因');
  }
  const roadTestChecked = definitions.mode === 'projects'
    ? !!(payload.checks && payload.checks.roadTest === true)
    : !!checks.roadTest;
  if (distance > 0 && !roadTestChecked) {
    throw badRequest('有路试里程时请确认路试；未路试请将里程填 0');
  }
  if (distance === 0 && roadTestChecked) {
    throw badRequest('里程为 0 公里不能勾选路试，请按实际情况取消勾选并填写未路试原因');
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
  workNeedsActionBasis,
  ACTION_BASIS_LABELS,
  PROJECT_VERIFY_LABELS,
  normalizeProjectVerifications,
  assertProjectVerifications,
  normalizeFinalChecks,
  completionCheckDefinitions,
  assertCompletionPayload,
  completionDeclared,
  assertCompletionReady,
  confirmedRepairLines,
  linePartInfo,
  normalizeOldPartPhotoIds,
  suggestWorkActionBasis,
  photosForWork,
  workMissingEvidence,
  assertAllWorkEvidence,
  normalizeQualityChecks,
  assertQualityEvidence,
  derivedOldParts,
  parseFinalMileage
};
