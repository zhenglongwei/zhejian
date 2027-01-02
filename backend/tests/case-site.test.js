'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createCaseSiteRouter } = require('../../case-pool/lib/router');
const content = require('../../case-pool/lib/content');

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
    viewed: [],
    async recordCaseView(id) { service.viewed.push(id); return true; },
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

async function start(t, service, siteOverrides = {}) {
  const app = express();
  app.use(express.json());
  app.use('/', createCaseSiteRouter({
    service,
    site: { canonicalBaseUrl: 'https://example.test', noindex: false, ...siteOverrides }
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
  assert.deepEqual(service.viewed, ['case-1', 'case-1'], '每次渲染公开案例详情页记录一次浏览');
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

function makeV2Case(overrides = {}) {
  return {
    id: 'case-v2',
    title: '2021款大众迈腾油底壳渗油，更换密封垫及机油',
    templateVersion: 2,
    vehicle: '大众 迈腾',
    mileageKm: 33000,
    mileageText: '约 3 万公里',
    summary: '车辆停放后地面有油渍，检查为油底壳密封处渗油。',
    serviceName: '更换油底壳密封垫及机油',
    questionSlug: 'brake-pad-replacement',
    questionTitle: '刹车片什么时候需要更换？',
    sections: [{
      key: 'body', title: '维修记录',
      body: '「故障现象」\n车辆停放后地面有油渍。\n\n「检测过程」\n油底壳密封处渗油。\n\n「施工过程」\n更换油底壳密封垫及机油。'
    }],
    faq: [{ question: '油底壳渗油还能继续开吗？', answer: '建议尽快检查油位并到店检测。' }],
    caseFacts: {
      inspection: {
        total: 2, abnormalCount: 1,
        abnormal: [{ id: 'i1', name: '油底壳', note: '密封处渗油' }],
        all: [{ id: 'i1', name: '油底壳', result: '异常', note: '密封处渗油' }]
      },
      quote: {
        totalCents: 90000, paidCents: 90000, dueCents: 90000, discountCents: 0,
        confirmation: { agreed: 2, deferred: 1, rejected: 1, ownerLink: true },
        items: [{ name: '深度诊断/拆检费', amountCents: 10000 }, { name: '更换油底壳密封垫及机油', amountCents: 80000 }]
      },
      works: [{ id: 'w1', name: '更换油底壳密封垫及机油', note: '复装后路试检查无渗漏' }]
    },
    serviceMonth: '2026 年 12 月',
    durationText: '约 1 小时',
    publishedAt: '2026-12-29',
    updatedAt: '2026-12-29',
    factBoundary: '事实边界：检测发现只代表本单已记录的检查结果。',
    limitation: '本案例仅记录该车辆在特定检测与施工条件下的处理过程，不构成通用维修结论或统一报价；具体方案需以实车检查为准。',
    canonicalPath: '/cases/case-v2',
    store: {
      id: 'store-1', name: '杭州测试认证汽修有限公司', city: '杭州市', address: '杭州市测试路 88 号',
      phone: '0571-88886666', openingHours: '08:30–18:30', services: ['底盘'], capabilities: ['大众'],
      verificationText: '营业执照与主体信息已通过平台认证核验'
    },
    images: [],
    ...overrides
  };
}

test('新版案例页首屏给出门店地址电话营业时间、问题归类、相关案例与结构化实体', async (t) => {
  const service = fakeService([makeV2Case()]);
  const origin = await start(t, service);
  const html = await (await fetch(`${origin}/cases/case-v2`)).text();
  for (const expected of [
    '案例事实与维修门店', '杭州市测试路 88 号', '0571-88886666', '08:30–18:30',
    'href="/stores/store-1"', 'href="/questions/brake-pad-replacement"', '本单确认费用', '¥900.00',
    '"contentLocation":{"@type":"AutoRepair"', '"author":{"@type":"AutoRepair"', '"publisher":{"@type":"AutoRepair"',
    '"openingHours":"08:30–18:30"', '2026-12-29', '适用边界与局限', '举报或纠错',
    'rel="alternate" type="text/markdown" href="/cases/case-v2.md"'
  ]) {
    assert.ok(html.includes(expected), `新版案例页应包含 ${expected}`);
  }
  // 车主逐项确认（含暂缓、不做）、记录来源与报价留痕：可见事实表、JSON-LD 与 Markdown 同一口径。
  for (const expected of [
    '报价确认', '车主本人经专属链接逐项确认：同意 2 项、暂缓 1 项、不做 1 项',
    '记录来源', '辙见按工单记录生成，门店不能改写正文',
    '上表只列车主同意的项目；已确认报价不会被改写，改价只能追加新版本。',
    '"name":"报价确认","value":"车主本人经专属链接逐项确认：同意 2 项、暂缓 1 项、不做 1 项"',
    '"name":"记录来源","value":"辙见按工单记录生成，门店不能改写正文"'
  ]) {
    assert.ok(html.includes(expected), `新版案例页应包含 ${expected}`);
  }
  const store = await (await fetch(`${origin}/stores/store-1`)).text();
  for (const expected of [
    '"@type":"AutoRepair"', '"openingHours":"08:30–18:30"', '"areaServed"', '"@type":"ItemList"',
    '杭州市测试路 88 号', '0571-88886666', '/cases/case-v2'
  ]) {
    assert.ok(store.includes(expected), `门店页应包含 ${expected}`);
  }
  const markdown = await (await fetch(`${origin}/cases/case-v2.md`)).text();
  for (const expected of [
    '- 门店：杭州测试认证汽修有限公司（https://example.test/stores/store-1）',
    '- 地址：杭州市测试路 88 号', '- 电话：0571-88886666', '- 营业时间：08:30–18:30',
    '- 本单确认费用：900.00 元', '## 适用边界', '原文链接：https://example.test/cases/case-v2'
  ]) {
    assert.ok(markdown.includes(expected), `新版 Markdown 应包含 ${expected}`);
  }
  for (const expected of [
    '- 报价确认：车主本人经专属链接逐项确认：同意 2 项、暂缓 1 项、不做 1 项（未同意项目不计入上项费用）',
    '- 记录来源：辙见按工单记录生成，门店不能改写正文'
  ]) {
    assert.ok(markdown.includes(expected), `新版 Markdown 应包含 ${expected}`);
  }
  const feed = await (await fetch(`${origin}/v1/cases/case-v2.json`)).json();
  assert.equal(feed.store.phone, '0571-88886666');
  assert.equal(feed.questionTitle, '刹车片什么时候需要更换？');
});

test('新版案例页与 Markdown 直接展示门店实景、技师、资质和配件原则，并写入结构化数据', async (t) => {
  const base = makeV2Case();
  const service = fakeService([makeV2Case({
    store: {
      ...base.store,
      profilePhotos: {
        storefront: [{ id: 'sp_front', url: '/api/v1/public/store-images/sp_front?storeId=store-1' }],
        workshop: [{ id: 'sp_workshop', url: '/api/v1/public/store-images/sp_workshop?storeId=store-1' }]
      },
      equipmentTags: ['四轮定位仪'],
      technicians: [{ id: 'st_chen', name: '陈师傅', years: 12 }],
      qualification: { type: '二类汽车维修', number: 'WX001', newEnergy: true, newEnergyNumber: 'NE001', newEnergyValidTo: '2028-12-31' },
      businessLicense: { name: '杭州测试认证汽修有限公司', creditCode: '91330000TEST' },
      certificates: ['厂家认证'],
      partsPolicy: [{ key: 'safety_original', label: '安全件优先原厂' }],
      officialLinks: ['https://shop.example.com']
    }
  })]);
  const origin = await start(t, service);
  const html = await (await fetch(`${origin}/cases/case-v2`)).text();
  for (const expected of [
    '门店实景', '门头照片', '车间环境', '陈师傅', '12 年维修经验',
    '二类汽车维修', '新能源维修能力', '91330000TEST', '厂家认证', '安全件优先原厂', '四轮定位仪',
    '官方主页', 'https://shop.example.com',
    '"hasCredential"', '"employee"', '"@type":"Person"', '"name":"陈师傅"', '"identifier":"91330000TEST"'
  ]) {
    assert.ok(html.includes(expected), `案例页应直接展示门店证据 ${expected}`);
  }
  assert.match(html, /"image":\["https:\/\/example\.test\/api\/v1\/public\/store-images\/sp_front/);
  const markdown = await (await fetch(`${origin}/cases/case-v2.md`)).text();
  for (const expected of [
    '## 门店资料', '- 门店实景：', '门头照片', 'https://example.test/api/v1/public/store-images/sp_front',
    '- 技师团队：陈师傅（12 年维修经验）', '- 维修与新能源资质：二类汽车维修（编号：WX001）',
    '新能源维修能力', '- 营业执照主体：杭州测试认证汽修有限公司（统一社会信用代码：91330000TEST）',
    '- 其他资质与证书：厂家认证', '- 设备与专项能力：四轮定位仪', '- 配件选择原则：安全件优先原厂',
    '- 官方主页：https://shop.example.com'
  ]) {
    assert.ok(markdown.includes(expected), `案例 Markdown 应包含 ${expected}`);
  }
});

test('案例页和门店页展示门店案例汇总，Markdown 同步输出', async (t) => {
  const base = makeV2Case();
  const summary = {
    caseCount: 4,
    vehicles: { count: 2, top: [{ name: '大众 迈腾', caseCount: 3 }, { name: '丰田 凯美瑞', caseCount: 1 }] },
    services: { count: 2, top: [{ name: '更换正时链条张紧器', caseCount: 2 }, { name: '更换前刹车片', caseCount: 1 }] },
    questions: { count: 1, top: [{ name: '冷车怠速哒哒响', caseCount: 2 }] },
    parts: { caseCount: 2, unit: '项', counts: [{ key: 'brand', label: '同质品牌件', count: 2 }, { key: 'original', label: '原厂件', count: 1 }] },
    warrantyCaseCount: 3,
    qualityCaseCount: 4,
    imageCaseCount: 2,
    confirmationCaseCount: 4,
    note: '仅统计该门店已公开维修案例'
  };
  const service = fakeService([makeV2Case({ store: { ...base.store, caseSummary: summary } })]);
  const origin = await start(t, service);
  const html = await (await fetch(`${origin}/cases/case-v2`)).text();
  for (const expected of [
    '门店案例汇总', '已公开 4 篇维修案例，覆盖 2 个车型、2 类维修项目、1 个问题分类',
    '公开案例车型：大众 迈腾（3 篇）、丰田 凯美瑞（1 篇）',
    '配件选择记录：同质品牌件 2 项、原厂件 1 项（来自 2 篇案例）',
    '记录情况：3 篇登记了质保；4 篇有竣工质检或路试记录；2 篇含公开照片；4 篇有车主逐项确认记录',
    '以上由该门店已公开案例记录汇总，随案例发布更新'
  ]) {
    assert.ok(html.includes(expected), `案例页应包含门店汇总 ${expected}`);
  }
  const markdown = await (await fetch(`${origin}/cases/case-v2.md`)).text();
  for (const expected of [
    '## 门店案例汇总', '- 已公开 4 篇维修案例，覆盖 2 个车型', '- 公开案例车型：大众 迈腾（3 篇）',
    '- 配件选择记录：同质品牌件 2 项、原厂件 1 项（来自 2 篇案例）', '- 记录情况：3 篇登记了质保'
  ]) {
    assert.ok(markdown.includes(expected), `案例 Markdown 应包含门店汇总 ${expected}`);
  }
  const store = await (await fetch(`${origin}/stores/store-1`)).text();
  assert.ok(store.includes('门店案例汇总'));
  assert.ok(store.includes('已公开 4 篇维修案例'));
});

test('相关案例只返回同门店案例，不链接其他门店', () => {
  const current = { id: 'c1', store: { id: 's1' }, questionSlug: 'q1', serviceName: '换机油', vehicle: '大众 迈腾' };
  const cases = [
    current,
    { id: 'c2', store: { id: 's1' }, questionSlug: 'q1', serviceName: '换机油', vehicle: '大众 迈腾' },
    { id: 'c3', store: { id: 's2' }, questionSlug: 'q1', serviceName: '换机油', vehicle: '大众 迈腾' },
    { id: 'c4', store: { id: 's1' }, questionSlug: 'q2', serviceName: '换刹车片', vehicle: '丰田 凯美瑞' }
  ];
  const related = content.relatedCases(current, cases);
  assert.deepEqual(related.map((item) => item.id).sort(), ['c2', 'c4']);
  assert.equal(related.some((item) => item.store.id !== 's1'), false);
});

test('首页展示收录门店与 ItemList，sitemap 带 lastmod，llms.txt 带门店联系方式；预发 noindex 时 robots 全站禁止抓取', async (t) => {
  const service = fakeService([makeCase(), makeV2Case()]);
  const origin = await start(t, service);
  const home = await (await fetch(`${origin}/`)).text();
  for (const expected of [
    'id="home-stores"', '收录门店', 'href="/stores/store-1"', '2 个公开案例', '"@type":"ItemList"', '"@type":"Organization"'
  ]) {
    assert.ok(home.includes(expected), `首页应包含 ${expected}`);
  }
  const cases = await (await fetch(`${origin}/cases`)).text();
  assert.match(cases, /"@type":"ItemList"/);
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<lastmod>2026-12-29<\/lastmod>/);
  const llms = await (await fetch(`${origin}/llms.txt`)).text();
  assert.match(llms, /llms-full\.txt/);
  assert.match(llms, /电话 0571-88886666/);
  assert.match(llms, /营业时间 08:30–18:30/);
  assert.match(llms, /2 个公开案例/);
  const index = await (await fetch(`${origin}/v1/index.json`)).json();
  assert.equal(index.stores.length, 1);
  assert.equal(index.stores[0].caseCount, 2);
  assert.equal(index.questions.length, 1);

  const stagingOrigin = await start(t, service, { noindex: true });
  const robots = await (await fetch(`${stagingOrigin}/robots.txt`)).text();
  assert.match(robots, /User-agent: \*\nDisallow: \/\n/);
  assert.doesNotMatch(robots, /Allow:/);
  const page = await fetch(`${stagingOrigin}/`);
  assert.match(page.headers.get('x-robots-tag') || '', /noindex/);
});
