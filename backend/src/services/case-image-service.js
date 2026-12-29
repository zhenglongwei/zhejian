'use strict';

const crypto = require('crypto');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const { recordAudit } = require('./audit-service');
const storage = require('./storage-service');
const { processCaseImage, normalizeMaskRegions } = require('./case-image-processor');
const { detectPlateRegions } = require('./plate-detector');

const FORBIDDEN_STAGES = new Set(['intake', 'delivery', 'completion']);
const FORBIDDEN_EVIDENCE = /certificate|invoice|document|id_card|license|bill|dashboard|belongings|plate|vin/i;
const CASE_ID = /^[a-zA-Z0-9_-]{1,191}$/;

function serviceError(status, code, message, data) {
  return new HttpError(status, message, code, data || null);
}

function cleanId(value, label = '案例') {
  const id = String(value || '');
  if (!CASE_ID.test(id)) throw serviceError(404, 'CASE_NOT_FOUND', `${label}不存在`);
  return id;
}

function assertStore(storeId) {
  if (!storeId || !/^[a-zA-Z0-9_-]{1,191}$/.test(String(storeId))) {
    throw serviceError(403, 'CASE_STORE_REQUIRED', '缺少门店身份');
  }
  return String(storeId);
}

function expectedVersionFrom(payload) {
  const raw = payload && (payload.expectedVersion ?? payload.contentVersion ?? payload.version);
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw serviceError(400, 'CASE_VERSION_INVALID', '案例内容版本不正确');
  }
  return value;
}

function assertExpectedVersion(item, expectedVersion) {
  if (expectedVersion !== null && expectedVersion !== (item.contentVersion || 1)) {
    throw serviceError(409, 'CASE_VERSION_CONFLICT', '案例内容已更新，请刷新后重试', {
      expectedVersion,
      currentVersion: item.contentVersion || 1
    });
  }
}

function isSourcePhotoAllowed(photo) {
  if (!photo || photo.pendingRef || !['inspect', 'repair', 'quality'].includes(String(photo.stage || ''))) return false;
  if (FORBIDDEN_STAGES.has(String(photo.stage || ''))) return false;
  return !FORBIDDEN_EVIDENCE.test(String(photo.evidenceKind || ''));
}

function assertSourcePhoto(photo, order, storeId) {
  if (!photo || !order || photo.orderId !== order.id
    || (photo.storeId && storeId && photo.storeId !== storeId)) {
    throw serviceError(400, 'CASE_IMAGE_ORDER_MISMATCH', '只能选择本工单的真实照片');
  }
  if (!isSourcePhotoAllowed(photo)) {
    throw serviceError(400, 'CASE_IMAGE_STAGE_FORBIDDEN', '接车、交车、证件或单据照片不能进入公开稿', {
      sourcePhotoId: photo.id,
      stage: photo.stage || '',
      evidenceKind: photo.evidenceKind || ''
    });
  }
  return photo;
}

function assertOwnedOriginalKey(photo, storeId) {
  if (!storage.isManagedKey(photo.url)) {
    throw serviceError(400, 'CASE_IMAGE_SOURCE_INVALID', '伪造或外部图片地址不能作为公开副本来源');
  }
  const key = storage.keyFromUrl(photo.url);
  const prefixes = [
    `${String(config.storage.oss.prefix || '').replace(/^\/+|\/+$/g, '')}/${storeId}/`,
    `merchant-photos/${storeId}/`
  ].filter((prefix) => prefix && !prefix.startsWith('/'));
  if (key.startsWith(storage.PUBLIC_CASE_PREFIX)
    || storage.isCertificationKey(key)
    || !prefixes.some((prefix) => key.startsWith(prefix))) {
    throw serviceError(400, 'CASE_IMAGE_ORDER_MISMATCH', '原图不属于当前门店的私有证据目录');
  }
  return key;
}

function sameSourceReference(photo, payload, storeId) {
  const raw = payload || {};
  const claimed = raw.sourceKey || raw.originalKey;
  const claimedUrl = raw.sourceUrl || raw.url;
  if (claimed === undefined && claimedUrl === undefined) return;
  const actualKey = assertOwnedOriginalKey(photo, storeId);
  if (claimed !== undefined) {
    let claimedKey;
    try {
      claimedKey = String(claimed).replace(/^storage:\/\//, '').replace(/^\/+/, '');
    } catch {
      claimedKey = '';
    }
    if (claimedKey !== actualKey) {
      throw serviceError(400, 'CASE_IMAGE_SOURCE_MISMATCH', '图片地址与工单原图不一致');
    }
  }
  if (claimedUrl !== undefined && String(claimedUrl) !== String(photo.url)) {
    throw serviceError(400, 'CASE_IMAGE_SOURCE_MISMATCH', '图片地址与工单原图不一致');
  }
}

function publicApiBase() {
  const base = String(config.publicBaseUrl || '').replace(/\/+$/, '');
  if (!base) return '/api/v1';
  return /\/api\/v1$/.test(base) ? base : `${base}/api/v1`;
}

function defaultPublicUrl(caseId, imageId) {
  return `${publicApiBase()}/public/case-images/${encodeURIComponent(imageId)}`;
}

function normalizeExcluded(payload, fallback) {
  const raw = payload && (payload.excluded ?? payload.exclude ?? (payload.selected === undefined ? undefined : !payload.selected));
  if (raw === undefined) return fallback;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1) return true;
  if (raw === 'false' || raw === 0) return false;
  throw serviceError(400, 'CASE_IMAGE_SELECTION_INVALID', '图片排除状态不正确');
}

function regionsOf(payload, fallback) {
  const raw = payload && (payload.regions ?? payload.maskRegions ?? payload.masks);
  return normalizeMaskRegions(raw === undefined ? fallback : raw);
}

function safeExistingRegions(image) {
  try {
    return normalizeMaskRegions(image && image.maskRegions || []);
  } catch {
    return null;
  }
}

function imageResult(item, image, options = {}) {
  const builder = options.publicUrlBuilder || defaultPublicUrl;
  return {
    id: image.id,
    imageId: image.id,
    caseId: item.id,
    sourcePhotoId: image.sourcePhotoId,
    publicKey: image.publicKey || '',
    publicUrl: builder(item.id, image.id),
    excluded: !!image.excluded,
    sortOrder: image.sortOrder || 0,
    caption: image.caption || '',
    sectionKey: image.sectionKey || 'repair',
    maskRegions: image.maskRegions || [],
    // 含需要人工打码的敏感信息（人脸/手机屏/单据/绿牌），发布前必须处理。
    needsMask: !!image.needsMask,
    reviewStatus: image.reviewStatus || 'unreviewed',
    contentVersion: image.contentVersion || item.contentVersion || 1,
    hasPublicCopy: !!image.publicKey,
    changed: !!options.changed,
    caseContentVersion: item.contentVersion || 1
  };
}

function createCaseImageService(db, options = {}) {
  if (!db || !db.publicCase || !db.caseImage) {
    throw new Error('createCaseImageService 需要 db.publicCase 与 db.caseImage');
  }
  const readSource = options.readSource || storage.readImageBuffer;
  const savePublic = options.savePublic || storage.savePublicCaseImage;
  const readPublic = options.readPublic || storage.readPublicCaseImage;

  async function loadCase(tx, caseId, storeId) {
    const id = cleanId(caseId);
    const store = assertStore(storeId);
    const item = await tx.publicCase.findFirst({
      where: { id, storeId },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        order: { include: { photos: { orderBy: { sortOrder: 'asc' } } } }
      }
    });
    if (!item) throw serviceError(404, 'CASE_NOT_FOUND', '案例不存在');
    if (!item.order || item.order.storeId !== store) {
      throw serviceError(400, 'CASE_IMAGE_ORDER_MISMATCH', '案例与工单归属不一致');
    }
    return item;
  }

  function findPhoto(item, payload, storeId = item.storeId) {
    const raw = payload || {};
    const imageId = raw.imageId || raw.id || raw.caseImageId;
    const sourcePhotoId = raw.sourcePhotoId || raw.photoId;
    let existing = null;
    if (imageId !== undefined && imageId !== '') {
      existing = (item.images || []).find((image) => image.id === String(imageId)
        && (!image.caseId || image.caseId === item.id));
      if (!existing) throw serviceError(404, 'CASE_IMAGE_NOT_FOUND', '案例公开图片不存在');
      if (sourcePhotoId !== undefined && sourcePhotoId !== ''
        && existing.sourcePhotoId !== String(sourcePhotoId)) {
        throw serviceError(400, 'CASE_IMAGE_ORDER_MISMATCH', '图片记录与工单照片不一致');
      }
    } else if (sourcePhotoId !== undefined && sourcePhotoId !== '') {
      existing = (item.images || []).find((image) => image.sourcePhotoId === String(sourcePhotoId)) || null;
    } else {
      throw serviceError(400, 'CASE_IMAGE_REQUIRED', '请选择案例图片');
    }
    const photoId = existing ? existing.sourcePhotoId : String(sourcePhotoId || '');
    if (!photoId) throw serviceError(400, 'CASE_IMAGE_REQUIRED', '请选择本单真实照片');
    const photo = (item.order.photos || []).find((candidate) => candidate.id === photoId);
    assertSourcePhoto(photo, item.order, storeId);
    sameSourceReference(photo, raw, storeId);
    return { photo, existing };
  }

  async function listCandidates(caseId, auth = {}) {
    const item = await loadCase(db, caseId, auth.storeId);
    const existingByPhoto = new Map((item.images || [])
      .filter((image) => !image.caseId || image.caseId === item.id)
      .map((image) => [image.sourcePhotoId, image]));
    const candidates = (item.order.photos || [])
      .filter((photo) => {
        if (!isSourcePhotoAllowed(photo)) return false;
        if (photo.storeId && photo.storeId !== item.storeId) return false;
        if (!storage.isManagedKey(photo.url)) return false;
        try {
          assertOwnedOriginalKey(photo, item.storeId);
          return true;
        } catch {
          return false;
        }
      })
      .map((photo) => {
        const image = existingByPhoto.get(photo.id);
        let previewUrl = '';
        try {
          if (storage.isManagedKey(photo.url)) previewUrl = storage.displayUrl(photo.url, item.storeId);
        } catch {
          previewUrl = '';
        }
        const result = image
          ? imageResult(item, image, options)
          : {
            id: '',
            imageId: '',
            caseId: item.id,
            sourcePhotoId: photo.id,
            publicKey: '',
            publicUrl: '',
            excluded: true,
            sortOrder: photo.sortOrder || 0,
            maskRegions: [],
            reviewStatus: 'unreviewed',
            contentVersion: item.contentVersion || 1,
            hasPublicCopy: false
          };
        return {
          ...result,
          eligible: true,
          selected: image ? !image.excluded : false,
          caption: photo.caption || '',
          evidenceKind: photo.evidenceKind || '',
          stage: photo.stage,
          originalPreviewUrl: previewUrl
        };
      });
    return {
      caseId: item.id,
      orderId: item.orderId,
      contentVersion: item.contentVersion || 1,
      items: candidates,
      candidates,
      images: candidates
    };
  }

  async function readOriginal(photo, storeId) {
    if (!storage.isManagedKey(photo.url)) {
      throw serviceError(400, 'CASE_IMAGE_SOURCE_INVALID', '伪造或外部图片地址不能作为公开副本来源');
    }
    const key = storage.keyFromUrl(photo.url);
    // 复用私有原图的门店前缀与证件路径校验，防止数据库异常指向其他门店或证件。
    storage.signDownloadUrl(key, storeId);
    const image = await readSource(key, {});
    if (!image || !Buffer.isBuffer(image.buffer) || !image.buffer.length) {
      throw serviceError(404, 'CASE_IMAGE_SOURCE_NOT_FOUND', '原图不存在或无法读取');
    }
    return image.buffer;
  }

  async function mutate(caseId, auth, payload, mode) {
    payload = payload || {};
    const storeId = assertStore(auth && auth.storeId);
    const initial = await loadCase(db, caseId, storeId);
    const { photo, existing: initialExisting } = findPhoto(initial, payload, storeId);
    const explicitExpectedVersion = expectedVersionFrom(payload);
    const currentVersion = initial.contentVersion || 1;
    const expectedVersion = explicitExpectedVersion ?? currentVersion;
    const currentExcluded = initialExisting
      ? !!initialExisting.excluded
      : mode === 'regions' ? false : true;
    const targetExcluded = mode === 'exclude'
      ? true
      : mode === 'restore'
        ? false
        : normalizeExcluded(payload, currentExcluded);

    let requestedRegions = null;
    if (mode === 'regions') {
      const fallback = initialExisting ? initialExisting.maskRegions || [] : [];
      requestedRegions = regionsOf(payload, fallback);
    }
    const existingRegions = initialExisting ? safeExistingRegions(initialExisting) : null;
    if (initial.status === 'published') {
      // 完全相同的重试在下方按幂等结果返回；任何真实修改仍必须先撤回。
      const likelySame = !!initialExisting
        && initial.contentVersion === initialExisting.contentVersion
        && initialExisting.excluded === targetExcluded
        && (mode !== 'regions' || (
          initialExisting.publicKey
          && existingRegions !== null
          && JSON.stringify(existingRegions) === JSON.stringify(requestedRegions)
        ));
      if (!likelySame) {
        throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改图片');
      }
    }
    const requestedFormat = payload.outputFormat || payload.format;
    const outputFormat = String(requestedFormat
      || (initialExisting && initialExisting.publicKey && initialExisting.publicKey.endsWith('.png') ? 'png' : 'jpeg')
    ).toLowerCase();
    if (!['jpeg', 'jpg', 'png'].includes(outputFormat)) {
      throw serviceError(400, 'CASE_IMAGE_OUTPUT_FORMAT_INVALID', '公开副本仅支持 JPEG 或 PNG');
    }
    const expectedExtension = outputFormat === 'png' ? '.png' : '.jpg';
    const sameRequest = !!initialExisting
      && initial.contentVersion === initialExisting.contentVersion
      && initialExisting.excluded === targetExcluded
      && (mode !== 'regions' || (!!initialExisting.publicKey && (
        existingRegions !== null
        && JSON.stringify(existingRegions) === JSON.stringify(requestedRegions)
        && initialExisting.publicKey.endsWith(expectedExtension)
      )));
    if (sameRequest) return imageResult(initial, initialExisting, options);

    if (expectedVersionFrom(payload) !== null) assertExpectedVersion(initial, expectedVersion);
    let processed = null;
    if (mode === 'regions') {
      const regions = requestedRegions;
      const original = await readOriginal(photo, storeId);
      processed = await processCaseImage(original, {
        regions,
        outputFormat: payload.outputFormat || payload.format || 'jpeg'
      });
    }

    let saved = null;
    if (processed) {
      saved = await savePublic({
        storeId,
        caseId: initial.id,
        buffer: processed.buffer,
        contentType: processed.contentType
      });
    }

    return db.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT id FROM PublicCase WHERE id = ${initial.id} AND storeId = ${storeId} FOR UPDATE`;
      }
      const item = await loadCase(tx, initial.id, storeId);
      const { existing } = findPhoto(item, payload, storeId);
      const currentVersion = item.contentVersion || 1;
      const sameRegions = !processed || (
        safeExistingRegions(existing) !== null
        && JSON.stringify(safeExistingRegions(existing)) === JSON.stringify(processed.regions)
      );
      const desiredKey = saved ? saved.key : existing && existing.publicKey || null;
      const keyChanged = !!saved && (!existing || existing.publicKey !== desiredKey);
      const selectionChanged = !!existing && existing.excluded !== targetExcluded;
      const created = !existing;
      const changed = created || selectionChanged || keyChanged || !sameRegions;

      // 重试同一请求：即使案例版本已因本次成功而递增，也返回幂等结果，不再写版本/审计。
      if (!changed) {
        if (!existing.publicUrl && existing.publicKey) {
          // 只补派生展示地址，不推进内容版本；真实历史数据可能没有 publicUrl。
          const publicUrl = defaultPublicUrl(item.id, existing.id);
          await tx.caseImage.update({ where: { id: existing.id }, data: { publicUrl } });
          existing.publicUrl = publicUrl;
        }
        return imageResult(item, existing, options);
      }
      if (item.status === 'published') {
        throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改图片');
      }
      assertExpectedVersion(item, expectedVersion);

      const nextVersion = currentVersion + 1;
      const imageId = existing ? existing.id : crypto.randomUUID();
      const publicUrl = defaultPublicUrl(item.id, imageId);
      const now = new Date();
      const actorName = auth.actorName || auth.name || '';
      const caseData = {
        contentVersion: nextVersion,
        status: ['withdrawn', 'offline'].includes(item.status) ? 'draft' : item.status,
        reviewStatus: item.reviewStatus === 'unreviewed' ? 'unreviewed' : 'stale',
        latestReviewBatchId: null,
        reviewedAt: null,
        privacyPassed: false,
        privacyBlockReasons: ['公开图片或选择已修改，需对最新版本重新完成全部检测'],
        publishConfirmedAt: null,
        publishConfirmedById: null,
        publishConfirmedByName: null,
        confirmedContentVersion: null,
        lastEditedAt: now,
        lastEditedById: auth.employeeId || null,
        lastEditedByName: actorName
      };
      await tx.publicCase.update({ where: { id: item.id }, data: caseData });
      await tx.caseImage.updateMany({ where: { caseId: item.id }, data: { reviewStatus: 'stale' } });

      const sortOrder = existing
        ? existing.sortOrder || 0
        : Math.max(-1, ...(item.images || []).map((image) => image.sortOrder || 0)) + 1;
      const imageData = {
        sourcePhotoId: photo.id,
        excluded: targetExcluded,
        sortOrder,
        // 保存打码（哪怕没有框选）即表示店员已确认这张图可以公开。
        ...(mode === 'regions' ? { needsMask: false } : {}),
        ...(saved ? {
          publicKey: saved.key,
          publicUrl,
          maskRegions: processed.regions,
          status: 'processed'
        } : {}),
        contentVersion: nextVersion,
        reviewStatus: 'stale'
      };
      let image;
      if (existing) {
        image = await tx.caseImage.update({ where: { id: existing.id }, data: imageData });
      } else {
        image = await tx.caseImage.create({
          data: {
            id: imageId,
            caseId: item.id,
            ...imageData,
            publicKey: saved ? saved.key : null,
            publicUrl: saved ? publicUrl : null,
            maskRegions: saved ? processed.regions : (regionsOf(payload, [])),
            status: saved ? 'processed' : 'selected',
            reviewStatus: 'unreviewed'
          }
        });
      }
      if (tx.auditTrail) {
        await recordAudit(tx, {
          auth,
          orderId: item.orderId,
          action: mode === 'exclude' || mode === 'restore' ? 'case.image_selection_updated' : 'case.image_mask_saved',
          text: `案例图片 ${photo.id} 已${mode === 'exclude' ? '排除' : mode === 'restore' ? '恢复' : '生成安全公开副本'}，内容版本 v${nextVersion} 需重新检测`
        });
      }
      item.contentVersion = nextVersion;
      return imageResult(item, image, { ...options, changed: true });
    });
  }

  async function saveMaskRegions(caseId, auth, payload) {
    return mutate(caseId, auth, payload, 'regions');
  }

  async function regenerate(caseId, auth, payload) {
    return mutate(caseId, auth, payload || {}, 'regions');
  }

  async function setExcluded(caseId, auth, payload, excluded) {
    return mutate(caseId, auth, { ...(payload || {}), excluded }, excluded ? 'exclude' : 'restore');
  }

  async function excludeImage(caseId, auth, payload) {
    return setExcluded(caseId, auth, payload, true);
  }

  async function restoreImage(caseId, auth, payload) {
    return setExcluded(caseId, auth, payload, false);
  }

  // 车牌自动识别：只读原图给出候选打码区域，不写库、不生成公开副本、不推进内容版本。
  // 候选区域必须由店员在打码弹窗里核对、调整或撤销后保存才生效。
  async function detectPlates(caseId, auth, payload) {
    const storeId = assertStore(auth && auth.storeId);
    const item = await loadCase(db, caseId, storeId);
    const { photo, existing } = findPhoto(item, payload, storeId);
    if (item.status === 'published') {
      throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再修改图片');
    }
    const original = await readOriginal(photo, storeId);
    const detector = options.detectPlates || detectPlateRegions;
    const result = await detector(original);
    const regions = Array.isArray(result && result.regions) ? result.regions : [];
    return {
      caseId: item.id,
      imageId: existing ? existing.id : '',
      sourcePhotoId: photo.id,
      detected: !!(result && result.detected) && regions.length > 0,
      regions,
      width: Number(result && result.width) || 0,
      height: Number(result && result.height) || 0,
      reason: (result && result.reason) || '',
      notice: result && result.detected && regions.length
        ? '已自动识别车牌位置，请核对后保存；可调整或撤销'
        : '未识别到车牌，请手动框选需要遮挡的位置'
    };
  }

  function assertPublishedCase(caseItem, settings = {}) {
    const item = caseItem;
    const version = Number(item && item.contentVersion || 1);
    const publishedVersion = Number(item && item.publishedContentVersion);
    const visible = !!item
      && item.status === 'published'
      && !!item.publishedAt
      && Number.isInteger(publishedVersion)
      && publishedVersion === version;
    if (!visible) throw serviceError(404, 'PUBLIC_CASE_NOT_FOUND', '公开案例不存在或已下架');
    if (!item.store || item.store.status !== 'active') {
      throw serviceError(404, 'PUBLIC_CASE_NOT_FOUND', '公开案例不存在或已下架');
    }
    if (settings.requireCertification !== false) {
      if (!item.store.certification || item.store.certification.status !== 'approved') {
        throw serviceError(404, 'PUBLIC_CASE_NOT_FOUND', '公开案例不存在或已下架');
      }
    }
    return item;
  }

  async function getPublicImageForAnonymous(imageId, options = {}) {
    const id = cleanId(imageId, '图片');
    let image = options.image || null;
    let caseItem = options.caseItem || (image && image.case) || null;

    if (!image || !caseItem) {
      if (typeof db.caseImage.findUnique !== 'function') {
        throw serviceError(404, 'PUBLIC_IMAGE_NOT_FOUND', '公开图片不存在或已下架');
      }
      image = await db.caseImage.findUnique({
        where: { id },
        include: {
          case: {
            include: {
              store: { select: { status: true, certification: { select: { status: true } } } }
            }
          }
        }
      });
      caseItem = image && image.case;
    }
    if (!image || image.id !== id || image.excluded || !image.publicKey) {
      throw serviceError(404, 'PUBLIC_IMAGE_NOT_FOUND', '公开图片不存在或已下架');
    }

    if (typeof options.assertPublished === 'function') {
      const assertion = await options.assertPublished({ image, case: caseItem, caseItem, imageId: id });
      if (assertion === false || assertion === null || assertion === undefined) {
        throw serviceError(404, 'PUBLIC_CASE_NOT_FOUND', '公开案例不存在或已下架');
      }
      if (assertion !== true && typeof assertion === 'object') caseItem = assertion;
    } else {
      caseItem = assertPublishedCase(caseItem, options);
    }
    const imageCaseId = image.caseId || (image.case && image.case.id);
    if (!imageCaseId || !caseItem || imageCaseId !== caseItem.id || !caseItem.storeId) {
      throw serviceError(404, 'PUBLIC_IMAGE_NOT_FOUND', '公开图片不存在或已下架');
    }

    // 即使数据库中的 publicKey 被篡改成其他门店/案例，也不能借公开路由读取。
    storage.normalizePublicCaseKey(image.publicKey, {
      storeId: caseItem.storeId,
      caseId: caseItem.id
    });
    const key = String(image.publicKey).replace(/^storage:\/\//, '');
    const result = await readPublic(key, {
      storeId: caseItem.storeId,
      caseId: caseItem.id,
      process: options.process
    });
    return {
      ...result,
      cacheControl: 'no-store, max-age=0',
      cdnCacheControl: 'no-store'
    };
  }

  return {
    listCandidates,
    saveMaskRegions,
    generatePublicCopy: saveMaskRegions,
    regenerate,
    setExcluded,
    excludeImage,
    restoreImage,
    detectPlates,
    getPublicImageForAnonymous,
    readPublicImage: getPublicImageForAnonymous,
    assertPublishedCase,
    // 供主 agent 的现有公开服务在已加载 image/case 后复用，避免二次查询。
    readPublishedImageRecord(image, caseItem, readOptions = {}) {
      return getPublicImageForAnonymous(image.id, { ...readOptions, image, caseItem });
    }
  };
}

const defaultService = createCaseImageService(require('../lib/prisma'));

module.exports = {
  ...defaultService,
  generatePublicCopy: defaultService.saveMaskRegions,
  readPublicImage: defaultService.getPublicImageForAnonymous,
  createCaseImageService,
  isSourcePhotoAllowed,
  assertSourcePhoto,
  normalizeMaskRegions,
  defaultPublicUrl,
  FORBIDDEN_EVIDENCE
};
