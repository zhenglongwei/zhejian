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

function remove(key) {
  try {
    wx.removeStorageSync(PREFIX + key);
  } catch (error) {
    // ignore
  }
}

module.exports = { get, set, remove };
