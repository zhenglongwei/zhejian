// 常见汽车品牌及其集团/合资别名：用来拦住「品牌填大众、车型写宝马」这类自相矛盾的录入。
// 同一品牌的不同叫法（如 大众 / 上汽大众 / 一汽-大众）归到同一个主品牌，不互相冲突。
const BRAND_GROUPS = [
  ['大众', ['大众', '一汽大众', '上汽大众', '一汽-大众', '上汽大众', '进口大众', 'vw', 'volkswagen']],
  ['奥迪', ['奥迪', '一汽奥迪', '上汽奥迪', 'audi']],
  ['宝马', ['宝马', '华晨宝马', 'bmw']],
  ['奔驰', ['奔驰', '北京奔驰', '梅赛德斯', '梅赛德斯奔驰', 'mercedes', 'benz']],
  ['丰田', ['丰田', '一汽丰田', '广汽丰田', 'toyota']],
  ['本田', ['本田', '东风本田', '广汽本田', 'honda']],
  ['日产', ['日产', '东风日产', '郑州日产', 'nissan']],
  ['别克', ['别克', 'buick']],
  ['雪佛兰', ['雪佛兰', 'chevrolet']],
  ['凯迪拉克', ['凯迪拉克', 'cadillac']],
  ['福特', ['福特', '长安福特', '江铃福特', 'ford']],
  ['现代', ['现代', '北京现代', 'hyundai']],
  ['起亚', ['起亚', '东风悦达起亚', 'kia']],
  ['马自达', ['马自达', '长安马自达', '一汽马自达', 'mazda']],
  ['雷克萨斯', ['雷克萨斯', 'lexus']],
  ['保时捷', ['保时捷', 'porsche']],
  ['路虎', ['路虎', '奇瑞路虎', 'land rover', 'landrover']],
  ['捷豹', ['捷豹', '奇瑞捷豹', 'jaguar']],
  ['沃尔沃', ['沃尔沃', 'volvo']],
  ['吉利', ['吉利', '吉利汽车', 'geely']],
  ['领克', ['领克', 'lynk']],
  ['极氪', ['极氪', 'zeekr']],
  ['长安', ['长安', '长安汽车', 'changan']],
  ['长城', ['长城', '长城汽车', '哈弗', '魏牌', '坦克', '欧拉', 'great wall', 'haval', 'wey']],
  ['比亚迪', ['比亚迪', 'byd']],
  ['奇瑞', ['奇瑞', '星途', '捷途', 'chery']],
  ['五菱', ['五菱', 'wuling']],
  ['宝骏', ['宝骏', 'bao jun']],
  ['荣威', ['荣威', 'roewe']],
  ['名爵', ['名爵', 'mg', '上汽名爵']],
  ['传祺', ['传祺', '广汽传祺', 'trumpchi']],
  ['埃安', ['埃安', '广汽埃安', 'aion']],
  ['理想', ['理想', '理想汽车', 'lixiang']],
  ['蔚来', ['蔚来', 'nio']],
  ['小鹏', ['小鹏', 'xpeng']],
  ['特斯拉', ['特斯拉', 'tesla']],
  ['红旗', ['红旗', 'hongqi']],
  ['三菱', ['三菱', '广汽三菱', 'mitsubishi']],
  ['斯巴鲁', ['斯巴鲁', 'subaru']],
  ['标致', ['标致', '东风标致', 'peugeot']],
  ['雪铁龙', ['雪铁龙', '东风雪铁龙', 'citroen']],
  ['斯柯达', ['斯柯达', '上汽斯柯达', 'skoda']],
  ['铃木', ['铃木', '长安铃木', 'suzuki']],
  ['问界', ['问界', '赛力斯', 'aito']],
  ['零跑', ['零跑', 'leapmotor']],
  ['哪吒', ['哪吒', '哪吒汽车', 'neta']],
  ['深蓝', ['深蓝', '深蓝汽车', 'deepal']],
  ['小米', ['小米', '小米汽车', 'xiaomi']],
  ['岚图', ['岚图', 'voyah']],
  ['阿维塔', ['阿维塔', 'avatr']],
  ['智己', ['智己', 'im汽车']],
  ['腾势', ['腾势', 'denza']],
  ['方程豹', ['方程豹', 'fangchengbao']],
  ['仰望', ['仰望', 'yangwang']],
  ['极狐', ['极狐', 'arcfox']],
  ['启辰', ['启辰', 'venucia']],
  ['东风', ['东风', '风神', '风行', '东风风神', '东风风行', 'aeolus']],
  ['奔腾', ['奔腾', '一汽奔腾', 'bestune']],
  ['北汽', ['北汽', '北京汽车', 'baic']],
  ['大通', ['大通', '上汽大通', 'maxus']],
  ['福田', ['福田', 'foton']],
  ['江铃', ['江铃', 'jml']],
  ['江淮', ['江淮', 'jac']],
  ['海马', ['海马', 'haima']],
  ['东南', ['东南', '东南汽车', 'soueast']],
  ['众泰', ['众泰', 'zotye']],
  ['纳智捷', ['纳智捷', 'luxgen']],
  ['依维柯', ['依维柯', 'iveco']],
  ['金杯', ['金杯', 'jinbei']],
  ['解放', ['解放', '一汽解放', 'faw']],
  ['乐道', ['乐道', 'onvo']],
  ['智界', ['智界', 'luxeed']],
  ['享界', ['享界', 'stelo']],
  ['尊界', ['尊界', 'maextro']]
];

function norm(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, '');
}

// 把品牌解析到主品牌：优先整词匹配，其次包含（如「一汽-大众汽车」）。
function canonicalBrand(brand) {
  const value = norm(brand);
  if (!value) return '';
  for (const [canonical, aliases] of BRAND_GROUPS) {
    if (aliases.some((alias) => norm(alias) === value)) return canonical;
  }
  let best = '';
  let bestLen = 0;
  for (const [canonical, aliases] of BRAND_GROUPS) {
    for (const alias of aliases) {
      const token = norm(alias);
      if (token.length > bestLen && value.includes(token)) {
        best = canonical;
        bestLen = token.length;
      }
    }
  }
  return best;
}

// 车型开头写了另一个品牌名（如品牌「大众」车型「宝马3系」）时返回冲突的品牌名，否则返回空串。
function findBrandConflict(brand, model) {
  const brandText = norm(brand);
  const modelText = norm(model);
  if (!brandText || !modelText) return '';
  const brandCanonical = canonicalBrand(brand) || brandText;
  let matched = null;
  let matchedLen = 0;
  for (const [canonical, aliases] of BRAND_GROUPS) {
    for (const alias of aliases) {
      const token = norm(alias);
      if (token.length >= 2 && modelText.startsWith(token) && token.length > matchedLen) {
        matched = { canonical, alias };
        matchedLen = token.length;
      }
    }
  }
  if (!matched) return '';
  if (matched.canonical === brandCanonical) return '';
  return matched.alias;
}

module.exports = {
  BRAND_GROUPS,
  canonicalBrand,
  findBrandConflict
};