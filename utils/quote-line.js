// 报价行数量与金额口径：数量最多两位小数（如机油 4.5 升），行金额按 单价（分）× 数量 四舍五入到分，前后端共用。
const UNIT_OPTIONS = ['升', '桶', '条', '面', '套', '次'];
const UNIT_MAX = 10;

// 规整数量：正数保留两位小数，其他返回 0。
function lineQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  return Math.round(qty * 100) / 100;
}

// 数量是否合法：大于 0 且最多两位小数（输入过程允许中间态由页面自己留给 qtyText）。
function isValidQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0) return false;
  return Math.abs(qty * 100 - Math.round(qty * 100)) < 1e-6;
}

// 行金额（分）：单价为分，数量允许两位小数，结果四舍五入到分。
function lineAmountCents(qty, priceCents) {
  const q = Number(qty) || 0;
  const p = Number(priceCents) || 0;
  if (q <= 0 || p <= 0) return 0;
  return Math.round(q * p);
}

// 数量展示：去掉无意义的小数零（4.5 →「4.5」，4.00 →「4」）。
function formatQtyText(qty) {
  const value = Number(qty);
  if (!Number.isFinite(value)) return '';
  return String(Math.round(value * 100) / 100);
}

// 配件型号选填；填了就要看得出具体型号。拒收「ll」「xx」「无」「暂无」「---」这类占位或乱敲值。
const PART_SPEC_PLACEHOLDER = /^(无|暂无|没有|未知|不详|none|null|undefined|n\/a|na|test|xxx+|[-_./\\—–]+)$/i;

function isValidPartModel(value) {
  const model = String(value == null ? '' : value).trim();
  if (!model) return true;
  if (model.length < 2 || model.length > 80) return false;
  if (PART_SPEC_PLACEHOLDER.test(model)) return false;
  if (/^(.)\1+$/u.test(model)) return false;
  if (!/[\p{L}\p{N}]/u.test(model)) return false;
  return true;
}

module.exports = {
  UNIT_OPTIONS,
  UNIT_MAX,
  lineQty,
  isValidQty,
  lineAmountCents,
  formatQtyText,
  isValidPartModel
};