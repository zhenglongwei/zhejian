/**
 * 维修主线 AI · 交互预览模拟数据
 * 仅用于验证按钮位置与交互形态，未接后端；接入真实 AI 后删除本文件。
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const ISSUE_RULES = [
  {
    test: /刹车|制动/,
    title: '前刹车片磨损',
    diagnosis: '拆检左前轮，刹车片剩余约 2mm，已接近磨损极限；刹车盘有轻微沟槽，建议一并处理。',
  },
  {
    test: /异响|响|噪音/,
    title: '行驶异响',
    diagnosis: '路试复现异响，声源集中在底盘左前区域；举升检查发现悬挂衬套老化开裂。',
  },
  {
    test: /空调|不冷|制冷/,
    title: '空调制冷不足',
    diagnosis: '出风口温度 12℃，制冷剂压力偏低，系统存在轻微泄漏，建议先检漏再定量加注。',
  },
  {
    test: /轮胎|胎/,
    title: '轮胎磨损',
    diagnosis: '左前轮胎纹深度约 2.1mm，低于建议更换值，胎侧无鼓包，建议成对更换。',
  },
  {
    test: /电瓶|电池|打不着|启动/,
    title: '电瓶启动能力不足',
    diagnosis: '静态电压 11.9V，启动瞬间跌至 8.2V，冷启动电流不足，建议更换蓄电池。',
  },
  {
    test: /机油|保养/,
    title: '常规保养到期',
    diagnosis: '距上次保养已行驶 8,200km，机油及机滤到更换周期，空气滤芯积尘明显。',
  },
]

const ISSUE_FALLBACK = {
  title: '车辆检查异常',
  diagnosis: '按车主描述完成路试与举升检查，相关部件存在异常，建议进一步拆检确认。',
}

async function parseIssue(text) {
  await wait(700)
  const hit = ISSUE_RULES.find((rule) => rule.test.test(text || ''))
  return hit ? { title: hit.title, diagnosis: hit.diagnosis } : ISSUE_FALLBACK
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

module.exports = { parseIssue, visionIssue, parseQuote }
