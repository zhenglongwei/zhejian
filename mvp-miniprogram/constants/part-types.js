// 极简版复用原门店资料的配件选择原则选项（与根工程 constants/part-types.js 保持一致）。
const PART_POLICY_OPTIONS = Object.freeze([
  { value: 'safety_original', label: '安全关键件默认推荐原厂件' },
  { value: 'offer_tiers', label: '非关键件提供原厂/品牌件方案' },
  { value: 'no_salvage', label: '不使用拆车件' },
  { value: 'notice_salvage', label: '使用拆车件提前告知来源和质保' },
  { value: 'customer_parts_written', label: '车主自带件提前说明责任边界' },
  { value: 'warranty_written', label: '配件质保写入报价' }
]);

module.exports = { PART_POLICY_OPTIONS };
