// 限制同一页面的并发上传；任务按照片 ID 去重，避免失败重试产生重复请求。
function createPhotoUploadQueue(handler, limit) {
  const concurrency = limit || 3;
  const pending = [];
  const queuedIds = new Set();
  let active = 0;
  let stopped = false;

  function drain() {
    while (!stopped && active < concurrency && pending.length) {
      const job = pending.shift();
      active += 1;
      Promise.resolve()
        .then(() => handler(job))
        .catch(() => null)
        .finally(() => {
          active -= 1;
          queuedIds.delete(job.id);
          drain();
        });
    }
  }

  return {
    enqueue(id, payload) {
      if (stopped || !id || queuedIds.has(id)) return false;
      queuedIds.add(id);
      pending.push(Object.assign({ id }, payload));
      drain();
      return true;
    },
    cancel(id) {
      const index = pending.findIndex((job) => job.id === id);
      if (index < 0) return false;
      pending.splice(index, 1);
      queuedIds.delete(id);
      return true;
    },
    clear() {
      stopped = true;
      pending.length = 0;
      queuedIds.clear();
    }
  };
}

module.exports = { createPhotoUploadQueue };
