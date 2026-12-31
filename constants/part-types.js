// 配件类型与选择依据：报价行记录真实选择，公开案例与门店页只展示已记录事实，不推断门店偏好。
const PART_TIER_OPTIONS = Object.freeze([
  { value: 'original', label: '原厂件' },
  { value: 'brand', label: '同质品牌件' },
  { value: 'salvage', label: '拆车件' },
  { value: 'remanufactured', label: '再制造件' },
  { value: 'customer', label: '车主自带' }
]);
const PART_BASIS_OPTIONS = Object.freeze([
  { value: 'store_original', label: '门店建议原厂' },
  { value: 'store_value', label: '门店建议性价比' },
  { value: 'store_stock', label: '现货交期' },
  { value: 'owner_specified', label: '车主指定' },
  { value: 'owner_budget', label: '车主预算' },
  { value: 'safety', label: '安全关键件' },
  { value: 'other', label: '其他' }
]);
const PART_POLICY_OPTIONS = Object.freeze([
  { value: 'safety_original', label: '安全关键件默认推荐原厂件' },
  { value: 'offer_tiers', label: '非关键件提供原厂/品牌件方案' },
  { value: 'no_salvage', label: '不使用拆车件' },
  { value: 'notice_salvage', label: '使用拆车件提前告知来源和质保' },
  { value: 'customer_parts_written', label: '车主自带件提前说明责任边界' },
  { value: 'warranty_written', label: '配件质保写入报价' }
]);
const PART_POLICY_VALUES = PART_POLICY_OPTIONS.map((entry) => entry.value);

function normalizePartPolicies(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.filter((entry) => PART_POLICY_VALUES.includes(entry)))];
}

function partPolicyLabel(value) {
  return optionLabel(PART_POLICY_OPTIONS, value);
}

const PART_TIER_VALUES = PART_TIER_OPTIONS.map((entry) => entry.value);
const PART_BASIS_VALUES = PART_BASIS_OPTIONS.map((entry) => entry.value);

function optionLabel(options, value) {
  const found = options.find((entry) => entry.value === value);
  return found ? found.label : '';
}

function partTierLabel(value) {
  return optionLabel(PART_TIER_OPTIONS, value);
}

function partBasisLabel(value) {
  return optionLabel(PART_BASIS_OPTIONS, value);
}

module.exports = {
  PART_TIER_OPTIONS,
  PART_BASIS_OPTIONS,
  PART_POLICY_OPTIONS,
  PART_TIER_VALUES,
  PART_BASIS_VALUES,
  PART_POLICY_VALUES,
  normalizePartPolicies,
  partTierLabel,
  partBasisLabel,
  partPolicyLabel
};
