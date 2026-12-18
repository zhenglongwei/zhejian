#!/usr/bin/env node
/**
 * 只读的小程序全页面静态审计。
 *
 * 检查：app.json（含分包）页面四件套、页面/全局 usingComponents、
 * WXML 静态事件处理函数、明确低于 20rpx 的字号，以及少量需要真机复核的
 * 固定宽度/弹性行溢出信号。不执行页面代码，不访问网络，不证明运行时验收。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const REPORT_PATH = path.join(
  ROOT,
  'test-reports/20261212-main-flow/evidence/miniprogram-pages-audit.json'
);
const REFERENCE_WIDTH_PX = 375; // 750rpx 设计宽：375px 时 1px = 2rpx。
const NARROW_VIEWPORT_PX = 320;
const PAGE_HORIZONTAL_PADDING_PX = 14;

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function fromRel(name) {
  return path.join(ROOT, ...name.split('/'));
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readText(name) {
  return fs.readFileSync(fromRel(name), 'utf8');
}

function readJson(name, errors) {
  try {
    return JSON.parse(readText(name));
  } catch (error) {
    errors.push({ type: 'invalid-json', file: name, message: error.message });
    return null;
  }
}

function stripWxmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function lineAt(text, index) {
  return text.slice(0, Math.max(0, index)).split(/\r?\n/).length;
}

function normalizeRoute(value) {
  return String(value || '').replace(/^\//, '').split(/[?#]/)[0];
}

function listFiles(dir, extensions, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(file, extensions, output);
    else if (extensions.includes(path.extname(entry.name))) output.push(file);
  }
  return output;
}

const missingFiles = [];
const configurationErrors = [];
const missingComponentReferences = [];

function addMissingFile(kind, file, owner) {
  missingFiles.push({ type: kind, file, owner: owner || null });
}

function pagePaths(appJson) {
  const pages = Array.isArray(appJson.pages) ? appJson.pages.map(normalizeRoute) : [];
  const subpackages = [];
  for (const key of ['subPackages', 'subpackages']) {
    for (const pkg of Array.isArray(appJson[key]) ? appJson[key] : []) {
      const root = normalizeRoute(pkg.root);
      const packagePages = (Array.isArray(pkg.pages) ? pkg.pages : [])
        .map((page) => normalizeRoute(`${root}/${page}`));
      subpackages.push({ root, pages: packagePages });
      pages.push(...packagePages);
    }
  }
  return { pages, subpackages };
}

function resolveComponent(request, ownerJsonRel) {
  if (/^plugin:\/\//.test(request)) return { skip: 'plugin' };
  const base = request.startsWith('/')
    ? request.replace(/^\//, '')
    : path.posix.join(path.posix.dirname(ownerJsonRel), request);
  const candidates = [base, path.posix.join(base, 'index')];
  for (const candidate of candidates) {
    if (isFile(fromRel(`${candidate}.js`)) && isFile(fromRel(`${candidate}.wxml`))) {
      return { base: candidate };
    }
  }
  return null;
}

const checkedComponents = new Set();
function checkUsingComponents(json, ownerJsonRel, ownerLabel) {
  const components = json && json.usingComponents;
  if (!components || typeof components !== 'object') return [];
  const references = [];
  for (const [name, request] of Object.entries(components)) {
    if (typeof request !== 'string' || !request) continue;
    const resolved = resolveComponent(request, ownerJsonRel);
    references.push({ name, request, resolved: resolved && resolved.base ? resolved.base : null });
    if (resolved && resolved.skip) continue;
    if (!resolved) {
      missingComponentReferences.push({ owner: ownerLabel, json: ownerJsonRel, name, request });
      continue;
    }
    for (const extension of ['js', 'json', 'wxml']) {
      const componentFile = `${resolved.base}.${extension}`;
      if (!isFile(fromRel(componentFile))) {
        addMissingFile('missing-component-file', componentFile, ownerLabel);
      }
    }
    if (checkedComponents.has(resolved.base)) continue;
    checkedComponents.add(resolved.base);
    const componentJsonRel = `${resolved.base}.json`;
    if (isFile(fromRel(componentJsonRel))) {
      const componentJson = readJson(componentJsonRel, configurationErrors);
      checkUsingComponents(componentJson, componentJsonRel, resolved.base);
    }
  }
  return references;
}

/** 提取直接 Page({...}) 对象的顶层方法；无法确定时返回 dynamic，调用方不得据此报缺失。 */
function extractPageMethods(source) {
  const clean = stripJsComments(source);
  const pageMatch = /\bPage\s*\(/.exec(clean);
  if (!pageMatch) return { methods: new Set(), dynamic: true, reason: '未找到直接 Page(...)' };
  const start = clean.indexOf('{', pageMatch.index);
  if (start < 0) return { methods: new Set(), dynamic: true, reason: 'Page 对象起点无法识别' };
  const body = clean.slice(start + 1);
  const keyRe = /^([ \t]+)(?:async[ \t]+)?([A-Za-z_$][\w$]*)\s*(?=\(|:)/gm;
  const candidates = [];
  let match;
  while ((match = keyRe.exec(body))) {
    candidates.push({ indent: match[1].length, key: match[2], index: match.index });
  }
  if (!candidates.length) return { methods: new Set(), dynamic: true, reason: 'Page 顶层方法无法识别' };
  const indent = Math.min(...candidates.map((item) => item.indent));
  const methods = new Set(candidates.filter((item) => item.indent === indent).map((item) => item.key));
  const dynamic = new RegExp(`^[ \\t]{${indent}}\\.\\.\\.`, 'm').test(body)
    || /Object\.assign\s*\(\s*this\s*,/.test(body)
    || /this\[[A-Za-z_$]/.test(body);
  return { methods, dynamic, indent, body, reason: dynamic ? '存在展开或动态挂载方法' : null };
}

function requireMap(source) {
  const result = new Map();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source))) result.set(match[1], match[2]);
  return result;
}

function extractBehaviorMethods(fileRel, seen = new Set()) {
  if (seen.has(fileRel) || !isFile(fromRel(fileRel))) return null;
  seen.add(fileRel);
  const source = stripJsComments(readText(fileRel));
  if (!/\bBehavior\s*\(/.test(source)) return new Set();
  const methodsMatch = /^([ \t]+)methods\s*:\s*\{/m.exec(source);
  if (!methodsMatch) return new Set();
  const indent = methodsMatch[1].length;
  const start = methodsMatch.index + methodsMatch[0].length;
  const rest = source.slice(start);
  const close = new RegExp(`^[ \\t]{${indent}}\\}`, 'm').exec(rest);
  const body = close ? rest.slice(0, close.index) : rest;
  const keyRe = /^([ \t]+)(?:async[ \t]+)?([A-Za-z_$][\w$]*)\s*(?=\(|:)/gm;
  const candidates = [];
  let match;
  while ((match = keyRe.exec(body))) candidates.push({ indent: match[1].length, key: match[2] });
  if (!candidates.length) return new Set();
  const methodIndent = Math.min(...candidates.map((item) => item.indent));
  return new Set(candidates.filter((item) => item.indent === methodIndent).map((item) => item.key));
}

function behaviorMethodsForPage(pageRel, source, pageInfo) {
  const combined = new Set();
  if (!pageInfo.body || pageInfo.dynamic) return { methods: combined, unresolved: pageInfo.dynamic };
  const behaviorMatch = new RegExp(`^[ \\t]{${pageInfo.indent}}behaviors\\s*:\\s*\\[([\\s\\S]*?)\\]`, 'm')
    .exec(pageInfo.body);
  if (!behaviorMatch) return { methods: combined, unresolved: false };
  const names = [...behaviorMatch[1].matchAll(/[A-Za-z_$][\w$]*/g)].map((item) => item[0]);
  const requires = requireMap(source);
  let unresolved = false;
  for (const name of names) {
    const request = requires.get(name);
    if (!request) {
      unresolved = true;
      continue;
    }
    const target = request.startsWith('.')
      ? path.posix.normalize(path.posix.join(path.posix.dirname(`${pageRel}.js`), request))
      : request;
    const candidates = [target, path.posix.join(target, 'index.js'), `${target}.js`];
    const file = candidates.find((candidate) => isFile(fromRel(candidate.endsWith('.js') ? candidate : `${candidate}.js`)));
    if (!file) {
      unresolved = true;
      continue;
    }
    const normalized = file.endsWith('.js') ? file : `${file}.js`;
    const methods = extractBehaviorMethods(normalized);
    if (!methods) unresolved = true;
    else for (const method of methods) combined.add(method);
  }
  return { methods: combined, unresolved };
}

function extractWxmlEvents(wxml) {
  const clean = stripWxmlComments(wxml);
  const re = /(?:^|[\s<])(?:bind|catch|mut-bind|capture-bind|capture-catch)(?::)?[A-Za-z][\w-]*\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const events = [];
  let match;
  while ((match = re.exec(clean))) {
    const value = (match[1] || match[2] || '').trim();
    events.push({ value, line: lineAt(clean, match.index) });
  }
  return events;
}

/** 轻量 WXML 树，仅用于布局风险提示；不校验 WXML 语法。 */
function parseWxmlTree(wxml) {
  const root = { tag: '#root', classes: [], children: [], parent: null, line: 0 };
  const stack = [root];
  const voidTags = new Set(['input', 'image', 'icon', 'progress', 'switch', 'slider', 'radio', 'checkbox', 'import', 'include']);
  let index = 0;
  while (index < wxml.length) {
    const lt = wxml.indexOf('<', index);
    if (lt < 0) break;
    if (wxml.startsWith('<!--', lt)) {
      const end = wxml.indexOf('-->', lt + 4);
      index = end < 0 ? wxml.length : end + 3;
      continue;
    }
    let cursor = lt + 1;
    let quote = null;
    while (cursor < wxml.length) {
      const char = wxml[cursor];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
      cursor += 1;
    }
    if (cursor >= wxml.length) break;
    const raw = wxml.slice(lt + 1, cursor);
    index = cursor + 1;
    if (/^\/\s*/.test(raw)) {
      const name = raw.replace(/^\/\s*/, '').match(/^[A-Za-z][\w-]*/);
      if (!name) continue;
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === name[0]) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const nameMatch = raw.match(/^([A-Za-z][\w-]*)/);
    if (!nameMatch || raw.startsWith('!')) continue;
    const tag = nameMatch[1];
    const classMatch = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(raw);
    const classValue = classMatch ? (classMatch[1] || classMatch[2] || '') : '';
    const classes = [...new Set((classValue.match(/[A-Za-z_][\w-]*/g) || [])
      .filter((name) => !['true', 'false'].includes(name)))];
    const selfClosing = /\/\s*$/.test(raw) || voidTags.has(tag);
    const node = {
      tag,
      classes,
      attrs: raw,
      children: [],
      parent: stack[stack.length - 1],
      line: lineAt(wxml, lt)
    };
    node.parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function parseCss(text, file) {
  const clean = stripCssComments(text);
  const rules = [];

  function parseRange(start, end) {
    let cursor = start;
    while (cursor < end) {
      const open = clean.indexOf('{', cursor);
      if (open < 0 || open >= end) break;
      const prelude = clean.slice(cursor, open).trim();
      let depth = 1;
      let close = open + 1;
      while (close < end && depth > 0) {
        if (clean[close] === '{') depth += 1;
        else if (clean[close] === '}') depth -= 1;
        close += 1;
      }
      if (depth !== 0) break;
      if (/^@(?:media|supports|layer|container)\b/i.test(prelude)) {
        parseRange(open + 1, close - 1);
      } else if (prelude && !prelude.startsWith('@')) {
        const body = clean.slice(open + 1, close - 1);
        const declarations = {};
        const declarationList = [];
        let offset = 0;
        for (const part of body.split(';')) {
          const colon = part.indexOf(':');
          if (colon > 0) {
            const property = part.slice(0, colon).trim().toLowerCase();
            const value = part.slice(colon + 1).trim();
            if (property && value) {
              declarations[property] = value;
              declarationList.push({
                property,
                value,
                line: lineAt(clean, open + 1 + offset)
              });
            }
          }
          offset += part.length + 1;
        }
        for (const selector of prelude.split(',')) {
          const target = selector.trim().split(/[\s>+~]+/).pop() || '';
          if (!target || target.includes('::')) continue;
          rules.push({
            file,
            selector: selector.trim(),
            target,
            declarations,
            declarationList,
            line: lineAt(clean, cursor)
          });
        }
      }
      cursor = close;
    }
  }

  parseRange(0, clean.length);
  return rules;
}

function buildStyleIndex(rules) {
  const classes = new Map();
  const tags = new Map();
  const customProperties = new Map();
  for (const rule of rules) {
    for (const [property, value] of Object.entries(rule.declarations)) {
      if (property.startsWith('--')) customProperties.set(property, value);
    }
    const classNames = [...rule.target.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]);
    for (const name of classNames) {
      if (!classes.has(name)) classes.set(name, []);
      classes.get(name).push(rule.declarations);
    }
    const tag = rule.target.match(/^([a-zA-Z][\w-]*)/);
    if (tag && !classNames.length) {
      if (!tags.has(tag[1])) tags.set(tag[1], []);
      tags.get(tag[1]).push(rule.declarations);
    }
  }
  return { classes, tags, customProperties };
}

function resolveVars(value, customProperties, seen = new Set()) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const variable = /^var\(\s*(--[\w-]+)(?:\s*,\s*([^)]+))?\)$/.exec(trimmed);
  if (!variable) return trimmed;
  const name = variable[1];
  if (seen.has(name)) return null;
  seen.add(name);
  const fallback = variable[2];
  const replacement = customProperties.get(name) || fallback;
  return replacement ? resolveVars(replacement, customProperties, seen) : null;
}

function styleFor(node, index) {
  const style = {};
  for (const declarations of index.tags.get(node.tag) || []) Object.assign(style, declarations);
  for (const name of node.classes) {
    for (const declarations of index.classes.get(name) || []) Object.assign(style, declarations);
  }
  return style;
}

function lengthPx(value, customProperties) {
  const resolved = resolveVars(value, customProperties);
  if (!resolved) return null;
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(rpx|px)$/.exec(resolved);
  if (!match) return null;
  const number = Number(match[1]);
  return match[2] === 'rpx' ? number * REFERENCE_WIDTH_PX / 750 : number;
}

function shorthandSides(value) {
  if (!value) return [0, 0, 0, 0]; // top right bottom left
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return [parts[0], parts[0], parts[0], parts[0]];
  if (parts.length === 2) return [parts[0], parts[1], parts[0], parts[1]];
  if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
  return [parts[0], parts[1], parts[2], parts[3]];
}

function boxMetrics(style, customProperties) {
  const padding = shorthandSides(style.padding);
  const margin = shorthandSides(style.margin);
  const border = shorthandSides(style['border-width']);
  for (const side of ['top', 'right', 'bottom', 'left']) {
    if (style[`padding-${side}`]) padding[side === 'top' ? 0 : side === 'right' ? 1 : side === 'bottom' ? 2 : 3] = style[`padding-${side}`];
    if (style[`margin-${side}`]) margin[side === 'top' ? 0 : side === 'right' ? 1 : side === 'bottom' ? 2 : 3] = style[`margin-${side}`];
    if (style[`border-${side}-width`]) border[side === 'top' ? 0 : side === 'right' ? 1 : side === 'bottom' ? 2 : 3] = style[`border-${side}-width`];
  }
  if (style.border && !style['border-width']) {
    const width = style.border.match(/(\d+(?:\.\d+)?)(rpx|px)/);
    if (width) border.fill(`${width[1]}${width[2]}`);
  }
  const toPx = (value) => lengthPx(value, customProperties) || 0;
  const p = padding.map(toPx);
  const m = margin.map(toPx);
  const b = border.map(toPx);
  return {
    horizontal: p[1] + p[3] + b[1] + b[3],
    marginHorizontal: m[1] + m[3],
    paddingHorizontal: p[1] + p[3],
    borderHorizontal: b[1] + b[3]
  };
}

function isHorizontalScroll(node) {
  let current = node;
  while (current && current.tag !== '#root') {
    if (current.tag === 'scroll-view' && /\bscroll-x(?:\s*=\s*(?:"(?:true|\{\{true\}\})"|'(?:true|\{\{true\}\})'))?(?:\s|>|\/)/i.test(current.attrs)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function intrinsicOuterWidth(node, styleIndex, depth = 0) {
  if (depth > 8 || node.tag === '#root') return 0;
  const style = styleFor(node, styleIndex);
  if (style.position === 'absolute' || style.position === 'fixed') return 0;
  const box = boxMetrics(style, styleIndex.customProperties);
  const explicitMin = lengthPx(style['min-width'], styleIndex.customProperties);
  const explicitWidth = lengthPx(style.width, styleIndex.customProperties);
  let content = 0;
  if (explicitMin != null || explicitWidth != null) {
    content = Math.max(explicitMin || 0, explicitWidth || 0);
  } else {
    const row = style.display === 'flex'
      && (!style['flex-direction'] || style['flex-direction'] === 'row')
      && style['flex-wrap'] !== 'wrap';
    const children = node.children.filter((child) => child.tag !== 'template');
    if (row) content = children.reduce((sum, child) => sum + intrinsicOuterWidth(child, styleIndex, depth + 1), 0);
    else content = Math.max(0, ...children.map((child) => intrinsicOuterWidth(child, styleIndex, depth + 1)));
  }
  return content + box.horizontal + box.marginHorizontal;
}

// 主报告明确描述过流程、专项或截图抽查的页面；不等同于逐按钮/逐机型验收。
const mainReportEvidencePages = new Set([
  'pages/workbench/index',
  'pages/orders/index',
  'pages/order/detail/index',
  'pages/appointment/index',
  'pages/onboarding/index',
  'pages/stores/index',
  'pages/certification/index',
  'pages/employees/index',
  'pages/inspect/index',
  'pages/precheck-report/index',
  'pages/quote/edit/index',
  'pages/confirm/index',
  'pages/owner/quote/index',
  'pages/work-evidence/index',
  'pages/completion/index',
  'pages/settlement/index',
  'pages/handover/index',
  'pages/cases/index',
  'pages/case/detail/index',
  'pages/mine/index'
]);

function scanRouteReferences(pageSet) {
  const refs = new Map([...pageSet].map((page) => [page, []]));
  for (const dir of ['scripts/e2e-real', 'scripts/devtools']) {
    for (const file of listFiles(fromRel(dir), ['.cjs', '.js'])) {
      const text = fs.readFileSync(file, 'utf8');
      const re = /['"`](\/?pages\/[A-Za-z0-9_/-]+?\/index)(?:\?[^'"`]*)?['"`]/g;
      let match;
      while ((match = re.exec(text))) {
        const route = normalizeRoute(match[1]);
        if (refs.has(route)) refs.get(route).push(rel(file));
      }
    }
  }
  return refs;
}

function main() {
  const appJsonRel = 'app.json';
  const appJson = readJson(appJsonRel, configurationErrors);
  if (!appJson) throw new Error('app.json 无法解析');
  const { pages, subpackages } = pagePaths(appJson);
  const pageSet = new Set(pages);
  if (pages.length !== pageSet.size) {
    configurationErrors.push({ type: 'duplicate-page', pages: pages.filter((page, index) => pages.indexOf(page) !== index) });
  }

  checkUsingComponents(appJson, appJsonRel, appJsonRel);

  const globalRules = [];
  const globalStyleFiles = ['app.wxss', 'styles/tokens.wxss', 'styles/global.wxss']
    .filter((file) => isFile(fromRel(file)));
  for (const file of globalStyleFiles) globalRules.push(...parseCss(readText(file), file));

  const lowFontSizes = [];
  const unresolvedFontTokens = [];
  const styleFiles = [
    ...globalStyleFiles,
    ...listFiles(fromRel('pages'), ['.wxss']).map(rel),
    ...listFiles(fromRel('components'), ['.wxss']).map(rel),
    ...listFiles(fromRel('custom-tab-bar'), ['.wxss']).map(rel)
  ].filter((file, index, all) => all.indexOf(file) === index);

  // 先收集变量，再解析字号；变量定义本身不是 font-size 声明。
  const allFontRules = [];
  const variableValues = new Map();
  for (const file of styleFiles) {
    const rules = parseCss(readText(file), file);
    for (const rule of rules) {
      for (const [property, value] of Object.entries(rule.declarations)) {
        if (property.startsWith('--')) variableValues.set(property, value);
      }
      for (const declaration of rule.declarationList) {
        if (declaration.property === 'font-size' || declaration.property === 'font') {
          allFontRules.push({ file, selector: rule.selector, declaration });
        }
      }
    }
  }

  let fontSizeDeclarationCount = 0;
  for (const item of allFontRules) {
    let raw = item.declaration.value;
    if (item.declaration.property === 'font') {
      const size = /(?:^|[\s/])(\d+(?:\.\d+)?)(rpx|px)(?=\s|\/|$)/.exec(raw);
      if (!size) continue;
      raw = `${size[1]}${size[2]}`;
    }
    fontSizeDeclarationCount += 1;
    const resolved = resolveVars(raw, variableValues);
    if (!resolved) {
      if (/var\(/.test(raw)) unresolvedFontTokens.push({ file: item.file, line: item.declaration.line, value: raw });
      continue;
    }
    const numeric = /^(\d+(?:\.\d+)?)(rpx|px)$/.exec(resolved);
    if (!numeric) continue;
    const value = Number(numeric[1]);
    const rpx = numeric[2] === 'rpx' ? value : value * 750 / REFERENCE_WIDTH_PX;
    if (rpx < 20) {
      lowFontSizes.push({
        file: item.file,
        line: item.declaration.line,
        selector: item.selector,
        value: resolved,
        equivalentRpx: Number(rpx.toFixed(2)),
        confidence: numeric[2] === 'rpx' ? 'high' : 'reference-375px-conversion'
      });
    }
  }

  const pageResults = [];
  const missingEvents = [];
  const layoutSignals = [];
  let eventBindingCount = 0;
  let staticEventBindingCount = 0;
  let unresolvedDynamicEventPages = 0;
  const routeReferences = scanRouteReferences(pageSet);

  for (const page of pages) {
    const files = {
      js: `${page}.js`,
      json: `${page}.json`,
      wxml: `${page}.wxml`,
      wxss: `${page}.wxss`
    };
    const presence = {};
    for (const [kind, file] of Object.entries(files)) {
      presence[kind] = isFile(fromRel(file));
      if (!presence[kind]) addMissingFile('missing-page-file', file, page);
    }

    let pageJson = null;
    if (presence.json) pageJson = readJson(files.json, configurationErrors);
    const componentReferences = pageJson
      ? checkUsingComponents(pageJson, files.json, page)
      : [];

    let events = [];
    let eventAnalysis = { methods: new Set(), dynamic: true, reason: 'WXML 或 JS 缺失' };
    if (presence.wxml) {
      const wxml = readText(files.wxml);
      events = extractWxmlEvents(wxml);
      eventBindingCount += events.length;
      if (presence.js) {
        const source = readText(files.js);
        const pageInfo = extractPageMethods(source);
        const behaviorInfo = behaviorMethodsForPage(page, source, pageInfo);
        eventAnalysis = {
          methods: new Set([...pageInfo.methods, ...behaviorInfo.methods]),
          dynamic: behaviorInfo.unresolved,
          reason: behaviorInfo.unresolved ? pageInfo.reason || 'Behavior 无法静态解析' : null
        };
      }
      const staticHandlers = [];
      for (const event of events) {
        if (!/^[A-Za-z_$][\w$]*$/.test(event.value)) continue;
        staticEventBindingCount += 1;
        staticHandlers.push(event.value);
        if (!eventAnalysis.dynamic && !eventAnalysis.methods.has(event.value)) {
          missingEvents.push({ page, file: files.wxml, line: event.line, handler: event.value });
        }
      }
      if (eventAnalysis.dynamic && events.some((event) => /^[A-Za-z_$][\w$]*$/.test(event.value))) {
        unresolvedDynamicEventPages += 1;
      }

      // 布局提示只针对当前页面实际出现的 class；全局样式 + 页面样式合并。
      const pageRules = [...globalRules];
      if (presence.wxss) pageRules.push(...parseCss(readText(files.wxss), files.wxss));
      const styleIndex = buildStyleIndex(pageRules);
      const root = parseWxmlTree(stripWxmlComments(wxml));
      const walk = (node) => {
        // <template name> 是定义而非当前可见节点；实例上的 class/数据不同，不能据此估算溢出。
        if (node.tag === 'template') return;
        if (node.tag !== '#root') {
          const style = styleFor(node, styleIndex);
          const box = boxMetrics(style, styleIndex.customProperties);
          const nativeDefaultBorderBox = node.tag === 'button';
          if (style.width === '100%'
            && style['box-sizing'] !== 'border-box'
            && !nativeDefaultBorderBox
            && box.horizontal > 0
            && !node.classes.some((name) => /^is-|^has-/.test(name))) {
            layoutSignals.push({
              kind: 'width-100-plus-padding-or-border',
              confidence: 'review-only',
              page,
              file: files.wxml,
              line: node.line,
              element: node.tag,
              classes: node.classes.join(' '),
              horizontalExtraPx: Number(box.horizontal.toFixed(2)),
              reason: 'width:100% 且有水平内边距/边框，但合并样式未见 box-sizing:border-box；可能超出父容器，需开发者工具/真机确认。'
            });
          }
          if (!isHorizontalScroll(node)
            && style.display === 'flex'
            && (!style['flex-direction'] || style['flex-direction'] === 'row')
            && style['flex-wrap'] !== 'wrap'
            && !/^(?:auto|scroll|hidden|clip)$/.test(style['overflow-x'] || '')
            && node.children.length > 1) {
            const estimated = node.children.reduce((sum, child) => sum + intrinsicOuterWidth(child, styleIndex), 0);
            const maxContentAt320 = NARROW_VIEWPORT_PX - PAGE_HORIZONTAL_PADDING_PX * 2;
            if (estimated > maxContentAt320) {
              layoutSignals.push({
                kind: 'nonwrapping-fixed-content',
                confidence: 'review-only',
                page,
                file: files.wxml,
                line: node.line,
                element: node.tag,
                classes: node.classes.join(' '),
                estimatedChildrenWidthPx: Number(estimated.toFixed(2)),
                narrowViewportUpperBoundPx: maxContentAt320,
                reason: '不换行弹性行内的固定/最小宽度及边距估算超过 320px 屏去掉页面左右 padding 后的宽度；可能挤压、裁切或溢出，需结合实际数据与真机确认。'
              });
            }
          }
        }
        for (const child of node.children) walk(child);
      };
      walk(root);
    }

    const refs = [...new Set(routeReferences.get(page) || [])];
    pageResults.push({
      path: page,
      files: presence,
      usingComponents: componentReferences,
      eventBindings: events.length,
      staticEventBindings: events.filter((event) => /^[A-Za-z_$][\w$]*$/.test(event.value)).length,
      resolvedPageMethods: eventAnalysis.methods.size,
      eventAnalysisComplete: !eventAnalysis.dynamic,
      eventAnalysisNote: eventAnalysis.reason,
      directRouteReferenceScripts: refs,
      namedInMainReportFlowSet: mainReportEvidencePages.has(page)
    });
  }

  const tabBar = appJson.tabBar || {};
  const tabPages = (Array.isArray(tabBar.list) ? tabBar.list : []).map((item) => normalizeRoute(item.pagePath));
  for (const tabPage of tabPages) {
    if (!pageSet.has(tabPage)) {
      configurationErrors.push({ type: 'tab-page-not-in-app-pages', page: tabPage });
    }
  }
  if (tabBar.custom) {
    for (const file of ['custom-tab-bar/index.js', 'custom-tab-bar/index.json', 'custom-tab-bar/index.wxml', 'custom-tab-bar/index.wxss']) {
      if (!isFile(fromRel(file))) addMissingFile('missing-custom-tab-bar-file', file, 'tabBar.custom');
    }
  }
  for (const item of Array.isArray(tabBar.list) ? tabBar.list : []) {
    for (const icon of [item.iconPath, item.selectedIconPath].filter(Boolean)) {
      if (!isFile(fromRel(icon))) addMissingFile('missing-tab-icon', icon, item.pagePath);
    }
  }

  const outsideMainReport = pages.filter((page) => !mainReportEvidencePages.has(page));
  const noDirectRouteRefs = pages.filter((page) => (routeReferences.get(page) || []).length === 0);
  // 严格限定硬失败：缺失文件/组件路径、高置信缺失事件、明确低字号。
  const failureCount = missingFiles.length + missingComponentReferences.length
    + missingEvents.length + lowFontSizes.length;
  const status = failureCount ? 'failed' : (configurationErrors.length ? 'passed-with-warnings' : 'passed');

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    auditType: 'static-miniprogram-pages-only',
    status,
    exitCode: failureCount ? 1 : 0,
    scope: {
      appJson: appJsonRel,
      pageCount: pages.length,
      mainPackagePageCount: (appJson.pages || []).length,
      subpackagePageCount: subpackages.reduce((sum, pkg) => sum + pkg.pages.length, 0),
      subpackages,
      tabBar: {
        custom: !!tabBar.custom,
        color: tabBar.color || null,
        selectedColor: tabBar.selectedColor || null,
        list: tabPages
      },
      wxssFilesScanned: styleFiles.length,
      referenceDesignWidthRpx: 750,
      referenceViewportPx: REFERENCE_WIDTH_PX,
      pxConversion: '375px 参考视口下 1px = 2rpx；仅将明确低于 20rpx 的直接数值计为失败，变量先解析 token。',
      failurePolicy: '缺失页面/组件文件、高置信缺失事件、明确低于 20rpx 字号退出 1；JSON/重复页面/tab 配置错误作为警告，布局提示、覆盖缺口和无法静态判定项不导致失败。'
    },
    summary: {
      pageCount: pages.length,
      tabBarPageCount: tabPages.length,
      missingFileCount: missingFiles.length,
      missingComponentReferenceCount: missingComponentReferences.length,
      configurationErrorCount: configurationErrors.length,
      eventBindingCount,
      staticEventBindingCount,
      highConfidenceMissingEventCount: missingEvents.length,
      unresolvedDynamicEventPageCount: unresolvedDynamicEventPages,
      fontSizeDeclarationCount,
      lowFontSizeCount: lowFontSizes.length,
      unresolvedFontTokenCount: unresolvedFontTokens.length,
      layoutReviewSignalCount: layoutSignals.length,
      pagesOutsideExplicitMainReportSet: outsideMainReport.length,
      pagesWithoutDirectRouteReferenceInAutomationScripts: noDirectRouteRefs.length
    },
    missingFiles,
    missingComponentReferences,
    configurationErrors,
    missingEvents,
    lowFontSizes,
    unresolvedFontTokens,
    layoutReviewSignals: layoutSignals,
    coverage: {
      note: '主报告集合只表示报告文字/截图覆盖线索；没有直接路由字符串也可能由点击进入，因此“未证明覆盖”不等于“确定未测试”。',
      outsideExplicitMainReportSet: outsideMainReport,
      withoutDirectRouteReferenceInAutomationScripts: noDirectRouteRefs,
      routeReferenceScriptRoots: ['scripts/e2e-real', 'scripts/devtools'],
      notProvenByStaticAudit: [
        '所有按钮在真实数据、权限和条件分支下均已点击且行为正确',
        '全部页面逐屏视觉审查、320px 真机、键盘聚焦、长表单滚动偏移和安全区表现',
        '组件在开发者工具/真机中的实际编译、渲染、插槽和事件触发',
        '接口、登录态、角色越权、支付、签名、相机/相册、上传、分享与二维码可用性',
        '长文本、极端金额、弱网、超时、并发和竞态下的运行时表现',
        '车主各分享页面的实际访问路径、有效参数和完整业务闭环'
      ]
    },
    pages: pageResults,
    conclusionLimit: '这是全量注册页面的文件/引用/事件/字号静态审计与布局风险线索，不是全量真机逐屏验收，也不替代业务流程、权限和兼容性测试。'
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);

  console.log(`页面 ${pages.length}（主包 ${report.scope.mainPackagePageCount}，分包 ${report.scope.subpackagePageCount}）；tabBar ${tabPages.length}。`);
  console.log(`事件绑定 ${eventBindingCount}，高置信缺失事件 ${missingEvents.length}；低字号 ${lowFontSizes.length}；缺失文件 ${missingFiles.length}；缺失组件引用 ${missingComponentReferences.length}。`);
  console.log(`布局复核信号 ${layoutSignals.length}（不计失败）；主报告未逐页证明 ${outsideMainReport.length} 页；无直接路由脚本引用 ${noDirectRouteRefs.length} 页。`);
  if (missingFiles.length) console.log(JSON.stringify(missingFiles, null, 2));
  if (missingComponentReferences.length) console.log(JSON.stringify(missingComponentReferences, null, 2));
  if (missingEvents.length) console.log(JSON.stringify(missingEvents, null, 2));
  if (lowFontSizes.length) console.log(JSON.stringify(lowFontSizes, null, 2));
  if (configurationErrors.length) console.log(JSON.stringify(configurationErrors, null, 2));
  console.log(`证据：${rel(REPORT_PATH)}`);
  console.log(report.conclusionLimit);
  if (failureCount) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
