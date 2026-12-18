window.CASE_API_BASE = '/m0-api/api/v1/public';
window.caseApi = async function (path) {
  const response = await fetch(window.CASE_API_BASE + path, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const error = new Error(body && body.message || '公开案例不存在或已下架');
    error.status = response.status;
    throw error;
  }
  return body && body.data ? body.data : body;
};
window.escapeHtml = function (value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
};
