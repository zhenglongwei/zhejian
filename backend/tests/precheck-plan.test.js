const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePlan,
  getPlan,
  generatePlan,
  removePlanItem,
  roadTestRequired,
  planFacts
} = require('../src/services/precheck-plan-service');
const { buildPlanView, latestPlanRows } = require('../src/domain/precheck-plan');
const { assertPrecheckComplete } = require('../src/domain/precheck');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');
const { PLAN_KIND_CHECK, PLAN_KIND_ROAD, PLAN_KIND_HINT, MAX_SYMPOM_CHECKS, fixedItemByPart } = require('../../constants/precheck-plan');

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

function planReply(checks, roadTest, hints) {
  return JSON.stringify(hints ? { checks, hints, roadTest } : { checks, roadTest });
}

function judgmentOf(client, name) {
  return client.judgments.find((row) => row.kind === PLAN_KIND_CHECK && row.targetKey === name);
}

const SECOND_CHECK_NAME = '冷车启动瞬间检查发动机机脚胶';
const SYMPTOM_CHECKS = [
  {
    name: '启动机与发动机支架紧固',
    part: '启动机与发动机支架',
    purpose: '确认启动机与发动机支架是否松动',
    beyondFixed: '固定项没有查启动机与支架',
    method: 'visual',
    confidence: 'high'
  },
  {
    name: SECOND_CHECK_NAME,
    part: '发动机机脚胶',
    purpose: '确认冷车启动瞬间机脚胶是否产生旷量或异响',
    beyondFixed: '固定项没有覆盖发动机机脚胶',
    method: 'lift',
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

test('解析检测项：同部位固定项改为提示；缺目的或缺「固定项为什么覆盖不了」不记为判断；名称相同去重', () => {
  const fixedName = PRECHECK_CHECKLIST[0].items[0].name;
  const parsed = parsePlan(JSON.stringify({
    checks: [
      { name: '启动机紧固', part: '启动机', purpose: '确认启动机固定是否松动', beyondFixed: '固定项没有查启动机', method: 'visual', confidence: 'high' },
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
    '启动机紧固', '无关固定项的 key', '拆检齐全'
  ]);
  assert.deepEqual(parsed.undecided, ['缺目的', '方式不明', '缺覆盖理由', '拆检缺信息']);
  // 名称与固定项完全相同、彼此完全相同去重；固定项同部位的检查改为固定项提示，不另开项目。
  assert.deepEqual(parsed.deduped.map((entry) => entry.name), [
    fixedName, '启动机紧固', '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套'
  ]);
  assert.equal(parsed.deduped[0].fixedItem, fixedName);
  assert.equal(parsed.deduped[2].fixedItem, '悬挂、球头、摆臂胶套');
  assert.equal(parsed.deduped[2].hint, true);
  assert.deepEqual(parsed.hints, [{
    fixedItemKey: 'suspension',
    fixedItemName: '悬挂、球头、摆臂胶套',
    text: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套',
    confidence: 'medium'
  }]);
  assert.equal(parsed.checks[0].part, '启动机');
  assert.equal(parsed.checks[1].relatedFixedItemKey, '', '无效的固定项 key 不记录');
  assert.equal(parsed.checks[2].part, '变速箱连接处');
  assert.equal(parsed.checks[2].teardownReason, '不拆看不到');
  assert.equal(parsed.checks[2].lookFor, '螺栓是否松动');
  assert.equal(parsed.checks[2].risks, '可能损坏密封垫');
  assert.equal(parsed.checks[2].confidence, 'low');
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

test('新增固定项的部位词归位：不误吞玻璃水、空调滤芯或启动机机械紧固检查', () => {
  const hit = (text) => {
    const entry = fixedItemByPart(text, { method: 'visual' });
    return entry ? entry.key : null;
  };
  assert.equal(hit('前挡风玻璃裂纹测量'), 'glass_damage');
  assert.equal(hit('玻璃水不足补充'), 'wiper', '玻璃水不能被玻璃裂痕吞掉');
  assert.equal(hit('空调滤芯脏堵检查'), 'cabin_filter');
  assert.equal(hit('空调不凉测出风温度'), 'ac_cooling');
  assert.equal(hit('左后车窗升降卡滞'), 'window_lock');
  assert.equal(hit('喇叭不响排查'), 'horn');
  assert.equal(hit('天窗密封条渗水'), 'sunroof');
  assert.equal(hit('轮毂螺栓松动复紧'), 'wheel_bolt');
  assert.equal(hit('空气格脏堵检查'), 'air_filter');
  assert.equal(hit('充电电压只有12V'), 'alternator_charge');
  assert.equal(hit('水箱接头渗漏'), 'coolant_hose');
  assert.equal(hit('手刹行程过长'), 'brake_handbrake');
  assert.equal(hit('启动机紧固'), null, '启动机机械固定检查不属于发电机充电状态，仍作为独立新增项');

  const parsed = parsePlan(JSON.stringify({
    checks: [
      { name: '空调滤芯更换前脏污确认', part: '空调滤芯', purpose: '确认积尘程度', beyondFixed: '以为要另开', method: 'visual', confidence: 'medium' },
      { name: '左前轮毂螺母紧固复核', part: '轮毂螺母', purpose: '确认螺栓紧固', beyondFixed: '以为要另开', method: 'visual', confidence: 'medium' }
    ],
    roadTest: { required: false, reason: '诉求与行驶无关' }
  }));
  assert.deepEqual(parsed.checks, []);
  assert.deepEqual(parsed.hints.map((hint) => hint.fixedItemKey).sort(), ['cabin_filter', 'wheel_bolt']);
});

test('固定项同部位的建议写成提示：刹车、路试不再另开项目，同一部位只保留一条提示', () => {
  const parsed = parsePlan(JSON.stringify({
    checks: [
      {
        name: '启动后轻踩刹车静止听异响',
        part: '制动',
        purpose: '确认起步轻踩制动时异响来源',
        beyondFixed: '固定项未覆盖启动瞬间轻踩制动工况',
        method: 'visual',
        confidence: 'medium'
      },
      {
        name: '举升检查刹车片端面/背板/消音片',
        part: '刹车片',
        purpose: '确认刹车片表面与背板状态',
        beyondFixed: '固定项只量厚度，未说明看端面与背板',
        method: 'lift'
      },
      {
        name: '检查刹车盘表面划痕/蓝斑/沟槽',
        part: '刹车盘',
        purpose: '确认刹车盘表面异常',
        beyondFixed: '固定项只量厚度，未说明看表面',
        method: 'lift'
      },
      {
        name: '检查刹车卡钳导向销',
        part: '刹车卡钳',
        purpose: '确认导向销是否卡滞',
        beyondFixed: '固定项没有查导向销',
        method: 'lift'
      },
      {
        name: '路试低速轻/中/重刹监听异响与制动',
        part: '制动',
        purpose: '确认不同制动力度下的异响与制动表现',
        beyondFixed: '固定路试未覆盖分段轻中重刹',
        method: 'road'
      },
      {
        name: '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套',
        part: '前悬架摆臂',
        purpose: '确认启动瞬间球头是否产生旷量',
        beyondFixed: '固定项在举升静止状态下查不出启动瞬间的旷量',
        method: 'lift',
        relatedFixedItemKey: 'suspension'
      },
      {
        name: '启动机搭铁线紧固检查',
        part: '启动机',
        purpose: '确认搭铁线紧固',
        beyondFixed: '固定项没有查启动机搭铁',
        method: 'visual'
      },
      {
        name: '启动机支架检查',
        part: '启动机',
        purpose: '确认支架紧固',
        beyondFixed: '固定项没有查启动机支架',
        method: 'visual'
      }
    ],
    hints: [
      { fixedItemKey: 'brake_thickness', text: '冷车轻踩刹车听异响时重点复看', confidence: 'high' },
      { fixedItemKey: 'road_shake', text: '高速行驶时重点感受方向盘抖动', confidence: 'medium' }
    ],
    roadTest: { required: true, reason: '制动异响与行驶有关', confidence: 'medium' }
  }));
  // 所有固定项同部位的检查都改成提示，不再生成检查项；AI 项之间同一部位只留一项。
  assert.deepEqual(parsed.checks.map((check) => check.name), ['启动机搭铁线紧固检查']);
  assert.equal(parsed.deduped.filter((entry) => entry.samePart).map((entry) => entry.name)[0], '启动机支架检查');
  const brake = parsed.hints.find((hint) => hint.fixedItemKey === 'brake_thickness');
  assert.equal(brake.fixedItemName, '刹车片/刹车盘厚度');
  assert.match(brake.text, /冷车轻踩刹车听异响时重点复看/);
  assert.match(brake.text, /启动后轻踩刹车静止听异响/);
  assert.match(brake.text, /举升检查刹车片端面\/背板\/消音片/);
  assert.match(brake.text, /刹车盘表面划痕\/蓝斑\/沟槽/);
  assert.match(brake.text, /刹车卡钳导向销/);
  assert.equal(parsed.hints.filter((hint) => hint.fixedItemKey === 'brake_thickness').length, 1, '同一固定项只留一条提示');
  assert.equal(parsed.hints.find((hint) => hint.fixedItemKey === 'road_noise').text, '路试低速轻/中/重刹监听异响与制动');
  assert.equal(parsed.hints.find((hint) => hint.fixedItemKey === 'road_shake').text, '高速行驶时重点感受方向盘抖动');
  assert.equal(parsed.hints.find((hint) => hint.fixedItemKey === 'suspension').text, '静止状态与启动瞬间都要检查前悬架下摆臂球头及胶套');
  assert.equal(parsed.hints.some((hint) => hint.fixedItemKey === 'light_brake'), false, '刹车灯不抢刹车部位');
});

test('固定项同部位只写提示：刹车与路试归入固定项，不新建检查项，视图与留痕可读', async () => {
  const client = makeClient({ ownerRequest: '踩刹车异响' });
  const reply = planReply([
    {
      name: '启动后轻踩刹车静止听异响',
      part: '制动',
      purpose: '确认起步轻踩制动时异响来源',
      beyondFixed: '固定项未覆盖启动瞬间轻踩制动工况',
      method: 'visual',
      confidence: 'medium'
    },
    {
      name: '举升检查刹车片端面/背板/消音片',
      part: '刹车片',
      purpose: '确认刹车片表面与背板状态',
      beyondFixed: '固定项只量厚度，未说明看端面与背板',
      method: 'lift'
    },
    {
      name: '路试低速轻/中/重刹监听异响与制动',
      part: '制动',
      purpose: '确认不同制动力度下的异响与制动表现',
      beyondFixed: '固定路试未覆盖分段制动力度',
      method: 'road'
    }
  ], ROAD_NEEDED, [
    { fixedItemKey: 'brake_thickness', text: '冷车轻踩刹车听异响时重点复看', confidence: 'high' },
    { fixedItemKey: 'not_exists', text: '无效 key 忽略' }
  ]);
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(reply) });
  assert.equal(plan.generated, true);
  assert.equal(plan.checks.length, 0);
  assert.equal(client.items.length, 0, '固定项已有的部位不新建检查项');
  assert.equal(client.teardownItems.length, 0);
  assert.equal(plan.fixedHints.length, 2);
  const brake = plan.fixedHints.find((hint) => hint.fixedItemKey === 'brake_thickness');
  assert.equal(brake.fixedItemName, '刹车片/刹车盘厚度');
  assert.match(brake.text, /冷车轻踩刹车听异响时重点复看/);
  assert.match(brake.text, /启动后轻踩刹车静止听异响/);
  assert.match(brake.text, /举升检查刹车片端面\/背板\/消音片/);
  assert.equal(plan.fixedHints.find((hint) => hint.fixedItemKey === 'road_noise').text, '路试低速轻/中/重刹监听异响与制动');
  const hintRow = client.judgments.find((row) => row.kind === PLAN_KIND_HINT);
  assert.ok(hintRow, '固定项提示也留判断记录');
  assert.equal(hintRow.status, 'accepted');
  assert.equal(hintRow.targetKey, 'brake_thickness');
  assert.equal(hintRow.payload.fixedItemKey, 'brake_thickness');
  assert.equal(hintRow.payload.fixedItemName, '刹车片/刹车盘厚度');
  assert.match(client.audits[client.audits.length - 1].text, /固定项下补充加强检测提示/);

  const again = await getPlan('o1', AUTH, { client });
  assert.deepEqual(again.fixedHints.map((hint) => hint.fixedItemKey).sort(), ['brake_thickness', 'road_noise']);
  assert.equal(again.fixedHints.find((hint) => hint.fixedItemKey === 'brake_thickness').text, brake.text);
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
    '启动机与发动机支架紧固', SECOND_CHECK_NAME
  ]);
  assert.equal(client.items.every((item) => item.groupName === '症状检测' && item.result === ''), true, '只建项目，不预填检查结果');
  assert.equal(plan.checks.find((check) => check.name === SECOND_CHECK_NAME).beyondFixed, '固定项没有覆盖发动机机脚胶');
  assert.equal(plan.fixedHints.length, 0, '这份推荐没有固定项同部位的补充');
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

test('诉求变更后旧编排标记为过期；AI 不可用时拒绝，空诉求也可首轮诊断', async () => {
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

  // 保养/空诉求单同样允许首轮分析（判断是否有异常由模型结合环检机舱结果做），不再硬拦诉求为空。
  const noDemand = makeClient({ ownerRequest: '  ' });
  const emptyFirst = await generatePlan('o1', AUTH, {}, {
    client: noDemand,
    aiConfig: AI,
    fetchImpl: aiReply(JSON.stringify({ diagnosis: null, checks: [], hints: [], roadTest: null }))
  });
  assert.equal(emptyFirst.empty, true);
  await assert.rejects(() => generatePlan('o_missing', AUTH, {}, { client: noDemand, aiConfig: AI }), /不存在/);
});

test('AI 无异常输出时返回 empty=true，写入一条空诊断占位行用于同输入防重', async () => {
  const client = makeClient();
  let calls = 0;
  const countingFetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: planReply([], null) } }] }) };
  };
  const plan = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: countingFetch });
  assert.equal(plan.empty, true);
  assert.equal(plan.diagnosis, null);
  assert.equal(plan.checks.length, 0);
  assert.match(plan.message, /没有给出需要补充的检测项/);
  assert.equal(client.judgments.length, 1);
  assert.equal(client.judgments[0].kind, 'plan_diagnosis');
  assert.equal(client.items.length, 0);

  // 同一份输入再来一次直接命中占位行，不重复调模型。
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: countingFetch });
  assert.equal(calls, 1);
  assert.equal(client.judgments.length, 1);
});

test('工单 AI 开关关闭时：拒绝生成清单并返回 aiAssistEnabled=false / canGenerate=false', async () => {
  const client = makeClient({ aiAssistEnabled: false });
  const view = await getPlan('o1', AUTH, { client });
  assert.equal(view.aiAssistEnabled, false);
  assert.equal(view.canGenerate, false);
  await assert.rejects(
    () => generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) }),
    (error) => error.status === 409 && error.code === 'AI_ASSIST_DISABLED'
  );
  assert.equal(client.judgments.length, 0);
});

test('诊断段契约：先方向后清单、动作白名单清洗、needMoreInfo 时清空硬凑清单并允许 force 覆盖', async () => {
  const { parseDiagnosis } = require('../src/services/precheck-plan-service');
  const parsed = parseDiagnosis({
    symptomSummary: '  冷车启动  底盘异响 ',
    directions: [
      { title: '悬挂胶套/机脚胶', rationale: '冷车异响指向橡胶件', action: 'teardown_wrong', actionText: '检查机脚胶旷量', located: true },
      { title: '', rationale: '', actionText: '' }
    ],
    roadTestAdvice: { suggested: true, reason: '过减速带复核', optional: false },
    needMoreInfo: { needed: true, askText: '补充响的时候车速和路面' },
    repairAdvice: '待定'
  });
  assert.equal(parsed.symptomSummary, '冷车启动 底盘异响');
  assert.equal(parsed.directions.length, 1);
  assert.equal(parsed.directions[0].action, 'instrument');
  assert.equal(parsed.directions[0].located, true);
  assert.equal(parsed.roadTestAdvice.optional, true);

  const client = makeClient();
  const replyWithInfo = JSON.stringify({
    diagnosis: {
      symptomSummary: '行驶异响',
      directions: [{ title: '底盘悬挂', rationale: '车主描述异响', action: 'road_test', actionText: '路试确认工况' }],
      roadTestAdvice: { suggested: true, reason: '需路试确认' },
      needMoreInfo: { needed: true, askText: '建议补路试或补充异响出现的速度' }
    },
    checks: SYMPTOM_CHECKS,
    hints: [],
    roadTest: { required: true, reason: '路试确认异响', confidence: 'high' }
  });
  const first = await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(replyWithInfo) });
  assert.ok(first.diagnosis);
  assert.equal(first.diagnosis.needMoreInfo.needed, true);
  assert.equal(first.checks.length, 0, 'needMoreInfo 时不硬凑 checks');
  assert.equal(client.items.length, 0, 'needMoreInfo 时不落检查项');

  // force 重试：同一 inputHash 下新诊断覆盖旧诊断行（不新增重复诊断行）。
  const later = JSON.stringify({
    diagnosis: {
      symptomSummary: '行驶异响（已结合路试）',
      directions: [{ title: '右前下摆臂', rationale: '右转过坎响', action: 'instrument', actionText: '用听诊器复查右前悬挂' }],
      roadTestAdvice: { suggested: false },
      needMoreInfo: { needed: false }
    },
    checks: SYMPTOM_CHECKS,
    roadTest: { required: false, reason: '已定位方向', confidence: 'medium' }
  });
  const second = await generatePlan('o1', AUTH, { force: true }, { client, aiConfig: AI, fetchImpl: aiReply(later) });
  assert.equal(second.diagnosis.symptomSummary, '行驶异响（已结合路试）');
  assert.equal(second.checks.length, 3, '覆盖后诊断与最新清单同属最新 inputHash 批次');
  assert.equal(client.judgments.filter((row) => row.kind === 'plan_diagnosis').length, 1);
});

test('planFacts 把拆检发现一并纳入诊断依据', () => {
  const facts = planFacts({
    ownerRequest: '底盘异响',
    teardownItems: [{ part: '右前下摆臂', finding: '球头防尘套破裂', result: 'abnormal' }]
  });
  assert.ok(facts.findings.some((item) => item.name.includes('右前下摆臂') && item.note.includes('防尘套')));
});

test('店员删除 AI 推荐项：清单去掉、留痕为否决，重新编排也不再加回', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
  const row = judgmentOf(client, SECOND_CHECK_NAME);

  const afterRemove = await removePlanItem('o1', row.id, AUTH, { client });
  assert.equal(client.items.length, 1);
  assert.equal(client.items[0].name, '启动机与发动机支架紧固');
  assert.equal(judgmentOf(client, SECOND_CHECK_NAME).status, 'rejected');
  assert.equal(judgmentOf(client, SECOND_CHECK_NAME).decisionNote, '店员删除');
  assert.match(client.audits[client.audits.length - 1].text, new RegExp(`删除了 AI 推荐的检测项「${SECOND_CHECK_NAME}」`));
  assert.equal(afterRemove.checks.find((check) => check.name === SECOND_CHECK_NAME).deleted, true);
  assert.equal(afterRemove.summary.rejected, 1);

  await assert.rejects(() => removePlanItem('o1', row.id, AUTH, { client }), /已经删除/);

  // 诉求变更后重新编排：删除过的项目不再自动加回。
  const changed = makeClient({ ownerRequest: '启动时底盘异响，伴随抖动' });
  changed.judgments.push(...client.judgments.map((item) => Object.assign({}, item)));
  const next = await generatePlan('o1', AUTH, {}, { client: changed, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });
  assert.equal(changed.items.some((item) => item.name === SECOND_CHECK_NAME), false);
  assert.equal(next.checks.find((check) => check.name === SECOND_CHECK_NAME).deleted, true);
});

test('已选结果的普通检查项允许删除以便纠正误点；已随授权发出的拆检部位不能删除；路试判断不能单独删除', async () => {
  const client = makeClient();
  await generatePlan('o1', AUTH, {}, { client, aiConfig: AI, fetchImpl: aiReply(planReply(SYMPTOM_CHECKS, ROAD_NEEDED)) });

  client.items[0].result = 'normal';
  const afterRemove = await removePlanItem('o1', judgmentOf(client, '启动机与发动机支架紧固').id, AUTH, { client });
  assert.equal(client.items.some((item) => item.name === '启动机与发动机支架紧固'), false, '选了结果也能删掉误点项');
  assert.equal(afterRemove.checks.find((check) => check.name === '启动机与发动机支架紧固').deleted, true);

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

test('旧版同部位症状检测项读取时折回固定项提示，不再显示重复检测项', async () => {
  const order = { ownerRequest: '踩刹车异响', symptomCondition: '冷车时' };
  const client = makeClient(order);
  const { inputHashOf } = require('../src/services/ai-judgment-service');
  const facts = {
    demand: order.ownerRequest,
    symptomCondition: order.symptomCondition,
    brand: '大众',
    model: '迈腾',
    modelYear: '2019',
    mileage: 52000
  };
  const hash = inputHashOf(facts);
  const legacyRows = [
    {
      id: 'aj_legacy_1',
      orderId: 'o1',
      stage: 'precheck',
      kind: PLAN_KIND_CHECK,
      targetKey: '启动后轻踩刹车静止听异响',
      inputHash: hash,
      status: 'accepted',
      payload: {
        name: '启动后轻踩刹车静止听异响',
        part: '制动',
        purpose: '确认起步轻踩制动时异响来源',
        beyondFixed: '固定项未覆盖启动瞬间轻踩制动工况',
        relatedFixedItemKey: 'brake_thickness',
        method: 'visual'
      },
      reason: '确认起步轻踩制动时异响来源',
      confidence: 'medium'
    },
    {
      id: 'aj_legacy_2',
      orderId: 'o1',
      stage: 'precheck',
      kind: PLAN_KIND_CHECK,
      targetKey: '路试低速轻/中/重刹监听异响与制动',
      inputHash: hash,
      status: 'accepted',
      payload: {
        name: '路试低速轻/中/重刹监听异响与制动',
        part: '制动',
        purpose: '确认不同制动力度下的异响与制动表现',
        beyondFixed: '固定路试未覆盖分段制动力度',
        relatedFixedItemKey: 'road_brake',
        method: 'road'
      },
      reason: '确认不同制动力度下的异响与制动表现',
      confidence: 'medium'
    }
  ];
  client.judgments.push(...legacyRows);
  client.items.push({
    id: 'i_legacy_1',
    orderId: 'o1',
    name: '启动后轻踩刹车静止听异响',
    groupName: '症状检测',
    sortOrder: 0,
    result: '',
    state: ''
  });
  const view = await getPlan('o1', AUTH, { client });
  assert.equal(view.checks.length, 0, '旧版同部位检查项不再显示');
  assert.deepEqual(view.legacyCollapsedNames, ['启动后轻踩刹车静止听异响', '路试低速轻/中/重刹监听异响与制动']);
  const brake = view.fixedHints.find((hint) => hint.fixedItemKey === 'brake_thickness');
  assert.ok(brake);
  assert.equal(brake.fixedItemName, '刹车片/刹车盘厚度');
  assert.equal(brake.text, '启动后轻踩刹车静止听异响');
  assert.equal(brake.legacy, true);
  assert.equal(view.fixedHints.find((hint) => hint.fixedItemKey === 'road_brake').text, '路试低速轻/中/重刹监听异响与制动');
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

test('对话框草稿只有固定项提示时也能落地，不新建检查项', async () => {
  const client = makeClient();
  const plan = await generatePlan('o1', AUTH, {
    plan: {
      checks: [{
        name: '启动后轻踩刹车静止听异响',
        part: '制动',
        purpose: '确认起步轻踩制动时异响来源',
        beyondFixed: '固定项未覆盖启动瞬间轻踩制动工况',
        method: 'visual',
        confidence: 'medium'
      }],
      hints: [{ fixedItemKey: 'brake_thickness', text: '冷车轻踩刹车时重点听', confidence: 'high' }],
      roadTest: null
    },
    model: 'qwen-vl-plus'
  }, {
    client,
    aiConfig: AI,
    fetchImpl: () => { throw new Error('给了草稿就不应再调模型'); }
  });
  assert.equal(plan.generated, true);
  assert.equal(plan.checks.length, 0);
  assert.equal(client.items.length, 0, '固定项同部位不新建检查项');
  assert.equal(plan.fixedHints.length, 1);
  assert.equal(plan.fixedHints[0].fixedItemKey, 'brake_thickness');
  assert.equal(plan.fixedHints[0].fixedItemName, '刹车片/刹车盘厚度');
  assert.match(plan.fixedHints[0].text, /冷车轻踩刹车时重点听/);
  assert.match(plan.fixedHints[0].text, /启动后轻踩刹车静止听异响/);
  assert.equal(plan.roadTest.decided, false);
});

test('planFacts: 已记录异常发现进入编排依据，仅取异常项并按名排序', () => {
  const order = {
    ownerRequest: '行驶跑偏',
    symptomCondition: '高速明显',
    inspectionItems: [
      { name: '跑偏', bodyPart: '', note: '平直路面向右跑偏', result: 'abnormal' },
      { name: '灯光', bodyPart: '', note: '', result: 'normal' },
      { name: '抖动', bodyPart: '方向盘', note: '80km/h 方向盘抖动', result: 'abnormal' }
    ]
  };
  const facts = planFacts(order);
  assert.deepEqual(facts.findings, [
    { name: '抖动', bodyPart: '方向盘', note: '80km/h 方向盘抖动' },
    { name: '跑偏', bodyPart: '', note: '平直路面向右跑偏' }
  ]);
});

test('planFacts: 页面随请求带上的本地发现优先于工单已存记录', () => {
  const order = {
    ownerRequest: '异响',
    inspectionItems: [{ name: '旧发现', bodyPart: 'A', note: '已落库', result: 'abnormal' }]
  };
  const supplied = [{ name: '新发现', bodyPart: '', note: '本地刚记录', result: 'abnormal' }];
  const facts = planFacts(order, supplied);
  assert.deepEqual(facts.findings, [{ name: '新发现', bodyPart: '', note: '本地刚记录' }]);
});

test('对话框加查纯落库 addSuggestedChecks：不调模型、只写不拆件待检项、跳过固定/已有/已查部位/店员删过项', async () => {
  const { addSuggestedChecks } = require('../src/services/precheck-plan-service');
  const client = makeClient();
  // 预置一个已有异常检查项（同部位已记录结果）和一条店员删过的判断记录
  client.items.push({ id: 'it_1', orderId: 'o1', name: '机油液位/油质', groupName: '舱内与发动机舱', sortOrder: 0, result: 'abnormal', bodyPart: '发动机油底壳' });
  client.judgments.push({
    id: 'aj_del', orderId: 'o1', stage: 'precheck', kind: PLAN_KIND_CHECK, targetKey: '正时皮带检查',
    status: 'rejected', inputHash: 'h_old', payload: { name: '正时皮带检查' }, createdAt: new Date(1)
  });
  const result = await addSuggestedChecks('o1', AUTH, {
    checks: [
      { name: '机油液位/油质', part: '发动机油底壳', purpose: '固定项不重复加', method: 'visual' },
      { name: '气门室盖垫渗油复查', part: '发动机油底壳', purpose: '同部位已检查过不重复加', method: 'visual' },
      { name: '正时皮带检查', part: '发动机正时侧', purpose: '店员删过的不加回', method: 'visual' },
      { name: '机油压力测试', part: '机油滤清器座', purpose: '验证机油压力是否偏低', method: 'visual' },
      { name: '冷却液冰点与渗漏测试', part: '冷却系统', purpose: '排除高温与渗漏', method: 'visual' }
    ]
  }, { client });
  assert.deepEqual(result.added.map((item) => item.name), ['机油压力测试', '冷却液冰点与渗漏测试']);
  assert.ok(result.skipped.includes('正时皮带检查'));
  // 落进了 inspectionItem 且 result 为空（不预填结果），groupName 为症状检测组，无拆检项
  const addedItems = client.items.filter((row) => ['机油压力测试', '冷却液冰点与渗漏测试'].includes(row.name));
  assert.equal(addedItems.length, 2);
  assert.ok(addedItems.every((row) => row.result === '' && row.groupName === require('../src/services/precheck-plan-service').SYMPTOM_GROUP_NAME));
  assert.equal(client.teardownItems.length, 0);
  assert.ok(client.judgments.filter((row) => row.model === 'agent_dialog').every((row) => row.status === 'accepted'));
  assert.ok(client.audits.length >= 1);

  const locked = makeClient();
  const origFind = locked.repairOrder.findFirst;
  locked.repairOrder.findFirst = async (q) => {
    const base = await origFind(q);
    return base ? Object.assign({}, base, { precheckCompletedAt: new Date() }) : null;
  };
  await assert.rejects(
    () => addSuggestedChecks('o1', AUTH, { checks: [{ name: '冷却液压力测试', purpose: '查泄漏', method: 'visual' }] }, { client: locked }),
    /不能再往预检清单加新项目/
  );
});

test('对话框确认采用的加查项即使命中固定项同部位关键词，也不折叠进 legacyCollapsedNames', () => {
  const names = ['发动机机脚胶检查', '底盘油液渗漏点定位', '底盘悬挂衬套检查'];
  const rows = names.map((name, idx) => ({
    id: `aj_dialog_${idx}`,
    orderId: 'o1',
    stage: 'precheck',
    kind: PLAN_KIND_CHECK,
    targetKey: name,
    inputHash: 'hash_dialog',
    input: { source: 'agent_dialog', names },
    model: 'agent_dialog',
    status: 'accepted',
    payload: { name, part: '底盘/机脚', purpose: '排查异响', method: idx === 0 ? 'lift' : 'visual', requiresTeardown: false }
  }));
  const view = buildPlanView(rows, { itemNames: new Set(names) });
  assert.deepEqual(view.legacyCollapsedNames, [], '对话框确认项不得进 legacyCollapsedNames');
  assert.equal(view.checks.length, 3, '3 项全部保留在 plan.checks');
  assert.ok(view.checks.every((check) => check.inChecklist === true && check.judgmentId));
});