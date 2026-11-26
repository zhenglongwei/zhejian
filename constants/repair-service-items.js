/** 常用项目：只预填名称、方案与业务类型，价格由门店按实际填写 */
const REPAIR_SERVICE_ITEMS = [
  { name: '更换机油机滤', plan: '换配件', businessType: 'maintenance' },
  { name: '更换空气滤芯', plan: '换配件', businessType: 'maintenance' },
  { name: '更换空调滤芯', plan: '换配件', businessType: 'maintenance' },
  { name: '更换前刹车片', plan: '换配件', businessType: 'repair' },
  { name: '更换蓄电池', plan: '换配件', businessType: 'repair' },
  { name: '四轮换位', plan: '修复', businessType: 'maintenance' },
]

module.exports = { REPAIR_SERVICE_ITEMS }
