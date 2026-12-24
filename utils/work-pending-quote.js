const storage = require('./storage');

// 施工页新建、尚未走增项报价的临时项目：只在本机保存，报价发出后才在服务端生效。
const VERSION = 1;
const MAX_ITEMS = 20;
const NAME_MAX = 120;
const DESC_MAX = 300;
const CAPTION_MAX = 500;

function keyOf(orderId) {
  return 'work_pending_quote_' + String(orderId || '');
}

function clean(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function newKey() {
  return 'wn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const photo = raw.photo && typeof raw.photo === 'object' ? raw.photo : {};
  const url = String(photo.url || '').trim();
  if (!url) return null;
  const key = clean(raw.key, 80) || newKey();
  const name = clean(raw.name, NAME_MAX);
  const description = clean(raw.description, DESC_MAX);
  return {
    key,
    name,
    description,
    createdAt: Number(raw.createdAt) || Date.now(),
    photo: {
      clientId: clean(photo.clientId, 100) || key,
      url,
      previewUrl: String(photo.previewUrl || ''),
      caption: clean(photo.caption || description || name || '施工照片', CAPTION_MAX)
    }
  };
}

function list(orderId) {
  const stored = storage.get(keyOf(orderId), null);
  const items = stored && stored.version === VERSION && Array.isArray(stored.items) ? stored.items : [];
  return items.map(normalizeItem).filter(Boolean).slice(0, MAX_ITEMS);
}

function saveAll(orderId, items) {
  const normalized = (Array.isArray(items) ? items : []).map(normalizeItem).filter(Boolean).slice(0, MAX_ITEMS);
  if (!normalized.length) {
    storage.remove(keyOf(orderId));
    return [];
  }
  storage.set(keyOf(orderId), { version: VERSION, savedAt: Date.now(), items: normalized });
  return normalized;
}

function add(orderId, item) {
  const normalized = normalizeItem(item);
  if (!normalized) return list(orderId);
  return saveAll(orderId, list(orderId).concat([normalized]));
}

function remove(orderId, key) {
  return saveAll(orderId, list(orderId).filter((item) => item.key !== key));
}

function update(orderId, key, patch) {
  return saveAll(orderId, list(orderId).map((item) => {
    if (item.key !== key) return item;
    return normalizeItem(Object.assign({}, item, patch, {
      photo: Object.assign({}, item.photo, (patch && patch.photo) || {})
    })) || item;
  }));
}

function find(orderId, key) {
  return list(orderId).find((item) => item.key === key) || null;
}

function fromTray(source) {
  const input = source || {};
  const description = clean(input.description, DESC_MAX);
  const suggestedName = clean(input.suggestedName, NAME_MAX);
  const caption = clean(input.caption || description || suggestedName || '施工照片', CAPTION_MAX);
  return normalizeItem({
    key: newKey(),
    name: suggestedName,
    description,
    createdAt: Date.now(),
    photo: {
      clientId: input.clientId,
      url: input.url,
      previewUrl: input.previewUrl,
      caption
    }
  });
}

module.exports = {
  VERSION,
  MAX_ITEMS,
  keyOf,
  list,
  saveAll,
  add,
  remove,
  update,
  find,
  fromTray
};
