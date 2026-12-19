const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePlan,
  getPlan,
  generatePlan,
  removePlanItem,
  roadTestRequired
} = require('../src/services/precheck-plan-service');
const { buildPlanView, latestPlanRows } = require('../src/domain/precheck-plan');
const { assertPrecheckComplete } = require('../src/domain/precheck');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { PLAN_KIND_CHECK, PLAN_KIND_ROAD, MAX_SYMPOM_CHECKS } = require('../../constants/precheck-plan');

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
      },
      async delete({ where }) {
        const index = items.findIndex((row) => row.id === where.id);
        if (index >= 0) items.splice(index, 1);
        return items[index] || null;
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
      },
      async delete({ where }) {
        const index = teardownItems.findIndex((row) => row.id === where.id);
        if (index >= 0) teardownItems.splice(index, 1);
        return teardownItems[index] || null;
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

function planReply(checks, roadTest) {
  return JSON.stringify({ checks, roadTest });
}

function judgmentOf(client, name) {
  return client.judgments.find((row) => row.kind === PLAN_KIND_CHECK && row.targetKey === name);
}

const SYMPTOM_CHECKS = [
  {
    name: '启动机与发动机支架紧固',
    purpose: '确认启动机与发动机支架是否松动',
    beyondFixed: '固定项没有查启动机与支架',
    method: 'visual',
    confidence: 'high'
  },
  {
    name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套',
    purpose: '确认启动瞬间球头是否产生旷量或异响',
    beyondFixed: '固定项在举升静止状态下查不出启动瞬间的旷量',
    method: 'lift',
    relatedFixedItemKey: 'suspension',
    confidence: 'medium'
  },
  {
    name: '变速箱与发动机连接处',
    purpose: '确认连接处间隙',
    beyondFixed: '不拆看不到连接处内部',
    method: 'teardown',
    part: '变速箱与发动机连接处',
    teardownWhy: '不拆看不到连接处间隙',
    lookFor: '连接螺栓是否松动、垫片是否缺失',
    risks: '拆装可能损坏密封垫',
    confidence: 'medium'
  }
];
const ROAD_NEEDED = { required: true, reason: '异响与行驶状态有关，需要路试确认', confidence: 'medium' };

test('解析检测项：按诊断目的判重；缺目的或缺「固定项为什么覆盖不了」不记为判断；名称完全相同才去重', () => {
  const fixedName = PRECHECK_CHECKLIST[0].items[0].name;
  const parsed = parsePlan(JSON.stringify({
    checks: [
      { name: '启动机紧固', purpose: '确认启动机固定是否松动', beyondFixed: '固定项没有查启动机', method: 'visual', confidence: 'high' },
      { name: '缺目的', purpose: '', beyondFixed: '固定项没查', method: 'visual' },
      { name: '方式不明', purpose: '确认异响来源', beyondFixed: '固定项没查', method: 'maybe' },
      { name: fixedName, purpose: '照抄固定项', beyondFixed: '固定项没查', method: 'visual' },
      { name: '启动机紧固', purpose: '重复', beyondFixed: '固定项没查', method: 'visual' },
      { name: '缺覆盖理由', purpose: '确认球头旷量', beyondFixed: '', method: 'lift' },
      {
        name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套',
        purpose: '确认启动瞬间球头是否产生旷量异响',
        beyondFixed: '固定项在举升静止状态下查不出启动瞬间的旷量',
        method: 'lift',
        relatedFixedItemKey: 'suspension',
        confidence: 'medium'
      },
      { name: '无关固定项的 key', purpose: '确认某项', beyondFixed: '固定项没查', method: 'visual', relatedFixedItemKey: 'not_a_key' },
      { name: '拆检缺信息', purpose: '必须拆', beyondFixed: '固定项查不到内部', method: 'teardown', part: '变速箱连接处' },
      {
        name: '拆检齐全', purpose: '确认连接处间隙', beyondFixed: '固定项查不到连接处内部',
        method: 'teardown', part: '变速箱连接处',
        teardownWhy: '不拆看不到', lookFor: '螺栓是否松动', risks: '可能损坏密封垫', confidence: 'low'
      }
    ],
    roadTest: { required: true, reason: '' }
  }));
  assert.deepEqual(parsed.checks.map((check) => check.name), [
    '启动机紧固', '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套', '无关固定项的 key', '拆检齐全'
  ]);
  assert.deepEqual(parsed.undecided, ['缺目的', '方式不明', '缺覆盖理由', '拆检缺信息']);
  // 只有名称完全相同才去重；换了工况、写法更细的补充项保留。
  assert.deepEqual(parsed.deduped.map((entry) => entry.name), [fixedName, '启动机紧固']);
  assert.equal(parsed.deduped[0].fixedItem, fixedName);
  assert.equal(parsed.checks[1].beyondFixed, '固定项在举升静止状态下查不出启动瞬间的旷量');
  assert.equal(parsed.checks[1].relatedFixedItemKey, 'suspension');
  assert.equal(parsed.checks[2].relatedFixedItemKey, '', '无效的固定项 key 不记录');
  assert.equal(parsed.checks[3].part, '变速箱连接处');
  assert.equal(parsed.checks[3].teardownReason, '不拆看不到');
  assert.equal(parsed.checks[3].lookFor, '螺栓是否松动');
  assert.equal(parsed.checks[3].risks, '可能损坏密封垫');
  assert.equal(parsed.checks[3].confidence, 'low');
  assert.equal(parsed.roadTest, null, '路试判断缺理由不算判断');
  assert.throws(() => parsePlan('不是 JSON'), /无法解析/);

  const withRoad = parsePlan(JSON.stringify({ checks: [], roadTest: ROAD_NEEDED }));
  assert.deepEqual(withRoad.roadTest, { required: true, reason: ROAD_NEEDED.reason, confidence: 'medium' });

  const overflow = parsePlan(JSON.stringify({
    checks: Array.from({ length: MAX_SYMPOM_CHECKS + 3 }, (item, index) => ({
      name: `检测项 ${index}`, purpose: '症状指向', beyondFixed: '固定项没查', method: 'visual'
    }))
  }));
  assert.equal(overflow.checks.length, MAX_SYMPOM_CHECKS);
});

test('AI 推荐项直接进入同一份清单：不预填结果，拆检项进拆检清单并待车主授权', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, {
    client,
    aiConfig: AI,
    fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED))
  });
  assert.equal(plan.generated, true);
  assert.equal(plan.stale, false);
  assert.equal(plan.checks.length, 3);
  assert.equal(plan.summary.landed, 3);
  assert.equal(plan.summary.rejected, 0);
  assert.equal(plan.checks.every((check) => !check.deleted && check.inChecklist !== undefined), true);
  // 视图必须反映刚写入的清单：页面据此把 AI 推荐项显示出来。
  assert.equal(plan.checks.filter((check) => !check.requiresTeardown).every((check) => check.inChecklist), true);
  assert.equal(plan.checks.find((check) => check.requiresTeardown).teardownItemId, client.teardownItems[0].id);

  assert.deepEqual(client.items.map((item) => item.name), [
    '启动机与发动机支架紧固', '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套'
  ]);
  assert.equal(client.items.every((item) => item.groupName === '症状检测' && item.result === ''), true, '只建项目，不预填检查结果');
  const supplement = plan.checks.find((check) => check.relatedFixedItemKey === 'suspension');
  assert.equal(supplement.relatedFixedItemName, '悬挂、球头、摆臂胶套', '补充的是哪一项固定项要标出来');
  assert.equal(supplement.beyondFixed, '固定项在举升静止状态下查不出启动瞬间的旷量');
  assert.equal(client.teardownItems.length, 1);
  assert.equal(client.teardownItems[0].part, '变速箱与发动机连接处');
  assert.equal(client.teardownItems[0].source, 'symptom');
  assert.equal(client.teardownItems[0].reason, '不拆看不到连接处间隙');
  assert.equal(client.teardownItems[0].inspectTarget, '连接螺栓是否松动、垫片是否缺失');
  assert.equal(client.teardownItems[0].result, '', '未获车主授权前不记录任何拆检结果');

  const item = plan.teardownItems[0];
  assert.equal(item.recordable, false, '未获车主授权不能拆、不能记录结果');
  assert.equal(item.authorizationStatusLabel, '未发起授权');
  assert.equal(plan.checks.find((check) => check.requiresTeardown).teardownItemId, item.id);

  assert.equal(client.judgments.every((row) => row.status === 'accepted'), true, 'AI 推荐项记为已采纳');
  assert.match(client.audits[client.audits.length - 1].text, /编排检测清单/);
});

test('路试由诉求决定：需要则升级为必做，不需要或未判断则本次不安排', async () => {
  const needed = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, { client: needed, aiConfig: AI, fetchImpl: aiReply(planReply([], ROAD_NEEDED)) });
  assert.equal(plan.generated, true);
  assert.equal(plan.empty, undefined);
  assert.deepEqual(plan.roadTest, {
    decided: true,
    required: true,
    reason: ROAD_NEEDED.reason,
    confidenceLabel: '把握一般'
  });
  assert.equal(await roadTestRequired(needed, 'o1'), true);

  const notNeeded = makeClient();
  const skipped = await generatePlan('o1', AUTH, {}, {
    client: notNeeded,
    aiConfig: AI,
    fetchImpl: aiReply(planReply([], { required: false, reason: '诉求与行驶表现无关', confidence: 'high' }))
  });
  assert.equal(skipped.roadTest.required, false);
  assert.equal(await roadTestRequired(notNeeded, 'o1'), false);
  assert.equal(await roadTestRequired(makeClient(), 'o1'), false, '未判断时本次不安排路试');
});

test('同一份接车事实不重复生成；诉求变了就是新的一版', async () => {
  const client = makeClient();
  let calls = 0;
  const fetchImpl = async (...args) => { calls += 1; return aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED))(...args); };
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  const again = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(again.checks.length, 3);
  assert.equal(client.items.length, 2);

  const changed = makeClient({ ownerRequest: '启动时底盘异响，伴随方向盘抖动' });
  const next = await generatePlan('o1', AUTH, {}, { client: changed, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
  assert.equal(next.stale, false);
  assert.equal(next.checks.length, 3);
});

test('诉求变更后旧编排标记为过期；AI 不可用或没写诉求时不生成', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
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

test('AI 既没给检测项也没给路试判断时如实返回，不写入任何判断', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply([], null)) });
  assert.equal(plan.generated, false);
  assert.equal(plan.empty, true);
  assert.match(plan.message, /没有给出需要补充的检测项/);
  assert.equal(client.judgments.length, 0);
  assert.equal(client.items.length, 0);
});

test('店员删除 AI 推荐项：清单去掉、留痕为否决，重新编排也不再加回', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
  const row = judgmentOf(client, '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套');

  const afterRemove = await removePlanItem('o1', row.id, AUTH, { client });
  assert.equal(client.items.length, 1);
  assert.equal(client.items[0].name, '启动机与发动机支架紧固');
  assert.equal(judgmentOf(client, '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套').status, 'rejected');
  assert.equal(judgmentOf(client, '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套').decisionNote, '店员删除');
  assert.match(client.audits[client.audits.length - 1].text, /删除了 AI 推荐的检测项「静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套」/);
  assert.equal(afterRemove.checks.find((check) => check.name === '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套').deleted, true);
  assert.equal(afterRemove.summary.rejected, 1);

  await assert.rejects(() => removePlanItem('o1', row.id, AUTH, { client }), /已经删除/);

  // 诉求变更后重新编排：删除过的项目不再自动加回。
  const changed = makeClient({ ownerRequest: '启动时底盘异响，伴随抖动' });
  changed.judgments.push(...client.judgments.map((item) => Object.assign({}, item)));
  const next = await generatePlan('o1', AUTH, {}, { client: changed, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
  assert.equal(changed.items.some((item) => item.name === '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套'), false);
  assert.equal(next.checks.find((check) => check.name === '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套').deleted, true);
});

test('已记录结果的项、已随授权发出的拆检部位不能删除；路试判断不能单独删除', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });

  client.items[0].result = 'normal';
  await assert.rejects(
    () => removePlanItem('o1', judgmentOf(client, '启动机与发动机支架紧固').id, AUTH, { client }),
    /已记录检查结果/
  );
  client.items[0].result = '';

  client.teardownItems[0].authorizationId = 'da_1';
  await assert.rejects(
    () => removePlanItem('o1', judgmentOf(client, '变速箱与发动机连接处').id, AUTH, { client }),
    /已随拆检授权发给车主/
  );
  client.teardownItems[0].authorizationId = '';

  const road = client.judgments.find((row) => row.kind === PLAN_KIND_ROAD);
  await assert.rejects(() => removePlanItem('o1', road.id, AUTH, { client }), /路试是否要做/);
  await assert.rejects(() => removePlanItem('o1', 'aj_missing', AUTH, { client }), /不存在/);

  // 未授权的拆检项可以删除。
  const removed = await removePlanItem('o1', judgmentOf(client, '变速箱与发动机连接处').id, AUTH, { client });
  assert.equal(client.teardownItems.length, 0);
  assert.equal(removed.teardownItems.length, 0);
});

test('预检固定项按现成清单校验；路试项只在需要时必做', () => {
  const baseItems = PRECHECK_CHECKLIST.flatMap((group) => group.items
    .filter((entry) => entry.quick === 'required')
    .map((entry) => ({
      key: `k_${entry.key}`,
      checklistKey: entry.key,
      name: entry.name,
      result: group.liftRequired ? 'na' : 'normal',
      note: group.liftRequired ? '未举升，无法检查' : ''
    })));
  const roadItems = PRECHECK_CHECKLIST.find((group) => group.group === 'road').items
    .map((entry) => ({ key: `k_${entry.key}`, checklistKey: entry.key, name: entry.name, result: '', handling: '', note: '' }));
  const payload = (items) => ({ precheckMode: 'quick', liftDone: false, items, photos: [] });

  // 不安排路试：路试项不参与校验。
  assertPrecheckComplete({}, payload(baseItems.concat(roadItems)), { roadTestRequired: false });
  assertPrecheckComplete({}, payload(baseItems.concat(roadItems)));

  // 需要路试：整组必做，没填就交不了预检。
  assert.throws(() => assertPrecheckComplete({}, payload(baseItems.concat(roadItems)), { roadTestRequired: true }), (error) => {
    return error.status === 400 && /必检项/.test(error.message);
  });
  const doneRoad = roadItems.map((item) => Object.assign({}, item, { result: 'normal' }));
  assertPrecheckComplete({}, payload(baseItems.concat(doneRoad)), { roadTestRequired: true });

  const missing = baseItems.slice(1);
  assert.throws(() => assertPrecheckComplete({}, payload(missing)), (error) => {
    return error.status === 400 && /必检项/.test(error.message);
  });

  // 可选项没填不阻塞完成预检。
  const optional = PRECHECK_CHECKLIST.flatMap((group) => group.items)
    .filter((entry) => entry.quick !== 'required' && entry.full !== 'required')
    .map((entry) => ({ key: `k_${entry.key}`, checklistKey: entry.key, name: entry.name, result: '' }));
  assertPrecheckComplete({}, payload(baseItems.concat(optional)));
});

test('只认最近一次编排：旧版本的判断不再影响清单', () => {
  const oldRows = [
    { id: 'a', kind: PLAN_KIND_CHECK, targetKey: '启动机紧固', inputHash: 'old', status: 'accepted', payload: { name: '启动机紧固', why: '异响', method: 'visual' } }
  ];
  const newRows = [
    { id: 'c', kind: PLAN_KIND_CHECK, targetKey: '空调压力', inputHash: 'new', status: 'accepted', payload: { name: '空调压力', why: '不凉', method: 'visual' } },
    { id: 'd', kind: PLAN_KIND_ROAD, targetKey: 'road_test', inputHash: 'new', status: 'accepted', payload: { required: false }, reason: '与行驶无关' }
  ];
  assert.deepEqual(latestPlanRows(oldRows.concat(newRows)).map((row) => row.id), ['c', 'd']);
  const view = buildPlanView(oldRows.concat(newRows), { currentInputHash: 'new' });
  assert.equal(view.stale, false);
  assert.deepEqual(view.checks.map((check) => check.name), ['空调压力']);
  assert.equal(view.roadTest.required, false);
});

test('对话框给出编排草稿时直接落地，不再另调模型', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {
    plan: {
      checks: [{
        name: '冷车启动时检查发动机异响',
        purpose: '确认异响来源',
        beyondFixed: '固定项只查静止状态',
        method: 'visual',
        confidence: 'high'
      }],
      roadTest: { required: false, reason: '异响只在冷车启动时出现' }
    },
    model: 'qwen-vl-plus'
  }, {
    client,
    aiConfig: AI,
    fetchImpl: () => { throw new Error('给了草稿就不应再调模型'); }
  });
  assert.equal(plan.generated, true);
  assert.deepEqual(plan.checks.map((check) => check.name), ['冷车启动时检查发动机异响']);
  assert.equal(plan.roadTest.decided, true);
  assert.equal(plan.roadTest.required, false);
  assert.deepEqual(client.items.map((item) => item.name), ['冷车启动时检查发动机异响']);
  assert.equal(client.items.every((item) => item.groupName === '症状检测' && item.result === ''), true);
});
