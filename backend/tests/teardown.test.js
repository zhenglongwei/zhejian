const test = require('node:test');
const assert = require('node:assert/strict');
const teardownDomain = require('../src/domain/teardown');
const teardown = require('../src/services/teardown-service');

const AUTH = { storeId: 's1', employeeId: 'u_chen', actorName: '陈师傅', name: '陈师傅' };

async function createAuthOk(db, payload = {}, auth = AUTH) {
  try {
    return await teardown.createAuthorization('o1', payload, auth, { client: db });
  } catch (error) {
    if (error && error.code === 'SOFT_BASIS_CONFIRM_REQUIRED' && error.data && error.data.token) {
      return teardown.createAuthorization('o1', Object.assign({}, payload, { semanticToken: error.data.token }), auth, { client: db });
    }
    throw error;
  }
}

function baseOrder(overrides = {}) {
  return Object.assign({
    id: 'o1', storeId: 's1', plateNumber: '浙A12345',
    vehicle: { brand: '大众', model: '朗逸', vin: 'VIN1' },
    store: { name: '测试店', phone: '0571-88888888' },
    ownerRequest: '刹车异响', symptomCondition: '冷车起步时',
    intakeMileage: 68000,
    precheckCompletedAt: new Date(), precheckMode: 'quick',
    inspectionItems: [
      { id: 'i1', name: '刹车片厚度', result: 'abnormal', handling: 'now', bodyPart: '前轮', note: '磨损接近极限' },
      { id: 'i2', name: '轮胎花纹', result: 'normal', handling: '', bodyPart: '', note: '' }
    ],
    quotes: [], photos: [], intakeConfirmations: [], repairWorks: [], cases: [], audits: [],
    diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    precheckReports: [], settlement: null, report: null,
    deliveredAt: null, cancelledAt: null, startedAt: null, repairCompletedAt: null,
    qualityStatus: '', createdAt: new Date(), updatedAt: new Date()
  }, overrides);
}

// 内存版 Prisma：只实现拆检环节用到的查询与写入。
function createDb(order) {
  const state = { order, judgments: [], audits: [] };
  const db = {
    state,
    $transaction: async (callback) => callback(db),
    $queryRaw: async () => [],
    repairOrder: { findFirst: async () => state.order },
    aiJudgment: {
      async findMany({ where }) {
        return state.judgments.filter((row) => {
          if (where.orderId && row.orderId !== where.orderId) return false;
          if (where.stage && row.stage !== where.stage) return false;
          if (where.kind && where.kind.in && !where.kind.in.includes(row.kind)) return false;
          return true;
        });
      },
      async findFirst({ where }) {
        return state.judgments.find((row) => row.id === where.id && row.orderId === where.orderId) || null;
      },
      async findUnique({ where }) {
        const key = where.orderId_stage_kind_targetKey_inputHash;
        return state.judgments.find((row) => row.orderId === key.orderId && row.stage === key.stage
          && row.kind === key.kind && row.targetKey === key.targetKey && row.inputHash === key.inputHash) || null;
      },
      async create({ data }) {
        const row = Object.assign({
          status: 'pending', decidedById: '', decidedByName: '', decidedAt: null,
          decisionNote: '', override: null, createdAt: new Date(), updatedAt: new Date()
        }, data);
        state.judgments.push(row);
        return row;
      },
      async update({ where, data }) {
        const row = state.judgments.find((item) => item.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }
    },
    teardownItem: {
      async findFirst({ where }) {
        return state.order.teardownItems.find((item) => item.orderId === where.orderId && item.part === where.part) || null;
      },
      async aggregate() {
        const sorts = state.order.teardownItems.map((item) => item.sortOrder || 0);
        return { _max: { sortOrder: sorts.length ? Math.max(...sorts) : null } };
      },
      async create({ data }) {
        const row = Object.assign({
          authorizationId: '', result: '', finding: '', photoId: '',
          createdAt: new Date(), updatedAt: new Date()
        }, data);
        state.order.teardownItems.push(row);
        return row;
      },
      async update({ where, data }) {
        const row = state.order.teardownItems.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      },
      async updateMany({ where, data }) {
        let count = 0;
        state.order.teardownItems.forEach((item) => {
          if (where.id.in.includes(item.id) && item.orderId === where.orderId) {
            Object.assign(item, data);
            count += 1;
          }
        });
        return { count };
      },
      async delete({ where }) {
        state.order.teardownItems = state.order.teardownItems.filter((item) => item.id !== where.id);
        return { id: where.id };
      }
    },
    teardownReport: {
      async create({ data }) {
        const row = Object.assign({ publishedAt: new Date(), createdAt: new Date() }, data);
        state.order.teardownReports.unshift(row);
        return row;
      }
    },
    diagnosticAuthorization: {
      async create({ data }) {
        const row = Object.assign({ createdAt: new Date() }, data);
        state.order.diagnosticAuthorizations.unshift(row);
        return row;
      }
    },
    photo: {
      async create({ data }) {
        const row = Object.assign({ createdAt: new Date() }, data);
        state.order.photos.push(row);
        return row;
      }
    },
    auditTrail: {
      async create({ data }) {
        state.audits.push(data);
        return data;
      }
    }
  };
  return db;
}

function aiReply(parts) {
  return async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ parts }) } }] })
  });
}

const AI_CONFIG = { baseUrl: 'https://ai.test', apiKey: 'k', model: 'qwen-plus', timeoutMs: 1000 };

async function addItem(db, overrides = {}) {
  return teardown.saveItems('o1', {
    items: [Object.assign({
      part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限', inspectTarget: '分泵活塞是否卡滞、是否有渗漏', source: 'precheck', sourceItemName: '刹车片厚度'
    }, overrides)]
  }, AUTH, { client: db });
}

test('交车/取消后才锁定拆检；仅已有竣工声明（report）而未交车仍可补登记部位', async () => {
  // 已生成竣工报告但尚未交车、未取消：仍属在修单，可补登记拆检部位
  const activeDb = createDb(baseOrder({ report: { ownerConfirmed: true } }));
  const activeView = await addItem(activeDb);
  assert.equal(activeView.finished, false, '未交车未取消，竣工报告不锁定拆检');
  assert.equal(activeView.canEditItems, true, '未交车阶段可补登记拆检部位');

  // 已交车：锁定
  const deliveredDb = createDb(baseOrder({ deliveredAt: new Date() }));
  await assert.rejects(() => addItem(deliveredDb), /已交车/);

  // 已取消：锁定
  const cancelledDb = createDb(baseOrder({ cancelledAt: new Date() }));
  await assert.rejects(() => addItem(cancelledDb), /已结束/);
});

test('拆检授权必须写明明确费用：上限授权与按实结算被拒绝，风险必填；0 元免费拆检可授权', () => {
  assert.throws(() => teardownDomain.assertAuthorizationTerms({ amount: 20000, feeTerms: '费用上限 300 元，按实结算', risks: '可能损坏卡扣' }),
    (error) => error.code === 'TEARDOWN_OPEN_ENDED_FEE');
  assert.throws(() => teardownDomain.assertAuthorizationTerms({ amount: 20000, feeTerms: '不修也要付', risks: '' }), /风险/);
  assert.doesNotThrow(() => teardownDomain.assertAuthorizationTerms({ amount: 20000, feeTerms: '不修也要付', risks: '无' }));
  assert.doesNotThrow(() => teardownDomain.assertAuthorizationTerms({ amount: 0, feeTerms: '本次免费拆检不收费', risks: '可能损坏卡扣' }));
  assert.throws(() => teardownDomain.assertAuthorizationTerms({ amount: -100, feeTerms: '不修也要付', risks: '风险' }), /费用/);
  assert.throws(() => teardownDomain.assertAuthorizationTerms({ amount: 0, feeTerms: '', risks: '风险' }), /约定|费用/);
  assert.doesNotThrow(() => teardownDomain.assertAuthorizationTerms({ amount: 20000, feeTerms: '不修也要付', risks: '可能损坏卡扣' }));
});

test('AI 只出清单草稿：缺项或编造预检依据的行被丢弃，车型补充项保留', () => {
  const facts = { abnormal: [{ name: '刹车片厚度' }] };
  const plan = teardown.parsePlan(JSON.stringify({
    parts: [
      { part: '前刹车分泵', why: '预检磨损接近极限', lookFor: '活塞是否卡滞', source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检异常', confidence: 'high' },
      { part: '刹车盘', why: '磨损', lookFor: '厚度', source: 'precheck', sourceItemName: '刹车盘厚度', basis: '预检异常', confidence: 'medium' },
      { part: '转向拉杆', why: '', lookFor: '旷量', source: 'precheck', sourceItemName: '刹车片厚度', basis: '预检异常', confidence: 'low' },
      { part: '正时罩盖', why: '该车型常见渗漏', lookFor: '密封垫是否渗漏', source: 'vehicle', sourceItemName: '', basis: '车型常见故障', confidence: 'medium' }
    ]
  }), facts);
  assert.deepEqual(plan.parts.map((item) => item.part), ['前刹车分泵', '正时罩盖']);
  assert.equal(plan.parts[0].sourceItemName, '刹车片厚度');
  assert.equal(plan.parts[1].source, 'vehicle');
  assert.deepEqual(plan.undecided, ['刹车盘', '转向拉杆']);
  assert.match(teardown.buildPrompt(Object.assign({ demand: '刹车异响', symptomCondition: '', brand: '大众', model: '朗逸', modelYear: '', mileage: 68000 }, facts)),
    /以预检异常项为主/);
});

test('拆检清单草稿必须逐项过目：范围涉及价格，不允许批量确认', async () => {
  const db = createDb(baseOrder());
  const view = await teardown.draftPlan('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([{
      part: '前刹车分泵', why: '预检磨损接近极限', lookFor: '活塞是否卡滞', source: 'precheck',
      sourceItemName: '刹车片厚度', basis: '预检异常项指向分泵', confidence: 'high'
    }])
  });
  assert.equal(view.judgments.length, 1);
  const judgment = view.judgments[0];
  assert.equal(judgment.part, '前刹车分泵');
  assert.equal(judgment.risk, 'price');
  assert.equal(judgment.requiresIndividualReview, true);
  assert.equal(view.items.length, 0, '草稿不写入清单');
  assert.equal(view.canAuthorize, false);

  // 确认之后才进清单；清单项不带任何拆检结果。
  const accepted = await teardown.decidePlanItem('o1', judgment.judgmentId, { action: 'accept' }, AUTH, { client: db });
  assert.equal(accepted.judgment.status, 'accepted');
  assert.equal(accepted.teardown.items.length, 1);
  assert.equal(accepted.teardown.items[0].result, '');
  assert.equal(accepted.teardown.items[0].source, 'precheck');
  assert.equal(accepted.teardown.canAuthorize, true);

  // 已拍板的判断不能改判；否决与改判都不影响已确认的清单项。
  await assert.rejects(() => teardown.decidePlanItem('o1', judgment.judgmentId, { action: 'reject' }, AUTH, { client: db }), /不能改判/);
  assert.equal((await teardown.getTeardown('o1', AUTH, { client: db })).items.length, 1);
  const second = await teardown.draftPlan('o1', { force: true }, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([{
      part: '转向拉杆', why: '异响可能来自拉杆', lookFor: '球头旷量', source: 'precheck',
      sourceItemName: '刹车片厚度', basis: '预检异常', confidence: 'medium'
    }])
  });
  const secondJudgment = second.judgments.find((item) => item.part === '转向拉杆');
  const override = await teardown.decidePlanItem('o1', secondJudgment.judgmentId, {
    action: 'override', part: '转向拉杆球头', reason: '店员核对后确认要拆球头', inspectTarget: '球头旷量与防尘套'
  }, AUTH, { client: db });
  assert.equal(override.judgment.status, 'rejected');
  assert.equal(override.judgment.overridden, true);
  const created = override.teardown.items.find((item) => item.part === '转向拉杆球头');
  assert.ok(created);
  assert.equal(created.source, 'manual');
  assert.equal(created.reason, '店员核对后确认要拆球头');
});

test('预检未完成也能登记拆检项并发起授权；未获车主授权仍不能记录拆检结果', async () => {
  const db = createDb(baseOrder({ precheckCompletedAt: null }));
  const view = await addItem(db);
  assert.equal(view.items.length, 1);
  assert.equal(view.canAuthorize, true, '拆检项已并入同一份检测清单，预检未完成也能发起授权');

  const pending = await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '可能损坏卡扣'
  }, AUTH, { client: db });
  assert.equal(pending.authorizations[0].status, 'pending');
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: pending.items[0].id, result: 'normal' }]
  }, AUTH, { client: db }), (error) => error.code === 'TEARDOWN_NOT_AUTHORIZED');

  // AI 拆检草稿以预检异常项为依据，仍要等预检完成。
  await assert.rejects(() => teardown.draftPlan('o1', {}, AUTH, {
    client: db,
    aiConfig: AI_CONFIG,
    fetchImpl: aiReply([])
  }), (error) => error.code === 'TEARDOWN_PRECHECK_REQUIRED');
});

test('授权绑定清单并写明部位；车主确认之前不能记录任何拆检结果', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  const pending = await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'pending'
  }, AUTH, { client: db });
  const authorization = pending.authorizations[0];
  assert.equal(authorization.status, 'pending');
  assert.equal(authorization.kind, 'disassembly');
  assert.deepEqual(authorization.parts, ['前刹车分泵']);
  assert.match(authorization.scopeReason, /拆检部位：前刹车分泵/);
  assert.equal(pending.items[0].editable, false, '已发起授权的部位不能再改');
  assert.equal(pending.items[0].recordable, false);
  assert.equal(pending.canRecord, false);

  const itemId = pending.items[0].id;
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'normal' }]
  }, AUTH, { client: db }), (error) => error.code === 'TEARDOWN_NOT_AUTHORIZED');
  await assert.rejects(() => teardown.saveItems('o1', { removeIds: [itemId] }, AUTH, { client: db }), /不能删除/);

  // 车主确认之后才允许拆、才允许记录结果。
  db.state.order.diagnosticAuthorizations[0].status = 'confirmed';
  db.state.order.diagnosticAuthorizations[0].confirmedAt = new Date();
  db.state.order.diagnosticAuthorizations[0].confirmChannel = 'owner_link';
  const recorded = await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'abnormal', finding: '分泵活塞卡滞', photos: [{ url: 'storage://p1.jpg', caption: '分泵活塞' }] }]
  }, AUTH, { client: db });
  assert.equal(recorded.items[0].result, 'abnormal');
  assert.equal(recorded.items[0].photos.length, 1);
  assert.equal(recorded.canPublish, true);
});

test('拆检现场照片未写说明时按部位和发现自动生成已确认说明，可用于后续增项报价', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  await createAuthOk(db, {
    amount: 10000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'staff_recorded'
  }, AUTH, { client: db });
  const itemId = db.state.order.teardownItems[0].id;
  await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'abnormal', finding: '活塞发卡', photos: [{ url: 'storage://teardown-auto.jpg' }] }]
  }, AUTH, { client: db });
  const saved = db.state.order.photos.find((photo) => photo.url === 'storage://teardown-auto.jpg');
  assert.ok(saved, '拆检照片已落库');
  assert.equal(saved.stage, 'teardown');
  assert.equal(saved.captionStatus, 'confirmed');
  assert.equal(saved.captionSource, 'auto');
  assert.match(saved.caption, /前刹车分泵/);
  assert.match(saved.caption, /活塞发卡/);
});

test('拆检中扩大范围必须重新发起授权；异常发现必须写现象并留照片', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  const view = await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'staff_recorded'
  }, AUTH, { client: db });
  assert.equal(view.authorizations[0].status, 'confirmed');
  assert.equal(view.authorizations[0].confirmChannel, 'staff_recorded');
  assert.match(db.state.audits[db.state.audits.length - 1].text, /店员核对线下确认/);

  // 扩大范围：新部位没有授权，不能记录结果。
  const expanded = await addItem(db, { part: '刹车盘', reason: '磨损', inspectTarget: '厚度与跳动', source: 'manual', sourceItemName: '' });
  const newItem = expanded.items.find((item) => item.part === '刹车盘');
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: newItem.id, result: 'normal' }]
  }, AUTH, { client: db }), (error) => error.code === 'TEARDOWN_NOT_AUTHORIZED');

  // 重新发起一次授权后才能拆。
  const reauthorized = await createAuthOk(db, {
    amount: 10000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', itemIds: [newItem.id]
  }, AUTH, { client: db });
  assert.equal(reauthorized.authorizations.length, 2);
  assert.deepEqual(reauthorized.authorizations[0].parts, ['刹车盘']);

  // 异常发现缺现象或缺照片都不允许保存。
  const firstId = view.items[0].id;
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: firstId, result: 'abnormal', finding: '' }]
  }, AUTH, { client: db }), /写明现象/);
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: firstId, result: 'abnormal', finding: '活塞卡滞' }]
  }, AUTH, { client: db }), /照片/);
});

test('拆检报告只覆盖已确认授权的部位；未记录结果不能发布', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'staff_recorded'
  }, AUTH, { client: db });
  // 待车主确认的部位不进入报告。
  await addItem(db, { part: '刹车盘', reason: '磨损', inspectTarget: '厚度', source: 'manual', sourceItemName: '' });
  await createAuthOk(db, {
    amount: 10000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣'
  }, AUTH, { client: db });

  await assert.rejects(() => teardown.publishReport('o1', AUTH, { client: db }), (error) => error.code === 'TEARDOWN_RESULT_REQUIRED');

  const itemId = db.state.order.teardownItems.find((item) => item.part === '前刹车分泵').id;
  await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'abnormal', finding: '分泵活塞卡滞', photos: [{ url: 'storage://p1.jpg', caption: '分泵活塞' }] }]
  }, AUTH, { client: db });
  const published = await teardown.publishReport('o1', AUTH, { client: db });
  assert.equal(published.version, 1);
  const report = teardown.getReportForOwner(db.state.order);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].part, '前刹车分泵');
  assert.equal(report.findings[0].resultLabel, '拆检发现异常');
  assert.equal(report.authorizations.length, 1, '待确认授权的部位不进报告');
  assert.deepEqual(report.authorizations[0].items, [{
    id: itemId,
    part: '前刹车分泵',
    reason: '预检发现刹车片磨损接近极限'
  }], '授权快照带出每项拆检原因，供车主端授权记录展示');
  assert.equal(report.unchecked.length, 0);

  // 内容未变时重复发布不产生空版本。
  const again = await teardown.publishReport('o1', AUTH, { client: db });
  assert.equal(again.version, 1);
  assert.equal(db.state.order.teardownReports.length, 1);
});

test('拆检结果记全即自动生成报告快照，改结果更新版本，同内容不建空版本', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'staff_recorded'
  }, AUTH, { client: db });
  const itemId = db.state.order.teardownItems.find((item) => item.part === '前刹车分泵').id;
  assert.equal(db.state.order.teardownReports.length, 0, '没有结果时不生成报告');

  const saved = await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'normal', finding: '' }]
  }, AUTH, { client: db });
  assert.equal(db.state.order.teardownReports.length, 1, '结果记全自动生成第 1 版报告');
  assert.equal(saved.latestReport.version, 1);
  assert.equal(saved.allResultsRecorded, true);
  assert.equal(saved.hasAbnormalResult, false);
  assert.equal(saved.hasConfirmedRepairItems, false, '没有已确认维修项时标记为 false');

  // 同一结果重复保存不产生空版本。
  await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'normal', finding: '' }]
  }, AUTH, { client: db });
  assert.equal(db.state.order.teardownReports.length, 1);

  // 结果改成异常后版本递增。
  const changed = await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'abnormal', finding: '活塞卡滞', photos: [{ url: 'storage://p1.jpg', caption: '活塞卡滞' }] }]
  }, AUTH, { client: db });
  assert.equal(db.state.order.teardownReports.length, 2);
  assert.equal(changed.latestReport.version, 2);
  assert.equal(changed.hasAbnormalResult, true);
});

test('车主授权页能看到拆哪些部位、为什么必须拆、拆完看什么', async () => {
  const db = createDb(baseOrder());
  await addItem(db);
  const view = await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣'
  }, AUTH, { client: db });
  const authorizationId = view.authorizations[0].id;
  const items = teardown.authorizationItemViews(db.state.order, authorizationId);
  assert.deepEqual(items, [{
    part: '前刹车分泵',
    reason: '预检发现刹车片磨损接近极限',
    inspectTarget: '分泵活塞是否卡滞、是否有渗漏',
    nonTeardownSummary: '门店认为需拆检进一步确认',
    sourceLabel: '预检异常项',
    sourceItemName: '刹车片厚度'
  }]);
});

test('未拆检必须写明原因；正常项不留备注；报告里未拆检原因与预检未检查同一口径', async () => {
  const precheckReportService = require('../src/services/precheck-report-service');
  const db = createDb(baseOrder());
  await addItem(db);
  await createAuthOk(db, {
    amount: 20000, feeTerms: '不修也要付', risks: '拆装可能损坏卡扣', confirmChannel: 'staff_recorded'
  }, AUTH, { client: db });
  const itemId = db.state.order.teardownItems[0].id;

  assert.throws(() => teardownDomain.assertResult('unchecked', '  ', 0), /写明原因/);
  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'unchecked', finding: '  ' }]
  }, AUTH, { client: db }), /写明原因/);

  const normal = await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'normal', finding: '拆开检查未见异常' }]
  }, AUTH, { client: db });
  assert.equal(normal.items[0].finding, '', '正常项不留备注');

  const unchecked = await teardown.saveResults('o1', {
    items: [{ id: itemId, result: 'unchecked', finding: '车主暂不同意拆检' }]
  }, AUTH, { client: db });
  assert.equal(unchecked.items[0].finding, '车主暂不同意拆检');
  assert.equal(unchecked.canPublish, true);

  const published = await teardown.publishReport('o1', AUTH, { client: db });
  const report = teardown.getReportForOwner(db.state.order);
  assert.equal(report.unchecked.length, 1);
  assert.equal(report.unchecked[0].part, '前刹车分泵');
  assert.equal(report.unchecked[0].name, '前刹车分泵');
  assert.equal(report.unchecked[0].reason, '车主暂不同意拆检', '未拆检原因取 finding，不取「为什么必须拆」');
  assert.doesNotMatch(report.unchecked[0].reason, /预检发现/);

  // 发布后报告快照（给车主与公开预览看的那份）同一口径。
  const snapshot = published.snapshot || db.state.order.teardownReports[0].snapshot;
  assert.equal(snapshot.unchecked[0].reason, '车主暂不同意拆检');

  // 预检报告里的拆检段也同一口径，且未拆检项带出名称。
  const precheckSnapshot = precheckReportService.buildSnapshot(db.state.order);
  assert.equal(precheckSnapshot.teardown.unchecked.length, 1);
  assert.equal(precheckSnapshot.teardown.unchecked[0].part, '前刹车分泵');
  assert.equal(precheckSnapshot.teardown.unchecked[0].reason, '车主暂不同意拆检');
});

test('AI 不可用时手工流程不受影响', async () => {
  const db = createDb(baseOrder());
  await assert.rejects(() => teardown.draftPlan('o1', {}, AUTH, {
    client: db,
    aiConfig: { enabled: false, baseUrl: '', apiKey: '' }
  }), (error) => error.status === 503 && error.code === 'AI_NOT_CONFIGURED');
  const view = await addItem(db);
  assert.equal(view.items.length, 1);
  assert.equal(view.canAuthorize, true);
});

function quoteBackedOrder(overrides = {}) {
  return baseOrder(Object.assign({
    quotes: [{
      id: 'q1', kind: 'main', status: 'confirmed', version: 1, diagnosticAuthorizationId: 'da_q',
      lines: [{ id: 'l_da', kind: 'inspection', name: '深度诊断/拆检费', qty: 1, priceCents: 20000, feeTerms: '不修也要付', decision: 'agree' }]
    }],
    diagnosticAuthorizations: [{
      id: 'da_q', orderId: 'o1', kind: 'disassembly', amountCents: 20000, feeTerms: '不修也要付',
      status: 'confirmed', confirmChannel: 'owner_link', confirmedAt: new Date(),
      confirmedByName: '车主本人（专属链接）', scopeReason: '刹车异响需拆分泵', risks: '', createdByName: ''
    }]
  }, overrides));
}

test('报价已确认授权不自动吞并后续新登记部位；只有实际绑进授权的 parts 才算 quoteAuthorized', async () => {
  const order = quoteBackedOrder({
    teardownItems: [{
      id: 'ti0', orderId: 'o1', part: '刹车油管接头', reason: '漏油', inspectTarget: '接头密封',
      source: 'manual', sourceItemName: '', authorizationId: 'da_q', result: '', finding: '', photoId: '', sortOrder: 0
    }]
  });
  const db = createDb(order);
  const view = await addItem(db);
  assert.equal(view.quoteAuthorized, true, '已有授权确已绑定部位时如实显示已绑定范围');
  assert.equal(view.items.find((item) => item.part === '前刹车分泵').authorizationId, '', '新登记部位不自动并入历史已确认授权');

  await assert.rejects(() => teardown.saveResults('o1', {
    items: [{ id: view.items.find((item) => item.part === '前刹车分泵').id, result: 'normal' }]
  }, AUTH, { client: db }), (error) => error.code === 'TEARDOWN_NOT_AUTHORIZED');
});

test('登记在前的未绑定部位单独发起授权：不借用旧报价授权条款，需完整费用约定；软确认令牌只可用一次', async () => {
  const db = createDb(quoteBackedOrder({
    teardownItems: [{
      id: 'ti1', orderId: 'o1', part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限',
      inspectTarget: '分泵活塞是否卡滞', source: 'precheck', sourceItemName: '刹车片厚度',
      authorizationId: '', result: '', finding: '', photoId: '', sortOrder: 0
    }]
  }));
  const before = db.state.order.diagnosticAuthorizations.length;
  await assert.rejects(() => teardown.createAuthorization('o1', { itemIds: ['ti1'] }, AUTH, { client: db }), /拆检费用|费用约定|风险/);

  const payload = { itemIds: ['ti1'], amount: 0, feeTerms: '本次免费拆检不收费', risks: '拆装可能损伤卡钳螺丝' };
  await assert.rejects(() => teardown.createAuthorization('o1', payload, AUTH, { client: db }),
    (error) => error.code === 'SOFT_BASIS_CONFIRM_REQUIRED' && !!(error.data && error.data.token));

  // 伪造普通 JSON 对象不具备内部 semanticGrant，仍会被拦。
  await assert.rejects(() => teardown.createAuthorization('o1', Object.assign({}, payload, { semanticGrant: { ok: true } }), AUTH, { client: db }),
    (error) => error.code === 'SOFT_BASIS_CONFIRM_REQUIRED');

  // 第一次软确认签发 token：先调一次拿 token，确认通过后同一 basis 再发起不再重复弹。
  let token = '';
  try {
    await teardown.createAuthorization('o1', payload, AUTH, { client: db });
  } catch (error) {
    token = error.data.token;
  }
  const first = await teardown.createAuthorization('o1', Object.assign({}, payload, { semanticToken: token }), AUTH, { client: db });
  assert.equal(first.authorizations.length, before + 1);
  assert.equal(db.state.order.teardownItems[0].authorizationId, first.authorizations[0].id);
  assert.equal(db.state.order.teardownItems[0].authorizationId === 'da_q', false);
  assert.equal(db.state.order.teardownItems[0].basisConfirmedHash.length, 64);

  // 已绑到当前授权的部位不可再次发起；令牌重放也不能绕过参数核销。
  await assert.rejects(() => teardown.createAuthorization('o1', Object.assign({}, payload, { semanticToken: token }), AUTH, { client: db }));
});

test('手工页面发起授权不弹拆检必要性确认框，直接生成待车主确认授权并写已确认依据', async () => {
  const db = createDb(quoteBackedOrder({
    teardownItems: [{
      id: 'ti1', orderId: 'o1', part: '前刹车分泵', reason: '预检发现刹车片磨损接近极限',
      inspectTarget: '分泵活塞是否卡滞', source: 'manual', sourceItemName: '',
      authorizationId: '', result: '', finding: '', photoId: '', sortOrder: 0,
      nonTeardownBasis: { doubt: '外侧刹车片偏磨', checks: [{ status: 'not_done', reasonCode: 'inconclusive_by_method', note: '' }] }
    }]
  }));
  const view = await teardown.createAuthorization('o1', {
    itemIds: ['ti1'], amount: 0, feeTerms: '本次免费拆检不收费', risks: '无', confirmChannel: 'pending'
  }, AUTH, { client: db, manualBasisConfirmed: true });
  assert.equal(view.authorizations[0].status, 'pending');
  assert.ok(db.state.order.teardownItems[0].basisConfirmedHash, '手工确认后仍写 basisConfirmedHash');
  assert.equal(db.state.order.teardownItems[0].authorizationId, view.authorizations[0].id);
});

test('历史数据自愈：已确认拆检授权没有绑定部位时，按报价备注补建拆检项且幂等', async () => {
  const legacy = quoteBackedOrder();
  legacy.quotes[0].lines[0].evidenceNote = '发动机内有异响，必须拆开查看。';
  legacy.diagnosticAuthorizations[0].scopeReason = '深度诊断/拆检费';
  const db = createDb(legacy);
  const view = await teardown.getTeardown('o1', AUTH, { client: db });
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].part, '发动机');
  assert.equal(view.items[0].authorizationId, 'da_q');
  assert.equal(view.items[0].sourceLabel, '报价单');
  assert.equal(view.items[0].recordable, true);
  assert.equal(view.agreedItems.length, 1);
  assert.equal(view.authorizations[0].parts.length, 1);

  const again = await teardown.getTeardown('o1', AUTH, { client: db });
  assert.equal(again.items.length, 1, '重复打开拆检页不会重复补建部位');
  assert.equal(db.state.order.teardownItems.length, 1);
});

test('没有绑定部位的授权如果关联报价未确认或未同意拆检费，不补建拆检项', async () => {
  const sent = quoteBackedOrder();
  sent.quotes[0].status = 'sent';
  const dbSent = createDb(sent);
  const viewSent = await teardown.getTeardown('o1', AUTH, { client: dbSent });
  assert.equal(viewSent.agreedItems.length, 0);
  assert.equal(dbSent.state.order.teardownItems.length, 0);
});

test('报价未确认或拆检费未同意时不视同授权，仍走原授权流程', async () => {
  const sent = quoteBackedOrder();
  sent.quotes[0].status = 'sent';
  const dbSent = createDb(sent);
  const viewSent = await addItem(dbSent);
  assert.equal(viewSent.quoteAuthorized, false);
  assert.equal(viewSent.items[0].authorizationId, '');

  const rejected = quoteBackedOrder();
  rejected.quotes[0].lines[0].decision = 'reject';
  const dbRejected = createDb(rejected);
  const viewRejected = await addItem(dbRejected);
  assert.equal(viewRejected.quoteAuthorized, false);

  const deepOnly = quoteBackedOrder();
  deepOnly.diagnosticAuthorizations[0].kind = 'deep_diagnosis';
  const dbDeep = createDb(deepOnly);
  assert.equal((await addItem(dbDeep)).quoteAuthorized, false, '深度诊断授权不是拆检授权');
});
