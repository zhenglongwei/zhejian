// 页面未保存照片辅助：本地预览键与服务端 Photo.id 分开存，避免把本地临时 id 当照片主键。
const CERTIFICATE_PENDING_REF = 'node:completion:certificate';
const DELIVERY_PENDING_REF = 'node:delivery';

function itemPendingRef(value, fallbackStage) {
  const text = String(value || '').trim();
  return text || ('node:' + String(fallbackStage || 'inspect'));
}

function serverPhotoId(photo) {
  if (!photo) return '';
  return String(photo.photoId || '').trim();
}

function fromServerPending(photo, localPrefix) {
  const cleanCaption = photo.caption && photo.caption !== '待配文' ? photo.caption : '';
  return {
    id: (localPrefix || 'srv_pending_') + photo.id,
    photoId: photo.id,
    pendingRef: photo.pendingRef || '',
    url: photo.url || '',
    previewUrl: photo.previewUrl || photo.url || '',
    caption: cleanCaption,
    stage: photo.stage || '',
    bodyPart: photo.bodyPart || '',
    evidenceKind: photo.evidenceKind || '',
    isNew: true,
    saved: false,
    uploading: false,
    uploadError: false
  };
}

function mergePhotos(localPhotos, incomingPhotos) {
  const result = Array.isArray(localPhotos) ? localPhotos.slice() : [];
  const seenIds = new Set(result.map((photo) => photo && photo.photoId).filter(Boolean));
  const seenUrls = new Set(result.map((photo) => photo && photo.url).filter(Boolean));
  (Array.isArray(incomingPhotos) ? incomingPhotos : []).forEach((photo) => {
    if (!photo || !photo.url) return;
    if ((photo.photoId && seenIds.has(photo.photoId)) || seenUrls.has(photo.url)) return;
    result.push(photo);
    if (photo.photoId) seenIds.add(photo.photoId);
    seenUrls.add(photo.url);
  });
  return result;
}

module.exports = {
  CERTIFICATE_PENDING_REF,
  DELIVERY_PENDING_REF,
  itemPendingRef,
  serverPhotoId,
  fromServerPending,
  mergePhotos
};
