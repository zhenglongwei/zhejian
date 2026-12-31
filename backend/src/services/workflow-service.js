const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict } = require('../lib/http-error');
const { toOrderView } = require('../domain/view');
const { settlementAmounts, confirmedRepairLines } = require('../domain/workflow');
const {
  assertAllWorkEvidence,
  normalizeQualityChecks,
  assertQualityEvidence,
  normalizeFinalChecks,
  assertCompletionPayload,
  assertCompletionReady
} = require('../domain/evidence');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const { appendNodePhotos } = require('./evidence-service');
const { committedPhotos, isPendingPhoto } = require('../domain/photo-pending');
const {
  diagnosisFeeBasis,
  confirmedQuoteInspection,
  confirmedAuthorizations
} = require('../domain/diagnostic-authorization');

function ensureActive(order) {
  if (order.cancelledAt) throw conflict('工单已结束，不能继续操作');
  if (order.deliveredAt) throw conflict('工单已交车，不能继续操作');
}

function normalizeCertificateIssued(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function normalizeRoadTestDistance(value) {
  if (value === '' || value === null || value === undefined) return null;
  return Number(value);
}

function completionRoadTestText(roadTestChecked, distanceKm) {
  if (!roadTestChecked) return '未路试，已填写原因';
  if (distanceKm !== null && distanceKm !== undefined && distanceKm > 0) return `路试 ${distanceKm} 公里`;
  return '已路试（未登记里程）';
}

function completionCertificateAuditText(certificateIssued, certificateNo, inspector, certificateNote) {
  if (certificateIssued === true) return `已登记合格证 ${certificateNo}，检验员 ${inspector}`;
  if (certificateIssued === false) return `门店声明未签发合格证：${certificateNote}`;
  return '本单无需签发合格证';
}

async function authorizeDiagnostic(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    // 拆检是独立环节：授权必须绑定拆检清单（拆哪些部位、为什么必须拆、拆完看什么），只能在拆检环节发起。
    if (payload.kind === 'disassembly') {
      throw badRequest('拆检授权请在拆检环节发起：先登记拆检清单，再发起授权', 'TEARDOWN_AUTHORIZATION_SCOPE');
    }
    // face/proxy 只作为旧客户端兼容入口，语义同样是店员核对线下确认，绝不写成车主本人小程序操作。
    if (payload.confirmChannel === 'owner_link') {
      throw badRequest('车主链接确认只能由车主本人提交，门店不能代填该渠道');
    }
    const staffRecorded = ['staff_recorded', 'face', 'proxy'].includes(payload.confirmChannel);
    const status = staffRecorded ? 'confirmed' : 'pending';
    const actorName = auth.actorName || auth.name || '门店员工';
    const confirmedByName = staffRecorded ? actorName : '';
    const authorization = await tx.diagnosticAuthorization.create({
      data: {
        id: `da_${crypto.randomUUID()}`,
        orderId,
        kind: payload.kind,
        amountCents: payload.amount,
        feeTerms: payload.feeTerms,
        scopeReason: payload.scopeReason,
        risks: payload.risks || '',
        status,
        confirmedAt: status === 'confirmed' ? new Date() : null,
        confirmedByName,
        confirmChannel: staffRecorded ? 'staff_recorded' : 'pending',
        createdById: auth.employeeId || '',
        createdByName: actorName
      }
    });
    const kindLabel = payload.kind === 'disassembly' ? '拆检' : '深度诊断';
    const amountText = (payload.amount / 100).toFixed(2);
    await recordAudit(tx, {
      auth,
      orderId,
      action: status === 'pending' ? 'diagnostic.notice_created' : 'diagnostic.staff_recorded',
      text: status === 'pending'
        ? `创建${kindLabel}费事前告知：范围/原因「${payload.scopeReason}」，金额 ${amountText} 元；${payload.feeTerms}${payload.risks ? `；可预见风险：${payload.risks}` : ''}。等待车主本人链接确认，尚未授权`
        : `店员${actorName}已核对线下确认并代录${kindLabel}费 ${amountText} 元；${payload.feeTerms}。记录渠道：店员核对线下确认（staff_recorded），非车主小程序操作`,
      channel: status === 'pending' ? 'merchant' : 'merchant_proxy'
    });
    return authorization;
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function assign(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (!order.quotes.some((quote) => quote.kind !== 'supplement' && quote.status === 'confirmed')) {
      throw conflict('主报价经车主确认后才能派工');
    }
    if (!confirmedRepairLines(order).length) {
      throw conflict('还没有车主已同意的维修项目，请先报价给车主确认');
    }
    if (order.repairCompletedAt) throw conflict('工单已完工，不能重新派工');
    const employee = await tx.employee.findFirst({ where: { id: payload.assignedToId, storeId: auth.storeId, status: 'active' } });
    if (!employee) throw badRequest('施工人员不存在或已停用');
    await tx.repairOrder.update({ where: { id: orderId }, data: { assignedToId: employee.id } });
    await recordAudit(tx, { auth, orderId, action: 'order.assigned', text: `派工给 ${employee.name}` });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function start(orderId, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (!order.assignedToId) throw conflict('请先选择施工人员');
    if (order.startedAt) return;
    if (!confirmedRepairLines(order).length) {
      throw conflict('还没有车主已同意的维修项目，请先报价给车主确认');
    }
    await tx.repairOrder.update({ where: { id: orderId }, data: { startedAt: new Date() } });
    await recordAudit(tx, { auth, orderId, action: 'repair.started', text: '开始施工' });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function completeRepair(orderId, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (!order.startedAt) throw conflict('请先开始施工');
    if (order.qualityStatus === 'pending') throw conflict('已提交竣工检验，请勿重复完工');
    if (order.qualityStatus === 'passed') throw conflict('竣工检验已通过，不能重复提交完工');
    if (order.settlement && order.settlement.status === 'settled') throw conflict('工单已结清，不能重新提交施工');
    if (order.qualityStatus === 'rework') {
      const reworkSince = order.qualityCheckedAt ? new Date(order.qualityCheckedAt).getTime() : 0;
      const hasReworkRecord = (order.repairWorks || []).some((work) => {
        return work.completedAt && new Date(work.completedAt).getTime() >= reworkSince;
      }) || committedPhotos(order.photos).some((photo) => {
        return photo.stage === 'repair' && new Date(photo.createdAt).getTime() >= reworkSince;
      });
      if (!hasReworkRecord) throw conflict('请先在“返工记录 / 补照片”中保存返工处理，再重新提交竣工检验');
    }
    assertAllWorkEvidence(order);
    await tx.repairOrder.update({
      where: { id: orderId },
      data: {
        repairCompletedAt: new Date(),
        qualityStatus: 'pending',
        qualityNote: '',
        qualityCheckedAt: null
      }
    });
    await recordAudit(tx, { auth, orderId, action: 'repair.completed', text: '施工完工，提交竣工检验' });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function qualityCheck(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (!order.repairCompletedAt) throw conflict('施工完工后才能进行竣工检验');
    if (order.qualityStatus === 'passed' && payload.passed) return;
    if (order.qualityStatus === 'rework') throw conflict('返工完成并重新提交竣工检验后才能再次检验');
    if (order.settlement && order.settlement.status === 'settled') throw conflict('工单已结清，不能修改检验结果');
    if (payload.passed) {
      const projectVerifications = assertQualityEvidence(payload, order);
      const qualityChecks = normalizeQualityChecks(payload.checks, order, projectVerifications);
      if (projectVerifications.length) qualityChecks.projectResults = projectVerifications;
      const qualityPhotos = Array.isArray(payload.photos) ? payload.photos : [];
      const workByLine = new Map((order.repairWorks || []).map((work) => [work.quoteLineId, work]));
      const photoGroups = new Map();
      qualityPhotos.forEach((photo) => {
        const lineId = String((photo && photo.quoteLineId) || '');
        if (!photoGroups.has(lineId)) photoGroups.set(lineId, []);
        photoGroups.get(lineId).push(photo);
      });
      for (const [lineId, list] of photoGroups.entries()) {
        const work = lineId ? workByLine.get(lineId) : null;
        await appendNodePhotos(tx, order, list, {
          stage: 'quality',
          evidenceKind: 'quality',
          workId: work ? work.id : undefined
        });
      }
      await tx.repairOrder.update({
        where: { id: orderId },
        data: {
          qualityStatus: 'passed',
          qualityNote: payload.note,
          qualityChecks,
          qualityCheckedAt: new Date()
        }
      });
      await recordAudit(tx, {
        auth,
        orderId,
        action: 'quality.passed',
        text: `质检合格，项目复验已留存${qualityPhotos.length ? `（含本轮质检照片 ${qualityPhotos.length} 张）` : ''}${payload.note ? `：${payload.note}` : ''}`
      });
    } else {
      if (order.certificateIssued === true) {
        throw conflict('本单已登记签发合格证，不能直接打回返工；请由管理员按线下质量流程处理');
      }
      if (!payload.reason.trim()) throw badRequest('质检不通过必须填写返工原因');
      await tx.repairOrder.update({
        where: { id: orderId },
        data: {
          qualityStatus: 'rework',
          repairCompletedAt: null,
          qualityCheckedAt: new Date(),
          qualityChecks: null,
          qualityNote: '',
          finalChecks: null,
          roadTestDistanceKm: null,
          roadTestResult: null,
          completionDeclaredAt: null,
          completionInspector: '',
          certificateIssued: null,
          certificateNo: '',
          certificateNote: '',
          certificatePhotoId: null,
          certificateIssuedAt: null,
          reworkReason: payload.reason,
          reworkCount: { increment: 1 }
        }
      });
      await recordAudit(tx, { auth, orderId, action: 'quality.rejected', text: `质检打回返工：${payload.reason}` });
    }
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function resolveCertificatePhotoId(tx, order, certificatePhoto, fallbackId) {
  if (!certificatePhoto) return fallbackId || null;
  if (certificatePhoto.id) {
    const existing = (order.photos || []).find((photo) => photo.id === certificatePhoto.id);
    if (!existing) throw badRequest('合格证照片不属于本次竣工记录');
    if (!isPendingPhoto(existing)) {
      if (existing.stage !== 'completion' || existing.evidenceKind !== 'certificate') {
        throw badRequest('合格证照片不属于本次竣工记录');
      }
      return existing.id;
    }
  }
  const saved = await appendNodePhotos(tx, order, [{
    ...certificatePhoto,
    caption: certificatePhoto.caption || '竣工出厂合格证留档'
  }], { stage: 'completion', evidenceKind: 'certificate' });
  return saved[0] ? saved[0].id : (fallbackId || null);
}

async function applyCompletionDeclaration(tx, order, payload, auth) {
  assertCompletionPayload(payload, order);
  if (order.deliveredAt || order.report) {
    throw conflict('工单已交车，不能修改竣工记录');
  }
  const alreadyDeclared = !!order.completionDeclaredAt;
  const certificateIssued = normalizeCertificateIssued(payload.certificateIssued);
  const roadTestDistanceKm = normalizeRoadTestDistance(payload.roadTestDistanceKm);
  const finalChecks = normalizeFinalChecks(payload.checks, order);
  const certificateJustIssued = certificateIssued === true && order.certificateIssued !== true;
  if (order.certificateIssued === true) {
    if (certificateIssued !== true) throw conflict('已签发合格证不能改为未签发或无需签发');
    if (String(payload.certificateNo) !== order.certificateNo) throw conflict('合格证已登记，证号不能直接修改；如需更正请走线下质量记录');
  }
  let certificatePhotoId = order.certificatePhotoId || null;
  if (payload.certificatePhoto && certificateIssued === true) {
    certificatePhotoId = await resolveCertificatePhotoId(tx, order, payload.certificatePhoto, certificatePhotoId);
  }
  if (certificateIssued !== true) certificatePhotoId = null;
  await tx.repairOrder.update({
    where: { id: order.id },
    data: {
      finalChecks,
      roadTestDistanceKm,
      roadTestResult: payload.roadTestResult,
      completionDeclaredAt: order.completionDeclaredAt || new Date(),
      completionInspector: certificateIssued === true ? payload.inspector : (payload.inspector || order.assignedTo?.name || auth.name || ''),
      certificateIssued,
      certificateNo: certificateIssued === true ? payload.certificateNo : '',
      certificateNote: certificateIssued === false ? payload.certificateNote : '',
      certificatePhotoId,
      certificateIssuedAt: certificateIssued === true ? (order.certificateIssuedAt || new Date()) : null
    }
  });
  const roadTestText = completionRoadTestText(!!finalChecks.roadTest, roadTestDistanceKm);
  const certificateText = completionCertificateAuditText(certificateIssued, payload.certificateNo, payload.inspector, payload.certificateNote);
  if (!alreadyDeclared) {
    await recordAudit(tx, {
      auth,
      orderId: order.id,
      action: 'completion.declared',
      text: `竣工检验完成：扭矩复紧、${roadTestText}；${certificateText}`
    });
  } else if (certificateJustIssued) {
    await recordAudit(tx, {
      auth,
      orderId: order.id,
      action: 'completion.certificate_issued',
      text: `补充登记合格证 ${payload.certificateNo}，检验员 ${payload.inspector}`
    });
  }
}

async function saveCompletion(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (order.qualityStatus !== 'passed') throw conflict('请先完成竣工检验，再补录竣工声明');
    await applyCompletionDeclaration(tx, order, payload, auth);
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function submitCompletionInspection(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (order.settlement && order.settlement.status === 'settled') {
      throw conflict('工单已结清，不能修改竣工检验结果');
    }
    if (!payload.passed) {
      if (order.qualityStatus === 'rework') throw conflict('工单已打回返工，请先完成返工并重新提交施工完工');
      if (order.qualityStatus === 'passed') throw conflict('竣工检验已通过，不能打回返工');
      if (!order.repairCompletedAt) throw conflict('施工完工后才能进行竣工检验');
      if (order.certificateIssued === true) {
        throw conflict('本单已登记签发合格证，不能直接打回返工；请由管理员按线下质量流程处理');
      }
      if (!payload.reason.trim()) throw badRequest('打回返工必须填写返工原因');
      await tx.repairOrder.update({
        where: { id: orderId },
        data: {
          qualityStatus: 'rework',
          repairCompletedAt: null,
          qualityCheckedAt: new Date(),
          qualityChecks: null,
          qualityNote: '',
          finalChecks: null,
          roadTestDistanceKm: null,
          roadTestResult: null,
          completionDeclaredAt: null,
          completionInspector: '',
          certificateIssued: null,
          certificateNo: '',
          certificateNote: '',
          certificatePhotoId: null,
          certificateIssuedAt: null,
          reworkReason: payload.reason,
          reworkCount: { increment: 1 }
        }
      });
      await recordAudit(tx, { auth, orderId, action: 'completion.rejected', text: `竣工检验打回返工：${payload.reason}` });
      return;
    }
    if (order.qualityStatus === 'passed') {
      await applyCompletionDeclaration(tx, order, payload, auth);
      return;
    }
    if (order.qualityStatus === 'rework') throw conflict('返工完成并重新提交施工完工后才能再次检验');
    if (!order.repairCompletedAt) throw conflict('施工完工后才能进行竣工检验');
    if (order.deliveredAt || order.report) throw conflict('工单已交车，不能修改竣工记录');

    const projectVerifications = assertQualityEvidence(payload, order);
    const qualityChecks = normalizeQualityChecks(payload.checks, order, projectVerifications);
    if (projectVerifications.length) qualityChecks.projectResults = projectVerifications;
    const effectiveOrder = { ...order, qualityChecks };
    const certificateIssued = normalizeCertificateIssued(payload.certificateIssued);
    const roadTestDistanceKm = normalizeRoadTestDistance(payload.roadTestDistanceKm);
    assertCompletionPayload({ ...payload, certificateIssued, roadTestDistanceKm }, effectiveOrder);
    if (order.certificateIssued === true) {
      if (certificateIssued !== true) throw conflict('已签发合格证不能改为未签发或无需签发');
      if (String(payload.certificateNo) !== order.certificateNo) throw conflict('合格证已登记，证号不能直接修改；如需更正请走线下质量记录');
    }

    const qualityPhotos = Array.isArray(payload.photos) ? payload.photos : [];
    const workByLine = new Map((order.repairWorks || []).map((work) => [work.quoteLineId, work]));
    const photoGroups = new Map();
    qualityPhotos.forEach((photo) => {
      const lineId = String((photo && photo.quoteLineId) || '');
      if (!photoGroups.has(lineId)) photoGroups.set(lineId, []);
      photoGroups.get(lineId).push(photo);
    });
    for (const [lineId, list] of photoGroups.entries()) {
      const work = lineId ? workByLine.get(lineId) : null;
      await appendNodePhotos(tx, order, list, {
        stage: 'quality',
        evidenceKind: 'quality',
        workId: work ? work.id : undefined
      });
    }

    let certificatePhotoId = order.certificatePhotoId || null;
    if (payload.certificatePhoto && certificateIssued === true) {
      certificatePhotoId = await resolveCertificatePhotoId(tx, order, payload.certificatePhoto, certificatePhotoId);
    }
    if (certificateIssued !== true) certificatePhotoId = null;

    const now = new Date();
    const finalChecks = normalizeFinalChecks(payload.checks, effectiveOrder);
    await tx.repairOrder.update({
      where: { id: order.id },
      data: {
        qualityStatus: 'passed',
        qualityNote: payload.note || '',
        qualityChecks,
        qualityCheckedAt: now,
        finalChecks,
        roadTestDistanceKm,
        roadTestResult: payload.roadTestResult,
        completionDeclaredAt: now,
        completionInspector: certificateIssued === true ? payload.inspector : (payload.inspector || auth.name || ''),
        certificateIssued,
        certificateNo: certificateIssued === true ? payload.certificateNo : '',
        certificateNote: certificateIssued === false ? payload.certificateNote : '',
        certificatePhotoId,
        certificateIssuedAt: certificateIssued === true ? now : null,
        reworkReason: ''
      }
    });
    const roadTestText = completionRoadTestText(!!finalChecks.roadTest, roadTestDistanceKm);
    const projectCount = qualityChecks.projectResults ? qualityChecks.projectResults.length : 0;
    const checkText = projectCount ? `${projectCount} 个施工项目逐项检验通过` : '质量检验合格';
    const photoText = qualityPhotos.length ? `（含检验照片 ${qualityPhotos.length} 张）` : '';
    const certificateText = completionCertificateAuditText(certificateIssued, payload.certificateNo, payload.inspector, payload.certificateNote);
    await recordAudit(tx, {
      auth,
      orderId,
      action: 'completion.inspected',
      text: `竣工检验通过：${checkText}、${roadTestText}；${certificateText}${photoText}`
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function settle(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    const amounts = settlementAmounts(order);
    const diagnosisOnly = payload.kind === 'diagnosis_only';
    if (order.settlement && order.settlement.status === 'settled') {
      throw conflict('工单已结清，不能重复结算或修改金额；如需更正请走线下高权限调账');
    }
    if (!diagnosisOnly) {
      if (order.qualityStatus !== 'passed') {
        throw conflict('竣工检验合格后才能结算维修费用');
      }
      // 待收款单补录或确认收款同样要先完成竣工检验，避免绕过前置条件。
      assertCompletionReady(order);
    }
    let diagnosisBasis = null;
    if (diagnosisOnly) {
      diagnosisBasis = diagnosisFeeBasis(
        order,
        payload.diagnosticAuthorizationId,
        payload.diagnosisQuoteId,
        payload.diagnosisQuoteLineId
      );
      if (diagnosisBasis.error) throw badRequest(diagnosisBasis.error);
      if (order.startedAt || order.repairCompletedAt || order.qualityStatus === 'passed') {
        throw conflict('车辆已开始施工，不能改走“仅诊断/拆检费”结束；请按实际施工与车主确认结算');
      }
      const freeBasis = diagnosisBasis.amountCents === 0;
      if (freeBasis && !payload.note) {
        payload.note = '本次免费拆检已完成并交付结果，不收取拆检费用';
      }
      const mainQuotes = order.quotes.filter((quote) => quote.kind !== 'supplement');
      const hasConfirmedMain = mainQuotes.some((quote) => quote.status === 'confirmed');
      const hasDecision = mainQuotes.some((quote) => ['sent', 'rejected'].includes(quote.status));
      if (!freeBasis && hasConfirmedMain && !payload.note) {
        throw badRequest('车主已确认过维修方案；改走仅诊断/拆检费结束时，请填写放弃维修与车辆复原说明');
      }
      if (!freeBasis && !hasConfirmedMain && !hasDecision && !payload.note) {
        throw badRequest('请填写车主放弃维修及车辆复原说明');
      }
    }

    const quoteTotal = diagnosisOnly ? diagnosisBasis.amountCents : amounts.quoteTotal;
    const due = Math.max(0, quoteTotal - payload.inspectionDiscount - payload.otherDiscount);
    if (payload.inspectionDiscount + payload.otherDiscount > quoteTotal) {
      throw badRequest('减免金额不能超过应收金额');
    }
    if (payload.otherDiscount > 0 && !payload.discountReason.trim()) {
      throw badRequest('其他减免必须填写原因');
    }
    if (payload.paid !== due && !payload.differenceReason.trim()) {
      throw badRequest('实收与应收不一致时必须填写差异原因');
    }
    if (payload.confirmSettled && payload.paid !== due) {
      throw badRequest('未足额收款时不能确认结清；请核对金额或填写实际收款情况');
    }

    if (due > 0 && !payload.paymentMethod) {
      throw badRequest('请选择收款方式');
    }

    const data = {
      kind: diagnosisOnly ? 'diagnosis_only' : 'repair',
      diagnosticAuthorizationId: diagnosisOnly && diagnosisBasis.source === 'authorization'
        ? diagnosisBasis.authorization.id
        : null,
      diagnosisQuoteId: diagnosisOnly && diagnosisBasis.source === 'quote' ? diagnosisBasis.quote.id : null,
      diagnosisQuoteLineId: diagnosisOnly && diagnosisBasis.source === 'quote' ? diagnosisBasis.line.id : null,
      quoteTotalCents: quoteTotal,
      inspectionDiscountCents: payload.inspectionDiscount,
      otherDiscountCents: payload.otherDiscount,
      discountReason: payload.discountReason,
      dueCents: due,
      paidCents: payload.paid,
      paymentMethod: payload.paymentMethod || 'other',
      differenceReason: payload.differenceReason,
      note: payload.note,
      status: payload.confirmSettled ? 'settled' : 'pending',
      settledAt: payload.confirmSettled ? new Date() : null,
      receivedByName: payload.confirmSettled ? auth.name || '' : ''
    };
    await tx.settlement.upsert({
      where: { orderId },
      create: { id: `s_${crypto.randomUUID()}`, orderId, ...data },
      update: data
    });
    await recordAudit(tx, {
      auth,
      orderId,
      action: diagnosisOnly ? 'settlement.diagnosis_only' : 'settlement.repair',
      text: `${diagnosisOnly ? '诊断/拆检费' : '维修费'}结算：应收 ${(due / 100).toFixed(2)}，实收 ${(payload.paid / 100).toFixed(2)}，${payload.confirmSettled ? '已结清' : '待收款'}${diagnosisOnly ? `；依据：${diagnosisBasis.source === 'quote' ? `已确认报价 ${diagnosisBasis.quote.id} 的诊断费行 ${diagnosisBasis.line.id}` : `事前授权 ${diagnosisBasis.authorization.id}`}` : ''}`
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function endWithoutRepair(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    ensureActive(order);
    if (payload.settlementMode === 'diagnosis_only') {
      const hasConfirmedFee = !!confirmedQuoteInspection(order) || confirmedAuthorizations(order).length > 0;
      if (!hasConfirmedFee) throw conflict('没有可单独结算的已确认深度诊断/拆检费');
      throw conflict('请在结算页完成诊断/拆检费收款后结束工单');
    }
    if (payload.settlementMode === 'settled_repair') {
      throw conflict('维修结算请在竣工检验通过后使用结算功能');
    }
    if (order.settlement && order.settlement.kind === 'diagnosis_only' && order.settlement.status === 'settled') {
      throw conflict('费用已结清，请在详情页办理复原提车，不要直接结束工单');
    }
    const hasUnsettledConfirmedFee = !!confirmedQuoteInspection(order) || confirmedAuthorizations(order).length > 0;
    if (order.startedAt || order.repairCompletedAt || order.qualityStatus === 'passed') {
      throw conflict('车辆已开始施工；不能按未维修工单直接结束，请按实际项目报价、竣工检验和结算');
    }
    if (hasUnsettledConfirmedFee) {
      throw conflict('本单有已确认的深度诊断/拆检费，请先在结算页记录收取、减免或免收，再办理提车结束');
    }
    await tx.repairOrder.update({
      where: { id: orderId },
      data: {
        cancelledAt: new Date(),
        endType: payload.endType,
        cancelReason: payload.reason,
        intakeLocked: true
      }
    });
    await recordAudit(tx, {
      auth,
      orderId,
      action: 'order.ended',
      text: `${payload.endType === 'rejected_quote' ? '车主拒绝报价' : '放弃维修'}，工单结束：${payload.reason}`
    });
  });
  return toOrderView(await loadOrder(orderId, auth.storeId));
}

module.exports = {
  authorizeDiagnostic,
  assign,
  start,
  completeRepair,
  qualityCheck,
  saveCompletion,
  submitCompletionInspection,
  settle,
  endWithoutRepair
};
