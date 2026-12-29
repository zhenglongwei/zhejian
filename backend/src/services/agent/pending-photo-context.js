// AI 读取「已上传未点保存」照片的口径：单独列出、标明非正式证据，并限量把画面真正喂给多模态模型。
const storage = require('../storage-service');
const { pendingPhotos } = require('../../domain/photo-pending');

const NODE_STAGES = {
  precheck: ['intake', 'inspect'],
  quote: ['inspect', 'teardown'],
  teardown: ['teardown'],
  work: ['repair'],
  quality: ['quality'],
  completion: ['quality', 'completion'],
  settlement: [],
  delivery: ['delivery'],
  case: []
};

const DEFAULT_VISION_LIMIT = 6;
const DEFAULT_LIST_LIMIT = 40;

function stagesForNode(node) {
  return NODE_STAGES[node] || NODE_STAGES.precheck;
}

function newestFirst(photos) {
  return (photos || []).slice().sort((a, b) => {
    const ta = a && a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tb = b && b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return tb - ta;
  });
}

function forNode(order, node) {
  const stages = stagesForNode(node);
  return newestFirst(pendingPhotos(order && order.photos).filter((photo) => {
    if (!stages.length) return false;
    return stages.includes(photo.stage || 'intake');
  }));
}

function photoMeta(photo) {
  return {
    id: photo.id,
    url: photo.url,
    stage: photo.stage || '',
    pendingRef: photo.pendingRef || '',
    bodyPart: photo.bodyPart || '',
    evidenceKind: photo.evidenceKind || '',
    caption: photo.caption && photo.caption !== '待配文' ? photo.caption : '',
    isFormalEvidence: false,
    evidenceNote: '未保存照片，不算正式证据'
  };
}

function listForNode(order, node, limit = DEFAULT_LIST_LIMIT) {
  const all = forNode(order, node);
  const max = Math.max(1, Number(limit) || DEFAULT_LIST_LIMIT);
  return {
    pendingPhotoCount: all.length,
    pendingPhotos: all.slice(0, max).map(photoMeta)
  };
}

function allForOrder(order, limit = DEFAULT_LIST_LIMIT) {
  const all = newestFirst(pendingPhotos(order && order.photos));
  return {
    pendingPhotoCount: all.length,
    pendingPhotos: all.slice(0, Math.max(1, Number(limit) || DEFAULT_LIST_LIMIT)).map(photoMeta)
  };
}

// 读取服务端压缩图；读取失败只跳过该张，不让整次 AI 问答失败。
async function loadVisionPhotos(order, node, reader, limit = DEFAULT_VISION_LIMIT) {
  const all = forNode(order, node);
  const selected = all.slice(0, Math.max(1, Number(limit) || DEFAULT_VISION_LIMIT));
  const loaded = [];
  for (const photo of selected) {
    if (!storage.isManagedKey(photo.url)) continue;
    try {
      const file = await reader(storage.keyFromUrl(photo.url), { process: storage.AI_INPUT_PROCESS });
      if (file && file.buffer && file.buffer.length) {
        loaded.push({ photo, buffer: file.buffer, contentType: file.contentType || 'image/jpeg' });
      }
    } catch (error) {
      console.warn('[agent] pending photo read failed');
    }
  }
  return { loaded, total: all.length };
}

function appendToUserMessage(message, visionResult) {
  if (!message || !visionResult || (!visionResult.total)) return message;
  const original = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : (Array.isArray(message.content) ? message.content.slice() : []);
  const attachedCount = visionResult.loaded.length;
  const unshown = Math.max(0, visionResult.total - attachedCount);
  original.push({
    type: 'text',
    text: `当前节点另有 ${visionResult.total} 张店员已上传但尚未点保存的照片（不算正式证据）。` +
      (attachedCount ? `下面附上其中 ${attachedCount} 张压缩画面，每张图前的文字给出它的照片 id 和照片地址。` : '本轮未能读出可展示的画面。') +
      (unshown > 0 ? `另有 ${unshown} 张超出单次 ${DEFAULT_VISION_LIMIT} 张附图上限或暂不可读，未随本轮附图；可通过只读工具的未保存照片清单查看其编号与地址。` : '') +
      '这些照片可直接用于分析诊断，但绝不能说成已保存留证；只有店员明确要求归入某项或保存时才用写工具绑定。'
  });
  for (const item of visionResult.loaded) {
    const photo = item.photo;
    original.push({
      type: 'text',
      text: `未保存照片（不算正式证据）id=${photo.id}；url=${photo.url}；stage=${photo.stage || ''}；意向位置=${photo.pendingRef || ''}${photo.evidenceKind ? `；用途=${photo.evidenceKind}` : ''}：`
    });
    original.push({
      type: 'image_url',
      image_url: { url: `data:${item.contentType};base64,${item.buffer.toString('base64')}` }
    });
  }
  return { role: 'user', content: original };
}

module.exports = {
  DEFAULT_VISION_LIMIT,
  forNode,
  listForNode,
  allForOrder,
  loadVisionPhotos,
  appendToUserMessage
};
