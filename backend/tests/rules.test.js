const test = require('node:test');
const assert = require('node:assert/strict');
const {
  assertQuoteLines,
  assertHandover,
  assertOrderNotDelivered,
  assertInspectionStateTransition,
  assertLockedSnapshot,
  inspectionItemChangeAllowed
} = require('../src/domain/rules');
const { normalizeItems } = require('../src/services/order-service');
const { parse, quoteSchema } = require('../src/schemas/order');

const photos = [{ id: 'p1', caption: '前刹车片磨损接近下限', captionStatus: 'confirmed' }];

function handoverPayload(overrides) {
  return {
    oldParts: 'keep',
    cleaned: true,
    settled: true,
    finalMileage: '43,000 km',
    pendingConfirmed: true,
    warrantyConfirmed: true,
    ownerConfirmed: true,
    warrantyNote: '按实际配件质保；如有异响及时回店检查',
    photos: [{ url: 'test-image://final.jpg', evidenceKind: 'delivery' }],
    ...overrides
  };
}

function line(overrides) {
  return Object.assign({
    name: '前刹车片更换',
    qty: 1,
    price: 38000,
    supplyType: 'service',
    evidence: { photoId: 'p1', note: '照片与说明对应' }
  }, overrides);
}

test('报价接受分单位的正整数和已确认照片依据', () => {
  assert.doesNotThrow(() => assertQuoteLines([line()], photos));
});

test('普通报价允许不关联照片和说明，允许 0 元免费行但拒绝负价与跨单照片', () => {
  assert.doesNotThrow(() => assertQuoteLines([line({ evidence: null })], []));
  assert.doesNotThrow(() => assertQuoteLines([line({ evidence: { photoId: '', note: '' } })], []));
  // 0 元免费/赠送项允许（如首保免费、赠送洗车）；负价仍拒绝。
  assert.doesNotThrow(() => assertQuoteLines([line({ price: 0 })], photos));
  assert.throws(() => assertQuoteLines([line({ price: -1 })], photos), /金额/);
  assert.throws(() => assertQuoteLines([line()], []), /不属于本维修单/);
});

test('报价数量允许最多两位小数并带选填单位，检测费数量固定为 1 且不带单位', () => {
  assert.doesNotThrow(() => assertQuoteLines([line({ name: '更换机油', qty: 4.5, unit: '升' })], photos));
  assert.doesNotThrow(() => assertQuoteLines([line({ unit: '' })], photos));
  assert.throws(() => assertQuoteLines([line({ qty: 1.234 })], photos), /最多两位小数/);
  assert.throws(() => assertQuoteLines([line({ qty: 0 })], photos), /数量必须大于 0/);
  assert.throws(() => assertQuoteLines([line({ unit: '一二三四五六七八九十一' })], photos), /单位不能超过 10 个字/);
  const inspection = { kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 20000, feeTerms: '检测费可抵扣后续维修费' };
  assert.throws(() => assertQuoteLines([{ ...inspection, price: 0 }], []), /检测费金额必须大于 0/);
  assert.throws(() => assertQuoteLines([{ ...inspection, qty: 2 }], []), /检测费数量固定为 1/);
  assert.throws(() => assertQuoteLines([{ ...inspection, unit: '次' }], []), /不带单位/);
});

test('报价请求体接受小数数量、选填单位与 0 元免费行，负价与超长单位仍被拒绝', () => {
  const parsed = parse(quoteSchema, {
    kind: 'main',
    lines: [
      { kind: 'repair', name: '更换机油', qty: 4.5, unit: '升', price: 12000, supplyType: 'service' },
      { kind: 'repair', name: '赠送洗车', qty: 1, price: 0, supplyType: 'service' }
    ]
  });
  assert.equal(parsed.lines[0].qty, 4.5);
  assert.equal(parsed.lines[0].unit, '升');
  assert.equal(parsed.lines[1].price, 0);
  assert.equal(parsed.lines[1].unit, '');
  assert.throws(() => parse(quoteSchema, {
    lines: [{ name: '更换刹车片', qty: 1, price: -1, supplyType: 'service' }]
  }));
  assert.throws(() => parse(quoteSchema, {
    lines: [{ name: '更换机油', qty: 1, unit: '一二三四五六七八九十一', price: 100, supplyType: 'service' }]
  }));
  const withScopePart = parse(quoteSchema, {
    kind: 'main',
    lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '检测费可抵扣', scopePart: '发动机机舱、底盘' }]
  });
  assert.equal(withScopePart.lines[0].scopePart, '发动机机舱、底盘');
  const legacyInspection = parse(quoteSchema, {
    kind: 'main',
    lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '检测费可抵扣' }]
  });
  assert.equal(legacyInspection.lines[0].scopePart, '');
});

test('深度诊断/拆检费是唯一固定首行，约定只需非空且不超过 80 字', () => {
  const inspection = {
    kind: 'inspection',
    name: '深度诊断/拆检费',
    qty: 1,
    price: 20000,
    feeTerms: '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费',
    evidence: { photoId: '', note: '' }
  };
  assert.doesNotThrow(() => assertQuoteLines([inspection, line({ evidence: null })], []));
  assert.throws(() => assertQuoteLines([{ ...inspection, feeTerms: '' }], []), /收取约定/);
  assert.throws(() => assertQuoteLines([{ ...inspection, feeTerms: '   ' }], []), /收取约定/);
  assert.throws(() => assertQuoteLines([{ ...inspection, name: '检查费' }], []), /固定/);
  assert.throws(() => assertQuoteLines([inspection, inspection], []), /只能有一行/);
  // 自定义原文、含分号的旧约定和重复句子都不再被白名单或逐项校验拦截。
  assert.doesNotThrow(() => assertQuoteLines([{ ...inspection, feeTerms: '本店维修则免收检测费' }], []));
  assert.doesNotThrow(() => assertQuoteLines([{ ...inspection, feeTerms: '后续抵扣维修费；不修也要付' }], []));
  assert.doesNotThrow(() => assertQuoteLines([{ ...inspection, feeTerms: '本店维修则免收检测费；本店维修则免收检测费' }], []));
  assert.throws(() => assertQuoteLines([{ ...inspection, feeTerms: '检'.repeat(81) }], []), /80 个字/);
});

test('检查类与未确诊条件项目不能作为单独报价行，纯维修动作项目照常通过', () => {
  for (const name of [
    '灯光检查',
    '拆检正时罩盖',
    '检查是否需要更换刹车片',
    '检查并视情况更换刹车盘',
    '视情况更换刹车盘',
    '按需更换刹车片',
    '检查刹车盘并按需更换',
    '左前大灯检查与近光灯泡更换',
    '检查刹车盘并更换'
  ]) {
    assert.throws(
      () => assertQuoteLines([line({ name, evidence: null })], []),
      /不能作为正式报价项目.*深度诊断\/拆检费/,
      `应拦截：${name}`
    );
  }
  assert.throws(
    () => assertQuoteLines([line({ name: '灯光检查', evidence: null })], [], { kind: 'supplement' }),
    /新增报价不能包含「深度诊断\/拆检费」/
  );
  assert.doesNotThrow(() => assertQuoteLines([
    line({ name: '更换前刹车盘', evidence: null }),
    line({ name: '左前大灯近光灯泡更换', evidence: null }),
    line({ name: '四轮定位（含道路测试）', evidence: null }),
    line({ name: '左前刹车分泵拆装检修', evidence: null })
  ], []));
});

test('含配件报价只需说明来源，品牌和型号规格选填，纯服务行不强制', () => {
  assert.throws(() => assertQuoteLines([line({ supplyType: undefined, evidence: null })], []), /纯服务\/工时或含配件/);
  assert.doesNotThrow(() => assertQuoteLines([line({ supplyType: 'service', evidence: null })], []));
  const parts = {
    supplyType: 'parts',
    partSource: 'store',
    partBrand: '博世',
    partModel: '0986AB1195'
  };
  assert.doesNotThrow(() => assertQuoteLines([line({ ...parts, evidence: null })], []));
  assert.doesNotThrow(() => assertQuoteLines([line({ ...parts, partBrand: '', partModel: '', evidence: null })], []));
  assert.throws(() => assertQuoteLines([line({ ...parts, partSource: '', evidence: null })], []), /配件来源/);
});

test('待配文照片不能进入报价', () => {
  assert.throws(
    () => assertQuoteLines([line()], [{ id: 'p1', caption: '待配文', captionStatus: 'pending' }]),
    /确认说明/
  );
});

test('检查项不自动关联接车照片或未配文照片，只自动关联已说明的检查照片', () => {
  const payload = {
    inspectState: 'done',
    items: [{ name: '前刹车片厚度', state: 'fix', disposition: 'quote' }]
  };
  const intakeOnly = normalizeItems(payload, [
    { id: 'p_intake', stage: 'intake', caption: '车辆外观', captionStatus: 'confirmed' }
  ], [], false);
  assert.equal(intakeOnly[0].photoId, null);

  const pendingOnly = normalizeItems(payload, [
    { id: 'p_pending', stage: 'inspect', caption: '', captionStatus: 'pending' }
  ], [], false);
  assert.equal(pendingOnly[0].photoId, null);

  const quotable = normalizeItems(payload, [
    { id: 'p_pending', stage: 'inspect', caption: '', captionStatus: 'pending' },
    { id: 'p_ready', stage: 'inspect', caption: '刹车片厚度不足', captionStatus: 'confirmed' }
  ], [], false);
  assert.equal(quotable[0].photoId, 'p_ready');
});

test('改判为非异常的检查项不再保留原异常照片引用', () => {
  const existing = [{ id: 'i_bias', name: '跑偏', result: 'abnormal', photoId: 'p_bias', sortOrder: 0 }];
  const photos = [{ id: 'p_bias', stage: 'inspect', caption: '跑偏', captionStatus: 'confirmed' }];
  const normal = normalizeItems({ items: [{ name: '跑偏', result: 'normal' }] }, photos, existing, false);
  assert.equal(normal[0].photoId, null);
  const abnormal = normalizeItems(
    { items: [{ name: '跑偏', result: 'abnormal', handling: 'suggest' }] },
    photos,
    existing,
    false
  );
  assert.equal(abnormal[0].photoId, 'p_bias');
});

test('交车要求当前报价已确认、竣工检验与清洁确认，结算由服务端按状态核验', () => {
  const order = {
    deliveredAt: null,
    cancelledAt: null,
    report: null,
    qualityStatus: 'passed',
    completionDeclaredAt: new Date('2026-12-09T06:00:00Z'),
    certificateIssued: false,
    intakeMileage: 42300,
    repairWorks: [],
    settlement: { kind: 'repair', status: 'settled' },
    quotes: [{ kind: 'main', status: 'confirmed', createdAt: new Date(), lines: [] }]
  };
  assert.doesNotThrow(() => assertHandover(order, handoverPayload()));
  assert.throws(() => assertHandover(order, handoverPayload({ cleaned: false })), /工具无遗留|随车物品/);
  // 交车页不再提供“维修结算已完成”勾选：payload 不传或传 false 都不影响由服务端核验 settlement.status。
  const withoutSettledCheck = handoverPayload({ settled: false });
  delete withoutSettledCheck.settled;
  assert.doesNotThrow(() => assertHandover(order, withoutSettledCheck));
  assert.throws(
    () => assertHandover({ ...order, quotes: [{ kind: 'main', status: 'sent', createdAt: new Date() }] }, handoverPayload()),
    /确认主报价/
  );
  assert.throws(() => assertHandover({ ...order, qualityStatus: 'pending' }, handoverPayload()), /竣工检验合格/);
  assert.throws(() => assertHandover({ ...order, completionDeclaredAt: null }, handoverPayload()), /竣工检验并留档/);
  assert.doesNotThrow(() => assertHandover({
    ...order, certificateIssued: null, certificateNo: '', certificateNote: ''
  }, handoverPayload()));
  assert.throws(() => assertHandover({ ...order, settlement: null }, handoverPayload()), /收款结清/);
  assert.throws(() => assertHandover(order, handoverPayload({ finalMileage: '41000' })), /不能小于进店里程/);
  assert.throws(() => assertHandover(order, handoverPayload({ photos: [] })), /最终车况/);
  assert.throws(() => assertHandover(order, handoverPayload({ ownerConfirmed: false })), /车主.*确认接车/);
  assert.throws(() => assertHandover(order, handoverPayload({ pendingConfirmed: false })), /未施工/);
  assert.throws(() => assertHandover(order, handoverPayload({ warrantyConfirmed: false })), /质保/);
  assert.throws(() => assertHandover(order, handoverPayload({ warrantyNote: '' })), /质保与后续/);
});

test('仅诊断结算允许无主报价、无质检交车，但必须确认复原且无旧件', () => {
  const order = {
    deliveredAt: null,
    cancelledAt: null,
    report: null,
    qualityStatus: '',
    intakeMileage: 42300,
    quotes: [],
    settlement: { kind: 'diagnosis_only', status: 'settled' }
  };
  assert.doesNotThrow(() => assertHandover(order, handoverPayload({ oldParts: 'none' })));
  assert.throws(() => assertHandover(order, handoverPayload({ oldParts: 'take' })), /无旧件/);
  assert.throws(() => assertHandover(order, handoverPayload({ oldParts: 'none', cleaned: false })), /复原/);
});

test('重复交车返回状态冲突', () => {
  assert.throws(
    () => assertHandover({ deliveredAt: new Date(), report: {}, quotes: [] }, { oldParts: 'keep', cleaned: true, settled: true }),
    /已经交车/
  );
});

test('已交车订单禁止继续修改检测记录', () => {
  assert.throws(() => assertOrderNotDelivered({ deliveredAt: new Date(), report: null }), /已交车/);
  assert.throws(() => assertOrderNotDelivered({ deliveredAt: null, report: {} }), /已交车/);
  assert.doesNotThrow(() => assertOrderNotDelivered({ deliveredAt: null, report: null }));
});

test('报价发出后禁止回退检测状态，但允许继续检测', () => {
  const order = { inspectState: 'done', quotes: [{ status: 'sent', issuedAt: new Date() }] };
  assert.throws(() => assertInspectionStateTransition(order, 'skipped'), /原检测结论不能覆盖或回退/);
  assert.throws(() => assertInspectionStateTransition(order, 'normal'), /原检测结论不能覆盖或回退/);
  assert.doesNotThrow(() => assertInspectionStateTransition(order, 'doing'));
  assert.doesNotThrow(() => assertInspectionStateTransition(order, 'done'));
  assert.throws(
    () => assertInspectionStateTransition({ ...order, inspectState: 'normal' }, 'doing'),
    /原检测结论不能覆盖/
  );
  assert.doesNotThrow(() => assertInspectionStateTransition({ ...order, inspectState: 'normal' }, 'normal'));
  assert.doesNotThrow(() => assertInspectionStateTransition({ inspectState: 'done', quotes: [] }, 'skipped'));
});

test('报价后的原照片和检测项只能保留，空白项可补判或移除', () => {
  const existingPhotos = [{ id: 'p1', url: 'a.jpg', caption: '原始说明', stage: 'inspect', captionStatus: 'confirmed' }];
  const incomingPhotos = [{ id: 'p1', url: 'a.jpg', caption: '篡改说明', stage: 'inspect' }];
  assert.throws(
    () => assertLockedSnapshot({
      label: '照片及说明',
      existing: existingPhotos,
      incoming: incomingPhotos,
      idOf: (photo) => photo.id,
      signature: (photo) => JSON.stringify([photo.url, photo.caption, photo.stage]),
      removable: (photo) => photo.captionStatus !== 'confirmed'
    }),
    /原照片及说明不可修改/
  );
  assert.throws(
    () => assertLockedSnapshot({
      label: '检测项',
      existing: [{ id: 'i1', name: '刹车片', state: 'fix', photoId: 'p1', note: '薄' }],
      incoming: [],
      idOf: (item) => item.id,
      signature: (item) => JSON.stringify([item.name, item.state, item.photoId, item.note]),
      removable: (item) => item.state === ''
    }),
    /原检测项不可删除/
  );
  assert.doesNotThrow(() => assertLockedSnapshot({
    label: '检测项',
    existing: [{ id: 'i1', name: '胎压', state: '', photoId: null, note: null }],
    incoming: [],
    idOf: (item) => item.id,
    signature: (item) => JSON.stringify([item.name, item.state, item.photoId, item.note]),
    removable: (item) => item.state === ''
  }));
});

test('报价发出后，只有空白项和记为未检查的项可以补录结论', () => {
  // 记为「未检查」的项允许补检补录结论，也允许恢复为待检查。
  assert.equal(inspectionItemChangeAllowed(
    { name: '刹车片厚度', state: '', result: 'unchecked' },
    { name: '刹车片厚度', state: '', result: 'normal' }
  ), true);
  assert.equal(inspectionItemChangeAllowed(
    { name: '刹车片厚度', state: '', result: 'unchecked' },
    { name: '刹车片厚度', state: '', result: '' }
  ), true);
  // 空白项仍可补判结论，原来那条「空白可补判」的规则不变。
  assert.equal(inspectionItemChangeAllowed(
    { name: '胎压', state: '', result: '' },
    { name: '胎压', state: '', result: 'normal' }
  ), true);
  // 已有正常 / 异常结论的项不能改判，原报价依据保持不变。
  assert.equal(inspectionItemChangeAllowed(
    { name: '刹车片厚度', state: '', result: 'normal' },
    { name: '刹车片厚度', state: '', result: 'abnormal' }
  ), false);
  assert.equal(inspectionItemChangeAllowed(
    { name: '刹车片厚度', state: 'fix', result: '' },
    { name: '刹车片厚度', state: 'ok', result: '' }
  ), false);
  // 名称变化的记录一律不允许，避免换项目绕过锁定。
  assert.equal(inspectionItemChangeAllowed(
    { name: '刹车片厚度', state: '', result: 'unchecked' },
    { name: '更换刹车片', state: '', result: 'normal' }
  ), false);
});
