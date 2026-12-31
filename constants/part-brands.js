// 配件类型通用说明与常见品牌可核对资料：只给通用常识，不做质量排名、不用作营销背书。
const PART_TYPE_GUIDES = Object.freeze({
  original: '车企原厂渠道配件，通常带原厂零件编号，价格一般高于同质品牌件。',
  brand: '第三方品牌生产的同质配件，有独立品牌和型号，价格与质保因品牌和渠道而异。',
  salvage: '从同款车辆上拆下的旧件，价格较低，来源、磨损和质保需要单独核实。',
  remanufactured: '旧件回收再制造，通常有再制造标识和对应质保。',
  customer: '车主自行购买并带到门店安装，门店一般只收工时费，配件质量责任和质保边界需提前约定。'
});

const PART_BRANDS = Object.freeze([
  {
    keys: ['博世', 'bosch'],
    name: '博世（Bosch）',
    note: '德国汽车零部件与技术企业，常见产品包括火花塞、制动系统部件、滤清器、蓄电池等。'
  },
  {
    keys: ['法雷奥', 'valeo'],
    name: '法雷奥（Valeo）',
    note: '法国汽车零部件供应商，常见产品包括离合器、起动机、发电机、空调系统部件、雨刮等。'
  },
  {
    keys: ['电装', 'denso'],
    name: '电装（Denso）',
    note: '日本汽车零部件供应商，常见产品包括火花塞、空调系统部件、发电机、起动机、传感器等。'
  },
  {
    keys: ['ngk', '日本特殊陶业'],
    name: 'NGK（日本特殊陶业）',
    note: '日本火花塞及汽车传感器制造商，常见产品包括火花塞、氧传感器等。'
  },
  {
    keys: ['布雷博', 'brembo'],
    name: '布雷博（Brembo）',
    note: '意大利制动系统制造商，常见产品包括制动卡钳、制动盘、制动片等。'
  },
  {
    keys: ['爱信', 'aisin'],
    name: '爱信（Aisin）',
    note: '日本汽车零部件制造商，常见产品包括自动变速箱、离合器、制动部件等。'
  }
]);

function partTypeGuide(value) {
  return PART_TYPE_GUIDES[value] || '';
}

function partBrandFact(brand) {
  const query = String(brand || '').trim().toLowerCase();
  if (!query) return null;
  return PART_BRANDS.find((entry) => entry.keys.some((key) => query.includes(key) || key.includes(query))) || null;
}

module.exports = { PART_TYPE_GUIDES, PART_BRANDS, partTypeGuide, partBrandFact };
