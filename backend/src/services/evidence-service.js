const crypto = require('crypto');
const { badRequest } = require('../lib/http-error');
const { isPendingPhoto } = require('../domain/photo-pending');

const PHOTO_CAPTIONS = {
  before: '施工前留证',
  old_part: '旧件留证',
  new_part: '新件与配件信息留证',
  assembly: '装配过程留证',
  torque: '扭矩记录留证',
  finish: '完工留证',
  work_result: '完工与新件标识留证',
  quality: '检验照片留证',
  certificate: '竣工出厂合格证留档',
  delivery: '最终车况与交接留证',
  dashboard: '交车里程与油量留证',
  belongings: '随车物品交接留证'
};

function inNodeScope(photo, options = {}) {
  if (!photo) return false;
  if (options.stage && (photo.stage || 'intake') !== options.stage) return false;
  if (Array.isArray(options.stages) && options.stages.length && !options.stages.includes(photo.stage || 'intake')) return false;
  return true;
}

// 上传即登记的未保存行：带 id 直接认（但必须属于目标节点）；没带 id 时同节点同 URL 唯一才认，避免认错项。
function findPendingPhoto(order, input, options = {}) {
  const photos = order.photos || [];
  if (input.id) {
    const byId = photos.find((photo) => photo.id === input.id);
    if (!byId || !isPendingPhoto(byId)) return null;
    if (!inNodeScope(byId, options)) {
      throw badRequest('未保存照片不属于当前节点，请刷新页面后重试');
    }
    return byId;
  }
  const candidates = photos.filter((photo) => isPendingPhoto(photo) && photo.url === input.url && inNodeScope(photo, options));
  return candidates.length === 1 ? candidates[0] : null;
}

// 节点证据采用追加语义：已有图片只校验归属，不允许借重复提交改 URL、换项目或删除。
// 未保存照片（意向有值）在这里就地转正：写归属、清空意向，不新建行。
async function appendNodePhotos(tx, order, inputPhotos, options = {}) {
  const photos = Array.isArray(inputPhotos) ? inputPhotos : [];
  const saved = [];
  for (const input of photos) {
    if (!input.url) throw badRequest('有图片尚未上传成功，请等待上传或删除后重试');
    const evidenceKind = input.evidenceKind || options.evidenceKind;
    if (!PHOTO_CAPTIONS[evidenceKind]) throw badRequest('照片用途不正确');
    const pending = findPendingPhoto(order, input, options);

    if (input.id && !pending) {
      const existing = (order.photos || []).find((photo) => photo.id === input.id);
      if (!existing) throw badRequest('图片不存在或不属于本维修单');
      if (!inNodeScope(existing, options)) throw badRequest('不能把其他节点的照片归到当前节点');
      if (options.workId && existing.workId && existing.workId !== options.workId) {
        throw badRequest('不能把其他施工项目的照片移到当前项目');
      }
      saved.push(existing);
      continue;
    }

    const caption = String(input.caption || '').trim() || PHOTO_CAPTIONS[evidenceKind];
    const bodyPart = input.bodyPart !== undefined
      ? (input.bodyPart || '')
      : (options.bodyPart !== undefined ? (options.bodyPart || '') : (pending && pending.bodyPart || ''));

    if (pending) {
      const updated = await tx.photo.update({
        where: { id: pending.id },
        data: {
          stage: options.stage || pending.stage,
          evidenceKind,
          workId: options.workId || null,
          caption,
          captionStatus: 'confirmed',
          captionSource: 'manual',
          pendingRef: null,
          bodyPart
        }
      });
      Object.assign(pending, updated);
      saved.push(pending);
      continue;
    }

    // 保存响应丢失后重试时，同一上传文件的 URL 不变；按工单+项目+用途+URL 去重。
    const duplicated = (order.photos || []).some((photo) => {
      if (isPendingPhoto(photo)) return false;
      return photo.url === input.url
        && photo.stage === options.stage
        && (photo.workId || null) === (options.workId || null)
        && (photo.evidenceKind || '') === evidenceKind;
    });
    if (duplicated) {
      const same = (order.photos || []).find((photo) => !isPendingPhoto(photo)
        && photo.url === input.url && photo.stage === options.stage
        && (photo.workId || null) === (options.workId || null) && (photo.evidenceKind || '') === evidenceKind);
      if (same) saved.push(same);
      continue;
    }
    const photo = await tx.photo.create({
      data: {
        id: `p_${crypto.randomUUID()}`,
        orderId: order.id,
        url: input.url,
        caption,
        captionStatus: 'confirmed',
        captionSource: 'manual',
        stage: options.stage,
        evidenceKind,
        workId: options.workId || null,
        bodyPart,
        sortOrder: Math.max(-1, ...(order.photos || []).map((item) => item.sortOrder || 0)) + saved.length + 1
      }
    });
    saved.push(photo);
    if (!order.photos.some((entry) => entry.id === photo.id)) order.photos.push(photo);
  }
  return saved;
}

module.exports = { appendNodePhotos, PHOTO_CAPTIONS };
