// 「猜你想问」本地兜底的文本抽取小工具：只做纯文本处理，不包含任何节点业务内容。
const PART_WORDS = [
  '机油压力', '机油泵', '火花塞', '点火线圈', '喷油嘴', '节气门体', '进气道', '气缸压缩', '缸压', '气缸床',
  '正时链条', '正时皮带', '皮带轮', '涨紧轮', '发动机机脚胶', '机脚胶', '气门室盖', '油底壳', '油封',
  '冷却液', '水泵', '节温器', '散热器', '水箱', '电子扇', '风扇', '暖风', '水温传感器',
  '氧传感器', '三元催化', '前氧传感器', '后氧传感器', '排气管', '颗粒捕捉器', '碳罐电磁阀', '真空管',
  '空气流量计', '进气压力传感器', '节气门位置传感器', '曲轴位置传感器', '凸轮轴位置传感器', '传感器',
  '变速箱油', '阀体', '离合器', '变速箱', '半轴球笼', '半轴', '球笼防尘套', '防尘套',
  '下摆臂', '摆臂胶套', '摆臂球头', '球头', '拉杆球头', '方向机', '助力泵', '转向机', '羊角', '轴承',
  '轮毂轴承', '减震器', '顶胶', '平面轴承', '平衡杆胶套', '平衡杆球头', '胶套', '下摆臂衬套',
  '刹车片', '刹车盘', '制动液', '刹车油', '刹车分泵', '刹车总泵', '制动管路', '手刹拉线', '手刹片',
  'ABS传感器', '轮胎花纹', '轮胎气压', '四轮定位', '动平衡', '制动卡钳', '卡钳导向销',
  '电瓶', '蓄电池', '发电机', '启动机', '起动机', '保险丝', '继电器', '搭铁线', '线束插头', '搭铁',
  '燃油泵', '汽油泵', '燃油滤芯', '汽油格', '空气滤芯', '空调滤芯', '机油滤芯', '油泵压力',
  '火花塞间隙', '缸内积碳', '气门积碳', '喷油雾化', '混合气', '空燃比', '燃油压力', '油压'
];

const SYMPTOM_PATTERNS = /([\u4e00-\u9fa5]{2,6}(?:间隙|异响|抖动|压力|渗油|漏油|积碳|磨损|卡滞|老化|漏气|漏电|跑偏|吃胎|顿挫|打滑|高温|亏电|失灵|不制冷|不制热))/g;

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function stripLabel(value) {
  return cleanText(value, 30)
    .replace(/[「」『』《》【】""''\[\]]/g, '')
    .replace(/(\.\.\.|…)+/g, '')
    .replace(/\s+/g, '')
    .slice(0, 12);
}

function cleanItemName(name) {
  let text = cleanText(name, 60)
    .replace(/(…|\.\.\.)+$/g, '')
    .replace(/^(请帮我查一下|请检查|检查一下|检查|查看|查一下|查)/, '')
    .replace(/(的检查|检查项目|检查)$/, '')
    .trim();
  if (!text) text = cleanText(name, 30).replace(/(…|\.\.\.)+$/g, '');
  return text.slice(0, 12);
}

function shortLabelFor(name, suffix = '怎么查') {
  const clean = cleanItemName(name);
  if (!clean) return suffix === '怎么查' ? '这项怎么查' : clean;
  const maxPrefix = Math.max(2, 10 - suffix.length);
  const prefix = clean.length > maxPrefix ? clean.slice(0, maxPrefix) : clean;
  return `${prefix}${suffix}`;
}

function extractKeywords(text, limit = 3) {
  const source = String(text || '');
  const found = [];
  const push = (word) => {
    const w = cleanText(word, 12).trim();
    if (w && w.length >= 2 && w.length <= 8 && !found.includes(w)) found.push(w);
  };
  const quoted = source.match(/[「"]([^「」"]{2,10})[」"]/g) || [];
  quoted.forEach((q) => push(q.replace(/[「」"]/g, '')));
  PART_WORDS.slice().sort((a, b) => b.length - a.length).forEach((word) => {
    if (found.length >= limit) return;
    if (source.includes(word)) push(word);
  });
  if (found.length < limit) {
    let match;
    SYMPTOM_PATTERNS.lastIndex = 0;
    while ((match = SYMPTOM_PATTERNS.exec(source)) && found.length < limit) {
      push(match[1]);
    }
  }
  return found.slice(0, limit);
}

function dedupeItems(list, maxCount = 4) {
  const result = [];
  const seen = new Set();
  for (const item of list || []) {
    if (!item) continue;
    const label = stripLabel(item.label);
    const prompt = cleanText(item.prompt, 180);
    if (label.length < 2 || prompt.length < 6) continue;
    if (seen.has(label) || seen.has(prompt)) continue;
    seen.add(label);
    seen.add(prompt);
    result.push({ label, prompt });
    if (result.length >= maxCount) break;
  }
  return result;
}

module.exports = {
  PART_WORDS,
  cleanText,
  stripLabel,
  cleanItemName,
  shortLabelFor,
  extractKeywords,
  dedupeItems
};
