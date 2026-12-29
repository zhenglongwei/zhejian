const test = require('node:test');
const assert = require('node:assert/strict');
const { PRECHECK_CHECKLIST, uncheckedItemsFor } = require('../../constants/precheck-checklist');
const {
  assertPrecheckComplete,
  resultHandlingToLegacy,
  legacyToResultHandling,
  checklistItemOf,
  precheckGaps
} = require('../src/domain/precheck');

// 构造指定模式的必检项载荷；lift 组未举升时记 na，其余记 normal
function requiredItems(mode, overrides = {}) {
  const items = [];
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      const level = mode === 'full' ? entry.full : entry.quick;
      if (level !== 'required') continue;
      items.push({
        key: `k_${entry.key}`,
        checklistKey: entry.key,
        name: entry.name,
        result: group.liftRequired ? 'na' : 'normal',
        note: group.liftRequired ? '未举升，无法检查' : '',
        ...(overrides[entry.key] || {})
      });
    }
  }
  return items;
}

function basePayload(extra = {}) {
  return {
    precheckMode: 'quick',
    liftDone: false,
    items: requiredItems('quick'),
    photos: [],
    ...extra
  };
}

function abnormalEvidence(entryKey) {
  const entry = PRECHECK_CHECKLIST.flatMap((g) => g.items).find((i) => i.key === entryKey);
  return {
    key: `k_${entry.key}`,
    checklistKey: entry.key,
    name: entry.name,
    result: 'abnormal',
    handling: 'now',
    note: '异常现象说明'
  };
}

test('assertPrecheckComplete: 快单必检齐全且未举升项记不适用时通过', () => {
  assertPrecheckComplete({}, basePayload());
});

test('assertPrecheckComplete: 必检项缺失时拒绝并指出项目名', () => {
  const payload = basePayload();
  payload.items = payload.items.filter((item) => item.checklistKey !== 'light_low_high');
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /远近光/.test(err.message);
  });
});

test('assertPrecheckComplete: 必检项留空（未检查）时拒绝', () => {
  const payload = basePayload();
  payload.items.find((item) => item.checklistKey === 'light_fog').result = '';
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /雾灯/.test(err.message);
  });
});

test('assertPrecheckComplete: 必检项确认未检（unchecked）时通过', () => {
  const payload = basePayload();
  payload.items.find((item) => item.checklistKey === 'light_fog').result = 'unchecked';
  assertPrecheckComplete({}, payload);
});

test('预检保存接口接受已确认的未检结果（unchecked）', () => {
  const { parse, inspectionSchema } = require('../src/schemas/order');
  const payload = parse(inspectionSchema, {
    items: [{ name: '雾灯', checklistKey: 'light_fog', result: 'unchecked' }]
  });
  assert.equal(payload.items[0].result, 'unchecked');
  assert.throws(() => parse(inspectionSchema, { items: [{ name: '雾灯', result: 'skipped' }] }));
});

test('assertPrecheckComplete: 完整模式必检项更多（备胎在完整模式必检）', () => {
  const quickOnly = requiredItems('full');
  assert.ok(quickOnly.find((item) => item.checklistKey === 'tire_spare'), '完整模式应包含备胎项');
  assertPrecheckComplete({}, { precheckMode: 'full', liftDone: true, items: quickOnly, photos: [] });
});

test('assertPrecheckComplete: 新增完整必检项必须确认，新增选检项与快速模式新增项留空不拦', () => {
  const newRequiredKeys = ['glass_damage', 'wheel_bolt', 'window_lock', 'ac_cooling', 'cabin_filter', 'coolant_hose', 'brake_handbrake'];
  const newConditionalKeys = ['sunroof', 'horn', 'air_filter', 'alternator_charge'];
  const fullItems = requiredItems('full');
  newRequiredKeys.forEach((key) => assert.ok(fullItems.some((item) => item.checklistKey === key), key));
  newConditionalKeys.forEach((key) => assert.ok(!fullItems.some((item) => item.checklistKey === key), key));

  const fullPayload = { precheckMode: 'full', liftDone: true, items: fullItems, photos: [] };
  assertPrecheckComplete({}, fullPayload);
  newRequiredKeys.forEach((key) => {
    assert.throws(() => assertPrecheckComplete({}, {
      ...fullPayload,
      items: fullItems.filter((item) => item.checklistKey !== key)
    }), /必检|未检查|未确认/);
  });
  // 新增选检项即使显式带空白结果落库，完成预检也不拦截
  assertPrecheckComplete({}, {
    ...fullPayload,
    items: fullItems.concat(newConditionalKeys.map((key) => ({ checklistKey: key, name: key, result: '' })))
  });

  // 快速模式不受新增必检影响；即使带上新增选检的空白行也通过
  assertPrecheckComplete({}, basePayload({
    items: basePayload().items.concat([{ checklistKey: 'window_lock', name: '车窗升降与中控锁', result: '' }])
  }));
});

test('新增功能类异常无照片可完成，但部位、处理结论和说明仍必填', () => {
  const base = basePayload();
  const good = { key: 'k_window', checklistKey: 'window_lock', name: '车窗升降与中控锁', result: 'abnormal', handling: 'suggest', bodyPart: '左后车窗', note: '升降到一半卡住，无照片' };
  assertPrecheckComplete({}, { ...base, items: base.items.concat([good]) });
  for (const missing of ['handling', 'bodyPart', 'note']) {
    assert.throws(() => assertPrecheckComplete({}, {
      ...base,
      items: base.items.concat([{ ...good, [missing]: '' }])
    }));
  }
});

test('未检查缺口：新增完整选检项空白不进缺口，显式记为未检查则如实列出', () => {
  const liftDoneFull = PRECHECK_CHECKLIST
    .filter((group) => group.group !== 'lift')
    .flatMap((group) => group.items)
    .filter((entry) => entry.full === 'required')
    .map((entry) => ({ name: entry.name, result: 'normal' }))
    .concat([{ name: '喇叭', result: '' }]);
  const names = uncheckedItemsFor({ precheckMode: 'full', liftDone: true, inspectionItems: liftDoneFull }).map((entry) => entry.name);
  assert.equal(names.includes('喇叭'), false);
  assert.equal(names.includes('车窗升降与中控锁'), false, '已正常确认的必检项不进缺口');

  liftDoneFull.find((entry) => entry.name === '喇叭').result = 'unchecked';
  assert.ok(uncheckedItemsFor({ precheckMode: 'full', liftDone: true, inspectionItems: liftDoneFull }).some((entry) => entry.name === '喇叭'));
});

test('assertPrecheckComplete: 路试条件项未检查不拦截', () => {
  const payload = basePayload();
  assertPrecheckComplete({}, payload);
});

test('assertPrecheckComplete: 异常项缺照片也能通过（现场照片选拍）', () => {
  const payload = basePayload();
  payload.items.push({ ...abnormalEvidence('light_turn'), bodyPart: '左前转向灯' });
  assertPrecheckComplete({}, payload);
});

test('assertPrecheckComplete: 路试症状项异常不填部位也能通过', () => {
  const payload = basePayload();
  payload.items.push(abnormalEvidence('road_noise'));
  assertPrecheckComplete({}, payload);
});

test('precheckGaps: 路试症状项不把部位列为缺口，缺现象说明仍提示', () => {
  const road = abnormalEvidence('road_pull');
  let gaps = precheckGaps({ inspectionItems: [road], photos: [] });
  let abnormal = gaps.find((g) => g.kind === 'abnormal');
  assert.ok(!abnormal, '证据齐全的路试症状项不应有异常缺口');

  const incomplete = { ...road, note: '' };
  gaps = precheckGaps({ inspectionItems: [incomplete], photos: [] });
  abnormal = gaps.find((g) => g.kind === 'abnormal');
  assert.ok(abnormal, '缺现象说明仍需提示');
  assert.match(abnormal.text, /现象说明/);
  assert.ok(!abnormal.text.includes('具体部位'));
});

test('assertPrecheckComplete: 异常项照片未注明部位时拒绝', () => {
  const payload = basePayload();
  payload.items.push(abnormalEvidence('light_turn'));
  payload.photos.push({ id: 'p_1', url: 'storage://p1', caption: '转向灯不亮', stage: 'inspect', itemKey: 'k_light_turn', bodyPart: '' });
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /部位/.test(err.message);
  });
});

test('assertPrecheckComplete: 异常项缺现象说明时拒绝', () => {
  const payload = basePayload();
  payload.items.push({ ...abnormalEvidence('light_turn'), note: '' });
  payload.photos.push({ id: 'p_1', url: 'storage://p1', caption: '转向灯不亮', stage: 'inspect', itemKey: 'k_light_turn', bodyPart: '左前转向灯' });
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /现象/.test(err.message);
  });
});

test('assertPrecheckComplete: 异常项未选处理结论时拒绝', () => {
  const payload = basePayload();
  payload.items.push({ ...abnormalEvidence('light_turn'), handling: '' });
  payload.photos.push({ id: 'p_1', url: 'storage://p1', caption: '转向灯不亮', stage: 'inspect', itemKey: 'k_light_turn', bodyPart: '左前转向灯' });
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /处理结论/.test(err.message);
  });
});

test('assertPrecheckComplete: 异常项证据齐全时通过', () => {
  const payload = basePayload();
  payload.items.push(abnormalEvidence('light_turn'));
  payload.photos.push({ id: 'p_1', url: 'storage://p1', caption: '转向灯不亮', stage: 'inspect', itemKey: 'k_light_turn', bodyPart: '左前转向灯' });
  assertPrecheckComplete({}, payload);
});

test('assertPrecheckComplete: 不适用未填原因时拒绝', () => {
  const payload = basePayload();
  payload.items.find((item) => item.checklistKey === 'tire_pressure').result = 'na';
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /原因/.test(err.message);
  });
});

test('assertPrecheckComplete: 未举升时举升组不得记正常或异常', () => {
  const normalPayload = basePayload();
  normalPayload.items.find((item) => item.checklistKey === 'brake_thickness').result = 'normal';
  assert.throws(() => assertPrecheckComplete({}, normalPayload), /举升/);

  const abnormalPayload = basePayload();
  const abnormal = abnormalPayload.items.find((item) => item.checklistKey === 'brake_thickness');
  abnormal.result = 'abnormal';
  abnormal.handling = 'now';
  abnormal.note = '刹车片薄';
  abnormalPayload.photos.push({ id: 'p_1', url: 'storage://p1', caption: '刹车片', stage: 'inspect', itemKey: abnormal.key, bodyPart: '前刹车片' });
  assert.throws(() => assertPrecheckComplete({}, abnormalPayload), /举升/);
});

test('assertPrecheckComplete: 举升后可正常记录举升组', () => {
  const payload = basePayload({ liftDone: true });
  payload.items.find((item) => item.checklistKey === 'brake_thickness').result = 'normal';
  assertPrecheckComplete({}, payload);
});

test('assertPrecheckComplete: 未举升时举升组必检项未填也通过（整组视为未检）', () => {
  const payload = basePayload();
  payload.items = payload.items.filter((item) => item.checklistKey !== 'brake_thickness');
  assertPrecheckComplete({}, payload);
});

test('assertPrecheckComplete: 举升后举升组必检项未填仍拒绝', () => {
  const payload = basePayload({ liftDone: true });
  payload.items = payload.items.filter((item) => item.checklistKey !== 'brake_thickness');
  assert.throws(() => assertPrecheckComplete({}, payload), (err) => {
    return err.status === 400 && /刹车片/.test(err.message);
  });
});

test('assertPrecheckComplete: 自由发现项异常同样需要部位与说明，照片选拍', () => {
  const payload = basePayload();
  payload.items.push({ key: 'k_extra', name: '左前叶子板变形', result: 'abnormal', handling: 'suggest', note: '叶子板变形' });
  assert.throws(() => assertPrecheckComplete({}, payload), /部位/);
  payload.items[payload.items.length - 1].bodyPart = '左前叶子板';
  assertPrecheckComplete({}, payload);
});

test('resultHandlingToLegacy: 四态映射旧字段', () => {
  assert.deepEqual(resultHandlingToLegacy('normal', ''), { state: 'ok', disposition: '' });
  assert.deepEqual(resultHandlingToLegacy('abnormal', 'now'), { state: 'fix', disposition: 'quote' });
  assert.deepEqual(resultHandlingToLegacy('abnormal', 'suggest'), { state: 'watch', disposition: 'quote' });
  assert.deepEqual(resultHandlingToLegacy('abnormal', 'observe'), { state: 'watch', disposition: 'observe' });
  assert.deepEqual(resultHandlingToLegacy('', ''), { state: '', disposition: '' });
});

test('legacyToResultHandling: 旧字段映射四态', () => {
  assert.deepEqual(legacyToResultHandling('ok', ''), { result: 'normal', handling: '' });
  assert.deepEqual(legacyToResultHandling('fix', 'quote'), { result: 'abnormal', handling: 'now' });
  assert.deepEqual(legacyToResultHandling('watch', 'quote'), { result: 'abnormal', handling: 'suggest' });
  assert.deepEqual(legacyToResultHandling('watch', 'observe'), { result: 'abnormal', handling: 'observe' });
  assert.deepEqual(legacyToResultHandling('', ''), { result: '', handling: '' });
});

test('checklistItemOf: 按 checklistKey 与名称都能找到清单定义', () => {
  const byKey = checklistItemOf({ checklistKey: 'light_turn', name: '转向灯' });
  assert.equal(byKey.group.group, 'exterior');
  assert.equal(byKey.item.name, '转向灯');
  const byName = checklistItemOf({ checklistKey: '', name: '机油液位' });
  assert.equal(byName.group.group, 'cabin');
});
