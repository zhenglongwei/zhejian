'use strict';

const path = require('path');
const { createRequire } = require('module');
const backendRequire = createRequire(path.resolve(__dirname, '../../backend/package.json'));
const express = backendRequire('express');
const publicCases = require('../../backend/src/services/public-case-service');
const { questionForSlug } = require('../../backend/src/domain/case-taxonomy');
const render = require('./render');
const content = require('./content');

const STATIC_ROOT = path.resolve(__dirname, '..');
const ALLOW_INDEX = process.env.CASE_SITE_ALLOW_INDEX === '1'
  || (process.env.NODE_ENV === 'production' && process.env.CASE_SITE_ALLOW_INDEX !== '0'
    && process.env.CASE_SITE_ENV !== 'staging' && process.env.PUBLIC_BASE_URL?.includes('staging.') !== true);
const DEFAULT_SITE = {
  name: '辙见案例库',
  description: '来自真实维修记录的汽车故障判断、检测、报价构成与施工验证案例。',
  canonicalBaseUrl: process.env.CASE_SITE_CANONICAL_URL
    || (ALLOW_INDEX ? 'https://zhejian.simplewin.cn' : 'https://staging.zhejian.simplewin.cn'),
  publicApiBase: `${String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/api/v1/public`,
  reportEmail: process.env.CASE_REPORT_EMAIL || '',
  reportPath: '/about#report',
  noindex: !ALLOW_INDEX
};

function siteOf() {
  return { ...DEFAULT_SITE };
}

function asyncRoute(handler) {
  return function wrapped(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function noStore(res) {
  res.set({
    'Cache-Control': 'no-store, max-age=0',
    'CDN-Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(!ALLOW_INDEX ? { 'X-Robots-Tag': 'noindex, nofollow, noarchive' } : {})
  });
}

function notFound(req, res) {
  noStore(res);
  res.status(404).type('html').send(render.renderNotFound({
    site: siteOf(), path: req.path, status: 404
  }));
}

function createCaseSiteRouter(options = {}) {
  const service = options.service || publicCases;
  const router = express.Router();
  const site = { ...siteOf(), ...(options.site || {}) };

  async function loadCases() {
    const items = await service.listCases({}, { fullContent: true });
    return content.buildSiteData(items);
  }

  router.use('/assets', express.static(path.join(STATIC_ROOT, 'assets'), {
    fallthrough: true,
    maxAge: process.env.NODE_ENV === 'production' ? '7d' : 0,
    setHeaders(res) {
      res.set('X-Content-Type-Options', 'nosniff');
    }
  }));

  router.get('/', asyncRoute(async (req, res) => {
    noStore(res);
    const data = await loadCases();
    const questions = content.questionsWithCases(data.cases);
    res.type('html').send(render.renderHome({
      site,
      stats: { caseCount: data.cases.length, storeCount: data.stores.length, questionCount: questions.length },
      questions,
      cases: data.cases.slice(0, 12),
      stores: data.stores,
      path: '/'
    }));
  }));

  router.get('/cases', asyncRoute(async (req, res) => {
    noStore(res);
    const data = await loadCases();
    const filtered = content.filterCases(data.cases, req.query);
    const isSearch = Object.keys(req.query || {}).some((key) => ['q', 'question', 'service', 'city'].includes(key));
    res.type('html').send(render.renderCases({
      site,
      items: filtered,
      filters: { ...req.query, options: content.filterOptions(data.cases) },
      noindex: isSearch || site.noindex === true,
      siteNoindex: site.noindex === true,
      path: '/cases'
    }));
  }));

  router.get('/cases/:id.md', asyncRoute(async (req, res, next) => {
    try {
      noStore(res);
      const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
      const item = content.normalizeCase(await service.getCase(req.params.id, {}, { fullContent: true }));
      res.type('text/markdown; charset=utf-8').send(content.caseMarkdown(item, { baseUrl: base }));
    } catch (error) {
      if (error.status === 404) return notFound(req, res);
      next(error);
    }
  }));

  router.get('/cases/:id', asyncRoute(async (req, res, next) => {
    try {
      noStore(res);
      const item = content.normalizeCase(await service.getCase(req.params.id, {}, { fullContent: true }));
      if (typeof service.recordCaseView === 'function') {
        try { await service.recordCaseView(item.id); } catch (error) { /* 浏览计数失败不阻塞页面 */ }
      }
      const data = await loadCases();
      res.type('html').send(render.renderCase({
        site,
        item,
        relatedCases: content.relatedCases(item, data.cases),
        path: `/cases/${encodeURIComponent(item.id)}`
      }));
    } catch (error) {
      if (error.status === 404) return notFound(req, res);
      next(error);
    }
  }));

  router.get('/questions', asyncRoute(async (req, res) => {
    noStore(res);
    const data = await loadCases();
    res.type('html').send(render.renderQuestions({
      site, questions: content.questionsWithCases(data.cases), path: '/questions'
    }));
  }));

  router.get('/questions/:slug', asyncRoute(async (req, res) => {
    noStore(res);
    const data = await loadCases();
    const question = content.questionDetail(req.params.slug, data.cases);
    if (!question) return notFound(req, res);
    res.type('html').send(render.renderQuestion({ site, question, path: `/questions/${question.slug}` }));
  }));

  router.get('/stores/:id', asyncRoute(async (req, res) => {
    try {
      noStore(res);
      const store = await service.getStoreProfile(req.params.id);
      store.cases = store.cases.map(content.normalizeCase);
      res.type('html').send(render.renderStore({
        site,
        store,
        cases: store.cases,
        path: `/stores/${encodeURIComponent(store.id)}`
      }));
    } catch (error) {
      if (error.status === 404) return notFound(req, res);
      throw error;
    }
  }));

  router.get('/about', (req, res) => {
    noStore(res);
    res.type('html').send(render.renderAbout({ site, path: '/about', reported: req.query.reported === '1' }));
  });

  const dayOf = (value) => {
    const raw = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : '';
  };
  const latestDay = (items) => items.map((item) => dayOf(item && (item.updatedAt || item.publishedAt))).filter(Boolean).sort().pop() || '';

  router.get('/sitemap.xml', asyncRoute(async (req, res) => {
    noStore(res);
    const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
    const data = await loadCases();
    const questions = content.questionsWithCases(data.cases);
    const entries = [
      { loc: '/', lastmod: latestDay(data.cases) },
      { loc: '/cases', lastmod: latestDay(data.cases) },
      { loc: '/questions', lastmod: latestDay(questions.flatMap((question) => question.cases)) },
      { loc: '/about' },
      ...data.cases.map((item) => ({
        loc: `/cases/${encodeURIComponent(item.id)}`,
        lastmod: dayOf(item.updatedAt || item.publishedAt)
      })),
      ...data.stores.map((store) => ({
        loc: `/stores/${encodeURIComponent(store.id)}`,
        lastmod: dayOf(store.latestPublishedAt)
      })),
      ...questions.map((question) => ({
        loc: `/questions/${question.slug}`,
        lastmod: latestDay(question.cases)
      }))
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.map((entry) => `\n  <url><loc>${render.escapeHtml(base + entry.loc)}</loc>${entry.lastmod ? `<lastmod>${entry.lastmod}</lastmod>` : ''}</url>`).join('')}\n</urlset>\n`;
    res.type('application/xml; charset=utf-8').send(xml);
  }));

  router.get('/robots.txt', (req, res) => {
    noStore(res);
    const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
    const allowIndex = site.noindex !== true && process.env.CASE_SITE_ALLOW_INDEX !== '0';
    const body = !allowIndex
      ? 'User-agent: *\nDisallow: /\n'
      : `User-agent: *\nAllow: /cases/\nAllow: /questions/\nAllow: /stores/\nAllow: /about\nAllow: /llms.txt\nAllow: /llms-full.txt\nDisallow: /api/\nDisallow: /admin/\nDisallow: /cases?\n\nSitemap: ${base}/sitemap.xml\n`;
    res.type('text/plain; charset=utf-8').send(body);
  });

  router.get('/llms.txt', asyncRoute(async (req, res) => {
    noStore(res);
    const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
    const data = await loadCases();
    const questions = content.questionsWithCases(data.cases);
    const lines = [
      '# 辙见案例库', '',
      '> 来自真实维修记录的故障判断、检测依据、已确认报价构成、施工与验证案例。个案不构成通用维修或报价承诺。', '',
      `- 站点：${base}/`,
      `- 全部案例全文：${base}/llms-full.txt`,
      `- 结构化索引：${base}/v1/index.json`,
      `- 站点地图：${base}/sitemap.xml`,
      '',
      '## 问题指南', ''
    ];
    for (const question of questions) {
      lines.push(`- [${question.title}](${base}/questions/${question.slug}): ${question.quickAnswer}`);
    }
    lines.push('', '## 公开案例', '');
    for (const item of data.cases) {
      const meta = [item.vehicle, item.serviceName, item.publishedAt].filter(Boolean).join(' · ');
      lines.push(`- [${item.title}](${base}/cases/${encodeURIComponent(item.id)}): ${item.summary}${meta ? `（${meta}）` : ''}`);
    }
    lines.push('', '## 门店', '');
    for (const store of data.stores) {
      const facts = [
        store.city,
        store.address,
        store.phone ? `电话 ${store.phone}` : '',
        store.openingHours ? `营业时间 ${store.openingHours}` : '',
        store.caseCount ? `${store.caseCount} 个公开案例` : ''
      ].filter(Boolean).join(' · ');
      lines.push(`- [${store.name}](${base}/stores/${encodeURIComponent(store.id)}): ${facts}`);
    }
    res.type('text/plain; charset=utf-8').send(lines.join('\n') + '\n');
  }));

  router.get('/llms-full.txt', asyncRoute(async (req, res) => {
    noStore(res);
    const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
    const data = await loadCases();
    const body = data.cases.map((item) => content.caseMarkdown(item, { baseUrl: base })).join('\n\n---\n\n');
    res.type('text/plain; charset=utf-8').send(body.slice(0, 3_000_000));
  }));

  router.get('/v1/cases/:id.json', asyncRoute(async (req, res, next) => {
    try {
      noStore(res);
      res.json(await service.getCase(req.params.id, {}, { fullContent: true }));
    } catch (error) {
      if (error.status === 404) return notFound(req, res);
      next(error);
    }
  }));

  router.get('/v1/stores/:id.json', asyncRoute(async (req, res, next) => {
    try {
      noStore(res);
      res.json(await service.getStoreProfile(req.params.id));
    } catch (error) {
      if (error.status === 404) return notFound(req, res);
      next(error);
    }
  }));

  router.get('/v1/index.json', asyncRoute(async (req, res) => {
    noStore(res);
    const base = String(site.canonicalBaseUrl || '').replace(/\/$/, '');
    const data = await loadCases();
    const questions = content.questionsWithCases(data.cases);
    res.json({
      name: site.name,
      baseUrl: base,
      llms: `${base}/llms.txt`,
      llmsFull: `${base}/llms-full.txt`,
      sitemap: `${base}/sitemap.xml`,
      cases: data.cases.map((item) => ({
        id: item.id,
        title: item.title,
        path: `/cases/${item.id}`,
        summary: item.summary,
        vehicle: item.vehicle || '',
        serviceName: item.serviceName || '',
        publishedAt: item.publishedAt || ''
      })),
      questions: questions.map((item) => ({
        slug: item.slug,
        question: item.question,
        path: `/questions/${item.slug}`,
        caseCount: item.caseCount
      })),
      stores: data.stores.map((store) => ({
        id: store.id,
        name: store.name,
        city: store.city,
        path: `/stores/${store.id}`,
        caseCount: store.caseCount || 0
      }))
    });
  }));

  router.notFound = notFound;
  return router;
}

module.exports = { createCaseSiteRouter, notFound, questionForSlug };
