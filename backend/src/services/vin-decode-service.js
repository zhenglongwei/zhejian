const prisma = require('../lib/prisma');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const { normalizeVin, isValidVin, formatVehicleModel } = require('../domain/vin');
const { normalizeFuelType } = require('../../../constants/vehicle-precheck');

const MSG_INVALID_VIN = '请输入 17 位有效车架号（不含 I、O、Q）';
const MSG_EMPTY = '未解析到车型，请手工填写品牌与车型';
const MSG_NOT_CONFIGURED = '车型解析服务尚未配置，请手工填写品牌与车型';
const MSG_UNAVAILABLE = '车型解析服务暂时不可用，请稍后重试或手工填写品牌与车型';

// 云市场字段命名不统一（本家返回 enginemodel / fueltype 全小写，文档示例是 engine_model / fuel_type），
// 比对键名时统一忽略大小写与下划线/连字符，避免换一种写法就整列漏解析。
function normalizeKey(key) {
  return String(key == null ? '' : key).toLowerCase().replace(/[_\-\s]/g, '');
}

function pickFirst(object, keys) {
  if (!isPlainObject(object)) return '';
  const ownKeys = Object.keys(object);
  const normalizedOwn = ownKeys.map((own) => ({ key: own, norm: normalizeKey(own) }));
  for (const wanted of keys) {
    const target = normalizeKey(wanted);
    for (const entry of normalizedOwn) {
      if (entry.norm !== target) continue;
      const value = object[entry.key];
      if (value != null && typeof value !== 'object' && String(value).trim()) {
        return String(value).trim();
      }
    }
  }
  return '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectCandidateNodes(raw) {
  const nodes = [];
  const seen = new Set();
  const queue = [raw];

  function push(value) {
    if (!isPlainObject(value) || seen.has(value)) return;
    seen.add(value);
    nodes.push(value);
    queue.push(value);
  }

  push(raw);
  while (queue.length) {
    const current = queue.shift();
    for (const value of Object.values(current)) {
      if (isPlainObject(value)) {
        push(value);
      } else if (Array.isArray(value)) {
        value.slice(0, 5).forEach((item) => {
          if (isPlainObject(item)) push(item);
        });
      }
    }
  }
  return nodes;
}

function pickAcross(nodes, keys) {
  for (const node of nodes) {
    const value = pickFirst(node, keys);
    if (value) return value;
  }
  return '';
}

function splitNameParts(name) {
  const text = String(name || '').trim().replace(/\s+/g, ' ');
  const yearMatch = text.match(/(19|20)\d{2}/);
  const modelYear = yearMatch ? yearMatch[0] : '';
  const withoutYear = text.replace(/(19|20)\d{2}\s*款?/g, ' ').replace(/\s+/g, ' ').trim();
  const parts = withoutYear.split(/[\s/|·]+/).filter(Boolean);
  return {
    brand: parts[0] || '',
    series: parts[1] || parts[0] || '',
    modelYear
  };
}

function mapAliyunVinResult(raw) {
  const nodes = collectCandidateNodes(raw || {});
  const fields = {
    brand: ['brand', 'Brand', 'brand_name', 'brandName', 'carBrand', 'car_brand', '品牌'],
    series: ['series', 'Series', 'series_name', 'seriesName', 'carSeries', 'car_series', 'classis', '车系', 'typename', 'typeName', 'groupname', 'groupName', 'group_name', 'vehicleName', 'carType', 'car_type', '车型'],
    modelYear: ['modelYear', 'model_year', 'year', 'Year', 'yeartype', 'yearType', 'year_type', '年份', '年款', 'produceYear', 'produce_year'],
    engineModel: ['engineModel', 'engine_model', 'enginemodel', 'engineNumber', 'engineNo', 'engineName', 'engineType', 'engine_type', 'engineCode', 'engine_code', '发动机型号', '发动机'],
    chassisCode: ['chassisCode', 'chassis_code', 'chassisModel', 'chassis_model', 'chassis', '底盘型号', '底盘代号'],
    displacement: ['displacement', 'Displacement', 'displacementText', 'capacity', '排量'],
    gearbox: ['gearbox', 'gearBox', 'gearbox_type', 'gearType', 'gear_type', 'transmission', 'gearboxType', 'transmissionType', '变速箱', '变速箱类型'],
    fuelType: ['fuelType', 'energyType', 'fuel_type', 'energy_type', 'fuelTypeName', 'energyTypeName', 'fuel', '能源类型', '燃料类型', '燃油类型'],
    fullName: ['name', 'Name', 'carName', 'car_name', 'title', '车型名称', 'modelName', 'model_name']
  };

  let brand = pickAcross(nodes, fields.brand);
  let series = pickAcross(nodes, fields.series);
  let modelYear = pickAcross(nodes, fields.modelYear);
  const engineModel = pickAcross(nodes, fields.engineModel);
  const chassisCode = pickAcross(nodes, fields.chassisCode);
  const displacement = pickAcross(nodes, fields.displacement);
  const gearbox = pickAcross(nodes, fields.gearbox);
  const fuelTypeRaw = pickAcross(nodes, fields.fuelType);
  let fullName = pickAcross(nodes, fields.fullName);

  if ((!brand || !series) && fullName) {
    const parts = splitNameParts(fullName);
    if (!brand) brand = parts.brand;
    if (!series) series = parts.series;
    if (!modelYear) modelYear = parts.modelYear;
  }

  if (!series && !fullName) {
    const rawModel = pickAcross(nodes, ['model', 'Model', 'vehicleModel', 'vehicle_model']);
    if (rawModel) {
      fullName = rawModel;
      const parts = splitNameParts(rawModel);
      series = parts.series || rawModel;
      if (!brand && parts.brand !== series) brand = parts.brand;
      if (!modelYear) modelYear = parts.modelYear;
    }
  }

  const yearOnly = String(modelYear || '').match(/(19|20)\d{2}/);
  modelYear = yearOnly ? yearOnly[0] : '';
  series = String(series || '').trim();
  brand = String(brand || '').trim();

  return {
    brand,
    series,
    modelYear,
    engineModel,
    chassisCode,
    displacement,
    gearbox,
    fuelType: fuelTypeRaw ? normalizeFuelType(fuelTypeRaw) : '',
    model: formatVehicleModel(series, modelYear)
  };
}

function decodeResult(vin, vehicle, source) {
  return {
    vin,
    brand: vehicle.brand || '',
    model: vehicle.model || formatVehicleModel(vehicle.series, vehicle.modelYear),
    series: vehicle.series || '',
    modelYear: vehicle.modelYear || '',
    engineModel: vehicle.engineModel || '',
    chassisCode: vehicle.chassisCode || '',
    displacement: vehicle.displacement || '',
    gearbox: vehicle.gearbox || '',
    fuelType: vehicle.fuelType ? normalizeFuelType(vehicle.fuelType) : '',
    source
  };
}

function localVehicleResult(vin, vehicle) {
  const model = String(vehicle.model || '').trim();
  const yearMatch = model.match(/(19|20)\d{2}/);
  const modelYear = yearMatch ? yearMatch[0] : '';
  const series = modelYear
    ? model.replace(new RegExp(`${modelYear}\\s*款?`), '').trim()
    : model;
  return decodeResult(vin, { ...vehicle, series, modelYear }, 'local');
}

function isSuccessCode(body) {
  if (!body || typeof body !== 'object') return true;
  if (body.success === false || body.Success === false) return false;
  const code = body.error_code ?? body.errorCode ?? body.code ?? body.status;
  if (code == null || code === '') return true;
  return ['0', '1', '200', '00000', 'OK', 'SUCCESS', 'TRUE'].includes(String(code).trim().toUpperCase());
}

async function findLocalVehicle(db, storeId, vin) {
  return db.vehicle.findFirst({
    where: {
      storeId,
      vin,
      brand: { not: '' },
      model: { not: '' }
    },
    orderBy: { updatedAt: 'desc' },
    select: {
      brand: true,
      model: true,
      modelYear: true,
      engineModel: true,
      chassisCode: true,
      displacement: true,
      gearbox: true,
      fuelType: true
    }
  });
}

async function queryAliyun(vin, options) {
  const appCode = options.appCode === undefined ? config.aliyunVin.appCode : options.appCode;
  if (!appCode) throw new HttpError(503, MSG_NOT_CONFIGURED, 'VIN_DECODE_NOT_CONFIGURED');

  const host = options.host || config.aliyunVin.host;
  const path = options.path || config.aliyunVin.path;
  const timeoutMs = options.timeoutMs || config.aliyunVin.timeoutMs;
  const fetchImpl = options.fetchImpl || fetch;
  const url = new URL(path, host);
  url.searchParams.set('vin', vin);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let body;
  try {
    response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `APPCODE ${appCode}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });
    const text = await response.text();
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new HttpError(504, '车型解析超时，请稍后重试或手工填写品牌与车型', 'VIN_DECODE_TIMEOUT');
    }
    throw new HttpError(502, MSG_UNAVAILABLE, 'VIN_DECODE_NETWORK');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(503, '车型解析服务未授权或额度不足，请联系管理员或手工填写', 'VIN_DECODE_UNAUTHORIZED');
    }
    if (response.status >= 400 && response.status < 500) {
      throw new HttpError(404, MSG_EMPTY, 'VIN_NOT_FOUND');
    }
    throw new HttpError(502, MSG_UNAVAILABLE, 'VIN_DECODE_FAILED');
  }

  if (!isSuccessCode(body)) {
    console.warn('[vin-decode] provider business response not successful');
    throw new HttpError(404, MSG_EMPTY, 'VIN_NOT_FOUND');
  }

  const mapped = mapAliyunVinResult(body || {});
  if (!mapped.brand && !mapped.series) {
    throw new HttpError(404, MSG_EMPTY, 'VIN_NOT_FOUND');
  }
  return decodeResult(vin, mapped, 'aliyun');
}

async function decodeVin(storeId, vinInput, options = {}) {
  const vin = normalizeVin(vinInput);
  if (!isValidVin(vin)) throw new HttpError(400, MSG_INVALID_VIN, 'INVALID_VIN');

  const db = options.db || prisma;
  const local = await findLocalVehicle(db, storeId, vin);
  if (local) return localVehicleResult(vin, local);

  return queryAliyun(vin, options);
}

module.exports = {
  decodeVin,
  normalizeVin,
  mapAliyunVinResult,
  splitNameParts,
  isSuccessCode,
  MSG_NOT_CONFIGURED
};
