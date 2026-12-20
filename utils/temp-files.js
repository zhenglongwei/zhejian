// 临时文件治理：选图 / 拍照产生的临时图片（wxfile://tmp）在上传成功后必须删除，
// 否则会一直占用用户存储；开发者工具模拟器上更快写满配额（报 the maximum size of the file storage limit is exceeded）。
// 注意：只动临时目录，绝不碰用户目录（wxfile://usr / http://usr），测试脚本写进去的素材也在用户目录。

const TEMP_ROOTS = ['wxfile://tmp', 'http://tmp'];

function isTempPath(path) {
  const value = String(path || '');
  return TEMP_ROOTS.some((root) => value === root || value.indexOf(root + '/') === 0);
}

function manager() {
  try {
    return wx.getFileSystemManager();
  } catch (error) {
    return null;
  }
}

function exists(path) {
  const fsm = manager();
  if (!fsm || !path) return false;
  try {
    fsm.accessSync(path);
    return true;
  } catch (error) {
    return false;
  }
}

// 上传成功后调用：只删临时目录里的文件；删除失败（模拟器会拒绝）不影响业务。
function removeTempFile(path) {
  if (!isTempPath(path)) return false;
  const fsm = manager();
  if (!fsm) return false;
  try {
    fsm.unlinkSync(path);
    return true;
  } catch (error) {
    return false;
  }
}

function listTempFiles() {
  const fsm = manager();
  if (!fsm) return [];
  const seen = new Set();
  const files = [];
  TEMP_ROOTS.forEach((root) => {
    let names = [];
    try {
      names = fsm.readdirSync(root) || [];
    } catch (error) {
      return;
    }
    names.forEach((name) => {
      const full = root + '/' + name;
      if (seen.has(full)) return;
      seen.add(full);
      try {
        const stat = fsm.statSync(full);
        if (stat && typeof stat.isDirectory === 'function' && stat.isDirectory()) return;
        files.push({
          path: full,
          size: stat.size || 0,
          // 微信返回的是秒级时间戳，统一换算成毫秒
          mtime: stat.lastModifiedTime ? stat.lastModifiedTime * 1000 : 0
        });
      } catch (error) {
        // 读不到就跳过，不影响其余文件
      }
    });
  });
  return files;
}

// 从本地缓存里找出草稿仍然引用的临时文件路径，避免清理把「待恢复的未上传照片」删掉。
function collectDraftTempPaths(readValue) {
  const read = readValue || ((key) => {
    try {
      return wx.getStorageSync(key);
    } catch (error) {
      return '';
    }
  });
  let keys = [];
  try {
    keys = (wx.getStorageInfoSync && wx.getStorageInfoSync().keys) || [];
  } catch (error) {
    keys = [];
  }
  const paths = [];
  const pattern = /(wxfile:\/\/tmp|http:\/\/tmp)\/[^"\\]+/g;
  keys.forEach((key) => {
    let raw = '';
    try {
      raw = JSON.stringify(read(key) || '');
    } catch (error) {
      raw = '';
    }
    const matches = raw.match(pattern);
    if (matches) matches.forEach((item) => paths.push(item));
  });
  return paths;
}

// 删除没有被草稿引用的临时文件。maxAgeMs > 0 时只删早于该时长的文件。
function pruneTempFiles(keepPaths, options) {
  const opts = options || {};
  const keep = new Set((keepPaths || []).map((item) => String(item || '')));
  const maxAgeMs = opts.maxAgeMs || 0;
  const now = Date.now();
  const result = { removed: 0, failed: 0, kept: 0, bytes: 0 };
  listTempFiles().forEach((file) => {
    if (keep.has(file.path)) {
      result.kept += 1;
      return;
    }
    if (maxAgeMs > 0 && file.mtime && now - file.mtime < maxAgeMs) {
      result.kept += 1;
      return;
    }
    if (removeTempFile(file.path)) {
      result.removed += 1;
      result.bytes += file.size;
    } else {
      result.failed += 1;
    }
  });
  return result;
}

module.exports = { isTempPath, exists, removeTempFile, listTempFiles, collectDraftTempPaths, pruneTempFiles };
