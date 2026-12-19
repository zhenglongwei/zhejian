const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePlan,
  getPlan,
  generatePlan,
  decidePlanItem,
  decidePlanBatch,
  planRowsForValidation
} = require('../src/services/precheck-plan-service');
const { buildPlanView, planItemEffect, latestPlanRows, itemRequirement } = require('../src/domain/precheck-plan');
const { assertPrecheckComplete } = require('../src/domain/precheck');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const {
  planableChecklistItems,
  PLAN_KIND_ITEM,
  PLAN_KIND_EXTRA,
  PLAN_KIND_TEARDOWN
} = require('../../constants/precheck-plan');

const STORE = 's_001';
const AUTH = { storeId: STORE, employeeId: 'u_001', actorName: '陈师傅' };
const AI = { enabled: true, baseUrl: 'http://ai.test/v1', apiKey: 'k', model: 'test-model', timeoutMs: 1000 };

// 内存版 prisma：只实现编排服务用到的查询与写入，便于不依赖数据库验证口径。
function makeClient(order = {}) {
  const judgments = [];
  const items = [];
  const audits = [];
  let clock = Date.now();
  const matches = (row, where = {}) => Object.keys(where).every((key) => {
    const cond = where[key];
    if (cond && typeof cond === 'object' && Array.isArray(cond.in)) return cond.in.includes(row[key]);
    return row[key] === cond;
  });
  const client = {
    judgments,
    items,
    audits,
    repairOrder: {
      async findFirst({ where }) {
        if (where.id !== 'o1' || where.storeId !== STORE) return null;
        return {
          id: 'o1',
          storeId: STORE,
          ownerRequest: '刹车异响',
          symptomCondition: '冷车起步时',
          intakeMileage: 52000,
          vehicle: { brand: '大众', model: '迈腾', modelYear: '2019' },
          inspectionItems: items,
          quotes: [],
          deliveredAt: null,
          cancelledAt: null,
          precheckCompletedAt: null,
          ...order
        };
      }
    },
    aiJudgment: {
      async findUnique({ where }) {
        const key = where.orderId_stage_kind_targetKey_inputHash;
        return judgments.find((row) => (
          row.orderId === key.orderId
          && row.stage === key.stage
          && row.kind === key.kind
          && row.targetKey === key.targetKey
          && row.inputHash === key.inputHash
        )) || null;
      },
      async findFirst({ where }) {
        return judgments.find((row) => matches(row, where)) || null;
      },
      async findMany({ where }) {
        return judgments.filter((row) => matches(row, where));
      },
      async create({ data }) {
        clock += 1;
        const row = Object.assign({
          status: 'pending',
          decidedById: '',
          decidedByName: '',
          decidedAt: null,
          decisionNote: '',
          override: null,
          createdAt: new Date(clock),
          updatedAt: new Date(clock)
        }, data);
        judgments.push(row);
        return row;
      },
      async update({ where, data }) {
        const row = judgments.find((item) => item.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }
    },
    inspectionItem: {
      async findFirst({ where }) {
        return items.find((row) => matches(row, where)) || null;
      },
      async aggregate() {
        return { _max: { sortOrder: items.length ? Math.max(...items.map((row) => row.sortOrder)) : null } };
      },
      async create({ data }) {
        const row = Object.assign({ result: '', state: '', disposition: '' }, data);
        items.push(row);
        return row;
      }
    },
    auditTrail: {
      async create({ data }) {
        audits.push(data);
        return data;
      }
    },
    async $transaction(callback) {
      return callback(client);
    }
  };
  return client;
}

function aiReply(content) {
  return async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
}

function planReply(overrides = {}) {
  const planable = planableChecklistItems();
  const items = planable.map((entry) => ({
    key: entry.key,
    decision: 'upgrade',
    reason: `诉求涉及${entry.name}`,
    confidence: 'high'
  }));
  return JSON.stringify(Object.assign({
    items,
    extras: [{ name: '刹车盘跳动', reason: '刹车异响需确认盘面跳动', confidence: 'medium' }],
    teardown: { likely: true, parts: ['前刹车卡钳'], reason: '异响可能来自卡钳导向销', confidence: 'medium' }
  }, overrides));
}

function judgmentOf(client, kind, targetKey) {
  return client.judgments.find((row) => row.kind === kind && row.targetKey === targetKey);
}

test('只编排 16 项可选与按需项，13 项基础必检不参与', () => {
  const planable = planableChecklistItems();
  assert.equal(planable.length, 16);
  const all = PRECHECK_CHECKLIST.flatMap((group) => group.items);
  assert.equal(all.filter((entry) => entry.quick === 'required').length, 13);
  assert.equal(planable.some((entry) => entry.quick === 'required'), false);
  assert.equal(planable.filter((entry) => entry.level === 'conditional').length, 4);
  assert.equal(planable.filter((entry) => entry.safety).length, 6);
});

test('解析编排：缺处置或缺理由的项不记为判断，重复与重名增量项丢弃', () => {
  const planable = planableChecklistItems();
  const parsed = parsePlan(JSON.stringify({
    items: [
      { key: 'tire_spare', decision: 'hide', reason: '诉求与备胎无关', confidence: 'high' },
      { key: 'battery', decision: 'upgrade', reason: '' },
      { key: 'road_brake', decision: 'maybe', reason: '路试' },
      { key: 'unknown_key', decision: 'upgrade', reason: '不在清单里' }
    ],
    extras: [
      { name: '刹车盘跳动', reason: '异响' },
      { name: '刹车盘跳动', reason: '重复' },
      { name: '四轮胎压', reason: '与清单重名' },
      { name: 'x', reason: '太短' }
    ],
    teardown: { likely: true, parts: ['卡钳'], reason: '' }
  }), planable);
  assert.deepEqual(parsed.items.map((item) => item.key), ['tire_spare']);
  assert.deepEqual(parsed.undecided, planable.filter((entry) => entry.key !== 'tire_spare').map((entry) => entry.key));
  assert.deepEqual(parsed.extras.map((extra) => extra.name), ['刹车盘跳动']);
  assert.equal(parsed.teardown, null, '缺理由的拆检提示不记录');
  assert.throws(() => parsePlan('不是 JSON', planable), /无法解析/);
  assert.throws(() => parsePlan(JSON.stringify({ items: [], extras: [] }), planable), /没有给出可用的编排/);
});

test('生成编排：写入可见、可否决的判断，安全项必须逐项过目', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  assert.equal(plan.generated, true);
  assert.equal(plan.stale, false);
  assert.equal(plan.items.length, 16);
  assert.equal(plan.summary.pending, 16);
  assert.equal(plan.summary.upgrade, 0, '待确认的判断不改变清单');
  assert.equal(plan.items.every((item) => item.status === 'pending' && item.reason), true);
  assert.equal(plan.extras.length, 1);
  assert.equal(plan.extras[0].inChecklist, false);
  assert.equal(plan.teardown.likely, true);
  assert.deepEqual(plan.teardown.parts, ['前刹车卡钳']);

  const safety = plan.items.find((item) => item.key === 'suspension');
  assert.equal(safety.risk, 'safety');
  assert.equal(safety.requiresIndividualReview, true);
  assert.equal(plan.items.find((item) => item.key === 'tire_spare').requiresIndividualReview, false);
  assert.equal(client.judgments.filter((row) => row.kind === PLAN_KIND_ITEM).length, 16);
  assert.equal(client.judgments.filter((row) => row.kind === PLAN_KIND_EXTRA).length, 1);
  assert.equal(client.judgments.filter((row) => row.kind === PLAN_KIND_TEARDOWN).length, 1);
  assert.equal(client.judgments.every((row) => row.stage === 'precheck' && row.status === 'pending'), true);
});

test('同一份接车事实不重复生成；诉求变了就是新的一版草稿', async () => {
  const client = makeClient();
  let calls = 0;
  const fetchImpl = async (...args) => { calls += 1; return aiReply(planReply())(...args); };
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  const again = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(again.items.length, 16);
  assert.equal(client.judgments.length, 18);

  const changed = makeClient({ ownerRequest: '刹车异响，伴随方向盘抖动' });
  const next = await generatePlan('o1', AUTH, {}, { client: changed, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  assert.equal(next.stale, false);
  assert.equal(next.items.length, 16);
});

test('诉求变更后旧编排标记为过期；AI 不可用时不生成且不影响手工流程', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  client.repairOrder.findFirst = async () => ({
    id: 'o1', storeId: STORE, ownerRequest: '改成空调不凉', symptomCondition: '', intakeMileage: 52000,
    vehicle: {}, inspectionItems: client.items, quotes: []
  });
  const stale = await getPlan('o1', AUTH, { client });
  assert.equal(stale.stale, true);

  const unavailable = makeClient({ ownerRequest: '改成空调不凉' });
  await assert.rejects(
    () => generatePlan('o1', AUTH, {}, { client: unavailable, aiConfig: { enabled: false } }),
    (error) => error.status === 503 && error.code === 'AI_NOT_CONFIGURED'
  );
  assert.equal(unavailable.judgments.length, 0);

  const noDemand = makeClient({ ownerRequest: '  ' });
  await assert.rejects(() => generatePlan('o1', AUTH, {}, { client: noDemand, aiConfig: AI }), /车主诉求/);
  await assert.rejects(() => generatePlan('o_missing', AUTH, {}, { client: noDemand, aiConfig: AI }), /不存在/);
});

test('确认、改判、否决都留痕，只有拍板之后才改变清单', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  const spare = judgmentOf(client, PLAN_KIND_ITEM, 'tire_spare');
  const battery = judgmentOf(client, PLAN_KIND_ITEM, 'battery');
  const exhaust = judgmentOf(client, PLAN_KIND_ITEM, 'exhaust');

  const accepted = await decidePlanItem('o1', spare.id, { action: 'accept' }, AUTH, { client });
  assert.equal(accepted.plan.items.find((item) => item.key === 'tire_spare').decision, 'upgrade');
  assert.equal(accepted.plan.items.find((item) => item.key === 'tire_spare').statusLabel, '已确认');
  assert.match(client.audits[0].text, /确认了预检环节的 AI 判断/);

  const overridden = await decidePlanItem('o1', battery.id, { action: 'override', decision: 'hide', note: '车主自带备胎' }, AUTH, { client });
  const batteryView = overridden.plan.items.find((item) => item.key === 'battery');
  assert.equal(batteryView.decision, 'hide');
  assert.equal(batteryView.aiDecision, 'upgrade', 'AI 原判断保留');
  assert.equal(batteryView.overridden, true);
  assert.equal(batteryView.statusLabel, '已改判');
  assert.equal(batteryView.decisionNote, '车主自带备胎');
  assert.match(client.audits[1].text, /否决了预检环节的 AI 判断/);
  assert.match(client.audits[1].text, /改判为「隐藏」/);

  const rejected = await decidePlanItem('o1', exhaust.id, { action: 'reject' }, AUTH, { client });
  assert.equal(rejected.plan.items.find((item) => item.key === 'exhaust').decision, '');
  assert.equal(rejected.plan.summary.pending, 13);

  await assert.rejects(() => decidePlanItem('o1', spare.id, { action: 'reject' }, AUTH, { client }), /不能改判/);
  await assert.rejects(
    () => decidePlanItem('o1', judgmentOf(client, PLAN_KIND_ITEM, 'oil_pan').id, { action: 'override', decision: 'upgrade' }, AUTH, { client }),
    /相同/
  );
  await assert.rejects(
    () => decidePlanItem('o1', judgmentOf(client, PLAN_KIND_TEARDOWN, '').id, { action: 'override', decision: 'keep' }, AUTH, { client }),
    /只有清单项可以改判/
  );
});

test('增量项采纳后写入检查项，不预填结果；拆检提示不产生任何对外动作', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  const extra = judgmentOf(client, PLAN_KIND_EXTRA, '刹车盘跳动');
  const result = await decidePlanItem('o1', extra.id, { action: 'accept' }, AUTH, { client });
  assert.equal(client.items.length, 1);
  assert.equal(client.items[0].name, '刹车盘跳动');
  assert.equal(client.items[0].result, '', '只建项目，不预填检查结果');
  assert.equal(result.plan.extras[0].inChecklist, true);

  const teardown = judgmentOf(client, PLAN_KIND_TEARDOWN, '');
  const hint = await decidePlanItem('o1', teardown.id, { action: 'accept' }, AUTH, { client });
  assert.equal(hint.plan.teardown.status, 'accepted');
  assert.equal(client.items.length, 1, '拆检提示只留痕，不建项目、不发授权');
});

test('批量确认被安全项拦截，可批量确认的项一次拍板', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  const ids = client.judgments.map((row) => row.id);
  await assert.rejects(
    () => decidePlanBatch('o1', { judgmentIds: ids }, AUTH, { client }),
    (error) => error.data && error.data.code === 'AI_JUDGMENT_REQUIRES_INDIVIDUAL_REVIEW'
  );
  assert.equal(client.judgments.every((row) => row.status === 'pending'), true);

  const batchable = client.judgments
    .filter((row) => row.risk !== 'safety' && row.confidence !== 'low')
    .map((row) => row.id);
  const done = await decidePlanBatch('o1', { judgmentIds: batchable }, AUTH, { client });
  assert.equal(done.judgments.length, batchable.length);
  assert.equal(done.plan.summary.pending, client.judgments.length - batchable.length);
  assert.equal(client.items.length, 1, '批量采纳的增量项同样写入检查项');
  await assert.rejects(() => decidePlanBatch('o1', { judgmentIds: [] }, AUTH, { client }), /请选择/);
});

test('完成预检按已拍板的编排校验：升级为必检的项必须确认，隐藏的项不再要求', () => {
  const baseItems = PRECHECK_CHECKLIST.flatMap((group) => group.items
    .filter((entry) => entry.quick === 'required')
    .map((entry) => ({
      key: `k_${entry.key}`,
      checklistKey: entry.key,
      name: entry.name,
      result: group.liftRequired ? 'na' : 'normal',
      note: group.liftRequired ? '未举升，无法检查' : ''
    })));
  const payload = { precheckMode: 'quick', liftDone: false, items: baseItems, photos: [] };
  assertPrecheckComplete({}, payload);

  const row = (targetKey, status, decision, override) => ({
    kind: PLAN_KIND_ITEM,
    targetKey,
    inputHash: 'h1',
    status,
    payload: { decision },
    override: override || null
  });
  const upgraded = [row('tire_spare', 'accepted', 'upgrade')];
  assert.throws(() => assertPrecheckComplete({}, payload, { planRows: upgraded }), (error) => {
    return error.status === 400 && /备胎与随车工具/.test(error.message) && /升级为必检/.test(error.message);
  });

  const pending = [row('tire_spare', 'pending', 'upgrade')];
  assertPrecheckComplete({}, payload, { planRows: pending });

  const overridden = [row('tire_spare', 'rejected', 'upgrade', { decision: 'keep' })];
  assertPrecheckComplete({}, payload, { planRows: overridden });

  const hidden = [row('tire_spare', 'accepted', 'hide')];
  assertPrecheckComplete({}, payload, { planRows: hidden });

  // 完整模式下备胎本就是必检，隐藏不生效。
  assert.throws(
    () => assertPrecheckComplete({}, { ...payload, precheckMode: 'full', items: baseItems }, { planRows: hidden }),
    /备胎与随车工具/
  );
});

test('只认最近一次编排：旧版本的判断不再影响清单', async () => {
  const oldRows = [
    { id: 'a', kind: PLAN_KIND_ITEM, targetKey: 'tire_spare', inputHash: 'old', status: 'accepted', payload: { decision: 'upgrade' } },
    { id: 'b', kind: PLAN_KIND_ITEM, targetKey: 'battery', inputHash: 'old', status: 'accepted', payload: { decision: 'hide' } }
  ];
  const newRows = [
    { id: 'c', kind: PLAN_KIND_ITEM, targetKey: 'tire_spare', inputHash: 'new', status: 'pending', payload: { decision: 'keep' } }
  ];
  assert.deepEqual(latestPlanRows(oldRows.concat(newRows)).map((row) => row.id), ['c']);
  const view = buildPlanView(oldRows.concat(newRows), { currentInputHash: 'new' });
  assert.equal(view.stale, false);
  assert.equal(view.items.find((item) => item.key === 'tire_spare').decision, '');
  assert.equal(view.items.find((item) => item.key === 'battery').status, 'none');
  assert.equal(planItemEffect(oldRows[0]), 'upgrade');
  assert.equal(itemRequirement({ key: 'tire_spare', quick: 'optional', full: 'required' }, 'quick', new Map([['tire_spare', 'hide']])).hidden, true);
});

test('校验只读取已拍板的编排行', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply()) });
  const rows = await planRowsForValidation(client, 'o1');
  assert.equal(rows.length, 18);
  const view = buildPlanView(rows, {});
  assert.equal(view.summary.upgrade, 0);
});
