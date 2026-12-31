'use strict';
/*
 * 预发端到端验收：案例 AI 推荐与配件选择记录（第一至第五阶段）
 * 运行位置：预发 release 的 backend 目录（使用其 Prisma Client 和配置）
 * 测试对象：自动化测试专属店、已撤回案例 c_2511ee27-7bbd-413b-8b0b-1ce8623ac99c
 * 流程：准备测试工单事实 -> 真实调用商家 API 触发生成 -> 轮询 -> 校验商家详情/预览 ->
 *       真实调用确认/发布 API -> 校验公开 API、公开门店 API、公开 HTML 与 JSON-LD。
 */
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const config = require('./src/config');

const API = 'https://staging.zhejian.simplewin.cn/m0-api/api/v1';
const WEB = 'https://staging.zhejian.simplewin.cn';
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const CASE_ID = 'c_2511ee27-7bbd-413b-8b0b-1ce8623ac99c';
const ORDER_ID = 'o_e3646eae-0a7a-41bd-ac27-137c767ad844';
const LINE_NAME = '正时链条张紧器更换';
const REPORT_FILE = '/tmp/case-geo-staging-e2e-report.json';

const prisma = new PrismaClient();
const report = {
  startedAt: new Date().toISOString(),
  api: API,
  storeId: STORE_ID,
  caseId: CASE_ID,
  orderId: ORDER_ID,
  checks: [],
  fixtures: {},
  generation: {},
  merchant: {},
  public: {},
  html: {},
  errors: []
};

function check(name, ok, detail) {
  report.checks.push({ name, ok: !!ok, detail: detail === undefined ? '' : detail });
  if (!ok) report.errors.push(`${name}${detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

async function api(pathname, options = {}) {
  const headers = { Accept: 'application/json', ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + pathname, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 1000) }; }
  return { status: res.status, body, data: body && body.data };
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

const SLOT_PATTERNS = [
  { key: 'cost', label: '费用与配件', re: /(多少钱|费用|价格|报价|工时费|配件|原厂|品牌|质保|贵不贵|便宜|划算)/ },
  { key: 'safety', label: '安全与必要性', re: /(还能开|继续开|安全|危险|风险|必须|马上|紧急|不处理|不修|要不要换|需要换|影响行驶|会不会抛锚|能不能开)/ },
  { key: 'aftercare', label: '修后与复发', re: /(修好|怎么判断|复发|还会|再出现|注意|复查|观察|以后|后期|多久|磨合|消失)/ },
  { key: 'cause', label: '故障原因', re: /(为什么|原因|怎么造成|怎么导致|导致|引起|磨损|损坏|老化|堵塞|失效|成对换|坏了|坏掉)/ }
];
function slotOf(item) {
  const question = item.question || '';
  for (const slot of SLOT_PATTERNS) if (slot.re.test(question)) return slot.key;
  const text = `${question} ${item.answer || ''}`;
  for (const slot of SLOT_PATTERNS) if (slot.re.test(text)) return slot.key;
  return 'other';
}
function faqSlots(faq) {
  const covered = new Map();
  for (const item of faq.filter((x) => !x.fixed)) covered.set(slotOf(item), (covered.get(slotOf(item)) || 0) + 1);
  return {
    covered: [...covered.entries()].map(([key, count]) => ({ key, count })),
    missing: SLOT_PATTERNS.map((s) => s.key).filter((key) => !covered.has(key))
  };
}

async function main() {
  const versionBefore = await prisma.publicCase.findFirst({
    where: { id: CASE_ID, storeId: STORE_ID },
    select: { contentVersion: true, status: true, aiStatus: true }
  });
  report.before = versionBefore;

  // 1) 测试数据准备：把撤回案例对应的测试工单补成真实含配件、异常项与竣工说明的事实。
  //    只改测试店测试工单，不碰其他门店。
  const quoteLine = await prisma.quoteLine.findFirst({
    where: { name: LINE_NAME, quote: { orderId: ORDER_ID } }
  });
  if (!quoteLine) throw new Error('测试工单缺少待更新的报价行');
  await prisma.$transaction(async (tx) => {
    await tx.quoteLine.update({
      where: { id: quoteLine.id },
      data: {
        supplyType: 'parts',
        partSource: 'store',
        partBrand: '爱信',
        partModel: 'TC-1001',
        partTier: 'brand',
        partBasis: 'owner_budget',
        warranty: '6 个月或 1 万公里',
        partsFeeCents: 52000,
        laborFeeCents: 28000,
        otherFeeCents: 0
      }
    });
    const insp = await tx.inspectionItem.findFirst({
      where: { orderId: ORDER_ID, name: { contains: '正时链条张紧器状态读取' } }
    });
    if (insp) {
      await tx.inspectionItem.update({
        where: { id: insp.id },
        data: {
          result: 'abnormal',
          state: 'fix',
          note: '拆检发现张紧器磨损松旷，冷车启动时链条张紧力不足产生哒哒异响'
        }
      });
    } else {
      await tx.inspectionItem.create({
        data: {
          id: `i_e2e_${Date.now()}`,
          orderId: ORDER_ID,
          name: '正时链条张紧器状态读取',
          result: 'abnormal',
          state: 'fix',
          note: '拆检发现张紧器磨损松旷，冷车启动时链条张紧力不足产生哒哒异响'
        }
      });
    }
    // 让异响听诊/冷车启动观察与异常项结论一致，避免夹具自身出现「异响观察正常但异响归因张紧器」的矛盾。
    const relatedItems = await tx.inspectionItem.findMany({ where: { orderId: ORDER_ID } });
    for (const related of relatedItems.filter((x) => /发动机异响听诊定位|冷车启动异响观察/.test(x.name || ''))) {
      await tx.inspectionItem.update({
        where: { id: related.id },
        data: {
          result: 'abnormal',
          state: 'fix',
          note: /听诊/.test(related.name) ? '听诊定位异响来自发动机前部正时链条区域' : '冷车启动怠速时听到哒哒异响'
        }
      });
    }
    await tx.repairOrder.update({
      where: { id: ORDER_ID },
      data: {
        qualityStatus: 'passed',
        qualityNote: '复检冷车怠速异响消失，正时数据正常',
        roadTestResult: '路试 5 公里：冷车怠速与加速均无异响',
        roadTestDistanceKm: 5
      }
    });
    await tx.deliveryReport.updateMany({
      where: { orderId: ORDER_ID },
      data: { unprocessed: '' }
    });
    await tx.publicCase.update({
      where: { id: CASE_ID },
      data: { status: 'withdrawn', publishConfirmedAt: null, confirmedContentVersion: null }
    });
  });
  report.fixtures = {
    quoteLine: {
      name: LINE_NAME, supplyType: 'parts', partBrand: '爱信', partModel: 'TC-1001',
      partTier: 'brand', partBasis: 'owner_budget', warranty: '6 个月或 1 万公里',
      partsFeeCents: 52000, laborFeeCents: 28000
    },
    abnormalInspection: '正时链条张紧器状态读取：拆检发现张紧器磨损松旷，冷车启动时链条张紧力不足产生哒哒异响',
    qualityNote: '复检冷车怠速异响消失，正时数据正常',
    roadTestResult: '路试 5 公里：冷车怠速与加速均无异响'
  };

  // 2) 生成测试店老板 JWT，走真实商家接口。
  const employee = await prisma.employee.findFirst({
    where: { storeId: STORE_ID, roles: { contains: 'owner' }, status: 'active' },
    select: { id: true, authEpoch: true }
  });
  if (!employee) throw new Error('测试店缺少老板账号');
  const token = jwt.sign(
    { aud: 'merchant', storeId: STORE_ID, employeeId: employee.id, authEpoch: employee.authEpoch || 0 },
    config.jwtSecret,
    { expiresIn: '1h' }
  );

  // 3) 门店资料：真实保存配件原则与官方主页，校验体检与公开门店页证据。
  const storeBefore = await api('/merchant/store', { token });
  check('商家读取门店资料成功', storeBefore.status === 200 && storeBefore.data, storeBefore.status);
  const storePatch = await api('/merchant/store', {
    method: 'PATCH',
    token,
    body: {
      partsPolicy: ['safety_original', 'offer_tiers', 'warranty_written'],
      officialLinks: ['https://example.com/zhejian-test-store']
    }
  });
  const storePatched = (storePatch.data && storePatch.data.store) || storePatch.data || {};
  const storeBeforeView = (storeBefore.data && storeBefore.data.store) || storeBefore.data || {};
  const storeDetail = await api('/merchant/store', { token });
  const storeDetailData = storeDetail.data || {};
  const storeAfterView = storeDetailData.store || {};
  const readiness = storeDetailData.readiness || storeAfterView.readiness;
  report.store = {
    beforeReadiness: storeBefore.data && storeBefore.data.readiness,
    patchStatus: storePatch.status,
    afterReadiness: readiness,
    partsPolicy: storeAfterView.partsPolicy,
    officialLinks: storeAfterView.officialLinks
  };
  check('门店配件原则与官方主页保存成功', storePatch.status === 200
    && Array.isArray(storeAfterView.partsPolicy)
    && storeAfterView.partsPolicy.includes('warranty_written')
    && Array.isArray(storeAfterView.officialLinks)
    && storeAfterView.officialLinks.length >= 1, { status: storePatch.status, keys: Object.keys(storePatched || {}) });
  check('门店推荐力体检返回 11 项且配件原则/官方主页已就绪',
    readiness && readiness.total === 11
    && readiness.readyCount >= 5
    && readiness.items.some((x) => x.key === 'policy' && x.done === true)
    && readiness.items.some((x) => x.key === 'official' && x.done === true),
    readiness);

  // 4) 真实调用案例 AI 生成接口并轮询到完成。
  const start = await api(`/merchant/cases/${CASE_ID}/ai-generate`, { method: 'POST', token, body: {} });
  check('触发案例 AI 生成成功', start.status === 200 && start.data && start.data.aiStatus, start.body);
  let detail = null;
  let item = null;
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const res = await api(`/merchant/cases/${CASE_ID}`, { token });
    if (res.status !== 200 || !res.data) continue;
    detail = res.data;
    item = detail.item || detail;
    if (item && item.aiStatus !== 'running' && item.aiStatus !== 'pending') break;
  }
  if (!item) throw new Error('轮询案例生成超时');
  report.generation = {
    aiStatus: item.aiStatus,
    aiStep: item.aiStep || '',
    aiError: item.aiError || '',
    aiFallback: item.aiFallback,
    aiGeneratedAt: item.aiGeneratedAt,
    contentVersion: item.contentVersion,
    templateVersion: item.templateVersion,
    title: item.title,
    summary: item.summary,
    faq: item.faq,
    geoQuality: item.geoQuality,
    decisionChain: item.caseFacts && item.caseFacts.decisionChain
  };
  check('AI 生成完成且非保底降级', item.aiStatus === 'ready' && item.aiFallback === false,
    { aiStatus: item.aiStatus, aiFallback: item.aiFallback, aiError: item.aiError });

  const faq = Array.isArray(item.faq) ? item.faq : [];
  const normalFaq = faq.filter((x) => !x.fixed);
  const fixedFaq = faq.filter((x) => x.fixed);
  const slots = faqSlots(faq);
  report.faqAnalysis = { total: faq.length, normalCount: normalFaq.length, fixedCount: fixedFaq.length, slots };
  check('FAQ 4 条问答 + 1 条固定开票', normalFaq.length === 4 && fixedFaq.length === 1, report.faqAnalysis);
  check('FAQ 覆盖四个车主意图槽位', slots.missing.length === 0, slots);
  const forbidden = /(这例|本单|本案例|该工单|本次维修|这次维修|这项维修|这个问题|这种情况|这个故障|本次问题|该问题|上述问题)/;
  const badQuestions = normalFaq.filter((x) => forbidden.test(`${x.question || ''}`));
  const internalAnswers = normalFaq.filter((x) => /(工单显示|依据工单|系统自动|非人工调整|折扣机制|inspectionDiscount|[a-z]+[A-Z][a-zA-Z]*)/.test(`${x.answer || ''}`));
  report.faqStyle = {
    forbiddenQuestions: badQuestions.map((x) => x.question),
    internalAnswers: internalAnswers.map((x) => x.question),
    questions: normalFaq.map((x) => x.question),
    answers: normalFaq.map((x) => x.answer)
  };
  check('FAQ 无模板腔与指代问句', badQuestions.length === 0, report.faqStyle.forbiddenQuestions);
  check('FAQ 无内部字段口吻', internalAnswers.length === 0, report.faqStyle.internalAnswers);
  const factPatterns = [/元/, /个月|万公里|公里/, /正时|链条|张紧器|爱信|TC-1001/, /冷车|怠速|异响/, /路试|复检|质检/];
  const weakAnswers = normalFaq.filter((x) => !factPatterns.some((re) => re.test(`${x.answer || ''}`)));
  report.faqStyle.weakAnswers = weakAnswers.map((x) => x.question);
  check('每条 FAQ 答案都落到本单可核对事实', normalFaq.length === 4 && weakAnswers.length === 0, report.faqStyle.weakAnswers);
  check('标题不是模板占位', typeof item.title === 'string' && item.title.length >= 15 && item.title.length <= 60, item.title);
  check('系统摘要包含城市门店、配件类型与竣工结果',
    /杭州市/.test(item.summary || '') && /同质品牌件/.test(item.summary || '') && /竣工质量检查通过/.test(item.summary || ''),
    item.summary);

  const quoteItem = item.caseFacts && item.caseFacts.quote && item.caseFacts.quote.items
    && item.caseFacts.quote.items.find((x) => x.supplyType === 'parts');
  report.quoteFacts = quoteItem;
  check('公开事实保留配件类型/品牌/选择依据/费用构成',
    quoteItem && quoteItem.partTier === 'brand' && quoteItem.partTierLabel === '同质品牌件'
    && quoteItem.partBrand === '爱信' && quoteItem.partBasis === 'owner_budget' && quoteItem.partBasisLabel === '车主预算'
    && quoteItem.feeSplit && quoteItem.feeSplit.partsFeeCents === 52000 && quoteItem.feeSplit.laborFeeCents === 28000,
    quoteItem);

  const chain = item.caseFacts && item.caseFacts.decisionChain;
  report.decisionChain = chain;
  check('诊断决策链含检查异常、正常项、施工、配件选择依据与验收结果',
    chain && Array.isArray(chain.findings) && chain.findings.some((e) => /张紧器/.test(e.name) && /磨损松旷/.test(e.note || ''))
    && Array.isArray(chain.checkedNormal) && chain.checkedNormal.length >= 1
    && Array.isArray(chain.repairs) && chain.repairs.some((name) => /张紧器/.test(name))
    && Array.isArray(chain.partChoices) && chain.partChoices.some((e) => e.partTierLabel === '同质品牌件' && e.partBasisLabel === '车主预算' && e.partBrand === '爱信')
    && chain.verification && chain.verification.qualityPassed === true
    && /复检冷车怠速异响消失/.test(chain.verification.qualityNote || '')
    && /路试 5 公里/.test(chain.verification.roadTest || ''),
    chain);

  const geo = item.geoQuality || detail.geoQuality;
  report.geoQuality = geo ? {
    score: geo.score, max: geo.max, passed: geo.passed,
    warnings: geo.warnings || [],
    failed: (geo.items || []).filter((x) => !x.ok).map((x) => ({ key: x.key, label: x.label, fix: x.fix }))
  } : null;
  check('案例引用力体检返回满分制评分与待补项', geo && geo.max === 100 && typeof geo.score === 'number', report.geoQuality);
  check('引用力体检识别一致时无检测结论矛盾提醒', geo && Array.isArray(geo.warnings) && geo.warnings.length === 0, report.geoQuality && report.geoQuality.warnings);
  check('引用力体检通过（>=70）', geo && geo.passed === true, report.geoQuality);
  const geoKeys = Object.fromEntries(((geo && geo.items) || []).map((x) => [x.key, x.ok]));
  check('引用力体检配件类型/依据/费用拆分/门店/FAQ/范围/质保项均通过',
    ['partsTier', 'partsBasis', 'increment', 'store', 'faqCount', 'faqBasis', 'scope', 'warranty'].every((key) => geoKeys[key] === true),
    geoKeys);

  // 5) 商家公开预览与确认发布（真实 HTTP）。
  const preview = await api(`/merchant/cases/${CASE_ID}/public-preview`, { token });
  const previewData = preview.data;
  const expectedVersion = previewData && previewData.contentVersion || item.contentVersion;
  report.preview = {
    status: preview.status,
    expectedVersion,
    hasFaq: !!(previewData && previewData.faq && previewData.faq.length),
    hasDecisionChain: !!(previewData && previewData.caseFacts && previewData.caseFacts.decisionChain)
  };
  check('商家公开预览返回完整内容版本', preview.status === 200 && previewData && expectedVersion, report.preview);
  const confirm = await api(`/merchant/cases/${CASE_ID}/confirm`, {
    method: 'POST', token, body: { expectedVersion }
  });
  check('确认公开说明成功', confirm.status === 200, confirm.body);
  const publish = await api(`/merchant/cases/${CASE_ID}/publish`, {
    method: 'POST', token, body: { expectedVersion, confirmed: true }
  });
  report.publish = { status: publish.status, error: publish.status === 200 ? null : publish.body };
  check('发布案例成功', publish.status === 200, publish.body);

  // 6) 公开 API、公开门店 API 与公开 HTML 验收。
  if (publish.status === 200) {
    const pub = await api(`/public/cases/${CASE_ID}?full=1`);
    const pubCase = pub.data;
    report.public = {
      status: pub.status,
      title: pubCase && pubCase.title,
      faq: pubCase && pubCase.faq,
      decisionChain: pubCase && pubCase.caseFacts && pubCase.caseFacts.decisionChain,
      quoteItem: pubCase && pubCase.caseFacts && pubCase.caseFacts.quote && pubCase.caseFacts.quote.items
        && pubCase.caseFacts.quote.items.find((x) => x.supplyType === 'parts'),
      storeCaseCount: pubCase && pubCase.store && pubCase.store.caseCount
    };
    check('公开案例 API 返回 200', pub.status === 200 && pubCase && pubCase.title && pubCase.faq, pub.status);
    check('公开案例投影含 FAQ、诊断决策链与配件选择事实',
      pubCase && Array.isArray(pubCase.faq) && pubCase.faq.length >= 5
      && pubCase.caseFacts && pubCase.caseFacts.decisionChain
      && pubCase.caseFacts.decisionChain.partChoices && pubCase.caseFacts.decisionChain.partChoices.length >= 1
      && pubCase.caseFacts.quote && pubCase.caseFacts.quote.items
      && pubCase.caseFacts.quote.items.some((x) => x.supplyType === 'parts' && x.partTierLabel === '同质品牌件' && x.partBasisLabel === '车主预算'),
      { faq: pubCase && pubCase.faq && pubCase.faq.length, hasChain: !!(pubCase && pubCase.caseFacts && pubCase.caseFacts.decisionChain) });

    const storePub = await api(`/public/stores/${STORE_ID}`);
    const store = storePub.data;
    report.publicStore = {
      status: storePub.status,
      partsPolicy: store && store.partsPolicy,
      officialLinks: store && store.officialLinks,
      partUsage: store && store.partUsage,
      caseCount: store && store.caseCount
    };
    const policyList = (store && store.partsPolicy) || [];
    const policyCount = Array.isArray(policyList) ? policyList.length : 0;
    check('公开门店页含配件选择原则与官方主页',
      storePub.status === 200 && store && policyCount >= 3
      && Array.isArray(store.officialLinks) && store.officialLinks.length >= 1, { status: storePub.status, policyCount, officialLinks: store && store.officialLinks, partsPolicy: store && store.partsPolicy });
    check('公开门店页按公开案例统计配件记录',
      store && store.partUsage && store.partUsage.caseCount >= 1
      && Array.isArray(store.partUsage.counts) && store.partUsage.counts.some((x) => x.key === 'brand' && x.count >= 1),
      store && store.partUsage);

    const htmlRes = await fetch(`${WEB}/cases/${CASE_ID}`, { headers: { Accept: 'text/html' } });
    const html = await htmlRes.text();
    const jsonLdBlocks = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    let jsonLd = [];
    for (const block of jsonLdBlocks) {
      try {
        const parsed = JSON.parse(block);
        jsonLd = jsonLd.concat(Array.isArray(parsed) ? parsed : [parsed]);
      } catch {}
    }
    const flat = JSON.stringify(jsonLd);
    report.html = {
      status: htmlRes.status,
      bytes: html.length,
      hasFaqQuestion: normalFaq.some((x) => html.includes(x.question)),
      hasPartTier: html.includes('同质品牌件'),
      hasPartBasis: html.includes('车主预算'),
      hasPartBrand: html.includes('爱信'),
      hasSameAs: flat.includes('sameAs') && flat.includes('example.com/zhejian-test-store'),
      hasAutoRepair: flat.includes('AutoRepair'),
      hasArticleAboutStore: flat.includes('"about"') && flat.includes('#store'),
      jsonLdTypes: jsonLd.map((x) => x && x['@type'])
    };
    check('公开案例 HTML 返回 200', htmlRes.status === 200 && html.length > 1000, report.html.status);
    check('公开案例 HTML 展示配件类型/选择依据/品牌', report.html.hasPartTier && report.html.hasPartBasis && report.html.hasPartBrand, report.html);
    check('公开案例 HTML 输出门店 sameAs 与关联实体', report.html.hasSameAs && report.html.hasAutoRepair && report.html.hasArticleAboutStore, report.html);
    check('公开案例 HTML 展示至少一条真实 FAQ 问句', report.html.hasFaqQuestion, report.html);
  }

  report.finishedAt = new Date().toISOString();
  report.ok = report.errors.length === 0;
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    ok: report.ok,
    errors: report.errors,
    checks: report.checks.length,
    passed: report.checks.filter((x) => x.ok).length,
    title: report.generation.title,
    faq: report.faqStyle && report.faqStyle.questions,
    slots: report.faqAnalysis && report.faqAnalysis.slots,
    geo: report.geoQuality,
    reportFile: REPORT_FILE
  }, null, 2));
}

main().catch((error) => {
  report.errors.push(error && error.stack || String(error));
  report.ok = false;
  report.finishedAt = new Date().toISOString();
  try { fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2)); } catch {}
  console.error(error && error.stack || error);
  process.exitCode = 1;
}).finally(async () => {
  try { await prisma.$disconnect(); } catch {}
});
