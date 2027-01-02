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
