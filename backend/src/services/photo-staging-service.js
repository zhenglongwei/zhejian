const crypto = require('crypto');
const prisma = require('../lib/prisma');
const storage = require('./storage-service');
const { badRequest, notFound } = require('../lib/http-error');
const { PENDING_STAGES, isPendingPhoto, nodePendingRef } = require('../domain/photo-pending');

const STAGE_BY_METHOD = {
  intake: 'intake',
  inspection: 'inspect',
  teardown: 'teardown',
  evidence: 'repair',
  repair: 'repair',
  quality: 'quality',
  completion: 'completion',
  delivery: 'delivery'
};

function resolveStage(stage, method) {
  const explicit = String(stage || '').trim();
  if (explicit) {
    if (!PENDING_STAGES.has(explicit)) throw badRequest('照片所属节点不正确');
    return explicit;
  }
  const mapped = STAGE_BY_METHOD[String(method || '').trim()];
  if (!mapped) throw badRequest('照片所属节点不正确');
  return mapped;
}

function resolvePendingRef(pendingRef, stage) {
  const text = String(pendingRef || '').trim().slice(0, 191);
  return text || nodePendingRef(stage);
}

// 上传即登记：照片行挂到工单并写明意向，但不填任何正式归属栏（检查项/拆检项/施工项）。
// 车主端、单据、报告与统计都按意向为空过滤，所以未保存照片不会外泄，也不会顶替正式证据。
async function registerPendingPhoto(payload, options = {}) {
  const db = options.db || prisma;
  const auth = payload.auth || {};
  const orderId = String(payload.orderId || '').trim();
  const url = String(payload.url || '').trim();
  if (!orderId) throw badRequest('缺少工单号');
  if (!storage.isManagedKey(url)) throw badRequest('请先上传照片');

  const order = await db.repairOrder.findFirst({
    where: { id: orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('工单不存在或不属于本店');

  const stage = resolveStage(payload.stage, payload.method);
  const pendingRef = resolvePendingRef(payload.pendingRef, stage);
  const maxSort = await db.photo.aggregate({
    where: { orderId },
    _max: { sortOrder: true }
  });
  const photo = await db.photo.create({
    data: {
      id: `p_${crypto.randomUUID()}`,
      orderId,
      url,
      caption: '',
      captionStatus: 'pending',
      captionSource: '',
      stage,
      evidenceKind: String(payload.evidenceKind || '').trim().slice(0, 30),
      bodyPart: String(payload.bodyPart || '').trim().slice(0, 120),
      pendingRef,
      sortOrder: (Number(maxSort && maxSort._max && maxSort._max.sortOrder) || -1) + 1
    }
  });
  return photo;
}

// 只允许删未保存照片；已保存照片必须走各节点保存流程（那里有锁定与留证校验）。
// 文件按内容指纹去重后可能被多条记录共用，只有没有任何记录引用时才删文件。
async function deletePendingPhoto(payload, options = {}) {
  const db = options.db || prisma;
  const auth = payload.auth || {};
  const orderId = String(payload.orderId || '').trim();
  const photoId = String(payload.photoId || '').trim();
  if (!orderId || !photoId) throw badRequest('缺少工单号或照片标识');

  const order = await db.repairOrder.findFirst({
    where: { id: orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('工单不存在或不属于本店');

  const photo = await db.photo.findFirst({ where: { id: photoId, orderId } });
  if (!photo) throw notFound('照片不存在或不属于本维修单');
  if (!isPendingPhoto(photo)) throw badRequest('已保存的照片不能在上传入口删除');

  const deleted = await db.photo.deleteMany({ where: { id: photo.id, pendingRef: photo.pendingRef } });
  if (!deleted || !deleted.count) throw conflictPhotoChanged();
  const fileDeleted = await deleteFileIfUnreferenced(db, photo.url);
  return { id: photo.id, deleted: true, fileDeleted };
}

function conflictPhotoChanged() {
  return badRequest('照片状态已变化，请刷新页面后重试');
}

async function deleteFileIfUnreferenced(db, url) {
  if (!storage.isManagedKey(url)) return false;
  const remaining = await db.photo.count({ where: { url } });
  if (remaining > 0) return false;
  return storage.deleteImage(storage.keyFromUrl(url));
}

module.exports = {
  registerPendingPhoto,
  deletePendingPhoto,
  deleteFileIfUnreferenced,
  resolveStage,
  resolvePendingRef
};
