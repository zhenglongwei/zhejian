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
    title: '刹车片磨损',
    diagnosis: '摩擦材料剩余较薄，边缘出现明显台阶，建议拆检确认剩余厚度。',
  }
}

const VISION_ITEMS = [
  { title: '前刹车片磨损', diagnosis: '左前刹车片摩擦材料剩余约 2mm，边缘出现台阶，建议拆检确认剩余厚度。' },
  { title: '刹车盘轻微沟槽', diagnosis: '前刹车盘表面有环状沟槽，磨损较轻，建议测量盘厚后决定车削或更换。' },
  { title: '空气滤芯积尘', diagnosis: '空气滤芯滤纸发黑积尘，建议本次保养一并更换。' },
  { title: '轮胎磨损接近极限', diagnosis: '左前轮胎纹深度约 2.1mm，胎面磨损均匀，建议成对更换。' },
  { title: '减震器渗油', diagnosis: '右后减震器筒身有油迹，疑似渗油，建议清洁后复查确认。' },
  { title: '蓄电池桩头氧化', diagnosis: '电瓶正极桩头有白色氧化物，建议清理并涂防护脂。' },
]

async function visionBatch(urls) {
  await wait(2400)
  const list = Array.isArray(urls) ? urls.filter(Boolean) : []
  return list.map((url, index) => ({
    ...VISION_ITEMS[index % VISION_ITEMS.length],
    photo: url,
  }))
}

module.exports = { visionIssue, visionBatch }
