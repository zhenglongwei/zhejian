const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const { toOrderView } = require('../domain/view');
const {
  confirmedRepairLines,
  linePartInfo,
  normalizeOldPartPhotoIds,
  normalizeSharedFinishPhotoId,
  storedSharedFinishPhoto,
  suggestWorkActionBasis,
  workNeedsActionBasis,
  workMissingEvidence,
  assertAllWorkEvidence
} = require('../domain/evidence');
const { generatedWorkNote, workRequiresFinishPhoto } = require('../../../constants/completion-checks');
const { cleanStation } = require('../../../constants/work-evidence');
const { loadOrder } = require('./order-service');
const { recordAudit } = require('./audit-service');
const { appendNodePhotos } = require('./evidence-service');

async function saveWorkEvidence(orderId, payload, auth) {
  await prisma.$transaction(async (tx) => {
    const order = await loadOrder(orderId, auth.storeId, tx, true);
    if (order.deliveredAt || order.report || order.cancelledAt) throw conflict('工单已结束，施工记录不能再修改');
    if (!order.startedAt) throw conflict('请先开始施工，再上传施工留证');
    if (order.qualityStatus === 'passed' || order.settlement?.status === 'settled') {
      throw conflict('质检已通过或已结算，施工证据已锁定；如需返工请由质检打回');
    }

    const confirmedLines = confirmedRepairLines(order);
    const target = confirmedLines.find(({ line }) => line.id === payload.quoteLineId);
    if (!target) throw notFound('该项目不在已确认报价或已同意增项中');

    let work = order.repairWorks.find((item) => item.quoteLineId === target.line.id);
    const reworkAllowed = order.qualityStatus === 'rework' && !!order.repairCompletedAt === false;
    if (work && work.completedAt && !reworkAllowed) {
      throw conflict('该项目已完工；质检打回返工前不能覆盖原完工记录');
    }
    const station = payload.station !== undefined ? cleanStation(payload.station) : ((work && work.station) || '');
    if (!work) {
      work = await tx.repairWork.create({
        data: {
          id: `w_${crypto.randomUUID()}`,
          orderId,
          quoteLineId: target.line.id,
          name: target.line.name,
          qty: target.line.qty,
          station,
          partInfo: linePartInfo(target.line)
        }
      });
      order.repairWorks.push(work);
    }

    const photos = payload.photos.map((photo) => {
      const evidenceKind = photo.evidenceKind || 'finish';
      if (!['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'].includes(evidenceKind)) {
        throw badRequest('施工照片用途不正确');
      }
      return { ...photo, evidenceKind };
    });
    await appendNodePhotos(tx, order, photos, {
      stage: 'repair',
      workId: work.id
    });

    let note = payload.note !== undefined ? payload.note : work.note;
    let actionBasis = payload.actionBasis !== undefined ? payload.actionBasis : work.actionBasis;
    if (payload.complete) {
      // 普通完工不强迫店员写小作文；异常、返工等人工说明仍原样保留。
      if (!String(note || '').trim()) note = generatedWorkNote(target.line);
      if (!actionBasis && workNeedsActionBasis(target.line)) {
        actionBasis = suggestWorkActionBasis(order, target.line);
      }
    }
    const actionBasisNote = payload.actionBasisNote !== undefined
      ? payload.actionBasisNote : work.actionBasisNote;
    const oldPartsStatus = payload.oldPartsStatus !== undefined ? payload.oldPartsStatus : work.oldPartsStatus;
    const oldPartsNote = payload.oldPartsNote !== undefined ? payload.oldPartsNote : work.oldPartsNote;
    let oldPartPhotoIds = Array.isArray(work.oldPartPhotoIds) ? work.oldPartPhotoIds : [];
    if (payload.oldPartPhotoIds !== undefined) {
      oldPartPhotoIds = normalizeOldPartPhotoIds(payload.oldPartPhotoIds, order.photos);
    }
    // 无旧件原因统一由施工说明承载；oldPartsNote 仅保留历史数据兼容，不再单独拦截保存。

    // 同工位共用完工照：只引用本单其他施工项的完工照，不复制照片；省略字段表示保留历史引用。
    let sharedFinishPhotoId = work.sharedFinishPhotoId || '';
    if (payload.sharedFinishPhotoId !== undefined) {
      sharedFinishPhotoId = payload.sharedFinishPhotoId
        ? normalizeSharedFinishPhotoId(payload.sharedFinishPhotoId, order, work, station)
        : '';
    }
    if (sharedFinishPhotoId) {
      const ownFinish = order.photos.some((photo) => {
        return photo.workId === work.id && photo.evidenceKind === 'finish' && photo.url;
      });
      if (ownFinish) sharedFinishPhotoId = '';
    }

    let completedAt = reworkAllowed ? null : work.completedAt;
    let completedById = reworkAllowed ? null : work.completedById;
    if (payload.complete) {
      const candidate = {
        ...work,
        note,
        actionBasis,
        actionBasisNote,
        oldPartsStatus,
        oldPartsNote,
        oldPartPhotoIds,
        station,
        sharedFinishPhotoId,
        completedAt: new Date(),
        completedById: auth.employeeId
      };
      const photos = order.photos.filter((photo) => photo.workId === work.id || oldPartPhotoIds.includes(photo.id));
      const missing = workMissingEvidence(target.line, candidate, photos, {
        requireActionBasis: true,
        allowGeneratedNote: true,
        sharedFinishPhoto: storedSharedFinishPhoto(order, candidate)
      });
      if (missing.length) throw conflict(`还缺${missing.join('、')}，请补齐后再确认本项完工`);
      completedAt = new Date();
      completedById = auth.employeeId;
    }

    work = await tx.repairWork.update({
      where: { id: work.id },
      data: {
        note,
        actionBasis,
        actionBasisNote,
        oldPartsStatus,
        oldPartsNote,
        oldPartPhotoIds,
        station,
        sharedFinishPhotoId,
        completedAt,
        completedById
      }
    });
    const index = order.repairWorks.findIndex((item) => item.id === work.id);
    if (index >= 0) order.repairWorks[index] = work;

    const sharedSource = sharedFinishPhotoId
      ? (order.repairWorks || []).find((item) => {
        const shared = order.photos.find((photo) => photo.id === sharedFinishPhotoId);
        return shared && item.id === shared.workId;
      })
      : null;
    const finishTrace = sharedFinishPhotoId
      ? `；共用同工位「${sharedSource ? sharedSource.name : '上一项'}」的完工照`
      : (payload.complete && !workRequiresFinishPhoto(target.line)
        && !order.photos.some((photo) => photo.workId === work.id && photo.evidenceKind === 'finish')
        ? '；纯工时项目本次未拍完工照' : '');
    await recordAudit(tx, {
      auth,
      orderId,
      action: payload.complete ? 'work.completed' : 'work.evidence_saved',
      text: payload.complete
        ? `「${target.line.name}」已完成并保存施工证据${finishTrace}`
        : `保存「${target.line.name}」施工记录与照片${finishTrace}`
    });
  });

  return toOrderView(await loadOrder(orderId, auth.storeId));
}

async function assertRepairCompletionReady(order) {
  // 待确认增项尚未进入 confirmedRepairLines，不会被误纳入必做项目；
  // 已同意增项则必须逐项完成并留证，才能提交整车完工。
  assertAllWorkEvidence(order);
}

module.exports = { saveWorkEvidence, assertRepairCompletionReady };
