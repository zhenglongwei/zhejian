#!/usr/bin/env node
/**
 * 盈简官网（brand-web）静态体检：node scripts/verify/brand-web-audit.cjs
 *
 * 检查项：
 * - 关键页的 title / meta description / canonical / 唯一 h1
 * - 所有 application/ld+json 能被解析
 * - FAQPage 结构化数据与页面可见问答（#faq .qa）逐字一致，防止两处手抄漂移
 * - 站内链接（含锚点）指向存在的文件与 id
 * - sitemap.xml 与 llms.txt 引用的本域 URL 都有对应静态文件
 * - robots.txt 有 Sitemap 且未 Disallow
 * - 首页与 AI 搜索指南的 title / description 含目标检索词「AI 搜索」
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..', '..')
const WEB = path.join(ROOT, 'brand-web')
const ORIGIN = 'https://simplewin.cn'
const errors = []
let checks = 0

function ok(cond, msg) {
  checks += 1
  if (!cond) errors.push(msg)
}

function read(file) {
  return fs.readFileSync(path.join(WEB, file), 'utf8')
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function jsonLdBlocks(html) {
  const blocks = []
  const re = /<script\s+type=["']application\/ld\+json["']\s*>[ \t]*\r?\n?([\s\S]*?)<\/script>/gi
  let m
  while ((m = re.exec(html))) blocks.push(m[1])
  return blocks
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    node.forEach((n) => collectNodes(n, out))
    return out
  }
  out.push(node)
  if (node['@graph']) collectNodes(node['@graph'], out)
  return out
}

function visibleFaq(html) {
  const items = []
  const re = /<div class="qa">\s*<h3>([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>\s*<\/div>/g
  let m
  while ((m = re.exec(html))) {
    items.push({ q: stripTags(m[1]), a: stripTags(m[2]) })
  }
  return items
}

function urlToFile(url) {
  const clean = String(url || '').split('#')[0].split('?')[0]
  let rel = ''
  if (clean.startsWith(ORIGIN)) rel = clean.slice(ORIGIN.length)
  else if (clean.startsWith('/')) rel = clean
  else return null
  if (!rel || rel === '/') return 'index.html'
  return rel.replace(/^\/+/, '')
}

const htmlFiles = ['index.html', 'ai-search.html', 'zhejian.html', '404.html']
const indexable = {
  'index.html': ORIGIN + '/',
  'ai-search.html': ORIGIN + '/ai-search.html',
  'zhejian.html': ORIGIN + '/zhejian.html',
}

htmlFiles.forEach((file) => {
  const html = read(file)
  ok(html.includes('<html lang="zh-CN">'), `${file}: 缺少 lang="zh-CN"`)
  ok(/<title>[^<]+<\/title>/.test(html), `${file}: 缺少 title`)
  ok(/<h1[^>]*>[\s\S]*?<\/h1>/.test(html), `${file}: 缺少 h1`)
  const h1Count = (html.match(/<h1[\s>]/g) || []).length
  ok(h1Count === 1, `${file}: 应有且仅有 1 个 h1，实际 ${h1Count}`)

  if (file !== '404.html') {
    ok(/<meta name="description" content="[^"]+"/.test(html), `${file}: 缺少 meta description`)
    ok(html.includes(`<link rel="canonical" href="${indexable[file]}"`), `${file}: canonical 不是 ${indexable[file]}`)
    ok(html.includes('property="og:title"'), `${file}: 缺少 og:title`)
    ok(html.includes('property="og:description"'), `${file}: 缺少 og:description`)
  } else {
    ok(html.includes('<meta name="robots" content="noindex"'), '404.html: 应带 noindex')
  }

  // JSON-LD 可解析 + FAQ 同步（404 不要求结构化数据）
  const blocks = jsonLdBlocks(html)
  if (file !== '404.html') ok(blocks.length > 0, `${file}: 缺少 JSON-LD 结构化数据`)
  const faqSchemas = []
  blocks.forEach((raw, i) => {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      errors.push(`${file}: 第 ${i + 1} 段 JSON-LD 解析失败：${err.message}`)
      return
    }
    collectNodes(parsed).forEach((node) => {
      if (node['@type'] === 'FAQPage') faqSchemas.push(node)
    })
  })
  if (faqSchemas.length) {
    const visible = visibleFaq(html)
    ok(faqSchemas.length === 1, `${file}: FAQPage 应只有 1 块，实际 ${faqSchemas.length}`)
    const schemaItems = (faqSchemas[0].mainEntity || []).map((q) => ({
      q: stripTags(q.name),
      a: stripTags(q.acceptedAnswer && q.acceptedAnswer.text),
    }))
    ok(visible.length > 0, `${file}: 有 FAQPage 但页面找不到 #faq .qa 可见问答`)
    ok(schemaItems.length === visible.length, `${file}: FAQPage 条数 ${schemaItems.length} 与可见问答 ${visible.length} 不一致`)
    visible.forEach((item, idx) => {
      const s = schemaItems[idx] || {}
      ok(s.q === item.q, `${file}: FAQ 第 ${idx + 1} 题题干不一致：schema="${s.q}" 可见="${item.q}"`)
      ok(s.a === item.a, `${file}: FAQ 第 ${idx + 1} 题答案不一致：schema="${s.a}" 可见="${item.a}"`)
    })
  }
  if (file !== 'index.html' && file !== 'ai-search.html') {
    ok(faqSchemas.length === 0, `${file}: 未预期地声明了 FAQPage`)
  }

  // 站内链接与静态资源
  const linkRe = /(?:href|src)="([^"]+)"/g
  let lm
  while ((lm = linkRe.exec(html))) {
    const raw = lm[1]
    if (/^(https?:|mailto:|\/\/)/.test(raw)) {
      if (raw.startsWith(ORIGIN)) {
        const f = urlToFile(raw)
        ok(f && fs.existsSync(path.join(WEB, f)), `${file}: 绝对链接指向不存在的本地文件 ${raw}`)
      }
      continue
    }
    if (raw.startsWith('#')) {
      const id = raw.slice(1)
      ok(!id || html.includes(`id="${id}"`), `${file}: 锚点 #${id} 不存在`)
      continue
    }
    const [pathPart, hash] = raw.split('#')
    const f = urlToFile(pathPart)
    ok(f && fs.existsSync(path.join(WEB, f)), `${file}: 链接指向不存在的文件 ${raw}`)
    if (hash && f && f.endsWith('.html')) {
      const target = read(f)
      ok(target.includes(`id="${hash}"`), `${file}: 链接 ${raw} 的目标锚点 #${hash} 不存在`)
    }
  }
})

// 目标检索词落在首页与指南的 title / description
const indexHtml = read('index.html')
const guideHtml = read('ai-search.html')
ok(/<title>[^<]*AI 搜索[^<]*<\/title>/.test(indexHtml), 'index.html: title 未包含「AI 搜索」')
ok(/<title>[^<]*AI 搜索[^<]*<\/title>/.test(guideHtml), 'ai-search.html: title 未包含「AI 搜索」')
ok(/<meta name="description" content="[^"]*AI 搜索[^"]*"/.test(indexHtml), 'index.html: description 未包含「AI 搜索」')
ok(/<meta name="description" content="[^"]*(AI 搜索)[^"]*"/.test(guideHtml), 'ai-search.html: description 未包含「AI 搜索」')
ok(/汽修厂|修理厂/.test(guideHtml), 'ai-search.html: 正文未出现「汽修厂 / 修理厂」')
ok(/AI 搜索/.test(read('llms.txt')), 'llms.txt: 未包含「AI 搜索」')

// sitemap
const sitemap = read('sitemap.xml')
const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
Object.values(indexable).forEach((url) => {
  ok(locs.includes(url), `sitemap.xml: 缺少 ${url}`)
})
locs.forEach((url) => {
  const f = urlToFile(url)
  ok(f && fs.existsSync(path.join(WEB, f)), `sitemap.xml: ${url} 对应文件不存在`)
})
ok(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/.test(sitemap), 'sitemap.xml: 缺少 lastmod')

// llms.txt 本域链接
const llms = read('llms.txt')
for (const m of llms.matchAll(/https:\/\/simplewin\.cn\/[^\s)）]*/g)) {
  const f = urlToFile(m[0].replace(/[.,，。;；]+$/, ''))
  ok(f && fs.existsSync(path.join(WEB, f)), `llms.txt: 引用的 ${m[0]} 对应文件不存在`)
}

// robots.txt
const robots = read('robots.txt')
ok(/Sitemap:\s*https:\/\/simplewin\.cn\/sitemap\.xml/.test(robots), 'robots.txt: 缺少 Sitemap')
ok(!/^Disallow:\s*\/\s*$/m.test(robots), 'robots.txt: 不应整站 Disallow')
ok(/User-agent:\s*Bytespider/.test(robots), 'robots.txt: 未显式放行 Bytespider')
ok(/User-agent:\s*OAI-SearchBot/.test(robots), 'robots.txt: 未显式放行 OAI-SearchBot')
ok(/User-agent:\s*Baiduspider/.test(robots), 'robots.txt: 未显式放行 Baiduspider')

if (errors.length) {
  console.error(`brand-web audit 失败（${errors.length} 项）：`)
  errors.forEach((e) => console.error(' - ' + e))
  process.exit(1)
}
console.log(`brand-web audit 通过：${checks} 项检查全部通过`)