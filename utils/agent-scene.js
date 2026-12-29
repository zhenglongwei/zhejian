// AI 悬浮对话框场景上下文公共工具：把页面当前可见字段（含未保存草稿）整理成中文键值，供后端原样透传给模型。
function valueText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function nonEmptyFields(map) {
  const out = {};
  Object.keys(map).forEach((key) => {
    const text = valueText(map[key]);
    if (text) out[key] = text;
  });
  return out;
}

// 兼容接车表单 intake 与工单视图 order（mileage 可能是字符串）。
function vehicleFieldsOf(source) {
  const s = source || {};
  return nonEmptyFields({
    '车牌号': s.plate,
    '车架号VIN': s.vin,
    '品牌': s.brand,
    '车型': s.model,
    '年款': s.modelYear,
    '排量': s.displacement,
    '变速箱': s.gearbox,
    '发动机型号': s.engineModel,
    '底盘代号': s.chassisCode,
    '里程': s.mileage
  });
}

function sameAgentFields(a, b) {
  try {
    return JSON.stringify(a || {}) === JSON.stringify(b || {});
  } catch (error) {
    return false;
  }
}

function yesNo(value, yes, no) {
  return value ? (yes || '已勾选/是') : (no || '未勾选/否');
}

function joinLines(list) {
  return (Array.isArray(list) ? list : []).map((line) => valueText(line)).filter(Boolean).join('\n');
}

module.exports = { nonEmptyFields, vehicleFieldsOf, sameAgentFields, yesNo, joinLines };
