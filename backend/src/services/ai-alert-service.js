// 全流程 AI 主动预警：AI 全程盯着这一单主动提醒，不等店员自己想起来。
// 每条预警都是一条 AI 判断：可见、可否决、可留痕；涉及价格或把握低的预警禁止批量确认。
// 规则只基于本单事实与本店历史事实；AI 只在配置可用时用于判断「报价项目与检测发现是否对得上」，
// AI 不可用、超时或返回异常时退化为本地比对，预警照常给出，手工流程不受影响。
const prisma = require('../lib/prisma');
const config = require('../config');
const aiJudgments = require('./ai-judgment-service');
const storeKnowledge = require('./store-knowledge-service');
const quoteDraft = require('./quote-draft-service');
const { loadOrder } = require('./order-service');
const { confirmedRepairLines, linePartInfo } = require('../domain/evidence');
const { lineDecision } = require('../domain/owner-decisions');
const {
  stageLabel,
  confidenceLabel,
  riskLabel,
  decisionStatusLabel,
  requiresIndividualReview,
  isOverridden
} = require('../../../constants/ai-judgment');
const {
  ALERT_TYPES,
  PRICE_OUTLIER_RATIO,
  PRICE_OUTLIER_MIN_SAMPLES,
  TARGET_MAX,
  TITLE_MAX,
  DETAIL_MAX,
  REASON_MAX,
  HISTORY_LIMIT,
  MAX_ALERTS,
  alertKind,
  alertTypeOf,
  alertLabel,
  alertStage,
  alertRisk
} = require('../../../constants/ai-alert');

const DETECTION_STAGES = ['inspect', 'teardown'];
const PREVIOUS_ORDER_LIMIT = 10;
const NAME_QUERY_LIMIT = 20;
const WARRANTY_TERM_PATTERN = /\d+\s*(年|个月|月|万公里|公里|km)/i;

function client(options) {
  return (options && options.client) || prisma;
}

function cleanText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function money(cents) {
  return (Math.max(0, Math.round(Number(cents) || 0)) / 100).toFixed(2);
}

function dateText(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (parseError) {
      return null;
    }
  }
}

function normalizeName(value) {
  return String(value || '').replace(/[\s·、，,。/\\\-（）()]/g, '').toLowerCase();
}

function bigrams(text) {
  const chars = [...text];
  const result = new Set();
  for (let index = 0; index + 1 < chars.length; index += 1) {
    result.add(chars[index] + chars[index + 1]);
  }
  return [...result];
}

// 报价项目名称是否说到这条检测发现：互相包含，或发现名称一半以上的词组出现在项目名称里，
// 且部位词也对得上——避免「前刹车分泵」被「更换前刹车片」当成同一件事。
function nameCovers(lineName, findingName) {
  const line = normalizeName(lineName);
  const finding = normalizeName(findingName);
  if (!line || !finding) return false;
  if (line === finding || line.includes(finding) || finding.includes(line)) return true;
  const grams = bigrams(finding);
  if (!grams.length) return false;
  const hit = grams.filter((gram) => line.includes(gram)).length;
  if (hit / grams.length < 0.5) return false;
  const lineGrams = bigrams(line);
  const lineHead = lineGrams[lineGrams.length - 1] || '';
  const findingHead = grams[grams.length - 1] || '';
  return (!!lineHead && finding.includes(lineHead)) || (!!findingHead && line.includes(findingHead));
}

// 报价行挂的依据照片是否就是这条检测发现的照片。
function photoCovers(line, finding, photos) {
  if (!line.photoId) return false;
  const photo = (photos || []).find((item) => item.id === line.photoId);
  if (!photo) return false;
  if (finding.photoId && photo.id === finding.photoId) return true;
  return finding.source === 'teardown'
    ? photo.teardownItemId === finding.id
    : photo.inspectionItemId === finding.id;
}

// 报价行是否挂了本单已确认说明的检测照片。
function hasDetectionPhoto(line, photos) {
  if (!line.photoId) return false;
  const photo = (photos || []).find((item) => item.id === line.photoId);
  if (!photo) return false;
  if (photo.captionStatus !== 'confirmed' || !photo.caption || photo.caption === '待配文') return false;
  return DETECTION_STAGES.includes(photo.stage) || !!photo.inspectionItemId || !!photo.teardownItemId;
}

function findingsOf(order) {
  const handlingById = new Map((order.inspectionItems || []).map((item) => [item.id, item.handling || '']));
  return quoteDraft.findingsOf(order).map((item) => Object.assign({}, item, {
    handling: item.source === 'precheck' ? (handlingById.get(item.id) || '') : ''
  }));
}

function pageLines(quote) {
  if (!quote || !Array.isArray(quote.lines)) return null;
  const kind = quote.kind === 'supplement' ? 'supplement' : 'main';
  return quote.lines.map((line) => ({
    id: '',
    quoteKind: kind,
    kind: 'repair',
    name: cleanText(line && line.name, TARGET_MAX),
    priceCents: Math.max(0, Math.round(Number(line && line.price) || 0)),
    supplyType: line && line.supplyType === 'parts' ? 'parts' : (line && line.supplyType === 'service' ? 'service' : ''),
    warranty: cleanText(line && line.warranty, 120),
    photoId: cleanText(line && line.photoId, 191),
    note: cleanText(line && line.note, 500)
  })).filter((line) => line.name);
}

// 本单当前收费项目：已发出或已确认的报价单里的维修行；检测费行不参与预警。
function persistedLines(order) {
  return (order.quotes || [])
    .filter((quote) => ['sent', 'confirmed'].includes(quote.status))
    .flatMap((quote) => (quote.lines || [])
      .filter((line) => (line.kind || 'repair') === 'repair')
      .map((line) => ({
        id: line.id,
        quoteKind: quote.kind || 'main',
        kind: 'repair',
        name: cleanText(line.name, TARGET_MAX),
        priceCents: Math.max(0, Number(line.priceCents) || 0),
        supplyType: line.supplyType || '',
        warranty: cleanText(line.warranty, 120),
        photoId: line.evidencePhotoId || '',
        note: cleanText(line.evidenceNote, 500)
      })))
    .filter((line) => line.name);
}

// 页面正在编辑的报价单优先；同一工单其他已发出/已确认报价单的项目仍计入本单收费项目。
function currentLines(order, payload) {
  const page = pageLines(payload && payload.quote);
  const persisted = persistedLines(order);
  if (!page) return persisted;
  const kind = payload.quote.kind === 'supplement' ? 'supplement' : 'main';
  return page.concat(persisted.filter((line) => line.quoteKind !== kind));
}

function localCoverage(findings, lines, photos) {
  const covered = new Set();
  const basedLines = new Set();
  for (const finding of findings) {
    for (const line of lines) {
      if (nameCovers(line.name, finding.name) || photoCovers(line, finding, photos)) {
        covered.add(finding.name);
        basedLines.add(line.name);
      }
    }
  }
  return { covered, basedLines, confirmedMissingFindings: new Set(), confirmedUnbasedLines: new Set() };
}

// AI 只做「减少误报」：名称对不上但实际是同一件事时，AI 把发现与项目对上。
// 解析结果里的名称必须来自本单清单，编造的一律丢弃。
function parseCoverage(content, facts) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.coverage)) return null;
  const findingNames = new Set(facts.findings.map((item) => item.name));
  const lineNames = new Set(facts.lines.map((item) => item.name));
  const covered = new Set();
  const basedLines = new Set();
  const confirmedMissingFindings = new Set();
  const confirmedUnbasedLines = new Set();
  for (const row of parsed.coverage) {
    const finding = cleanText(row && row.finding, TARGET_MAX);
    const line = cleanText(row && row.line, TARGET_MAX);
    if (!findingNames.has(finding)) continue;
    if (!line) {
      confirmedMissingFindings.add(finding);
      continue;
    }
    if (!lineNames.has(line)) continue;
    covered.add(finding);
    basedLines.add(line);
  }
  (Array.isArray(parsed.unbasedLines) ? parsed.unbasedLines : []).forEach((value) => {
    const name = cleanText(value, TARGET_MAX);
    if (lineNames.has(name)) confirmedUnbasedLines.add(name);
  });
  return { covered, basedLines, confirmedMissingFindings, confirmedUnbasedLines };
}

function buildCoveragePrompt(facts) {
  const findingText = facts.findings.length
    ? facts.findings.map((item) => `- ${item.name}${item.note ? `：${item.note}` : ''}`).join('\n')
    : '- 本单没有记录检测异常';
  const lineText = facts.lines.length
    ? facts.lines.map((item) => `- ${item.name}`).join('\n')
    : '- 本单没有报价项目';
  return [
    '你是汽车维修门店的报价核对助手。请判断每条检测发现是否已被某个报价项目覆盖，以及哪些报价项目没有对应的检测发现。',
    '规则：',
    '1. 只能在下方的检测发现和报价项目之间做对应，不要新增项目，不要改名。',
    '2. 名称不同但说的是同一件事（如「刹车片厚度」与「更换前刹车片」）算覆盖。',
    '3. 伴随项目（如换片后的四轮定位）没有对应检测发现时，不要给它挂发现。',
    '4. 不判断价格，不下安全结论，不替车主做决定。',
    '只输出 JSON：{"coverage":[{"finding":"检测发现名称","line":"覆盖它的报价项目名称，没有就填空字符串"}],'
      + '"unbasedLines":["没有对应检测发现的报价项目名称"]}',
    `检测发现：\n${findingText}`,
    `报价项目：\n${lineText}`
  ].join('\n');
}

async function requestCoverage(facts, options = {}) {
  const ai = options.aiConfig || config.alertAi;
  if (!ai || ai.enabled === false || !ai.baseUrl || !ai.apiKey) return null;
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ai.timeoutMs || 12000);
  try {
    const response = await fetchImpl(`${ai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`
      },
      body: JSON.stringify({
        model: ai.model,
        temperature: 0,
        enable_thinking: false,
        max_tokens: 1200,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '只输出合法 JSON，不输出 Markdown。' },
          { role: 'user', content: buildCoveragePrompt(facts) }
        ]
      }),
      signal: controller.signal
    });
    if (!response.ok) return null;
    const body = await response.json();
    return parseCoverage(body.choices?.[0]?.message?.content || '', facts);
  } catch (error) {
    // AI 不可用时退化为本地比对，不影响预警给出，也不影响手工流程。
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function mergeCoverage(local, refined) {
  if (!refined) return local;
  return {
    covered: new Set([...local.covered, ...refined.covered]),
    basedLines: new Set([...local.basedLines, ...refined.basedLines]),
    confirmedMissingFindings: refined.confirmedMissingFindings,
    confirmedUnbasedLines: refined.confirmedUnbasedLines
  };
}

// 门店资料里写明了质保期限才算「政策明确」；只是提到质保两个字不算。
function storeWarrantyPolicy(store) {
  const text = [
    store && store.intro,
    ...((store && store.services) || []),
    ...((store && store.capabilities) || [])
  ].filter(Boolean).join(' ');
  if (/质保|保修/.test(text) && WARRANTY_TERM_PATTERN.test(text)) {
    return { explicit: true, text: cleanText(text, 200) };
  }
  return { explicit: false, text: '' };
}

async function loadPreviousOrders(db, order) {
  if (!order.vehicleId) return [];
  return db.repairOrder.findMany({
    where: {
      storeId: order.storeId,
      vehicleId: order.vehicleId,
      id: { not: order.id },
      cancelledAt: null
    },
    include: { quotes: { include: { lines: true } } },
    orderBy: { createdAt: 'desc' },
    take: PREVIOUS_ORDER_LIMIT
  });
}

// 同一辆车此前在本店被车主逐项拒绝过的项目，以及本店历史同项目写过的质保。
function historyFacts(previousOrders, names) {
  const rejected = new Map();
  const warranties = new Map();
  for (const previous of previousOrders || []) {
    for (const quote of previous.quotes || []) {
      if (quote.status === 'void') continue;
      for (const line of quote.lines || []) {
        if ((line.kind || 'repair') !== 'repair') continue;
        const name = cleanText(line.name, TARGET_MAX);
        if (!names.includes(name)) continue;
        if (lineDecision(line, quote) === 'reject' && !rejected.has(name)) {
          rejected.set(name, {
            orderId: previous.id,
            plate: cleanText(previous.plateNumber, 40),
            at: line.decidedAt || quote.createdAt,
            note: cleanText(line.decisionNote, 200)
          });
        }
        const warranty = cleanText(line.warranty, 120);
        if (warranty && !warranties.has(name)) warranties.set(name, warranty);
      }
    }
  }
  return { rejected, warranties };
}

async function loadStore(db, storeId) {
  if (!db.store || typeof db.store.findUnique !== 'function') return null;
  return db.store.findUnique({
    where: { id: storeId },
    select: { intro: true, services: true, capabilities: true }
  });
}

async function buildContext(order, payload, auth, options = {}) {
  const db = client(options);
  const findings = findingsOf(order);
  const lines = currentLines(order, payload);
  const photos = order.photos || [];
  const names = [...new Set(lines.map((line) => line.name))].slice(0, NAME_QUERY_LIMIT);
  const stats = new Map();
  if (names.length) {
    const result = await storeKnowledge.itemPriceStats(auth.storeId, { names, excludeOrderId: order.id });
    (result.items || []).forEach((item) => stats.set(item.name, item));
  }
  const history = historyFacts(await loadPreviousOrders(db, order), names);
  const policy = storeWarrantyPolicy(await loadStore(db, order.storeId));

  let coverage = localCoverage(findings, lines, photos);
  let aiUsed = false;
  let model = '';
  if (options.useAi !== false && findings.length && lines.length) {
    const ai = options.aiConfig || config.alertAi;
    const facts = {
      findings: findings.map((item) => ({ name: item.name, note: item.note })),
      lines: lines.map((item) => ({ name: item.name }))
    };
    const refined = await requestCoverage(facts, options);
    if (refined) {
      coverage = mergeCoverage(coverage, refined);
      aiUsed = true;
      model = ai && ai.model ? ai.model : '';
    }
  }

  const rawMileage = payload && payload.finalMileage !== undefined && payload.finalMileage !== null
    && String(payload.finalMileage).trim() !== ''
    ? Number(payload.finalMileage)
    : (order.report ? Number(order.report.finalMileage) || 0 : 0);

  return {
    findings,
    lines,
    photos,
    coverage,
    stats,
    history,
    policy,
    aiUsed,
    model,
    finalMileage: Number.isFinite(rawMileage) ? Math.max(0, Math.round(rawMileage)) : 0
  };
}

function coverageConfidence(coverage, aiUsed, confirmed) {
  if (aiUsed && confirmed) return 'medium';
  return 'low';
}

function detect(order, context) {
  if (order.cancelledAt) return [];
  const { findings, lines, photos, coverage, stats, history, policy, aiUsed, finalMileage } = context;
  const alerts = [];
  const lineNames = lines.map((line) => line.name);

  if (lines.length) {
    for (const finding of findings) {
      if (coverage.covered.has(finding.name)) continue;
      const confirmed = coverage.confirmedMissingFindings.has(finding.name);
      alerts.push({
        type: 'missing_item',
        targetKey: finding.name,
        title: `检测异常「${finding.name}」没有进报价`,
        detail: [finding.source === 'teardown' ? '拆检结论' : '预检异常', finding.note].filter(Boolean).join('：'),
        reason: confirmed
          ? `AI 比对本单检测发现与报价项目后确认没有项目覆盖「${finding.name}」`
          : `本单报价项目名称与依据照片都没有对应「${finding.name}」`,
        confidence: coverageConfidence(coverage, aiUsed, confirmed),
        input: {
          type: 'missing_item',
          finding: { source: finding.source, name: finding.name, note: finding.note },
          lineNames
        }
      });
    }

    for (const line of lines) {
      if (coverage.basedLines.has(line.name) || hasDetectionPhoto(line, photos)) continue;
      const confirmed = coverage.confirmedUnbasedLines.has(line.name);
      alerts.push({
        type: 'no_basis',
        targetKey: line.name,
        title: `报价项目「${line.name}」没有对应检测依据`,
        detail: line.note ? `项目说明：${line.note}` : '本单检测发现与已确认的检测照片都对不上这个项目',
        reason: confirmed
          ? `AI 比对本单检测发现后确认「${line.name}」没有对应检测发现`
          : `「${line.name}」与本单检测发现名称对不上，也没有挂检测照片`,
        confidence: coverageConfidence(coverage, aiUsed, confirmed),
        input: {
          type: 'no_basis',
          line: { name: line.name, note: line.note },
          findingNames: findings.map((item) => item.name)
        }
      });
    }

    for (const line of lines) {
      const hit = history.rejected.get(line.name);
      if (!hit) continue;
      alerts.push({
        type: 'history_conflict',
        targetKey: line.name,
        title: `「${line.name}」车主上次拒绝过`,
        detail: `上次在${hit.plate ? ` ${hit.plate} ` : '同车'}单据${dateText(hit.at) ? `（${dateText(hit.at)}）` : ''}被车主拒绝`
          + (hit.note ? `：${hit.note}` : ''),
        reason: '本单再次报出车主此前逐项拒绝过的项目',
        confidence: 'high',
        input: { type: 'history_conflict', line: { name: line.name }, previousOrderId: hit.orderId }
      });
    }

    for (const line of lines) {
      const stat = stats.get(line.name);
      if (!stat || line.priceCents <= 0 || stat.sampleCount < PRICE_OUTLIER_MIN_SAMPLES) continue;
      if (line.priceCents >= Math.round(stat.avgCents * PRICE_OUTLIER_RATIO)) continue;
      const below = Math.round((1 - line.priceCents / stat.avgCents) * 100);
      alerts.push({
        type: 'price_outlier',
        targetKey: line.name,
        title: `「${line.name}」报价低于本店历史均价`,
        detail: `本次 ${money(line.priceCents)} 元；本店历史同项目均价 ${money(stat.avgCents)} 元`
          + `（${stat.sampleCount} 次，${money(stat.minCents)}–${money(stat.maxCents)} 元）`,
        reason: `本次报价比本店历史均价低 ${below}%；是否调整由门店决定，AI 不定价`,
        confidence: 'high',
        input: {
          type: 'price_outlier',
          line: { name: line.name, priceCents: line.priceCents },
          stat: { avgCents: stat.avgCents, sampleCount: stat.sampleCount }
        }
      });
    }

    for (const line of lines) {
      if (line.warranty) continue;
      const historyWarranty = history.warranties.get(line.name);
      if (!policy.explicit && !historyWarranty) continue;
      alerts.push({
        type: 'policy_missing',
        targetKey: line.name,
        title: `报价项目「${line.name}」没有写质保`,
        detail: historyWarranty
          ? `本店历史同项目质保：${historyWarranty}`
          : '门店资料已写明质保政策，本次报价单未写质保',
        reason: historyWarranty
          ? '本店同项目历史报价都写了质保，本次未写'
          : '门店质保政策明确，报价单未写质保',
        confidence: 'high',
        input: {
          type: 'policy_missing',
          line: { name: line.name, warranty: line.warranty },
          historyWarranty: historyWarranty || '',
          policyExplicit: policy.explicit
        }
      });
    }
  }

  // 缺证只看车主已确认、同意施工的换件项目：施工已完工或已过施工环节，却没有新件照。
  const works = order.repairWorks || [];
  for (const { line } of confirmedRepairLines(order)) {
    const part = linePartInfo(line);
    if ((part.supplyType || '') !== 'parts') continue;
    const work = works.find((item) => item.quoteLineId === line.id);
    const expected = !!(work && work.completedAt) || !!order.repairCompletedAt || !!order.deliveredAt;
    if (!expected) continue;
    const hasNewPart = (order.photos || []).some((photo) => {
      return !!work && photo.workId === work.id && photo.evidenceKind === 'new_part'
        && !!photo.url && photo.captionStatus !== 'rejected';
    });
    if (hasNewPart) continue;
    alerts.push({
      type: 'missing_evidence',
      targetKey: cleanText(line.name, TARGET_MAX),
      title: `换件项目「${line.name}」没有新件照`,
      detail: work && work.completedAt ? '施工记录已完工，但没有上传新件照' : '已过施工环节，仍没有上传新件照',
      reason: '报价写明换件，缺少新件照无法证明更换事实',
      confidence: 'high',
      input: {
        type: 'missing_evidence',
        line: { name: cleanText(line.name, TARGET_MAX), supplyType: 'parts' },
        workCompleted: !!(work && work.completedAt)
      }
    });
  }

  const intake = Number(order.intakeMileage) || 0;
  if (intake > 0 && finalMileage > 0 && finalMileage === intake) {
    alerts.push({
      type: 'mileage_anomaly',
      targetKey: 'final_mileage',
      title: `交车里程仍填着进店里程 ${intake} km`,
      detail: `进店里程 ${intake} km，交车里程 ${finalMileage} km`,
      reason: '交车里程与进店里程完全相同；车辆若已移动，请按实际里程填写',
      confidence: 'high',
      input: { type: 'mileage_anomaly', intakeMileage: intake, finalMileage }
    });
  }

  return alerts.slice(0, MAX_ALERTS);
}

function toEntry(alert, model) {
  return {
    stage: alertStage(alert.type),
    kind: alertKind(alert.type),
    targetKey: cleanText(alert.targetKey, TARGET_MAX),
    input: alert.input,
    payload: {
      type: alert.type,
      typeLabel: alertLabel(alert.type),
      title: cleanText(alert.title, TITLE_MAX),
      detail: cleanText(alert.detail, DETAIL_MAX),
      targetName: cleanText(alert.targetKey, TARGET_MAX)
    },
    reason: cleanText(alert.reason, REASON_MAX),
    confidence: alert.confidence,
    risk: alertRisk(alert.type),
    model: model || ''
  };
}

function keyOf(row) {
  return `${row.stage}|${row.kind}|${row.targetKey || ''}|${row.inputHash || ''}`;
}

function entryKey(entry) {
  return `${entry.stage}|${entry.kind}|${entry.targetKey || ''}|${aiJudgments.inputHashOf(entry.input)}`;
}

function isoDate(value) {
  return value ? new Date(value).toISOString() : '';
}

function alertView(entry, row) {
  const payload = (row && row.payload) || entry.payload || {};
  const judgment = row || { risk: entry.risk, confidence: entry.confidence };
  return {
    judgmentId: row ? row.id : '',
    persisted: !!row,
    type: entry.kind ? alertTypeOf(entry.kind) : '',
    typeLabel: payload.typeLabel || alertLabel(alertTypeOf(entry.kind)),
    stage: entry.stage,
    stageLabel: stageLabel(entry.stage),
    targetKey: entry.targetKey,
    targetName: payload.targetName || entry.targetKey,
    title: payload.title || '',
    detail: payload.detail || '',
    reason: (row && row.reason) || entry.reason || '',
    confidence: (row && row.confidence) || entry.confidence,
    confidenceLabel: confidenceLabel((row && row.confidence) || entry.confidence),
    risk: (row && row.risk) || entry.risk || '',
    riskLabel: riskLabel((row && row.risk) || entry.risk || ''),
    status: row ? row.status : 'pending',
    statusLabel: row ? decisionStatusLabel(row) : '待确认',
    requiresIndividualReview: requiresIndividualReview(judgment),
    overridden: row ? isOverridden(row) : false,
    override: (row && row.override) || null,
    decidedByName: (row && row.decidedByName) || '',
    decidedAt: isoDate(row && row.decidedAt),
    decisionNote: (row && row.decisionNote) || '',
    createdAt: isoDate(row && row.createdAt)
  };
}

function historyView(row) {
  const payload = row.payload || {};
  return {
    judgmentId: row.id,
    type: alertTypeOf(row.kind),
    typeLabel: payload.typeLabel || alertLabel(alertTypeOf(row.kind)),
    stage: row.stage,
    stageLabel: stageLabel(row.stage),
    targetName: payload.targetName || row.targetKey || '',
    title: payload.title || '',
    status: row.status,
    statusLabel: decisionStatusLabel(row),
    decidedByName: row.decidedByName || '',
    decidedAt: isoDate(row.decidedAt),
    decisionNote: row.decisionNote || ''
  };
}

function buildView(order, entries, rows, extra = {}) {
  const rowByKey = new Map((rows || []).map((row) => [keyOf(row), row]));
  const currentKeys = new Set(entries.map(entryKey));
  const alerts = entries.map((entry) => alertView(entry, rowByKey.get(entryKey(entry))));
  const history = (rows || [])
    .filter((row) => row.status !== 'pending' && !currentKeys.has(keyOf(row)))
    .sort((a, b) => new Date(b.decidedAt || b.createdAt) - new Date(a.decidedAt || a.createdAt))
    .slice(0, HISTORY_LIMIT)
    .map(historyView);
  return Object.assign({
    orderId: order.id,
    scannedAt: new Date().toISOString(),
    aiUsed: false,
    alerts,
    history,
    counts: {
      total: alerts.length,
      pending: alerts.filter((item) => item.status === 'pending').length,
      accepted: alerts.filter((item) => item.status === 'accepted').length,
      rejected: alerts.filter((item) => item.status === 'rejected').length,
      batchable: alerts.filter((item) => item.status === 'pending' && !item.requiresIndividualReview).length
    }
  }, extra);
}

async function loadRows(db, orderId) {
  return db.aiJudgment.findMany({
    where: { orderId, kind: { in: ALERT_TYPES.map(alertKind) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
}

// 只读查看：按已保存的单据状态给出当前预警，不写任何判断。
async function getAlerts(orderId, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  const context = await buildContext(order, null, auth, Object.assign({}, options, { useAi: false }));
  const entries = detect(order, context).map((alert) => toEntry(alert, ''));
  return buildView(order, entries, await loadRows(db, orderId), { aiUsed: false });
}

// 主动扫描：按当前单据状态（含页面正在编辑、尚未发出的报价行与交车里程）给出预警并留痕。
async function scanAlerts(orderId, payload, auth, options = {}) {
  const db = client(options);
  const order = await loadOrder(orderId, auth.storeId, db);
  const context = await buildContext(order, payload, auth, Object.assign({}, options, { useAi: true }));
  const entries = detect(order, context).map((alert) => toEntry(alert, context.model));
  let skipped = 0;
  if (entries.length) {
    // 已被店员确认或否决的同一输入不再重试，只把新出现的预警写进去。
    const saved = await aiJudgments.saveJudgments(orderId, entries, auth, options);
    skipped = saved.skipped.length;
  }
  return buildView(order, entries, await loadRows(db, orderId), {
    aiUsed: context.aiUsed,
    skipped
  });
}

module.exports = {
  nameCovers,
  localCoverage,
  parseCoverage,
  buildCoveragePrompt,
  storeWarrantyPolicy,
  historyFacts,
  currentLines,
  findingsOf,
  detect,
  toEntry,
  buildView,
  getAlerts,
  scanAlerts
};
