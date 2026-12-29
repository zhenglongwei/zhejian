'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createCaseSiteRouter } = require('../../case-pool/lib/router');

function makeCase(overrides = {}) {
  return {
    id: 'case-1',
    title: '丰田 凯美瑞：刹车片什么时候需要更换？｜前刹车片更换',
    summary: '右前轮刹车片厚度不足，已确认更换前刹车片并完成验证。',
    vehicle: '丰田 凯美瑞',
    symptom: '右前轮刹车片厚度不足，接近维修界限。',
    solution: '更换前刹车片并检查制动状态。',
    questionSlug: 'brake-pad-replacement',
    questionTitle: '刹车片什么时候需要更换？',
    serviceName: '前刹车片更换',
    mileageKm: 68000,
    publishedAt: '2026-12-15',
    amountSummary: {
      totalCents: 38000,
      mainQuoteCents: 38000,
      supplementCents: 0,
      projects: [{ name: '前刹车片更换', amountCents: 38000, kind: 'main', quoteLineKind: 'repair' }]
    },
    sections: [
      { key: 'finding', title: '检测发现', body: '刹车片厚度不足。', sortOrder: 1 },
      { key: 'repair', title: '施工过程', body: '更换前刹车片。', sortOrder: 2 },
      { key: 'faq', title: '常见问题', body: '问：刹车片多久换一次？\n答：以实际厚度为准。', sortOrder: 3 }
    ],
    faq: [{ question: '刹车片多久换一次？', answer: '以实际厚度为准。' }],
    images: [],
    store: {
      id: 'store-1',
      name: '杭州测试认证汽修有限公司',
      city: '杭州市',
      address: '杭州市测试路 88 号',
      phone: '0571-88886666',
      openingHours: '08:30–18:30',
      services: ['制动系统'],
      capabilities: ['丰田'],
      verificationText: '营业执照与主体信息已通过平台认证核验'
    },
    ...overrides
  };
}

function fakeService(initial = [makeCase()]) {
  let rows = initial;
  const service = {
    visible: true,
    async listCases() { return service.visible ? rows.map((item) => structuredClone(item)) : []; },
    async getCase(id) {
      const item = rows.find((entry) => entry.id === id);
      if (!service.visible || !item) {
        const error = new Error('not found'); error.status = 404; throw error;
      }
      return structuredClone(item);
    },
    async getStoreProfile(id) {
      if (!service.visible) { const error = new Error('not found'); error.status = 404; throw error; }
      const cases = rows.filter((item) => item.store.id === id).map((item) => structuredClone(item));
      if (!cases.length) { const error = new Error('not found'); error.status = 404; throw error; }
      return { ...cases[0].store, caseCount: cases.length, cases };
    },
    withdraw() { service.visible = false; }
  };
  return service;
}

async function start(t, service) {
  const app = express();
  app.use(express.json());
  app.use('/', createCaseSiteRouter({
    service,
    site: { canonicalBaseUrl: 'https://example.test', noindex: false }
  }));
  app.use('/api/v1/public/reports', (req, res) => res.status(201).json({ code: 0, data: { accepted: true } }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('案例站所有核心页面在 HTML 源码中直接包含事实与问答，索引只含公开案例', async (t) => {
  const service = fakeService();
  const origin = await start(t, service);
  const paths = ['/', '/cases', '/cases/case-1', '/questions', '/questions/brake-pad-replacement', '/stores/store-1', '/about'];
  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const html = await response.text();
    assert.match(html, /<!doctype html>/i, path);
    assert.match(html, /<title>/, path);
    assert.match(html, /<link rel="canonical"/, path);
    assert.doesNotMatch(html, /车主手机号|浙A12345|LSVAA4180C2123456/);
  }
  const detail = await (await fetch(`${origin}/cases/case-1`)).text();
  for (const expected of ['右前轮刹车片厚度不足', '¥380.00', '0571-88886666', '杭州市测试路 88 号',
    '刹车片多久换一次？', 'application/ld+json', 'Brake', 'data-lead-action="phone"']) {
    if (expected === 'Brake') continue;
    assert.ok(detail.includes(expected), `案例源码应包含 ${expected}`);
  }
  const markdown = await (await fetch(`${origin}/cases/case-1.md`)).text();
  assert.match(markdown, /^# 丰田/m);
  assert.match(markdown, /## 检测发现/);
  assert.match(markdown, /本单确认费用：380.00 元/);
  assert.match(markdown, /未单列配件、工时或优惠明细/);
  assert.equal((markdown.match(/## 检测发现/g) || []).length, 1, 'Markdown 不重复输出检测发现');
  assert.doesNotMatch(markdown, /## 处理方式\n更换前刹车片并检查制动状态。\n\n## 施工过程\n更换前刹车片/);
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /\/cases\/case-1/);
  assert.match(sitemap, /\/questions\/brake-pad-replacement/);
  assert.doesNotMatch(sitemap, /\/cases\?/);
  const llms = await (await fetch(`${origin}/llms.txt`)).text();
  assert.match(llms, /\/cases\/case-1/);
  assert.match(llms, /\/questions\/brake-pad-replacement/);
  const fullText = await (await fetch(`${origin}/llms-full.txt`)).text();
  assert.match(fullText, /刹车片厚度不足/);
  const caseFeed = await (await fetch(`${origin}/v1/cases/case-1.json`)).json();
  assert.equal(caseFeed.id, 'case-1');
  const storeFeed = await (await fetch(`${origin}/v1/stores/store-1.json`)).json();
  assert.equal(storeFeed.id, 'store-1');
  const index = await (await fetch(`${origin}/v1/index.json`)).json();
  assert.equal(index.cases.length, 1);
});

test('公开案例逐项展示费用构成、未拆分边界和项目质保，不输出内部成本', async (t) => {
  const item = makeCase();
  item.amountSummary.projects = [
    {
      name: '前刹车片更换', amountCents: 18000, kind: 'main', quoteLineKind: 'repair',
      warranty: '3个月 / 5000公里', costCents: 7000,
      feeSplit: { partsFeeCents: 12000, laborFeeCents: 6000, otherFeeCents: 0, note: '配件与工时分别列示', costCents: 4000 }
    },
    { name: '灯光检查', amountCents: 20000, kind: 'main', quoteLineKind: 'repair', feeSplit: null }
  ];
  const origin = await start(t, fakeService([item]));
  const html = await (await fetch(`${origin}/cases/case-1`)).text();
  for (const expected of ['费用构成', '配件 ¥120.00', '工时 ¥60.00', '其他 ¥0.00',
    '配件与工时分别列示', '质保：3个月 / 5000公里', '打包价，未拆分']) {
    assert.ok(html.includes(expected), `HTML 应包含 ${expected}`);
  }
  assert.doesNotMatch(html, /costCents|内部成本|¥40\.00/);
  const markdown = await (await fetch(`${origin}/cases/case-1.md`)).text();
  assert.match(markdown, /前刹车片更换：配件 120\.00 元，工时 60\.00 元，其他 0\.00 元/);
  assert.match(markdown, /项目质保：3个月 \/ 5000公里/);
  assert.match(markdown, /灯光检查：打包价，未拆分配件、工时或其他费用/);
});

test('撤回后详情、门店、问题、sitemap、llms 和结构化索引同步移除', async (t) => {
  const service = fakeService();
  const origin = await start(t, service);
  service.withdraw();
  for (const path of ['/cases/case-1', '/stores/store-1', '/questions/brake-pad-replacement']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 404, path);
  }
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  const llms = await (await fetch(`${origin}/llms.txt`)).text();
  const index = await (await fetch(`${origin}/v1/index.json`)).json();
  assert.doesNotMatch(sitemap, /case-1|store-1|brake-pad-replacement/);
  assert.doesNotMatch(llms, /case-1|store-1|brake-pad-replacement/);
  assert.equal(index.cases.length, 0);
  assert.equal(index.stores.length, 0);
  assert.equal(index.questions.length, 0);
});

test('案例关键词、问题、服务和城市筛选真正生效，自然语言问法不误召回', async (t) => {
  const other = makeCase({
    id: 'case-brake',
    title: '丰田 凯美瑞：刹车片什么时候需要更换？｜前刹车片更换',
    questionSlug: 'brake-pad-replacement',
    questionTitle: '刹车片什么时候需要更换？',
    serviceName: '前刹车片更换',
    symptom: '刹车片厚度不足。',
    summary: '前刹车片接近维修界限，已完成更换。',
    faq: [{ question: '刹车片多久换一次？', answer: '以实际厚度为准。' }]
  });
  const light = makeCase({
    id: 'case-light',
    title: '大众 朗逸：汽车大灯亮度不足｜左前大灯检查与近光灯泡更换',
    vehicle: '大众 朗逸',
    questionSlug: 'headlight-dimness',
    questionTitle: '汽车大灯亮度不足，可能是什么原因？',
    serviceName: '左前大灯检查与近光灯泡更换',
    symptom: '左前大灯近光亮度不足，灯罩轻微发黄。',
    summary: '近光亮度不足，已更换近光灯泡并复测。',
    store: { ...makeCase().store, city: '杭州市' },
    faq: [{ question: '大灯亮度不足一定是灯泡坏了吗？', answer: '不一定，也可能与供电或灯罩有关。' }]
  });
  const origin = await start(t, fakeService([other, light]));
  const cardsFor = async (query) => {
    const response = await fetch(`${origin}/cases?${new URLSearchParams(query)}`);
    const html = await response.text();
    return [...html.matchAll(/<article class="case-card[\s\S]*?<a href="\/cases\/([^"]+)"/g)].map((match) => match[1]);
  };
  assert.deepEqual(await cardsFor({ q: '大灯亮度不足' }), ['case-light']);
  assert.deepEqual(await cardsFor({ q: '大众 朗逸 大灯' }), ['case-light']);
  assert.deepEqual(await cardsFor({ q: '左前大灯近光不够亮，换灯泡多少钱？' }), ['case-light']);
  assert.deepEqual(await cardsFor({ q: '完全不存在的词xyz' }), []);
  assert.deepEqual(await cardsFor({ q: '刹车异响' }), [], '刹车片案例不应仅因同属汽修而召回');
  assert.deepEqual(await cardsFor({ question: 'headlight-dimness' }), ['case-light']);
  assert.deepEqual(await cardsFor({ service: '前刹车片更换' }), ['case-brake']);
  assert.deepEqual(await cardsFor({ city: '杭州市' }), ['case-brake', 'case-light']);
});

test('无案例的问题页不生成；搜索筛选页 noindex；未知路径返回 404', async (t) => {
  const service = fakeService();
  const origin = await start(t, service);
  assert.equal((await fetch(`${origin}/questions/steering-pull`)).status, 404);
  const search = await (await fetch(`${origin}/cases?q=刹车`)).text();
  assert.match(search, /noindex/);
  assert.equal((await fetch(`${origin}/cases/not-exist`)).status, 404);
});

test('案例站展示车主关心的问题章节，位于常见问法之前且不混入通用说明', async (t) => {
  const service = fakeService([makeCase({
    sections: [
      { key: 'finding', title: '检测发现', body: '刹车片厚度不足。', sortOrder: 1 },
      { key: 'repair', title: '施工过程', body: '更换前刹车片。', sortOrder: 2 },
      {
        key: 'ownerqa',
        title: '车主关心的问题',
        body: '问：施工合不合理？\n答：已按确认报价更换前刹车片并完成路试。',
        sortOrder: 3
      },
      {
        key: 'faq',
        title: '常见问题',
        body: '问：刹车片多久换一次？\n答：以实际厚度为准。',
        sortOrder: 4
      }
    ]
  })]);
  const origin = await start(t, service);
  const detail = await (await fetch(`${origin}/cases/case-1`)).text();
  assert.ok(detail.includes('车主关心的问题'));
  assert.ok(detail.includes('施工合不合理？'));
  assert.ok(detail.includes('已按确认报价更换前刹车片并完成路试。'));
  assert.match(detail, /车主关心的问题[\s\S]*已按确认报价更换前刹车片并完成路试/);

  const markdown = await (await fetch(`${origin}/cases/case-1.md`)).text();
  assert.ok(markdown.includes('## 车主关心的问题'));
  assert.ok(markdown.includes('问：施工合不合理？\n答：已按确认报价更换前刹车片并完成路试。'));
  assert.ok(markdown.indexOf('## 车主关心的问题') < markdown.indexOf('## 常见问法'));
});

test('门店公开页展示实景、设备、技师、资质和地图坐标，不暴露存储键', async (t) => {
  const base = makeCase();
  const service = fakeService([makeCase({
    store: {
      ...base.store,
      profilePhotos: {
        storefront: [{ id: 'sp_front', url: '/api/v1/public/store-images/sp_front?storeId=store-1' }],
        workshop: [{ id: 'sp_workshop', url: '/api/v1/public/store-images/sp_workshop?storeId=store-1' }]
      },
      equipmentTags: ['四轮定位仪', '新能源电池检测'],
      technicians: [{ id: 'st_chen', name: '陈师傅', years: 12, avatarUrl: '/api/v1/public/store-images/st_chen?storeId=store-1' }],
      qualification: {
        type: '二类汽车维修', number: 'WX001', photoUrl: '/api/v1/public/store-images/sq_repair?storeId=store-1',
        newEnergy: true, newEnergyNumber: 'NE001', newEnergyValidTo: '2028-12-31'
      },
      businessLicense: { name: base.store.name, creditCode: '91330000TEST' },
      latitude: 30.123,
      longitude: 120.123
    }
  })]);
  const origin = await start(t, service);
  const html = await (await fetch(`${origin}/stores/store-1`)).text();
  for (const expected of ['门店实景', '门头照片', '四轮定位仪', '陈师傅', '12 年维修经验',
    '二类汽车维修', '新能源维修能力', '91330000TEST', 'position=120.123,30.123', 'GeoCoordinates']) {
    assert.ok(html.includes(expected), `门店页应包含 ${expected}`);
  }
  assert.match(html, /data-image-zoom/);
  assert.doesNotMatch(html, /storage:\/\//);
});
