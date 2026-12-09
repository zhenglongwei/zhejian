const crypto = require('crypto');
const { badRequest } = require('../lib/http-error');

const PHOTO_CAPTIONS = {
  before: '施工前留证',
  old_part: '旧件留证',
  new_part: '新件与配件信息留证',
  assembly: '装配过程留证',
  torque: '扭矩记录留证',
  finish: '完工留证',
  quality: '质检验证留证',
  certificate: '竣工出厂合格证留档',
  delivery: '最终车况与交接留证',
  dashboard: '交车里程与油量留证',
  belongings: '随车物品交接留证'
};

// 节点证据采用追加语义：已有图片只校验归属，不允许借重复提交改 URL、换项目或删除。
async function appendNodePhotos(tx, order, inputPhotos, options) {
  const photos = Array.isArray(inputPhotos) ? inputPhotos : [];
  const created = [];
  for (const input of photos) {
    if (!input.url) throw badRequest('有图片尚未上传成功，请等待上传或删除后重试');
    if (input.id) {
      const existing = order.photos.find((photo) => photo.id === input.id);
      if (!existing) throw badRequest('图片不存在或不属于本维修单');
      if (options.workId && existing.workId !== options.workId) {
        throw badRequest('不能把其他施工项目的照片移到当前项目');
      }
      continue;
    }
    const evidenceKind = input.evidenceKind || options.evidenceKind;
    if (!PHOTO_CAPTIONS[evidenceKind]) throw badRequest('照片用途不正确');
    // 保存响应丢失后重试时，同一上传文件的 URL 不变；按工单+项目+用途+URL 去重。
    const duplicated = order.photos.some((photo) => {
      return photo.url === input.url
        && photo.stage === options.stage
        && (photo.workId || null) === (options.workId || null)
        && (photo.evidenceKind || '') === evidenceKind;
    });
    if (duplicated) continue;
    const caption = String(input.caption || '').trim() || PHOTO_CAPTIONS[evidenceKind];
    const photo = await tx.photo.create({
      data: {
        id: `p_${crypto.randomUUID()}`,
        orderId: order.id,
        url: input.url,
        caption,
        captionStatus: 'confirmed',
        stage: options.stage,
        evidenceKind,
        workId: options.workId || null,
        bodyPart: options.bodyPart || '',
        sortOrder: Math.max(-1, ...order.photos.map((item) => item.sortOrder || 0)) + created.length + 1
      }
    });
    created.push(photo);
    order.photos.push(photo);
  }
  return created;
}

module.exports = { appendNodePhotos, PHOTO_CAPTIONS };
