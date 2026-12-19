const test = require('node:test');
const assert = require('node:assert/strict');
const {
  inputHashOf,
  normalizeEntry,
  saveJudgments,
  listJudgments,
  decideJudgment,
  decideJudgments
} = require('../src/services/ai-judgment-service');
const {
  requiresIndividualReview
} = require('../../constants/ai-judgment');

const STORE = 's_001';
const AUTH = { storeId: STORE, employeeId: 'u_001', actorName: '陈师傅' };

// 内存版 prisma：只实现本服务用到的查询与写入，便于不依赖数据库验证留痕口径。
function makeClient(rows = []) {
  const judgments = rows.slice();
  const audits = [];
  const match = (row, where) => Object.keys(where).every((key) => {
    if (key === 'id' && where.id && typeof where.id === 'object') return where.id.in.includes(row.id);
    return row[key] === where[key];
  });
  const findMany = ({ where = {}, orderBy }) => {
    const found = judgments.filter((row) => match(row, where));
    if (orderBy && orderBy.createdAt === 'asc') {
      found.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    }
    return Promise.resolve(found);
  };
  const client = {
    judgments,
    audits,
    repairOrder: {
      async findFirst({ where }) {
        return where.id === 'o1' && where.storeId === STORE ? { id: 'o1' } : null;
      }
    },
    aiJudgment: {
      findUnique({ where }) {
        const key = where.orderId_stage_kind_targetKey_inputHash;
        return Promise.resolve(judgments.find((row) => (
          row.orderId === key.orderId
          && row.stage === key.stage
          && row.kind === key.kind
          && row.targetKey === key.targetKey
          && row.inputHash === key.inputHash
        )) || null);
      },
      findFirst({ where }) {
        return Promise.resolve(judgments.find((row) => match(row, where)) || null);
      },
      findMany,
      async create({ data }) {
        // 补齐数据库默认值，避免内存版与真实表行为不一致。
        const row = Object.assign({
          status: 'pending',
          decidedById: '',
          decidedByName: '',
          decidedAt: null,
          decisionNote: '',
          createdAt: new Date(),
          updatedAt: new Date()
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

function entry(overrides = {}) {
  return {
    stage: 'precheck',
    kind: 'checklist_plan',
    targetKey: 'road_brake',
    input: { demand: '刹车异响' },
    payload: { level: 'required' },
    reason: '车主反映刹车异响，路试必须做',
    confidence: 'high',
    risk: '',
    model: 'test-model',
    ...overrides
  };
}

test('输入指纹与键顺序无关，条目必须带依据和结论', () => {
  assert.equal(inputHashOf({ a: 1, b: 2 }), inputHashOf({ b: 2, a: 1 }));
  assert.notEqual(inputHashOf({ a: 1 }), inputHashOf({ a: 2 }));
  assert.throws(() => normalizeEntry(entry({ reason: '  ' })), /依据/);
  assert.throws(() => normalizeEntry(entry({ payload: null })), /结论/);
  assert.throws(() => normalizeEntry(entry({ stage: 'unknown' })), /环节/);
  assert.throws(() => normalizeEntry(entry({ confidence: 'sure' })), /把握/);
  assert.throws(() => normalizeEntry(entry({ risk: 'whatever' })), /风险/);
  assert.equal(normalizeEntry(entry()).confidence, 'high');
  assert.equal(normalizeEntry(entry({ confidence: undefined })).confidence, 'medium');
});

test('AI 判断写入后可见：带依据、把握、风险和待确认状态', async () => {
  const client = makeClient();
  const saved = await saveJudgments('o1', [entry()], AUTH, { client });
  assert.equal(saved.judgments.length, 1);
  const view = saved.judgments[0];
  assert.equal(view.stageLabel, '预检');
  assert.equal(view.status, 'pending');
  assert.equal(view.statusLabel, '待确认');
  assert.equal(view.confidenceLabel, '把握高');
  assert.equal(view.reason, '车主反映刹车异响，路试必须做');
  assert.deepEqual(view.payload, { level: 'required' });
  assert.equal(view.requiresIndividualReview, false);

  const listed = await listJudgments('o1', AUTH, { stage: 'precheck' }, { client });
  assert.equal(listed.judgments.length, 1);
  await assert.rejects(() => listJudgments('o1', AUTH, { stage: 'nope' }, { client }), /环节/);
  await assert.rejects(() => listJudgments('o_missing', AUTH, {}, { client }), /不存在/);
});

test('同一输入重复生成不新增记录，被否决后不再重试同一答案', async () => {
  const client = makeClient();
  await saveJudgments('o1', [entry()], AUTH, { client });
  const again = await saveJudgments('o1', [entry()], AUTH, { client });
  assert.equal(again.judgments.length, 1, '同一输入只保留一条');
  assert.equal(client.judgments.length, 1);

  const judgmentId = client.judgments[0].id;
  await decideJudgment('o1', judgmentId, { action: 'reject', note: '车主只是咨询' }, AUTH, { client });
  const afterReject = await saveJudgments('o1', [entry()], AUTH, { client });
  assert.equal(afterReject.judgments.length, 0);
  assert.equal(afterReject.skipped.length, 1);
  assert.equal(afterReject.skipped[0].status, 'rejected');

  // 输入变了就是新的判断，可以重新给结论。
  const changed = await saveJudgments('o1', [entry({ input: { demand: '刹车异响，伴随抖动' } })], AUTH, { client });
  assert.equal(changed.judgments.length, 1);
  assert.equal(client.judgments.length, 2);
});

test('确认与否决都留痕：记录决策人、时间和店员说明，并写审计', async () => {
  const client = makeClient();
  await saveJudgments('o1', [entry(), entry({ targetKey: 'tire_tread', kind: 'checklist_plan' })], AUTH, { client });
  const [first, second] = client.judgments;

  const accepted = await decideJudgment('o1', first.id, { action: 'accept' }, AUTH, { client });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.decidedByName, '陈师傅');
  assert.ok(accepted.decidedAt);
  assert.match(client.audits[0].text, /确认了预检环节的 AI 判断/);
  assert.match(client.audits[0].text, /依据：车主反映刹车异响/);

  const rejected = await decideJudgment('o1', second.id, { action: 'reject', note: '门店不路试' }, AUTH, { client });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decisionNote, '门店不路试');
  assert.match(client.audits[1].text, /否决了预检环节的 AI 判断/);
  assert.match(client.audits[1].text, /店员说明：门店不路试/);

  await assert.rejects(
    () => decideJudgment('o1', first.id, { action: 'reject' }, AUTH, { client }),
    /不能改判/
  );
  await assert.rejects(
    () => decideJudgment('o1', 'aj_missing', { action: 'accept' }, AUTH, { client }),
    /不存在/
  );
  await assert.rejects(
    () => decideJudgment('o1', first.id, { action: 'maybe' }, AUTH, { client }),
    /确认或否决/
  );
});

test('涉及安全、价格或把握低的判断禁止批量确认', async () => {
  assert.equal(requiresIndividualReview({ risk: 'safety', confidence: 'high' }), true);
  assert.equal(requiresIndividualReview({ risk: 'price', confidence: 'high' }), true);
  assert.equal(requiresIndividualReview({ risk: '', confidence: 'low' }), true);
  assert.equal(requiresIndividualReview({ risk: '', confidence: 'high' }), false);
  assert.equal(requiresIndividualReview(null), true);

  const client = makeClient();
  await saveJudgments('o1', [
    entry({ targetKey: 'a' }),
    entry({ targetKey: 'b', risk: 'safety' }),
    entry({ targetKey: 'c', confidence: 'low' }),
    entry({ targetKey: 'd', risk: 'price' })
  ], AUTH, { client });
  const ids = client.judgments.map((row) => row.id);

  await assert.rejects(
    () => decideJudgments('o1', { judgmentIds: ids }, AUTH, { client }),
    (error) => {
      assert.match(error.message, /逐项确认/);
      assert.equal(error.data.code, 'AI_JUDGMENT_REQUIRES_INDIVIDUAL_REVIEW');
      assert.equal(error.data.judgmentIds.length, 3);
      return true;
    }
  );
  assert.equal(client.judgments.every((row) => row.status === 'pending'), true, '批量被拦截时一条都不写');

  const safe = await decideJudgments('o1', { judgmentIds: [ids[0]] }, AUTH, { client });
  assert.equal(safe.judgments.length, 1);
  assert.equal(safe.judgments[0].status, 'accepted');
  assert.match(client.audits[0].text, /批量确认了 1 条 AI 判断/);
});

test('批量否决不受逐项限制，但已拍板的判断不会重复处理', async () => {
  const client = makeClient();
  await saveJudgments('o1', [
    entry({ targetKey: 'a', risk: 'safety' }),
    entry({ targetKey: 'b', risk: 'price' })
  ], AUTH, { client });
  const ids = client.judgments.map((row) => row.id);

  const rejected = await decideJudgments('o1', { judgmentIds: ids, action: 'reject', note: '门店不拆检' }, AUTH, { client });
  assert.equal(rejected.judgments.length, 2);
  assert.equal(rejected.judgments.every((row) => row.status === 'rejected'), true);
  assert.match(client.audits[0].text, /批量否决了 2 条 AI 判断/);

  await assert.rejects(
    () => decideJudgments('o1', { judgmentIds: ids }, AUTH, { client }),
    /都已确认或否决/
  );
  await assert.rejects(
    () => decideJudgments('o1', { judgmentIds: [] }, AUTH, { client }),
    /请选择/
  );
  await assert.rejects(
    () => decideJudgments('o1', { judgmentIds: ['aj_missing'] }, AUTH, { client }),
    /不存在/
  );
});
