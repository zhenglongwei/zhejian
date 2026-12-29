'use strict';

// 案例正文生成：交车后自动把工单事实整理成公开案例（标题 + 正文 + FAQ + 图片）。
// 店员只能改标题、FAQ 和图片；正文只读，需要更新时重新生成。
// 模型不可用时用同一套工单事实做确定性保底，并标记 aiFallback 提示重试。

const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { HttpError } = require('../lib/http-error');
const storage = require('./storage-service');
const { recordAudit } = require('./audit-service');
const { processCaseImage } = require('./case-image-processor');
const { detectPlateRegions } = require('./plate-detector');
const { analyzeLocalText } = require('./case-review-rules');
const { caseDetailInclude } = require('./case-service');
const { caseGeneratedContent, caseAmountSummary, publicMileageKm } = require('../domain/view');
const { lineDecision, quoteDecisionSummary } = require('../domain/owner-decisions');

const BODY_SECTION_KEY = 'body';
const BODY_SECTION_TITLE = '维修记录';
// 正文节点按工单流程依次排列，不合并、不改名：现象 → 检测 → 报价 → 施工 → 交车。
const BODY_NODES = [
  { key: 'symptom', title: '车主诉求' },
  { key: 'inspect', title: '检测过程' },
  { key: 'quote', title: '报价' },
  { key: 'repair', title: '施工过程' },
  { key: 'delivery', title: '交车结果' }
];
const STAGE_NODE_KEY = { inspect: 'inspect', repair: 'repair', quality: 'delivery' };
const INVOICE_FAQ = '能不能开票？';
const MAX_IMAGES = 8;
const FORBIDDEN_EVIDENCE = /certificate|invoice|document|id_card|license|bill|dashboard|belongings|plate|vin/i;
const PUBLIC_PRIVACY_RISK_CODES = new Set([
  'TEXT_PLATE', 'TEXT_PHONE', 'TEXT_VIN', 'TEXT_ID_CARD', 'TEXT_OWNER_NAME',
  'TEXT_WECHAT', 'TEXT_ADDRESS', 'TEXT_EXACT_DATE', 'TEXT_EXACT_DATETIME'
]);

function serviceError(status, code, message, data) {
  return new HttpError(status, message, code, data || null);
}

function cleanText(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

function yuan(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

function photoAllowed(photo) {
  if (!photo || photo.pendingRef) return false;
  if (!['inspect', 'repair', 'quality'].includes(String(photo.stage || ''))) return false;
  if (FORBIDDEN_EVIDENCE.test(String(photo.evidenceKind || ''))) return false;
  return storage.isManagedKey(photo.url);
}

// ---- 工单事实 ----

function caseFindings(order) {
  return (order.inspectionItems || []).filter((item) => {
    const result = String(item.result || '');
    if (result === 'normal' || result === 'na') return false;
    return result === 'abnormal' || item.state === 'fix' || item.state === 'watch';
  });
}

function agreedLines(order) {
  const lines = [];
  (order.quotes || []).forEach((quote) => {
    if (quote.status !== 'confirmed') return;
    (quote.lines || []).forEach((line) => {
      if (lineDecision(line, quote) !== 'agree') return;
      lines.push({ line, kind: quote.kind === 'supplement' ? 'supplement' : 'main' });
    });
  });
  return lines;
}

function monthText(order) {
  const raw = order.startedAt || order.repairCompletedAt || order.deliveredAt;
  const date = raw ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
}

function durationText(order) {
  const started = order.startedAt ? new Date(order.startedAt) : null;
  const finished = order.repairCompletedAt ? new Date(order.repairCompletedAt) : null;
  if (!started || !finished) return '';
  const hours = (finished.getTime() - started.getTime()) / 3600000;
  if (!(hours > 0) || hours > 24 * 30) return '';
  if (hours < 1) return '约 1 小时内';
  if (hours < 10) return `约 ${Math.max(1, Math.round(hours * 2) / 2)} 小时`;
  return `约 ${Math.round(hours)} 小时`;
}

function inspectionFacts(order) {
  const items = order.inspectionItems || [];
  const resultLabel = (value) => {
    const result = String(value || '');
    if (result === 'normal') return '正常';
    if (result === 'abnormal') return '异常';
    if (result === 'na') return '不适用';
    return '未检查';
  };
  const abnormal = items.filter((item) => item.result === 'abnormal' || item.state === 'fix');
  return {
    total: items.length,
    abnormalCount: abnormal.length,
    abnormal: abnormal.map((item) => ({ id: item.id || '', name: cleanText(item.name), note: cleanText(item.note) })),
    all: items.map((item) => ({
      id: item.id || '',
      name: cleanText(item.name),
      result: resultLabel(item.result),
      note: cleanText(item.note)
    }))
  };
}

// 车主对已确认报价的逐项决定（同意 / 暂缓 / 不做）。已确认报价里车主没单独改过的行按「同意」算（历史兼容）。
// 暂缓、不做也照实记下来：被车主否掉的项目留在记录里，比只写「同意」更经得起核对。
// ownerLink 只有在每一份已确认报价都由车主本人经专属链接确认时才为 true。
function quoteConfirmation(order) {
  const confirmed = (order.quotes || []).filter((quote) => quote.status === 'confirmed');
  const counts = confirmed.reduce((sum, quote) => {
    const summary = quoteDecisionSummary(quote);
    sum.agreed += summary.agree;
    sum.deferred += summary.defer;
    sum.rejected += summary.reject;
    return sum;
  }, { agreed: 0, deferred: 0, rejected: 0 });
  if (!counts.agreed && !counts.deferred && !counts.rejected) return null;
  return {
    ...counts,
    ownerLink: confirmed.every((quote) => quote.confirmChannel === 'owner_link')
  };
}

function quoteFacts(order) {
  const amounts = caseAmountSummary(order);
  const settlement = order.settlement || null;
  const inspectionDiscountCents = settlement ? Number(settlement.inspectionDiscountCents || 0) : 0;
  const otherDiscountCents = settlement ? Number(settlement.otherDiscountCents || 0) : 0;
  const discountCents = inspectionDiscountCents + otherDiscountCents;
  const paidCents = settlement ? Number(settlement.paidCents || 0) : 0;
  // 拆检费减免时在那一行标「（减免）」，不减免就没有这个标记。
  const isInspectionFee = (project) => /拆检|诊断/.test(`${project.name || ''}`)
    || project.kind === 'diagnosis';
  return {
    totalCents: amounts.totalCents,
    inspectionDiscountCents,
    otherDiscountCents,
    discountCents,
    paidCents: paidCents > 0 ? paidCents : Math.max(0, amounts.totalCents - discountCents),
    dueCents: Math.max(0, amounts.totalCents - discountCents),
    confirmation: quoteConfirmation(order),
    items: amounts.projects.map((project) => {
      const hasParts = project.supplyType === 'parts';
      const brand = hasParts ? cleanText(project.partBrand) : '';
      const model = hasParts ? cleanText(project.partModel) : '';
      const spec = [brand, model].filter(Boolean).join(' / ');
      const feeSplit = project.feeSplit ? {
        partsFeeCents: Number(project.feeSplit.partsFeeCents) || 0,
        laborFeeCents: Number(project.feeSplit.laborFeeCents) || 0,
        otherFeeCents: Number(project.feeSplit.otherFeeCents) || 0,
        note: cleanText(project.feeSplit.note)
      } : null;
      return {
        lineId: project.lineId || '',
        // 纯服务/工时行不显示配件品牌型号；含配件行把品牌型号跟在项目名后。
        name: [cleanText(project.name), spec].filter(Boolean).join('（') + (spec ? '）' : ''),
        kind: project.kind,
        qty: Number(project.qty) || 0,
        unit: cleanText(project.unit),
        priceCents: Number(project.priceCents) || 0,
        amountCents: project.amountCents,
        supplyType: project.supplyType || 'service',
        partBrand: brand,
        partModel: model,
        warranty: hasParts ? cleanText(project.warranty) : '',
        // 配件、工时、其他费用分项：门店填了费用构成才展示，工时费能被单独看见。
        feeSplit,
        // 只有拆检费这一项会因为检测减免而标减免。
        discounted: inspectionDiscountCents > 0 && isInspectionFee(project)
      };
    })
  };
}

// 报价节点由系统按工单事实生成，不让模型编数字。
// 检测节点只写统计和异常项，全部检查项放在 caseFacts 里由页面折叠展示。
function inspectionText(inspection) {
  if (!inspection.total) return '本单没有记录预检项目。';
  const head = `共检查 ${inspection.total} 项，发现 ${inspection.abnormalCount} 项异常。`;
  if (!inspection.abnormalCount) return head;
  return [head].concat(inspection.abnormal.map((item) => `${item.name}${item.note ? `：${item.note}` : ''}`)).join('\n');
}

// 施工说明如果只是重复项目名或状态（「更换机油」写「更换机油」/「已更换」/「更换机滤」），
// 放进公开案例只会占版面，直接不展示；有实际动作、规格、验证结果的说明才保留。
function meaningfulWorkNote(name, note) {
  const rawName = cleanText(name);
  const rawNote = cleanText(note);
  if (!rawNote) return '';
  const compact = (value) => value.replace(/[\s，。；;、,.!！?？:：]/g, '');
  const compactName = compact(rawName);
  const compactNote = compact(rawNote);
  if (!compactNote || compactNote === compactName) return '';
  if (compactNote.length >= 2 && (compactName.includes(compactNote) || compactNote.includes(compactName))) return '';
  if (/^(已?完工|已?完成|已?更换|已?拆装|已?安装|已?修好|ok|正常|无|好)$/i.test(compactNote)) return '';
  const action = compactName.slice(0, 2);
  if (compactNote.length <= 6 && compactNote.slice(0, 2) === action
    && /^(更换|拆装|安装|维修|检查|清洗|调整)$/.test(action)) return '';
  return rawNote;
}

function worksText(facts) {
  const works = (facts.works || []).filter((work) => work.name);
  if (!works.length) return '本单没有记录施工项目。';
  // 按施工项逐条排列：哪一项、做了什么。
  return works.map((work, index) => (
    `${index + 1}. ${work.name}${work.note ? `：${work.note}` : ''}`
  )).join('\n');
}

function deliveryText(facts) {
  const lines = [];
  const stripEnd = (value) => cleanText(value).replace(/[。；;，,.\s]+$/, '');
  const quality = facts.quality || {};
  if (quality.passed) {
    const note = stripEnd(quality.note);
    lines.push(note ? `竣工质量检查通过：${note}。` : '竣工质量检查通过。');
  } else if (stripEnd(quality.note)) {
    lines.push(`竣工质量检查：${stripEnd(quality.note)}。`);
  }
  if (facts.roadTest) lines.push(`路试：${stripEnd(facts.roadTest)}。`);
  if (facts.delivery && facts.delivery.warrantyNote) lines.push(`质保：${stripEnd(facts.delivery.warrantyNote)}。`);
  if (facts.delivery && facts.delivery.unprocessed) lines.push(`本次未处理：${stripEnd(facts.delivery.unprocessed)}。`);
  return lines.length ? lines.join('\n') : '已按确认项目完成施工并交车。';
}

// 车主诉求直接引用接车节点里车主说的话，不做改写；标题已经写着「车主诉求」，正文不再重复。
function symptomText(facts) {
  return facts.request || '车主没有留下文字诉求。';
}

function buildCaseFacts(facts) {
  return {
    vehicle: facts.vehicle,
    inspection: facts.inspection,
    quote: facts.quote,
    // 施工时间与耗时由系统按工单时间戳算好存这里；门店可在案例页覆盖，不改工单。
    serviceMonth: facts.serviceMonth || '',
    duration: facts.duration || '',
    // 施工项清单：页面按项排列，图片按 work id 挂到对应项下。
    works: (facts.works || []).map((work) => ({ id: work.id || '', name: work.name, note: work.note || '' }))
  };
}

function buildFacts(order) {
  const vehicle = order.vehicle || {};
  const amounts = caseAmountSummary(order);
  const settlement = order.settlement || null;
  const findings = caseFindings(order);
  const nameOf = (item) => cleanText(item.name);
  const mileageKm = publicMileageKm(order.intakeMileage);
  return {
    store: {
      name: cleanText(order.store && order.store.name),
      city: cleanText(order.store && order.store.city),
      invoiceNote: cleanText(order.store && order.store.invoiceNote)
    },
    vehicle: {
      name: [cleanText(vehicle.brand), cleanText(vehicle.model)].filter(Boolean).join(' '),
      modelYear: cleanText(vehicle.modelYear),
      mileageText: mileageKm ? `约 ${Math.round(mileageKm / 10000)} 万公里` : ''
    },
    condition: cleanText(order.symptomCondition),
    // 接车节点里车主自己的表述，正文「车主诉求」直接引用。
    request: cleanText(order.ownerRequest) || cleanText(order.symptomCondition),
    findings: findings.map((item) => ({
      part: cleanText(item.bodyPart),
      name: nameOf(item),
      note: cleanText(item.note),
      severity: item.state === 'fix' ? '需处理' : '建议关注'
    })),
    // 检测清单与报价明细是结构化数据，正文只写结论。
    inspection: inspectionFacts(order),
    quote: quoteFacts(order),
    items: amounts.projects.map((project) => ({
      name: project.name,
      kind: project.kind,
      amountCents: project.amountCents,
      warranty: cleanText(project.warranty)
    })),
    amounts: {
      totalCents: amounts.totalCents,
      mainQuoteCents: amounts.mainQuoteCents,
      supplementCents: amounts.supplementCents,
      agreedItemCount: amounts.agreedItemCount,
      inspectionDiscountCents: settlement ? Number(settlement.inspectionDiscountCents || 0) : 0,
      otherDiscountCents: settlement ? Number(settlement.otherDiscountCents || 0) : 0,
      paidCents: settlement ? Number(settlement.paidCents || 0) : 0,
      dueCents: settlement ? Number(settlement.dueCents || 0) : 0
    },
    works: (order.repairWorks || [])
      .filter((work) => work.completedAt)
      .map((work) => ({
        id: work.id || '',
        quoteLineId: work.quoteLineId || '',
        name: work.name,
        note: meaningfulWorkNote(work.name, work.note)
      })),
    quality: {
      passed: order.qualityStatus === 'passed',
      note: cleanText(order.qualityNote),
      items: (order.qualityChecks && Array.isArray(order.qualityChecks.projectResults)
        ? order.qualityChecks.projectResults : []).map((project) => ({
        name: project.name,
        result: project.result === 'passed' ? '通过' : (project.result === 'issue' ? '发现异常' : '未做'),
        note: cleanText(project.note)
      }))
    },
    roadTest: cleanText(order.roadTestResult),
    serviceMonth: monthText(order),
    duration: durationText(order),
    delivery: {
      warrantyNote: cleanText(order.report && order.report.warrantyNote),
      unprocessed: cleanText(order.report && order.report.unprocessed)
    }
  };
}

// ---- 模型调用 ----

function visionConfig() {
  const ai = config.caseReview.vision || {};
  if (!ai.enabled || !ai.apiKey || !ai.baseUrl) return null;
  return ai;
}

function textConfig() {
  const ai = config.caseReview.semantic || {};
  if (!ai.enabled || !ai.apiKey || !ai.baseUrl) return null;
  return ai;
}

async function postChat(ai, body, fetchImpl) {
  const impl = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ai.timeoutMs || 60000);
  try {
    const response = await impl(`${ai.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
      body: JSON.stringify({ model: ai.model, temperature: 0.2, messages: body, max_tokens: 2600 }),
      signal: controller.signal
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.warn('[case-generation] provider HTTP', response.status, detail.slice(0, 200));
      throw serviceError(502, 'CASE_AI_UNAVAILABLE', '内容生成服务暂时不可用');
    }
    const result = await response.json();
    const message = result && result.choices && result.choices[0] && result.choices[0].message;
    return cleanText(message && message.content);
  } catch (error) {
    if (error && error.code) throw error;
    throw serviceError(502, 'CASE_AI_UNAVAILABLE', '内容生成服务暂时不可用');
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text) {
  if (!text) return null;
  let value = text.trim();
  const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) value = fence[1].trim();
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(value.slice(start, end + 1));
  } catch (error) {
    return null;
  }
}

async function toThumb(buffer) {
  try {
    // 只为模型判断压缩，不落盘；缺失 sharp 时退回原图。
    const sharp = require('sharp');
    return await sharp(buffer, { failOn: 'error', limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78 })
      .toBuffer();
  } catch (error) {
    return buffer;
  }
}

// 均值哈希：工单里连拍的两张同场景照片只保留一张。
async function averageHash(buffer) {
  try {
    const sharp = require('sharp');
    const { data } = await sharp(buffer, { failOn: 'none', limitInputPixels: 40_000_000 })
      .rotate()
      .resize(8, 8, { fit: 'fill' })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const average = data.reduce((sum, value) => sum + value, 0) / data.length;
    return Array.from(data).map((value) => (value >= average ? '1' : '0')).join('');
  } catch (error) {
    return '';
  }
}

function hashDistance(left, right) {
  if (!left || !right || left.length !== right.length) return Number.MAX_SAFE_INTEGER;
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) distance += 1;
  }
  return distance;
}

// 图注只能描述画面里看得到的东西；「全新」「已更换」这类结论需要工单事实支撑，模型不能自己下。
// 命中就整条丢掉，宁可没图注，也不写一句无法核实的断言。
const UNVERIFIABLE_CAPTION = /全新|已换|已更换|换新|已修复|已修好|修复完成|施工完成|已安装|新件/;

function sanitizeCaption(value) {
  const caption = cleanText(value).slice(0, 80);
  if (!caption) return '';
  if (UNVERIFIABLE_CAPTION.test(caption)) return '';
  return caption;
}

// 给视觉模型的本单项目上下文：选图要判断照片是否属于这一单，不是单看照片有没有信息量。
function photoProjectContext(facts) {
  const source = facts || {};
  return {
    已完工施工项: ((source.works || []).map((work) => cleanText(work.name)).filter(Boolean)),
    确认报价项目: (((source.quote && source.quote.items) || []).map((entry) => cleanText(entry.name)).filter(Boolean)),
    异常检查项: (((source.inspection && source.inspection.abnormal) || []).map((entry) => cleanText(entry.name)).filter(Boolean))
  };
}

// 照片必须能落到本单真实项目上：绑了施工项/检查项的必须存在；
// 施工环节的照片没绑具体施工项就进不了正文（否则只能挂在施工段末尾，容易张冠李戴）。
function photoEligible(photo, facts) {
  const source = facts || {};
  const workIds = new Set((source.works || []).map((work) => String(work.id || '')).filter(Boolean));
  const itemIds = new Set(((source.inspection && source.inspection.all) || []).map((item) => String(item.id || '')).filter(Boolean));
  const workId = photo && photo.workId ? String(photo.workId) : '';
  const inspectionItemId = photo && photo.inspectionItemId ? String(photo.inspectionItemId) : '';
  if (workId) return workIds.has(workId);
  if (inspectionItemId) return itemIds.has(inspectionItemId);
  if (String(photo && photo.stage || '') === 'repair') return false;
  return true;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function errBrief(error) {
  return (error && (error.code || error.name || error.message)) || 'UNKNOWN';
}

async function analyzePhotos(photos, options = {}) {
  const ai = options.visionConfig === null ? null : (options.visionConfig || visionConfig());
  const readable = [];
  for (const photo of photos) {
    try {
      const key = storage.keyFromUrl(photo.url);
      // 先用签名校验确认原图属于本门店私有目录，再强制读回二进制内容（不走 redirect 模式）。
      storage.signDownloadUrl(key, photo.storeId || undefined);
      const stored = await storage.readImageBuffer(key, { redirect: false });
      if (!stored || !Buffer.isBuffer(stored.buffer) || !stored.buffer.length) continue;
      readable.push({ photo, buffer: stored.buffer, thumb: await toThumb(stored.buffer) });
    } catch (error) {
      // 读不到原图的照片直接跳过，不影响其他图片。
    }
  }
  if (!readable.length) return [];
  if (ai) {
    // 一张图一次请求：多图一次发容易超时，超时后整批判不了，所有图都会被误标成需打码。
    const results = await mapLimit(readable, 3, async (entry) => {
      const content = [{
        type: 'text',
        text: [
          '你是汽修门店的案例编辑。判断这张照片对一篇公开维修案例是否有实质作用。',
          '有实质作用指：能证明故障真实存在、能体现工艺/工序、能支撑价格合理、或能作为判断依据。',
          '没有这种作用的照片（随手拍、仪表随机画面、无关环境、重复构图）一律不要。',
          '先对照下面的「本单项目」判断照片是否属于这一单：照片内容必须能对应本单的施工项目或检测项目。',
          '与本单项目无关的照片（例如本单只换了机油却出现刹车盘特写）、看不出属于本单哪一项的照片，useful 一律给 false。',
          'caption 只写画面里直接看得到的内容，20字内；不得写「全新」「已更换」「换新」「已修好」「施工完成」这类画面确认不了的结论。',
          '同时判断照片上是否有需要遮挡的敏感信息：人脸（含车底、举升机下露出的司机脸、侧脸）、工服姓名牌、手机屏幕、单据/证件、绿色新能源车牌。',
          '蓝牌和黄牌可以自动打码，不要算作需要人工打码。',
          'needsMask 必须明确给出 true 或 false：画面里没有上述敏感信息就明确给 false；不确定是否有可识别人脸时才给 true。',
          `本单项目：${JSON.stringify(options.projectContext || {})}`,
          '只返回 JSON，不要解释：{"photos":[{"photoId":"照片ID","useful":true,"reason":"一句话原因","caption":"这张图说明了什么，20字内","needsMask":false}]}'
        ].join('\n')
      }];
      content.push({ type: 'text', text: `photoId=${entry.photo.id}` });
      content.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${entry.thumb.toString('base64')}` }
      });
      try {
        const raw = await postChat(ai, [{ role: 'user', content }], options.fetchImpl);
        const parsed = parseJson(raw);
        const list = parsed && Array.isArray(parsed.photos) ? parsed.photos : [];
        const verdict = list.find((item) => String(item && item.photoId || '') === String(entry.photo.id))
          || (list.length === 1 ? list[0] : {});
        return {
          photo: entry.photo,
          buffer: entry.buffer,
          useful: verdict.useful === true,
          reason: cleanText(verdict.reason),
          caption: sanitizeCaption(verdict.caption),
          // 模型对这张图明确说没有敏感信息才放行；单张失败或没给结论只影响这张图。
          needsMask: verdict.needsMask !== false
        };
      } catch (error) {
        console.warn('[case-generation] vision unavailable', entry.photo.id, errBrief(error));
        return {
          photo: entry.photo,
          buffer: entry.buffer,
          useful: true,
          reason: '',
          caption: '',
          needsMask: true
        };
      }
    });
    return results;
  }
  // 模型不可用：按环节保底选图；无法判断敏感信息时全部按需要打码处理。
  return readable.map((entry, index) => ({
    photo: entry.photo,
    buffer: entry.buffer,
    useful: index < MAX_IMAGES,
    reason: '',
    caption: '',
    needsMask: true
  }));
}

// ---- 正文生成 ----

// 送模的事实改成中文标签，避免模型把 inspectionDiscountCents 这类内部字段名抄进 FAQ。
function promptFacts(facts) {
  const yuanText = (cents) => `${yuan(cents)} 元`;
  const vehicle = facts.vehicle || {};
  return {
    车型: vehicle.name || '未记录',
    年款: vehicle.modelYear || '',
    里程: vehicle.mileageText || '未记录',
    门店: (facts.store && facts.store.name) || '',
    城市: (facts.store && facts.store.city) || '',
    车主诉求: facts.request || '未记录',
    检测: {
      检查项数: facts.inspection.total,
      异常项: (facts.inspection.abnormal || []).map((entry) => ({
        部位: entry.name,
        现象: entry.note || ''
      }))
    },
    报价: {
      项目: (facts.quote.items || []).map((entry) => ({
        名称: entry.name,
        金额: yuanText(entry.amountCents),
        是否减免: entry.discounted ? '是' : '否',
        费用构成: entry.feeSplit ? {
          配件: yuanText(entry.feeSplit.partsFeeCents),
          工时: yuanText(entry.feeSplit.laborFeeCents),
          其他: yuanText(entry.feeSplit.otherFeeCents)
        } : undefined,
        质保: entry.warranty || undefined
      })),
      实收: yuanText(facts.quote.paidCents)
    },
    施工: (facts.works || []).map((work) => ({
      项目: work.name,
      说明: work.note || ''
    })),
    施工时间: facts.serviceMonth || '',
    施工耗时: facts.duration || '',
    质保: (facts.delivery && facts.delivery.warrantyNote) || ''
  };
}

// FAQ 面向 AI 搜索：问句要是车主真会问、脱离案例也能看懂的具体问题。
// 这里只列「车主关心哪些维度」，不提供可直接照抄的问句。
const OWNER_CONCERNS = [
  '安全与用车：不处理会不会影响安全、还能不能继续开',
  '故障原因：为什么会出现本单的故障或磨损',
  '维修必要性：为什么必须做这项处理，有没有更简单的替代方案',
  '费用构成：价格里配件、工时各花在哪，是否合理',
  '配件选择：配件类型/品牌和大概寿命',
  '效果与复发：怎么判断已经修好、以后还会不会再出现',
  '修车后注意：交车后怎么用车、需不需要复查',
  '质保：本次维修质保多久、再出同样问题怎么办'
];

// 真实提问只借来理解「车主关心什么」，带车牌/电话/证件的一律不进提示词。
function filterOwnerQuestionHints(rows) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : [])
    .map((row) => cleanText(row && row.question))
    .filter((question) => {
      if (question.length < 6 || question.length > 40) return false;
      if (/\d{7,}/.test(question)) return false;
      if (/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-Z][A-Z0-9]{5}/.test(question)) return false;
      if (/@|微信|身份证|VIN/i.test(question)) return false;
      if (seen.has(question)) return false;
      seen.add(question);
      return true;
    })
    .slice(0, 12);
}

async function loadOwnerQuestionHints() {
  try {
    const rows = await prisma.ownerQuestion.findMany({
      orderBy: { askedAt: 'desc' },
      take: 120,
      select: { question: true }
    });
    return filterOwnerQuestionHints(rows);
  } catch (error) {
    return [];
  }
}

function factsPrompt(facts, ownerHints = []) {
  const hintLines = ownerHints.length
    ? ['', '车主近期真实提问（只用来判断车主关心什么，不要照抄、不要提来源）：', ...ownerHints.map((question) => `- ${question}`)]
    : [];
  return [
    '你是汽修门店的案例编辑，把一张真实工单整理成可以公开的维修案例标题和常见问题，供车主阅读、供 AI 搜索引用（GEO）。',
    '要求：',
    '1. 只写事实，不编造检查数值、配件品牌和结论；事实没写到的不要补。',
    '2. 不写车主姓名、电话、车牌、VIN、住址、单据和证件信息；里程一律写成区间，如「约 8 万公里」。',
    '3. 只返回标题和 FAQ：正文（车主诉求、检测过程、报价、施工过程、交车结果）全部由系统按工单事实拼装，不要输出 body。',
    '4. 语气平实，不夸大、不承诺、不做营销，不写「彻底解决」「最好」这类词。',
    'FAQ 面向 AI 搜索，只写车主真正关心、且本单事实答得上的问题：',
    '5. 先按车主真实关切排序：安全风险与能否继续开、故障原因、是否必须修及替代方案、费用构成是否合理、配件与施工质量、怎么判断修好与会不会复发、用车注意、质保。',
    '6. 从「车主真实关切」里挑 4 个与本单最相关的维度，用真实车主会搜、会当面问的话来问。每题只问一件事，句式各不相同；问题必须写具体：把本单的故障现象、部件或维修项目写进问句，不看文章也知道在问什么。不要套「车型 + 项目 + 这例 + 问法」公式，最多一题自然提到车型。禁止直接照抄下面对应维度的文字，禁止出现「这个问题」「这种情况」「这个故障」「这项维修」「这例」「本单」「本次维修」「这次维修」这类指代或案例口吻；不要问「这次做了哪些项目」「换了什么」这种只是复述正文清单的问题。',
    '7. 答案像门店师傅当面跟车主说话：先用一句话给结论，再说这类问题平时怎么判断（通用常识），最后落到本单实际怎么处理、回去注意什么。各条答案的开头和句式不要雷同，50–120 字，别为凑字数加套话。',
    '8. 不许有模板腔：不写「这例」「本单」「工单显示」「根据工单记录」「综上」这类词或开头总结句，不分点、不加小标题、不用「首先/其次/最后」。',
    '9. 严禁内部口吻和内部数据：不写字段名、英文标识、「分」「系统自动」「工单显示」「依据工单」「非人工调整」「折扣机制」这类词；金额只写「元」。',
    '10. 不写「这次维修后某某还存在吗」「是否正常」这类自问自答，不写开票问题（系统统一补充）。',
    '11. 不编造具体市场价区间（如「同级车普遍 400–600 元」）和未经本单事实确认的保养周期、里程或质保期；常识建议不落具体数字，或写明以保养手册为准。',
    '车主真实关切（只用来选维度，不要照抄文字，要用本单具体故障/项目写成问句）：',
    ...OWNER_CONCERNS.map((concern, index) => `${index + 1}. ${concern}`),
    ...hintLines,
    '只返回 JSON，不要解释：',
    '{"title":"车型 + 年款 + 做了什么，40字内","faq":[{"question":"问题","answer":"回答"}]}',
    '',
    `工单事实：${JSON.stringify(promptFacts(facts))}`
  ].join('\n');
}

function bodyTextOf(nodes) {
  return nodes.map((node) => `「${node.title}」\n${node.text}`).join('\n\n');
}

function nodeKeyForStage(stage) {
  return STAGE_NODE_KEY[String(stage || '')] || 'repair';
}

// 正文全部按工单结构化事实拼装：诉求、检测、施工、交车四段文字 + 报价金额表。
// 交车结果不再交给模型润色——模型容易补出「纸质保养记录」「质保期限」这类工单里没有的承诺。
function composeNodes(facts) {
  // 旧规则文案里的「没有记录」占位行不进正文。
  const PLACEHOLDER = /(?:没有记录|没有登记|未记录|未登记|暂无)$/;
  const clean = (value) => String(value || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !PLACEHOLDER.test(line))
    .join('\n');
  return [
    { key: 'symptom', title: '车主诉求', text: clean(symptomText(facts)) },
    { key: 'inspect', title: '检测过程', text: clean(inspectionText(facts.inspection)) },
    // 报价不写正文文字，页面和公开页只渲染金额表格（数据在 caseFacts.quote）。
    { key: 'repair', title: '施工过程', text: clean(worksText(facts)) },
    { key: 'delivery', title: '交车结果', text: clean(deliveryText(facts)) }
  ].filter((node) => node.text);
}

function invoiceFaq(facts) {
  const paid = Number(facts.amounts.paidCents || 0);
  const amount = paid > 0 ? `本单实收 ${yuan(paid)} 元可开票` : '本单金额可开票';
  // 开票口径由门店在门店资料里维护，写清楚才能被车主和 AI 直接引用；没填就提示提前向门店确认。
  const invoiceNote = cleanText(facts.store && facts.store.invoiceNote).replace(/[。；;，,\s]+$/, '');
  const policy = invoiceNote || '支持开具发票；能开普票还是专票、税率和需要提供什么开票信息，请提前跟门店确认';
  return {
    question: INVOICE_FAQ,
    answer: `可以开票。${policy}。${amount}。`,
    fixed: true
  };
}

// 内部口吻和字段名不能出现在公开 FAQ 里；命中的整句直接丢掉。
const FAQ_INTERNAL = /(系统自动|工单显示|依据工单|非人工调整|折扣机制|结算记录为准|inspectionDiscount|[a-z]+[A-Z][a-zA-Z]*)/;
// 案例模板口吻的问句一律不要：FAQ 要像车主会问的话，每题独立成立。
const FAQ_TEMPLATE_QUESTION = /(这例|本单|本案例|该工单|本次维修|这次维修|这项维修)/;
// 没有具体主语的泛问句（「这个问题不处理会怎样」）脱离案例就读不懂，不能当 FAQ。
const FAQ_VAGUE_QUESTION = /(这个问题|这种情况|这个故障|这个毛病|这种问题|该项问题|这项问题|本次问题|该问题|上述问题)/;

function sanitizeFaqText(value, options = {}) {
  let normalized = cleanText(value)
    .replace(/(\d+(?:\.\d+)?)\s*分（即\s*([^）]+)）/g, '$2')
    // 模型爱用的模板开头直接抹掉，读起来才像人话。
    .replace(/^(?:这例公开档案里|根据工单记录|根据记录显示|本单记录显示)[，,：:]?/, '')
    .replace(/这例公开档案里[，,]?/g, '');
  if (!options.question) {
    normalized = normalized
      .replace(/这例/g, '这辆车')
      .replace(/本单/g, '这次');
  }
  const sentences = normalized.match(/[^。！？]+[。！？]?/g) || [];
  return sentences
    .filter((sentence) => !FAQ_INTERNAL.test(sentence))
    .join('')
    .trim();
}

function faqQuestionKey(question) {
  return String(question || '').replace(/[\s，,。.！!？?：:；;、"'“”‘’（）()]/g, '').toLowerCase();
}

function normalizeFaq(items, facts) {
  const seen = new Set();
  const list = (Array.isArray(items) ? items : []).map((entry) => ({
    question: sanitizeFaqText(entry && entry.question, { question: true }).slice(0, 120),
    answer: sanitizeFaqText(entry && entry.answer).slice(0, 1200),
    fixed: false
  })).filter((entry) => {
    if (entry.question.length < 5 || entry.answer.length < 4) return false;
    if (FAQ_TEMPLATE_QUESTION.test(entry.question)) return false;
    if (FAQ_VAGUE_QUESTION.test(entry.question)) return false;
    if (/开票|发票|专票|普票/.test(entry.question)) return false;
    const key = faqQuestionKey(entry.question);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return list.slice(0, 4).concat(invoiceFaq(facts));
}

async function generateContent(facts, options = {}) {
  const ai = options.textConfig === null ? null : (options.textConfig || textConfig());
  if (!ai) throw serviceError(503, 'CASE_AI_UNAVAILABLE', '内容生成服务暂时不可用');
  const raw = await postChat(ai, [{
    role: 'user',
    content: factsPrompt(facts, await loadOwnerQuestionHints())
  }], options.fetchImpl);
  const parsed = parseJson(raw);
  const title = cleanText(parsed && parsed.title).slice(0, 60);
  if (!title) throw serviceError(502, 'CASE_AI_OUTPUT_INVALID', '生成内容不完整');
  // 标题和 FAQ 由模型写；正文五段全部按工单事实拼装，模型不参与。
  const body = composeNodes(facts);
  if (body.length < 3) throw serviceError(502, 'CASE_AI_OUTPUT_INVALID', '生成内容不完整');
  const faq = normalizeFaq(parsed && parsed.faq, facts);
  // 模型至少给出 3 条像车主提问的有效 FAQ，否则走保底并提示重试，避免整页只剩开票一条。
  if (faq.filter((entry) => !entry.fixed).length < 3) {
    throw serviceError(502, 'CASE_AI_OUTPUT_INVALID', '生成内容不完整');
  }
  return {
    title,
    body,
    bodyText: bodyTextOf(body),
    caseFacts: buildCaseFacts(facts),
    faq
  };
}

function privacyRisks(content) {
  const review = analyzeLocalText({
    title: content.title,
    sections: [{ key: BODY_SECTION_KEY, title: BODY_SECTION_TITLE, body: content.bodyText }],
    fields: content.faq.map((entry, index) => ({
      fieldKey: `faq_${index}`,
      field: '常见问题',
      body: `${entry.question} ${entry.answer}`
    }))
  });
  return (review.riskCodes || []).filter((code) => PUBLIC_PRIVACY_RISK_CODES.has(code));
}

async function rewriteContent(content, risks, facts, options = {}) {
  const ai = options.textConfig === null ? null : (options.textConfig || textConfig());
  if (!ai) throw serviceError(503, 'CASE_AI_UNAVAILABLE', '内容生成服务暂时不可用');
  const raw = await postChat(ai, [{
    role: 'user',
    content: [
      '下面这篇公开维修案例被本地隐私规则判定含有不能公开的信息。',
      `命中的规则：${risks.join('、')}。`,
      '请改写标题和常见问题，删掉车牌、电话、VIN、车主姓名、微信、详细地址和精确日期/时间，其他事实保持不变，不要新增内容。',
      '正文由系统按工单事实拼装，不用返回。',
      '只返回同样的 JSON：{"title":"...","faq":[{"question":"...","answer":"..."}]}',
      '',
      JSON.stringify({
        title: content.title,
        faq: content.faq.filter((entry) => !entry.fixed)
      })
    ].join('\n')
  }], options.fetchImpl);
  const parsed = parseJson(raw);
  const body = composeNodes(facts);
  const title = cleanText(parsed && parsed.title).slice(0, 60);
  if (!title || body.length < 3) throw serviceError(502, 'CASE_AI_OUTPUT_INVALID', '改写后的内容不完整');
  return {
    title,
    body,
    bodyText: bodyTextOf(body),
    faq: normalizeFaq(parsed && parsed.faq, { amounts: {} })
      .filter((entry) => !entry.fixed)
      .concat(content.faq.filter((entry) => entry.fixed))
  };
}

// 模型不可用时的保底：正文同样按工单事实拼装。
function fallbackNodes(generated, facts) {
  return composeNodes(facts);
}

function fallbackContent(item) {
  const generated = caseGeneratedContent(item.order, item.payload);
  const faqSection = (generated.sections || []).find((section) => section.sectionKey === 'faq');
  const faq = [];
  String(faqSection && faqSection.body || '').split(/\n{2,}/).forEach((block) => {
    const match = block.trim().match(/^问[:：]\s*([\s\S]*?)\n答[:：]\s*([\s\S]*?)(?:\n依据[:：][\s\S]*)?$/);
    if (match) faq.push({ question: match[1].trim(), answer: match[2].trim(), fixed: false });
  });
  const facts = buildFacts(item.order);
  const body = fallbackNodes(generated, facts);
  return {
    title: cleanText(generated.title).slice(0, 60),
    body,
    bodyText: bodyTextOf(body),
    caseFacts: buildCaseFacts(facts),
    faq: normalizeFaq(faq, facts)
  };
}

// ---- 落库 ----

async function setStep(caseId, storeId, aiStep) {
  await prisma.publicCase.updateMany({
    where: { id: caseId, storeId, aiStatus: 'running' },
    data: { aiStep }
  }).catch(() => {});
}

function publicUrlFor(caseId, imageId) {
  const base = String(config.publicBaseUrl || '').replace(/\/+$/, '');
  const api = !base ? '/api/v1' : (/\/api\/v1$/.test(base) ? base : `${base}/api/v1`);
  return `${api}/public/case-images/${encodeURIComponent(imageId)}`;
}

// 单独跑一次敏感信息判断：不与「这张图有没有用」混在一个问题里，避免顺带漏判人脸。
// 同样一张图一次请求，单张超时只让这一张按「不确定」处理，不连累整批。
async function scanSensitive(entries, ai, fetchImpl) {
  const flags = new Map();
  if (!ai || !entries.length) return flags;
  await mapLimit(entries, 3, async (entry) => {
    const content = [{
      type: 'text',
      text: [
        '只做隐私判断，不评价照片内容，也不要写图注。',
        '检查画面里是否出现：可识别人脸或侧脸（包括车底、举升机下、镜面反光里的人脸）、工服姓名牌、手机屏幕、单据/证件、绿色新能源车牌。',
        '出现任意一项就是 hasSensitive=true；画面里没有这些才给 hasSensitive=false。',
        '只返回 JSON，不要解释：{"photos":[{"photoId":"照片ID","hasSensitive":true}]}'
      ].join('\n')
    }];
    content.push({ type: 'text', text: `photoId=${entry.photo.id}` });
    content.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${(await toThumb(entry.buffer)).toString('base64')}` }
    });
    try {
      const raw = await postChat(ai, [{ role: 'user', content }], fetchImpl);
      const parsed = parseJson(raw);
      const list = parsed && Array.isArray(parsed.photos) ? parsed.photos : [];
      const verdict = list.find((item) => String(item && item.photoId || '') === String(entry.photo.id))
        || (list.length === 1 ? list[0] : null);
      if (verdict && typeof verdict.hasSensitive === 'boolean') {
        flags.set(String(entry.photo.id), verdict.hasSensitive);
      }
    } catch (error) {
      console.warn('[case-generation] sensitive scan unavailable', entry.photo.id, errBrief(error));
    }
  });
  return flags;
}

// 图片跟着具体项目：检查照片绑检查项，施工/竣工照片绑施工项；没有绑定才落到节点级。
function itemRefOf(photo) {
  if (photo && photo.inspectionItemId) return { refType: 'inspection', refKey: String(photo.inspectionItemId) };
  if (photo && photo.workId) return { refType: 'work', refKey: String(photo.workId) };
  return { refType: '', refKey: '' };
}

async function prepareImages(caseItem, analyses, options = {}) {
  const detector = options.detectPlates || detectPlateRegions;
  const facts = options.facts || null;
  // 模型判定有用之外，还要过一道确定性校验：照片必须绑到本单真实存在的施工项/检查项，施工照不许无主。
  const selected = analyses.filter((entry) => entry.useful && photoEligible(entry.photo, facts)).slice(0, MAX_IMAGES);
  // 连拍的同场景照片只留一张：按 8x8 均值哈希去掉几乎一样的图。
  const hashes = new Map();
  for (const entry of selected) {
    hashes.set(entry.photo.id, await averageHash(entry.buffer));
  }
  const keptHashes = [];
  const chosen = new Set();
  for (const entry of selected) {
    const hash = hashes.get(entry.photo.id) || '';
    const duplicated = !!hash && keptHashes.some((kept) => hashDistance(kept, hash) <= 4);
    if (duplicated) continue;
    if (hash) keptHashes.push(hash);
    chosen.add(entry.photo.id);
  }
  const prepared = [];
  let sortOrder = 0;
  const sensitiveAi = options.visionConfig === null ? null : (options.visionConfig || visionConfig());
  const sensitiveFlags = await scanSensitive(
    selected.filter((entry) => chosen.has(entry.photo.id)),
    sensitiveAi,
    options.fetchImpl
  );
  for (const entry of analyses) {
    if (!chosen.has(entry.photo.id)) {
      prepared.push({
        sourcePhotoId: entry.photo.id,
        excluded: true,
        sortOrder: 0,
        caption: '',
        needsMask: false,
        sectionKey: nodeKeyForStage(entry.photo.stage),
        ...itemRefOf(entry.photo),
        publicKey: null,
        maskRegions: null,
        status: 'selected'
      });
      continue;
    }
    let regions = [];
    try {
      const detected = await detector(entry.buffer);
      if (detected && detected.detected && Array.isArray(detected.regions)) regions = detected.regions;
    } catch (error) {
      regions = [];
    }
    // 每张入选图片都生成公开副本：原图永远不公开，没检测到车牌也照样生成。
    let saved = null;
    try {
      const processed = await processCaseImage(entry.buffer, { regions, outputFormat: 'jpeg' });
      saved = await storage.savePublicCaseImage({
        storeId: caseItem.storeId,
        caseId: caseItem.id,
        buffer: processed.buffer,
        contentType: processed.contentType
      });
      regions = processed.regions;
    } catch (error) {
      saved = null;
    }
    prepared.push({
      sourcePhotoId: entry.photo.id,
      excluded: false,
      sortOrder: sortOrder++,
      caption: sanitizeCaption(entry.caption) || sanitizeCaption(entry.photo.caption),
      // 图片挂到对应正文节点：检测图→检测过程，施工图→施工过程，竣工图→交车结果。
      sectionKey: nodeKeyForStage(entry.photo.stage),
      ...itemRefOf(entry.photo),
      // 车牌已自动打码；人脸、手机屏、单据、绿牌等由店员自己框选或删除。
      // 只有会公开的图（已生成公开副本）才可能要求打码；副本没生成成功时这张图不会公开，也就不该要求打码。
      // 首轮视觉判断已明确没敏感信息就放行；第二轮单独扫描只在明确发现敏感信息时追加打码。
      // 两轮任何一轮没把握（调用失败/没给结论）时，首轮的保守值已经是 true。
      needsMask: saved
        ? (entry.needsMask === true || sensitiveFlags.get(entry.photo.id) === true)
        : false,
      publicKey: saved ? saved.key : null,
      maskRegions: saved ? regions : null,
      status: saved ? 'processed' : 'selected'
    });
  }
  return prepared;
}

async function persist(caseItem, payload, auth) {
  const { content, prepared, facts, fallback, note } = payload;
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const current = await tx.publicCase.findUnique({ where: { id: caseItem.id } });
    if (!current || current.aiStatus !== 'running' || current.status === 'published') return null;
    const nextVersion = (current.contentVersion || 1) + 1;
    await tx.publicCase.update({
      where: { id: caseItem.id },
      data: {
        title: content.title.slice(0, 160),
        faq: content.faq,
        caseFacts: content.caseFacts || buildCaseFacts(facts),
        templateVersion: 2,
        summaryVersion: 7,
        summary: content.body[0] ? content.body[0].text.slice(0, 600) : '',
        vehicle: facts.vehicle.name,
        mileageKm: publicMileageKm(caseItem.order.intakeMileage),
        priceCents: facts.amounts.totalCents,
        mainQuoteCents: facts.amounts.mainQuoteCents,
        supplementCents: facts.amounts.supplementCents,
        agreedItemCount: facts.amounts.agreedItemCount,
        aiStatus: 'ready',
        aiStep: '',
        aiGeneratedAt: now,
        aiFallback: !!fallback,
        aiError: fallback ? cleanText(note).slice(0, 300) : null,
        contentVersion: nextVersion,
        contentEdited: true,
        status: ['withdrawn', 'offline'].includes(current.status) ? 'draft' : current.status,
        reviewStatus: 'unreviewed',
        latestReviewBatchId: null,
        reviewedAt: null,
        privacyPassed: false,
        privacyBlockReasons: [],
        publishConfirmedAt: null,
        publishConfirmedById: null,
        publishConfirmedByName: null,
        confirmedContentVersion: null,
        lastEditedAt: now,
        lastEditedById: auth && auth.employeeId || null,
        lastEditedByName: auth && (auth.actorName || auth.name) || 'AI 生成'
      }
    });
    await tx.caseSection.deleteMany({ where: { caseId: caseItem.id, sectionKey: { not: BODY_SECTION_KEY } } });
    await tx.caseSection.upsert({
      where: { caseId_sectionKey: { caseId: caseItem.id, sectionKey: BODY_SECTION_KEY } },
      update: {
        title: BODY_SECTION_TITLE,
        body: content.bodyText,
        sortOrder: 0,
        contentVersion: nextVersion,
        source: 'generated',
        reviewedAt: null,
        reviewedByName: null
      },
      create: {
        caseId: caseItem.id,
        sectionKey: BODY_SECTION_KEY,
        title: BODY_SECTION_TITLE,
        body: content.bodyText,
        sortOrder: 0,
        contentVersion: nextVersion,
        source: 'generated'
      }
    });
    const keep = prepared.map((entry) => entry.sourcePhotoId);
    if (keep.length) {
      await tx.caseImage.deleteMany({ where: { caseId: caseItem.id, sourcePhotoId: { notIn: keep } } });
    } else {
      await tx.caseImage.deleteMany({ where: { caseId: caseItem.id } });
    }
    for (const entry of prepared) {
      const existing = await tx.caseImage.findUnique({
        where: { caseId_sourcePhotoId: { caseId: caseItem.id, sourcePhotoId: entry.sourcePhotoId } }
      });
      const data = {
        excluded: entry.excluded,
        sortOrder: entry.sortOrder,
        caption: entry.caption || '',
        sectionKey: entry.sectionKey || '',
        refType: entry.refType || '',
        refKey: entry.refKey || '',
        needsMask: !!entry.needsMask,
        contentVersion: nextVersion,
        reviewStatus: 'unreviewed',
        ...(entry.publicKey ? {
          publicKey: entry.publicKey,
          publicUrl: publicUrlFor(caseItem.id, existing ? existing.id : 'pending'),
          maskRegions: entry.maskRegions || [],
          status: 'processed'
        } : {
          status: entry.status || 'selected'
        })
      };
      if (existing) {
        const image = await tx.caseImage.update({ where: { id: existing.id }, data });
        if (entry.publicKey && !existing.publicKey) {
          await tx.caseImage.update({
            where: { id: image.id },
            data: { publicUrl: publicUrlFor(caseItem.id, image.id) }
          });
        }
      } else {
        const id = crypto.randomUUID();
        await tx.caseImage.create({
          data: {
            id,
            caseId: caseItem.id,
            sourcePhotoId: entry.sourcePhotoId,
            ...data,
            publicUrl: entry.publicKey ? publicUrlFor(caseItem.id, id) : null
          }
        });
      }
    }
    await recordAudit(tx, {
      auth,
      orderId: caseItem.orderId,
      action: 'case.ai_generated',
      text: fallback
        ? `案例已用本单工单事实保底生成 v${nextVersion}（${cleanText(note) || '模型暂不可用'}），可稍后重新生成`
        : `案例正文已由 AI 按工单事实生成 v${nextVersion}，公开图片 ${prepared.filter((entry) => !entry.excluded).length} 张`
    });
    return nextVersion;
  });
}

// ---- 对外接口 ----

async function loadCase(id, storeId) {
  const item = await prisma.publicCase.findFirst({ where: { id, storeId }, include: caseDetailInclude });
  if (!item) throw serviceError(404, 'CASE_NOT_FOUND', '案例不存在');
  return item;
}

async function generationState(id, storeId) {
  const item = await prisma.publicCase.findFirst({
    where: { id, storeId },
    select: {
      id: true, aiStatus: true, aiStep: true, aiError: true, aiFallback: true,
      aiGeneratedAt: true, templateVersion: true, contentVersion: true
    }
  });
  if (!item) throw serviceError(404, 'CASE_NOT_FOUND', '案例不存在');
  return item;
}

async function runGeneration(caseId, storeId, auth, options = {}) {
  try {
    const item = await loadCase(caseId, storeId);
    if (item.status === 'published') return;
    const facts = buildFacts(item.order);

    await setStep(caseId, storeId, '筛选图片');
    const photos = (item.order.photos || []).filter(photoAllowed).slice(0, 12)
      .map((photo) => ({ ...photo, storeId }));
    const analyses = await analyzePhotos(photos, {
      ...options,
      projectContext: photoProjectContext(facts)
    });

    await setStep(caseId, storeId, '处理图片');
    const prepared = await prepareImages(item, analyses, { ...options, facts });

    await setStep(caseId, storeId, '生成正文');
    let content = null;
    let fallback = false;
    let note = '';
    try {
      content = await generateContent(facts, options);
    } catch (error) {
      fallback = true;
      note = error.message || '内容生成服务暂时不可用';
    }
    if (content) {
      let risks = privacyRisks(content);
      if (risks.length) {
        try {
          content = await rewriteContent(content, risks, facts, options);
          risks = privacyRisks(content);
        } catch (error) {
          risks = risks.length ? risks : [];
        }
        if (risks.length) {
          content = null;
          fallback = true;
          note = '生成内容含有不能公开的个人信息，已改用本单事实保底';
        }
      }
    }
    if (!content) {
      content = fallbackContent(item);
      fallback = true;
    }
    await persist(item, { content, prepared, facts, fallback, note }, auth);
  } catch (error) {
    console.error('[case-generation] failed', error && (error.code || error.message));
    await prisma.publicCase.updateMany({
      where: { id: caseId, storeId, aiStatus: 'running' },
      data: {
        aiStatus: 'failed',
        aiStep: '',
        aiError: String(error && (error.message || error.code) || '生成失败').slice(0, 300)
      }
    }).catch(() => {});
  }
}

// 原子领取：只有把 aiStatus 从未运行改为 running 的那一次调用会真正执行生成。
async function startGeneration(caseId, auth, payload = {}, options = {}) {
  const storeId = auth && auth.storeId;
  if (!storeId) throw serviceError(403, 'CASE_STORE_REQUIRED', '缺少门店身份');
  const item = await prisma.publicCase.findFirst({
    where: { id: caseId, storeId },
    select: { id: true, status: true, aiStatus: true }
  });
  if (!item) throw serviceError(404, 'CASE_NOT_FOUND', '案例不存在');
  if (item.status === 'published') {
    throw serviceError(409, 'CASE_PUBLISHED_READ_ONLY', '已发布案例为只读；请先撤回再重新生成');
  }
  const claimed = await prisma.publicCase.updateMany({
    where: {
      id: caseId,
      storeId,
      status: { not: 'published' },
      // 超过 10 分钟仍是 running 视为上次进程中断，允许重新领取。
      OR: [
        { aiStatus: { not: 'running' } },
        { aiStartedAt: { lt: new Date(Date.now() - 10 * 60 * 1000) } }
      ]
    },
    data: {
      aiStatus: 'running',
      aiStep: '整理工单事实',
      aiStartedAt: new Date(),
      aiError: null,
      aiFallback: false
    }
  });
  if (claimed.count !== 1) {
    throw serviceError(409, 'CASE_AI_IN_PROGRESS', '案例正在生成中，请稍后刷新', {
      aiStatus: item.aiStatus
    });
  }
  if (options.wait === true || payload.wait === true) {
    await runGeneration(caseId, storeId, auth, options);
    return generationState(caseId, storeId);
  }
  setImmediate(() => {
    runGeneration(caseId, storeId, auth, options).catch((error) => {
      console.error('[case-generation] background failed', error && error.code || 'UNKNOWN');
    });
  });
  return generationState(caseId, storeId);
}

module.exports = {
  startGeneration,
  runGeneration,
  generationState,
  buildFacts,
  fallbackContent,
  invoiceFaq,
  normalizeFaq,
  factsPrompt,
  filterOwnerQuestionHints,
  privacyRisks,
  sanitizeCaption,
  photoEligible,
  photoProjectContext,
  prepareImages,
  analyzePhotos,
  composeNodes,
  generateContent,
  deliveryText,
  meaningfulWorkNote,
  quoteFacts,
  BODY_SECTION_KEY,
  BODY_SECTION_TITLE,
  INVOICE_FAQ
};
