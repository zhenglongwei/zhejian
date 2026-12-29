const config = require('../config');
const { conflict, badRequest, HttpError } = require('../lib/http-error');
const { confirmedRepairLines, linePartInfo } = require('../domain/evidence');
const { lineDecision } = require('../domain/owner-decisions');
const { lineAmountCents } = require('../../../utils/quote-line');

const SECTIONS = {
  completed: { title: '已完成项目', max: 1200 },
  quality: { title: '返工与质量记录', max: 1000 },
  unprocessed: { title: '本次未处理', max: 1000 },
  warranty: { title: '质保与后续', max: 500 },
  settlement: { title: '费用与结算说明', max: 1000 }
};

function clean(value, max = 1000) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function redactSensitive(value) {
  return String(value || '')
    .replace(/1[3-9]\d{9}/g, '***********')
    .replace(/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{4,6}/g, '[车牌已隐藏]')
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, '[VIN已隐藏]');
}

function qualityStatusText(status) {
  return {
    passed: '已记录竣工检验通过',
    pending: '待竣工检验',
    rework: '需返工',
    repairing: '施工中',
    '': '未记录'
  }[status] || '待人工核对';
}

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function confirmedQuotes(order) {
  return (order.quotes || []).filter((quote) => quote.status === 'confirmed');
}

function repairLines(order) {
  return confirmedQuotes(order).flatMap((quote) => (quote.lines || [])
    .filter((line) => (line.kind || 'repair') === 'repair')
    .filter((line) => lineDecision(line, quote) === 'agree'));
}

function completedFacts(order) {
  const lines = repairLines(order);
  const works = order.repairWorks || [];
  return lines.map((line) => {
    const work = works.find((entry) => entry.quoteLineId === line.id);
    const part = linePartInfo(line);
    return {
      name: line.name,
      qty: line.qty,
      completed: !!(work && work.completedAt),
      note: clean(work && work.note, 500),
      part: part.supplyType === 'parts'
        ? [part.partSource === 'customer' ? '车主自带配件' : '门店提供配件', part.brand, part.model].filter(Boolean).join(' / ')
        : '工时或服务',
      warranty: clean(line.warranty, 120)
    };
  });
}

function unprocessedFacts(order) {
  const facts = [];
  (order.inspectionItems || []).forEach((item) => {
    if (item.result === 'not_checked') {
      facts.push({ name: item.name, status: '本次未检查', reason: clean(item.note, 500) });
    } else if (item.result === 'abnormal' && item.handling === 'observe') {
      facts.push({ name: item.name, status: '暂时不用管', reason: clean(item.note, 500) });
    }
  });
  const works = order.repairWorks || [];
  (order.quotes || [])
    .filter((quote) => quote.status === 'confirmed')
    .forEach((quote) => (quote.lines || []).forEach((line) => {
      const decision = lineDecision(line, quote);
      if (decision !== 'agree') {
        facts.push({
          name: line.name,
          status: decision === 'defer' ? '车主同意报价但暂缓本项' : '车主选择不做本项',
          reason: clean(line.decisionNote, 500)
        });
        return;
      }
      const work = works.find((entry) => entry.quoteLineId === line.id);
      if (!work || !work.completedAt) {
        facts.push({ name: line.name, status: '已确认但本次未施工', reason: '' });
      }
    }));
  const rejectedSupplements = (order.quotes || [])
    .filter((quote) => quote.status === 'rejected' && quote.kind === 'supplement')
    .concat((order.supplements || []).filter((quote) => quote.status === 'rejected'));
  const seenQuotes = new Set();
  rejectedSupplements.filter((quote) => {
    if (seenQuotes.has(quote.id)) return false;
    seenQuotes.add(quote.id);
    return true;
  }).forEach((quote) => {
    (quote.lines || []).forEach((line) => {
      facts.push({
        name: line.name,
        status: quote.kind === 'supplement' ? '补充报价未接受' : '本次不施工',
        reason: clean(quote.reason || quote.rejectionReason, 500)
      });
    });
  });
  const seenFacts = new Set();
  return facts.filter((item) => {
    const key = `${item.name}::${item.status}`;
    if (seenFacts.has(key)) return false;
    seenFacts.add(key);
    return true;
  });
}

function settlementFacts(order) {
  const settlement = order.settlement;
  if (!settlement) return null;
  const quotes = confirmedQuotes(order);
  return {
    kind: settlement.kind,
    quoteTotal: money(quotes.reduce((sum, quote) => sum
      + (quote.lines || []).filter((line) => lineDecision(line, quote) === 'agree')
        .reduce((lineSum, line) => lineSum + lineAmountCents(line.qty, line.priceCents), 0), 0)),
    inspectionDiscount: money(settlement.inspectionDiscountCents),
    otherDiscount: money(settlement.otherDiscountCents),
    discountReason: clean(settlement.discountReason, 300),
    due: money(settlement.dueCents),
    paid: money(settlement.paidCents),
    paymentMethod: clean(settlement.paymentMethod, 30),
    differenceReason: clean(settlement.differenceReason, 300),
    status: settlement.status,
    note: clean(settlement.note, 500)
  };
}

function assertCanDraft(order) {
  if (order.deliveredAt || order.report) throw conflict('交车报告已归档，不能重新生成或改写');
  if (order.cancelledAt) throw conflict('工单已结束');
  if (!order.settlement || order.settlement.status !== 'settled') {
    throw conflict('结算完成后才能起草交车报告');
  }
}

function assertSettlementTextConsistent(order, text) {
  if (!text) return;
  const facts = settlementFacts(order);
  if (!facts) return;
  // 只核对账单口径的总金额；“增项 100 元”“暂缓项目 120 元”等明细金额
  // 是结算说明的正常内容，不能误当成应收/实收总额。
  const totalClausePattern = /(?:已确认报价合计|报价合计|应收|实收|合计|减免|抵扣)\s*(?:为|是|：|:)?\s*(?:¥|￥|人民币)?\s*\d+(?:[.,]\d{1,2})?\s*元/g;
  const amounts = (text.match(totalClausePattern) || [])
    .map((clause) => clause.match(/\d+(?:[.,]\d{1,2})?/)?.[0])
    .filter(Boolean)
    .map((value) => Number(value.replace(',', '.')))
    .filter((value) => Number.isFinite(value));
  if (!amounts.length) return;
  const allowed = new Set([
    Number(facts.due), Number(facts.paid), Number(facts.quoteTotal),
    Number(facts.inspectionDiscount), Number(facts.otherDiscount)
  ].map(Number));
  const hasUnknown = amounts.some((value) => !allowed.has(Number(value.toFixed(2))));
  if (hasUnknown) throw badRequest('结算说明中的合计、应收、实收或减免金额必须与结算单一致，请核对后再提交');
}

function buildFacts(order, section, draft) {
  const common = [
    `车辆车型：${clean([order.vehicle && order.vehicle.brand, order.vehicle && order.vehicle.model].filter(Boolean).join(' '), 120) || '未填写'}`,
    `车主诉求：${clean(order.ownerRequest, 500) || '未填写'}`,
    `当前编辑文本（仅供整理，不得覆盖事实）：${redactSensitive(clean(draft, 2000)) || '无'}`
  ];
  if (section === 'completed') {
    const findings = (order.inspectionItems || []).map((item) => ({
      name: clean(item.name, 160),
      result: clean(item.result, 40),
      handling: clean(item.handling || item.state, 40),
      note: clean(item.note, 500)
    }));
    return common.concat([
      `检测异常与处理记录：${JSON.stringify(findings)}`,
      `已确认报价项目与施工记录：${JSON.stringify(completedFacts(order))}`,
      '只可写已有施工记录的项目；没有完工时间或施工说明的项目必须列入“待人工核对”，不得写“已完成、已修复、测试正常”。检测观察项不得写成已修复。'
    ]).join('\n');
  }
  if (section === 'quality') {
    return common.concat([
      `竣工检验状态：${qualityStatusText(order.qualityStatus)}`,
      `检验说明：${clean(order.qualityNote, 800) || '未填写'}`,
      `检验检查项：${JSON.stringify(order.qualityChecks || null)}`,
      `竣工检验确认项：${JSON.stringify(order.finalChecks || null)}`,
      `路试里程：${order.roadTestDistanceKm === undefined || order.roadTestDistanceKm === null ? '未记录' : order.roadTestDistanceKm}；路试结论：${clean(order.roadTestResult, 500) || '未记录'}`,
      `返工次数：${order.reworkCount || 0}；最近返工原因：${clean(order.reworkReason, 500) || '无记录'}`,
      '只陈述已记录的返工和竣工检验事实；检验通过不等于可以承诺未来无故障，不得写“绝对安全、永久正常、制动/路试合格”等无记录内容。没有返工记录就明确写“本单未登记返工”。'
    ]).join('\n');
  }
  if (section === 'unprocessed') {
    return common.concat([
      `暂缓、拒绝与暂时不用管的观察项：${JSON.stringify(unprocessedFacts(order))}`,
      '必须逐项保留名称、车主决定或观察状态及已记录原因；没有记录时写“无已确认的暂缓或拒绝项目，无单独登记的暂时不用管项”。不得新增维修建议或安全结论；需要补充建议时写“建议由门店结合后续检查与车主确认”。'
    ]).join('\n');
  }
  if (section === 'warranty') {
    const warranties = repairLines(order).map((line) => ({ name: line.name, warranty: clean(line.warranty, 120) }));
    return common.concat([
      `各项目已登记质保：${JSON.stringify(warranties)}`,
      `旧件处理：${clean(order.report && order.report.oldParts, 30) || '以各施工项登记为准'}`,
      '只能整理已登记的质保范围、期限和已填写的后续注意事项；没有明确质保期限时不得自行编造年限或里程，应写“具体质保范围与期限以门店和车主实际确认为准”。不得承诺未登记的免费维修。'
    ]).join('\n');
  }
  return common.concat([
    `结算事实：${JSON.stringify(settlementFacts(order))}`,
    '金额只能照抄给定事实，不得重新计算、估算或增加费用。说明应收、优惠、实收、支付方式及差异原因；诊断/拆检单不得写成维修项目结算。'
  ]).join('\n');
}

function buildPrompt(order, section, draft) {
  const definition = SECTIONS[section];
  if (!definition) throw badRequest('报告段落不正确');
  return redactSensitive([
    `你是汽车维修门店的交车报告整理助手。请起草“${definition.title}”段落，供门店员工逐段核对。`,
    '只依据下方事实和当前编辑文本，不编造维修、检测、路试、质保、优惠、支付或车主同意等事实。',
    '语气客观、简洁，面向车主，不使用内部字段名，不输出车牌、手机号、车架号或车主身份信息。',
    '不输出“可以安全继续行驶”“必须立即维修”等安全判定，不承诺未来不再发生故障。',
    `长度 40 到 ${definition.max} 个字符以内；可分条，使用中文序号或短横线。没有事实依据的内容明确写“待门店补充”，不要猜测。`,
    '只输出 JSON：{"text":"报告正文","reason":"一句说明依据或需要人工核对之处"}。不要 Markdown。',
    buildFacts(order, section, draft)
  ].join('\n\n'));
}

function localDraft(order, section) {
  const text = buildLocalDraft(order, section);
  return redactSensitive(text);
}

function buildLocalDraft(order, section) {
  if (section === 'completed') {
    const facts = completedFacts(order);
    const done = facts.filter((item) => item.completed);
    const pending = facts.filter((item) => !item.completed);
    return [
      done.length ? done.map((item) => `· ${item.name}${item.note ? `：${item.note}` : '：已完成施工，具体记录以本单施工档案为准'}`).join('\n') : '· 暂无已登记完工的施工项目',
      pending.length ? `待人工核对：${pending.map((item) => item.name).join('、')}` : ''
    ].filter(Boolean).join('\n');
  }
  if (section === 'quality') {
    const hasDistance = order.roadTestDistanceKm !== undefined && order.roadTestDistanceKm !== null;
    const roadTest = order.roadTestResult
      ? `路试记录：${hasDistance ? `${Number(order.roadTestDistanceKm) || 0} 公里；` : ''}${order.roadTestResult}`
      : '路试记录：未填写';
    return [
      `竣工检验：${qualityStatusText(order.qualityStatus)}`,
      order.qualityNote ? `检验说明：${order.qualityNote}` : '',
      roadTest,
      `返工记录：${order.reworkCount ? `本单登记返工 ${order.reworkCount} 次${order.reworkReason ? `，原因：${order.reworkReason}` : ''}` : '本单未登记返工'}`
    ].filter(Boolean).join('\n');
  }
  if (section === 'unprocessed') {
    const facts = unprocessedFacts(order);
    return facts.length
      ? facts.map((item) => `· ${item.name}（${item.status}）${item.reason ? `：${item.reason}` : ''}`).join('\n')
      : '本次无未检查、未施工或暂缓项目。';
  }
  if (section === 'warranty') {
    const terms = repairLines(order).filter((line) => clean(line.warranty, 120));
    return terms.length
      ? terms.map((line) => `· ${line.name}：${line.warranty}`).join('\n')
      : '具体质保范围与期限以门店和车主实际确认为准。后续注意事项请由门店员工按本单实际情况补充。';
  }
  const facts = settlementFacts(order);
  if (!facts) return '结算信息待门店核对。';
  return [
    facts.kind === 'diagnosis_only' ? '本次为诊断/拆检费用结算。' : '',
    `应收 ${facts.due} 元，实收 ${facts.paid} 元，支付方式：${facts.paymentMethod || '待补充'}。`,
    Number(facts.inspectionDiscount) || Number(facts.otherDiscount)
      ? `优惠：检测减免 ${facts.inspectionDiscount} 元，其他优惠 ${facts.otherDiscount} 元${facts.discountReason ? `（${facts.discountReason}）` : ''}。`
      : '',
    facts.differenceReason ? `差额说明：${facts.differenceReason}` : ''
  ].filter(Boolean).join('\n');
}

function parseResult(content, section, order) {
  let parsed;
  try {
    parsed = JSON.parse(String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch (error) {
    const match = String(content || '').match(/\{[\s\S]*\}/);
    if (match) {
      try { parsed = JSON.parse(match[0]); } catch (parseError) { parsed = null; }
    }
  }
  const text = redactSensitive(clean(parsed && parsed.text, SECTIONS[section].max));
  if (!text) throw new HttpError(502, '暂时无法起草本段，请直接手工填写', 'AI_INVALID_RESPONSE');
  return {
    section,
    title: SECTIONS[section].title,
    text,
    reason: clean(parsed.reason, 180),
    notice: 'AI 草稿，请对照本单事实逐段核对后采用'
  };
}

async function requestChat(prompt, configAi, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), configAi.timeoutMs || 30000);
  try {
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(`${configAi.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${configAi.apiKey}` },
      body: JSON.stringify({
        model: configAi.model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new HttpError(502, 'AI 暂时不可用，可使用事实初稿或手工填写', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 起草超时，请重试或手工填写', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 暂时不可用，可手工填写', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function draftSection(orderId, payload, auth, options = {}) {
  const order = options.order || await require('./order-service').loadOrder(orderId, auth.storeId);
  assertCanDraft(order);
  if (payload.section === 'warranty' && !repairLines(order).length && order.settlement.kind !== 'diagnosis_only') {
    throw badRequest('没有可整理的维修项目');
  }
  const configAi = options.config || config.reportAi;
  if (!configAi.baseUrl || !configAi.apiKey) {
    // 未配置模型时也提供明确的事实整理初稿，仍需门店员工逐段编辑采用。
    return {
      section: payload.section,
      title: SECTIONS[payload.section].title,
      text: localDraft(order, payload.section),
      reason: '由本单已记录事实整理，未调用 AI',
      notice: '请逐段核对、补充后采用',
      local: true
    };
  }
  const content = await requestChat(buildPrompt(order, payload.section, payload.draft), configAi, options);
  return parseResult(content, payload.section, order);
}

const SECTION_ORDER = ['completed', 'quality', 'unprocessed', 'warranty', 'settlement'];
const FULL_DRAFT_NOTICE = '全文已起草，请逐段核对后确认；未确认的段落不会写入交车记录';

function sectionsFor(order) {
  const diagnosisOnly = !!(order.settlement && order.settlement.kind === 'diagnosis_only');
  return diagnosisOnly ? ['settlement'] : SECTION_ORDER;
}

function localSection(order, section) {
  return {
    section,
    title: SECTIONS[section].title,
    text: localDraft(order, section),
    reason: '由本单已记录事实整理，未调用 AI',
    local: true
  };
}

// 全文起草：一次调用覆盖全部段落，店员只做核对；任何失败都退回本单事实初稿，不阻塞交车。
function buildFullPrompt(order, sections) {
  return redactSensitive([
    '你是汽车维修门店的交车报告整理助手。请一次性起草下列全部段落，供门店员工逐段核对。',
    '只依据下方各段事实，不编造维修、检测、路试、质保、优惠、支付或车主同意等事实。',
    '语气客观、简洁，面向车主，不使用内部字段名，不输出车牌、手机号、车架号或车主身份信息。',
    '不输出“可以安全继续行驶”“必须立即维修”等安全判定，不承诺未来不再发生故障。',
    '金额只能照抄给定事实，不得重新计算、估算或增加费用。',
    '没有事实依据的内容明确写“待门店补充”，不要猜测。',
    `只输出 JSON：{"sections":{${sections.map((key) => `"${key}":"正文"`).join(',')}},"reason":"一句说明依据或需要人工核对之处"}。不要 Markdown。`,
    sections.map((key) => `【${SECTIONS[key].title}】（不超过 ${SECTIONS[key].max} 字）\n${buildFacts(order, key, '')}`).join('\n\n')
  ].join('\n\n'));
}

function parseFullResult(content, sections) {
  const text = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      try { parsed = JSON.parse(match[0]); } catch (parseError) { parsed = null; }
    }
  }
  const bag = parsed && parsed.sections && typeof parsed.sections === 'object' ? parsed.sections : null;
  if (!bag) return null;
  const reason = clean(parsed.reason, 180);
  const rows = new Map();
  sections.forEach((key) => {
    const body = redactSensitive(clean(bag[key], SECTIONS[key].max));
    if (body) rows.set(key, { section: key, title: SECTIONS[key].title, text: body, reason, local: false });
  });
  return rows;
}

async function draftReport(orderId, auth, options = {}) {
  const order = options.order || await require('./order-service').loadOrder(orderId, auth.storeId);
  assertCanDraft(order);
  const sections = sectionsFor(order);
  const configAi = options.config || config.reportAi;
  const local = () => ({
    aiUsed: false,
    notice: FULL_DRAFT_NOTICE,
    sections: sections.map((key) => localSection(order, key))
  });
  if (!configAi.baseUrl || !configAi.apiKey) return local();
  let rows = null;
  let fallbackReason = '';
  try {
    const content = await requestChat(buildFullPrompt(order, sections), configAi, options);
    rows = parseFullResult(content, sections);
    if (!rows || !rows.size) fallbackReason = 'AI 返回内容不完整，已按本单事实整理初稿';
  } catch (error) {
    rows = null;
    fallbackReason = 'AI 暂时不可用，已按本单事实整理初稿';
  }
  if (!rows) return Object.assign(local(), { fallbackReason });
  return {
    aiUsed: true,
    notice: FULL_DRAFT_NOTICE,
    sections: sections.map((key) => rows.get(key) || localSection(order, key))
  };
}

module.exports = {
  SECTIONS,
  redactSensitive,
  completedFacts,
  unprocessedFacts,
  settlementFacts,
  assertCanDraft,
  buildPrompt,
  localDraft,
  assertSettlementTextConsistent,
  parseResult,
  draftSection,
  draftReport,
  sectionsFor,
  buildFullPrompt,
  parseFullResult
};
