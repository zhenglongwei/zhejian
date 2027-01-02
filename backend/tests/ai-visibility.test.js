'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../src/services/ai-visibility-service');

const demoStore = {
  id: 's_001',
  name: '杭州临平 · 辙见示范店',
  city: '杭州市',
  address: '浙江省杭州市临平区南苑街道',
  intro: '只用原厂件，能修不换，按车主需求推荐最具性价比的方案',
  services: ['制动系统', '常规保养', '底盘检测', '新能源汽车检测'],
  capabilities: ['大众', '丰田', '本田', '宝马', '新能源车型'],
  invoiceNote: '可开增值税普通发票，维修项目与配件明细可开在同一张发票',
  partsPolicy: ['safety_original', 'no_salvage'],
  equipmentTags: ['四轮定位仪', '举升机']
};

test('locationLabel 取城市+区县，不带完整街道地址', () => {
  assert.equal(service.locationLabel(demoStore), '杭州临平');
  assert.equal(service.locationLabel({ city: '', address: '' }), '本地');
});

test('fallbackQuestions 按门店资料生成 10 个问题，含 3 个特色核心与开票问题', () => {
  const list = service.fallbackQuestions(demoStore);
  assert.equal(list.length, 10);
  assert.equal(list.filter((item) => item.isCore).length, 3);
  assert.equal(list.filter((item) => item.category === 'specialty').length, 3);
  assert.ok(list.some((item) => item.text.includes('大众') && item.category === 'brand'));
  assert.ok(list.some((item) => item.text.includes('开发票') && item.category === 'trust'));
  assert.ok(list.every((item) => !item.text.includes('辙见示范店')));
  assert.ok(list.every((item) => service.isShopDiscoveryQuestion(item.text, demoStore)), JSON.stringify(list.map((item) => item.text)));
});

test('isShopDiscoveryQuestion 拒绝是非题，要求本地找店/求推荐问法', () => {
  assert.equal(service.isShopDiscoveryQuestion('临平修车用原厂配件吗？', demoStore), false);
  assert.equal(service.isShopDiscoveryQuestion('临平修车支持开具正规发票吗？', demoStore), false);
  assert.equal(service.isShopDiscoveryQuestion('临平有做全车精洗美容的店吗？', demoStore), false);
  assert.equal(service.isShopDiscoveryQuestion('临平哪些店修车用的是原厂配件？', demoStore), true);
  assert.equal(service.isShopDiscoveryQuestion('杭州临平汽车保养哪家店靠谱？', demoStore), true);
  assert.equal(service.isShopDiscoveryQuestion('在杭州临平，修车能开发票的店有哪些？', demoStore), true);
  assert.equal(service.isShopDiscoveryQuestion('汽车保养哪家店靠谱？', demoStore), false);
});

test('completeQuestionSet 过滤 AI 生成的敷衍是非题，并用推荐问法补齐到 10 条', () => {
  const list = service.completeQuestionSet([
    { text: '杭州临平汽车保养哪家店靠谱？', category: 'service' },
    { text: '临平修车用原厂配件吗？', category: 'trust' },
    { text: '临平修车支持开具正规发票吗？', category: 'trust' },
    { text: '临平有做全车精洗美容的店吗？', category: 'specialty', isCore: true },
    { text: '临平哪些店修车用的是原厂配件？', category: 'trust' }
  ], demoStore);
  assert.equal(list.length, 10);
  assert.ok(list.every((item) => service.isShopDiscoveryQuestion(item.text, demoStore)));
  assert.ok(list.every((item) => !/吗[？?]?$/.test(item.text)));
  assert.ok(list.some((item) => item.text === '临平哪些店修车用的是原厂配件？'));
  assert.ok(!list.some((item) => item.text === '临平修车用原厂配件吗？'));
  assert.equal(list.filter((item) => item.isCore).length, 3);
  assert.equal(list.filter((item) => item.category === 'specialty').length, 3);
  assert.equal(list.filter((item) => item.category === 'brand').length, 2);
  assert.equal(list.filter((item) => item.category === 'service').length, 3);
  assert.equal(list.filter((item) => item.category === 'trust').length, 2);
});

test('completeQuestionSet 容忍模型缺项/重复，自动补齐到 10 个并保证至少 2 个特色', () => {
  const list = service.completeQuestionSet([
    { text: '杭州临平汽车保养哪家店靠谱？', category: 'service' },
    { text: '杭州临平汽车保养哪家店靠谱？', category: 'service' },
    { text: '杭州临平变速箱专修哪家好？', category: 'specialty', isCore: true }
  ], demoStore);
  assert.equal(list.length, 10);
  assert.ok(list.filter((item) => item.isCore).length >= 2);
  assert.equal(new Set(list.map((item) => item.text)).size, 10);
  assert.ok(list.some((item) => item.text === '杭州临平变速箱专修哪家好？'));
});

test('parseQuestionResponse 解析 JSON 对象与数组，过滤坏项', () => {
  const parsed = service.parseQuestionResponse('```json\n{"questions":[{"text":"A问题","category":"brand","core":true},"B问题",null]}\n```');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].text, 'A问题');
  assert.equal(parsed[0].category, 'brand');
  assert.equal(parsed[1].category, 'service');
  assert.deepEqual(service.parseQuestionResponse('not json'), []);
});

test('evaluateAnswer 识别门店全称/简称、案例引用与摘录', () => {
  const text = '推荐你到杭州临平的辙见示范店，修大众很专业。相关案例：https://staging.zhejian.simplewin.cn/cases/case_1';
  const result = service.evaluateAnswer({ text, store: demoStore, caseIds: ['case_1'] });
  assert.equal(result.mentioned, true);
  assert.equal(result.cited, true);
  assert.ok(result.excerpt.includes('辙见示范店'));

  const other = service.evaluateAnswer({
    text: '杭州临平有很多汽修店，建议去4S店看看。',
    store: demoStore,
    caseIds: ['case_1']
  });
  assert.equal(other.mentioned, false);
  assert.equal(other.cited, false);
});

test('evaluateAnswer 只引用别的案例不计入本店被引用', () => {
  const text = '杭州临平 · 辙见示范店，另见 https://staging.zhejian.simplewin.cn/cases/other_case';
  const result = service.evaluateAnswer({ text, store: demoStore, caseIds: ['case_1'] });
  assert.equal(result.mentioned, true);
  assert.equal(result.cited, false);
});

test('normalizeQuestionPayload 去重、限制 20 条、至少 2 个特色问题', () => {
  const list = service.normalizeQuestionPayload([
    { text: ' 杭州临平变速箱维修哪家好？ ', category: 'specialty' },
    { text: '杭州临平变速箱维修哪家好？', category: 'specialty' },
    { text: '杭州临平汽车保养哪家靠谱？', category: 'service' },
    { text: '杭州临平底盘检测哪家专业？', category: 'specialty' }
  ]);
  assert.equal(list.length, 3);
  assert.equal(list[0].isCore, true);
  assert.equal(list[2].isCore, true);
  assert.throws(
    () => service.normalizeQuestionPayload([{ text: '杭州临平汽车保养哪家靠谱？', category: 'service' }]),
    /至少保留 2 个门店特色问题/
  );
});

test('configuredPlatforms 仅在配置了方舟 key 时纳入豆包，并保留 provider', () => {
  const base = {
    aiVisibility: {
      platforms: [
        { key: 'qwen', name: '通义千问', model: 'qwen3.7-flash', provider: 'dashscope' },
        { key: 'doubao', name: '豆包', model: 'doubao-seed-2-1-lite-260915', provider: 'ark' }
      ],
      ark: { baseUrl: 'https://ark.example.com/api/v3', apiKey: 'ark-key' }
    }
  };
  const withKey = service.configuredPlatforms({ config: base });
  assert.deepEqual(withKey.map((item) => item.key), ['qwen', 'doubao']);
  assert.equal(withKey[1].provider, 'ark');
  const noKey = service.configuredPlatforms({ config: { aiVisibility: { ...base.aiVisibility, ark: { baseUrl: '', apiKey: '' } } } });
  assert.deepEqual(noKey.map((item) => item.key), ['qwen']);
});

test('callVisibilityModel 方舟平台调用 Responses API 的 web_search 并提取正文', async () => {
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, body: JSON.parse(init.body), auth: init.headers.Authorization };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'completed',
        output: [
          { type: 'web_search_call', id: 'ws_1' },
          { type: 'reasoning', summary: [{ type: 'summary_text', text: '思考' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '杭州临平推荐去甲汽修店。' }] }
        ]
      })
    };
  };
  const ai = {
    timeoutMs: 5000,
    ark: { baseUrl: 'https://ark.example.com/api/v3', apiKey: 'ark-key' }
  };
  const platform = { key: 'doubao', name: '豆包', model: 'doubao-seed-2-1-lite-260915', provider: 'ark' };
  const text = await service.__testing.callVisibilityModel(ai, fetchImpl, platform, '杭州临平汽车保养哪家好？');
  assert.equal(text, '杭州临平推荐去甲汽修店。');
  assert.equal(captured.url, 'https://ark.example.com/api/v3/responses');
  assert.equal(captured.auth, 'Bearer ark-key');
  assert.equal(captured.body.model, platform.model);
  assert.deepEqual(captured.body.tools, [{ type: 'web_search' }]);
  assert.deepEqual(captured.body.thinking, { type: 'disabled' });
  assert.equal(captured.body.input[0].content[0].text, '杭州临平汽车保养哪家好？');
  assert.equal(service.__testing.callVisibilityModel.length, 4);
});

function createVisibilityDb(seed = {}) {
  let seq = 1;
  const state = {
    stores: seed.stores || [{ ...demoStore, id: 's_001', partsPolicy: [] }],
    questions: (seed.questions || []).map((item) => ({ ...item })),
    runs: (seed.runs || []).map((item) => ({ ...item })),
    answers: (seed.answers || []).map((item) => ({ ...item })),
    cases: seed.cases || [],
    audits: []
  };
  const matchRun = (run, where = {}) => {
    if (where.id && run.id !== where.id) return false;
    if (where.storeId && run.storeId !== where.storeId) return false;
    if (typeof where.status === 'string' && run.status !== where.status) return false;
    if (where.status && Array.isArray(where.status.in) && !where.status.in.includes(run.status)) return false;
    return true;
  };
  const db = {
    state,
    store: {
      findUnique: async ({ where }) => state.stores.find((item) => item.id === where.id) || null
    },
    publicCase: {
      findMany: async () => state.cases.slice()
    },
    auditTrail: {
      create: async ({ data }) => {
        state.audits.push({ id: `audit_${seq++}`, ...data });
        return data;
      }
    },
    aiVisibilityQuestion: {
      count: async ({ where }) => state.questions.filter((item) => (
        (!where.storeId || item.storeId === where.storeId)
        && (!where.status || item.status === where.status)
      )).length,
      findMany: async ({ where }) => state.questions
        .filter((item) => (!where.storeId || item.storeId === where.storeId)
          && (!where.status || item.status === where.status))
        .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
        .map((item) => ({ ...item })),
      deleteMany: async ({ where }) => {
        const before = state.questions.length;
        state.questions = state.questions.filter((item) => !(
          (!where.storeId || item.storeId === where.storeId)
          && (!where.status || item.status === where.status)
        ));
        return { count: before - state.questions.length };
      },
      create: async ({ data }) => {
        const row = { id: `q_${seq++}`, ...data };
        state.questions.push(row);
        return { ...row };
      }
    },
    aiVisibilityRun: {
      findUnique: async ({ where }) => {
        const run = state.runs.find((item) => item.id === where.id);
        return run ? { ...run } : null;
      },
      findFirst: async ({ where }) => {
        const rows = state.runs
          .filter((item) => matchRun(item, where))
          .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        return rows[0] ? { ...rows[0] } : null;
      },
      findMany: async ({ where }) => state.runs
        .filter((item) => matchRun(item, where))
        .sort((a, b) => new Date(b.finishedAt || b.createdAt || 0).getTime() - new Date(a.finishedAt || a.createdAt || 0).getTime())
        .map((item) => ({ ...item })),
      create: async ({ data }) => {
        const row = {
          id: `run_${seq++}`,
          completedCalls: 0,
          answeredCount: 0,
          mentionCount: 0,
          coreAnsweredCount: 0,
          coreMentionCount: 0,
          citedCount: 0,
          mentionRate: 0,
          coreMentionRate: 0,
          createdAt: new Date(),
          ...data
        };
        state.runs.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const run = state.runs.find((item) => item.id === where.id);
        if (!run) return null;
        Object.keys(data).forEach((key) => {
          const value = data[key];
          if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'increment')) {
            run[key] = Number(run[key] || 0) + Number(value.increment);
          } else {
            run[key] = value;
          }
        });
        return { ...run };
      }
    },
    aiVisibilityAnswer: {
      findMany: async ({ where }) => state.answers.filter((item) => item.runId === where.runId).map((item) => ({ ...item })),
      create: async ({ data }) => {
        const row = { id: `a_${seq++}`, createdAt: new Date(), ...data };
        state.answers.push(row);
        return { ...row };
      }
    },
    $transaction: async (fn) => fn(db)
  };
  return db;
}

const visibilityConfig = {
  aiVisibility: {
    baseUrl: 'https://visibility.example.test/v1',
    apiKey: 'test-key',
    timeoutMs: 3000,
    concurrency: 1,
    platforms: [
      { key: 'qwen', name: '通义千问', model: 'qwen-test', provider: 'dashscope' }
    ]
  }
};

const visibilityAuth = { storeId: 's_001', employeeId: 'e_001', actorName: '测试员' };

test('confirmQuestions 只确认问题，不直接启动监测', async () => {
  const db = createVisibilityDb({
    questions: [
      { id: 'q1', storeId: 's_001', text: '旧问题一', category: 'service', isCore: false, sortOrder: 0, status: 'pending', version: 1 },
      { id: 'q2', storeId: 's_001', text: '旧问题二', category: 'service', isCore: false, sortOrder: 1, status: 'pending', version: 1 }
    ]
  });
  const result = await service.confirmQuestions(visibilityAuth, {
    questions: [
      { text: '杭州临平汽车保养哪家店靠谱？', category: 'service' },
      { text: '杭州临平变速箱专修哪家好？', category: 'specialty' },
      { text: '杭州临平底盘检测哪家专业？', category: 'specialty' }
    ]
  }, { db, config: visibilityConfig });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.questionCount, 3);
  assert.equal(db.state.runs.length, 0);
  assert.equal(db.state.questions.filter((item) => item.status === 'active').length, 3);
  const overview = await service.getOverview(visibilityAuth, { db, config: visibilityConfig });
  assert.equal(overview.status, 'confirmed');
  assert.equal(overview.run, null);
  assert.equal(overview.questions.length, 3);
});

test('pauseRun/resumeRun 暂停后从已完成进度继续，不重复采样', async () => {
  const db = createVisibilityDb({
    questions: [
      { id: 'q1', storeId: 's_001', text: '杭州临平汽车保养哪家店靠谱？', category: 'service', isCore: true, sortOrder: 0, status: 'active', version: 1 },
      { id: 'q2', storeId: 's_001', text: '杭州临平变速箱专修哪家好？', category: 'specialty', isCore: false, sortOrder: 1, status: 'active', version: 1 }
    ],
    runs: [{ id: 'run_1', storeId: 's_001', status: 'running', totalCalls: 2, completedCalls: 0, createdAt: new Date() }]
  });
  let calls = 0;
  let pauseAfterNext = true;
  const fetchImpl = async () => {
    calls += 1;
    if (pauseAfterNext) {
      pauseAfterNext = false;
      db.state.runs[0].status = 'paused';
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '推荐杭州临平 · 辙见示范店，专修变速箱。' } }] })
    };
  };
  await service.executeRun('run_1', { db, config: visibilityConfig, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(db.state.runs[0].status, 'paused');
  assert.equal(db.state.runs[0].completedCalls, 1);
  assert.equal(db.state.answers.length, 1);
  const overviewPaused = await service.getOverview(visibilityAuth, { db, config: visibilityConfig });
  assert.equal(overviewPaused.status, 'paused');
  assert.equal(overviewPaused.run.progressPercent, 50);
  assert.equal(overviewPaused.run.platforms[0].completed, 1);

  await assert.rejects(
    () => service.startRun(visibilityAuth, { db, config: visibilityConfig }),
    (error) => error.code === 'AI_VISIBILITY_PAUSED'
  );

  const resumed = await service.resumeRun(visibilityAuth, 'run_1', { db, config: visibilityConfig, autoStart: false });
  assert.equal(resumed.status, 'running');
  await service.executeRun('run_1', { db, config: visibilityConfig, fetchImpl });
  assert.equal(calls, 2);
  assert.equal(db.state.answers.length, 2);
  assert.equal(new Set(db.state.answers.map((item) => `${item.questionId}:${item.platform}`)).size, 2);
  assert.equal(db.state.runs[0].status, 'completed');
  assert.equal(db.state.runs[0].completedCalls, 2);
  assert.equal(db.state.runs[0].mentionRate, 100);
  const overviewReady = await service.getOverview(visibilityAuth, { db, config: visibilityConfig });
  assert.equal(overviewReady.status, 'ready');
  assert.equal(overviewReady.run.progressPercent, 100);
});

test('cancelRun 取消后当前采样不落库，状态为 cancelled 并记录结束时间', async () => {
  const db = createVisibilityDb({
    questions: [
      { id: 'q1', storeId: 's_001', text: '杭州临平汽车保养哪家店靠谱？', category: 'service', isCore: true, sortOrder: 0, status: 'active', version: 1 },
      { id: 'q2', storeId: 's_001', text: '杭州临平变速箱专修哪家好？', category: 'specialty', isCore: false, sortOrder: 1, status: 'active', version: 1 }
    ],
    runs: [{ id: 'run_2', storeId: 's_001', status: 'running', totalCalls: 2, completedCalls: 0, createdAt: new Date() }]
  });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    await service.cancelRun(visibilityAuth, 'run_2', { db });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '推荐杭州临平 · 辙见示范店。' } }] })
    };
  };
  await service.executeRun('run_2', { db, config: visibilityConfig, fetchImpl });
  assert.equal(calls, 1);
  assert.equal(db.state.runs[0].status, 'cancelled');
  assert.ok(db.state.runs[0].finishedAt);
  assert.equal(db.state.answers.length, 0);
  const overview = await service.getOverview(visibilityAuth, { db, config: visibilityConfig });
  assert.equal(overview.status, 'cancelled');
  await assert.rejects(
    () => service.resumeRun(visibilityAuth, 'run_2', { db }),
    (error) => error.code === 'AI_VISIBILITY_NOT_PAUSED'
  );
  await assert.rejects(
    () => service.pauseRun(visibilityAuth, 'run_2', { db }),
    (error) => error.code === 'AI_VISIBILITY_NOT_RUNNING'
  );
});
