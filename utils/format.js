const { lineAmountCents } = require('./quote-line');

function pad2(value) {
  return value < 10 ? '0' + value : '' + value;
}

function formatMoney(cents) {
  const value = Math.round(Number(cents) || 0) / 100;
  const rounded = Math.round(value);
  const hasDecimals = Math.abs(value - rounded) > 0.001;
  const parts = (hasDecimals ? value.toFixed(2) : String(rounded)).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return '¥' + parts.join('.');
}

function formatDate(timestamp, withTime) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  const date = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  if (!withTime) return date;
  return date + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function formatRelative(timestamp) {
  if (!timestamp) return '';
  const diff = Date.now() - timestamp;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff < 48 * 60 * 60 * 1000) return '昨天';
  return formatDate(timestamp);
}

function maskPhone(phone) {
  if (!phone) return '';
  const value = String(phone);
  if (value.length < 7) return value;
  return value.slice(0, 3) + '****' + value.slice(-4);
}

function sumLines(lines) {
  return (lines || []).reduce((total, line) => {
    return total + lineAmountCents(line && line.qty, line && (line.price !== undefined ? line.price : line.priceCents));
  }, 0);
}

module.exports = {
  pad2,
  formatMoney,
  formatDate,
  formatRelative,
  maskPhone,
  sumLines
};
