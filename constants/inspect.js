// 预检清单：按诉求推荐，常用分组可手动添加。未检查不是异常，也不阻塞快速完成。
const PRECHECK_GROUPS = [
  { key: 'appearance', name: '环车外观', items: ['车身划痕与凹陷', '玻璃裂纹', '轮毂损伤', '后视镜与外观件'] },
  { key: 'lights', name: '灯光电器', items: ['远近光与转向', '刹车灯与雾灯', '仪表故障灯', '雨刮与玻璃水'] },
  { key: 'tires', name: '轮胎底盘', items: ['胎压与胎纹', '鼓包与偏磨', '刹车片与刹车盘', '底盘渗油', '悬挂与球头胶套'] },
  { key: 'fluids', name: '油液', items: ['机油液位', '刹车油', '防冻液', '转向油'] },
  { key: 'road', name: '路试', items: ['异响与抖动', '跑偏', '制动效果', '空调与舒适性功能'] }
];

const INSPECT_LIBRARY = [
  { key: 'brake', keywords: ['刹车', '制动', '异响踩'], items: ['前刹车片厚度', '刹车盘磨损', '刹车油含水量'], group: 'tires' },
  { key: 'ac', keywords: ['空调', '不制冷', '制冷', '出风'], items: ['制冷效果', '空调滤芯', '压缩机工作状态'], group: 'road' },
  { key: 'engine', keywords: ['怠速', '抖动', '故障灯', '打不着', '加速', '无力', '熄火'], items: ['火花塞', '节气门与进气道积碳', '发动机机脚'], group: 'road' },
  { key: 'service', keywords: ['保养', '机油', '换油', '滤芯'], items: ['机油与机滤', '空气滤芯', '空调滤芯'], group: 'fluids' },
  { key: 'tire', keywords: ['轮胎', '跑偏', '胎压', '方向'], items: ['轮胎磨损与胎压', '四轮定位', '悬挂衬套'], group: 'tires' },
  { key: 'body', keywords: ['划痕', '补漆', '钣金', '蹭', '撞', '凹陷'], items: ['受损部位与面积', '是否需要钣金', '漆面色差'], group: 'appearance' },
  { key: 'coolant', keywords: ['水温', '开锅', '漏液', '防冻液'], items: ['冷却液液位与颜色', '水管与水箱渗漏', '节温器'], group: 'fluids' }
];

const PHOTO_GUIDE = [
  {
    title: '外观与已有损伤',
    items: [
      '有划痕、凹陷、玻璃裂纹、轮毂或外观件损伤时拍摄。',
      '先拍能看出位置的全貌，再拍损伤细节；说明选填，建议写清部位和现象。'
    ]
  },
  {
    title: '检查发现',
    items: [
      '优先拍摄车主诉求涉及的部位，并按实际检查范围记录灯光或仪表、轮胎或刹车、底盘渗油、油液渗漏等异常。',
      '正常、无异常的项目不用拍照；路试异常请在安全停车后拍摄，行驶中不要操作手机。'
    ]
  },
  {
    title: '报价证据',
    items: [
      '准备作为报价依据的异常照片，要写清“部位 + 现象”。',
      '没有明确说明的照片只能留存，不能作为报价证据；报价后原始证据锁定，可追加新的补充检查照片。'
    ]
  }
];

const DEFAULT_ITEMS = ['轮胎与胎压', '刹车', '灯光与喇叭', '油液液位'];

function groupName(key) {
  const group = PRECHECK_GROUPS.find((item) => item.key === key);
  return group ? group.name : '其他发现';
}

function itemsForDemand(demand) {
  const text = demand || '';
  const picked = [];
  INSPECT_LIBRARY.forEach((group) => {
    const hit = group.keywords.some((keyword) => text.indexOf(keyword) > -1);
    if (hit) group.items.forEach((name) => picked.push(name));
  });
  if (!picked.length) return DEFAULT_ITEMS.slice();
  return picked;
}

module.exports = {
  INSPECT_LIBRARY,
  PRECHECK_GROUPS,
  PHOTO_GUIDE,
  DEFAULT_ITEMS,
  itemsForDemand,
  groupName
};
