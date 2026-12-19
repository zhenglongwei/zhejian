const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePlan,
  getPlan,
  generatePlan,
  decidePlanItem,
  decidePlanBatch
} = require('../src/services/precheck-plan-service');
const { buildPlanView, latestPlanRows } = require('../src/domain/precheck-plan');
const { assertPrecheckComplete } = require('../src/domain/precheck');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { PLAN_KIND_CHECK, MAX_SYMPOM_CHECKS } = require('../../constants/precheck-plan');

const STORE = 's_001';
const AUTH = { storeId: STORE, employeeId: 'u_001', actorName: '陈师傅' };
const AI = { enabled: true, baseUrl: 'http://ai.test/v1', apiKey: 'k', model: 'test-model', timeoutMs: 1000 };

// 内存版 prisma：只实现编排服务用到的查询与写入，便于不依赖数据库验证口径。
function makeClient(order = {}) {
  const judgments = [];
  const items = [];
  const teardownItems = [];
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
    teardownItems,
    audits,
    repairOrder: {
      async findFirst({ where }) {
        if (where.id !== 'o1' || where.storeId !== STORE) return null;
        return {
          id: 'o1',
          storeId: STORE,
          ownerRequest: '启动时底盘异响',
          symptomCondition: '冷车启动时',
          intakeMileage: 52000,
          vehicle: { brand: '大众', model: '迈腾', modelYear: '2019' },
          inspectionItems: items,
          teardownItems,
          diagnosticAuthorizations: [],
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
    teardownItem: {
      async findFirst({ where }) {
        return teardownItems.find((row) => matches(row, where)) || null;
      },
      async aggregate() {
        return { _max: { sortOrder: teardownItems.length ? Math.max(...teardownItems.map((row) => row.sortOrder)) : null } };
      },
      async create({ data }) {
        const row = Object.assign({ result: '', finding: '', authorizationId: '' }, data);
        teardownItems.push(row);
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

function planReply(checks) {
  return JSON.stringify({ checks });
}

function judgmentOf(client, name) {
  return client.judgments.find((row) => row.kind === PLAN_KIND_CHECK && row.targetKey === name);
}

const SYMPTOM_CHECKS = [
  { name: '启动机与发动机支架紧固', why: '启动时底盘异响可能来自启动机或支架松动', method: 'visual', confidence: 'high' },
  { name: '底盘护板与排气管固定', why: '护板松动会在启动抖动时敲击底盘', method: 'lift', confidence: 'medium' },
  {
    name: '变速箱与发动机连接处',
    why: '启动瞬间异响可能来自连接处间隙',
    method: 'teardown',
    part: '变速箱与发动机连接处',
    teardownWhy: '不拆看不到连接处间隙',
    lookFor: '连接螺栓是否松动、垫片是否缺失',
    risks: '拆装可能损坏密封垫',
    confidence: 'medium'
  }
];

test('解析检测项：缺名称、理由或方式不记为判断；与固定项重名丢弃；需拆检必须写清三件事', () => {
  const fixedName = PRECHECK_CHECKLIST[0].items[0].name;
  const parsed = parsePlan(JSON.stringify({
    checks: [
      { name: '启动机紧固', why: '启动异响', method: 'visual', confidence: 'high' },
      { name: '缺理由', why: '', method: 'visual' },
      { name: '方式不明', why: '异响', method: 'maybe' },
      { name: fixedName, why: '与固定项重名', method: 'visual' },
      { name: '启动机紧固', why: '重复', method: 'visual' },
      { name: '拆检缺信息', why: '必须拆', method: 'teardown', part: '变速箱连接处' },
      {
        name: '拆检齐全', why: '必须拆', method: 'teardown', part: '变速箱连接处',
        teardownWhy: '不拆看不到', lookFor: '螺栓是否松动', risks: '可能损坏密封垫', confidence: 'low'
      }
    ]
  }));
  assert.deepEqual(parsed.checks.map((check) => check.name), ['启动机紧固', '拆检齐全']);
  assert.deepEqual(parsed.undecided, ['缺理由', '方式不明', '拆检缺信息']);
  assert.equal(parsed.checks[1].requiresTeardown, undefined);
  assert.equal(parsed.checks[1].part, '变速箱连接处');
  assert.equal(parsed.checks[1].teardownReason, '不拆看不到');
  assert.equal(parsed.checks[1].lookFor, '螺栓是否松动');
  assert.equal(parsed.checks[1].risks, '可能损坏密封垫');
  assert.equal(parsed.checks[1].confidence, 'low');
  assert.throws(() => parsePlan('不是 JSON'), /无法解析/);

  const overflow = parsePlan(JSON.stringify({
    checks: Array.from({ length: MAX_SYMPOM_CHECKS + 3 }, (item, index) => ({
      name: `检测项 ${index}`, why: '症状指向', method: 'visual'
    }))
  }));
  assert.equal(overflow.checks.length, MAX_SYMPOM_CHECKS);
});

test('生成检测清单：只出草稿，拆检项按涉及价格必须逐项过目', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });
  assert.equal(plan.generated, true);
  assert.equal(plan.stale, false);
  assert.equal(plan.checks.length, 3);
  assert.equal(plan.summary.pending, 3);
  assert.equal(plan.summary.teardown, 1);
  assert.equal(plan.summary.landed, 0, '待确认的判断不改变清单');
  assert.equal(plan.checks.every((check) => check.status === 'pending' && check.why && check.methodLabel), true);

  const teardownCheck = plan.checks.find((check) => check.requiresTeardown);
  assert.equal(teardownCheck.risk, 'price');
  assert.equal(teardownCheck.requiresIndividualReview, true);
  assert.equal(teardownCheck.part, '变速箱与发动机连接处');
  assert.equal(plan.checks.find((check) => check.name === '启动机与发动机支架紧固').requiresIndividualReview, false);
  assert.equal(client.judgments.length, 3);
  assert.equal(client.judgments.every((row) => row.stage === 'precheck' && row.kind === PLAN_KIND_CHECK && row.status === 'pending'), true);
  assert.equal(client.items.length + client.teardownItems.length, 0, '草稿不写入任何清单');
});

test('同一份接车事实不重复生成；诉求变了就是新的一版草稿', async () => {
  const client = makeClient();
  let calls = 0;
  const fetchImpl = async (...args) => { calls += 1; return aiReply(planReply(SYMPTOM_CHECKS))(...args); };
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  const again = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(again.checks.length, 3);
  assert.equal(client.judgments.length, 3);

  const changed = makeClient({ ownerRequest: '启动时底盘异响，伴随方向盘抖动' });
  const next = await generatePlan('o1', AUTH, {}, { client: changed, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });
  assert.equal(next.stale, false);
  assert.equal(next.checks.length, 3);
});

test('诉求变更后旧建议标记为过期；AI 不可用或没写诉求时不生成', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });
  client.repairOrder.findFirst = async () => ({
    id: 'o1', storeId: STORE, ownerRequest: '改成空调不凉', symptomCondition: '', intakeMileage: 52000,
    vehicle: {}, inspectionItems: client.items, teardownItems: client.teardownItems,
    diagnosticAuthorizations: [], quotes: []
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

test('AI 没给出补充检测项时如实返回，不写入任何判断', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply([])) });
  assert.equal(plan.generated, false);
  assert.equal(plan.empty, true);
  assert.match(plan.message, /没有给出需要补充的检测项/);
  assert.equal(client.judgments.length, 0);
});

test('确认后进入同一份清单：非拆检进检查项、拆检进拆检清单，都不预填结果', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });

  const visual = await decidePlanItem('o1', judgmentOf(client, '启动机与发动机支架紧固').id, { action: 'accept' }, AUTH, { client });
  assert.equal(client.items.length, 1);
  assert.equal(client.items[0].name, '启动机与发动机支架紧固');
  assert.equal(client.items[0].groupName, '症状检测');
  assert.equal(client.items[0].result, '', '只建项目，不预填检查结果');
  assert.equal(visual.plan.checks.find((check) => check.name === '启动机与发动机支架紧固').inChecklist, true);
  assert.match(client.audits[0].text, /确认了预检环节的 AI 判断/);

  const teardown = await decidePlanItem('o1', judgmentOf(client, '变速箱与发动机连接处').id, { action: 'accept' }, AUTH, { client });
  assert.equal(client.teardownItems.length, 1);
  assert.equal(client.teardownItems[0].part, '变速箱与发动机连接处');
  assert.equal(client.teardownItems[0].source, 'symptom');
  assert.equal(client.teardownItems[0].reason, '不拆看不到连接处间隙');
  assert.equal(client.teardownItems[0].inspectTarget, '连接螺栓是否松动、垫片是否缺失');
  assert.equal(client.teardownItems[0].result, '', '未获车主授权前不记录任何拆检结果');

  const item = teardown.plan.teardownItems[0];
  assert.equal(item.recordable, false, '未获车主授权不能拆、不能记录结果');
  assert.equal(item.authorizationStatusLabel, '未发起授权');
  assert.equal(teardown.plan.checks.find((check) => check.requiresTeardown).teardownItemId, item.id);

  await assert.rejects(() => decidePlanItem('o1', judgmentOf(client, '启动机与发动机支架紧固').id, { action: 'reject' }, AUTH, { client }), /不能改判/);
});

test('改判以店员版本为准并保留 AI 原判断；缺必填被拒绝', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });
  const row = judgmentOf(client, '底盘护板与排气管固定');

  await assert.rejects(
    () => decidePlanItem('o1', row.id, { action: 'override', name: '底盘护板', why: '', method: 'lift' }, AUTH, { client }),
    /为什么查/
  );
  await assert.rejects(
    () => decidePlanItem('o1', row.id, {
      action: 'override', name: '底盘护板', why: '护板松动', method: 'teardown', part: '', teardownReason: '', lookFor: ''
    }, AUTH, { client }),
    /拆哪些部位/
  );

  const overridden = await decidePlanItem('o1', row.id, {
    action: 'override',
    name: '底盘护板与排气管固定（举升复查）',
    why: '护板卡扣可能断裂',
    method: 'lift',
    note: '店员举升复查后再定'
  }, AUTH, { client });
  const view = overridden.plan.checks.find((check) => check.judgmentId === row.id);
  assert.equal(view.name, '底盘护板与排气管固定（举升复查）');
  assert.equal(view.method, 'lift');
  assert.equal(view.overridden, true);
  assert.equal(view.statusLabel, '已改判');
  assert.equal(view.decisionNote, '店员举升复查后再定');
  assert.equal(view.ai.name, '底盘护板与排气管固定', 'AI 原判断保留');
  assert.equal(client.items[0].name, '底盘护板与排气管固定（举升复查）');
  assert.match(client.audits[client.audits.length - 1].text, /否决了预检环节的 AI 判断/);
});

test('否决不进入清单；批量确认被拆检项拦截，可批量确认的项一次拍板', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS)) });
  const rejected = await decidePlanItem('o1', judgmentOf(client, '底盘护板与排气管固定').id, { action: 'reject' }, AUTH, { client });
  assert.equal(rejected.plan.checks.find((check) => check.name === '底盘护板与排气管固定').landed, false);
  assert.equal(client.items.length, 0);

  const ids = client.judgments.map((row) => row.id);
  await assert.rejects(
    () => decidePlanBatch('o1', { judgmentIds: ids }, AUTH, { client }),
    (error) => error.data && error.data.code === 'AI_JUDGMENT_REQUIRES_INDIVIDUAL_REVIEW'
  );
  assert.equal(judgmentOf(client, '变速箱与发动机连接处').status, 'pending', '拆检项不能被批量确认');

  const batchable = client.judgments
    .filter((row) => row.status === 'pending' && row.risk !== 'price' && row.confidence !== 'low')
    .map((row) => row.id);
  const done = await decidePlanBatch('o1', { judgmentIds: batchable }, AUTH, { client });
  assert.equal(done.judgments.length, batchable.length);
  assert.equal(client.items.length, batchable.length, '批量采纳的非拆检项同样写入检查项');
  assert.equal(client.teardownItems.length, 0, '拆检项必须逐项过目');
  await assert.rejects(() => decidePlanBatch('o1', { judgmentIds: [] }, AUTH, { client }), /请选择/);
});

test('预检固定项按现成清单校验：必检项必须确认，AI 不再改动必检与隐藏', () => {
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

  const missing = baseItems.slice(1);
  assert.throws(() => assertPrecheckComplete({}, { ...payload, items: missing }), (error) => {
    return error.status === 400 && /必检项/.test(error.message);
  });

  // 可选项没填不阻塞完成预检。
  const optional = PRECHECK_CHECKLIST.flatMap((group) => group.items)
    .filter((entry) => entry.quick !== 'required')
    .map((entry) => ({ key: `k_${entry.key}`, checklistKey: entry.key, name: entry.name, result: '' }));
  assertPrecheckComplete({}, { ...payload, items: baseItems.concat(optional) });
});

test('只认最近一次编排：旧版本的判断不再影响清单', () => {
  const oldRows = [
    { id: 'a', kind: PLAN_KIND_CHECK, targetKey: '启动机紧固', inputHash: 'old', status: 'accepted', payload: { name: '启动机紧固', why: '异响', method: 'visual' } }
  ];
  const newRows = [
    { id: 'c', kind: PLAN_KIND_CHECK, targetKey: '空调压力', inputHash: 'new', status: 'pending', payload: { name: '空调压力', why: '不凉', method: 'visual' } }
  ];
  assert.deepEqual(latestPlanRows(oldRows.concat(newRows)).map((row) => row.id), ['c']);
  const view = buildPlanView(oldRows.concat(newRows), { currentInputHash: 'new' });
  assert.equal(view.stale, false);
  assert.deepEqual(view.checks.map((check) => check.name), ['空调压力']);
  assert.equal(view.checks[0].landed, false);
});
