const storage = require('./storage');

// 工单节点本地草稿：店员中途退出小程序后，回来能恢复未提交的填写内容。
// 每个节点（报价/施工/完工/结算/交车）独立一份草稿，按工单号隔离。
const VERSION = 2;

function draftKey(orderId, node) {
  return 'order_draft_' + node + '_' + orderId;
}

// 店员未保存的页面草稿是当前有效数据，服务端旧数据只是上一次提交基线：
// 只要未锁定、未结束且草稿存在就恢复，不因服务端 updatedAt 更新而整份丢弃本地未提交内容。
function shouldUseDraft(draft, order, locked) {
  if (!draft || !order) return false;
  if (locked) return false;
  if (order.deliveredAt || order.cancelledAt) return false;
  return true;
}

// 创建绑定到某个页面实例的草稿控制器。
// config:
//   node      节点名，用于区分 storage key
//   keys      需要缓存的页面 data 字段列表（顶层字段）
//   getOrder  返回当前 order（取 updatedAt 与结束状态）
//   isLocked  返回当前是否锁定/只读，锁定时不保存也不恢复
function create(page, config) {
  const node = config.node;
  const keys = config.keys || [];
  const getOrder = config.getOrder;
  const isLocked = config.isLocked;

  let timer = null;
  let lastSig = null;

  const snapshot = () => {
    if (config.customSnapshot) return config.customSnapshot();
    const snap = {};
    keys.forEach((k) => { snap[k] = page.data[k]; });
    return snap;
  };

  const isEmptySnap = (snap) => snap == null || (typeof config.isSnapshotEmpty === 'function' && config.isSnapshotEmpty(snap));
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!page.data.orderId) return;
    if (isLocked && isLocked()) return;
    const snap = snapshot();
    if (isEmptySnap(snap)) {
      lastSig = null;
      storage.remove(draftKey(page.data.orderId, node));
      return;
    }
    const sig = JSON.stringify(snap);
    if (sig === lastSig) return;
    lastSig = sig;
    const order = getOrder ? getOrder() : null;
    storage.set(draftKey(page.data.orderId, node), {
      version: VERSION,
      savedAt: Date.now(),
      serverUpdatedAt: order ? order.updatedAt : null,
      payload: snap
    });
  };

  return {
    // 防抖保存（输入过程中调用）
    schedule() {
      if (!page.data.orderId) return;
      if (isLocked && isLocked()) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, 300);
    },
    // 立即保存（onUnload 兜底）
    flush,
    // 清除草稿（保存到服务端成功后调用）
    clear() {
      if (timer) { clearTimeout(timer); timer = null; }
      lastSig = null;
      if (page.data.orderId) storage.remove(draftKey(page.data.orderId, node));
    },
    // 读取原始草稿对象（含 payload / serverUpdatedAt），自定义合并时用
    read() {
      if (!page.data.orderId) return null;
      const d = storage.get(draftKey(page.data.orderId, node), null);
      return (d && d.version === VERSION) ? d : null;
    },
    shouldUse(draft, order) {
      return shouldUseDraft(draft, order, isLocked ? isLocked() : false);
    },
    // 简单字段页面：把草稿 payload 的值覆盖回 page.data，返回是否恢复了内容。
    // 恢复后同步签名，避免被当成新变更立即重写。
    apply(keysToApply) {
      const draft = this.read();
      const order = getOrder ? getOrder() : null;
      if (!this.shouldUse(draft, order)) return false;
      const payload = draft.payload || {};
      const patch = {};
      (keysToApply || keys).forEach((k) => {
        if (payload[k] !== undefined) patch[k] = payload[k];
      });
      if (Object.keys(patch).length) page.setData(patch);
      lastSig = JSON.stringify(snapshot());
      return true;
    },
    // 自定义合并后调用，同步签名避免无意义重写
    markApplied() {
      lastSig = JSON.stringify(snapshot());
    }
  };
}

module.exports = { create, draftKey, VERSION, shouldUseDraft };
