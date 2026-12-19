// 质检 AI 预填：按项目类型与施工留证照片预填核验结果，同一核验方法的项目合并为一行。
// 预填只是草稿：可见、可否决、可留痕；核验结果仍由店员在提交质检时写入业务数据。
// 施工原图含车主与维修现场信息：只有显式启用内部专用视觉服务（workVision）才发送图片；
// 未启用时按项目类型与本单留证齐全度给出本地预填，照片不外发。
// 涉及安全部位或把握较低的预填必须店员逐项过目；AI 不下安全结论，不替店员做决定。
const prisma = require('../lib/prisma');
const config = require('../config');
const aiJudgments = require('./ai-judgment-service');
const workAi = require('./work-ai-service');
const storage = require('./storage-service');
const { loadOrder } = require('./order-service');
const {
  completionCheckDefinitions,
  confirmedRepairLines,
  linePartInfo,
  photosForWork,
  workMissingEvidence,
  storedSharedFinishPhoto
} = require('../domain/evidence');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { groupProjectCheckDefinitions } = require('../../../constants/completion-checks');
const {
  confidenceLabel,
  riskLabel,
  decisionStatusLabel,
  requiresIndividualReview,
  isOverridden,
  stageLabel
} = require('../../../constants/ai-judgment');
const {
  QUALITY_ASSIST_STAGE,
  PREFILL_KIND,
  RESULTS,
  REASON_MAX,
  NOTE_MAX,
  MAX_PHOTOS_PER_GROUP,
  VISION_BATCH_SIZE,
  isQualityAssistKind,
  resultLabel
} = require('../../../constants/quality-assist');

function client(options) {
  return (options && options.client) || prisma;
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isoDate(value) {
  return value ? new Date(value).toISOString() : '';
}

function assertAssistMutable(order) {
  if (order.deliveredAt || order.report || order.cancelledAt) {
    throw conflict('工单已结束，质检记录为只读');
  }
  if (!order.repairCompletedAt) throw conflict('施工完工后才能预填质检核验');
  if (order.qualityStatus === 'passed') throw conflict('质检已通过，不能再改核验结果');
  if (order.qualityStatus === 'rework') throw conflict('返工完成并重新提交质检后才能再次预填');
  if (order.settlement && order.settlement.status === 'settled') {
    throw conflict('工单已结清，不能修改质检结果');
  }
}

function canAssist(order) {
  try {
    assertAssistMutable(order);
    return true;
  } catch (error) {
    return false;
  }
}

// 与质检提交使用同一份项目定义，合并口径不在这里另起一套。
function projectGroups(order) {
  return groupProjectCheckDefinitions(completionCheckDefinitions(order).projects);
}

function savedWorkPhotos(order, work) {
  if (!work) return [];
  return photosForWork(order, work.id).filter((photo) => photo.url && photo.captionStatus !== 'rejected');
}

// 只放稳定事实：同一份事实被否决后不再重试；补齐留证或新增照片后输入变化，自然重新预填。
function groupFacts(order, group) {
  const lines = new Map(confirmedRepairLines(order).map(({ line }) => [line.id, line]));
  const works = order.repairWorks || [];
  return {
    methodKey: group.methodKey,
    projects: group.projects.map((project) => {
      const line = lines.get(project.quoteLineId) || null;
      const work = works.find((item) => item.quoteLineId === project.quoteLineId) || null;
      const photos = savedWorkPhotos(order, work);
      const missing = line
        ? workMissingEvidence(line, work, photos, {
          allowGeneratedNote: true,
          sharedFinishPhoto: work ? storedSharedFinishPhoto(order, work) : null
        })
        : ['项目不在已确认报价中'];
      const part = linePartInfo(line) || {};
      return {
        quoteLineId: project.quoteLineId,
        name: project.name,
        supplyType: part.supplyType === 'parts' ? 'parts' : 'service',
        completed: !!(work && work.completedAt),
        photoIds: photos.map((photo) => photo.id).sort(),
        missing
      };
    })
  };
}

function blockedProjects(facts) {
  return facts.projects.filter((project) => !project.completed || project.missing.length);
}

function photoCount(facts) {
  return facts.projects.reduce((total, project) => total + project.photoIds.length, 0);
}

function isSafetyGroup(group) {
  return (group.qualityDimensions || []).includes('safety');
}

// 本地预填：只看项目类型与留证是否齐全，不看车辆实际状态，更不下安全结论。
function localPrefill(group, facts) {
  const safety = isSafetyGroup(group);
  const blocked = blockedProjects(facts);
  if (blocked.length) {
    const first = blocked[0];
    const missing = first.missing.length ? first.missing.join('、') : '逐项完工确认';
    return {
      result: '',
      confidence: 'low',
      risk: safety ? 'safety' : '',
      reason: `「${first.name}」还缺${missing}，留证不齐，不预填核验结果；请补齐留证或实车复验后手工选择`
    };
  }
  const count = photoCount(facts);
  return {
    result: 'passed',
    confidence: 'medium',
    risk: safety ? 'safety' : '',
    reason: safety
      ? `依据项目类型「${group.methodLabel}」与本组施工留证齐全（${count} 张）预填为复验正常；涉及安全部位，AI 不下安全结论，必须由店员实车复验后逐项过目`
      : `依据项目类型「${group.methodLabel}」与本组施工留证齐全（${count} 张）预填为复验正常；预填不等于结论，请店员核对后确认`
  };
}

function visionPhotos(order, group) {
  const works = order.repairWorks || [];
  const seen = new Set();
  const photos = [];
  group.projects.forEach((project) => {
    const work = works.find((item) => item.quoteLineId === project.quoteLineId) || null;
    savedWorkPhotos(order, work).forEach((photo) => {
      if (seen.has(photo.id) || !storage.isManagedKey(photo.url)) return;
      seen.add(photo.id);
      photos.push({ id: photo.id, url: photo.url, key: storage.keyFromUrl(photo.url), name: project.name });
    });
  });
  return photos.slice(0, MAX_PHOTOS_PER_GROUP);
}

function buildVisionPrompt(group, photos) {
  return [
    '你是维修门店内部质检留证核对助手。逐张判断施工留证照片的画面是否清晰、能否看到对应项目的完工状态。',
    '只描述可见画面，不判断维修质量、故障原因或安全性能，不猜测看不清的品牌、数值和零件。',
    '画面模糊、过暗、主体太小、被遮挡或无法确认时 clear=false，并写一句具体的补拍建议。',
    '必须覆盖输入中的每一张图，photoId 原样返回。只输出 JSON：{"checks":[{"photoId":"原图ID","clear":true,"advice":"无需补拍时为空"}]}。',
    `本组核验方法：${group.methodLabel}；涉及项目：${group.projectNames}`,
    `本批图片：\n${photos.map((photo) => `- photoId=${photo.id}；项目=${photo.name}`).join('\n')}`
  ].join('\n');
}

function parseVisionChecks(content, photos) {
  const parsed = workAi.parseJson(content);
  const rows = parsed && Array.isArray(parsed.checks) ? parsed.checks : [];
  const byId = new Map(rows.map((row) => [String((row && row.photoId) || ''), row]));
  return photos.map((photo) => {
    const row = byId.get(photo.id);
    if (!row) return { id: photo.id, clear: null, advice: '本次未获得可靠画面判断，请人工核对' };
    return {
      id: photo.id,
      clear: row.clear === true ? true : (row.clear === false ? false : null),
      advice: cleanText(row.advice, 180)
    };
  });
}

// 只有显式启用内部专用视觉服务才发送施工照片；任何失败都退回本地预填，不阻塞核验。
async function refineWithVision(order, group, facts, options = {}) {
  const vision = options.visionConfig || config.workVision;
  if (!vision || !vision.enabled || !vision.baseUrl) return null;
  const photos = visionPhotos(order, group);
  if (!photos.length) return null;
  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const photo of photos) {
    try {
      const file = await reader(photo.key, { process: storage.AI_INPUT_PROCESS });
      if (file && file.buffer) loaded.push(Object.assign({}, photo, { buffer: file.buffer }));
    } catch (error) {
      // 读取失败的照片不参与画面核对，不阻塞其他照片。
    }
  }
  if (!loaded.length) return null;
  const checks = [];
  for (let index = 0; index < loaded.length; index += VISION_BATCH_SIZE) {
    const batch = loaded.slice(index, index + VISION_BATCH_SIZE);
    let content = '';
    try {
      content = await workAi.requestJson([
        { type: 'text', text: buildVisionPrompt(group, batch) },
        ...batch.map((photo) => ({
          type: 'image_url',
          image_url: {
            url: `data:${storage.contentTypeFor(photo.key)};base64,${photo.buffer.toString('base64')}`
          }
        }))
      ], { ...options, config: vision, requireApiKey: false });
    } catch (error) {
      return null;
    }
    checks.push(...parseVisionChecks(content, batch));
  }
  const safety = isSafetyGroup(group);
  const unclear = checks.filter((check) => check.clear !== true);
  if (unclear.length) {
    return {
      result: '',
      confidence: 'low',
      risk: safety ? 'safety' : '',
      reason: `内部视觉服务核对：本组有 ${unclear.length} 张留证照片看不清或无法确认（${unclear[0].advice || '请补拍清晰、主体完整的照片'}），不预填核验结果；请补拍或实车复验后手工选择`
    };
  }
  return {
    result: 'passed',
    confidence: 'medium',
    risk: safety ? 'safety' : '',
    reason: `内部视觉服务核对本组 ${checks.length} 张施工留证照片画面清晰、可见完工状态，预填为复验正常；`
      + (safety
        ? '涉及安全部位，AI 不下安全结论，必须由店员实车复验后逐项过目'
        : '预填不等于结论，请店员核对后确认')
  };
}

function prefillEntry(group, facts, prefill, model) {
  return {
    stage: QUALITY_ASSIST_STAGE,
    kind: PREFILL_KIND,
    targetKey: group.methodKey,
    input: facts,
    payload: {
      methodKey: group.methodKey,
      methodLabel: group.methodLabel,
      projectNames: group.projectNames,
      quoteLineIds: group.quoteLineIds,
      result: prefill.result,
      resultLabel: resultLabel(prefill.result),
      missing: blockedProjects(facts).map((project) => ({
        name: project.name,
        missing: project.missing
      }))
    },
    reason: cleanText(prefill.reason, REASON_MAX),
    confidence: prefill.confidence,
    risk: prefill.risk || '',
    model: model || ''
  };
}

function keyOf(row) {
  return `${row.stage}|${row.kind}|${row.targetKey || ''}|${row.inputHash || ''}`;
}

function entryKey(entry) {
  return `${entry.stage}|${entry.kind}|${entry.targetKey || ''}|${aiJudgments.inputHashOf(entry.input)}`;
}

function decisionFields(row) {
  return {
    judgmentId: row.id || '',
    status: row.status || 'pending',
    statusLabel: decisionStatusLabel(row),
    requiresIndividualReview: requiresIndividualReview(row),
    overridden: isOverridden(row),
    override: row.override || null,
    reason: row.reason || '',
    confidence: row.confidence || '',
    confidenceLabel: confidenceLabel(row.confidence),
    risk: row.risk || '',
    riskLabel: riskLabel(row.risk || ''),
    decidedByName: row.decidedByName || '',
    decidedAt: isoDate(row.decidedAt),
    decisionNote: row.decisionNote || '',
    createdAt: isoDate(row.createdAt)
  };
}

function prefillView(row) {
  const payload = row.payload || {};
  return Object.assign({
    methodKey: row.targetKey || payload.methodKey || '',
    result: payload.result || '',
    resultLabel: payload.resultLabel || resultLabel(payload.result),
    missing: Array.isArray(payload.missing) ? payload.missing : []
  }, decisionFields(row));
}

function buildView(order, rows, extra = {}) {
  const list = rows || [];
  const groups = projectGroups(order).map((group) => {
    const facts = groupFacts(order, group);
    const key = entryKey({ stage: QUALITY_ASSIST_STAGE, kind: PREFILL_KIND, targetKey: group.methodKey, input: facts });
    const row = list.find((item) => keyOf(item) === key);
    return {
      methodKey: group.methodKey,
      methodLabel: group.methodLabel,
      hint: group.hint,
      roadTest: group.roadTest,
      qualityDimensions: group.qualityDimensions,
      quoteLineIds: group.quoteLineIds,
      projectNames: group.projectNames,
      prefill: row ? prefillView(row) : null
    };
  });
  const prefilled = groups.filter((group) => group.prefill);
  return Object.assign({
    orderId: order.id,
    canAssist: canAssist(order),
    stage: QUALITY_ASSIST_STAGE,
    stageLabel: stageLabel(QUALITY_ASSIST_STAGE),
    groups,
    counts: {
      total: prefilled.length,
      pending: prefilled.filter((group) => group.prefill.status === 'pending').length,
      accepted: prefilled.filter((group) => group.prefill.status === 'accepted').length,
      rejected: prefilled.filter((group) => group.prefill.status === 'rejected').length,
      individual: prefilled.filter((group) => group.prefill.requiresIndividualReview).length
    }
  }, extra);
}

async function loadRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, kind: PREFILL_KIND },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 只读查看：按已保存的单据状态给出预填与处理记录，不写任何判断。
async function getAssist(orderId, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  return buildView(order, await loadRows(db, orderId), {});
}

// 预填核验结果：同一份事实已有判断就不再重试；只有显式重新预填才重跑仍在待确认的判断。
async function draftAssist(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const force = !!(payload && payload.force);
  const rows = await loadRows(db, orderId);
  const vision = options.visionConfig || config.workVision;
  const visionEnabled = !!(vision && vision.enabled && vision.baseUrl);
  const entries = [];
  let visionUsed = false;
  for (const group of projectGroups(order)) {
    const facts = groupFacts(order, group);
    const key = entryKey({ stage: QUALITY_ASSIST_STAGE, kind: PREFILL_KIND, targetKey: group.methodKey, input: facts });
    const existing = rows.find((row) => keyOf(row) === key);
    if (existing && !(force && existing.status === 'pending')) continue;
    let prefill = localPrefill(group, facts);
    let model = '';
    if (visionEnabled) {
      const refined = await refineWithVision(order, group, facts, options);
      if (refined) {
        prefill = refined;
        visionUsed = true;
        model = vision.model || '';
      }
    }
    entries.push(prefillEntry(group, facts, prefill, model));
  }
  let skipped = 0;
  if (entries.length) {
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    skipped = saved.skipped.length;
  }
  return buildView(order, await loadRows(db, orderId), {
    drafted: entries.length,
    skipped,
    visionUsed
  });
}

function buildOverride(source) {
  const result = cleanText(source.result, 20);
  if (!RESULTS.includes(result)) throw badRequest('改判时请选择复验结果');
  const note = cleanText(source.overrideNote, NOTE_MAX);
  if (result !== 'passed' && !note) {
    throw badRequest('改判为异常或未执行时必须写明实际情况和后续处理');
  }
  return { result, resultLabel: resultLabel(result), note, label: resultLabel(result) };
}

// 确认、否决、改判：只改判断状态并留痕；核验结果仍由质检提交写入业务数据。
async function decideAssist(orderId, judgmentId, payload, auth, options = {}) {
  const db = client(options);
  const order = options.order || await loadOrder(orderId, auth.storeId, db);
  assertAssistMutable(order);
  const row = await db.aiJudgment.findFirst({ where: { id: judgmentId, orderId } });
  if (!row) throw notFound('AI 判断不存在或不属于本维修单');
  if (!isQualityAssistKind(row.kind)) throw badRequest('这条判断不属于质检预填');
  const source = payload || {};
  const action = cleanText(source.action, 20);
  if (!['accept', 'reject', 'override'].includes(action)) throw badRequest('请选择确认、否决或改判');
  const override = action === 'override' ? buildOverride(source) : null;
  const judgment = await aiJudgments.decideJudgment(orderId, judgmentId, {
    action: action === 'accept' ? 'accept' : 'reject',
    note: cleanText(source.note, NOTE_MAX),
    override
  }, auth, options);
  return {
    judgment,
    assist: buildView(order, await loadRows(db, orderId), {})
  };
}

module.exports = {
  assertAssistMutable,
  canAssist,
  projectGroups,
  groupFacts,
  localPrefill,
  visionPhotos,
  buildVisionPrompt,
  parseVisionChecks,
  buildView,
  getAssist,
  draftAssist,
  decideAssist
};
