/**
 * 维修主线 AI · 交互预览模拟数据
 * 仅用于验证按钮位置与交互形态，未接后端；接入真实 AI 后删除本文件。
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function visionIssue() {
  await wait(1000)
  return {
    title: '刹车片磨损（照片识别）',
    diagnosis: '照片识别：摩擦材料剩余较薄，边缘出现明显台阶，建议拆检确认剩余厚度。',
  }
}

const LINE_RULES = [
  {
    test: /刹车片|刹车|制动/,
    line: { name: '更换前刹车片', plan: '换配件', partBrand: '博世', partFee: '320', laborFee: '180' },
  },
  {
    test: /刹车盘|盘/,
    line: { name: '更换前刹车盘', plan: '换配件', partBrand: '博世', partFee: '560', laborFee: '220' },
  },
  {
    test: /机油|保养/,
    line: { name: '更换机油机滤', plan: '换配件', partBrand: '嘉实多', partFee: '280', laborFee: '80' },
  },
  {
    test: /空调|制冷/,
    line: { name: '空调系统检漏加注', plan: '修复', partBrand: '', partFee: '160', laborFee: '200' },
  },
  {
    test: /电瓶|电池/,
    line: { name: '更换蓄电池', plan: '换配件', partBrand: '瓦尔塔', partFee: '480', laborFee: '50' },
  },
  {
    test: /轮胎|胎/,
    line: { name: '更换前轮胎', plan: '换配件', partBrand: '米其林', partFee: '680', laborFee: '80' },
  },
]

const LINE_FALLBACK = { name: '检查并维修', plan: '修复', partBrand: '', partFee: '0', laborFee: '150' }

async function parseQuote(text) {
  await wait(800)
  const hits = LINE_RULES.filter((rule) => rule.test.test(text || ''))
  return (hits.length ? hits : [{ line: LINE_FALLBACK }]).map((rule) => ({ ...rule.line }))
}

const VISION_ITEMS = [
  { title: '前刹车片磨损', diagnosis: '照片识别：左前刹车片摩擦材料剩余约 2mm，边缘出现台阶，建议拆检确认剩余厚度。' },
  { title: '刹车盘轻微沟槽', diagnosis: '照片识别：前刹车盘表面有环状沟槽，磨损较轻，建议测量盘厚后决定车削或更换。' },
  { title: '空气滤芯积尘', diagnosis: '照片识别：空气滤芯滤纸发黑积尘，建议本次保养一并更换。' },
  { title: '轮胎磨损接近极限', diagnosis: '照片识别：左前轮胎纹深度约 2.1mm，胎面磨损均匀，建议成对更换。' },
  { title: '减震器渗油', diagnosis: '照片识别：右后减震器筒身有油迹，疑似渗油，建议清洁后复查确认。' },
  { title: '蓄电池桩头氧化', diagnosis: '照片识别：电瓶正极桩头有白色氧化物，建议清理并涂防护脂。' },
]

async function visionBatch(urls) {
  await wait(2400)
  const list = Array.isArray(urls) ? urls.filter(Boolean) : []
  return list.map((url, index) => ({
    ...VISION_ITEMS[index % VISION_ITEMS.length],
    photo: url,
  }))
}

module.exports = { visionIssue, parseQuote, visionBatch }
