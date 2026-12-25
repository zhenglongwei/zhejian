const PREFIX = 'zj:';

function get(key, fallback) {
  try {
    const value = wx.getStorageSync(PREFIX + key);
    return value === '' || value === undefined ? fallback : value;
  } catch (error) {
    return fallback;
  }
}

function set(key, value) {
  try {
    wx.setStorageSync(PREFIX + key, value);
  } catch (error) {
    // 本地缓存失败不阻塞业务，后续由接口层兜底。
  }
}

// 大块缓存（如预检草稿）用异步写，避免同步写盘卡住输入。
function setAsync(key, value) {
  try {
    const task = wx.setStorage({ key: PREFIX + key, data: value });
    if (task && typeof task.catch === 'function') task.catch(() => {});
  } catch (error) {
    // ignore
  }
}

function remove(key) {
  try {
    wx.removeStorageSync(PREFIX + key);
  } catch (error) {
    // ignore
  }
}

module.exports = { get, set, setAsync, remove };
