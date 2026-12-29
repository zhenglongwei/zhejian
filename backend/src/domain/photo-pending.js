// 未保存照片口径：pendingRef 有值＝店员已上传但还没点保存。
// 车主端、单据、报告快照、照片统计与 AI 的正式证据计数一律只看意向为空的照片。
const PENDING_STAGES = new Set(['intake', 'inspect', 'teardown', 'repair', 'quality', 'completion', 'delivery']);

function isPendingPhoto(photo) {
  return !!(photo && String(photo.pendingRef || '').trim());
}

function committedPhotos(photos) {
  return (photos || []).filter((photo) => !isPendingPhoto(photo));
}

function pendingPhotos(photos) {
  return (photos || []).filter(isPendingPhoto);
}

// 无归属栏的节点（接车/竣工/交车）也要有非空意向，否则无法与已保存照片区分。
function nodePendingRef(stage) {
  return `node:${String(stage || '').trim() || 'general'}`;
}

module.exports = { PENDING_STAGES, isPendingPhoto, committedPhotos, pendingPhotos, nodePendingRef };
