const crypto = require('node:crypto');
const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, notFound } = require('../lib/http-error');
const { VIN_RE, isValidVin, normalizeVin } = require('../domain/vin');
const storage = require('./storage-service');
const vehicleOcr = require('./vehicle-ocr.service');
const vinDecode = require('./vin-decode-service');
const orderService = require('./order-service');
const vehicleArchive = require('./vehicle-archive-service');
const precheckPlan = require('./precheck-plan-service');
const assistantNode = require('./assistant-node-service');
const { recordAudit } = require('./audit-service');

const NODE_LABELS = {
  precheck: '预检',
  quote: '报价',
  settlement: '结算',
  work: '施工',
  quality: '质检',
  teardown: '拆检',
  completion: '竣工',
  delivery: '交车',
  case: '案例'
};

// 留痕里的量词按节点写：翻审计要一眼看出 AI 当时动的是报价行、结算字段还是施工项目。
const TRACE_ITEM_NOUNS = {
  precheck: '检查项',
  quote: '报价项目',
  settlement: '结算字段',
  work: '施工项目',
  quality: '质检项',
  teardown: '拆检项',
  completion: '竣工记录',
  delivery: '交车记录',
  case: '案例段落'
};

// 对话记录列表按门店实际流程排：预检、拆检、报价、施工、质检、竣工、结算、交车、案例。
const THREAD_NODES = ['precheck', 'teardown', 'quote', 'work', 'quality', 'completion', 'settlement', 'delivery', 'case'];
// 预检（接车与检查清单）在下面单独实现；报价、结算与其后的节点共用 assistant-node-service 的同构草稿。
const OPEN_NODES = new Set(['precheck'].concat(Object.keys(assistantNode.NODE_DEFS)));
const MAX_ITEMS = 40;
const MAX_CUSTOM = 20;
const MAX_DETAILS = 12;
const MAX_LOAD = 60;
// 上下文只带同一节点最近几条对话的短摘要：既能听懂指代，又不把整段历史重复送进模型。
const HISTORY_TURNS = 6;
const HISTORY_TEXT = 80;
const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];
const RESULT_LABELS = { normal: '正常', abnormal: '异常', unchecked: '未检查', na: '不适用' };
// 店员这句话在干什么：新记录、改判已有记录、撤销上一次应用、删掉记录、声称全部做完，还是只在问问题。
const INTENTS = ['record', 'correct', 'undo', 'delete', 'claim_complete', 'ask'];
const NOTICE_UNAVAILABLE = 'AI 暂不可用，请手工填写';
const NOTICE_NOT_OPEN = '该节点的 AI 草稿将在下一阶段开放，请先手工填写';

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// 撤回快照要原样存原样还：保留换行，只截断上限。
function snapshotText(value, max) {
  return String(value == null ? '' : value).slice(0, max);
}

function confidenceOf(value) {
  const text = String(value || '').trim().toLowerCase();
  return CONFIDENCE_LEVELS.includes(text) ? text : 'medium';
}

function normalizeIntent(value) {
  const text = String(value || '').trim().toLowerCase();
  return INTENTS.includes(text) ? text : 'record';
}

// 车辆举升状态：lifted=已举升，not_lifted=明确没举升，unknown=没提到或判断不了。
function normalizeLiftState(value) {
  const text = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  return text === 'lifted' || text === 'not_lifted' ? text : 'unknown';
}

// 来源编号：1..N 是照片序号，0 表示依据店员文字。
function sourceIndexOf(value, imageCount) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index > imageCount) return 0;
  return index;
}

function fieldDraft(raw, imageCount, normalize) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
  const value = normalize(source.value);
  if (!value) return null;
  return {
    value,
    confidence: confidenceOf(source.confidence),
    sourceIndex: sourceIndexOf(source.sourceIndex, imageCount)
  };
}

function normalizePlate(value) {
  return vehicleOcr.extractPlate({ plate: value });
}

function normalizeVinField(value) {
  const vin = vehicleOcr.normalizeVin(value);
  return VIN_RE.test(vin) ? vin : '';
}

function normalizeOwnerName(value) {
  return vehicleOcr.extractOwnerName({ owner: value });
}

// 联系电话：只留数字（页面是数字输入框），位数不像个号码就当没读到，别把「12」这类填进接车单。
function normalizeOwnerPhone(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  const national = /^86(1\d{10})$/.exec(digits);
  const phone = national ? national[1] : digits;
  return phone.length >= 7 && phone.length <= 15 ? phone : '';
}

function normalizeMileage(value) {
  const text = cleanText(value, 40).replace(/,/g, '');
  const match = text.match(/\d+(\.\d+)?/);
  if (!match) return '';
  if (/^\d+(\.\d+)?$/.test(text)) return `${match[0]} km`;
  if (/(km|公里|千米)/i.test(text)) return text;
  return `${match[0]} km`;
}

function normalizeFuelLevel(value) {
  return cleanText(value, 30);
}

function extractJson(content) {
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

// 清单名称比对时去掉括号里的标注和空格：模型偶尔会把「（安全项）」一起抄回来。
function normalizeItemName(value) {
  return cleanText(value, 100).replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '');
}

// 模型只允许给出「正常 / 异常」，其他写法一律当作没给结论。
function normalizeResult(value) {
  const text = String(value || '').trim();
  return text === 'abnormal' || text === 'normal' ? text : '';
}

const FOLLOWUP_KINDS = ['none', 'photo', 'teardown', 'lift', 'road'];
// 结论里没有下文的说法：必须逼出能照着做的下一步。
const VAGUE_NOTE_RE = /(进一步检测|进一步检查|进一步确认|需要检测|建议检测|待检测|待查|需进一步)/;

// 下一步怎么才能确定真正的故障：补拍写清部位与角度，拆检写清拆哪里、看什么。
function followUpOf(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const follow = {
    kind: FOLLOWUP_KINDS.includes(source.kind) ? source.kind : 'none',
    what: cleanText(source.what, 120),
    angle: cleanText(source.angle, 120),
    part: cleanText(source.part, 120),
    teardownWhy: cleanText(source.teardownWhy, 300),
    lookFor: cleanText(source.lookFor, 300),
    risks: cleanText(source.risks, 300)
  };
  // 说要拆检却没写拆哪里：没法执行，按没有下一步处理。
  if (follow.kind === 'teardown' && !follow.part) follow.kind = 'none';
  return follow;
}

function firstSentence(text, max) {
  const value = cleanText(text, 300);
  const end = value.search(/[。！？；]/);
  const cut = end > 0 ? value.slice(0, end + 1) : value;
  return cut.length > max ? `${cut.slice(0, max)}…` : cut;
}

function splitSentences(text) {
  return String(text || '')
    .split(/[。！？；;!?\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeDetails(raw) {
  const details = [];
  (Array.isArray(raw) ? raw : []).slice(0, MAX_DETAILS).forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    const text = cleanText(entry.text, 80);
    if (!text) return;
    details.push({ label: cleanText(entry.label, 20), text });
  });
  return details;
}

// 结论和追问一共最多留两句在气泡里：第一句是结论，第二句往往就是人话追问，不能一刀切掉。
function splitLead(text, max) {
  const value = cleanText(text, 300);
  const sentences = (value.match(/[^。！？；!?;]+[。！？；!?;]?/g) || [])
    .map((part) => part.trim())
    .filter(Boolean);
  if (!sentences.length) return { lead: value, rest: [] };
  let lead = '';
  let index = 0;
  while (index < sentences.length && index < 2) {
    const next = lead + sentences[index];
    if (lead && next.length > max) break;
    lead = next;
    index += 1;
  }
  if (lead.length > max) lead = `${lead.slice(0, max)}…`;
  return { lead, rest: sentences.slice(index) };
}

// 回复按部位或问题分段：模型给了 details 就直接用；没给就把长段落拆成短句，避免一大段文字。
function segmentReply(reply, rawDetails) {
  const text = cleanText(reply, 300);
  const details = normalizeDetails(rawDetails);
  const { lead, rest } = splitLead(text, 60);
  if (details.length) return { reply: lead, details };
  if (!rest.length) return { reply: lead, details: [] };
  return {
    reply: lead,
    details: rest.slice(0, MAX_DETAILS).map((sentence) => ({
      label: '',
      text: cleanText(sentence, 80).replace(/[。！？；;!?]+$/, '')
    }))
  };
}

function buildHistory(rows) {
  return (rows || []).slice(-HISTORY_TURNS).map((row) => ({
    role: row.role === 'ai' ? 'assistant' : 'user',
    text: row.role === 'ai' ? firstSentence(row.text, HISTORY_TEXT) : (cleanText(row.text, HISTORY_TEXT) || '（只发了照片）')
  }));
}

function newMessageId() {
  return `m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function emptyResult(node, notice) {
  return {
    node,
    nodeLabel: NODE_LABELS[node] || '',
    aiUsed: false,
    applicable: false,
    liftState: 'unknown',
    model: '',
    notice,
    reply: '',
    details: [],
    vehicle: {},
    intake: {},
    decoded: null,
    checked: [],
    custom: [],
    plan: { checks: [], roadTest: null },
    nextSteps: [],
    unclear: [],
    // 预检以外的节点返回表单字段、本节点条目与照片归类，结构与预检同构但字段不同。
    fields: [],
    items: [],
    photos: [],
    pending: [],
    // 报价节点返回报价行草稿与「车主可能问的问题」，其余节点为空。
    lines: [],
    questions: []
  };
}

function resolveImages(payload, storeId) {
  const seen = new Set();
  return (payload.images || []).map((entry) => {
    const url = String(entry.url || '').trim();
    if (!storage.isManagedKey(url)) throw badRequest('请先上传照片，再让 AI 识别');
    const key = storage.keyFromUrl(url);
    // 签名同时校验图片属于本店，且证件图片不能进入识别通道。
    storage.signDownloadUrl(key, storeId);
    if (seen.has(key)) throw badRequest('同一张照片不能重复提交');
    seen.add(key);
    return { key, url };
  });
}

function normalizeContextItems(context) {
  const seen = new Set();
  const items = [];
  (((context || {}).items) || []).forEach((raw) => {
    const name = cleanText(raw && raw.name, 100);
    if (!name) return;
    const checklistKey = cleanText(raw && raw.checklistKey, 60);
    const id = checklistKey || `name:${normalizeItemName(name)}`;
    if (seen.has(id)) return;
    seen.add(id);
    items.push({
      name,
      checklistKey,
      result: cleanText(raw && raw.result, 20),
      // 预检以外的节点用 status 保存本节点自己的结论取值（通过/有问题、完成/未完成等）。
      status: cleanText(raw && raw.status, 20),
      note: cleanText(raw && raw.note, 500),
      bodyPart: cleanText(raw && raw.bodyPart, 120),
      text: cleanText(raw && raw.text, 1000),
      safety: !!(raw && raw.safety),
      liftRequired: !!(raw && raw.liftRequired),
      // 施工项目的当前子字段：改判时模型要对照原值。
      actionBasis: cleanText(raw && raw.actionBasis, 20),
      actionBasisNote: cleanText(raw && raw.actionBasisNote, 300),
      station: cleanText(raw && raw.station, 40),
      oldPartsStatus: cleanText(raw && raw.oldPartsStatus, 20),
      oldPartsNote: cleanText(raw && raw.oldPartsNote, 300),
      // 拆检部位的授权状态、三要素与当前现象：AI 只能给已授权部位记结果，并要看到拆完看什么。
      reason: cleanText(raw && raw.reason, 300),
      inspectTarget: cleanText(raw && raw.inspectTarget, 300),
      finding: cleanText(raw && raw.finding, 500),
      source: cleanText(raw && raw.source, 20),
      sourceItemName: cleanText(raw && raw.sourceItemName, 100),
      authorizationId: cleanText(raw && raw.authorizationId, 60),
      authorizationStatus: cleanText(raw && raw.authorizationStatus, 20),
      // 报价行的当前数量与金额：金额只以「元」文本传给模型，页面自己换算成分。
      qty: cleanText(raw && raw.qty, 10),
      amountText: cleanText(raw && raw.amountText, 20),
      supplyType: cleanText(raw && raw.supplyType, 20),
      partSource: cleanText(raw && raw.partSource, 20),
      partBrand: cleanText(raw && raw.partBrand, 60),
      partModel: cleanText(raw && raw.partModel, 80),
      warranty: cleanText(raw && raw.warranty, 40),
      editable: !!(raw && raw.editable),
      recordable: !!(raw && raw.recordable)
    });
  });
  return items;
}

// 表单类节点的当前字段值：保留换行原样，改判时才能与页面上的内容逐字比对。
function normalizeContextFields(context) {
  const seen = new Set();
  const fields = [];
  (((context || {}).fields) || []).forEach((raw) => {
    const key = cleanText(raw && raw.key, 60);
    if (!key || seen.has(key)) return;
    seen.add(key);
    fields.push({
      key,
      label: cleanText(raw && raw.label, 100),
      value: String(raw && raw.value != null ? raw.value : '').slice(0, 2000)
    });
  });
  return fields;
}

function factsOf(order) {
  const vehicle = (order && order.vehicle) || {};
  const mileage = Number(order && order.intakeMileage);
  const abnormal = ((order && order.inspectionItems) || [])
    .filter((item) => item && item.result === 'abnormal')
    .map((item) => `${cleanText(item.name, 60)}${item.note ? `（${cleanText(item.note, 60)}）` : ''}`)
    .join('、')
    .slice(0, 300);
  return {
    plate: cleanText(order && order.plateNumber, 20),
    vin: cleanText(vehicle.vin, 40),
    brand: cleanText(vehicle.brand, 40),
    model: cleanText(vehicle.model, 80),
    mileage: Number.isFinite(mileage) && mileage > 0 ? `${mileage} km` : '',
    fuelLevel: cleanText(order && order.fuelLevel, 30),
    abnormal
  };
}

function buildPrompt({ text, imageCount, facts, items, fields, history, archive, liftDone }) {
  const factText = [
    facts.plate ? `车牌 ${facts.plate}` : '',
    facts.vin ? `车架号 ${facts.vin}` : '',
    [facts.brand, facts.model].filter(Boolean).join(' ') ? `车型 ${[facts.brand, facts.model].filter(Boolean).join(' ')}` : '',
    facts.mileage ? `里程 ${facts.mileage}` : '',
    facts.fuelLevel ? `油量 ${facts.fuelLevel}` : ''
  ].filter(Boolean).join('；');
  // 全部清单项都要列出来：已经记录过结论的项目也要让模型照实给出本次结论，页面自己处理不一致。
  const itemText = items.map((item) => {
    const current = item.result ? (RESULT_LABELS[item.result] || item.result) : '未记录';
    return `${item.checklistKey || '无编号'}｜${item.name}｜${current}${item.liftRequired ? '（需举升）' : ''}`;
  }).join('\n');
  const liftItems = items.filter((item) => item.liftRequired);
  const liftText = liftItems.length
    ? `当前页面举升状态：${liftDone ? '已举升' : '未举升'}；需举升后才能下结论的项目：${liftItems.map((item) => item.name).join('、')}`
    : '';
  const safetyText = items.filter((item) => item.safety).map((item) => item.name).join('、');
  // 接车信息（电话、随车物品等）现在页面上写的是什么：口头补录要说的是「再加一个」，模型得在已有内容上续。
  const intakeText = (fields || [])
    .filter((field) => field && field.value)
    .map((field) => `${cleanText(field.label, 40)} ${cleanText(field.value, 300)}`)
    .join('；')
    .slice(0, 600);
  // 车主诉求空着也得让模型看见，它才判断得出「分不清该不该记成诉求」和「要不要追问」。
  const demandField = (fields || []).find((field) => field && field.key === 'intake.demand');
  const historyText = (history || [])
    .map((turn) => `${turn.role === 'assistant' ? '助手' : '店员'}：${cleanText(turn.text, HISTORY_TEXT)}`)
    .join('\n');

  return [
    `你是汽车维修门店的接车与预检记录助手，正在和店员对话。店员这次发来 ${imageCount} 张现场照片（编号 1 到 ${imageCount}）${text ? '，并写了一段文字' : ''}。`,
    '请只依据照片中直接可见的内容和店员文字，输出结构化草稿，帮助店员减少手工录入。店员这次说的每一件事都要有去处，不能丢。',
    '要求：',
    '1. 只写看得见或店员明确说过的内容；看不清、拿不准的字段一律留空字符串，不要猜测，不要凭常识补全。',
    '2. plate 是车牌号码；vin 是 17 位车辆识别代号，逐字抄录，注意区分 0/O、1/I、5/S、8/B、2/Z；mileage 是仪表总里程；fuelLevel 是油量或电量（如「半箱油」「1/4」「60%」）；ownerName 是行驶证上的所有人。',
    '3. intake.demand 是车主诉求：只写店员转述的车主原话（如「客户说刹车响」「车主想查异响」），不改写、不扩写；店员对助手的指令、要求或描述照片的话（如「帮我看看」「记到预检里」「这是左前大灯」）都不是车主诉求，不要写进 demand，分不清是不是车主说的就留空，并按第 19 条用 ask 追问一句；intake.symptomCondition 是故障出现的时间与条件（如「冷车启动时」「高速 80km/h 以上」「下雨天」），没有就留空。intake.ownerPhone 是车主联系电话，只抄店员念过或照片里明确写出的号码，去掉空格与连字符，看不清的位不要补；intake.belongings 是随车物品，逐项写店员说过的东西（如「行车记录仪、千斤顶、儿童座椅」），没说就留空——这两个接车信息店员说「电话改成…」「随车还有一个…」时同样写进 intake，页面自己处理与已有记录不一致。',
    '4. items 写这次能对应到下方检查清单的项：checklistKey 照抄清单里的编号，没有编号的项把 name 写成清单里的名称。对应关系按实际意义判断，不要求文字一致——清单里的「车身划痕、漆面与外观件」与照片里的划痕是同一项；只是相邻部位、无法确定对应哪一项的不要写进 items。',
    '5. 清单之外确实看到的发现不能丢：写进 custom，name 用 6 到 20 字描述这项发现（如「发动机烧机油」），不要编造清单里的名称，也不要放进 items。',
    '6. result 只能是 normal 或 abnormal；只有这次的照片或文字直接证明了该项的状态时才给结论：只看到外观、未通电点灯、未拆检、未试车的，result 留空字符串，只写 bodyPart、note，并把 followUp 填成 photo（写清拍什么部位、什么角度）或 lift，不能填 none，不要用 normal 代替「没看到」；举升组项目（清单里标了「需举升」的）必须举升才能下结论：店员说已经举升，或直接说出某项具体检查发现（如「底盘胶套松动」「减震渗油」），就按已举升处理，直接给该项 result 和现象；店员明确说没举升、没上举升机时，举升组项目一律不给 result，也不要逐项写 followUp，页面会取消举升并把举升组回退未检查；路试组（异响、跑偏、抖动、制动效果）是行驶症状，bodyPart 留空，note 写症状出现的工况与表现；其余项目 bodyPart 写具体位置；note 先写看到的现象，再写结论；不判断故障原因，不下安全结论，不写价格。',
    '7. 结论必须明确、可执行，只有两种写法：① 明确说故障就在这里——写清部位和看到的现象；② 明确说怎么才能确定真正的故障——需要拆检就写拆哪里、拆完看什么，需要补拍照片就写拍什么部位、什么角度，需要举升或路试就写清怎么查。禁止只写「需要进一步检测」「建议检查」「待查」这类没有下文的说法。',
    '8. followUp 写这一项的下一步：kind 填 none（结论已经明确）、photo（要补拍照片，what 写拍什么部位、angle 写什么角度）、teardown（必须拆检才能确定，part 写拆哪些部位、teardownWhy 写为什么必须拆、lookFor 写拆完看什么、risks 写可预见风险）、lift（举升后检查）或 road（路试确认）；没有下一步就填 none。followUp 为 teardown 时，plan.checks 里必须给出对应的需拆检项。之前提示过要补拍的项目，这次发来的照片就是补拍，按那一项归一。已举升或这轮按举升项目检查发现处理时，不要给举升项填 followUp=lift；店员明确说没举升时，也不要逐项输出 followUp=lift。',
    '9. 已经记录过结论的项目也要照实给出这次看到的结论，不要因为清单里已有结论就跳过；页面会自己处理不一致。',
    '10. 每个字段和检查项都要给 confidence（high/medium/low）与 sourceIndex（依据的照片编号，从 1 开始；依据店员文字写 0）。',
    '11. 先判断这批照片和文字与本次修车流程（接车、预检、施工、质检、竣工、交车）是否有关：无关时 applicable 填 false，reply 直接告诉店员与修车流程无关、不会应用到页面，其余字段全部留空；有关时 applicable 填 true。',
    '12. 回复要像店里一起干活的师傅在说话：短句、口语，不啰嗦，也不用「已为您」「请确认」「本次检测」这类客服或系统腔，不寒暄。reply 写这一两句结论（一共不超过 60 字），说这次从照片和文字里读到了什么、记下了什么；reply 只写检查到的问题和下一步，不提举升状态或举升是否切换（页面会单独回执「已勾选举升／已取消举升」）。页面会自动显示进度和待做项，reply 不要主动长篇罗列待做项，只在店员主动问还缺什么、或只剩一两项时，用一句人话点出还挡着往下走的缺口并说清下一步，点名是哪一项、缺什么，不要只说「本次无新内容」这类空话；不要把「不需要路试」当编排内容说出来；追问句只写进 ask（第 19 条），不要在 reply 里重复。details 只列确实看到或明确说过的内容，按部位或问题逐条写，label 写部位或项目（如「车架号」「右前轮胎」「车主诉求」），text 写这一条的情况（不超过 40 字），一条只说一件事；看不清或照片里没有的一律不写。',
    '只输出 JSON：{"applicable":true,"intent":"record","liftState":"unknown","reply":"","details":[{"label":"","text":""}],"vehicle":{"plate":{"value":"","confidence":"","sourceIndex":0},"vin":{"value":"","confidence":"","sourceIndex":0},"ownerName":{"value":"","confidence":"","sourceIndex":0},"mileage":{"value":"","confidence":"","sourceIndex":0},"fuelLevel":{"value":"","confidence":"","sourceIndex":0}},"intake":{"demand":"","symptomCondition":"","ownerPhone":"","belongings":""},"items":[{"checklistKey":"","name":"","result":"normal","bodyPart":"","note":"","confidence":"","sourceIndex":1,"followUp":{"kind":"none","what":"","angle":"","part":"","teardownWhy":"","lookFor":"","risks":""}}],"custom":[{"name":"","result":"abnormal","bodyPart":"","note":"","confidence":"","sourceIndex":1,"followUp":{"kind":"none","what":"","angle":"","part":"","teardownWhy":"","lookFor":"","risks":""}}],"corrections":[{"checklistKey":"","name":"","result":"normal","bodyPart":"","note":"","reason":"","confidence":"","sourceIndex":1}],"removals":[{"checklistKey":"","name":"","reason":""}],"claimComplete":{"claimed":false,"reason":""},"ask":{"kind":"none","question":"","value":"","acceptLabel":"","rejectLabel":""},"plan":{"checks":[{"name":"","part":"","purpose":"","beyondFixed":"","method":"visual","teardownWhy":"","lookFor":"","risks":"","confidence":"high"}],"hints":[{"fixedItemKey":"","text":"","confidence":"high"}],"roadTest":{"required":false,"reason":"","confidence":"high"}}}',
    '13. 档案是这台车以前的进店记录，只作参考：本次结论必须以本次照片和文字为准，不要把历史异常当成本次发现，也不要因为历史去改 vehicle、intake 和 items。店员提到「上次／以前／之前」，或本次内容与历史明显相关时，reply 里必须用一句话点明档案里的相关记录（日期、里程、发现或更换的项目），档案里没有相关记录就直说没有；不相关就不要提历史。',
    '14. plan 是针对车主诉求的检测编排，规则如下；这次没有读到诉求或症状时，checks 和 hints 都填空数组、roadTest 填 null；只有这轮新增或调整了编排时才给出，没有变化时 checks 和 hints 都填空数组、roadTest 填 null；不需要路试时 roadTest 也填 null，不要输出 required=false，回复里不要提「不需要路试」（对话场景按本条执行）。固定项已有的部位不要写进 plan.checks，需要加强检测时把具体检测方法写进 plan.hints（在对应固定项旁点「AI 说明」查看，不新建项目）：',
    ...precheckPlan.planRules({ onlyChecks: true }).map((rule, index) => `（${index + 1}）${rule}`),
    '15. items 里可以引用你这次在 plan.checks 里给出的检测项：checklistKey 留空，name 写成那一项的 name；需拆检的项不要写结论；hints 不生成新项目，不能在 items 里引用。',
    '16. 先判断店员这次在干什么，intent 只能填以下一个：record（新记录这次看到的内容）、correct（店员在纠正页面已有的记录，例如「不是划痕，是泥渍」「刚才那项写错了」）、undo（店员要求撤销你上一次的改动）、delete（店员说某项记录不对、不是这个问题、删掉它）、claim_complete（店员说「预检全部好了」「都检查完了」「全部正常」这类声称全部做完的话）、ask（只是问问题，不涉及页面记录）。',
    '17. corrections 只写页面已有记录、并且店员明确要改的那几项：result 只能是 normal 或 abnormal；店员只改说明或部位时，result 沿用页面现有结论；reason 用一句话写清店员是怎么说的（如「店员说不是划痕，是泥渍」）。这次新看到的发现不要写进 corrections。removals 只写店员明确说不对、要删掉的已有记录：name 照抄页面上的名称，reason 写店员的意思。店员没有明确说到已有记录不对时，corrections 和 removals 都填空数组，不要凭猜测去改。',
    '18. claimComplete.claimed 只在店员确实说其余全部正常、全部检查完了、都正常时为 true，reason 用一句话写店员原话；店员没这么说时 claimed 填 false。claimComplete.claimed 为 true 时，页面会把还没结论的必检项按店员口述记成正常，你不要在 items 里逐项替店员补写 normal，有照片直接证明的项目照常写进 items。之前的对话里已经按口述记过正常时，reply 直说已经记好了，并用一句说清现在卡在哪（如哪项缺照片或说明），不要重复同一句。',
    '19. ask 用来向店员追问一件影响记录的事：{"kind":"demand","question":"","value":"","acceptLabel":"","rejectLabel":""}。只有店员提到一个检查发现或问题、车主诉求还空着、又没说这是不是车主来修的时候，才填 kind=demand：question 用一句口语问清楚（如「划痕是车主来修的吗？」），value 写成点选后填进车主诉求的短语（如「车身划痕」），acceptLabel、rejectLabel 各不超过 8 字（如「记为车主诉求」「只是检查发现」）。一次最多追问一件，问句只写在 ask.question 里，不要在 reply 里重复；不需要追问时 kind 填 none，其余字段留空字符串。',
    '20. liftState 填车辆举升状态：店员说已举升、上了举升机，或直接说出举升组项目的具体检查发现（如「底盘胶套松动」）时填 lifted；店员明确说没举升、没上举升机时填 not_lifted；没提到举升也没涉及举升组发现时填 unknown。页面按 lifted 自动勾选举升、按 not_lifted 取消举升并把举升组结论回退为未检查，并由页面单独回执告知店员；reply 不用提举升状态变化。',
    `本单已有事实（仅供对照，不要复述）：${factText || '暂无'}`,
    intakeText ? `页面上已填的接车信息（店员说「还有一个」「再加」时按这里续写完整内容，不要只写新增那一项；没有提到要改的照抄即可）：${intakeText}` : '',
    demandField ? `车主诉求（当前页面）：${cleanText(demandField.value, 300) || '未填'}` : '',
    `检查清单（编号｜名称｜当前结论）：\n${itemText || '暂无'}`,
    liftText,
    safetyText ? `其中安全项：${safetyText}` : '',
    historyText ? `之前的对话（同一节点，仅供理解指代，不要复述）：\n${historyText}` : '',
    archive ? `这台车的历史档案（门店记录，仅供参考）：\n${archive}` : '',
    `店员这次说的话：${text || '无'}`
  ].filter(Boolean).join('\n');
}

async function requestVision(images, prompt, options = {}) {
  const vision = options.config || config.assistant;
  const fetchImpl = options.fetchImpl || fetch;
  const body = JSON.stringify({
    model: vision.model,
    temperature: 0,
    enable_thinking: false,
    max_tokens: 3200,
    response_format: { type: 'json_object' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.contentType || 'image/jpeg'};base64,${image.buffer.toString('base64')}` }
        }))
      ]
    }]
  });
  // 供应商的 JSON 模式偶尔中途失败（400 提示 output abnormal，建议重试），按它自己的建议重试一次。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), vision.timeoutMs || 90000);
    try {
      const response = await fetchImpl(`${vision.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${vision.apiKey}`
        },
        body,
        signal: controller.signal
      });
      if (!response.ok) {
        // 400 多半是提示词或图片参数不合规，把供应商返回的原因记下来便于定位。
        const detail = await response.text().catch(() => '');
        console.warn('[assistant] vision provider HTTP', response.status, detail.slice(0, 300));
        if (attempt === 0 && response.status !== 401 && response.status !== 403) continue;
        return null;
      }
      const result = await response.json();
      return (result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) || '';
    } catch (error) {
      // 超时不重试：再等一轮只会让店员多等一个超时周期。
      if (attempt === 0 && error.name !== 'AbortError') continue;
      console.warn('[assistant] vision request failed', error.name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function buildDraft(parsed, context) {
  const { auth, order, items, imageCount, options } = context;
  const { reply, details } = segmentReply(parsed && parsed.reply, parsed && parsed.details);
  let liftState = normalizeLiftState(parsed && parsed.liftState);
  // 模型明确判定与修车流程无关时，不产出任何草稿，只在对话里说明。
  if (parsed && parsed.applicable === false) {
    return {
      applicable: false,
      intent: normalizeIntent(parsed && parsed.intent),
      liftState: 'unknown',
      reply,
      details,
      vehicle: {},
      intake: {},
      decoded: null,
      checked: [],
      custom: [],
      corrections: [],
      removals: [],
      claimComplete: { claimed: false, reason: '' },
      plan: { checks: [], roadTest: null },
      nextSteps: [],
      unclear: [],
      pending: [],
      notice: ''
    };
  }
  const rawVehicle = (parsed && parsed.vehicle) || {};
  const vehicle = {};
  const plate = fieldDraft(rawVehicle.plate, imageCount, normalizePlate);
  const vin = fieldDraft(rawVehicle.vin, imageCount, normalizeVinField);
  const ownerName = fieldDraft(rawVehicle.ownerName, imageCount, normalizeOwnerName);
  const mileage = fieldDraft(rawVehicle.mileage, imageCount, normalizeMileage);
  const fuelLevel = fieldDraft(rawVehicle.fuelLevel, imageCount, normalizeFuelLevel);
  if (plate) vehicle.plate = plate;
  if (vin) vehicle.vin = vin;
  if (ownerName) vehicle.ownerName = ownerName;
  if (mileage) vehicle.mileage = mileage;
  if (fuelLevel) vehicle.fuelLevel = fuelLevel;

  let notice = '';
  let decoded = null;
  if (vin) {
    if (!isValidVin(vin.value)) {
      notice = '车架号年份位存疑，请核对后再解析车型';
    } else {
      const known = factsOf(order);
      const sameVin = normalizeVin(known.vin) === vin.value;
      // 本单已有同一车架号的车型时不重复调用付费接口。
      if (!(sameVin && known.brand && known.model)) {
        try {
          const decode = options.decodeVin || vinDecode.decodeVin;
          const result = await decode(auth.storeId, vin.value, options);
          decoded = {
            brand: cleanText(result.brand, 40),
            model: cleanText(result.model || result.series, 80),
            modelYear: cleanText(result.modelYear, 20),
            engineModel: cleanText(result.engineModel, 60),
            chassisCode: cleanText(result.chassisCode, 60),
            displacement: cleanText(result.displacement, 30),
            gearbox: cleanText(result.gearbox, 40),
            source: cleanText(result.source, 20)
          };
        } catch (error) {
          notice = '车型未能自动解析，请手工填写';
        }
      }
    }
  }

  const rawItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const rawCustom = Array.isArray(parsed && parsed.custom) ? parsed.custom : [];
  const rawPlan = parsed && parsed.plan && typeof parsed.plan === 'object' ? parsed.plan : {};
  const rawChecks = Array.isArray(rawPlan.checks) ? rawPlan.checks.slice() : [];

  // 先看这次各项的下一步：需要拆检的要把拆检项补进编排，结论才有可执行的去处。
  const seenParts = new Set(rawChecks
    .filter((row) => row && String(row.method || '').trim() === 'teardown')
    .map((row) => normalizeItemName(cleanText(row.part, 120))));
  rawItems.concat(rawCustom).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const follow = followUpOf(raw.followUp);
    if (follow.kind !== 'teardown') return;
    const partKey = normalizeItemName(follow.part);
    if (!partKey || seenParts.has(partKey)) return;
    seenParts.add(partKey);
    const name = cleanText(raw.name, 60) || '异常项';
    rawChecks.push({
      name: `拆检${follow.part}，确认${name}的具体故障点`,
      purpose: `确认${name}的具体故障点与原因`,
      beyondFixed: '照片与目视看不到内部，不拆无法确认',
      method: 'teardown',
      part: follow.part,
      teardownWhy: follow.teardownWhy || '不拆看不到内部',
      lookFor: follow.lookFor || '具体故障点',
      risks: follow.risks,
      confidence: 'medium'
    });
  });

  // 这次一并给出的检测编排：按现有编排口径归一（要素齐全、按部位唯一、固定项同部位改为提示、拆检项要素）。
  let plan = { checks: [], hints: [], roadTest: null };
  try {
    const normalized = precheckPlan.parsePlan(JSON.stringify({
      checks: rawChecks,
      hints: Array.isArray(rawPlan.hints) ? rawPlan.hints : [],
      roadTest: rawPlan.roadTest || null
    }));
    plan = { checks: normalized.checks, hints: normalized.hints, roadTest: normalized.roadTest };
  } catch (error) {
    console.warn('[assistant] plan draft invalid');
  }

  const byKey = new Map();
  const byName = new Map();
  items.forEach((item) => {
    if (item.checklistKey) byKey.set(item.checklistKey, item);
    byName.set(normalizeItemName(item.name), item);
  });
  // 这次编排出来的检测项也要能被结论引用：页面先落地编排，再挂结论。
  const teardownNames = new Set();
  plan.checks.forEach((check) => {
    const key = normalizeItemName(check.name);
    if (check.method === 'teardown') {
      teardownNames.add(key);
      return;
    }
    if (!byName.has(key)) byName.set(key, { name: check.name, checklistKey: '', result: '', safety: false });
  });
  const idOf = (item) => item.checklistKey || `name:${normalizeItemName(item.name)}`;
  const checked = [];
  const custom = [];
  const corrections = [];
  const removals = [];
  const nextSteps = [];
  const unclear = [];
  const seen = new Set();
  const seenCustom = new Set();
  const explicitNotLifted = liftState === 'not_lifted';
  let liftEvidence = false;

  // 页面已有的那一项：能按编号或名称对上才改，对不上就不动，避免改错项。
  const entryOf = (raw) => {
    const key = cleanText(raw && raw.checklistKey, 60);
    const name = cleanText(raw && raw.name, 100);
    return (key && byKey.get(key)) || (name && byName.get(normalizeItemName(name))) || null;
  };

  // 改判：店员明确说页面上的记录不对，包括「结论没变但说明或部位不对」。做完可撤回，页面负责留快照。
  (Array.isArray(parsed && parsed.corrections) ? parsed.corrections : []).slice(0, MAX_ITEMS).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const entry = entryOf(raw);
    if (!entry) return;
    const id = idOf(entry);
    if (seen.has(id)) return;
    const result = normalizeResult(raw.result);
    const note = cleanText(raw.note, 500);
    const bodyPart = cleanText(raw.bodyPart, 120);
    const previous = {
      result: entry.result || '',
      bodyPart: cleanText(entry.bodyPart, 120),
      note: cleanText(entry.note, 500)
    };
    // 与页面记录完全一致：没有真正改判，不产出。
    const changesResult = !!result && result !== previous.result;
    const changesBodyPart = !!bodyPart && bodyPart !== previous.bodyPart;
    const changesNote = !!note && note !== previous.note;
    if (!changesResult && !changesBodyPart && !changesNote) return;
    // 需拆检的项未获车主授权前不能记录结果，改判同样不落地。
    if (teardownNames.has(normalizeItemName(entry.name))) return;
    // 店员明确说没举升：举升组项目不下结论也不改结论，页面会把举升组回退为未检查。
    if (explicitNotLifted && entry.liftRequired) return;
    seen.add(id);
    if (entry.liftRequired) liftEvidence = true;
    corrections.push({
      name: entry.name,
      checklistKey: entry.checklistKey,
      result: changesResult ? result : previous.result,
      bodyPart,
      note,
      previous,
      reason: cleanText(raw.reason, 200),
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      safety: entry.safety,
      liftRequired: !!entry.liftRequired
    });
  });

  // 删除：店员说某项记录不对、不是这个问题、删掉它。只清页面上的记录，不动清单本身。
  (Array.isArray(parsed && parsed.removals) ? parsed.removals : []).slice(0, MAX_CUSTOM).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const entry = entryOf(raw);
    if (!entry) return;
    const id = idOf(entry);
    if (seen.has(id)) return;
    if (explicitNotLifted && entry.liftRequired) return;
    seen.add(id);
    removals.push({
      name: entry.name,
      checklistKey: entry.checklistKey,
      previous: {
        result: entry.result || '',
        bodyPart: cleanText(entry.bodyPart, 120),
        note: cleanText(entry.note, 500)
      },
      reason: cleanText(raw.reason, 200)
    });
  });

  // 店员声称全部做完：只如实带回去，由页面把未记录的必检项按口述记成正常。
  const rawClaim = parsed && parsed.claimComplete && typeof parsed.claimComplete === 'object' ? parsed.claimComplete : {};
  const claimComplete = {
    claimed: rawClaim.claimed === true,
    reason: cleanText(rawClaim.reason, 200)
  };

  // 分不清是不是车主诉求时追问一句，选项点了由页面填诉求，模型只出问句和选项文案。
  const rawAsk = parsed && parsed.ask && typeof parsed.ask === 'object' ? parsed.ask : {};
  const askQuestion = cleanText(rawAsk.question, 80);
  const askValue = cleanText(rawAsk.value, 120);
  const ask = rawAsk.kind === 'demand' && askQuestion && askValue
    ? {
      kind: 'demand',
      question: askQuestion,
      value: askValue,
      acceptLabel: cleanText(rawAsk.acceptLabel, 20) || '记为车主诉求',
      rejectLabel: cleanText(rawAsk.rejectLabel, 20) || '只是检查发现'
    }
    : null;

  // 下一步必须能照着做：补拍写清部位与角度，拆检写清拆哪里、看什么。
  const pushStep = (name, follow) => {
    if (follow.kind === 'none') return;
    let text = '';
    if (follow.kind === 'photo') {
      text = `还需补拍照片：${[follow.what, follow.angle].filter(Boolean).join('，') || '异常部位的近景'}`;
    } else if (follow.kind === 'teardown') {
      text = `需拆检才能确定：拆${follow.part}，看${follow.lookFor || '具体故障点'}（已生成拆检项，待车主授权）`;
    } else if (follow.kind === 'lift') {
      text = `需举升后检查${follow.what ? `：${follow.what}` : ''}`;
    } else {
      text = `需路试确认${follow.what ? `：${follow.what}` : ''}`;
    }
    nextSteps.push({ name, kind: follow.kind, text });
  };
  // 只写了「需要进一步检测」却没有下一步：点名让店员补写，不当作可执行结论。
  const isVague = (note, follow) => follow.kind === 'none' && VAGUE_NOTE_RE.test(note);

  const pushCustom = (raw) => {
    const name = cleanText(raw.name, 60);
    const result = normalizeResult(raw.result);
    const key = normalizeItemName(name);
    if (!name || seenCustom.has(key)) return;
    const follow = followUpOf(raw.followUp);
    // 只给了下一步、没有结论，或说「正常」却还要补拍：实际没见过，不能记结论。
    if (!result || (result === 'normal' && follow.kind === 'photo')) {
      if (follow.kind === 'none') return;
      seenCustom.add(key);
      pushStep(name, follow);
      return;
    }
    // 需拆检的项未获车主授权前不能记录结果，不产出结论。
    if (teardownNames.has(key)) return;
    seenCustom.add(key);
    const note = cleanText(raw.note, 500);
    const vague = isVague(note, follow);
    if (vague) unclear.push(name);
    pushStep(name, follow);
    custom.push({
      name,
      result,
      bodyPart: cleanText(raw.bodyPart, 120),
      note,
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      followUp: follow,
      unclear: vague,
      // 清单之外新建的项没有既有结论可比，一律要店员过目。
      requiresIndividualReview: true
    });
  };

  const pushChecked = (entry, raw) => {
    const id = idOf(entry);
    if (seen.has(id)) return;
    // 明确没举升时，举升组项目不能下结论或要求逐项举升，留给页面统一回退。
    if (explicitNotLifted && entry.liftRequired) return;
    const result = normalizeResult(raw.result);
    const follow = followUpOf(raw.followUp);
    // 只给了下一步、没有结论，或说「正常」却还要补拍：实际没见过，不能记结论。
    if (!result || (result === 'normal' && follow.kind === 'photo')) {
      if (follow.kind === 'none') return;
      seen.add(id);
      pushStep(entry.name, follow);
      return;
    }
    seen.add(id);
    if (entry.liftRequired) liftEvidence = true;
    const confidence = confidenceOf(raw.confidence);
    const conflict = !!entry.result && entry.result !== result;
    const note = cleanText(raw.note, 500);
    const vague = isVague(note, follow);
    if (vague) unclear.push(entry.name);
    pushStep(entry.name, follow);
    checked.push({
      name: entry.name,
      checklistKey: entry.checklistKey,
      result,
      bodyPart: cleanText(raw.bodyPart, 120),
      note,
      confidence,
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      safety: entry.safety,
      liftRequired: !!entry.liftRequired,
      existingResult: entry.result || '',
      followUp: follow,
      unclear: vague,
      // 与页面已有结论不一致：页面必须提醒店员选择，不能静默跳过。
      conflict,
      // 涉及安全、把握较低、与已有结论冲突或结论不够明确的判断必须逐项过目。
      requiresIndividualReview: entry.safety || confidence === 'low' || conflict || vague
    });
  };

  rawItems.slice(0, MAX_ITEMS).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const rawKey = cleanText(raw.checklistKey, 60);
    const name = cleanText(raw.name, 100);
    const entry = (rawKey && byKey.get(rawKey)) || (name && byName.get(normalizeItemName(name))) || null;
    // 对不上任何清单项的发现不丢弃：按清单外发现输出，页面另建可删除的 AI 推荐项。
    if (!entry) {
      pushCustom(raw);
      return;
    }
    pushChecked(entry, raw);
  });

  rawCustom.slice(0, MAX_CUSTOM).forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const name = cleanText(raw.name, 100);
    const entry = name ? byName.get(normalizeItemName(name)) : null;
    // 模型把清单里已有的项写进 custom 时按清单项处理，避免同一件事建两次。
    if (entry) {
      pushChecked(entry, raw);
      return;
    }
    pushCustom(raw);
  });

  // 店员说「其余全部正常」时模型仍可能把没记录项逐条列成 normal：没有照片依据（sourceIndex 为 0）的正常项交回页面按口述补记，来源才不会被误标成照片核验。
  if (claimComplete.claimed) {
    for (let i = checked.length - 1; i >= 0; i -= 1) {
      const item = checked[i];
      if (item.result === 'normal' && !item.sourceIndex) checked.splice(i, 1);
    }
  }

  // 店员在对话框里说的诉求与故障条件：页面要填进接车单并据此编排检测清单。
  const intake = {};
  const rawIntake = (parsed && parsed.intake) || {};
  const demand = cleanText(rawIntake.demand, 300);
  const symptomCondition = cleanText(rawIntake.symptomCondition, 200);
  const ownerPhone = normalizeOwnerPhone(rawIntake.ownerPhone);
  const belongings = cleanText(rawIntake.belongings, 500);
  if (demand) intake.demand = demand;
  if (symptomCondition) intake.symptomCondition = symptomCondition;
  if (ownerPhone) intake.ownerPhone = ownerPhone;
  if (belongings) intake.belongings = belongings;

  const pending = items.filter((item) => !item.result && !seen.has(idOf(item))).map((item) => item.name);

  // 没明说举升，但直接说出了举升组项目的检查发现：默认已举升。
  if (liftState === 'unknown' && liftEvidence) liftState = 'lifted';
  // 已举升或明确没举升时，不再让页面展示「需举升后检查」的下一步。
  const effectiveSteps = liftState === 'lifted' || liftState === 'not_lifted'
    ? nextSteps.filter((step) => step.kind !== 'lift')
    : nextSteps;

  return {
    applicable: true,
    intent: normalizeIntent(parsed && parsed.intent),
    liftState,
    reply,
    details,
    vehicle,
    intake,
    decoded,
    checked,
    custom,
    corrections,
    removals,
    claimComplete,
    ask,
    plan,
    nextSteps: effectiveSteps,
    unclear,
    pending,
    notice
  };
}

async function loadRecentMessages(db, orderId, node) {
  try {
    const rows = await db.assistantMessage.findMany({
      where: { orderId, node },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_TURNS
    });
    return rows.reverse();
  } catch (error) {
    // 读不到历史只影响指代理解，不影响这一次识别。
    console.warn('[assistant] history unavailable', error.code || error.name);
    return [];
  }
}

async function saveMessage(db, record) {
  try {
    await db.assistantMessage.create({ data: record });
  } catch (error) {
    // 对话记录保存失败不影响本次识别；编号已存在视为重复提交，直接跳过。
    console.warn('[assistant] message not saved', error.code || error.name);
  }
}

// 追问（ask）存回与读出一套形状：页面点过选项后状态随对话记录一起保存。
function normalizeAppliedAsk(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const question = cleanText(raw.question, 80);
  const value = cleanText(raw.value, 120);
  if (!question || !value) return null;
  return {
    id: cleanText(raw.id, 20) || 'a1',
    kind: 'demand',
    question,
    value,
    acceptLabel: cleanText(raw.acceptLabel, 20) || '记为车主诉求',
    rejectLabel: cleanText(raw.rejectLabel, 20) || '只是检查发现',
    status: ['pending', 'accepted', 'rejected'].includes(raw.status) ? raw.status : 'pending',
    acceptedText: cleanText(raw.acceptedText, 120),
    rejectedText: cleanText(raw.rejectedText, 120)
  };
}

function toMessage(row, storeId) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const applied = row.applied && typeof row.applied === 'object' ? row.applied : null;
  return {
    id: row.id,
    role: row.role === 'ai' ? 'ai' : 'user',
    status: 'done',
    text: row.text || '',
    // 预览地址每次读取时重新签名，过期后仍能显示。
    photos: (Array.isArray(row.photos) ? row.photos : []).map((photo) => ({
      url: photo.url,
      previewUrl: storage.displayUrl(photo.url, storeId)
    })),
    applicable: payload.applicable !== false,
    notice: payload.notice || '',
    details: Array.isArray(payload.details) ? payload.details : [],
    // 旧对话没有冲突与清单外新增字段，补齐默认值，页面渲染时不必再判断。
    // 统一 agent 的回复把动作回执与待确认单一起带回来，重进对话仍能接上。
    agent: payload.agent
      ? {
        actions: Array.isArray(payload.actions) ? payload.actions : [],
        confirmations: Array.isArray(payload.confirmations) ? payload.confirmations : [],
        // 诊断分析卡：重进对话仍能看到这一轮 AI 给出的症状归纳、可能原因与排查方案。
        diagnosis: payload.diagnosis && typeof payload.diagnosis === 'object' ? payload.diagnosis : null
      }
      : null,
    applied: applied
      ? Object.assign({}, applied, {
        customText: applied.customText || '',
        liftText: applied.liftText || '',
        planText: applied.planText || '',
        nextText: applied.nextText || '',
        unclearText: applied.unclearText || '',
        progressText: applied.progressText || '',
        quoteText: applied.quoteText || '',
        oralText: applied.oralText || '',
        ask: normalizeAppliedAsk(applied.ask),
        questions: Array.isArray(applied.questions) ? applied.questions : [],
        advance: applied.advance && typeof applied.advance === 'object' ? applied.advance : null,
        corrections: Array.isArray(applied.corrections) ? applied.corrections : [],
        gaps: Array.isArray(applied.gaps) ? applied.gaps : [],
        undoable: !!applied.undoable,
        undoneText: applied.undoneText || '',
        conflicts: Array.isArray(applied.conflicts) ? applied.conflicts : []
      })
      : null,
    createdAt: row.createdAt
  };
}

// 统一识别入口：只产出草稿，不写任何业务数据；对话过程按工单和节点保存在服务端。
async function recognize(auth, payload, options = {}) {
  const node = payload.node;
  const db = options.db || prisma;
  const order = options.order || await orderService.loadOrder(payload.orderId, auth.storeId, db);
  if (!OPEN_NODES.has(node)) return emptyResult(node, NOTICE_NOT_OPEN);

  const images = resolveImages(payload, auth.storeId);
  const text = cleanText(payload.text, 500);
  if (!images.length && !text) throw badRequest('请先选择照片或输入文字');

  const vision = options.config || config.assistant;
  if (!vision.enabled || !vision.apiKey) return emptyResult(node, NOTICE_UNAVAILABLE);

  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const image of images) {
    try {
      const file = await reader(image.key, { process: storage.AI_INPUT_PROCESS });
      loaded.push({ buffer: file.buffer, contentType: file.contentType });
    } catch (error) {
      // 单张照片读取失败不阻塞其余照片。
      console.warn('[assistant] image read failed');
    }
  }
  if (images.length && !loaded.length) return emptyResult(node, NOTICE_UNAVAILABLE);

  // 不同节点各聊各的：上下文只取同一节点的最近几条，不把别的节点带进来。
  const previous = await loadRecentMessages(db, payload.orderId, node);
  await saveMessage(db, {
    id: payload.userMessageId || newMessageId(),
    orderId: payload.orderId,
    storeId: auth.storeId,
    node,
    role: 'user',
    text,
    photos: images.map((image) => ({ url: image.url })),
    payload: null,
    applied: null
  });

  const items = normalizeContextItems(payload.context);
  const contextFields = normalizeContextFields(payload.context);
  // 这台车以前的进店记录压成摘要交给模型，辅助判断；拿不到就当没有，不影响本次识别。
  let archiveText = '';
  if (order.vehicleId) {
    try {
      archiveText = await vehicleArchive.getDigestText(auth, order.vehicleId, {
        db,
        excludeOrderId: payload.orderId,
        plate: payload.context ? payload.context.plate : ''
      });
    } catch (error) {
      console.warn('[assistant] vehicle archive unavailable');
    }
  }

  const isPrecheck = node === 'precheck';
  const promptContext = {
    text,
    imageCount: images.length,
    facts: factsOf(order),
    items,
    liftDone: !!(payload.context && payload.context.liftDone),
    // 表单类节点（竣工、交车、案例）的当前字段值：模型据此判断改判往哪改。
    fields: contextFields,
    history: buildHistory(previous),
    archive: archiveText
  };
  const content = await requestVision(
    loaded,
    isPrecheck ? buildPrompt(promptContext) : assistantNode.buildPrompt(Object.assign({ node }, promptContext)),
    options
  );
  const parsed = extractJson(content);
  if (!parsed) return emptyResult(node, NOTICE_UNAVAILABLE);

  // 预检保持原有结构化草稿；其余节点走同构的节点草稿（字段、条目、照片归类、改判与删除）。
  const draft = isPrecheck
    ? await buildDraft(parsed, { auth, order, items, imageCount: images.length, options })
    : assistantNode.buildDraft(parsed, { node, items, fields: contextFields, imageCount: images.length });
  await saveMessage(db, {
    id: payload.replyMessageId || newMessageId(),
    orderId: payload.orderId,
    storeId: auth.storeId,
    node,
    role: 'ai',
    text: draft.reply,
    photos: null,
    payload: { applicable: draft.applicable, notice: draft.notice || '', details: draft.details },
    applied: null
  });
  return {
    node,
    nodeLabel: NODE_LABELS[node],
    aiUsed: true,
    applicable: draft.applicable,
    intent: draft.intent || 'record',
    liftState: draft.liftState || 'unknown',
    model: vision.model,
    notice: draft.notice || '',
    reply: draft.reply,
    details: draft.details,
    vehicle: draft.vehicle || {},
    intake: draft.intake || {},
    decoded: draft.decoded || null,
    checked: draft.checked || [],
    custom: draft.custom || [],
    corrections: draft.corrections || [],
    removals: draft.removals || [],
    claimComplete: draft.claimComplete || { claimed: false, reason: '' },
    ask: draft.ask || null,
    plan: draft.plan || { checks: [], hints: [], roadTest: null },
    nextSteps: draft.nextSteps || [],
    unclear: draft.unclear || [],
    fields: draft.fields || [],
    items: draft.items || [],
    photos: draft.photos || [],
    pending: draft.pending || [],
    lines: draft.lines || [],
    questions: draft.questions || []
  };
}

// 下次打开对话时直接加载某个节点已保存的对话。
async function listMessages(auth, query, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: query.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  const rows = await db.assistantMessage.findMany({
    where: { orderId: query.orderId, node: query.node },
    orderBy: { createdAt: 'desc' },
    take: MAX_LOAD
  });
  return { messages: rows.reverse().map((row) => toMessage(row, auth.storeId)) };
}

// 跨节点对话记录列表：只报每个节点有多少条、最后一条是什么时候，点进去再按节点取消息。
async function listThreads(auth, query, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: query.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');
  let rows = [];
  try {
    rows = await db.assistantMessage.groupBy({
      by: ['node'],
      where: { orderId: query.orderId },
      _count: { _all: true },
      _max: { createdAt: true }
    });
  } catch (error) {
    // 聚合读不到只影响列表里的条数，不影响进入对话。
    console.warn('[assistant] threads unavailable', error.code || error.name);
    rows = [];
  }
  const byNode = {};
  (rows || []).forEach((row) => {
    if (!row || !row.node) return;
    byNode[row.node] = {
      count: (row._count && (row._count._all || row._count)) || 0,
      lastAt: row._max && row._max.createdAt ? new Date(row._max.createdAt).getTime() : 0
    };
  });
  const threads = THREAD_NODES.map((node) => ({
    node,
    label: NODE_LABELS[node] || node,
    count: (byNode[node] && byNode[node].count) || 0,
    lastAt: (byNode[node] && byNode[node].lastAt) || 0
  }));
  return { threads };
}

// AI 直接把内容应用到页面，这里记录应用了什么，并把应用结果写回对应的 AI 回复。
async function trace(auth, payload, options = {}) {
  const db = options.db || prisma;
  const order = await db.repairOrder.findFirst({
    where: { id: payload.orderId, storeId: auth.storeId },
    select: { id: true }
  });
  if (!order) throw notFound('维修单不存在');

  // 审计要说清是哪个节点的改动：节点跟着这条 AI 回复走，页面不必再传一遍。
  const source = payload.messageId
    ? await db.assistantMessage.findFirst({
      where: { id: payload.messageId, orderId: order.id, storeId: auth.storeId },
      select: { node: true }
    })
    : null;
  const node = NODE_LABELS[(source || {}).node] ? source.node : '';
  const nodeTitle = node ? `（${NODE_LABELS[node]}）` : '';
  const itemNoun = TRACE_ITEM_NOUNS[node] || '条目';

  const fields = (payload.fields || []).map((field) => cleanText(field, 40)).filter(Boolean);
  const items = (payload.items || []).map((name) => cleanText(name, 100)).filter(Boolean);
  const custom = (payload.custom || []).map((name) => cleanText(name, 100)).filter(Boolean);
  // 与页面已有结论不一致的条目连同写回所需的内容一起存下，店员选择后仍能应用。
  const conflicts = (((payload.summary || {}).conflicts) || []).map((conflict) => ({
    id: cleanText(conflict.id, 60),
    kind: ['item', 'field', 'quoteLine'].includes(conflict.kind) ? conflict.kind : 'item',
    label: cleanText(conflict.label, 100),
    currentText: cleanText(conflict.currentText, 200),
    nextText: cleanText(conflict.nextText, 200),
    status: ['pending', 'accepted', 'kept'].includes(conflict.status) ? conflict.status : 'pending',
    checklistKey: cleanText(conflict.checklistKey, 60),
    lineKey: cleanText(conflict.lineKey, 60),
    name: cleanText(conflict.name, 100),
    field: cleanText(conflict.field, 40),
    value: cleanText(conflict.value, 500),
    result: cleanText(conflict.result, 20),
    bodyPart: cleanText(conflict.bodyPart, 200),
    note: cleanText(conflict.note, 500),
    qty: cleanText(conflict.qty, 10),
    amountText: cleanText(conflict.amountText, 20),
    supplyType: cleanText(conflict.supplyType, 20),
    photoUrl: cleanText(conflict.photoUrl, 500),
    photoPreviewUrl: cleanText(conflict.photoPreviewUrl, 500)
  })).filter((conflict) => conflict.id && conflict.label);

  const summary = payload.summary || {};
  const undoneText = cleanText(summary.undoneText, 400);

  let auditCorrections = [];
  if (payload.messageId && payload.summary) {
    const applied = {
      fieldsText: cleanText(summary.fieldsText, 400),
      itemsText: cleanText(summary.itemsText, 400),
      customText: cleanText(summary.customText, 400),
      liftText: cleanText(summary.liftText, 400),
      planText: cleanText(summary.planText, 400),
      nextText: cleanText(summary.nextText, 400),
      unclearText: cleanText(summary.unclearText, 400),
      reviewText: cleanText(summary.reviewText, 400),
      evidenceText: cleanText(summary.evidenceText, 400),
      skippedText: cleanText(summary.skippedText, 400),
      plan: summary.plan
        ? {
          checks: summary.plan.checks || [],
          hints: summary.plan.hints || [],
          roadTest: summary.plan.roadTest || null
        }
        : null,
      // 改判回执：改了哪一项、原来是什么、现在是什么，店员照着能核对，也能撤回。
      corrections: (Array.isArray(summary.corrections) ? summary.corrections : []).slice(0, 30).map((entry) => ({
        id: cleanText(entry && entry.id, 60),
        kind: entry && entry.kind === 'remove' ? 'remove' : 'correct',
        label: cleanText(entry && entry.label, 100),
        currentText: cleanText(entry && entry.currentText, 200),
        nextText: cleanText(entry && entry.nextText, 200),
        reason: cleanText(entry && entry.reason, 200)
      })).filter((entry) => entry.label),
      // 店员说「全部好了」时逐项协商的未记录项：页面按这些项给出未检／已检／现在去检测的选择。
      gaps: (Array.isArray(summary.gaps) ? summary.gaps : []).slice(0, MAX_ITEMS).map((entry) => ({
        key: cleanText(entry && entry.key, 60),
        checklistKey: cleanText(entry && entry.checklistKey, 60),
        name: cleanText(entry && entry.name, 100)
      })).filter((entry) => entry.name),
      // 这次改动能不能撤回、已经撤回时怎么说。
      undoable: !!summary.undoable,
      undoneText: cleanText(summary.undoneText, 400),
      // 撤回快照：改动前的原值，重新进入页面后仍能撤回。快照要逐字还原，换行不压平。
      undo: summary.undo && typeof summary.undo === 'object'
        ? {
          fields: (Array.isArray(summary.undo.fields) ? summary.undo.fields : []).slice(0, 40).map((entry) => ({
            path: cleanText(entry && entry.path, 40),
            value: snapshotText(entry && entry.value, 2000),
            flag: cleanText(entry && entry.flag, 20)
          })).filter((entry) => entry.path),
          lift: summary.undo.lift && typeof summary.undo.lift === 'object'
            ? { value: !!summary.undo.lift.value }
            : null,
          items: (Array.isArray(summary.undo.items) ? summary.undo.items : []).slice(0, MAX_ITEMS).map((entry) => ({
            checklistKey: cleanText(entry && entry.checklistKey, 60),
            name: cleanText(entry && entry.name, 100),
            result: cleanText(entry && entry.result, 20),
            handling: cleanText(entry && entry.handling, 20),
            bodyPart: cleanText(entry && entry.bodyPart, 120),
            note: snapshotText(entry && entry.note, 500),
            oral: !!(entry && entry.oral),
            // 施工项目改判/清空前的内容。
            actionBasis: cleanText(entry && entry.actionBasis, 20),
            actionBasisNote: snapshotText(entry && entry.actionBasisNote, 300),
            station: cleanText(entry && entry.station, 40),
            oldPartsStatus: cleanText(entry && entry.oldPartsStatus, 20),
            oldPartsNote: snapshotText(entry && entry.oldPartsNote, 300)
          })).filter((entry) => entry.checklistKey || entry.name),
          // 报价行的应用前快照：撤回按原数量、金额还原，这次新增的行整行删除。
          lines: (Array.isArray(summary.undo.lines) ? summary.undo.lines : []).slice(0, MAX_ITEMS).map((entry) => ({
            key: cleanText(entry && entry.key, 60),
            added: !!(entry && entry.added),
            name: cleanText(entry && entry.name, 100),
            qty: cleanText(entry && entry.qty, 10),
            priceText: cleanText(entry && entry.priceText, 20),
            note: snapshotText(entry && entry.note, 500),
            supplyType: cleanText(entry && entry.supplyType, 20),
            partSource: cleanText(entry && entry.partSource, 20),
            partBrand: cleanText(entry && entry.partBrand, 60),
            partModel: cleanText(entry && entry.partModel, 80),
            warranty: cleanText(entry && entry.warranty, 40),
            photoId: cleanText(entry && entry.photoId, 100)
          })).filter((entry) => entry.key),
          extrasAdded: (Array.isArray(summary.undo.extrasAdded) ? summary.undo.extrasAdded : []).slice(0, MAX_CUSTOM)
            .map((name) => cleanText(name, 100)).filter(Boolean),
          extrasRemoved: (Array.isArray(summary.undo.extrasRemoved) ? summary.undo.extrasRemoved : []).slice(0, MAX_CUSTOM).map((entry) => ({
            name: cleanText(entry && entry.name, 100),
            result: cleanText(entry && entry.result, 20),
            handling: cleanText(entry && entry.handling, 20),
            bodyPart: cleanText(entry && entry.bodyPart, 120),
            note: cleanText(entry && entry.note, 500)
          })).filter((entry) => entry.name),
          photoUrls: (Array.isArray(summary.undo.photoUrls) ? summary.undo.photoUrls : []).slice(0, MAX_LOAD)
            .map((url) => cleanText(url, 500)).filter(Boolean)
        }
        : null,
      conflicts
    };
    // 进度盘点、推荐报价与推进按钮状态随应用结果一起存回；旧结果没有这些字段时保持原样。
    if (summary.progressText) applied.progressText = cleanText(summary.progressText, 400);
    if (summary.quoteText) applied.quoteText = cleanText(summary.quoteText, 400);
    // 「车主可能问的问题」只随对话记录存，不进报价单、不发给车主。
    if (Array.isArray(summary.questions) && summary.questions.length) {
      applied.questions = summary.questions.slice(0, 4).map((entry) => ({
        question: cleanText(entry && entry.question, 160),
        answer: cleanText(entry && entry.answer, 300)
      })).filter((entry) => entry.question && entry.answer);
    }
    if (summary.advance) {
      const advance = {
        status: ['ready', 'blocked', 'done'].includes(summary.advance.status) ? summary.advance.status : 'ready',
        choices: (summary.advance.choices || [])
          .filter((choice) => ['next', 'quote', 'continue', 'force'].includes(choice)),
        hint: cleanText(summary.advance.hint, 200),
        nextUrl: cleanText(summary.advance.nextUrl, 300),
        nextUrlLabel: cleanText(summary.advance.nextUrlLabel, 20),
        quoteUrl: cleanText(summary.advance.quoteUrl, 300)
      };
      // 按钮文案按节点区分：页面给了就存下来，重新打开对话仍按同一套文案渲染。
      ['nextLabel', 'quoteLabel', 'continueLabel', 'forceLabel'].forEach((key) => {
        const label = cleanText(summary.advance[key], 20);
        if (label) advance[key] = label;
      });
      applied.advance = advance;
    }
    // 口述记正常与追问的回执随对话存回，重新打开还能看到当时怎么记的。
    if (summary.oralText) applied.oralText = cleanText(summary.oralText, 400);
    const savedAsk = normalizeAppliedAsk(summary.ask);
    if (savedAsk) applied.ask = savedAsk;
    auditCorrections = applied.corrections || [];
    await db.assistantMessage.updateMany({
      where: { id: payload.messageId, orderId: payload.orderId, storeId: auth.storeId },
      data: { applied }
    });
  }
  // 撤回是一次独立动作：把「撤回了什么」单独留痕，不混进应用记录。
  if (payload.event === 'undo' && undoneText) {
    await recordAudit(db, {
      auth,
      orderId: payload.orderId,
      action: 'ai.assistant_undone',
      text: `AI 助手撤回改动${nodeTitle}：${undoneText}`
    });
    return { recorded: true };
  }
  // 改判/删除只在首次应用时计入审计：后续协商、撤回与推进沿用同一条回复，不重复留痕。
  const auditedCorrections = (payload.event || 'apply') === 'apply' ? auditCorrections : [];
  if (!fields.length && !items.length && !custom.length && !auditedCorrections.length) return { recorded: false };

  const fixedLabels = auditedCorrections.filter((entry) => entry.kind === 'correct').map((entry) => entry.label);
  const removedLabels = auditedCorrections.filter((entry) => entry.kind === 'remove').map((entry) => entry.label);
  const pendingConflicts = conflicts.filter((conflict) => conflict.status === 'pending').length;
  await recordAudit(db, {
    auth,
    orderId: payload.orderId,
    action: 'ai.assistant_applied',
    text: `AI 助手自动填入${nodeTitle}：字段 ${fields.length} 项`
      + (fields.length ? `（${fields.join('、')}）` : '')
      + (items.length ? `，${itemNoun} ${items.length} 项（${items.join('、')}）` : '')
      + (custom.length ? `，清单外新增 ${custom.length} 项（${custom.join('、')}）` : '')
      + (fixedLabels.length ? `，改判 ${fixedLabels.length} 项（${fixedLabels.join('、')}）` : '')
      + (removedLabels.length ? `，删除 ${removedLabels.length} 项（${removedLabels.join('、')}）` : '')
      + (pendingConflicts
        ? `；另有 ${pendingConflicts} 项与页面结论不一致，待店员选择`
        : '；留证与安全项已在页面标记，待店员确认')
  });
  return { recorded: true };
}

module.exports = {
  recognize,
  listMessages,
  listThreads,
  trace,
  buildPrompt,
  buildHistory,
  segmentReply,
  extractJson,
  normalizeMileage,
  normalizeContextItems,
  factsOf,
  NODE_LABELS,
  OPEN_NODES,
  NOTICE_UNAVAILABLE,
  NOTICE_NOT_OPEN
};
