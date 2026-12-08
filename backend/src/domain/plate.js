function normalizePlate(value) {
  const plate = String(value == null ? '' : value)
    .trim()
    .toUpperCase()
    .replace(/[\s·.]/g, '');
  const match = plate.match(/^([\u4e00-\u9fa5][A-Z])([A-Z0-9]{5,6})$/);
  return match ? `${match[1]}·${match[2]}` : plate;
}

module.exports = { normalizePlate };
