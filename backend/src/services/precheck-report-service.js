const crypto = require('crypto');

const ACTION_LABELS = { replace: '更换', repair: '维修', adjust: '调整', tighten: '紧固', clean: '清洁', refill: '补充' };
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { HANDLING_META, HANDLING_ORDER, scopeLabel, scopeOptions, isValidScope } = require('../../../constants/precheck-report');
const { adviceHashOf, isItemLockedByQuoteReport, buildOwnerAdviceDraft } = require('../domain/precheck-advice');
const { standardBasisOf } = require('../../../constants/detection-standards');
const teardownDomain = require('../domain/teardown');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const storage = require('./storage-service');
const { committedPhotos } = require('../domain/photo-pending');

function itemPhotos(order, item) {
  return committedPhotos(order.photos).filter((photo) => {
    return photo.inspectionItemId === item.id
      || (item.photoId && photo.id === item.photoId);
  }).filter((photo) => !!photo.url);
}

function photoView(photo, storeId, signed = true) {
  return {
    id: photo.id,
    url: signed ? storage.displayUrl(photo.url, storeId) : '',
    ...(signed ? {} : { stableKey: photo.url }),
    caption: photo.caption && photo.caption !== '待配文' ? photo.caption : '',
    bodyPart: photo.bodyPart || ''
  };
}

// 车主报告诊断段：分层客观呈现「症状归纳 → 排查方向 → 修复参考」，不带内部 prompt 指令与报价金额。
const OWNER_DIAGNOSIS_ACTION_LABELS = {
  road_test: '路试确认',
  instrument: '仪器检测（不拆件）',
  disassembly: '拆检确认（需您授权）',
  repair: '维修处理方向',
  recheck: '补充工况复测'
};

function ownerDiagnosisView(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const directions = (Array.isArray(raw.directions) ? raw.directions : [])
    .map((item) => {
      if (!item || typeof item !== 'object' || !String(item.title || '').trim()) return null;
      return {
        title: String(item.title || '').trim().slice(0, 60),
        rationale: String(item.rationale || '').trim().slice(0, 300),
        actionText: String(item.actionText || '').trim().slice(0, 300),
        actionLabel: OWNER_DIAGNOSIS_ACTION_LABELS[item.action] || '进一步检查'
      };
    })
    .filter(Boolean)
    .slice(0, 5);
  const symptomSummary = String(raw.symptomSummary || '').trim().slice(0, 200);
  const repairAdvice = String(raw.repairAdvice || '').trim().slice(0, 300);
  if (!symptomSummary && !directions.length && !repairAdvice) return null;
  return {
    symptomSummary,
    directions,
    repairAdvice,
    notice: '以上是结合目前已知症状与检查发现整理的初步排查方向，供您了解诊断思路，不代表最终故障结论；是否需要处理及具体费用，以门店另行出具并由您确认的报价单为准。'
  };
}

async function loadOwnerDiagnosis(order, db) {
  if (!order || order.aiAssistEnabled === false) return null;
  const aiJudgment = db && db.aiJudgment;
  if (!aiJudgment || typeof aiJudgment.findMany !== 'function') return null;
  try {
    const rows = await aiJudgment.findMany({
      where: { orderId: order.id, stage: 'precheck', kind: 'plan_diagnosis' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 1
    });
    const row = (rows || [])[0];
    let payload = row && row.payload;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch (error) { payload = null; }
    }
    return ownerDiagnosisView(payload && payload.diagnosis);
  } catch (error) {
    // 诊断段读取失败不影响既有检查报告出具。
    return null;
  }
}

function itemView(order, item, options) {
  const meta = HANDLING_META[item.handling] || null;
  const photos = itemPhotos(order, item).map((photo) => photoView(photo, order.storeId, !options || options.signedPhotos !== false));
  // 判定依据：异常项按「品牌 + 部位 + 实测值」查本地标准规则表，命中才带出（不调模型、不联网）。
  const standardBasis = item.result === 'abnormal'
    ? standardBasisOf({
      brand: (order.vehicle && order.vehicle.brand) || order.vehicleBrand || '',
      name: item.name,
      bodyPart: item.bodyPart || photos.map((photo) => photo.bodyPart).find(Boolean) || '',
      checklistKey: item.checklistKey || '',
      note: item.note || '',
      value: item.measure || ''
    })
    : null;
  return {
    id: item.id,
    name: item.name,
    groupName: item.groupName || '其他发现',
    result: item.result || '',
    handling: item.handling || '',
    handlingLabel: meta ? meta.label : '',
    measure: item.measure || '',
    action: item.action || '',
    actionLabel: ACTION_LABELS[item.action] || '',
    handlingTone: meta ? meta.tone : 'neutral',
    handlingDescription: meta ? meta.desc : '',
    bodyPart: item.bodyPart || photos.map((photo) => photo.bodyPart).find(Boolean) || '',
    note: item.note || '',
    standardBasis,
    planSource: item.planSource || '',
    planRequired: !!item.planRequired,
    planMethod: item.planMethod || '',
    planGuide: item.planGuide || '',
    planReason: item.planReason || '',
    photos
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = canonical(value[key]);
      return result;
    }, {});
  }
  return value;
}

function isoDate(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

// 拆检部分单独成段：只列与当前有效报价或授权相关的拆检；孤儿候选部位不进车主报告。
function teardownSection(order) {
  const authorizations = (order.diagnosticAuthorizations || []).filter((item) => item.kind === 'disassembly');
  const items = teardownDomain.ownerRelevantTeardownItems(order);
  if (!items.length) return null;
  const views = items.map((item) => teardownDomain.itemView(item, authorizations, { signedPhotos: false }));
  const authorized = views.filter((view) => view.recordable);
  const findings = authorized
    .filter((view) => view.result === 'normal' || view.result === 'abnormal')
    .map((view) => ({
      id: view.id,
      part: view.part,
      reason: view.reason,
      inspectTarget: view.inspectTarget,
      result: view.result,
      resultLabel: view.resultLabel,
      finding: view.finding
    }));
  const unchecked = authorized
    .filter((view) => view.result === 'unchecked')
    .map((view) => ({
      id: view.id,
      part: view.part,
      name: view.part,
      // 未拆检原因记在 finding；与预检未检查项同一口径。
      reason: String(view.finding || '').trim() || '本次未拆检',
      inspectTarget: view.inspectTarget
    }));
  const pending = views
    .filter((view) => !view.recordable)
    .map((view) => ({
      id: view.id,
      part: view.part,
      reason: view.reason,
      inspectTarget: view.inspectTarget,
      statusLabel: view.authorizationStatus === 'pending' ? '待确认授权' : '报价中含拆检，待确认'
    }));
  const usedAuthorizations = authorizations
    .filter((authorization) => authorization.status === 'confirmed'
      && authorized.some((view) => view.authorizationId === authorization.id))
    .map((authorization) => ({
      id: authorization.id,
      amount: Number(authorization.amountCents) || 0,
      feeTerms: authorization.feeTerms || '',
      risks: authorization.risks || '',
      confirmedAt: isoDate(authorization.confirmedAt),
      confirmChannel: authorization.confirmChannel || '',
      parts: authorized.filter((view) => view.authorizationId === authorization.id).map((view) => view.part)
    }));
  if (!findings.length && !unchecked.length && !pending.length) return null;
  return {
    authorizations: usedAuthorizations,
    findings,
    unchecked,
    pending,
    summary: {
      total: views.length,
      abnormal: findings.filter((item) => item.result === 'abnormal').length,
      normal: findings.filter((item) => item.result === 'normal').length,
      unchecked: unchecked.length,
      pending: pending.length
    },
    notice: '本段只记录本次报价或授权涉及的拆检：已获授权并实际拆检的部位如实列出所见情况；确认授权前不会拆检。'
  };
}

function buildSnapshot(order, reportMeta = {}, options = {}) {
  const allItems = (order.inspectionItems || []).map((item) => itemView(order, item, options));
  const issues = allItems.filter((item) => item.result === 'abnormal');
  const groups = HANDLING_ORDER.map((key) => ({
    key,
    title: HANDLING_META[key].label,
    description: HANDLING_META[key].desc,
    tone: HANDLING_META[key].tone,
    items: issues.filter((item) => item.handling === key)
  })).filter((group) => group.items.length);
  const unclassified = issues.filter((item) => !HANDLING_META[item.handling]);
  if (unclassified.length) {
    groups.push({
      key: 'unclassified', title: '待门店核对', description: '这项记录还缺少处理结论，发布前必须补齐。',
      tone: 'warning', items: unclassified
    });
  }
  // 报告只列实际未检查的项目：未选与已确认未检都算未检查；不适用是门店已确认的结论，不再列出。
  const savedUnchecked = allItems
    .filter((item) => !item.result || item.result === 'unchecked')
    .map((item) => ({
      id: item.id,
      name: item.name,
      groupName: item.groupName,
      result: item.result || 'unchecked',
      resultLabel: '本次未检查',
      reason: item.note || ''
    }));
  const unchecked = savedUnchecked;
  const normalItems = allItems
    .filter((item) => item.result === 'normal' || item.result === 'na')
    .map((item) => ({ ...item, resultLabel: item.result === 'normal' ? '正常' : '不适用' }));
  const total = allItems.length;
  const checked = allItems.filter((item) => ['normal', 'abnormal', 'na'].includes(item.result)).length;
  const teardown = teardownSection(order);
  return {
    schemaVersion: 1,
    reportId: reportMeta.id || '',
    version: reportMeta.version || 0,
    publishedAt: isoDate(reportMeta.publishedAt),
    scope: reportMeta.scope || 'precheck',
    scopeLabel: scopeLabel(reportMeta.scope || 'precheck'),
    store: {
      name: order.store?.name || '',
      phone: order.store?.phone || ''
    },
    vehicle: {
      plate: order.plateNumber || '',
      brand: order.vehicle?.brand || '',
      model: order.vehicle?.model || '',
      mileage: Number(order.intakeMileage) || 0
    },
    demand: order.ownerRequest || '',
    diagnosis: options.ownerDiagnosis || null,
    inspectedAt: isoDate(order.precheckCompletedAt || order.updatedAt || order.createdAt),
    precheckMode: order.precheckMode || 'quick',
    summary: {
      total,
      checked,
      abnormal: issues.length,
      now: issues.filter((item) => item.handling === 'now').length,
      suggest: issues.filter((item) => item.handling === 'suggest').length,
      observe: issues.filter((item) => item.handling === 'observe').length,
      normal: normalItems.filter((item) => item.result === 'normal').length,
      inspected: issues.length + normalItems.filter((item) => item.result === 'normal').length,
      notApplicable: normalItems.filter((item) => item.result === 'na').length,
      unchecked: unchecked.length
    },
    groups,
    normalItems,
    unchecked,
    teardown,
    notice: '本报告记录本次到店检查所能看到的情况，不代表车辆以后不会发生故障，也不替代必要的拆检和进一步诊断。是否维修及具体费用，以门店另行出具并由您确认的报价单为准。'
  };
}

// 默认报告范围：首份为预检；增项上下文为增项；主报价且已有车主确认的深度诊断/拆检授权时为深度诊断。
// 其余情况（包括只有主报价但无确认授权）仍默认预检。仅作发布前默认建议，店员可覆盖；
// 不同范围的报告并列有效、互不替换。
function deriveScope(order) {
  const reports = order.precheckReports || [];
  if (!reports.length) return 'precheck';
  const quotes = order.quotes || [];
  if (quotes.some((q) => q.kind === 'supplement')) return 'supplement';
  const hasMainQuote = quotes.some((q) => (q.kind || 'main') === 'main');
  const hasConfirmedDiagnosis = (order.diagnosticAuthorizations || []).some((a) => a.status === 'confirmed');
  if (hasMainQuote && hasConfirmedDiagnosis) return 'diagnosis';
  return 'precheck';
}

// 报告是否已被某份已发出的报价钉住：钉住后范围不可再改，避免已发给车主的报告被静默改写。
function isReportPinnedByQuote(order, reportId) {
  return (order.quotes || []).some(
    (q) => q.precheckReportId === reportId && ['sent', 'confirmed', 'paid'].includes(q.status)
  );
}

async function preview(orderId, storeId, deps = {}) {
  const load = deps.loadOrder || loadOrder;
  const order = await load(orderId, storeId);
  const latest = (order.precheckReports || [])[0] || null;
  // 已有报告时优先沿用其范围，避免预览徽标与最新已发布报告/重发选择不一致。
  const defaultScope = (latest && latest.scope) || deriveScope(order);
  const snapshot = buildSnapshot(order, { scope: defaultScope }, { ownerDiagnosis: await loadOwnerDiagnosis(order, deps.prisma || prisma) });
  // 现象说明已含处理建议，发布只校验异常项是否选了处理结论。
  const missingHandling = (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal' && !HANDLING_META[item.handling])
    .map((item) => ({
      id: item.id,
      name: item.name,
      reason: '请先选择处理结论'
    }));
  return {
    orderId,
    canPublish: missingHandling.length === 0,
    missingHandling,
    defaultScope,
    scopeLabel: scopeLabel(defaultScope),
    scopeChoices: scopeOptions(),
    latest: latest
      ? { id: latest.id, version: latest.version, scope: latest.scope, scopeLabel: scopeLabel(latest.scope), publishedAt: latest.publishedAt }
      : null,
    report: presentSnapshot(snapshot, order)
  };
}

function assertCanPublish(order) {
  if (!order.precheckCompletedAt) throw conflict('请先完成预检，再生成检查报告');
  const missing = (order.inspectionItems || [])
    .filter((item) => item.result === 'abnormal')
    .filter((item) => !HANDLING_META[item.handling]);
  if (missing.length) {
    const names = missing.slice(0, 3).map((item) => item.name).join('、');
    throw badRequest(`请先补齐异常项的处理结论：${names}${missing.length > 3 ? ` 等 ${missing.length} 项` : ''}`, 'PRECHECK_HANDLING_REQUIRED');
  }
}

async function publish(orderId, auth, scope, deps = {}) {
  const db = deps.prisma || prisma;
  const load = deps.loadOrder || loadOrder;
  const audit = deps.recordAudit || recordAudit;
  let reportId = '';
  let version = 0;
  let finalScope = 'precheck';
  await db.$transaction(async (tx) => {
    const order = await load(orderId, auth.storeId, tx, true);
    if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，不能重新发布检查报告');
    assertCanPublish(order);
    const requestedScope = scope || '';
    if (requestedScope && !isValidScope(requestedScope)) {
      throw badRequest('无效的报告范围', 'INVALID_REPORT_SCOPE');
    }
    const latest = (order.precheckReports || [])[0];
    finalScope = requestedScope || deriveScope(order);
    const ownerDiagnosis = await loadOwnerDiagnosis(order, tx);
    const currentSnapshot = buildSnapshot(order, { publishedAt: latest?.publishedAt, scope: finalScope }, { signedPhotos: false, ownerDiagnosis });
    if (latest) {
      const previousContent = JSON.parse(JSON.stringify(latest.snapshot || {}));
      const currentContent = JSON.parse(JSON.stringify(currentSnapshot));
      for (const content of [previousContent, currentContent]) {
        delete content.reportId;
        delete content.version;
        delete content.publishedAt;
        delete content.scope;
        delete content.scopeLabel;
      }
      if (JSON.stringify(canonical(previousContent)) === JSON.stringify(canonical(currentContent))) {
        // 内容未变：复用最新报告；仅当店员显式改范围且该报告未被报价钉住时更新范围，不产生空版本。
        if (requestedScope && requestedScope !== latest.scope) {
          if (isReportPinnedByQuote(order, latest.id)) {
            throw conflict('该报告已随报价发给车主，范围不能修改；请基于当前检查结果形成新的检查报告');
          }
          const nextSnapshot = JSON.parse(JSON.stringify(latest.snapshot || {}));
          nextSnapshot.scope = requestedScope;
          nextSnapshot.scopeLabel = scopeLabel(requestedScope);
          await tx.precheckReport.update({
            where: { id: latest.id },
            data: { scope: requestedScope, snapshot: nextSnapshot }
          });
          finalScope = requestedScope;
        } else {
          finalScope = latest.scope || 'precheck';
        }
        reportId = latest.id;
        version = latest.version;
        return;
      }
    }
    version = (latest?.version || 0) + 1;
    reportId = `pr_${crypto.randomUUID()}`;
    const publishedAt = new Date();
    const snapshot = buildSnapshot(order, { id: reportId, version, publishedAt, scope: finalScope }, { signedPhotos: false, ownerDiagnosis });
    await tx.precheckReport.create({
      data: {
        id: reportId,
        orderId,
        storeId: auth.storeId,
        version,
        scope: finalScope,
        snapshot,
        summary: snapshot.summary,
        publishedById: auth.employeeId || '',
        publishedByName: auth.name || auth.actorName || ''
      }
    });
    await audit(tx, {
      auth,
      orderId,
      action: 'precheck.report_published',
      text: `车主${scopeLabel(finalScope)}已发布：异常 ${snapshot.summary.abnormal} 项（必须做 ${snapshot.summary.now}、可等等 ${snapshot.summary.suggest}、先观察 ${snapshot.summary.observe}）`
    });
  });
  const order = deps.reloadOrder ? await deps.reloadOrder(orderId, auth.storeId) : await loadOrder(orderId, auth.storeId);
  const report = (order.precheckReports || []).find((item) => item.id === reportId);
  return {
    id: reportId,
    version,
    scope: finalScope,
    scopeLabel: scopeLabel(finalScope),
    report: report ? presentSnapshot(report.snapshot, order) : buildSnapshot(order, { scope: finalScope })
  };
}

async function saveAdvice(orderId, itemId, body, auth) {
  const advice = String(body.ownerAdvice || '').trim();
  if (!advice) throw badRequest('请填写建议和理由');
  if (advice.length > 300) throw badRequest('建议和理由请控制在 300 字以内');
  const status = 'confirmed';
  const updated = await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    const item = order.inspectionItems.find((entry) => entry.id === itemId);
    if (!item) throw notFound('检查项不存在');
    if (item.result !== 'abnormal') throw badRequest('只有异常项需要填写车主理由');
    if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，检查理由不能修改');
    if (isItemLockedByQuoteReport(order, item)) {
      throw conflict('该理由已随检查报告发给车主，不能改写；新发现请追加检查项并形成新的检查报告');
    }
    const hash = adviceHashOf(item);
    return tx.inspectionItem.update({
      where: { id: item.id },
      data: {
        ownerAdvice: advice,
        ownerAdviceStatus: status,
        ownerAdviceSource: body.source === 'manual' ? 'manual' : (item.ownerAdviceSource || 'draft'),
        ownerAdviceHash: hash,
        ownerAdviceConfirmedAt: status === 'confirmed' ? new Date() : null
      }
    });
  });
  return {
    id: updated.id,
    ownerAdvice: updated.ownerAdvice,
    ownerAdviceStatus: updated.ownerAdviceStatus,
    ownerAdviceNeedsReview: false,
    ownerAdviceHash: updated.ownerAdviceHash
  };
}

async function draftAdvice(orderId, itemId, auth) {
  const order = await loadOrder(orderId, auth.storeId);
  if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，检查理由不能修改');
  const item = order.inspectionItems.find((entry) => entry.id === itemId);
  if (!item) throw notFound('检查项不存在');
  if (isItemLockedByQuoteReport(order, item)) {
    throw conflict('该理由已随检查报告发给车主，不能改写；新发现请追加检查项并形成新的检查报告');
  }
  if (item.ownerAdvice && item.ownerAdviceStatus === 'confirmed') {
    return { ownerAdvice: item.ownerAdvice, preserved: true };
  }
  const draft = item.ownerAdvice || buildOwnerAdviceDraft(item, { brand: (order.vehicle && order.vehicle.brand) || '' });
  if (!item.ownerAdvice) {
    await prisma.inspectionItem.update({
      where: { id: item.id },
      data: {
        ownerAdvice: draft,
        ownerAdviceStatus: 'draft',
        ownerAdviceSource: 'rule',
        ownerAdviceHash: adviceHashOf(item),
        ownerAdviceConfirmedAt: null
      }
    });
  }
  return { ownerAdvice: draft, preserved: false };
}

function normalItemViews(order) {
  return ((order && order.inspectionItems) || [])
    .filter((item) => item.result === 'normal' || item.result === 'na')
    .map((item) => {
      const view = itemView(order, item);
      return { ...view, resultLabel: item.result === 'normal' ? '正常' : '不适用' };
    });
}

function presentSnapshot(rawSnapshot, order) {
  const snapshot = JSON.parse(JSON.stringify(rawSnapshot || {}));
  const unchecked = (snapshot.unchecked || []).filter((entry) => !entry.result || entry.result === 'unchecked');
  snapshot.unchecked = unchecked;
  // 已发布快照若未固化正常检查明细，读取时用当前已检正常项补齐（含签名照片），让车主能查到具体查了哪几项。
  const storedNormal = Array.isArray(snapshot.normalItems) && snapshot.normalItems.length
    ? snapshot.normalItems
    : (Array.isArray(snapshot.normal) && snapshot.normal.length ? snapshot.normal : normalItemViews(order));
  snapshot.normalItems = storedNormal.map((item) => ({
    ...item,
    result: item.result || 'normal',
    resultLabel: item.result === 'na' ? '不适用' : (item.resultLabel || '正常')
  }));
  delete snapshot.normal;
  if (snapshot.summary) {
    snapshot.summary.normal = snapshot.normalItems.filter((item) => item.result === 'normal').length;
    snapshot.summary.unchecked = unchecked.length;
    // 兼容未固化 inspected 的历史快照：已检查只算正常+异常，不把不适用算成已检查。
    snapshot.summary.inspected = snapshot.summary.normal + (Number(snapshot.summary.abnormal) || 0);
    snapshot.summary.notApplicable = snapshot.normalItems.filter((item) => item.result === 'na').length;
  }
  // 拆检段按当前有效报价与授权实时过滤：历史快照中的孤儿未授权部位不再对车主展示。
  snapshot.teardown = teardownSection(order);
  const photoById = new Map(committedPhotos(order.photos).map((photo) => [photo.id, photo]));
  (snapshot.groups || []).forEach((group) => group.items.forEach((item) => {
    // 旧快照未固化判定依据时，读取时用当前快照里的车型信息补算，只读不改存储。
    if (item.result === 'abnormal' && !item.standardBasis) {
      item.standardBasis = standardBasisOf({
        brand: (snapshot.vehicle && snapshot.vehicle.brand) || '',
        name: item.name,
        bodyPart: item.bodyPart || '',
        checklistKey: item.checklistKey || '',
        note: item.note || ''
      });
    }
    item.photos = (item.photos || []).map((evidence) => {
      // 新快照固化 storageKey；旧快照没有该字段时回退到当前照片，仅用于历史兼容。
      const current = photoById.get(evidence.id);
      const stableKey = evidence.stableKey || (current && current.url) || '';
      const url = stableKey ? storage.displayUrl(stableKey, order.storeId) : '';
      const { stableKey: ignoredKey, ...publicEvidence } = evidence;
      return { ...publicEvidence, url };
    }).filter((photo) => photo.url);
  }));
  return snapshot;
}

async function getReportForOwner(order, reportId = '') {
  const reports = order.precheckReports || [];
  const report = reportId
    ? reports.find((item) => item.id === reportId)
    : reports[0];
  if (!report) return null;
  const snapshot = presentSnapshot(report.snapshot, order);
  // 车主可见输出不把内部 version 作为报告身份；schemaVersion 是快照结构版本，保留。
  delete snapshot.version;
  const scope = report.scope || 'precheck';
  return {
    ...snapshot,
    id: report.id,
    reportId: report.id,
    scope,
    scopeLabel: scopeLabel(scope),
    publishedAt: report.publishedAt
  };
}

module.exports = {
  preview,
  publish,
  saveAdvice,
  draftAdvice,
  getReportForOwner,
  buildSnapshot,
  presentSnapshot,
  ownerDiagnosisView,
  deriveScope,
  assertCanPublish
};
