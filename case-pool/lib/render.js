'use strict';

/**
 * 辙见案例库：纯服务端 HTML 渲染。
 * 所有正文均在 Node 端转义并输出，浏览器端不负责拉取或渲染正文。
 */

const SITE_NAME = '辙见案例库';
const { quoteConfirmationText, CASE_RECORD_SOURCE } = require('./content');
const DESCRIPTION = '来自门店真实维修记录的汽车维修案例档案，按问题、车型、服务与城市查阅。';
const CSS_PATH = '/case-pool/assets/site.css?v=20261230';
const JS_PATH = '/case-pool/assets/site.js';

const EVIDENCE_LABELS = {
  text_primary: '仅文字记录',
  partial_images: '部分留证',
  rich_images: '图文留证'
};

const SECTION_TITLES = {
  intake: '车主诉求',
  finding: '检测发现',
  diagnosis: '检测发现',
  quote: '报价与确认',
  repair: '施工过程',
  delivery: '交车结果',
  ownerqa: '车主关心的问题',
  faq: '常见问法'
};

const PROJECT_KIND_LABELS = {
  main: '主报价',
  supplement: '已确认增项'
};

const QUOTE_LINE_LABELS = {
  repair: '施工',
  parts: '配件',
  inspection: '检测/拆检'
};

const NON_CONFIRMED_DECISIONS = new Set([
  'decline', 'declined', 'reject', 'rejected', 'defer', 'deferred',
  'pending', 'unconfirmed', 'excluded', 'cancelled', 'canceled',
  'quoted', 'draft', 'sent', 'issued', 'pending_confirmation',
  'awaiting_confirmation', 'unapproved', 'not_confirmed', 'disagree'
]);

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value) {
  return isObject(value) ? value : {};
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    return value === '' ? [] : [value];
  }
  if (isObject(value)) {
    if (Array.isArray(value.items)) return value.items;
    if (Array.isArray(value.cases)) return value.cases;
    if (Array.isArray(value.questions)) return value.questions;
    if (Array.isArray(value.records)) return value.records;
  }
  return [];
}

function text(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return '';
}

function trimmed(value) {
  return text(value).trim();
}

function hasValue(value) {
  return trimmed(value) !== '';
}

function firstText(...values) {
  for (const value of values) {
    const result = trimmed(value);
    if (result) return result;
  }
  return '';
}

function uniqueStrings(values) {
  const result = [];
  const seen = new Set();
  for (const value of values) {
    const item = trimmed(value);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

function clip(value, max = 150) {
  const source = trimmed(value).replace(/\s+/g, ' ');
  const chars = Array.from(source);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : source;
}

function formatCount(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 }).format(number);
}

function mileageKm(value) {
  if (value == null || value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return '';
  return `约 ${Math.round(number).toLocaleString('zh-CN')} km`;
}

function cents(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function money(value) {
  const amount = cents(value);
  if (amount === null) return '';
  return `¥${(amount / 100).toFixed(2)}`;
}

function formatDate(value) {
  if (!value) return '';
  const source = trimmed(value);
  if (!source) return '';
  const dateOnly = source.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const date = new Date(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return '';
    return date.toISOString().slice(0, 10) === source ? source : '';
  }
  const date = value instanceof Date ? value : new Date(source);
  if (Number.isNaN(date.getTime())) return '';
  // 公开记录按中国标准时间取日历日，避免 UTC 跨日。
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function normalizePath(value, fallback = '/') {
  let source = trimmed(value);
  if (!source) return fallback;
  if (/^https?:\/\//i.test(source)) {
    try {
      const parsed = new URL(source);
      source = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch (_) {
      return fallback;
    }
  }
  if (!source.startsWith('/')) source = `/${source}`;
  // canonical 只允许站内绝对路径，避免协议相对地址跳站。
  if (source.startsWith('//')) source = `/${source.replace(/^\/+/, '')}`;
  if (source.includes('\\') || /[\u0000-\u001f\u007f]/.test(source)) return fallback;
  return source || fallback;
}

function canonicalBase(site) {
  const raw = trimmed(site && site.canonicalBaseUrl).replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

function canonicalUrl(site, path) {
  const base = canonicalBase(site);
  const normalized = normalizePath(path);
  return base ? `${base}${normalized}` : '';
}

function absoluteUrl(site, value) {
  const source = trimmed(value);
  if (!source) return '';
  if (/^https?:\/\//i.test(source)) {
    try {
      const parsed = new URL(source);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '';
    } catch (_) {
      return '';
    }
  }
  if (source.startsWith('/') && !source.startsWith('//')) return canonicalUrl(site, source);
  return '';
}

function safeTel(value) {
  const source = trimmed(value);
  if (!source || source.length > 40) return '';
  return /^[0-9+()\-\s]+$/.test(source) ? source : '';
}

function safeEmail(value) {
  const source = trimmed(value);
  if (!source || source.length > 254) return '';
  return /^[A-Za-z0-9._+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,63}$/.test(source) ? source : '';
}

function safeExternalHttpUrl(value) {
  const source = trimmed(value);
  if (!source || source.includes('\\')) return '';
  if (source.startsWith('/') && !source.startsWith('//')) return source;
  try {
    const parsed = new URL(source);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '';
  } catch (_) {
    return '';
  }
}

function encodedId(value) {
  return encodeURIComponent(trimmed(value));
}

function casePath(item) {
  const explicit = trimmed(item.canonicalPath);
  if (explicit) return normalizePath(explicit, '/cases');
  const id = firstText(item.id, item.slug);
  return id ? `/cases/${encodedId(id)}` : '/cases';
}

function questionPath(question) {
  const explicit = trimmed(question.canonicalPath);
  if (explicit) return normalizePath(explicit, '/questions');
  const slug = firstText(question.slug, question.questionSlug);
  return slug ? `/questions/${encodedId(slug)}` : '/questions';
}

function storePath(store) {
  const explicit = trimmed(store.canonicalPath);
  if (explicit) return normalizePath(explicit, '/stores');
  const id = firstText(store.id, store.slug);
  return id ? `/stores/${encodedId(id)}` : '/cases';
}

function caseCity(item) {
  const store = asObject(item.store);
  return firstText(item.city, store.city);
}

function caseDate(item) {
  return formatDate(firstText(item.publishedAt, item.publishedDate));
}

function imageUrl(image) {
  if (typeof image === 'string') return safeExternalHttpUrl(image);
  const value = asObject(image);
  return safeExternalHttpUrl(firstText(value.publicUrl, value.url, value.src, value.imageUrl));
}

function imageId(image, url) {
  const value = asObject(image);
  return firstText(value.id, value.imageId) || url;
}

function caseCover(item) {
  const cover = item.coverImage;
  if (!cover) return null;
  const url = imageUrl(cover);
  if (!url) return null;
  const value = asObject(cover);
  return {
    url,
    alt: firstText(value.alt, value.caption),
    caption: firstText(value.caption)
  };
}

function amountData(item) {
  const raw = asObject(item.amountSummary);
  const projects = asArray(raw.projects || item.projects);
  let total = cents(raw.totalCents !== undefined ? raw.totalCents : item.totalCents);
  const main = cents(raw.mainQuoteCents !== undefined ? raw.mainQuoteCents : item.mainQuoteCents);
  const supplement = cents(raw.supplementCents !== undefined
    ? raw.supplementCents : item.supplementCents);

  if ((total === null || total === 0) && main !== null && supplement !== null
    && main + supplement > 0) {
    total = main + supplement;
  }
  if (total === null || total === 0) {
    const confirmed = projects.filter(projectConfirmed).filter(isObject);
    const amounts = confirmed.map((project) => cents(project.amountCents));
    if (confirmed.length > 0 && amounts.every((amount) => amount !== null)) {
      const projectTotal = amounts.reduce((sum, amount) => sum + amount, 0);
      if (projectTotal > 0) total = projectTotal;
    }
  }

  return { raw, projects, total, main, supplement };
}

function projectConfirmed(project) {
  if (!isObject(project)) return false;
  if (project.confirmed === false || project.agreed === false || project.included === false) return false;
  if (project.excluded === true || project.isExcluded === true) return false;
  const decision = trimmed(firstText(project.decision, project.ownerDecision,
    project.confirmationStatus, project.decisionStatus)).toLowerCase();
  if (decision && NON_CONFIRMED_DECISIONS.has(decision)) return false;
  const status = trimmed(project.status).toLowerCase();
  if (status && NON_CONFIRMED_DECISIONS.has(status)) return false;
  return true;
}

function optionEntries(options) {
  return asArray(options).map((option) => {
    if (typeof option === 'string' || typeof option === 'number') {
      const value = text(option);
      return { value, label: value };
    }
    const item = asObject(option);
    const value = firstText(item.value, item.slug, item.id, item.name, item.title, item.question);
    const label = firstText(item.label, item.title, item.question, item.name, item.value, value);
    return value ? { value, label: label || value } : null;
  }).filter(Boolean);
}

function reportMailto(site, item) {
  const email = safeEmail(site && site.reportEmail);
  if (!email) return '';
  const id = item ? firstText(item.id, item.slug) : '';
  const subject = id ? `案例举报或纠错：${id}` : '案例库举报或纠错';
  const body = id
    ? `你好，我要反馈案例 ${id}。\n页面地址：${item ? casePath(item) : ''}\n问题说明：\n`
    : '你好，我要反馈案例库内容。\n页面地址：\n问题说明：\n';
  return `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function appendCaseToReportUrl(value, id, storeId) {
  let result = value;
  const params = [['case', id], ['store', storeId]];
  for (const [key, paramValue] of params) {
    if (!paramValue || new RegExp(`(?:[?&#])${key}=`).test(result)) continue;
    const hashIndex = result.indexOf('#');
    if (hashIndex >= 0) {
      const suffix = result.slice(hashIndex + 1);
      result += `${suffix.includes('?') ? '&' : '?'}${key}=${encodedId(paramValue)}`;
    } else {
      result += `${result.includes('?') ? '&' : '?'}${key}=${encodedId(paramValue)}`;
    }
  }
  return result;
}

function reportHref(site, item) {
  const id = item ? firstText(item.id, item.slug) : '';
  const storeId = item ? firstText(item.storeId, asObject(item.store).id, asObject(item.store).slug) : '';
  const reportPath = trimmed(site && site.reportPath);
  const custom = safeExternalHttpUrl(site && (site.reportUrl || reportPath));
  if (custom) {
    // 站内反馈页可预填案例；外部举报地址不擅自改变其参数协议。
    if (reportPath && !(site && site.reportUrl) && custom.startsWith('/')) {
      return appendCaseToReportUrl(custom, id, storeId);
    }
    return custom;
  }
  const query = [];
  if (id) query.push(`case=${encodedId(id)}`);
  if (storeId) query.push(`store=${encodedId(storeId)}`);
  return `/about#report${query.length ? `?${query.join('&')}` : ''}`;
}

function caseAmountVisible(amounts) {
  if (amounts.projects.some(projectConfirmed)) return true;
  return [amounts.total, amounts.main, amounts.supplement]
    .some((amount) => amount !== null && amount > 0);
}

function jsonForHtml(value) {
  try {
    return JSON.stringify(value)
      .replace(/&/g, '\\u0026')
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  } catch (_) {
    return '{}';
  }
}

function pageOptions(data, fallback) {
  const seo = asObject(data.seo);
  const canonicalPath = firstText(data.canonicalPath, seo.canonicalPath, data.path);
  const noindex = data.noindex === true || data.siteNoindex === true ||
    seo.noindex === true || trimmed(data.robots || seo.robots).toLowerCase().includes('noindex');
  return {
    title: firstText(data.seoTitle, seo.title, data.pageTitle, data.title) || fallback.title,
    description: firstText(data.metaDescription, seo.description, data.description) || fallback.description,
    path: canonicalPath ? normalizePath(canonicalPath, fallback.path) : fallback.path,
    noindex,
    markdownPath: firstText(data.markdownPath, seo.markdownPath),
    jsonLd: data.jsonLd !== undefined ? data.jsonLd
      : data.structuredData !== undefined ? data.structuredData
        : seo.jsonLd !== undefined ? seo.jsonLd
          : data.schema !== undefined ? data.schema : undefined
  };
}

function breadcrumbJsonLd(site, path, trails) {
  const base = canonicalBase(site);
  if (!base) return null;
  const items = [{ name: '首页', path: '/' }].concat(trails || []);
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((entry, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: entry.name,
      item: `${base}${normalizePath(entry.path, '/')}`
    }))
  };
}

function baseWebPageJsonLd(site, page, type = 'WebPage') {
  site = asObject(site);
  const url = canonicalUrl(site, page.path);
  const graph = {
    '@context': 'https://schema.org',
    '@type': type,
    name: page.title,
    description: page.description,
    url: url || undefined
  };
  if (url) graph['@id'] = `${url}#webpage`;
  if (page.noindex) graph.robots = 'noindex';
  const siteName = firstText(site.name, SITE_NAME);
  const siteUrl = canonicalUrl(site, '/');
  graph.isPartOf = {
    '@type': 'WebSite',
    name: siteName,
    description: firstText(site.description, DESCRIPTION),
    url: siteUrl || undefined
  };
  return graph;
}

function layout(site, page, body) {
  site = asObject(site);
  page.noindex = page.noindex === true || site.noindex === true;
  const siteName = firstText(site.name, SITE_NAME);
  const fullTitle = page.title.includes(siteName)
    ? page.title : `${page.title}｜${siteName}`;
  const description = clip(page.description || DESCRIPTION, 155);
  const canonical = canonicalUrl(site, page.path);
  const ogImage = absoluteUrl(site, page.image);
  const navItems = [
    { href: '/questions', label: '问题指南', active: page.path.startsWith('/questions') },
    { href: '/cases', label: '真实案例', active: page.path.startsWith('/cases') },
    { href: '/about', label: '关于', active: page.path.startsWith('/about') }
  ];
  const jsonLd = page.jsonLd === undefined ? page.generatedJsonLd : page.jsonLd;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(clip(fullTitle, 90))}</title>
  <meta name="description" content="${escapeHtml(description)}">
${canonical ? `  <link rel="canonical" href="${escapeHtml(canonical)}">\n` : ''}${page.markdownPath ? `  <link rel="alternate" type="text/markdown" href="${escapeHtml(page.markdownPath)}">\n` : ''}${page.noindex ? '  <meta name="robots" content="noindex,follow">\n' : ''}  <meta property="og:locale" content="zh_CN">
  <meta property="og:type" content="${page.ogType === 'article' ? 'article' : 'website'}">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="og:title" content="${escapeHtml(clip(fullTitle, 90))}">
  <meta property="og:description" content="${escapeHtml(description)}">
${canonical ? `  <meta property="og:url" content="${escapeHtml(canonical)}">\n` : ''}${ogImage ? `  <meta property="og:image" content="${escapeHtml(ogImage)}">\n` : ''}${page.ogType === 'article' && page.articlePublishedAt ? `  <meta property="article:published_time" content="${escapeHtml(page.articlePublishedAt)}">\n` : ''}${page.ogType === 'article' && page.articleModifiedAt ? `  <meta property="article:modified_time" content="${escapeHtml(page.articleModifiedAt)}">\n` : ''}  <meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">
  <meta name="twitter:title" content="${escapeHtml(clip(fullTitle, 90))}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#1F4E3D">
  <meta name="zhejian-public-api-base" content="${escapeHtml(firstText(site.publicApiBase))}">
  <link rel="stylesheet" href="${CSS_PATH}">
  <script src="${JS_PATH}" defer></script>
${jsonLd !== undefined && jsonLd !== null ? `  <script type="application/ld+json">${jsonForHtml(jsonLd)}</script>\n` : ''}</head>
<body>
  <a class="skip-link" href="#main">跳到正文</a>
  <header class="site-header">
    <div class="wrap header-inner">
      <a class="brand" href="/" aria-label="${escapeHtml(siteName)}首页">
        <span class="brand-name">${escapeHtml(siteName)}</span>
        <span class="brand-sub">真实维修案例档案</span>
      </a>
      <nav class="site-nav" aria-label="主导航">
        <ul>
${navItems.map((item) => `          <li><a href="${item.href}"${item.active ? ' aria-current="page"' : ''}>${item.label}</a></li>`).join('\n')}
        </ul>
      </nav>
    </div>
  </header>
  <main id="main" class="wrap">
${body}
  </main>
  <footer class="site-footer">
    <div class="wrap footer-inner">
      <p>内容来自门店真实维修记录，个案不构成通用维修或报价承诺。</p>
      <p class="footer-links"><a href="/about#report">举报/纠错与下架</a>${safeEmail(site.reportEmail) ? ` <span aria-hidden="true">·</span> <a href="${escapeHtml(reportMailto(site, null))}">邮件反馈</a>` : ''}</p>
      <p class="footer-copy">${escapeHtml(siteName)}</p>
    </div>
  </footer>
</body>
</html>`;
}

function emptyState(title, detail) {
  return `<div class="empty-state">
  <h2>${escapeHtml(title)}</h2>
  ${detail ? `<p>${escapeHtml(detail)}</p>` : ''}
</div>`;
}

function caseMeta(item) {
  const parts = uniqueStrings([
    item.vehicle,
    item.serviceName,
    caseCity(item),
    caseDate(item)
  ]);
  if (!parts.length) return '';
  return `<p class="case-meta">${parts.map((part) => `<span>${escapeHtml(part)}</span>`).join('')}</p>`;
}

function caseCard(item, options = {}) {
  if (!isObject(item)) return '';
  const level = options.headingLevel || 2;
  const safeLevel = [2, 3, 4].includes(Number(level)) ? Number(level) : 2;
  const title = firstText(item.title, '未命名案例');
  const summary = firstText(item.summary, item.symptom);
  const amounts = amountData(item);
  const total = caseAmountVisible(amounts) ? amounts.total : null;
  const questionTitle = firstText(item.questionTitle);
  const questionSlug = firstText(item.questionSlug);
  const questionHref = questionSlug ? questionPath({ slug: questionSlug }) : '';
  const cover = caseCover(item);
  const href = casePath(item);
  const date = caseDate(item);
  const meta = uniqueStrings([item.vehicle, item.serviceName, asObject(item.store).name, caseCity(item)]);

  return `<article class="case-card">
${cover ? `    <a class="case-cover" href="${escapeHtml(href)}" tabindex="-1" aria-hidden="true"><img src="${escapeHtml(cover.url)}" alt="" loading="lazy" decoding="async"></a>\n` : ''}    <div class="case-card-body">
      <p class="record-label">维修档案${date ? ` <time datetime="${escapeHtml(date)}">${escapeHtml(date)}</time>` : ''}</p>
      <h${safeLevel}><a href="${escapeHtml(href)}">${escapeHtml(title)}</a></h${safeLevel}>
      ${meta.length ? `<p class="case-meta">${meta.map((part) => `<span>${escapeHtml(part)}</span>`).join('')}</p>` : ''}
      ${summary ? `<p class="case-summary">${escapeHtml(clip(summary, 180))}</p>` : ''}
      <div class="case-card-foot">
        ${total !== null ? `<p class="case-price"><span>本单确认费用</span> <strong>${escapeHtml(money(total))}</strong></p>` : '<span></span>'}
        <a class="text-link" href="${escapeHtml(href)}">查看档案</a>
      </div>
      ${questionTitle ? `<p class="case-question">问题归类：${questionHref ? `<a href="${escapeHtml(questionHref)}">${escapeHtml(questionTitle)}</a>` : escapeHtml(questionTitle)}</p>` : ''}
    </div>
  </article>`;
}

function caseList(items, options = {}) {
  const valid = asArray(items).filter(isObject);
  if (!valid.length) return '';
  return `<div class="case-grid${options.compact ? ' is-compact' : ''}">
${valid.map((item) => caseCard(item, options)).join('\n')}
</div>`;
}

function questionCard(question, options = {}) {
  if (!isObject(question)) return '';
  const level = options.headingLevel || 2;
  const safeLevel = [2, 3].includes(Number(level)) ? Number(level) : 2;
  const title = firstText(question.question, question.title, '未命名问题');
  const summary = firstText(question.quickAnswer, question.summary);
  const count = formatCount(question.caseCount);
  const href = questionPath(question);
  return `<article class="question-card">
    <div>
      <p class="record-label">问题指南</p>
      <h${safeLevel}><a href="${escapeHtml(href)}">${escapeHtml(title)}</a></h${safeLevel}>
      ${summary ? `<p>${escapeHtml(clip(summary, 180))}</p>` : ''}
    </div>
    <div class="question-card-foot">
      ${count !== null ? `<span class="count-note">${count === '0' ? '暂无公开案例' : `${escapeHtml(count)} 个相关案例`}</span>` : '<span></span>'}
      <a class="text-link" href="${escapeHtml(href)}">查看指南</a>
    </div>
  </article>`;
}

function questionList(questions, options = {}) {
  const valid = asArray(questions).filter(isObject);
  if (!valid.length) return '';
  return `<div class="question-list">
${valid.map((question) => questionCard(question, options)).join('\n')}
</div>`;
}

function faqHtml(faq, headingLevel = 2, heading = '常见问题') {
  const entries = asArray(faq).map((entry) => {
    if (typeof entry === 'string') return { question: '', answer: entry, basis: '' };
    const item = asObject(entry);
    return {
      question: firstText(item.question, item.q, item.title),
      answer: firstText(item.answer, item.a, item.body, item.content),
      basis: firstText(item.basis)
    };
  }).filter((entry) => entry.answer);
  if (!entries.length) return '';
  return `<section class="content-section faq-section" aria-labelledby="faq-heading">
  <h2 id="faq-heading">${escapeHtml(heading)}</h2>
  <div class="faq-list">
${entries.map((entry) => `    <article class="faq-item">
      ${entry.question ? `<h3>${escapeHtml(entry.question)}</h3>` : ''}
      <div class="prose">${escapeHtml(entry.answer)}</div>
      ${entry.basis ? `<p class="faq-basis">依据：${escapeHtml(entry.basis)}</p>` : ''}
    </article>`).join('\n')}
  </div>
</section>`;
}

function faqJsonLd(faq) {
  const entries = asArray(faq).map((entry) => {
    const item = asObject(entry);
    return {
      question: firstText(item.question, item.q, item.title),
      // 答案与页面 HTML 用同一份文本，不再单边加前缀。
      answer: firstText(item.answer, item.a, item.body, item.content)
    };
  }).filter((entry) => entry.question && entry.answer);
  if (!entries.length) return null;
  return {
    '@type': 'FAQPage',
    mainEntity: entries.map((entry) => ({
      '@type': 'Question',
      name: entry.question,
      acceptedAnswer: { '@type': 'Answer', text: entry.answer }
    }))
  };
}

function renderNotFound(input = {}) {
  input = asObject(input);
  const { site = {} } = input;
  const status = Number(input.status);
  const gone = status === 410;
  const path = normalizePath(input.path, '/404');
  const page = pageOptions(input, {
    title: gone ? '内容已下架或移除' : '页面未找到',
    description: `请求的页面 ${path} 不存在、已下架或已移动。`,
    path
  });
  page.noindex = true;
  page.generatedJsonLd = baseWebPageJsonLd(site, page);
  const body = `<section class="not-found">
  <p class="record-label">HTTP ${escapeHtml(status >= 400 && status < 600 ? status : 404)}</p>
  <h1>${gone ? '该内容已下架或永久移除' : '没有找到这个页面'}</h1>
  <p class="lead">${gone ? '案例或门店资料可能已被下架。你仍可浏览其他已公开的维修档案。' : '页面地址可能有误，或者案例已经下架。'}</p>
  <p class="request-path">请求路径：<code>${escapeHtml(path)}</code></p>
  <div class="button-row">
    <a class="button" href="/cases">浏览真实案例</a>
    <a class="button button--secondary" href="/">返回首页</a>
  </div>
</section>`;
  return layout(site, page, body);
}

function statHtml(stats) {
  const values = [
    { key: 'caseCount', label: '公开案例', aliases: ['cases'] },
    { key: 'storeCount', label: '收录门店', aliases: ['stores'] },
    { key: 'questionCount', label: '问题指南', aliases: ['questions'] }
  ];
  const entries = values.map((entry) => {
    const value = formatCount(stats[entry.key] !== undefined ? stats[entry.key]
      : entry.aliases.map((key) => stats[key]).find((item) => item !== undefined));
    return value === null ? null : { ...entry, value };
  }).filter(Boolean);
  if (!entries.length) return '';
  return `<dl class="stats" aria-label="案例库公开统计">
${entries.map((entry) => `    <div class="stat"><dt>${entry.label}</dt><dd>${escapeHtml(entry.value)}</dd></div>`).join('\n')}
  </dl>`;
}

function renderHome(input = {}) {
  input = asObject(input);
  const { site = {}, stats = {}, questions = [], cases = [], stores = [] } = input;
  const questionItems = asArray(questions).filter(isObject);
  const caseItems = asArray(cases).filter(isObject);
  const storeItems = asArray(stores).filter(isObject);
  const page = pageOptions(input, {
    title: firstText(site && site.name, SITE_NAME),
    description: firstText(site && site.description, DESCRIPTION),
    path: '/'
  });
  page.ogType = 'website';
  const homeUrl = canonicalUrl(site, '/');
  const siteJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: firstText(site.name, SITE_NAME),
        description: firstText(site.description, DESCRIPTION),
        url: homeUrl || undefined,
        publisher: homeUrl ? {
          '@type': 'Organization',
          '@id': `${homeUrl}#organization`,
          name: firstText(site.publisherName, site.name, SITE_NAME),
          url: homeUrl
        } : undefined,
        potentialAction: canonicalUrl(site, '/cases') ? {
          '@type': 'SearchAction',
          target: `${canonicalUrl(site, '/cases')}?q={search_term_string}`,
          'query-input': 'required name=search_term_string'
        } : undefined
      },
      baseWebPageJsonLd(site, page),
      itemListJsonLd(site, caseItems, '最新真实案例'),
      itemListJsonLd(site, storeItems.map((store) => ({
        ...store,
        title: store.name,
        canonicalPath: storePath(store)
      })), '收录门店')
    ].filter(Boolean)
  };
  page.generatedJsonLd = siteJsonLd;

  const body = `<section class="home-intro">
  <p class="eyebrow">维修档案 · 公开记录</p>
  <h1>按真实维修记录，查汽车故障、处理与费用。</h1>
  <p class="lead">${escapeHtml(firstText(site.description, DESCRIPTION))}</p>
  <form class="search-form" action="/cases" method="get" role="search">
    <label for="home-q">搜索案例</label>
    <div class="search-row">
      <input id="home-q" name="q" type="search" inputmode="search" autocomplete="off" placeholder="车型、故障现象、服务项目或门店" aria-label="搜索案例关键词">
      <button class="button" type="submit">查找案例</button>
    </div>
  </form>
  ${statHtml(asObject(stats))}
</section>

${questionItems.length ? `<section class="content-section" aria-labelledby="hot-questions">
  <div class="section-heading">
    <div><p class="record-label">问题指南</p><h2 id="hot-questions">热门问题</h2></div>
    <a class="text-link" href="/questions">全部问题</a>
  </div>
  ${questionList(questionItems.slice(0, 6), { headingLevel: 3 })}
</section>` : ''}

<section class="content-section" aria-labelledby="latest-cases">
  <div class="section-heading">
    <div><p class="record-label">按发布时间排列</p><h2 id="latest-cases">最新真实案例</h2></div>
    <a class="text-link" href="/cases">全部案例</a>
  </div>
  ${caseItems.length ? caseList(caseItems, { headingLevel: 3 }) : emptyState('暂无已公开案例', '案例通过公开审核后会显示在这里。')}
</section>

${storeItems.length ? `<section class="content-section" aria-labelledby="home-stores">
  <div class="section-heading">
    <div><p class="record-label">已认证门店</p><h2 id="home-stores">收录门店</h2></div>
    <a class="text-link" href="/cases">按案例查找</a>
  </div>
  <div class="store-grid">
${storeItems.map(storeCard).join('\n')}
  </div>
</section>` : ''}

<section class="content-section boundary-note" aria-labelledby="home-boundary">
  <h2 id="home-boundary">如何使用这些档案</h2>
  <p>每篇记录只对应特定车辆、车况与施工内容。可以用来了解检查思路、施工项目和本单费用，但不能替代实车检测；页面中的金额也不是通用市场报价。</p>
  <p>案例来自已认证门店的真实维修记录，公开前经匿名化处理；每篇记录包含车型、里程、故障现象、检测过程、车主确认的项目与费用、施工及交车结果（以该单实际记录为准），并附门店地址、电话与营业时间。详见<a href="/about">关于案例库、匿名化与价格边界</a>。</p>
</section>`;
  return layout(site, page, body);
}

function filterSelect(label, name, options, current) {
  const entries = optionEntries(options);
  const selected = trimmed(current);
  if (selected && !entries.some((entry) => entry.value === selected)) {
    entries.unshift({ value: selected, label: selected });
  }
  if (!entries.length) return '';
  const id = `filter-${name}`;
  return `<div class="filter-field">
  <label for="${id}">${escapeHtml(label)}</label>
  <select id="${id}" name="${name}">
    <option value="">全部${escapeHtml(label)}</option>
${entries.map((entry) => `    <option value="${escapeHtml(entry.value)}"${entry.value === selected || entry.label === selected ? ' selected' : ''}>${escapeHtml(entry.label)}</option>`).join('\n')}
  </select>
</div>`;
}

function renderCases(input = {}) {
  input = asObject(input);
  const { site = {}, items = [], filters = {} } = input;
  const filter = asObject(filters);
  const options = asObject(filter.options);
  const q = firstText(filter.q, input.q);
  const question = firstText(filter.question, filter.questionSlug);
  const service = firstText(filter.service, filter.serviceName);
  const city = firstText(filter.city);
  const caseItems = asArray(items).filter(isObject);
  const hasFilters = !!(q || question || service || city);
  const total = formatCount(filter.total !== undefined ? filter.total : filter.count);
  const page = pageOptions(input, {
    title: q ? `案例搜索：${clip(q, 36)}` : '真实维修案例',
    description: q
      ? `与“${clip(q, 80)}”相关的已公开汽车维修案例，包含车辆、检查、施工与本单费用记录。`
      : '查阅门店真实维修案例，按问题、服务项目、车型关键词和城市筛选公开档案。',
    path: '/cases'
  });
  page.ogType = 'website';
  const breadcrumb = breadcrumbJsonLd(site, page.path, [{ name: '真实案例', path: '/cases' }]);
  page.generatedJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      baseWebPageJsonLd(site, page, 'CollectionPage'),
      breadcrumb,
      !hasFilters ? itemListJsonLd(site, caseItems, '真实维修案例') : null
    ].filter(Boolean)
  };

  const active = [
    q ? `关键词“${q}”` : '',
    question ? `问题：${question}` : '',
    service ? `服务：${service}` : '',
    city ? `城市：${city}` : ''
  ].filter(Boolean);

  const body = `<section class="page-heading">
  <p class="eyebrow">案例索引</p>
  <h1>真实维修案例</h1>
  <p class="lead">按实际公开记录查看车辆故障、检测过程、确认项目与本单费用。</p>
</section>
<section class="filter-panel" aria-label="筛选案例">
  <form class="filter-form" action="/cases" method="get" role="search">
    <div class="filter-field filter-search">
      <label for="case-q">关键词</label>
      <input id="case-q" name="q" type="search" value="${escapeHtml(q)}" placeholder="车型、故障、项目或门店">
    </div>
    ${filterSelect('问题', 'question', options.questions, question)}
    ${filterSelect('服务', 'service', options.services, service)}
    ${filterSelect('城市', 'city', options.cities, city)}
    <div class="filter-actions">
      <button class="button" type="submit">筛选</button>
      ${hasFilters ? '<a class="button button--secondary" href="/cases">清除条件</a>' : ''}
    </div>
  </form>
</section>
<section class="content-section" aria-labelledby="case-list-heading">
  <div class="section-heading list-status">
    <div>
      <h2 id="case-list-heading">${hasFilters ? '筛选结果' : '全部案例'}</h2>
      <p class="count-note">${total !== null ? `共 ${escapeHtml(total)} 条记录` : `本页显示 ${caseItems.length} 条记录`}</p>
    </div>
  </div>
  ${active.length ? `<p class="active-filters"><span>当前条件：</span>${active.map((entry) => escapeHtml(entry)).join('；')}</p>` : ''}
  ${caseItems.length ? caseList(caseItems, { headingLevel: 2 }) : emptyState(
    hasFilters ? '没有符合条件的公开案例' : '暂无已公开案例',
    hasFilters ? '可更换关键词或清除筛选条件后再试。' : '案例通过公开审核后会显示在这里。'
  )}
</section>`;
  return layout(site, page, body);
}

function renderQuestions(input = {}) {
  input = asObject(input);
  const { site = {}, questions = [] } = input;
  const questionItems = asArray(questions).filter(isObject);
  const page = pageOptions(input, {
    title: '维修问题指南',
    description: '围绕车主常见的汽车故障现象、检查方法与就医时机，阅读问题指南及对应真实维修案例。',
    path: '/questions'
  });
  const breadcrumb = breadcrumbJsonLd(site, page.path, [{ name: '问题指南', path: '/questions' }]);
  page.generatedJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [baseWebPageJsonLd(site, page, 'CollectionPage'), breadcrumb].filter(Boolean)
  };
  const body = `<section class="page-heading">
  <p class="eyebrow">按故障问题检索</p>
  <h1>维修问题指南</h1>
  <p class="lead">先了解可能的检查方向和需要及时处理的情况，再对照真实案例中的车辆与施工记录。</p>
</section>
<section class="content-section" aria-labelledby="question-index-heading">
  <h2 id="question-index-heading" class="visually-hidden">全部问题</h2>
  ${questionItems.length ? questionList(questionItems, { headingLevel: 2 }) : emptyState('暂无问题指南', '问题指南整理完成后会显示在这里。你也可以直接浏览真实案例。')}
  <p class="section-foot-link"><a class="text-link" href="/cases">浏览全部真实案例</a></p>
</section>`;
  return layout(site, page, body);
}

function guidanceHtml(guidance) {
  const entries = asArray(guidance).map((entry, index) => {
    if (typeof entry === 'string') return { heading: '', body: entry };
    const item = asObject(entry);
    return {
      heading: firstText(item.heading, item.title),
      body: firstText(item.body, item.content, item.description, item.answer),
      index
    };
  }).filter((entry) => entry.body);
  if (!entries.length) return '';
  return `<section class="content-section" aria-labelledby="guidance-heading">
  <h2 id="guidance-heading">如何判断与处理</h2>
  <div class="guidance-list">
${entries.map((entry, index) => `    <article class="guidance-item">
      <h3>${escapeHtml(entry.heading || `要点 ${index + 1}`)}</h3>
      <div class="prose">${escapeHtml(entry.body)}</div>
    </article>`).join('\n')}
  </div>
</section>`;
}

function whenToVisitHtml(values) {
  const entries = uniqueStrings(asArray(values).map((entry) => {
    if (typeof entry === 'string' || typeof entry === 'number') return entry;
    const item = asObject(entry);
    return firstText(item.text, item.body, item.title, item.heading, item.description);
  }));
  if (!entries.length) return '';
  return `<section class="content-section visit-section" aria-labelledby="visit-heading">
  <h2 id="visit-heading">出现以下情况，建议及时检查</h2>
  <ul class="check-list">
${entries.map((entry) => `    <li>${escapeHtml(entry)}</li>`).join('\n')}
  </ul>
</section>`;
}

function renderQuestion(input = {}) {
  input = asObject(input);
  const { site = {}, question: rawQuestion = {}, cases } = input;
  const question = asObject(rawQuestion);
  const questionCases = asArray(cases !== undefined ? cases
    : (question.cases !== undefined ? question.cases : input.relatedCases)).filter(isObject);
  const title = firstText(question.question, question.title, '问题指南');
  const quickAnswer = firstText(question.quickAnswer, question.summary, question.answer);
  const page = pageOptions(input, {
    title,
    description: quickAnswer || `关于“${title}”的检查方向、处理建议与相关真实维修案例。`,
    path: questionPath(question)
  });
  page.image = firstText(question.image, question.coverImage);
  const faq = asArray(question.faq !== undefined ? question.faq : question.faqs);
  const breadcrumb = breadcrumbJsonLd(site, page.path, [
    { name: '问题指南', path: '/questions' },
    { name: title, path: page.path }
  ]);
  const pageSchema = baseWebPageJsonLd(site, page, 'QAPage');
  const questionSchema = {
    '@type': 'Question',
    name: title,
    text: quickAnswer || title,
    acceptedAnswer: quickAnswer ? { '@type': 'Answer', text: quickAnswer } : undefined,
    answerCount: faq.length || undefined
  };
  pageSchema.mainEntity = questionSchema;
  const faqSchema = faqJsonLd(faq);
  const relatedListSchema = itemListJsonLd(site, questionCases, `${title} 相关真实案例`);
  page.generatedJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [pageSchema, breadcrumb, faqSchema, relatedListSchema].filter(Boolean)
  };

  const vehicleNotes = firstText(question.vehicleNotes, question.vehicleNote);
  const caseCount = formatCount(question.caseCount !== undefined ? question.caseCount : questionCases.length);
  const body = `<article class="question-detail">
  <header class="page-heading detail-heading">
    <p class="eyebrow"><a href="/questions">问题指南</a></p>
    <h1>${escapeHtml(title)}</h1>
    ${quickAnswer ? `<div class="quick-answer"><h2>简要回答</h2><div class="prose">${escapeHtml(quickAnswer)}</div></div>` : ''}
  </header>
  ${guidanceHtml(question.generalGuidance)}
  ${whenToVisitHtml(question.whenToVisit)}
  ${vehicleNotes ? `<section class="content-section" aria-labelledby="vehicle-notes-heading">
    <h2 id="vehicle-notes-heading">车型相关说明</h2>
    <div class="prose">${escapeHtml(vehicleNotes)}</div>
  </section>` : ''}
  <section class="content-section" aria-labelledby="question-cases-heading">
    <div class="section-heading">
      <div><p class="record-label">真实档案</p><h2 id="question-cases-heading">相关案例</h2></div>
      ${caseCount !== null ? `<span class="count-note">${escapeHtml(caseCount)} 个</span>` : ''}
    </div>
    ${questionCases.length ? caseList(questionCases, { headingLevel: 3 }) : emptyState('该问题下暂时没有已公开案例', '可以先阅读上方通用说明，或按关键词搜索其他案例。')}
  </section>
  ${faqHtml(faq, 2, '相关常见问法')}
  <p class="medical-note">以上为一般性检查与维修信息，不能替代针对具体车辆的实车诊断。</p>
</article>`;
  return layout(site, page, body);
}

function serviceOrCapabilityEntries(values) {
  return asArray(values).map((value) => {
    if (typeof value === 'string' || typeof value === 'number') {
      return { name: text(value), description: '', meta: '' };
    }
    const item = asObject(value);
    return {
      name: firstText(item.name, item.title, item.serviceName, item.capability),
      description: firstText(item.description, item.intro, item.detail, item.body),
      meta: firstText(item.priceRange, item.priceNote, item.note, item.hours)
    };
  }).filter((entry) => entry.name || entry.description || entry.meta);
}

function namedList(title, values, options = {}) {
  const entries = serviceOrCapabilityEntries(values);
  if (!entries.length) return '';
  return `<section class="content-section" aria-labelledby="${options.id}">
  <h2 id="${options.id}">${escapeHtml(title)}</h2>
  <ul class="named-list">
${entries.map((entry) => `    <li>
      ${entry.name ? `<strong>${escapeHtml(entry.name)}</strong>` : ''}
      ${entry.description ? `<p>${escapeHtml(entry.description)}</p>` : ''}
      ${entry.meta ? `<span class="count-note">${escapeHtml(entry.meta)}</span>` : ''}
    </li>`).join('\n')}
  </ul>
</section>`;
}

function storePhotoEntries(store) {
  const groups = [
    ['storefront', '门头照片'],
    ['reception', '接待区'],
    ['workshop', '车间环境'],
    ['bays', '维修工位'],
    ['equipment', '维修设备']
  ];
  const source = asObject(store.profilePhotos);
  return groups.map(([key, label]) => ({
    key,
    label,
    photos: asArray(source[key]).map((photo) => ({ url: imageUrl(photo), id: imageId(photo, imageUrl(photo)) }))
      .filter((photo) => photo.url)
  })).filter((group) => group.photos.length);
}

function storePhotoGalleryHtml(store, storeName) {
  const groups = storePhotoEntries(store);
  if (!groups.length) return '';
  return `<section class="content-section store-profile-photos" aria-labelledby="store-photos-heading">
  <h2 id="store-photos-heading">门店实景</h2>
${groups.map((group) => `  <section class="store-photo-group" aria-labelledby="store-photo-${group.key}">
    <h3 id="store-photo-${group.key}">${group.label}</h3>
    <div class="store-photo-grid">
${group.photos.map((photo, index) => `      <figure><a href="${escapeHtml(photo.url)}" data-image-zoom target="_blank" rel="noopener"><img src="${escapeHtml(photo.url)}" alt="${escapeHtml(`${storeName}｜${group.label} ${index + 1}`)}" loading="lazy" decoding="async"></a></figure>`).join('\n')}
    </div>
  </section>`).join('\n')}
</section>`;
}

function storeTrustEvidenceHtml(store, storeName) {
  const photos = storePhotoGalleryHtml(store, storeName);
  const technicians = techniciansHtml(store.technicians);
  const certificates = certificateHtml(store.certificates, store);
  const policies = uniqueStrings(asArray(store.partsPolicy).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.label, item.key);
  }).filter(Boolean));
  const equipment = uniqueStrings(asArray(store.equipmentTags).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.label, item.name);
  }).filter(Boolean));
  const tags = uniqueStrings(policies.concat(equipment));
  const officialLinks = uniqueStrings(asArray(store.officialLinks)
    .map((entry) => typeof entry === 'string' ? entry : firstText(asObject(entry).url))
    .filter((entry) => /^https?:\/\//i.test(entry))).slice(0, 5);
  const capability = tags.length ? `<section class="content-section" aria-labelledby="case-store-capability-heading">
  <h2 id="case-store-capability-heading">${policies.length ? '配件原则与设备' : '设备与专项能力'}</h2>
  <ul class="store-services">${tags.map((tag) => `<li>${escapeHtml(tag)}</li>`).join('')}</ul>
</section>` : '';
  const links = officialLinks.length ? `<section class="content-section" aria-labelledby="case-store-links-heading">
  <h2 id="case-store-links-heading">官方主页</h2>
  <ul class="store-links">${officialLinks.map((link) => `<li><a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(externalLinkLabel(link))}</a></li>`).join('')}</ul>
</section>` : '';
  if (!photos && !technicians && !certificates && !capability && !links) return '';
  return `<div class="case-store-trust">
${[photos, technicians, certificates, capability, links].filter(Boolean).join('\n')}
</div>`;
}

function caseSummaryLines(summary) {
  if (!summary || typeof summary !== 'object') return [];
  const caseCount = Number(summary.caseCount) || 0;
  if (!caseCount) return [];
  const lines = [];
  const pickGroup = (value) => ({
    count: Number(value && value.count) || 0,
    top: asArray(value && value.top)
      .map((entry) => typeof entry === 'string' ? { name: entry, caseCount: 0 } : asObject(entry))
      .map((entry) => ({ name: firstText(entry.name), caseCount: Number(entry.caseCount) || 0 }))
      .filter((entry) => entry.name)
  });
  const vehicles = pickGroup(summary.vehicles);
  const services = pickGroup(summary.services);
  const questions = pickGroup(summary.questions);
  const covered = [
    vehicles.count ? `${vehicles.count} 个车型` : '',
    services.count ? `${services.count} 类维修项目` : '',
    questions.count ? `${questions.count} 个问题分类` : ''
  ].filter(Boolean);
  lines.push(`已公开 ${caseCount} 篇维修案例${covered.length ? `，覆盖 ${covered.join('、')}` : ''}。`);
  const topLine = (label, group) => {
    if (!group.count || !group.top.length) return '';
    const names = group.top.map((entry) => entry.caseCount
      ? `${entry.name}（${entry.caseCount} 篇）` : entry.name).join('、');
    return `${label}：${names}${group.count > group.top.length ? ` 等 ${group.count} 项` : ''}。`;
  };
  lines.push(topLine('公开案例车型', vehicles));
  lines.push(topLine('公开案例维修项目', services));
  lines.push(topLine('公开案例问题分类', questions));
  const parts = summary.parts && typeof summary.parts === 'object' ? summary.parts : null;
  const partCounts = asArray(parts && parts.counts).map(asObject)
    .map((entry) => ({ label: firstText(entry.label, entry.key), count: Number(entry.count) || 0 }))
    .filter((entry) => entry.label && entry.count > 0);
  if (partCounts.length) {
    lines.push(`配件选择记录：${partCounts.map((entry) => `${entry.label} ${entry.count} 项`).join('、')}（来自 ${Number(parts.caseCount) || 0} 篇案例）。`);
  }
  const stats = [
    Number(summary.warrantyCaseCount) > 0 ? `${Number(summary.warrantyCaseCount)} 篇登记了质保` : '',
    Number(summary.qualityCaseCount) > 0 ? `${Number(summary.qualityCaseCount)} 篇有竣工质检或路试记录` : '',
    Number(summary.imageCaseCount) > 0 ? `${Number(summary.imageCaseCount)} 篇含公开照片` : '',
    Number(summary.confirmationCaseCount) > 0 ? `${Number(summary.confirmationCaseCount)} 篇有车主逐项确认记录` : ''
  ].filter(Boolean);
  if (stats.length) lines.push(`记录情况：${stats.join('；')}。`);
  lines.push('以上由该门店已公开案例记录汇总，随案例发布更新。');
  return lines;
}

function caseSummarySection(summary) {
  const lines = caseSummaryLines(summary);
  if (!lines.length) return '';
  return `<section class="content-section case-store-summary" aria-labelledby="case-store-summary-heading">
  <h2 id="case-store-summary-heading">门店案例汇总</h2>
  <ul class="case-summary-list">
${lines.map((line) => `    <li>${escapeHtml(line)}</li>`).join('\n')}
  </ul>
</section>`;
}

function techniciansHtml(technicians) {
  const entries = asArray(technicians).map((value) => {
    const item = asObject(value);
    const name = firstText(item.name);
    if (!name) return null;
    const years = Number(item.years);
    const avatarUrl = safeExternalHttpUrl(item.avatarUrl);
    return { name, years: Number.isInteger(years) ? years : 0, avatarUrl };
  }).filter(Boolean);
  if (!entries.length) return '';
  return `<section class="content-section" aria-labelledby="store-technicians-heading">
  <h2 id="store-technicians-heading">技师团队</h2>
  <ul class="store-technicians">
${entries.map((entry) => `    <li>${entry.avatarUrl ? `<img src="${escapeHtml(entry.avatarUrl)}" alt="${escapeHtml(entry.name)}" loading="lazy" decoding="async">` : `<span class="technician-initial" aria-hidden="true">${escapeHtml(entry.name.slice(0, 1))}</span>`}<div><strong>${escapeHtml(entry.name)}</strong><p>${entry.years > 0 ? `${entry.years} 年维修经验` : '从业年限未注明'}</p></div></li>`).join('\n')}
  </ul>
</section>`;
}

function certificateHtml(certificates, store = {}) {
  const entries = asArray(certificates).map((value) => {
    if (typeof value === 'string') return { name: value, detail: '' };
    const item = asObject(value);
    const name = firstText(item.name, item.title, item.certificateName, item.type);
    const issuer = firstText(item.issuer, item.issuedBy, item.organization);
    const number = firstText(item.number, item.certificateNo, item.code);
    const detail = uniqueStrings([issuer, number ? `编号：${number}` : '']).join(' · ');
    return name || detail ? { name: name || '证书资料', detail } : null;
  }).filter(Boolean);
  const license = asObject(store.businessLicense);
  if (firstText(license.name)) {
    entries.unshift({
      name: '营业执照主体',
      detail: uniqueStrings([firstText(license.name), firstText(license.creditCode) ? `统一社会信用代码：${firstText(license.creditCode)}` : '']).join(' · ')
    });
  }
  const qualification = asObject(store.qualification);
  if (firstText(qualification.type, qualification.number)) {
    entries.push({
      name: firstText(qualification.type, '维修资质'),
      detail: firstText(qualification.number) ? `编号：${firstText(qualification.number)}` : ''
    });
  }
  if (qualification.newEnergy === true) {
    entries.push({
      name: '新能源维修能力',
      detail: uniqueStrings([
        firstText(qualification.newEnergyNumber) ? `编号：${firstText(qualification.newEnergyNumber)}` : '',
        firstText(qualification.newEnergyValidTo) ? `有效期至：${firstText(qualification.newEnergyValidTo)}` : ''
      ]).join(' · ')
    });
  }
  const images = [
    { url: safeExternalHttpUrl(qualification.photoUrl), alt: '维修资质图片' },
    { url: qualification.newEnergy === true ? safeExternalHttpUrl(qualification.newEnergyPhotoUrl) : '', alt: '新能源资质图片' }
  ].filter((image) => image.url);
  if (!entries.length && !images.length) return '';
  return `<section class="content-section" aria-labelledby="certificate-heading">
  <h2 id="certificate-heading">资质与证书资料</h2>
  ${entries.length ? `<ul class="named-list certificate-list">
${entries.map((entry) => `    <li><strong>${escapeHtml(entry.name)}</strong>${entry.detail ? `<p>${escapeHtml(entry.detail)}</p>` : ''}</li>`).join('\n')}
  </ul>` : ''}
  ${images.length ? `<div class="store-qualification-images">${images.map((image) => `<a href="${escapeHtml(image.url)}" data-image-zoom target="_blank" rel="noopener"><img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt)}" loading="lazy" decoding="async"></a>`).join('')}</div>` : ''}
</section>`;
}

function externalLinkLabel(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, '') || url;
  } catch (error) {
    return url;
  }
}

function storeReferenceSchema(site, store) {
  store = asObject(store);
  const name = firstText(store.name);
  if (!name) return null;
  const storeId = firstText(store.id, store.slug);
  const url = storeId ? canonicalUrl(site, storePath(store)) : '';
  const phone = safeTel(store.phone);
  const hours = firstText(store.openingHours, store.businessHours);
  const address = firstText(store.address);
  const city = firstText(store.city);
  const listNames = (value) => asArray(value).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.name, item.title, item.serviceName, item.capability);
  }).filter(Boolean);
  const services = uniqueStrings(listNames(store.services));
  const knows = uniqueStrings(services.concat(listNames(store.capabilities)));
  const schema = {
    '@type': 'AutoRepair',
    ...(url ? { '@id': `${url}#store`, url } : {}),
    name,
    telephone: phone || undefined,
    ...(hours ? { openingHours: hours } : {})
  };
  if (address || city) {
    schema.address = {
      '@type': 'PostalAddress',
      streetAddress: address || undefined,
      addressLocality: city || undefined,
      addressCountry: 'CN'
    };
  }
  if (Number.isFinite(store.latitude) && Number.isFinite(store.longitude)) {
    schema.geo = { '@type': 'GeoCoordinates', latitude: store.latitude, longitude: store.longitude };
  }
  const intro = firstText(store.intro, store.description);
  if (intro) schema.description = clip(intro, 300);
  if (city) schema.areaServed = { '@type': 'City', name: city };
  if (knows.length) schema.knowsAbout = knows;
  if (services.length) {
    schema.makesOffer = services.slice(0, 12).map((serviceName) => ({
      '@type': 'Offer',
      itemOffered: {
        '@type': 'Service',
        name: serviceName,
        ...(url ? { provider: { '@id': `${url}#store` } } : {})
      }
    }));
  }
  const storePhotos = uniqueStrings(storePhotoEntries(store)
    .flatMap((group) => group.photos.map((photo) => absoluteUrl(site, photo.url)))
    .filter(Boolean)).slice(0, 8);
  if (storePhotos.length === 1) schema.image = storePhotos[0];
  else if (storePhotos.length > 1) schema.image = storePhotos;
  const license = asObject(store.businessLicense);
  const creditCode = firstText(license.creditCode);
  if (creditCode) schema.identifier = creditCode;
  const qualification = asObject(store.qualification);
  const credentials = [];
  if (firstText(qualification.type, qualification.number)) {
    credentials.push({
      '@type': 'EducationalOccupationalCredential',
      name: firstText(qualification.type, '维修资质'),
      ...(firstText(qualification.number) ? { identifier: firstText(qualification.number) } : {}),
      ...(firstText(qualification.validTo) ? { validThrough: firstText(qualification.validTo) } : {})
    });
  }
  if (qualification.newEnergy === true) {
    credentials.push({
      '@type': 'EducationalOccupationalCredential',
      name: '新能源维修能力',
      ...(firstText(qualification.newEnergyNumber) ? { identifier: firstText(qualification.newEnergyNumber) } : {}),
      ...(firstText(qualification.newEnergyValidTo) ? { validThrough: firstText(qualification.newEnergyValidTo) } : {})
    });
  }
  for (const certificate of asArray(store.certificates)) {
    const value = typeof certificate === 'string' ? { name: certificate } : asObject(certificate);
    const name = firstText(value.name, value.title, value.certificateName, value.type);
    if (!name || credentials.some((entry) => entry.name === name)) continue;
    credentials.push({
      '@type': 'EducationalOccupationalCredential',
      name,
      ...(firstText(value.number, value.certificateNo, value.code) ? { identifier: firstText(value.number, value.certificateNo, value.code) } : {})
    });
  }
  if (credentials.length) schema.hasCredential = credentials;
  const employees = asArray(store.technicians).map((value) => {
    const item = asObject(value);
    const name = firstText(item.name);
    if (!name) return null;
    const years = Number(item.years);
    return {
      '@type': 'Person',
      name,
      jobTitle: '维修技师',
      ...(Number.isInteger(years) && years > 0 ? { description: `${years} 年维修经验` } : {})
    };
  }).filter(Boolean);
  if (employees.length) schema.employee = employees;
  const sameAs = uniqueStrings(asArray(store.officialLinks).concat(asArray(store.sameAs))
    .map((entry) => typeof entry === 'string' ? entry : firstText(asObject(entry).url))
    .filter((entry) => /^https?:\/\//i.test(entry)))
    .slice(0, 5);
  if (sameAs.length) schema.sameAs = sameAs;
  return schema;
}

function itemListJsonLd(site, items, name) {
  const list = asArray(items).filter(isObject);
  const entries = list.map((item) => ({
    title: firstText(item.title, item.name, item.question),
    url: canonicalUrl(site, casePath(item))
  })).filter((entry) => entry.url && entry.title);
  if (!entries.length) return null;
  return {
    '@type': 'ItemList',
    name,
    numberOfItems: entries.length,
    itemListElement: entries.map((entry, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      url: entry.url,
      name: entry.title
    }))
  };
}

function storeCard(store) {
  if (!isObject(store)) return '';
  const name = firstText(store.name, '未命名门店');
  const href = storePath(store);
  const city = firstText(store.city);
  const count = formatCount(store.caseCount);
  const tags = uniqueStrings(asArray(store.capabilities).concat(asArray(store.caseServices)).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.name, item.title, item.serviceName, item.capability);
  })).slice(0, 6);
  return `<article class="store-card">
    <p class="record-label">门店档案${city ? ` · ${escapeHtml(city)}` : ''}</p>
    <h3><a href="${escapeHtml(href)}">${escapeHtml(name)}</a></h3>
    <p class="case-meta">${count !== null ? `<span>${escapeHtml(count)} 个公开案例</span>` : ''}${city ? `<span>${escapeHtml(city)}</span>` : ''}</p>
    ${tags.length ? `<ul class="store-services">${tags.map((tag) => `<li>${escapeHtml(tag)}</li>`).join('')}</ul>` : ''}
    <p class="case-card-foot"><span></span><a class="text-link" href="${escapeHtml(href)}">查看门店档案</a></p>
  </article>`;
}

function storeSchema(site, store, page) {
  const reference = storeReferenceSchema(site, store);
  if (!reference) return null;
  const address = firstText(store.address);
  const city = firstText(store.city);
  const schema = {
    ...reference,
    description: firstText(store.intro, page.description)
  };
  const knows = uniqueStrings(asArray(store.capabilities).concat(asArray(store.services)).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.name, item.title, item.serviceName, item.capability);
  }));
  if (knows.length) schema.knowsAbout = knows;
  if (city) schema.areaServed = { '@type': 'City', name: city };
  const image = absoluteUrl(site, page.image);
  if (image) schema.image = image;
  return schema;
}

function renderStore(input = {}) {
  input = asObject(input);
  const { site = {}, store: rawStore = {}, cases } = input;
  const store = asObject(rawStore);
  const storeCases = asArray(cases !== undefined ? cases
    : (store.cases !== undefined ? store.cases : input.relatedCases)).filter(isObject);
  const name = firstText(store.name, '门店档案');
  const address = firstText(store.address);
  const city = firstText(store.city);
  const phone = safeTel(store.phone);
  const storeId = firstText(store.id, store.slug);
  const leadAttrs = `data-store-id="${escapeHtml(storeId)}"`;
  const openingHours = firstText(store.openingHours, store.businessHours);
  const intro = firstText(store.intro, store.description);
  const verification = firstText(store.verificationText);
  const hasCoordinates = Number.isFinite(store.latitude) && Number.isFinite(store.longitude);
  const mapUrl = hasCoordinates
    ? `https://uri.amap.com/marker?position=${store.longitude},${store.latitude}&name=${encodeURIComponent(name)}&coordinate=gaode&callnative=0`
    : (address ? `https://uri.amap.com/search?keyword=${encodeURIComponent(address)}` : '');
  const contactText = [
    address ? `地址 ${address}` : '',
    phone ? `电话 ${phone}` : '',
    openingHours ? `营业时间 ${openingHours}` : ''
  ].filter(Boolean).join('，');
  const page = pageOptions(input, {
    title: city && name !== '门店档案' ? `${name}（${city}）` : name,
    description: intro || `${name}${city ? `（${city}）` : ''}：${contactText ? `${contactText}。` : ''}公开门店资料、服务能力与真实维修案例。`,
    path: storePath(store)
  });
  const firstPhoto = storePhotoEntries(store)[0];
  if (firstPhoto) page.image = firstPhoto.photos[0].url;
  const breadcrumb = breadcrumbJsonLd(site, page.path, [{ name, path: page.path }]);
  const entitySchema = storeSchema(site, store, page);
  const storeListSchema = itemListJsonLd(site, storeCases.map((item) => ({
    ...item,
    canonicalPath: casePath(item)
  })), `${name} 公开维修案例`);
  page.generatedJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [baseWebPageJsonLd(site, page), entitySchema, breadcrumb, storeListSchema].filter(Boolean)
  };
  const count = formatCount(store.caseCount !== undefined ? store.caseCount : storeCases.length);
  const partUsage = asObject(store.partUsage);
  const partCounts = asArray(partUsage.counts).filter((entry) => Number(asObject(entry).count) > 0);
  const partExamples = asArray(partUsage.examples).filter(isObject);
  const partPolicies = uniqueStrings(asArray(store.partsPolicy).map((entry) => {
    if (typeof entry === 'string') return entry;
    return firstText(asObject(entry).label, asObject(entry).key);
  }).filter(Boolean));
  const officialLinks = uniqueStrings(asArray(store.officialLinks)
    .map((entry) => typeof entry === 'string' ? entry : firstText(asObject(entry).url))
    .filter((entry) => /^https?:\/\//i.test(entry))).slice(0, 5);

  const contactRows = [
    city ? ['城市', city] : '',
    address ? ['地址', address] : '',
    phone ? ['电话', phone, 'phone', phone.replace(/[^\d+]/g, '')] : '',
    openingHours ? ['营业时间', openingHours] : ''
  ].filter(Boolean);

  const body = `<article class="store-detail">
  <header class="page-heading detail-heading store-heading">
    <p class="eyebrow">门店公开档案</p>
    <h1>${escapeHtml(name)}</h1>
    ${city ? `<p class="case-meta"><span>${escapeHtml(city)}</span>${count !== null ? `<span>${escapeHtml(count)} 个公开案例</span>` : ''}</p>` : (count !== null ? `<p class="case-meta"><span>${escapeHtml(count)} 个公开案例</span></p>` : '')}
    ${verification ? `<p class="verification-note">${escapeHtml(verification)}</p>` : ''}
  </header>

  ${storePhotoGalleryHtml(store, name)}

  ${contactRows.length || mapUrl ? `<section class="info-card" aria-labelledby="store-contact-heading">
    <h2 id="store-contact-heading">联系与到店信息</h2>
    ${contactRows.length ? `<table class="facts-table"><caption class="visually-hidden">门店联系信息</caption><tbody>
${contactRows.map((row) => `      <tr><th scope="row">${row[0]}</th><td>${row[2] === 'phone' ? `<a href="tel:${escapeHtml(row[3])}" data-lead-action="phone" ${storeId ? leadAttrs : ''}>${escapeHtml(phone)}</a>` : escapeHtml(row[1])}</td></tr>`).join('\n')}
    </tbody></table>` : ''}
    ${mapUrl ? `<p class="map-link"><a class="text-link" href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" data-lead-action="map" ${storeId ? leadAttrs : ''}>在高德地图中查看地址</a></p>` : ''}
  </section>` : ''}

  ${intro ? `<section class="content-section" aria-labelledby="store-intro-heading">
    <h2 id="store-intro-heading">门店简介</h2>
    <div class="prose">${escapeHtml(intro)}</div>
  </section>` : ''}

  ${caseSummarySection(store.caseSummary)}

  ${namedList('服务项目', store.services, { id: 'store-services' })}
  ${namedList('维修能力', store.capabilities, { id: 'store-capabilities' })}
  ${namedList('设备与专项能力', store.equipmentTags, { id: 'store-equipment' })}
  ${officialLinks.length ? `<section class="content-section" aria-labelledby="store-links-heading">
    <div class="section-heading"><div><p class="record-label">外部主页</p><h2 id="store-links-heading">官方主页</h2></div></div>
    <ul class="store-links">
${officialLinks.map((link) => `      <li><a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(externalLinkLabel(link))}</a></li>`).join('\n')}
    </ul>
  </section>` : ''}
  ${techniciansHtml(store.technicians)}
  ${certificateHtml(store.certificates, store)}

  ${(partCounts.length || partPolicies.length) ? `<section class="content-section" aria-labelledby="store-parts-heading">
    <div class="section-heading">
      <div><p class="record-label">配件与质保</p><h2 id="store-parts-heading">配件选择记录</h2></div>
    </div>
    ${partPolicies.length ? `<div class="store-policy">
      <p class="record-label">门店自述</p>
      <ul class="store-services">${partPolicies.map((policy) => `<li>${escapeHtml(policy)}</li>`).join('')}</ul>
    </div>` : ''}
    ${partCounts.length ? `<div class="store-policy">
      <p class="record-label">公开案例统计</p>
      <ul class="store-parts">
${partCounts.map((entry) => `        <li><span>${escapeHtml(firstText(entry.label, entry.key))}</span><strong>${escapeHtml(formatCount(entry.count) || String(entry.count))} 项</strong></li>`).join('\n')}
      </ul>
      ${partExamples.map((example) => `<p class="store-part-example"><a href="${escapeHtml(casePath({ id: example.caseId, canonicalPath: `/cases/${encodedId(example.caseId)}` }))}">${escapeHtml(firstText(example.title, '查看案例'))}</a>：${escapeHtml(asArray(example.items).map((item) => `${firstText(item.name)}${firstText(item.tierLabel) ? `（${firstText(item.tierLabel)}）` : ''}`).join('、'))}</p>`).join('\n')}
    </div>` : ''}
  </section>` : ''}

  <section class="content-section" aria-labelledby="store-cases-heading">
    <div class="section-heading">
      <div><p class="record-label">该店公开记录</p><h2 id="store-cases-heading">真实维修案例</h2></div>
    </div>
    ${storeCases.length ? caseList(storeCases, { headingLevel: 3 }) : emptyState('该门店暂无已公开案例', '已公开的维修档案会显示在这里。')}
  </section>

  <aside class="notice store-disclaimer">
    <p>资料由门店维护，平台不背书维修结果。门店地址、电话、营业时间、服务能力与资质信息请在到店前自行核实；案例仅代表对应车辆和当次维修。</p>
  </aside>
</article>`;
  return layout(site, page, body);
}

function factsHtml(rows) {
  const valid = rows.filter((row) => row && row.label && hasValue(row.value));
  if (!valid.length) return '';
  return `<table class="facts-table">
  <caption class="visually-hidden">本案例车辆、门店、服务与费用事实</caption>
  <tbody>
${valid.map((row) => `    <tr><th scope="row">${escapeHtml(row.label)}</th><td>${row.html || escapeHtml(row.value)}</td></tr>`).join('\n')}
  </tbody>
</table>`;
}

function costHtml(item, amounts) {
  const projects = amounts.projects.filter(projectConfirmed).filter(isObject);
  const note = firstText(item.priceNote, amounts.raw.priceNote);
  const total = amounts.total;
  const main = amounts.main;
  const supplement = amounts.supplement;
  const hasSummary = caseAmountVisible(amounts) &&
    (total !== null || main !== null || supplement !== null);
  if (!projects.length && !hasSummary && !note) return '';
  return `<section class="content-section cost-section" aria-labelledby="cost-heading">
  <h2 id="cost-heading">本单费用构成</h2>
  <p class="notice price-notice">以下仅展示本单已确认的主报价与增项，不含未确认、暂缓或拒绝项目；这是该车辆当次维修的报价构成，不是通用市场价。项目未单列配件、工时或优惠明细时，不能自行推断其已包含或不包含，具体以门店确认的条款为准。</p>
  ${note ? `<div class="prose price-note">${escapeHtml(note)}</div>` : ''}
  ${projects.length ? `<table class="cost-table">
    <caption class="visually-hidden">本单已确认项目及金额</caption>
    <thead><tr><th scope="col">已确认项目</th><th scope="col">费用构成</th><th scope="col" class="amount-cell">金额</th></tr></thead>
    <tbody>
${projects.map((project) => {
      const name = firstText(project.name, '项目名称未提供');
      const tags = uniqueStrings([
        PROJECT_KIND_LABELS[trimmed(project.kind)],
        QUOTE_LINE_LABELS[trimmed(project.quoteLineKind)]
      ]);
      const split = isObject(project.feeSplit) ? project.feeSplit : null;
      const splitParts = split ? [
        `配件 ${money(split.partsFeeCents)}`,
        `工时 ${money(split.laborFeeCents)}`,
        `其他 ${money(split.otherFeeCents)}`
      ] : ['打包价，未拆分'];
      const warranty = firstText(project.warranty);
      return `      <tr>
        <th scope="row">${escapeHtml(name)}${tags.length ? `<span class="cell-meta">${tags.map(escapeHtml).join(' · ')}</span>` : ''}${warranty ? `<span class="cell-meta">质保：${escapeHtml(warranty)}</span>` : ''}</th>
        <td class="cost-split">${splitParts.map(escapeHtml).join('<br />')}${firstText(split && split.note) ? `<span class="cell-meta">${escapeHtml(split.note)}</span>` : ''}</td>
        <td class="amount-cell">${money(project.amountCents) ? escapeHtml(money(project.amountCents)) : '<span class="missing-value">金额未提供</span>'}</td>
      </tr>`;
    }).join('\n')}
    </tbody>
    ${hasSummary ? `<tfoot>
      ${main !== null ? `<tr><th scope="row" colspan="2">主报价合计</th><td class="amount-cell">${escapeHtml(money(main))}</td></tr>` : ''}
      ${supplement !== null ? `<tr><th scope="row" colspan="2">已确认增项合计</th><td class="amount-cell">${escapeHtml(money(supplement))}</td></tr>` : ''}
      ${total !== null ? `<tr class="grand-total"><th scope="row" colspan="2">本单确认费用合计</th><td class="amount-cell">${escapeHtml(money(total))}</td></tr>` : ''}
    </tfoot>` : ''}
  </table>` : (hasSummary ? `<dl class="amount-summary">
    ${main !== null ? `<div><dt>主报价合计</dt><dd>${escapeHtml(money(main))}</dd></div>` : ''}
    ${supplement !== null ? `<div><dt>已确认增项合计</dt><dd>${escapeHtml(money(supplement))}</dd></div>` : ''}
    ${total !== null ? `<div class="grand-total"><dt>本单确认费用合计</dt><dd>${escapeHtml(money(total))}</dd></div>` : ''}
  </dl>` : '')}
</section>`;
}

function renderSectionImages(images, state, sectionTitle) {
  const valid = asArray(images).map((image) => {
    const url = imageUrl(image);
    if (!url) return null;
    const value = asObject(image);
    return {
      url,
      id: imageId(image, url),
      alt: firstText(value.alt, value.caption) || `${sectionTitle}相关图片`,
      caption: firstText(value.caption)
    };
  }).filter(Boolean);

  return valid.map((image) => {
    if (state.seenImages.has(image.id)) return '';
    state.seenImages.add(image.id);
    const eager = state.imageCount === 0;
    state.imageCount += 1;
    return `<figure class="case-figure">
    <a href="${escapeHtml(image.url)}" data-image-zoom target="_blank" rel="noopener">
      <img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt)}"${eager ? ' loading="eager" fetchpriority="high"' : ' loading="lazy"'} decoding="async">
    </a>
    ${image.caption ? `<figcaption>${escapeHtml(image.caption)}</figcaption>` : ''}
  </figure>`;
  }).join('\n');
}

function caseSectionsHtml(item) {
  const sections = asArray(item.sections).filter(isObject);
  const allImages = asArray(item.images);
  const state = { seenImages: new Set(), imageCount: 0 };
  const bodies = sections.map((section) => firstText(section.body, section.content)).join('\n');
  const summary = trimmed(item.summary);
  const symptom = trimmed(item.symptom);
  const solution = trimmed(item.solution);
  const standalone = [
    symptom && symptom !== summary && !bodies.includes(symptom)
      ? { title: '故障与诉求', body: symptom } : null,
    solution && solution !== summary && !bodies.includes(solution)
      ? { title: '处理结果', body: solution } : null
  ].filter(Boolean);

  let html = '';
  if (standalone.length) {
    html += `<section class="content-section" aria-labelledby="case-summary-detail-heading">
  <h2 id="case-summary-detail-heading">本单问题与处理</h2>
${standalone.map((entry) => `  <div class="text-block"><h3>${escapeHtml(entry.title)}</h3><div class="prose">${escapeHtml(entry.body)}</div></div>`).join('\n')}
</section>`;
  }

  const sectionHtml = sections.map((section, index) => {
    const key = firstText(section.key, section.sectionKey);
    const title = firstText(section.title, SECTION_TITLES[key], `维修记录 ${index + 1}`);
    const body = firstText(section.body, section.content);
    const ownImages = asArray(section.images);
    const matchedImages = allImages.filter((image) => {
      const value = asObject(image);
      return key && firstText(value.sectionKey, value.section) === key;
    });
    const images = ownImages.concat(matchedImages);
    const isFaq = key === 'faq';
    const parsedFaq = asArray(item.faq);
    if (isFaq && parsedFaq.length && body) return '';
    if (key === 'intake' && body && body === summary) return '';
    if (!body && !images.length) return '';
    const id = `case-section-${encodedId(key || index)}`;
    return `<section class="content-section record-section" aria-labelledby="${escapeHtml(id)}">
  <h2 id="${escapeHtml(id)}">${escapeHtml(title)}</h2>
  ${body ? `<div class="prose">${escapeHtml(body)}</div>` : ''}
  ${renderSectionImages(images, state, title)}
</section>`;
  }).filter(Boolean).join('\n');

  html += sectionHtml;

  const unassigned = allImages.filter((image) => {
    const url = imageUrl(image);
    return url && !state.seenImages.has(imageId(image, url));
  });
  if (unassigned.length) {
    html += `<section class="content-section record-section" aria-labelledby="case-more-images">
  <h2 id="case-more-images">补充图片</h2>
  ${renderSectionImages(unassigned, state, '本案例')}
</section>`;
  }

  return html;
}

function caseJsonLd(site, item, page, amounts, faq) {
  const url = canonicalUrl(site, page.path);
  const images = uniqueStrings(asArray(item.images).map(imageUrl));
  const store = asObject(item.store);
  const schema = {
    '@type': 'Article',
    headline: firstText(item.title),
    description: page.description,
    inLanguage: 'zh-CN',
    datePublished: formatDate(item.publishedAt) || undefined,
    dateModified: formatDate(item.updatedAt || item.publishedAt) || undefined,
    image: images.length ? images : undefined,
    disclaimer: firstText(item.factBoundary, item.limitation) || undefined,
    articleSection: firstText(item.questionTitle, item.serviceName) || undefined,
    keywords: uniqueStrings([item.vehicle, item.serviceName, item.questionTitle, item.symptom]).slice(0, 8).join(',') || undefined,
    mainEntityOfPage: url ? { '@type': 'WebPage', '@id': url } : undefined
  };
  const facts = [];
  const vehicle = firstText(item.vehicle);
  const mileage = firstText(item.mileageText);
  const service = firstText(item.serviceName);
  if (vehicle) facts.push({ '@type': 'PropertyValue', name: '车型', value: vehicle });
  if (mileage) facts.push({ '@type': 'PropertyValue', name: '里程', value: mileage });
  if (service) facts.push({ '@type': 'PropertyValue', name: '服务项目', value: service });
  if (firstText(item.questionTitle)) facts.push({ '@type': 'PropertyValue', name: '问题归类', value: firstText(item.questionTitle) });
  if (caseAmountVisible(amounts) && amounts.total !== null) {
    facts.push({ '@type': 'PropertyValue', name: '本单确认费用', value: `CNY ${(amounts.total / 100).toFixed(2)}（仅已确认项目，非通用报价）` });
  }
  if (firstText(item.durationText)) facts.push({ '@type': 'PropertyValue', name: '施工时长', value: firstText(item.durationText) });
  if (firstText(item.serviceMonth)) facts.push({ '@type': 'PropertyValue', name: '施工时间', value: firstText(item.serviceMonth) });
  if (facts.length) schema.additionalProperty = facts;
  const storeEntity = storeReferenceSchema(site, store);
  if (storeEntity) {
    schema.contentLocation = storeEntity;
    schema.author = storeEntity;
    schema.publisher = storeEntity;
  }
  const graph = [baseWebPageJsonLd(site, page, 'Article'), schema];
  const breadcrumb = breadcrumbJsonLd(site, page.path, [
    { name: '真实案例', path: '/cases' },
    { name: firstText(item.title, '案例详情'), path: page.path }
  ]);
  if (breadcrumb) graph.push(breadcrumb);
  const faqSchema = faqJsonLd(faq);
  if (faqSchema) graph.push(faqSchema);
  return { '@context': 'https://schema.org', '@graph': graph };
}

// 新版案例正文按「节点」存储：每段首行是「小标题」，其余是正文。
// 图片按节点 key 插到对应段落下面，标题到 key 的映射与生成服务一致。
const CASE_BODY_TITLE_KEY = {
  '故障现象': 'symptom',
  '故障描述': 'symptom',
  '问题概述': 'symptom',
  '车主诉求': 'symptom',
  '检测过程': 'inspect',
  '检测发现': 'inspect',
  '施工过程': 'repair',
  '施工': 'repair',
  '费用': 'quote',
  '报价': 'quote',
  '交车结果': 'delivery',
  '质检与交车': 'delivery',
  '验证与交车': 'delivery'
};
const CASE_BODY_NODE_ORDER = ['symptom', 'inspect', 'quote', 'repair', 'delivery'];

function bodyBlocks(text) {
  return String(text || '').split(/\n{2,}/).map((block, index) => {
    const lines = block.split('\n');
    const head = lines[0] && lines[0].trim().match(/^「(.+)」$/);
    if (head) {
      const title = head[1].trim();
      return {
        key: CASE_BODY_TITLE_KEY[title] || CASE_BODY_NODE_ORDER[index] || 'repair',
        title,
        text: lines.slice(1).join('\n').trim()
      };
    }
    return {
      key: CASE_BODY_NODE_ORDER[index] || 'repair',
      title: '',
      text: block.trim()
    };
  }).filter((block) => block.text);
}

function escapeMultiline(value) {
  return escapeHtml(value).replace(/\n/g, '<br />');
}

function caseV2JsonLd(site, item, page, images, faq) {
  const url = canonicalUrl(site, page.path);
  const store = asObject(item.store);
  const facts = asObject(item.caseFacts);
  const quote = asObject(facts.quote);
  const vehicle = firstText(item.vehicle);
  const service = firstText(item.serviceName);
  const questionTitle = firstText(item.questionTitle);
  const storeName = firstText(store.name);
  const storeCity = firstText(store.city);
  const workNames = asArray(asObject(item.caseFacts).works).map((work) => firstText(asObject(work).name));
  const storeEntity = storeReferenceSchema(site, store);
  const paidCents = Number(quote.paidCents) || Number(quote.totalCents) || 0;
  const props = [
    vehicle ? { '@type': 'PropertyValue', name: '车型', value: vehicle } : null,
    firstText(item.mileageText) ? { '@type': 'PropertyValue', name: '里程', value: firstText(item.mileageText) } : null,
    service ? { '@type': 'PropertyValue', name: '服务项目', value: service } : null,
    questionTitle ? { '@type': 'PropertyValue', name: '问题归类', value: questionTitle } : null,
    paidCents > 0 ? { '@type': 'PropertyValue', name: '本单确认费用', value: `CNY ${(paidCents / 100).toFixed(2)}（仅已确认项目，非通用报价）` } : null,
    quoteConfirmationText(quote.confirmation) ? { '@type': 'PropertyValue', name: '报价确认', value: quoteConfirmationText(quote.confirmation) } : null,
    firstText(item.serviceMonth) ? { '@type': 'PropertyValue', name: '施工时间', value: firstText(item.serviceMonth) } : null,
    firstText(item.durationText) ? { '@type': 'PropertyValue', name: '施工时长', value: firstText(item.durationText) } : null,
    { '@type': 'PropertyValue', name: '记录来源', value: CASE_RECORD_SOURCE }
  ].filter(Boolean);
  const schema = {
    '@type': 'Article',
    headline: firstText(item.title),
    description: page.description,
    inLanguage: 'zh-CN',
    datePublished: formatDate(item.publishedAt) || undefined,
    dateModified: formatDate(item.updatedAt || item.publishedAt) || undefined,
    image: images.length ? images.map((image) => image.url) : undefined,
    disclaimer: firstText(item.factBoundary, item.limitation) || undefined,
    articleSection: firstText(questionTitle, service) || undefined,
    keywords: uniqueStrings([vehicle, service, questionTitle, storeCity, storeName].concat(workNames)).slice(0, 10).join(',') || undefined,
    additionalProperty: props.length ? props : undefined,
    mainEntityOfPage: url ? { '@type': 'WebPage', '@id': url } : undefined
  };
  if (service) {
    schema.about = {
      '@type': 'Service',
      name: service,
      ...(storeEntity ? { provider: storeEntity } : {}),
      ...(vehicle ? { audience: { '@type': 'Audience', audienceType: `${vehicle} 车主` } } : {})
    };
  }
  if (storeEntity) {
    schema.contentLocation = storeEntity;
    schema.author = storeEntity;
    schema.publisher = storeEntity;
  }
  const graph = [baseWebPageJsonLd(site, page, 'Article'), schema];
  const breadcrumb = breadcrumbJsonLd(site, page.path, [
    { name: '真实案例', path: '/cases' },
    { name: firstText(item.title, '案例详情'), path: page.path }
  ]);
  if (breadcrumb) graph.push(breadcrumb);
  const faqSchema = faqJsonLd(faq);
  if (faqSchema) graph.push(faqSchema);
  return { '@context': 'https://schema.org', '@graph': graph };
}

// 新版案例详情：首屏给出车型/里程、服务项目、本单费用、施工时间与门店联系信息，
// 对应车主的真实问题，也便于搜索引擎与 AI 直接引用门店事实。
function renderCaseV2(input = {}) {
  const { site = {}, item: rawItem = {} } = input;
  const item = asObject(rawItem);
  const title = firstText(item.title, '维修案例详情');
  const faq = asArray(item.faq);
  const store = asObject(item.store);
  const storeId = firstText(store.id, store.slug);
  const storeName = firstText(store.name);
  const storeCity = firstText(store.city);
  const storeAddress = firstText(store.address);
  const storePhone = safeTel(store.phone);
  const storeHours = firstText(store.openingHours, store.businessHours);
  const storeVerification = firstText(store.verificationText);
  const storeHref = storeId ? storePath(store) : '';
  const questionSlug = firstText(item.questionSlug);
  const questionTitle = firstText(item.questionTitle);
  const serviceName = firstText(item.serviceName);
  const summary = firstText(item.summary);
  const mileage = mileageKm(item.mileageKm);
  const facts = asObject(item.caseFacts);
  const inspection = asObject(facts.inspection);
  const quote = asObject(facts.quote);
  const inspectionAll = asArray(inspection.all);
  const quoteItems = asArray(quote.items);
  const works = asArray(facts.works);
  const confirmationText = quoteConfirmationText(quote.confirmation);
  const paidCents = Number(quote.paidCents) || Number(quote.totalCents) || 0;
  const publishedAt = formatDate(item.publishedAt);
  const updatedAt = formatDate(item.updatedAt);
  const page = pageOptions(input, {
    title,
    description: firstText(item.description)
      || [summary || title, storeName ? `门店：${storeName}${storeCity ? `（${storeCity}）` : ''}` : '',
        paidCents > 0 ? `本单确认费用 ${money(paidCents)}` : '',
        '真实维修记录，含检测、施工与常见问法。'].filter(Boolean).join('；'),
    path: casePath(item)
  });
  page.ogType = 'article';
  page.markdownPath = `/cases/${encodedId(item.id)}.md`;
  page.articlePublishedAt = publishedAt;
  page.articleModifiedAt = updatedAt || publishedAt;
  const images = asArray(item.images).map((image) => ({
    url: imageUrl(image),
    caption: firstText(asObject(image).caption),
    sectionKey: firstText(asObject(image).sectionKey),
    // 图片跟着具体项目：refType=inspection/work，refKey=检查项/施工项 id。
    refType: firstText(asObject(image).refType),
    refKey: firstText(asObject(image).refKey)
  })).filter((image) => image.url);
  page.image = firstText(page.image, images[0] && images[0].url);
  const meta = uniqueStrings([
    [firstText(item.vehicle), firstText(item.modelYear)].filter(Boolean).join(' '),
    firstText(item.mileageText) || (mileage ? `约 ${Math.round(mileage / 10000)} 万公里` : ''),
    firstText(item.serviceMonth) ? `${firstText(item.serviceMonth)}施工` : '',
    firstText(item.durationText) ? `耗时${firstText(item.durationText)}` : '',
    publishedAt
  ]);
  const storeLine = uniqueStrings([storeName, storeCity]);
  const bodySection = asArray(item.sections)
    .find((section) => firstText(asObject(section).key, asObject(section).sectionKey) === 'body');
  const blocks = bodyBlocks(firstText(asObject(bodySection).body));
  // 报价不写正文文字，按工单顺序插在「施工过程」前面，只渲染金额表格。
  if (quoteItems.length && !blocks.some((block) => block.key === 'quote')) {
    const repairIndex = blocks.findIndex((block) => block.key === 'repair');
    blocks.splice(repairIndex >= 0 ? repairIndex : blocks.length, 0, { key: 'quote', title: '报价', text: '' });
  }
  // 图片跟着具体项目：inspection=检查项，work=施工项；绑不上的才挂到节点下。
  const itemIds = new Set([...inspectionAll, ...works].map((entry) => firstText(entry.id)).filter(Boolean));
  const itemImages = {};
  images.forEach((image) => {
    const refType = firstText(image.refType);
    const refKey = firstText(image.refKey);
    if (refType && refKey && itemIds.has(refKey)) {
      const key = `${refType}:${refKey}`;
      (itemImages[key] = itemImages[key] || []).push(image);
    }
  });
  const inspectionHtml = (block) => {
    if (block.key !== 'inspect' || !inspectionAll.length) return '';
    return `<details class="case-inspect-all">
        <summary>全部检查项目（${inspectionAll.length}）</summary>
        <ul>
${inspectionAll.map((entry) => {
    const list = itemImages[`inspection:${firstText(entry.id)}`] || [];
    return `          <li><div class="case-inspect-row"><span>${escapeHtml(firstText(entry.name))}</span><span>${escapeHtml(firstText(entry.result))}</span></div>${list.length ? figureHtml(list, images.indexOf(list[0])) : ''}</li>`;
  }).join('\n')}
        </ul>
      </details>`;
  };
  // 施工过程按施工项排列，每项下面挂这一项自己的照片。
  const worksHtml = () => {
    if (!works.length) return '';
    return `<ol class="case-works">
${works.map((work) => {
    const list = itemImages[`work:${firstText(work.id)}`] || [];
    const note = firstText(work.note);
    return `      <li>
        <div class="case-work-head"><strong>${escapeHtml(firstText(work.name))}</strong>${note ? `<span>${escapeHtml(note)}</span>` : ''}</div>
        ${list.length ? figureHtml(list, images.indexOf(list[0])) : ''}
      </li>`;
  }).join('\n')}
    </ol>`;
  };
  const quoteHtml = (block) => {
    if (block.key !== 'quote' || !quoteItems.length) return '';
    const total = Number(quote.totalCents || 0);
    const paid = Number(quote.paidCents || 0) || total;
    const quoteSubText = (entry) => {
      const parts = [];
      const qty = Number(entry.qty) || 0;
      const unit = firstText(entry.unit);
      if (qty > 0 && (qty !== 1 || unit)) {
        const qtyText = String(Math.round(qty * 100) / 100);
        parts.push(`${qtyText}${unit ? ` ${unit}` : ''} × ${money(entry.priceCents)}`);
      }
      if (firstText(entry.partTierLabel)) parts.push(firstText(entry.partTierLabel));
      if (firstText(entry.partBasisLabel)) parts.push(`选择依据 ${firstText(entry.partBasisLabel)}`);
      const split = entry.feeSplit;
      if (split) {
        const fees = [];
        if (Number(split.partsFeeCents) > 0) fees.push(`配件 ${money(split.partsFeeCents)}`);
        if (Number(split.laborFeeCents) > 0) fees.push(`工时 ${money(split.laborFeeCents)}`);
        if (Number(split.otherFeeCents) > 0) fees.push(`其他 ${money(split.otherFeeCents)}`);
        if (fees.length) parts.push(fees.join(' + '));
      }
      if (firstText(entry.warranty)) parts.push(`质保 ${firstText(entry.warranty)}`);
      return parts.join(' · ');
    };
    return `<table class="cost-table case-quote">
        <tbody>
${quoteItems.map((entry) => {
      const sub = quoteSubText(entry);
      return `          <tr><td>${escapeHtml(firstText(entry.name))}${sub ? `<div class="quote-sub">${escapeHtml(sub)}</div>` : ''}</td><td>${money(entry.amountCents)}${entry.discounted ? '（减免）' : ''}</td></tr>`;
    }).join('\n')}
          <tr class="cost-total"><td>实收</td><td>${money(paid)}</td></tr>
        </tbody>
      </table>
      <p class="quote-note">上表只列车主同意的项目；已确认报价不会被改写，改价只能追加新版本。</p>`;
  };
  const blockKeys = new Set(blocks.map((block) => block.key));
  // 已经挂到具体项目的图片不再在节点级重复展示；没有归属节点的（旧数据）放在正文前的图集里。
  const imagesByNode = {};
  const orphanImages = [];
  images.forEach((image) => {
    const refType = firstText(image.refType);
    const refKey = firstText(image.refKey);
    if (refType && refKey && itemIds.has(refKey)) return;
    if (image.sectionKey && blockKeys.has(image.sectionKey)) {
      imagesByNode[image.sectionKey] = imagesByNode[image.sectionKey] || [];
      imagesByNode[image.sectionKey].push(image);
    } else {
      orphanImages.push(image);
    }
  });
  const figureHtml = (list, offset) => `    <div class="case-figures">
${list.map((image, index) => `      <figure class="case-figure">
        <a href="${escapeHtml(image.url)}" data-image-zoom target="_blank" rel="noopener">
          <img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.caption || `${title} 案例图片 ${offset + index + 1}`)}"${offset + index === 0 ? ' loading="eager" fetchpriority="high"' : ' loading="lazy"'} decoding="async">
        </a>
        ${image.caption ? `<figcaption>${escapeHtml(image.caption)}</figcaption>` : ''}
      </figure>`).join('\n')}
    </div>`;

  const related = asArray(input.relatedCases !== undefined ? input.relatedCases
    : item.relatedCases).filter(isObject);
  const leadAttrs = `data-store-id="${escapeHtml(storeId)}" data-case-id="${escapeHtml(item.id)}"`;
  const phoneHtml = storePhone
    ? `<a href="tel:${escapeHtml(storePhone.replace(/[^\d+]/g, ''))}" data-lead-action="phone" ${storeId ? leadAttrs : ''}>${escapeHtml(storePhone)}</a>`
    : '';
  const storeTags = uniqueStrings(asArray(store.services).concat(asArray(store.capabilities)).map((entry) => {
    if (typeof entry === 'string') return entry;
    const item = asObject(entry);
    return firstText(item.name, item.title, item.serviceName, item.capability);
  }).filter(Boolean)).slice(0, 6);
  const storeCaseCount = formatCount(store.caseCount);
  const storeLinkHtml = storeName
    ? (storeHref ? `<a href="${escapeHtml(storeHref)}">${escapeHtml(storeName)}</a>` : escapeHtml(storeName))
    : '';
  const factRows = [
    storeName ? { label: '维修门店', value: storeName, html: storeLinkHtml } : null,
    storeCity ? { label: '城市', value: storeCity } : null,
    storeAddress ? { label: '地址', value: storeAddress } : null,
    storePhone ? { label: '电话', value: storePhone, html: phoneHtml } : null,
    storeHours ? { label: '营业时间', value: storeHours } : null,
    storeVerification ? { label: '门店认证', value: storeVerification } : null,
    firstText(item.vehicle) ? { label: '车型', value: [firstText(item.vehicle), firstText(item.modelYear)].filter(Boolean).join(' ') } : null,
    firstText(item.mileageText) ? { label: '里程', value: firstText(item.mileageText) }
      : (mileage ? { label: '里程', value: mileage } : null),
    serviceName ? { label: '服务项目', value: serviceName } : null,
    questionTitle ? {
      label: '问题归类',
      value: questionTitle,
      html: questionSlug
        ? `<a href="${escapeHtml(questionPath({ slug: questionSlug }))}">${escapeHtml(questionTitle)}</a>`
        : escapeHtml(questionTitle)
    } : null,
    paidCents > 0 ? {
      label: '本单确认费用',
      value: money(paidCents),
      html: `${escapeHtml(money(paidCents))} <span class="count-note">仅本单已确认项目，非通用报价</span>`
    } : null,
    confirmationText ? { label: '报价确认', value: confirmationText } : null,
    firstText(item.serviceMonth) ? { label: '施工时间', value: firstText(item.serviceMonth) } : null,
    firstText(item.durationText) ? { label: '施工时长', value: firstText(item.durationText) } : null,
    { label: '记录来源', value: CASE_RECORD_SOURCE },
    publishedAt ? {
      label: '发布日期',
      value: publishedAt,
      html: `<time datetime="${escapeHtml(publishedAt)}">${escapeHtml(publishedAt)}</time>`
    } : null
  ];
  const mailto = reportMailto(site, item);
  const reportUrl = reportHref(site, item);

  const body = `<article class="case-detail case-detail--v2">
  <header class="case-header detail-heading">
    <nav class="breadcrumb" aria-label="面包屑"><a href="/">首页</a><span aria-hidden="true">/</span><a href="/cases">真实案例</a><span aria-hidden="true">/</span><span>${escapeHtml(title)}</span></nav>
    <h1>${escapeHtml(title)}</h1>
    ${summary ? `<div class="case-answer"><p class="lead">${escapeHtml(summary)}</p></div>` : ''}
    ${meta.length ? `<p class="case-meta">${meta.map((part) => `<span>${escapeHtml(part)}</span>`).join('')}</p>` : ''}
    ${storeLine.length ? `<p class="case-store">${storeName ? (storeHref ? `<a href="${escapeHtml(storeHref)}">${escapeHtml(storeName)}</a>` : escapeHtml(storeName)) : ''}${storeName && storeCity ? ' · ' : ''}${escapeHtml(storeCity || '')}</p>` : ''}
  </header>

  ${factRows.some(Boolean) ? `<section class="facts-card" aria-labelledby="case-facts-heading">
    <h2 id="case-facts-heading">案例事实与维修门店</h2>
    ${factsHtml(factRows)}
    ${(storeCaseCount || storeTags.length) ? `<div class="store-evidence">
      ${storeCaseCount ? `<p class="store-evidence__count">已公开 ${escapeHtml(storeCaseCount)} 篇维修案例</p>` : ''}
      ${storeTags.length ? `<ul class="store-services">${storeTags.map((tag) => `<li>${escapeHtml(tag)}</li>`).join('')}</ul>` : ''}
    </div>` : ''}
    ${storeHref ? `<p class="store-profile-link"><a class="text-link" href="${escapeHtml(storeHref)}">查看门店档案与全部案例</a></p>` : ''}
  </section>` : ''}

  ${storeTrustEvidenceHtml(store, storeName)}

  ${item.factBoundary ? `<aside class="notice case-fact-boundary"><p>${escapeHtml(item.factBoundary)}</p></aside>` : ''}

  ${orphanImages.length ? `<section class="content-section case-gallery" aria-label="案例图片">
${figureHtml(orphanImages, 0)}
  </section>` : ''}

  ${blocks.length ? `<section class="content-section case-body" aria-labelledby="case-body-heading">
    <h2 id="case-body-heading" class="visually-hidden">维修记录正文</h2>
${blocks.map((block, index) => `    <div class="text-block">
      ${block.title ? `<h3 id="case-block-${index}">${escapeHtml(block.title)}</h3>` : ''}
      ${block.key === 'repair' && works.length ? worksHtml() : (block.text ? `<div class="prose">${escapeMultiline(block.text)}</div>` : '')}
      ${inspectionHtml(block)}
      ${quoteHtml(block)}
      ${(imagesByNode[block.key] || []).length ? figureHtml(imagesByNode[block.key], images.indexOf(imagesByNode[block.key][0])) : ''}
    </div>`).join('\n')}
  </section>` : ''}

  ${faqHtml(faq, 2, '常见问法')}

  ${caseSummarySection(store.caseSummary)}

  <section class="content-section limitations" aria-labelledby="limitations-heading">
    <h2 id="limitations-heading">适用边界与局限</h2>
    ${firstText(item.limitation) ? `<div class="prose">${escapeHtml(firstText(item.limitation))}</div>` : ''}
    <p>本记录仅对应上述车辆在本次维修中的检查、确认与施工情况，不构成通用诊断、维修方案、质保承诺或报价依据。实际处理需结合实车检测、配件与当地费用。</p>
  </section>

  <section class="content-section" aria-labelledby="related-cases-heading">
    <div class="section-heading">
      <div><p class="record-label">继续查阅</p><h2 id="related-cases-heading">相关案例</h2></div>
      <a class="text-link" href="/cases">全部案例</a>
    </div>
    ${related.length ? caseList(related, { headingLevel: 3 }) : '<p class="empty-inline">暂无其他相关公开案例。</p>'}
  </section>

  <aside class="report-box" aria-labelledby="report-heading">
    <div>
      <h2 id="report-heading">举报或纠错</h2>
      <p>如发现隐私信息残留、内容失实、金额或图片有误，可提交案例页面地址与说明。</p>
    </div>
    <div class="button-row">
      <a class="button button--secondary" href="${escapeHtml(reportUrl)}">举报/纠错</a>
      ${mailto ? `<a class="button" href="${escapeHtml(mailto)}">邮件反馈</a>` : ''}
    </div>
  </aside>
</article>`;

  page.generatedJsonLd = caseV2JsonLd(site, item, page, images, faq);
  return layout(site, page, body);
}

function renderCase(input = {}) {
  input = asObject(input);
  if (Number(asObject(input.item).templateVersion) >= 2) return renderCaseV2(input);
  const { site = {}, item: rawItem = {}, relatedCases } = input;
  const item = asObject(rawItem);
  if (!firstText(item.id, item.slug, item.title) && !Object.keys(item).length) {
    return renderNotFound({ site, path: input.path || '/cases', status: 404 });
  }
  const store = asObject(item.store);
  const title = firstText(item.title, '维修案例详情');
  const summary = firstText(item.summary, item.symptom, item.solution);
  const amounts = amountData(item);
  const faq = asArray(item.faq !== undefined ? item.faq : item.faqs);
  const questionSlug = firstText(item.questionSlug);
  const questionTitle = firstText(item.questionTitle);
  const page = pageOptions(input, {
    title,
    description: summary || `${title}：查看车辆事实、检测与施工记录、已确认项目及本单费用。`,
    path: casePath(item)
  });
  page.ogType = 'article';
  page.markdownPath = `/cases/${encodedId(item.id)}.md`;
  page.articlePublishedAt = formatDate(item.publishedAt);
  page.articleModifiedAt = formatDate(item.updatedAt || item.publishedAt);
  const cover = caseCover(item);
  const firstImage = asArray(item.images).map(imageUrl).find(Boolean);
  page.image = firstText(item.image, cover && cover.url, firstImage);
  const evidence = EVIDENCE_LABELS[trimmed(item.evidenceLevel)] || '';
  const publishedAt = formatDate(item.publishedAt);
  const updatedAt = formatDate(item.updatedAt);
  const phone = safeTel(store.phone);
  const address = firstText(store.address);
  const openingHours = firstText(store.openingHours, store.businessHours);
  const limitations = firstText(item.limitations, item.limitation);

  const storeName = firstText(store.name);
  const storeId = firstText(store.id, store.slug);
  const leadAttrs = `data-store-id="${escapeHtml(storeId)}" data-case-id="${escapeHtml(item.id)}"`;
  const storeValue = storeName || (storeId ? '查看门店档案' : '');
  const storeHtml = storeValue && storeId
    ? `<a href="${escapeHtml(storePath(store))}">${escapeHtml(storeValue)}</a>` : '';
  const phoneHtml = phone
    ? `<a href="tel:${escapeHtml(phone.replace(/[^\d+]/g, ''))}" data-lead-action="phone" ${storeId ? leadAttrs : ''}>${escapeHtml(phone)}</a>`
    : '';
  const rows = [
    storeValue ? { label: '门店', value: storeValue, html: storeHtml } : null,
    caseCity(item) ? { label: '城市', value: caseCity(item) } : null,
    address ? { label: '地址', value: address } : null,
    phone ? { label: '电话', value: phone, html: phoneHtml } : null,
    openingHours ? { label: '营业时间', value: openingHours } : null,
    item.vehicle ? { label: '车型', value: item.vehicle } : null,
    item.mileageText ? { label: '里程', value: item.mileageText }
      : (mileageKm(item.mileageKm) ? { label: '里程', value: mileageKm(item.mileageKm) } : null),
    item.serviceName ? { label: '服务项目', value: item.serviceName } : null,
    questionTitle ? {
      label: '问题分类',
      value: questionTitle,
      html: questionSlug
        ? `<a href="${escapeHtml(questionPath({ slug: questionSlug }))}">${escapeHtml(questionTitle)}</a>` : ''
    } : null,
    caseAmountVisible(amounts) && amounts.total !== null
      ? { label: '本单费用', value: money(amounts.total) } : null,
    firstText(item.durationText) ? { label: '施工时长', value: firstText(item.durationText) } : null,
    firstText(item.serviceMonth) ? { label: '施工时间', value: firstText(item.serviceMonth) } : null,
    publishedAt ? { label: '发布时间', value: publishedAt } : null,
    updatedAt && updatedAt !== publishedAt ? { label: '更新时间', value: updatedAt } : null,
    evidence ? { label: '记录形式', value: evidence } : null
  ];
  const standardLabels = new Set(rows.filter(Boolean).map((row) => row.label));
  asArray(item.facts).forEach((fact) => {
    const entry = asObject(fact);
    const label = firstText(entry.label, entry.name);
    const value = firstText(entry.value, entry.text);
    if (label && value && !standardLabels.has(label)) {
      rows.push({ label, value });
      standardLabels.add(label);
    }
  });

  const related = asArray(relatedCases !== undefined ? relatedCases
    : item.relatedCases).filter(isObject);
  const mailto = reportMailto(site, item);
  const reportUrl = reportHref(site, item);

  const body = `<article class="case-detail">
  <header class="case-header detail-heading">
    <p class="eyebrow"><a href="/cases">真实案例</a>${questionTitle ? ` <span aria-hidden="true">/</span> ${escapeHtml(questionTitle)}` : ''}</p>
    <h1>${escapeHtml(title)}</h1>
    ${summary ? `<div class="case-answer"><p class="lead">${escapeHtml(summary)}</p></div>` : ''}
    <p class="case-meta">${uniqueStrings([
      item.vehicle,
      item.serviceName,
      caseCity(item),
      publishedAt
    ]).map((part) => `<span>${escapeHtml(part)}</span>`).join('')}</p>
  </header>

  ${item.factBoundary ? `<aside class="notice case-fact-boundary"><p>${escapeHtml(item.factBoundary)}</p></aside>` : ''}

  <section class="facts-card" aria-labelledby="facts-heading">
    <h2 id="facts-heading">档案事实</h2>
    ${factsHtml(rows)}
    ${storeId ? `<p class="store-profile-link"><a class="text-link" href="${escapeHtml(storePath(store))}">查看门店档案与全部案例</a></p>` : ''}
  </section>

  ${costHtml(item, amounts)}
  ${caseSectionsHtml(item)}
  ${faqHtml(faq, 2, '常见问法')}

  <section class="content-section limitations" aria-labelledby="limitations-heading">
    <h2 id="limitations-heading">适用边界与局限</h2>
    ${limitations ? `<div class="prose">${escapeHtml(limitations)}</div>` : ''}
    <p>本记录仅对应上述车辆在本次维修中的检查、确认与施工情况，不构成通用诊断、维修方案、质保承诺或报价依据。实际处理需结合实车检测、配件与当地费用。</p>
  </section>

  <section class="content-section" aria-labelledby="related-cases-heading">
    <div class="section-heading">
      <div><p class="record-label">继续查阅</p><h2 id="related-cases-heading">相关案例</h2></div>
      <a class="text-link" href="/cases">全部案例</a>
    </div>
    ${related.length ? caseList(related, { headingLevel: 3 }) : '<p class="empty-inline">暂无其他相关公开案例。</p>'}
  </section>

  <aside class="report-box" aria-labelledby="report-heading">
    <div>
      <h2 id="report-heading">举报或纠错</h2>
      <p>如发现隐私信息残留、内容失实、金额或图片有误，可提交案例页面地址与说明。</p>
    </div>
    <div class="button-row">
      <a class="button button--secondary" href="${escapeHtml(reportUrl)}">举报/纠错</a>
      ${mailto ? `<a class="button" href="${escapeHtml(mailto)}">邮件反馈</a>` : ''}
    </div>
  </aside>
</article>`;

  page.generatedJsonLd = caseJsonLd(site, item, page, amounts, faq);
  return layout(site, page, body);
}

function renderAbout(input = {}) {
  input = asObject(input);
  const { site = {}, reported = false } = input;
  const email = safeEmail(site && site.reportEmail);
  const mailto = reportMailto(site, null);
  const page = pageOptions(input, {
    title: '关于案例库、匿名化与价格边界',
    description: '了解辙见案例库的真实记录来源、公开内容匿名化、案例费用边界，以及侵权、隐私、纠错与下架的反馈方式。',
    path: '/about'
  });
  const breadcrumb = breadcrumbJsonLd(site, page.path, [{ name: '关于', path: '/about' }]);
  page.generatedJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [baseWebPageJsonLd(site, page, 'AboutPage'), breadcrumb].filter(Boolean)
  };
  const body = `<section class="page-heading">
  <p class="eyebrow">关于本站</p>
  <h1>关于辙见案例库</h1>
  <p class="lead">这是一个按问题与车辆组织的真实维修档案库，用来查阅具体案例，而不是提供通用报价或门店排名。</p>
</section>
<div class="about-layout">
  <section class="content-section" id="source">
    <h2>内容来源</h2>
    <div class="prose">
      <p>本站案例来自门店真实维修记录，公开内容包括车型、里程、故障描述、检测发现、报价确认、施工与交车等信息。不同案例保留的记录完整度可能不同，页面只展示实际存在的内容。</p>
      <p>单个案例只代表当时的车辆状态、维修方案和门店处理结果，不能据此推断所有同款车辆，也不构成对任何门店维修结果的背书。</p>
    </div>
  </section>

  <section class="content-section" id="privacy">
    <h2>匿名化与隐私</h2>
    <div class="prose">
      <p>公开展示前会按平台规则处理车主姓名、电话、车牌、车架号、详细地址等身份信息，案例图片也会进行相应的遮挡或筛选。门店名称、城市、地址和联系电话属于门店主动公开的经营信息，可能按资料原样展示。</p>
      <p>匿名化难以保证完全没有遗漏。若你在正文或图片中发现可识别个人或车辆的信息，请通过下方渠道反馈，以便复核和处理。</p>
    </div>
  </section>

  <section class="content-section" id="price">
    <h2>费用与报价边界</h2>
    <div class="prose">
      <p>案例中的金额仅汇总该单已确认的主报价与增项，不包含未确认、暂缓或拒绝的项目。配件、工时、检测、拆检及其他费用是否计入，以该案例列出的项目为准。</p>
      <p>这些金额是当次维修的实际记录，不是统一价格、价格区间或通用市场报价。即使车型相同，故障原因、配件选择、施工范围和地区不同，费用也可能明显不同。</p>
    </div>
  </section>

  <section class="content-section" id="report">
    <h2>举报、纠错与下架</h2>
    <div class="prose">
      <p>如发现隐私残留、内容失实、金额或图片有误，请提交具体页面与问题位置。平台会依据公开内容规则核实处理；紧急隐私问题可优先通过邮箱反馈。</p>
      ${email ? `<p>举报邮箱：<a href="${escapeHtml(mailto)}">${escapeHtml(email)}</a></p>` : ''}
    </div>
    ${reported ? '<p class="report-success" role="status">已收到反馈，平台会复核处理。</p>' : ''}
    <form class="report-form" data-report-form method="post" action="${escapeHtml(firstText(site.publicApiBase) ? `${firstText(site.publicApiBase)}/reports` : '/api/v1/public/reports')}">
      <input type="hidden" name="caseId" value="">
      <input type="hidden" name="storeId" value="">
      <input type="hidden" name="path" value="">
      <label>问题类型<select name="reason" required>
        <option value="privacy">隐私或个人信息残留</option>
        <option value="inaccurate">内容失实、金额或图片有误</option>
        <option value="marketing">夸大宣传或不当承诺</option>
        <option value="other">其他问题</option>
      </select></label>
      <label>问题说明<textarea name="detail" minlength="5" maxlength="2000" required placeholder="请写明页面位置和具体问题，至少 5 个字"></textarea></label>
      <label>联系方式（选填）<input name="contact" maxlength="120" placeholder="便于核实结果，不会公开展示"></label>
      <label class="visually-hidden">网站<input name="website" tabindex="-1" autocomplete="off"></label>
      <div class="button-row"><button class="button" type="submit">提交反馈</button></div>
      <p data-report-status role="status" aria-live="polite"></p>
    </form>
    <noscript><p class="info-note">${email
      ? '未启用 JavaScript 时不能在线提交此表单；可使用上方邮件渠道反馈，并附上案例页面地址。'
      : '未启用 JavaScript 时不能显示在线提交表单；请通过网站运营方公布的联系方式反馈，并附上案例页面地址。'}</p></noscript>
  </section>
</div>`;
  return layout(site, page, body);
}

module.exports = {
  escapeHtml,
  renderNotFound,
  renderHome,
  renderCases,
  renderCase,
  renderQuestions,
  renderQuestion,
  renderStore,
  renderAbout
};
