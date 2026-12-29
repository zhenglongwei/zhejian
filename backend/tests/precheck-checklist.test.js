const test = require('node:test');
const assert = require('node:assert/strict');
const { PRECHECK_CHECKLIST, PRECHECK_INTAKE_FIELDS, PRECHECK_RULES, ABNORMAL_REQUIRED_FIELDS, precheckChecklistStats } = require('../../constants/precheck-checklist');

function flattenItems() {
  return PRECHECK_CHECKLIST.flatMap((group) => group.items);
}

test('分组顺序符合作业路线：车外 → 舱内/机舱 → 举升底盘 → 路试', () => {
  assert.deepEqual(
    PRECHECK_CHECKLIST.map((group) => group.group),
    ['exterior', 'cabin', 'lift', 'road']
  );
});

test('项目 key 全清单唯一，且字段取值合法', () => {
  const items = flattenItems();
  const keys = items.map((item) => item.key);
  assert.equal(new Set(keys).size, keys.length, '存在重复 key');
  const names = items.map((item) => item.name);
  assert.equal(new Set(names).size, names.length, '存在重复项目名称');
  assert.deepEqual(PRECHECK_CHECKLIST.map((group) => group.items.length), [13, 14, 9, 4]);
  assert.equal(items.length, 40);
  items.forEach((item) => {
    assert.match(item.name, /\S/, item.key + ' 缺少名称');
    assert.ok(['required', 'optional', 'conditional'].includes(item.quick), item.key + ' quick 取值非法');
    assert.ok(['required', 'conditional'].includes(item.full), item.key + ' full 取值非法');
    assert.equal(typeof item.safety, 'boolean', item.key + ' safety 必须为布尔');
    assert.ok(['now', 'suggest', 'observe'].includes(item.defaultAction), item.key + ' defaultAction 取值非法');
  });
});

test('快速必检项必须是完整必检项的子集（快单不增加完整上检没有的项目）', () => {
  const items = flattenItems();
  const quickRequired = items.filter((item) => item.quick === 'required');
  quickRequired.forEach((item) => {
    assert.equal(item.full, 'required', item.key + ' 快速必检但完整上检不是必检');
  });
});

test('安全项不允许被一键全部正常覆盖，且覆盖刹车、轮胎、灯光与底盘安全类目', () => {
  const items = flattenItems();
  const safetyKeys = items.filter((item) => item.safety).map((item) => item.key);
  [
    'light_turn', 'light_brake', 'tire_pressure', 'tire_tread', 'fluid_brake',
    'fault_light', 'brake_thickness', 'suspension', 'tire_inner', 'drive_boot',
    'road_pull', 'road_shake', 'road_brake', 'wheel_bolt', 'horn', 'brake_handbrake'
  ].forEach((key) => {
    assert.ok(safetyKeys.includes(key), key + ' 应为安全项');
  });
});

test('举升底盘整组需举升，无法举升时不得记正常', () => {
  const lift = PRECHECK_CHECKLIST.find((group) => group.group === 'lift');
  assert.equal(lift.liftRequired, true);
  assert.ok(lift.items.length >= 5, '举升底盘检查项过少');
});

test('磨损类关键项带量化标记，支持数值/档位记录', () => {
  const items = flattenItems();
  const quantified = items.filter((item) => item.quantified).map((item) => item.key);
  ['tire_tread', 'battery', 'brake_thickness', 'ac_cooling', 'alternator_charge'].forEach((key) => {
    assert.ok(quantified.includes(key), key + ' 应为量化项');
  });
});

test('2026-12-28 补项口径：新增项快速均为选检，完整 7 必检 + 4 选检，同源统计正确', () => {
  const newKeys = [
    'glass_damage', 'wheel_bolt', 'sunroof', 'window_lock', 'horn',
    'ac_cooling', 'cabin_filter', 'air_filter', 'alternator_charge', 'coolant_hose', 'brake_handbrake'
  ];
  const items = flattenItems();
  const added = items.filter((item) => newKeys.includes(item.key));
  assert.equal(added.length, 11);
  added.forEach((entry) => {
    assert.equal(entry.quick, 'optional', entry.key + ' 不应增加快速必检');
    assert.ok(entry.bodyPartExample && entry.noteExample, entry.key + ' 应提供部位与现象示例');
  });
  assert.deepEqual(
    added.filter((entry) => entry.full === 'required').map((entry) => entry.key),
    ['glass_damage', 'wheel_bolt', 'window_lock', 'ac_cooling', 'cabin_filter', 'coolant_hose', 'brake_handbrake']
  );
  assert.deepEqual(precheckChecklistStats('quick'), { total: 40, required: 13, optional: 23, conditional: 4 });
  assert.deepEqual(precheckChecklistStats('full'), { total: 40, required: 32, optional: 0, conditional: 8 });
  // 原有分组内前序位置保持不变
  assert.equal(PRECHECK_CHECKLIST[0].items[0].key, 'light_low_high');
  assert.equal(PRECHECK_CHECKLIST[0].items[9].key, 'body_parts');
  assert.equal(PRECHECK_CHECKLIST[1].items[5].key, 'fault_light');
  assert.equal(PRECHECK_CHECKLIST[2].items[0].key, 'brake_thickness');
});

test('路试按需触发，不作为每台车必做项', () => {
  const road = PRECHECK_CHECKLIST.find((group) => group.group === 'road');
  road.items.forEach((item) => {
    assert.equal(item.quick, 'conditional');
    assert.equal(item.full, 'conditional');
  });
});

test('接车登记字段包含必填车牌、里程、诉求及条件性症状说明', () => {
  const fields = PRECHECK_INTAKE_FIELDS;
  assert.ok(fields.find((field) => field.key === 'plate' && field.required === true));
  assert.ok(fields.find((field) => field.key === 'mileage' && field.required === true));
  assert.ok(fields.find((field) => field.key === 'demand' && field.required === true));
  assert.ok(fields.find((field) => field.key === 'symptomCondition' && field.required === 'conditional'));
});

test('规则常量固化方案 C 与已确认口径', () => {
  assert.deepEqual(ABNORMAL_REQUIRED_FIELDS, ['handling', 'bodyPart', 'note']);
  assert.equal('abnormalEvidenceRequired' in PRECHECK_RULES, false, '不得保留暗示异常照片必填的旧字段');
  assert.equal(PRECHECK_RULES.quickMarkAllNormalExcludesSafety, true);
  assert.equal(PRECHECK_RULES.draftSaveAlwaysAllowed, true);
  assert.equal(PRECHECK_RULES.retryFailedUploadsOnNetworkRestore, true);
  assert.equal(PRECHECK_RULES.completionBlocksOnFailedPhotos, true);
  assert.equal(PRECHECK_RULES.completionRequiresResolvedRequiredItems, true);
  assert.equal(PRECHECK_RULES.liftUnavailableBlocksNormal, true);
  assert.equal(PRECHECK_RULES.routinePrecheckFree, true);
  assert.equal(PRECHECK_RULES.paidDiagnosisRequiresPriorAuthorization, true);
});
