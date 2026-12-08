const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_YEAR_CODES = 'ABCDEFGHJKLMNPRSTVWXY123456789';

function normalizeVin(value) {
  return String(value == null ? '' : value).replace(/[\s-]+/g, '').toUpperCase();
}

function isValidVin(value) {
  const vin = normalizeVin(value);
  return VIN_RE.test(vin) && VIN_YEAR_CODES.includes(vin[9]);
}

function formatVehicleModel(series, modelYear) {
  const name = String(series || '').trim();
  const year = String(modelYear || '').match(/(19|20)\d{2}/);
  if (!year) return name;
  if (/(19|20)\d{2}/.test(name)) return name;
  return [name, `${year[0]}款`].filter(Boolean).join(' ');
}

module.exports = {
  VIN_RE,
  normalizeVin,
  isValidVin,
  formatVehicleModel
};
