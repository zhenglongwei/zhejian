const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { assertQuoteLines, assertOrderNotDelivered } = require('../domain/rules');
const { toOrderView } = require('../domain/view');
const { confirmedMainQuote, isPrecheckCompleted } = require('../domain/workflow');
const teardownDomain = require('../domain/teardown');
const basisRules = require('../domain/teardown-basis');
const { assertSoftBasisGate } = require('./soft-basis-gate');
const { precheckGaps } = require('../domain/precheck');
const { committedPhotos } = require('../domain/photo-pending');
const { missingIntakeEvidencePhotos } = require('../../../constants/vehicle-precheck');
const { loadOrder } = require('./order-service');
const teardownService = require('./teardown-service');
const { recordAudit } = require('./audit-service');
const storeKnowledge = require('./store-knowledge-service');
const storage = require('./storage-service');
const { DECISIONS } = require('../domain/owner-decisions');
const { findAuthorization, quoteInspectionAuthorization, authorizationScopeSnapshot, authorizationScopeHash } = require('../domain/diagnostic-authorization');
const { pickReportForQuote } = require('../../../utils/quote-report');
const { lineAmountCents } = require('../../../utils/quote-line');
const { uncheckedItemsFor } = require('../../../constants/precheck-checklist');
const { PART_TIER_VALUES, PART_BASIS_VALUES } = require('../../../constants/part-types');
const {
  uncheckedItemsOfQuote,
  uncheckedProgressOf,
  followUpQuoteOf
} = require('../domain/unchecked-follow-up');

function quotesOfKind(order, kind) {
  return order.quotes
    .filter((quote) => (quote.kind || 'main') === kind)
    .sort((a, b) => b.version - a.version);
}

function currentOfKind(order, kind) {
  return quotesOfKind(order, kind).find((quote) => quote.status !== 'void') || null;
}

// 默认配对规则见 utils/quote-report：已钉住报告优先；主报价 diagnosis→precheck；
// 增项 supplement→主报价已钉报告→主范围。不同范围报告并列有效。

async function pinReportToQuote(orderId, quoteId, reportId) {
  if (!reportId) return null;
  return prisma.repairQuote.update({
    where: { id: quoteId },
    data: { precheckReportId: reportId }
  });
}

// 生成报价车主链接前的配对校验：必须有已发布报告；解析目标报价；缺省按范围选报告，
// 显式 reportId 必须属于本工单。返回 { quote, reportId }，供路由钉住报价。
function resolveQuoteReportPairing(order, { quoteId = '', reportId = '' } = {}) {
  const reports = order.precheckReports || [];
  if (!reports.length) {
    throw badRequest('请先发布车辆检查报告，再将报价发给车主', 'REPORT_REQUIRED_FOR_QUOTE');
  }
  const quote = quoteId
    ? order.quotes.find((item) => item.id === quoteId && ['sent', 'confirmed'].includes(item.status))
    : order.quotes.find((item) => item.status === 'sent');
  if (!quote) throw badRequest('当前没有可分享的报价');
  const requested = String(reportId || '');
  let targetReportId = requested;
  if (requested) {
    if (!reports.some((r) => r.id === requested)) {
      throw badRequest('请选择本单已发布的检查报告');
    }
  } else {
    targetReportId = pickReportForQuote(quote, order);
  }
  return { quote, reportId: targetReportId };
}

// 报价发出那一刻的未检查项清单：固化进本版报价，之后预检补录也不会改变车主已看到的版本。
function uncheckedSnapshotOf(order) {
  return uncheckedItemsFor({
    inspectionItems: order.inspectionItems || [],
    precheckMode: order.precheckMode,
    precheckSchemaVersion: order.precheckSchemaVersion,
    liftDone: order.liftDone
  }).map((item) => ({
    name: item.name,
    groupName: item.groupName || '',
    reason: item.reason || '本次未检查'
  }));
}

// v2 主报价接车必留证：即使店员选「仍然报价」跳过技术检测，也必须拍齐仪表双照（只认照片，不卡油量文字）。
function assertMainQuoteIntakeEvidence(order) {
  const missing = missingIntakeEvidencePhotos(committedPhotos(order.photos));
  if (missing.length) {
    throw badRequest(`请先拍齐并保存${missing.map((entry) => entry.label).join('和')}再发报价（即使选择仍然报价也不能缺）`, 'INTAKE_EVIDENCE_REQUIRED');
  }
}

// 车主对未检查项要求补检后，门店安排补检：只记录安排人与说明，不写「已完成」。
// 补检进度由预检页真实补录的结论实时计算，车主报价页看到的也是同一份进度。
async function planUncheckedFollowUp(orderId, payload, auth) {
  const note = String((payload && payload.note) || '').trim().slice(0, 200);
  const requestedQuoteId = String((payload && payload.quoteId) || '');
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束，不能再安排补检');
    const quote = requestedQuoteId
      ? (order.quotes || []).find((item) => item.id === requestedQuoteId)
      : followUpQuoteOf(order);
    if (!quote) throw badRequest('本单还没有可补检的报价');
    if (!['sent', 'confirmed'].includes(quote.status)) throw conflict('当前报价不在可补检状态');
    const ack = quote.uncheckedAck && typeof quote.uncheckedAck === 'object' ? quote.uncheckedAck : null;
    if (!ack || ack.status !== 'requested') throw conflict('车主还没有要求补检；可直接到预检页补录结论');
    const items = uncheckedItemsOfQuote(quote, order);
    if (!items.length) throw conflict('本次没有未检查项目，无需安排补检');
    const pending = uncheckedProgressOf(items, order.inspectionItems).items
      .filter((item) => item.status !== 'done');
    if (!pending.length) throw conflict('这份清单的项目都已补检，无需再安排');

    await tx.repairOrder.update({
      where: { id: order.id },
      data: {
        uncheckedFollowUp: {
          status: 'planned',
          quoteId: quote.id,
          note,
          byName: auth.actorName || '',
          at: new Date().toISOString()
        }
      }
    });

    await recordAudit(tx, {
      auth,
      orderId: order.id,
      action: 'unchecked.follow_up_planned',
      text: `门店安排补检本次未检查的 ${pending.length} 项：${pending.map((item) => item.name).join('、')}${note ? `；说明：${note}` : ''}`
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

function validateFeeSplits(lines) {
  for (const line of lines || []) {
    if ((line.kind || 'repair') !== 'repair') continue;
    const fields = [line.partsFee, line.laborFee, line.otherFee];
    if (!fields.some((value) => value !== undefined && value !== null)) continue;
    const partsFee = line.partsFee ?? 0;
    const laborFee = line.laborFee ?? 0;
    const otherFee = line.otherFee ?? 0;
    const lineTotal = lineAmountCents(line.qty, line.price);
    if (partsFee + laborFee + otherFee !== lineTotal) {
      throw badRequest(`「${line.name.trim()}」的配件、工时和其他费用合计必须等于项目金额 ${(lineTotal / 100).toFixed(2)} 元`);
    }
    if (line.partSource === 'customer' && partsFee > 0) {
      throw badRequest(`「${line.name.trim()}」为车主自带件，配件 / 材料费不能大于 0`);
    }
  }
}

function nextVersion(order, kind) {
  return quotesOfKind(order, kind).reduce((max, quote) => Math.max(max, quote.version || 0), 0) + 1;
}

// 施工页新建项目附带的现场照片还在待报价阶段：发报价时落成已确认照片，供报价行依据引用。
function normalizePendingQuotePhotos(order, input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) return new Map();
  if (list.length > 20) throw badRequest('一次最多关联 20 张待报价照片');
  const byClient = new Map();
  list.forEach((entry) => {
    const clientId = String((entry && entry.clientId) || '').trim();
    if (!clientId) throw badRequest('待报价照片标识缺失，请返回施工页重试');
    if (byClient.has(clientId)) throw badRequest('待报价照片重复，请刷新后重试');
    const url = String((entry && entry.url) || '');
    if (!storage.isManagedKey(url)) throw badRequest('待报价照片尚未上传成功，请返回施工页重试');
    const caption = String((entry && entry.caption) || '').trim().slice(0, 500);
    if (!caption || caption === '待配文') throw badRequest('待报价照片缺少说明，请返回施工页填写');
    storage.signDownloadUrl(storage.keyFromUrl(url), order.storeId);
    byClient.set(clientId, { clientId, url, caption });
  });
  return byClient;
}

async function materializePendingQuotePhotos(tx, order, lines, pendingByClient) {
  const referenced = new Set();
  (lines || []).forEach((line) => {
    const photoId = line.evidence && line.evidence.photoId;
    if (photoId && pendingByClient.has(photoId)) referenced.add(photoId);
  });
  if (!referenced.size) return { lines, photos: order.photos || [] };
  const created = new Map();
  let sortOrder = Math.max(-1, ...(order.photos || []).map((item) => item.sortOrder || 0));
  for (const clientId of referenced) {
    const input = pendingByClient.get(clientId);
    sortOrder += 1;
    const data = {
      id: `p_${crypto.randomUUID()}`,
      orderId: order.id,
      url: input.url,
      caption: input.caption,
      captionSource: 'manual',
      captionStatus: 'confirmed',
      stage: 'repair',
      evidenceKind: '',
      bodyPart: '',
      sortOrder
    };
    const photo = await tx.photo.create({ data });
    created.set(clientId, photo || data);
  }
  const nextLines = (lines || []).map((line) => {
    const photoId = line.evidence && line.evidence.photoId;
    const createdPhoto = photoId ? created.get(photoId) : null;
    if (!createdPhoto) return line;
    return Object.assign({}, line, {
      evidence: Object.assign({}, line.evidence, { photoId: createdPhoto.id })
    });
  });
  return { lines: nextLines, photos: (order.photos || []).concat([...created.values()]) };
}

// 预检未完成仍要报价时的留痕标记：写清「预检未完成强行报价」与当时缺哪些项。
function forcedWithoutPrecheckMark(order) {
  const gaps = precheckGaps(order);
  const detail = gaps.map((gap) => gap.text).join('；');
  return `预检未完成强行报价${detail ? `；当时缺：${detail}` : ''}`;
}

function resolveInspectionAuthorization(order, lines, authorizationId) {
  const inspectionLine = (lines || []).find((line) => line.kind === 'inspection');
  if (!inspectionLine || !authorizationId) return null;
  const authorization = findAuthorization(order, authorizationId);
  if (!authorization) throw badRequest('深度诊断/拆检授权不存在或不属于本单');
  if (authorization.status !== 'confirmed') throw badRequest('事前告知尚未经车主确认，不能用于报价抵扣或仅诊断结算');
  if (authorization.amountCents !== inspectionLine.price) {
    throw badRequest('报价中的深度诊断/拆检费必须与事前授权金额一致；金额变化请重新取得确认');
  }
  if (authorization.feeTerms !== inspectionLine.feeTerms.trim()) {
    throw badRequest('诊断/拆检费条款必须与车主事前确认的内容一致；变更条款请重新授权');
  }
  return authorization;
}

const DEFAULT_SCOPE_RISKS = '拆检可能发现周边关联部位磨损或卡滞，需另行报价确认，不擅自施工';

async function saveAndIssue(orderId, payload, auth, options = {}) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    if (options.expectedDraftRevision !== undefined && tx.agentDraft && typeof tx.agentDraft.findUnique === 'function') {
      const draftRow = await tx.agentDraft.findUnique({ where: { orderId_node: { orderId, node: 'quote' } } });
      const currentRev = draftRow ? (Number(draftRow.revision) || Number(draftRow.payload && draftRow.payload.revision) || 0) : 0;
      if (currentRev !== Number(options.expectedDraftRevision)) {
        throw conflict('报价草稿已被其他修改更新，请刷新草稿后重新生成报价', 'DRAFT_REVISION_CONFLICT');
      }
    }
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束，不能继续报价');
    const kind = payload.kind === 'supplement' ? 'supplement' : 'main';
    const previous = currentOfKind(order, kind);

    // 主报价经车主确认后只能走增项；增项允许多次发版：
    // 已确认的增项原样保留（不会被作废，也不会被改写），新一版作为独立增项发出，
    // 结算只累计车主已同意的增项（见 domain/workflow.js settlementAmounts）。
    // 同一时刻仍只允许一个待确认增项：上一版还在待确认时会被作废重发（见下方 void 分支）。
    if (kind === 'main' && previous && previous.status === 'confirmed') {
      throw conflict('车主已确认的报价单不能修改；新增项目请重新发起报价');
    }
    if (kind === 'supplement' && !confirmedMainQuote(order)) {
      throw conflict('车主确认报价单后才能新增报价');
    }
    if (kind === 'supplement' && order.qualityStatus === 'passed') {
      throw conflict('竣工检验已通过；如确需新增项目，请由主管记录返工并重新开工后再发起增项');
    }
    // 二次报价随拆检结果一起发车主确认：已授权拆检没记全结果前不许发增项；记全后拆检报告已由系统自动生成，不再要求单独发布。
    if (kind === 'supplement') {
      const teardownAuthorizations = order.diagnosticAuthorizations || [];
      const authorized = teardownDomain.authorizedItems(order.teardownItems || [], teardownAuthorizations);
      const missing = teardownDomain.missingResultItems(order.teardownItems || [], teardownAuthorizations);
      if (authorized.length && missing.length) {
        throw conflict('拆检尚未完成：请先记录全部已授权部位的拆检结果；后续报价单会连同拆检结果一起发车主确认', 'TEARDOWN_RESULTS_REQUIRED');
      }
      if (authorized.length) await teardownService.ensureReportSnapshot(tx, order, auth, { auto: true });
    }
    // 预检未完成时默认拦住；店员本人选择「仍然报价」时放行，并把「预检未完成强行报价」与当时缺哪些项留在报价单和审计里。
    // v2 的接车油量/电量文字与仪表双照是必留证，强行报价不能绕过；增项报价不重复卡。
    if (kind === 'main' && Number(order.precheckSchemaVersion) === 2) {
      assertMainQuoteIntakeEvidence(order);
    }
    let forcedMark = '';
    if (!isPrecheckCompleted(order)) {
      if (!payload.forceWithoutPrecheck) throw conflict('请先完成预检，再进入报价');
      forcedMark = forcedWithoutPrecheckMark(order);
    }
    const pendingByClient = normalizePendingQuotePhotos(order, payload.pendingPhotos);
    const rawLines = Array.isArray(payload.lines) ? payload.lines : [];
    const materialized = await materializePendingQuotePhotos(tx, order, rawLines, pendingByClient);
    const lines = materialized.lines;
    assertQuoteLines(lines, materialized.photos, { kind });
    const currentReportId = pickReportForQuote({ kind }, order);

    const changeReason = kind === 'supplement' ? String(payload.changeReason || '').trim() : '';
    // 主报价的变更原因平时为空；强行报价时用它留下可查的标记，增项则接在店员填写的原因之后。
    const quoteChangeReason = forcedMark
      ? (changeReason ? `${changeReason}｜${forcedMark}` : forcedMark).slice(0, 500)
      : changeReason;

    const hasInspectionFee = lines.some((line) => line.kind === 'inspection');
    if (kind === 'supplement' && hasInspectionFee) {
      throw badRequest('新增报价不能包含「深度诊断/拆检费」；该费用须在施工前单独授权');
    }
    const authorization = hasInspectionFee
      ? resolveInspectionAuthorization(order, lines, payload.diagnosticAuthorizationId)
      : null;
    const inspectionLine = kind === 'main' ? lines.find((line) => line.kind === 'inspection') || null : null;
    const teardownItems = order.teardownItems || [];
    let scopeItems = [];
    if (inspectionLine && authorization) {
      scopeItems = teardownItems.filter((item) => item.authorizationId === authorization.id);
    } else if (inspectionLine) {
      const requestedIds = Array.isArray(inspectionLine.itemIds) ? inspectionLine.itemIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
      const seenIds = new Set();
      for (const itemId of requestedIds) {
        if (seenIds.has(itemId)) throw badRequest('拆检部位不能重复选择');
        seenIds.add(itemId);
        const item = teardownItems.find((entry) => entry.id === itemId);
        if (!item) throw badRequest('报价引用的拆检部位不存在，请重新核对拆检清单');
        if (item.authorizationId) throw badRequest(`「${item.part}」已有单独拆检授权，请直接关联该授权，不要重复发起授权`);
        scopeItems.push(item);
      }
    }
    const inspectionRisksForCreate = String((inspectionLine && inspectionLine.risks) || '').trim().slice(0, 500) || DEFAULT_SCOPE_RISKS;
    const manualScopePart = inspectionLine ? String(inspectionLine.scopePart || '').trim().slice(0, 60) : '';
    const scopeSnapshot = inspectionLine
      ? Object.assign(basisRules.buildScopeSnapshot(scopeItems, {
        amountCents: Number(inspectionLine.price || 0) * Number(inspectionLine.qty || 1),
        feeTerms: inspectionLine.feeTerms || '',
        risks: inspectionRisksForCreate,
        inspectionItems: order.inspectionItems || []
      }), manualScopePart && !scopeItems.length ? { scopePart: manualScopePart } : {})
      : null;
    const softWarnings = inspectionLine && !authorization
      ? basisRules.unconfirmedBasisWarnings(scopeItems, order.inspectionItems || [])
      : [];
    if (softWarnings.length) {
      const softDto = {
        scopeItemIds: scopeItems.map((item) => item.id).slice().sort(),
        amountCents: Number(inspectionLine.price || 0) * Number(inspectionLine.qty || 1),
        feeTerms: inspectionLine.feeTerms || '',
        risks: inspectionRisksForCreate,
        lines: lines.map((line) => ({ kind: line.kind || 'repair', name: line.name.trim(), qty: line.qty, price: line.price }))
      };
      await assertSoftBasisGate(tx, {
        orderId,
        storeId: auth.storeId,
        scope: 'quote_issue_scope',
        warnings: softWarnings,
        dto: softDto,
        semanticToken: options.semanticToken,
        semanticGrant: options.semanticGrant,
        secret: options.secret
      });
      for (const item of scopeItems) {
        await tx.teardownItem.update({
          where: { id: item.id },
          data: { basisConfirmedHash: basisRules.basisHash(basisRules.effectiveBasisOf(item)) }
        });
      }
    }

    if (previous && previous.status === 'sent') {
      await tx.repairQuote.update({ where: { id: previous.id }, data: { status: 'void' } });
      await recordAudit(tx, {
        auth,
        orderId,
        action: 'quote.voided',
        text: `报价单 v${previous.version} 已作废，重新编辑`
      });
    }

    const totalCents = lines.reduce((sum, line) => sum + lineAmountCents(line.qty, line.price), 0);
    validateFeeSplits(lines);
    const version = nextVersion(order, kind);
    const quoteId = `q_${crypto.randomUUID()}`;
    const issuedAt = new Date();
    await tx.repairQuote.create({
      data: {
        id: quoteId,
        orderId,
        kind,
        status: 'sent',
        totalCents,
        changeReason: quoteChangeReason,
        version,
        diagnosticAuthorizationId: authorization ? authorization.id : null,
        precheckReportId: currentReportId || null,
        uncheckedSnapshot: uncheckedSnapshotOf(order),
        issuedAt,
        lines: {
          create: lines.map((line, index) => ({
            id: `l_${crypto.randomUUID()}`,
            kind: line.kind || 'repair',
            name: line.name.trim(),
            qty: line.qty,
            // 检测费行不记录单位，普通维修行保留选填单位（升/桶/条/面/套/次等）。
            unit: line.kind === 'repair' ? String(line.unit || '').trim() : '',
            priceCents: line.price,
            feeTerms: line.kind === 'inspection' ? line.feeTerms.trim() : null,
            authorizationSnapshot: line.kind === 'inspection' && authorization ? {
              ...authorizationScopeSnapshot(authorization),
              scopeHash: authorizationScopeHash(authorization)
            } : null,
            proposedScopeSnapshot: line.kind === 'inspection' && kind === 'main' ? scopeSnapshot : null,
            includedInspectionParts: line.kind === 'repair' && Array.isArray(line.includedInspectionParts)
              ? line.includedInspectionParts : null,
            // 纯服务/工时行不落配件品牌型号和质保：前端切换时保留只是防误触，不能把残留配件信息带进报价和公开案例。
            supplyType: line.kind === 'repair' ? line.supplyType : 'service',
            partSource: line.kind === 'repair' && line.supplyType === 'parts' ? line.partSource : '',
            partBrand: line.kind === 'repair' && line.supplyType === 'parts' ? String(line.partBrand || '').trim() : '',
            partModel: line.kind === 'repair' && line.supplyType === 'parts' ? String(line.partModel || '').trim() : '',
            // 配件类型/选择依据只对含配件行保存；车主自带的类型固定为 customer，不猜门店偏好。
            partTier: line.kind === 'repair' && line.supplyType === 'parts'
              ? (line.partSource === 'customer' ? 'customer'
                : (PART_TIER_VALUES.includes(line.partTier) && line.partTier !== 'customer' ? line.partTier : ''))
              : '',
            partBasis: line.kind === 'repair' && line.supplyType === 'parts'
              && PART_BASIS_VALUES.includes(line.partBasis) ? line.partBasis : '',
            warranty: line.kind === 'repair' && line.supplyType === 'parts' ? String(line.warranty || '').trim() : '',
            partsFeeCents: line.kind === 'repair' && [line.partsFee, line.laborFee, line.otherFee].some((value) => value !== undefined && value !== null)
              ? (line.partsFee ?? 0) : null,
            laborFeeCents: line.kind === 'repair' && [line.partsFee, line.laborFee, line.otherFee].some((value) => value !== undefined && value !== null)
              ? (line.laborFee ?? 0) : null,
            otherFeeCents: line.kind === 'repair' && [line.partsFee, line.laborFee, line.otherFee].some((value) => value !== undefined && value !== null)
              ? (line.otherFee ?? 0) : null,
            feeSplitNote: line.kind === 'repair' ? line.feeSplitNote : '',
            evidencePhotoId: line.evidence && line.evidence.photoId ? line.evidence.photoId : null,
            evidenceNote: line.kind === 'inspection' && kind === 'main' && scopeSnapshot && scopeSnapshot.items.length
              ? basisRules.scopeEvidenceNote(scopeSnapshot)
              : (line.evidence && line.evidence.note ? line.evidence.note.trim() : null),
            sortOrder: index
          }))
        }
      }
    });

    await storeKnowledge.rememberParts(tx, lines, auth);
    await tx.repairOrder.update({ where: { id: orderId }, data: { intakeLocked: true } });
    await recordAudit(tx, {
      auth,
      orderId,
      action: kind === 'supplement' ? 'quote.supplement_issued' : 'quote.issued',
      text: `报价单 v${version} 已生成，等待发给车主确认${scopeItems.length ? `；拆检范围限定：${scopeItems.map((item) => item.part).join('、')}` : ''}`
    });
    if (forcedMark) {
      await recordAudit(tx, {
        auth,
        orderId,
        action: 'quote.forced_without_precheck',
        text: `${forcedMark}；报价单 v${version} 已生成，等待发给车主确认`
      });
    }
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

function normalizeDecisions(quote, decisions, { requireAll = true, optionalLineIds = [] } = {}) {
  if (decisions === undefined || decisions === null) return null;
  if (!Array.isArray(decisions)) throw badRequest('逐项确认结果不正确');
  const optional = new Set(optionalLineIds);
  const byLine = new Map();
  decisions.forEach((entry) => {
    const lineId = String(entry && entry.lineId || entry.id || '');
    const decision = String(entry && entry.decision || '');
    if (!lineId || !DECISIONS.includes(decision)) throw badRequest('请为每个项目选择同意、暂缓或不做');
    if (byLine.has(lineId)) throw badRequest('报价项目选择重复，请刷新后重试');
    byLine.set(lineId, {
      decision,
      note: String(entry.note || entry.decisionNote || '').trim().slice(0, 200)
    });
  });

  const unknown = [...byLine.keys()].find((id) => !(quote.lines || []).some((line) => line.id === id));
  if (unknown) throw badRequest('报价项目已变化，请刷新后重新确认');

  const result = new Map();
  for (const line of quote.lines || []) {
    const decision = byLine.get(line.id);
    if (!decision) {
      if (requireAll && !optional.has(line.id)) throw badRequest('还有报价项目未选择，请逐项确认后再提交');
      continue;
    }
    result.set(line.id, decision);
  }
  return result;
}

async function saveLineDecisions(tx, quote, decisions, decidedBy, now) {
  if (!decisions) return;
  for (const line of quote.lines || []) {
    const decision = decisions.get(line.id);
    if (!decision) continue;
    await tx.quoteLine.update({
      where: { id: line.id },
      data: {
        decision: decision.decision,
        decisionNote: decision.note,
        decidedAt: now,
        decidedBy
      }
    });
    line.decision = decision.decision;
    line.decisionNote = decision.note;
    line.decidedAt = now;
    line.decidedBy = decidedBy;
  }
}

function assertCanConfirmDecisions(quote, decisions, order = null) {
  if (!decisions) return;
  const lines = quote.lines || [];
  const inspection = lines.find((line) => line.kind === 'inspection');
  const preauthorized = order ? !!quoteInspectionAuthorization(order, quote) : false;
  const diagnosisAccepted = !!inspection && (preauthorized || decisions.get(inspection.id)?.decision === 'agree');
  const repairLines = lines.filter((line) => (line.kind || 'repair') === 'repair');
  const agreedRepair = repairLines.some((line) => decisions.get(line.id)?.decision === 'agree');
  // 深度诊断/拆检费可以由车主改选暂缓或不做；但整单至少要同意一项，否则应走“不接受本次报价/暂不处理”。
  if (!diagnosisAccepted && !agreedRepair) {
    if (quote.kind === 'supplement') {
      throw badRequest('请至少同意一个项目；本次都不处理请选择“暂不处理”');
    }
    if (inspection) {
      throw badRequest(repairLines.length
        ? '请至少同意一个项目；本次都不做时请选择“不接受本次报价”'
        : '这笔诊断/拆检费未同意；如不接受本次报价，请选择“不接受本次报价”或联系门店');
    }
    if (repairLines.length) {
      throw badRequest('请至少同意一个施工项目；本次都不做时请选择不接受报价');
    }
  }
}

async function confirmQuoteById(orderId, quoteId, auth, options = {}) {
  const hasDecisions = options.decisions !== undefined && options.decisions !== null;
  const channel = options.channel === 'owner_link' ? 'owner_link' : 'face';
  if (channel === 'owner_link' && !hasDecisions) {
    throw badRequest('请逐项确认费用和维修项目后再提交');
  }
  const actorName = options.actorName || auth.actorName || auth.name || '';
  const decidedBy = channel === 'owner_link' ? '车主本人（专属链接）' : `店员${actorName}代录`;

  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    assertOrderNotDelivered(order);
    if (order.cancelledAt) throw conflict('工单已结束');
    const quote = order.quotes.find((item) => item.id === quoteId);
    if (!quote) throw notFound('报价不存在');
    if (quote.status === 'confirmed') return;
    if (quote.status !== 'sent') throw conflict('当前报价不在待确认状态');

    const preauthorizedAuthorization = quoteInspectionAuthorization(order, quote);
    const inspectionLine = (quote.lines || []).find((line) => line.kind === 'inspection');
    const decisions = hasDecisions
      ? normalizeDecisions(quote, options.decisions, {
        optionalLineIds: preauthorizedAuthorization && inspectionLine ? [inspectionLine.id] : []
      })
      : new Map((quote.lines || []).map((line) => [line.id, { decision: 'agree', note: '' }]));
    if (preauthorizedAuthorization && inspectionLine) {
      const explicit = decisions.get(inspectionLine.id);
      if (explicit && explicit.decision !== 'agree') {
        throw badRequest('该诊断/拆检费已有事前确认；如不接受本次费用，请先联系门店核对，不能在报价中改为暂缓或不做');
      }
      decisions.set(inspectionLine.id, { decision: 'agree', note: '该费用已由匹配的事前告知确认，报价中不重复取得决定' });
    }
    assertCanConfirmDecisions(quote, decisions, order);
    const now = new Date();
    await saveLineDecisions(tx, quote, decisions, decidedBy, now);

    const auditAuth = channel === 'owner_link'
      ? { storeId: auth.storeId, actorName: decidedBy }
      : auth;
    // 车主同意报价中的深度诊断/拆检费即拆检授权：生成等额已确认授权，
    // 已登记部位自动纳入，不再让车主二次授权。
    let quoteAuthorization = preauthorizedAuthorization || null;
    const inspectionDecision = inspectionLine ? decisions.get(inspectionLine.id) : null;
    if (inspectionLine && inspectionDecision && inspectionDecision.decision === 'agree' && !quoteAuthorization) {
      const feeAmountText = ((Number(inspectionLine.priceCents) || 0) / 100).toFixed(2);
      const snapshot = inspectionLine.proposedScopeSnapshot || null;
      const snapshotItems = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
      let scopedItems = [];
      if (snapshotItems.length) {
        const items = order.teardownItems || [];
        for (const entry of snapshotItems) {
          const found = items.find((item) => item.id === entry.itemId);
          if (!found || found.authorizationId || found.part !== entry.part || found.inspectTarget !== entry.inspectTarget) {
            throw conflict('报价中的拆检范围已发生变化，请作废报价并重新生成后再让车主确认', 'SNAPSHOT_ITEM_CHANGED');
          }
          scopedItems.push(found);
        }
      }
      const inspectionNote = teardownDomain.quoteInspectionNote(inspectionLine);
      const snapshotRisks = String((snapshot && snapshot.risks) || '').trim() || DEFAULT_SCOPE_RISKS;
      const scopeReason = (snapshot && snapshot.items.length)
        ? basisRules.scopeEvidenceNote(snapshot).slice(0, 500)
        : String(inspectionNote || inspectionLine.name || '').slice(0, 500);
      quoteAuthorization = await tx.diagnosticAuthorization.create({
        data: {
          id: `da_${crypto.randomUUID()}`,
          orderId,
          kind: 'disassembly',
          amountCents: Number(inspectionLine.priceCents) || 0,
          feeTerms: String(inspectionLine.feeTerms || '').slice(0, 120),
          scopeReason,
          risks: snapshotRisks.slice(0, 500),
          status: 'confirmed',
          confirmedAt: now,
          confirmedByName: decidedBy,
          confirmChannel: channel === 'owner_link' ? 'owner_link' : 'staff_recorded',
          createdById: auth.employeeId || '',
          createdByName: actorName
        }
      });
      if (scopedItems.length) {
        await tx.teardownItem.updateMany({
          where: { id: { in: scopedItems.map((item) => item.id) }, orderId },
          data: { authorizationId: quoteAuthorization.id }
        });
      } else {
        // 报价没勾选具体拆检部位时，车主同意的报价说明就是本次拆检范围；
        // 按说明生成一个可记录结果的拆检项并挂到本次授权下，拆检页才有可记录的部位。
        const draft = teardownDomain.scopeItemDraftFromQuote(inspectionLine);
        const taken = new Set((order.teardownItems || []).map((item) => item.part));
        let part = draft.part;
        let seq = 2;
        while (taken.has(part)) {
          part = `${draft.part}（报价${seq > 2 ? seq : ''}）`.slice(0, 60);
          seq += 1;
        }
        const maxSortResult = tx.teardownItem.aggregate
          ? await tx.teardownItem.aggregate({ _max: { sortOrder: true }, where: { orderId } })
          : { _max: { sortOrder: null } };
        const maxSortValue = maxSortResult && maxSortResult._max ? maxSortResult._max.sortOrder : null;
        const createdItem = await tx.teardownItem.create({
          data: {
            id: `ti_${crypto.randomUUID()}`,
            orderId,
            authorizationId: quoteAuthorization.id,
            part,
            partKey: basisRules.canonicalPartKey(part),
            side: basisRules.normalizeSide(part),
            reason: draft.reason,
            inspectTarget: draft.inspectTarget,
            source: draft.source,
            sourceItemName: draft.sourceItemName,
            result: '',
            finding: '',
            photoId: '',
            sortOrder: (maxSortValue === null || maxSortValue === undefined ? -1 : maxSortValue) + 1
          }
        });
        const list = Array.isArray(order.teardownItems) ? order.teardownItems : (order.teardownItems = []);
        if (!list.some((item) => item && ((createdItem && item.id === createdItem.id) || item.part === part))) {
          list.push(createdItem || { part, authorizationId: quoteAuthorization.id });
        }
      }
      await recordAudit(tx, {
        auth: auditAuth,
        ...(channel === 'owner_link' ? { actorId: null } : {}),
        orderId,
        action: 'teardown.authorization_from_quote',
        text: `车主同意报价中的深度诊断/拆检费 ${feeAmountText} 元，视同拆检授权；约定：${inspectionLine.feeTerms || '未填写'}${scopedItems.length ? `；授权范围仅限报价展示部位：${scopedItems.map((item) => item.part).join('、')}` : `；未勾选具体拆检部位，按报价说明生成拆检项：${teardownDomain.scopeItemDraftFromQuote(inspectionLine).part}`}。无需单独发起拆检授权`,
        channel: channel === 'owner_link' ? 'owner_link' : 'merchant_proxy'
      });
    }

    await tx.repairQuote.update({
      where: { id: quote.id },
      data: {
        status: 'confirmed',
        confirmedAt: now,
        confirmedByName: decidedBy,
        confirmChannel: channel,
        ...(quoteAuthorization && !preauthorizedAuthorization ? { diagnosticAuthorizationId: quoteAuthorization.id } : {})
      }
    });
    // 确认记录里留下车主当时看到的诊断/拆检费金额与约定原文，便于事后核对。
    const inspectionAudit = inspectionLine
      ? `；诊断/拆检费 ${((Number(inspectionLine.priceCents) || 0) / 100).toFixed(2)} 元，约定：${inspectionLine.feeTerms || '未填写'}`
      : '';
    await recordAudit(tx, {
      auth: auditAuth,
      ...(channel === 'owner_link' ? { actorId: null } : {}),
      orderId,
      action: quote.kind === 'supplement' ? 'quote.supplement_confirmed' : 'quote.confirmed',
      text: channel === 'owner_link'
        ? `车主通过专属链接逐项确认${quote.kind === 'supplement' ? '后续报价单项目' : '报价单'}；仅同意项目进入施工与结算${preauthorizedAuthorization ? `；诊断/拆检费沿用已匹配的事前确认 ${preauthorizedAuthorization.id}` : ''}${inspectionAudit}`
        : `店员${actorName}当面记录车主逐项确认${quote.kind === 'supplement' ? '后续报价单项目' : '报价单'}${preauthorizedAuthorization ? `；诊断/拆检费沿用已匹配的事前确认 ${preauthorizedAuthorization.id}` : ''}${inspectionAudit}`,
      channel: channel === 'owner_link' ? 'owner_link' : 'merchant_proxy'
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function confirm(orderId, auth) {
  const order = await loadOrder(orderId, auth.storeId);
  const quote = currentOfKind(order, 'main');
  if (!quote) throw conflict('还没有可确认的报价');
  return confirmQuoteById(orderId, quote.id, auth);
}

async function rejectQuote(orderId, quoteId, reason, auth, options = {}) {
  const channel = options.channel === 'owner_link' ? 'owner_link' : 'face';
  const actorName = options.actorName || auth.actorName || auth.name || '';
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    const quote = order.quotes.find((item) => item.id === quoteId && item.status === 'sent');
    if (!quote) throw conflict('只能拒绝待确认的报价');
    await tx.repairQuote.update({
      where: { id: quote.id },
      data: { status: 'rejected', rejectedAt: new Date(), rejectionReason: reason }
    });
    await recordAudit(tx, {
      auth: channel === 'owner_link' ? { storeId: auth.storeId, actorName: '车主本人（专属链接）' } : auth,
      ...(channel === 'owner_link' ? { actorId: null } : {}),
      orderId,
      action: quote.kind === 'supplement' ? 'quote.supplement_rejected' : 'quote.rejected',
      text: channel === 'owner_link'
        ? `车主通过专属链接反馈：${quote.kind === 'supplement' ? '本次不处理增项' : '不接受报价'}；原因：${reason}`
        : `店员${actorName}记录：${quote.kind === 'supplement' ? '车主本次不处理增项' : '车主未接受报价'}；原因：${reason}`,
      channel: channel === 'owner_link' ? 'owner_link' : 'merchant_proxy'
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = {
  saveAndIssue,
  validateFeeSplits,
  forcedWithoutPrecheckMark,
  confirm,
  confirmQuoteById,
  rejectQuote,
  currentOfKind,
  pickReportForQuote,
  pinReportToQuote,
  resolveQuoteReportPairing,
  normalizeDecisions,
  assertCanConfirmDecisions,
  assertMainQuoteIntakeEvidence,
  resolveInspectionAuthorization,
  uncheckedSnapshotOf,
  planUncheckedFollowUp
};
