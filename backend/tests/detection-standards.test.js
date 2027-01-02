const test = require('node:test');
const assert = require('node:assert/strict');
const standards = require('../../constants/detection-standards');
const { buildOwnerAdviceDraft } = require('../src/domain/precheck-advice');
const reportService = require('../src/services/precheck-report-service');

const {
  STANDARD_RULES,
  LEVEL_LABELS,
  STANDARD_BRANDS,
  MEASURE_UNITS,
  normalizeBrand,
  detectPart,
  parseMeasure,
  matchStandard,
  standardBasisOf
} = standards;

test('标准规则表：字段齐全、品牌与级别合法、待核不冒充确定值', () => {
  assert.ok(STANDARD_RULES.length >= 25, '规则表应覆盖主要零配件');
  const brandKeys = new Set(STANDARD_BRANDS.map((b) => b.key));
  const ids = new Set();
  for (const rule of STANDARD_RULES) {
    assert.ok(rule.id && !ids.has(rule.id), `规则 id 必须唯一：${rule.id}`);
    ids.add(rule.id);
    assert.ok(rule.part, `${rule.id} 缺 part`);
    assert.ok(LEVEL_LABELS[rule.level], `${rule.id} level 非法`);
    assert.ok(rule.thresholdText, `${rule.id} 缺 thresholdText`);
    assert.ok(rule.sourceName, `${rule.id} 缺出处`);
    assert.ok(['原文已核', '搜索摘要', '待核', '经验'].includes(rule.reviewStatus), `${rule.id} 复核状态非法`);
    assert.ok(Array.isArray(rule.brands) && rule.brands.length, `${rule.id} 缺 brands`);
    rule.brands.forEach((b) => assert.ok(b === '*' || brandKeys.has(b), `${rule.id} 品牌键非法：${b}`));
    if (rule.kind === 'threshold') {
      assert.ok(MEASURE_UNITS[rule.measure], `${rule.id} measure 非法`);
      assert.ok(['lt', 'gt', 'range'].includes(rule.op), `${rule.id} op 非法`);
      if (rule.op === 'range') {
        assert.ok(Number.isFinite(rule.min) && Number.isFinite(rule.max) && rule.min < rule.max, `${rule.id} range 非法`);
      } else {
        const hasValue = Number.isFinite(rule.value) || Number.isFinite(rule.valueFront);
        assert.ok(hasValue, `${rule.id} 缺阈值`);
      }
      assert.ok(rule.action, `${rule.id} 缺处理动作`);
    } else {
      assert.ok(rule.pattern instanceof RegExp, `${rule.id} 定性规则缺 pattern`);
      assert.ok(rule.action, `${rule.id} 缺处理动作`);
    }
  }
  // 产品标准（新件出厂指标）不得进入更换阈值表：
  const all = JSON.stringify(STANDARD_RULES);
  assert.equal(/GB 9743|GB 12981|GB\/T 5008|GB 16897|QC\/T 32|QC\/T 998/.test(all), false, '不得把零配件产品标准当更换阈值');
});

test('品牌归一：24 个品牌及合资全称都能识别', () => {
  assert.equal(STANDARD_BRANDS.length, 24);
  const cases = {
    奔驰: 'benz', 梅赛德斯: 'benz', 宝马: 'bmw', 华晨宝马: 'bmw', 上汽奥迪: 'audi', 一汽大众: 'vw', '一汽-大众': 'vw',
    上汽大众: 'vw', 广汽丰田: 'toyota', 东风本田: 'honda', 东风日产: 'nissan', 上汽通用别克: 'buick', 雪佛兰: 'chevrolet',
    长安福特: 'ford', 北京现代: 'hyundai', 起亚: 'kia', 长安马自达: 'mazda', 路虎: 'landrover', 沃尔沃: 'volvo',
    特斯拉: 'tesla', 吉利: 'geely', 比亚迪: 'byd', 长安: 'changan', 长城哈弗: 'haval', 哈弗: 'haval', 奇瑞: 'chery',
    理想汽车: 'lixiang', 蔚来: 'nio', 小鹏: 'xpeng'
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(normalizeBrand(input), expected, `${input} 应识别为 ${expected}`);
  }
  assert.equal(normalizeBrand('测试品牌'), '');
  assert.equal(normalizeBrand(''), '');
});

test('部位识别：清单 key 优先，刹车片 / 刹车盘按部位细分', () => {
  assert.equal(detectPart({ checklistKey: 'brake_thickness', name: '刹车片/刹车盘厚度', bodyPart: '左前刹车片' }), 'brake_pad');
  assert.equal(detectPart({ checklistKey: 'brake_thickness', name: '刹车片/刹车盘厚度', bodyPart: '前刹车盘' }), 'brake_disc');
  assert.equal(detectPart({ checklistKey: 'tire_tread', name: '胎纹深度、鼓包与偏磨' }), 'tire');
  assert.equal(detectPart({ checklistKey: 'fluid_brake', name: '刹车油液位' }), 'brake_fluid');
  assert.equal(detectPart({ checklistKey: 'vb_brake_pads', name: '制动片与制动盘厚度', bodyPart: '前制动盘' }), 'brake_disc');
  assert.equal(detectPart({ name: '右前刹车片' }), 'brake_pad');
  assert.equal(detectPart({ name: '火花塞' }), 'spark_plug');
  assert.equal(detectPart({ name: '雨刮片' }), 'wiper');
  assert.equal(detectPart({ name: '排气管' }), '');
});

test('数值抽取：带单位优先，裸数字要求语义词，不把年限里程当厚度', () => {
  assert.deepEqual(parseMeasure('左前刹车片剩余 2.5mm', 'thickness'), { value: 2.5, unit: 'mm', raw: '2.5mm' });
  assert.equal(parseMeasure('厚度 0.35 cm', 'thickness').value, 3.5);
  assert.equal(parseMeasure('厚度 2.5', 'thickness').value, 2.5);
  assert.equal(parseMeasure('还剩 3 年', 'thickness'), null);
  assert.equal(parseMeasure('行驶 5 万 km', 'tread'), null);
  assert.equal(parseMeasure('含水率 4.2%', 'water').value, 4.2);
  assert.equal(parseMeasure('实测电压 11.8V', 'voltage').value, 11.8);
  assert.equal(parseMeasure('间隙 1.6mm', 'gap').value, 1.6);
});

test('规则匹配：品牌厂家标准优先，其次国标兜底，待核标「待核」', () => {
  const benz = matchStandard({ brand: '奔驰', name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', bodyPart: '左前刹车片', note: '剩余 2.5mm' });
  assert.equal(benz.ruleId, 'brake_pad_oem_benz_vw');
  assert.equal(benz.levelTag, '厂家标准');
  assert.equal(benz.triggered, true);
  assert.equal(benz.diff, 0.5);
  assert.match(benz.summary, /实测 2\.5 mm，低于限值 0\.5 mm/);
  assert.match(benz.basisLine, /^厂家标准 · 磨损极限 <3 mm$/);

  const bmw = matchStandard({ brand: '宝马', name: '刹车片', bodyPart: '左前', note: '剩 3.5mm' });
  assert.equal(bmw.ruleId, 'brake_pad_oem_bmw');
  assert.equal(bmw.triggered, true);
  assert.equal(bmw.diff, 0.2);

  // 同一数值 3.2mm：奔驰（3mm 极限）不触发，宝马（3.7mm 极限）触发。
  const benzOk = matchStandard({ brand: '奔驰', name: '刹车片', bodyPart: '左前', note: '厚度 3.2mm' });
  assert.equal(benzOk.ruleId, 'brake_pad_oem_benz_vw');
  assert.equal(benzOk.triggered, false);
  assert.equal(bmw.triggered, true);

  // 国标兜底：无品牌 / 未收录品牌，1.2mm 低于 GB/T 18274 的 1.5mm。
  const fallback = matchStandard({ brand: '测试品牌', name: '刹车片', bodyPart: '左前刹车片', note: '厚度 1.2mm' });
  assert.equal(fallback.ruleId, 'brake_pad_national_fallback');
  assert.equal(fallback.levelTag, '国家标准');
  assert.equal(fallback.triggered, true);

  // 丰田 1.0mm 为待核口径，只能显示「厂家标准（待核）」。
  const toyota = matchStandard({ brand: '丰田', name: '刹车片', bodyPart: '前刹车片', note: '厚度 0.8mm' });
  assert.equal(toyota.ruleId, 'brake_pad_oem_toyota');
  assert.equal(toyota.levelTag, '厂家标准（待核）');
});

test('规则匹配：制动盘按前后取阈值、轮胎、制动液、电瓶、火花塞、雨刮、横拉杆', () => {
  const disc = matchStandard({ brand: '特斯拉', name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', bodyPart: '后刹车盘', note: '厚度 17.2mm' });
  assert.equal(disc.ruleId, 'brake_disc_oem_tesla');
  assert.equal(disc.triggered, true);
  assert.equal(disc.diff, 0.8);

  const discFront = matchStandard({ brand: '特斯拉', name: '刹车盘', bodyPart: '前刹车盘', note: '厚度 22.5mm' });
  assert.equal(discFront.triggered, true);
  assert.equal(discFront.diff, 0.5);

  const tireBenz = matchStandard({ brand: '奔驰', name: '轮胎磨损与胎压', checklistKey: 'tire_tread', bodyPart: '右前轮', note: '胎纹剩 2.4mm' });
  assert.equal(tireBenz.ruleId, 'tire_oem_benz_bmw_lr_tesla');
  assert.equal(tireBenz.levelTag, '厂家标准');
  assert.equal(tireBenz.triggered, true);

  const tireNational = matchStandard({ brand: '测试', name: '轮胎', note: '胎纹深度 1.4 mm' });
  assert.equal(tireNational.ruleId, 'tire_national_mandatory');
  assert.equal(tireNational.levelTag, '国家标准');

  const fluid = matchStandard({ brand: '本田', name: '刹车油含水量', checklistKey: 'fluid_brake', note: '含水率 4.2%' });
  assert.equal(fluid.ruleId, 'brake_fluid_experience_water');
  assert.equal(fluid.levelLabel, '经验判定');
  assert.equal(fluid.triggered, true);

  const battery = matchStandard({ brand: '丰田', name: '电瓶状态', checklistKey: 'battery', note: '实测电压 11.8V' });
  assert.equal(battery.ruleId, 'battery_experience_voltage');
  assert.equal(battery.triggered, true);

  const gap = matchStandard({ brand: '大众', name: '火花塞', note: '间隙 1.6mm' });
  assert.equal(gap.ruleId, 'spark_plug_industry_gap');
  assert.equal(gap.levelTag, '行业标准');
  assert.equal(gap.relation, 'above');

  const wiper = matchStandard({ brand: '测试', name: '雨刮与玻璃水', checklistKey: 'wiper', note: '刮后有连续水痕' });
  assert.equal(wiper.ruleId, 'wiper_experience_qualitative');
  assert.equal(wiper.levelLabel, '经验判定');
  assert.equal(wiper.triggered, true);

  const tierod = matchStandard({ brand: '雪佛兰', name: '转向横拉杆', note: '测得松旷 0.8mm' });
  assert.equal(tierod.ruleId, 'suspension_oem_chevrolet_tierod');
  assert.equal(tierod.triggered, true);
  assert.equal(tierod.diff, 0.3);
});

test('未命中或未超限不出判定依据，交给兜底文案', () => {
  assert.equal(standardBasisOf({ brand: '奔驰', name: '刹车片', bodyPart: '左前', note: '厚度 5mm' }), null);
  assert.equal(standardBasisOf({ brand: '测试', name: '排气管', note: '锈蚀穿孔' }), null);
  assert.equal(standardBasisOf({ brand: '本田', name: '刹车油含水量', checklistKey: 'fluid_brake', note: '含水率 4.2%' }), null, '经验判定不算标准依据，不输出');
  assert.equal(matchStandard({ brand: '别克', name: '轮胎', note: '胎压 1.6 bar' }), null);
  const basis = standardBasisOf({ brand: '宝马', name: '刹车片', bodyPart: '左前刹车片', note: '剩 2.5mm' });
  assert.equal(basis.levelTag, '厂家标准');
  assert.equal(basis.action, '更换');
  assert.equal(basis.sourceName.includes('BMW'), true);
});

test('处理意见草稿：命中标准时带级别、阈值、出处和动作，不调模型；未命中沿用兜底文案', () => {
  const item = {
    name: '刹车片/刹车盘厚度', checklistKey: 'brake_thickness', bodyPart: '左前刹车片',
    note: '剩余 2.5mm', handling: 'now', result: 'abnormal'
  };
  const draft = buildOwnerAdviceDraft(item, { brand: '奔驰' });
  assert.match(draft, /^厂家标准（磨损极限 <3 mm，/);
  assert.match(draft, /实测 2\.5 mm，低于限值 0\.5 mm/);
  assert.match(draft, /建议本次更换。/);
  assert.ok(draft.length <= 300);

  const suggest = buildOwnerAdviceDraft({ ...item, handling: 'suggest' }, { brand: '宝马' });
  assert.match(suggest, /^厂家标准（磨损极限 <3\.7 mm/);
  assert.match(suggest, /建议近期安排更换/);

  const observe = buildOwnerAdviceDraft({ ...item, handling: 'observe' }, { brand: '奔驰' });
  assert.match(observe, /暂可先观察/);

  // 未命中标准（3mm 对国标兜底 1.5mm 不算低）→ 沿用原有部位主题文案，不挂任何标准级别。
  const plain = buildOwnerAdviceDraft({ ...item, note: '剩余约 3mm' }, { brand: '测试品牌' });
  assert.match(plain, /制动系统/);
  assert.match(plain, /本次/);
  assert.doesNotMatch(plain, /经验判定|厂家标准|国家标准|行业标准/);

  // 经验判定只是内部规则，不冒充标准输出到车主端处理意见。
  const experience = buildOwnerAdviceDraft({
    name: '刹车油含水量', checklistKey: 'fluid_brake', note: '含水率 4.2%', handling: 'now', result: 'abnormal'
  }, { brand: '本田' });
  assert.doesNotMatch(experience, /经验判定|厂家标准|国家标准|行业标准/);
});

test('检测报告快照：异常项带出判定依据，正常项不带，旧快照读取时补算', () => {
  const order = {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', intakeMileage: 32000,
    ownerRequest: '刹车异响', precheckMode: 'quick', precheckCompletedAt: new Date(),
    createdAt: new Date(), updatedAt: new Date(),
    store: { name: '测试门店', phone: '0571-12345678' }, vehicle: { brand: '奔驰', model: 'C260L' },
    inspectionItems: [
      { id: 'i1', name: '刹车片/刹车盘厚度', groupName: '举升底盘', checklistKey: 'brake_thickness', result: 'abnormal', handling: 'now', bodyPart: '左前刹车片', note: '剩余 2.5mm' },
      { id: 'i2', name: '轮胎', groupName: '轮胎', checklistKey: 'tire_tread', result: 'normal', note: '' }
    ],
    photos: []
  };
  const snapshot = reportService.buildSnapshot(order);
  const issue = snapshot.groups[0].items[0];
  assert.equal(issue.standardBasis.levelLabel, '厂家标准');
  assert.match(issue.standardBasis.thresholdText, /<3 mm/);
  assert.match(issue.standardBasis.sourceName, /奔驰/);
  assert.equal(issue.standardBasis.action, '更换');
  assert.equal(JSON.stringify(snapshot).includes('price'), false, '报告里不得出现价格字段');

  // 旧快照（没有 standardBasis 字段）读取时用快照车型补算。
  const legacy = JSON.parse(JSON.stringify(snapshot));
  legacy.groups[0].items[0].standardBasis = null;
  const presented = reportService.presentSnapshot(legacy, order);
  assert.equal(presented.groups[0].items[0].standardBasis.levelTag, '厂家标准');
});
