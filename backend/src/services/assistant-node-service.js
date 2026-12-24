// 预检以外的节点（施工、质检、拆检、竣工、交车、案例）共用一套对话框草稿：上下文、提示词与输出结构同构，
// 只有本节点的清单项、表单字段、照片类别和结论取值不同。落地仍由页面执行，这里只出草稿。

const { isInspectionQuoteName } = require('../../../constants/quote-draft');

const MAX_ITEMS = 40;
const MAX_CUSTOM = 20;
const MAX_DETAILS = 12;
// 结论里没有下文的说法：必须逼出能照着做的下一步。
const VAGUE_NOTE_RE = /(进一步检测|进一步检查|进一步确认|需要检测|建议检测|待检测|待查|需进一步)/;
const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];
// 一句话意图：新增草稿、改判已记录内容、撤回最近一次应用、删除某条记录、只询问。
const INTENTS = ['record', 'correct', 'undo', 'delete', 'ask'];
// 施工处理依据与页面、后端校验保持同一套枚举（constants/work-evidence 页面 ACTION_BASIS_OPTIONS）。
const WORK_BASIS = ['confirmed_fault', 'replaced_recovered', 'owner_request', 'other'];
const OLD_PARTS = ['take', 'keep', 'not_applicable'];
const WORK_BASIS_LABELS = { confirmed_fault: '检测确认故障', replaced_recovered: '处理后恢复', owner_request: '车主要求更换/升级', other: '其他情况' };
const OLD_PARTS_LABELS = { take: '车主带走', keep: '门店留存', not_applicable: '无旧件' };
const WORK_PHOTO_KINDS = ['before', 'old_part', 'new_part', 'assembly', 'torque', 'finish'];

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function confidenceOf(value) {
  const text = String(value || '').trim().toLowerCase();
  return CONFIDENCE_LEVELS.includes(text) ? text : 'medium';
}

// 来源编号：1..N 是照片序号，0 表示依据店员文字。
function sourceIndexOf(value, imageCount) {
  const index = Number(value);
  if (!Number.isInteger(index) || index < 0 || index > imageCount) return 0;
  return index;
}

function normalizeName(value) {
  return cleanText(value, 100).replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '');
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

// 回复按部位或问题分段：模型给了 details 就直接用；没给就把长段落拆成短句。
function segmentReply(reply, rawDetails) {
  const text = cleanText(reply, 300);
  const details = normalizeDetails(rawDetails);
  if (details.length) return { reply: firstSentence(text, 60), details };
  const sentences = splitSentences(text);
  if (sentences.length <= 1) return { reply: text, details: [] };
  return {
    reply: firstSentence(text, 60),
    details: sentences.slice(1, MAX_DETAILS + 1).map((sentence) => ({ label: '', text: cleanText(sentence, 80) }))
  };
}

function mileageDigits(value) {
  const match = String(value || '').replace(/,/g, '').match(/\d+(\.\d+)?/);
  return match ? match[0] : '';
}

// 报价/结算的金额：只认数字，带「¥」「元」也可以，但输出统一成元的小数，页面再换算成分。
function moneyText(value) {
  // 模型常把单位带回来（提示词里的示例就有「1200元」）：单位去掉，带小数点的千分位也认。
  const text = String(value == null ? '' : value)
    .replace(/[¥￥,\s]/g, '')
    .replace(/(人民币|元|块|圆)$/, '');
  const match = text.match(/^\d+(\.\d{1,2})?$/);
  if (!match) return '';
  const number = Number(match[0]);
  return Number.isFinite(number) && number >= 0 ? match[0] : '';
}

function intText(value) {
  const text = String(value == null ? '' : value).trim();
  return /^\d{1,4}$/.test(text) && Number(text) > 0 ? text : '';
}

// 收款方式：模型写中文也要归成页面用的英文枚举，认不出来就不落地。
function paymentMethodValue(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  const direct = { wechat: 'wechat', alipay: 'alipay', cash: 'cash', card: 'card', other: 'other' };
  if (direct[text]) return direct[text];
  const labels = { 微信: 'wechat', 支付宝: 'alipay', 现金: 'cash', 银行卡: 'card', 其他: 'other' };
  return labels[text] || '';
}

const PAYMENT_METHOD_LABELS = { wechat: '微信', alipay: '支付宝', cash: '现金', card: '银行卡', other: '其他' };
const QUOTE_SUPPLY_LABELS = { service: '工时/服务', parts: '含配件' };

// 各节点的清单项取值、表单字段与照片类别。改这里的口径等于改对话框的落地口径。
const NODE_DEFS = {
  work: {
    label: '施工',
    role: '汽车维修门店的施工记录助手',
    task: '根据施工照片和店员文字，为已确认的施工项目起草施工说明、处理依据、工位与旧件去向，并把照片按类别归到对应项目。',
    itemsHeading: '施工项目（编号｜名称｜当前记录）',
    statusLabels: {},
    itemRule: 'items 只写这次施工涉及的项目：name 照抄下方「施工项目」里的名称，不要改写、不要新建项目。note 写这一步实际做了什么（拆装、更换、清洁、调整），只写照片里看得见或店员明确说过的，200 字以内。actionBasis 只能从 confirmed_fault（检测确认故障）、replaced_recovered（处理后恢复，未鉴定故障件）、owner_request（车主要求更换 / 升级）、other（其他情况）中选一个，判断不了就留空字符串。actionBasisNote 写这样处理的依据（如「预检发现刹车片磨损到极限」），没有依据就留空。station 只在照片里能看到工位牌或店员明确说了才填（如「1号举升机」）。oldPartsStatus 只能从 take（车主带走）、keep（门店留存）、not_applicable（无旧件）中选，不确定留空；oldPartsNote 写旧件情况。',
    fields: [],
    photoRule: 'photos 把这次的照片归类到项目：name 写照片所属施工项目的名称，kind 只能从 before（施工前）、old_part（拆下的旧件）、new_part（新件）、assembly（装配过程）、torque（扭矩复紧）、finish（完工）中选，按照片实际内容判断；看不出类别、或对应不上任何施工项目的照片不要写进 photos。',
    photoKinds: WORK_PHOTO_KINDS,
    correctRule: '店员在改判或纠正已记录的施工内容（intent 为 correct）时：只把被点名要改的那一项写进 corrections，其余项目不要列；checklistKey 或 name 指明是哪一项，note、actionBasis、actionBasisNote、station、oldPartsStatus、oldPartsNote 只写改后的新值，没提到的字段留空字符串表示保持原值；reason 用一句话写为什么改。要改的内容不要写进 items 和 custom。',
    correctExample: '{"kind":"item","checklistKey":"","name":"","note":"","actionBasis":"","actionBasisNote":"","station":"","oldPartsStatus":"","oldPartsNote":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"item","checklistKey":"","name":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"items":[{"name":"","note":"","actionBasis":"","actionBasisNote":"","station":"","oldPartsStatus":"","oldPartsNote":"","confidence":"","sourceIndex":1}],"photos":[{"sourceIndex":1,"name":"","kind":"finish"}],"custom":[{"name":"","note":"","confidence":"","sourceIndex":1}],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  },

  quality: {
    label: '质检',
    role: '汽车维修门店的质检助手',
    task: '根据质检照片和店员文字，逐项给出核验结论；有问题时写清备注。照片不是必传项，有照片时把它归到对应质检项目。',
    itemsHeading: '质检项目（编号｜名称｜当前结论）',
    statusLabels: { passed: '通过', issue: '有问题' },
    statuses: ['passed', 'issue'],
    itemRule: 'items 对应下方「质检项目」：name 照抄项目名称，不要改写、不要新建项目；status 只能是 passed（按照片看核验通过）或 issue（按照片看有问题）。通过项不写备注，passed 时 note 必须留空字符串；有问题时 issue 的 note 必须写清问题部位、现象和该怎么处理，不能留空。核验不到的项目不要给结论。清单之外确实发现的问题写进 custom，name 用 6 到 20 字描述问题，note 写现象与处理建议。',
    fields: [],
    photoRule: 'photos 里质检照片的 kind 统一填 quality，name 写照片所属质检项目的名称，一张照片只记一次；看不出对应哪个质检项目的照片不要写进 photos。',
    photoKinds: ['quality'],
    correctRule: '店员在改判已记录的质检结论（intent 为 correct）时：只把被点名要改的那一项写进 corrections，checklistKey 或 name 指明是哪一项，status 写改后的结论（passed 或 issue），reason 写为什么改。改判为 passed 时 note 必须留空字符串，通过项不保留备注，即使店员同时要求写备注也不填；reply 只确认结论已改为通过，不要声称写入了备注（需要时可说明通过项不保留备注）。改判为 issue 时 note 写改后的异常备注（问题部位、现象和处理方式）。没有点名的项目不要动，也不要再写进 items。',
    correctExample: '{"kind":"item","checklistKey":"","name":"","status":"passed","note":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"item","checklistKey":"","name":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"items":[{"name":"","status":"passed","note":"","confidence":"","sourceIndex":1}],"photos":[{"sourceIndex":1,"name":"","kind":"quality"}],"custom":[{"name":"","note":"","confidence":"","sourceIndex":1}],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  },

  quote: {
    label: '报价',
    role: '汽车维修门店的报价单助手',
    task: '按店员说的一句话，在报价表单里加一个收费项目、改某一项的金额或数量、删掉某一项，或说明某一项报价的依据；只出草稿，报价单仍由店员在本页确认后发出。',
    itemsHeading: '报价项目（项目编号｜名称｜数量｜金额｜项目类型｜当前说明）',
    statusLabels: {},
    statuses: [],
    itemRule: 'lines 是这次要加进报价单的新项目：name 写项目名称（如「更换前刹车片」「工时：更换前刹车片」），qty 是数量（不说就填 1），amountText 是这一项的金额（单位元，只写店员明确说过的数字，例如「680」「1200元」；店员没有说金额就留空字符串，页面会留空由门店填写，绝对不能自己估一个价），note 写这项收钱的依据（对应哪个检测发现或车主要求）。检测/检查类项目（检查、检测、诊断、拆检、排查、路试等）不能写进 lines，也不能把已有项目改成检测/检查类；检测收费不在这里报价，提醒店员在页面「深度诊断/拆检费」中合并处理。supplyType 只能从 service（纯工时/服务）、parts（含配件/材料）中选，判断不了留空。existingLineKey 是下方报价项目里的项目编号：同名项目已经在这张单上时，把它填进 existingLineKey，页面只补这条已有项目缺的依据，不会重复加一项；对不上任何已有项目就留空。',
    fields: [],
    fieldRule: '',
    photoRule: 'photos 只在这次照片确实能当作某一项报价依据时使用：name 写它对应哪一项报价，kind 一律填 evidence；看不出对应哪一项的不要写进 photos。',
    photoKinds: ['evidence'],
    // 金额、数量只认店员这句话里明确说出的数字，禁止模型拿历史价或常识推算后当成改价。
    amountRule: 'amountText 一律是「元」，只写原话里的数字，不要换算、不要打折、不要补零凑数；店员说「降到 600」才是 600，只说「刹车片贵了点」不要给任何金额。要改金额或数量必须写进 corrections 并点名是哪一项，不能同时写进 lines。',
    questionRule: 'questions 是给门店准备的「车主可能问的问题」：站在车主端中立 AI 的角度审视这张报价单，列 2 到 4 条最可能被质疑或追问的问题，question 是一句话问题，answer 先直接说明车主端 AI 会怎么判断（包括对门店不利的结论，如缺少检测依据、疑似重复、收费明显偏高或说明不清），再写给门店的具体改法或应补的依据；判断收费是否偏高要按配件品牌/档次对口径，市场常见价通常是不分品牌的平均价，只要落在该档次大致合理的区间就不列为问题，只有明显超出该档次常见区间、缺少依据或疑似重复时才指出；只能依据下方报价项目、检测发现和工单事实，不得替门店辩护或编造承诺（如保证多久、保证不复发、额外送什么）。这些内容只在门店对话里出现，不会发给车主，也不要写进 reply 冒充报价说明。',
    correctRule: '店员在改这张还没发出的报价单（intent 为 correct）时：只把被点名要改的那一项写进 corrections，用 lineKey（照抄下方报价项目的项目编号）或 name 指明是哪一项；amountText 写改后的金额（元），qty 写改后的数量，note 写改后的依据，name 写改后的名称，没有点名的内容留空字符串表示保持原值；reason 用一句话写为什么改（报价版本与原因由页面按店员填写的变更原因留痕，AI 不自行编造）。金额与页面当前一致时不要产出这一条。要改的内容不要写进 lines。',
    correctExample: '{"kind":"quoteLine","lineKey":"","name":"","amountText":"","qty":"","note":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"quoteLine","lineKey":"","name":"","reason":""}',
    removeRule: 'removals 是店员明确说删掉、不要收、去掉某一项报价：用 lineKey 或 name 指明是哪一项，reason 写为什么删。一张报价单至少要留一个收费项目，页面自己判断删完会不会空。',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"lines":[{"name":"","qty":1,"amountText":"","note":"","supplyType":"","existingLineKey":"","confidence":"","sourceIndex":1}],"corrections":[],"removals":[],"questions":[{"question":"","answer":""}],"photos":[{"sourceIndex":1,"name":"","kind":"evidence"}],"nextSteps":[{"name":"","text":""}]}'
  },

  settlement: {
    label: '结算',
    role: '汽车维修门店的结算收款助手',
    task: '根据店员的说法，为结算页起草诊断费抵扣、其他减免及其原因、实收金额、实收差异说明、收款方式与结算备注；只是把内容填进表单，收款结清仍由店员自己点确认。',
    itemsHeading: '结算表单字段',
    statusLabels: {},
    statuses: [],
    // 结算页没有清单项目：内容全在表单字段里。
    itemRule: '结算页没有逐项清单，items 一律留空数组；要登记的内容全部写进 fields。',
    fields: [
      { key: 'inspectionDiscountText', label: '诊断费抵扣/免收', normalize: moneyText, required: false },
      { key: 'otherDiscountText', label: '其他减免', normalize: moneyText, required: false },
      { key: 'discountReason', label: '减免原因', normalize: (value) => cleanText(value, 500), required: false },
      { key: 'paidText', label: '实收', normalize: moneyText, required: false },
      { key: 'differenceReason', label: '实收差异说明', normalize: (value) => cleanText(value, 500), required: false },
      { key: 'paymentMethod', label: '收款方式', normalize: paymentMethodValue, display: (value) => PAYMENT_METHOD_LABELS[value] || value, required: false },
      { key: 'note', label: '结算备注', normalize: (value) => cleanText(value, 1000), required: false }
    ],
    fieldRule: 'fields 只写店员这次明确说过的结算内容：抵扣、减免、实收、收款方式、备注与两类说明。金额一律写成「元」的小数（如 100 或 50.5），不要写「¥」「元」和单位。收款方式只能从 wechat（微信）、alipay（支付宝）、cash（现金）、card（银行卡）、other（其他）中选一个英文值，说不清就留空。',
    amountRule: '实收金额只能照抄店员说过的数字，不要自己按应收推断；应收由页面按报价合计与减免算出来，AI 不给应收。减免写了金额却没说原因时，在 nextSteps 里提醒补原因，不要替门店编一个理由（如「老客户优惠」这种店员没提过的说法）。',
    photoRule: '结算页不留照片证据，photos 一律留空数组。',
    photoKinds: [],
    correctRule: '店员在纠正已经填进结算页的内容（intent 为 correct）时：只把被点名要改的那个字段写进 corrections，key 照抄上面「结算表单字段」里的字段键名，value 写改后的内容，reason 写为什么改。要改的内容不要写进 fields。',
    correctExample: '{"kind":"field","key":"differenceReason","value":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"field","key":"discountReason","reason":""}',
    removeRule: 'removals 是店员明确说这个字段不要、清空：key 照抄字段键名，reason 写为什么清空。',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"fields":{},"items":[],"photos":[],"custom":[],"corrections":[],"removals":[],"questions":[{"question":"","answer":""}],"nextSteps":[{"name":"","text":""}]}'
  },

  teardown: {
    label: '拆检',
    role: '汽车维修门店的拆检记录助手',
    task: '根据拆检照片和店员文字，为已获车主授权的拆检部位记录结果（未见异常、发现异常或本次未拆检），把拆检现场照片归到对应部位，并按需要起草新的拆检部位或异常增项建议。',
    itemsHeading: '拆检部位（编号｜名称｜授权状态｜当前结果｜为什么必须拆｜拆完看什么）',
    statusLabels: { normal: '拆检未见异常', abnormal: '拆检发现异常', unchecked: '本次未拆检' },
    statuses: ['normal', 'abnormal', 'unchecked'],
    itemRule: 'items 只写下方标注「已授权可记录」的部位：checklistKey、name 照抄，不要改写、不要新建。status 只能是 normal（拆检未见异常）、abnormal（拆检发现异常）或 unchecked（本次未拆检）。normal 时 note 必须留空字符串；abnormal 时 note 必须写清拆开后看到的现象（部位、现象、程度），不能留空；unchecked 时 note 必须写清本次未拆检的真实原因，不能留空，也不能写成正常。标注未授权或待车主确认的部位不能给结果，也不要写进 items。清单外确实需要新增拆检部位时写进 custom：name 写部位名称，reason 写为什么必须拆，inspectTarget 写拆完看什么，三项缺一不可，页面逐项确认后才记入清单。',
    fields: [],
    photoRule: 'photos 把拆检现场照片归到对应部位：name 写部位名称，kind 统一填 teardown。异常部位必须有对应的拆检照片；看不出部位或与拆检部位对不上的照片不要写进 photos。',
    photoKinds: ['teardown'],
    correctRule: '店员在改判已记录的拆检结果（intent 为 correct）时：只把被点名要改的那一项写进 corrections，checklistKey 或 name 指明是哪一项，status 写改后的结果（normal、abnormal 或 unchecked），note 写改后的拆检现象或未拆检原因，reason 写为什么改。改判为 normal 时 note 必须留空字符串；改判为 abnormal 时 note 写现象；改判为 unchecked 时 note 写未拆检原因。没有点名的项目不要动，也不要再写进 items。',
    correctExample: '{"kind":"item","checklistKey":"","name":"","status":"normal","note":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"item","checklistKey":"","name":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"items":[{"checklistKey":"","name":"","status":"normal","note":"","confidence":"","sourceIndex":1}],"photos":[{"sourceIndex":1,"name":"","kind":"teardown"}],"custom":[{"name":"","reason":"","inspectTarget":"","note":"","confidence":"","sourceIndex":1}],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  },

  completion: {
    label: '竣工检验',
    role: '汽车维修门店的竣工检验助手',
    task: '根据检验照片和店员文字，逐项给出检验结论，并起草路试与合格证记录（合格证按需），把检验照片留到页面。',
    itemsHeading: '竣工检验项目（编号｜名称｜当前结论）',
    statusLabels: { pass: '通过', fail: '未通过' },
    statuses: ['pass', 'fail'],
    itemRule: 'items 对应下方「竣工检验项目」：checklistKey 照抄清单里的编号（如 torque、roadTest、cleaning 或项目编号），name 照抄中文名称；不要把编号写进 name，不要改写名称，也不要新建项目。status 只能是 pass 或 fail；note 写判断依据（照片里看到的防松标记、清洁情况等）。判断不了的项目不要给结论。',
    fields: [
      { key: 'roadTestDistance', label: '路试里程', normalize: mileageDigits },
      { key: 'roadTestResult', label: '路试结论', normalize: (value) => cleanText(value, 200) },
      { key: 'inspector', label: '核验人', normalize: (value) => cleanText(value, 30) },
      { key: 'certificateMode', label: '合格证', normalize: (value) => { const text = String(value || '').trim().toLowerCase(); return text === 'yes' || text === 'no' || text === 'na' ? text : ''; } },
      { key: 'certificateNo', label: '合格证编号', normalize: (value) => cleanText(value, 60) },
      { key: 'certificateNote', label: '未签发说明', normalize: (value) => cleanText(value, 300) }
    ],
    fieldRule: 'roadTestDistance 是路试里程，只写数字（如 3.2），已路试但没写里程留空，没路试也留空；roadTestResult 是路试结论（如「制动正常、无异响」），没路试也写未路试原因；inspector 是核验人姓名，只在照片或店员文字里明确出现时填写，不要猜；certificateMode 只能是 yes（已签发合格证）、no（本店应签发但未签发）或 na（本单无需签发，常规保养或一般维修默认），店员没提合格证就留空（页面默认按本单无需签发处理），不要默认已签发或未签发；certificateNo 是合格证编号；certificateNote 是未签发的书面说明。',
    photoRule: 'photos 里竣工照片的 kind 统一填 completion，一张照片只记一次。',
    photoKinds: ['completion'],
    correctRule: '店员在改判已记录的竣工结论（intent 为 correct）时：只把被点名要改的内容写进 corrections——改某个核验项目用 kind:"item"（checklistKey 或 name、status 为 pass 或 fail、note），改某个表单字段用 kind:"field"（key 用字段名、value 写改后的新值），每组都写 reason；没有点名的项目与字段不要动，也不要再写进 items 和 fields。',
    correctExample: '{"kind":"item","checklistKey":"","name":"","status":"pass","note":"","reason":"","confidence":"","sourceIndex":0},{"kind":"field","key":"","value":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"item","checklistKey":"","name":"","reason":""},{"kind":"field","key":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"fields":{"roadTestDistance":{"value":"","confidence":"","sourceIndex":0},"roadTestResult":{"value":"","confidence":"","sourceIndex":0},"inspector":{"value":"","confidence":"","sourceIndex":0},"certificateMode":{"value":"","confidence":"","sourceIndex":0},"certificateNo":{"value":"","confidence":"","sourceIndex":0},"certificateNote":{"value":"","confidence":"","sourceIndex":0}},"items":[{"name":"","status":"pass","note":"","confidence":"","sourceIndex":1}],"photos":[{"sourceIndex":1,"kind":"completion"}],"custom":[{"name":"","note":"","confidence":"","sourceIndex":1}],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  },

  delivery: {
    label: '交车',
    role: '汽车维修门店的交车报告助手',
    task: '根据交车照片和店员文字，起草交车报告五段内容与交车时的里程、油量。',
    itemsHeading: '交车报告各段（段名｜当前内容）',
    statusLabels: {},
    itemRule: 'items 留空数组，报告内容全部写在 fields 里。',
    fields: [
      { key: 'completedItems', label: '已完成项目', normalize: (value) => cleanText(value, 2000) },
      { key: 'reworkQuality', label: '返工与质量记录', normalize: (value) => cleanText(value, 2000) },
      { key: 'unprocessed', label: '本次未处理', normalize: (value) => cleanText(value, 2000) },
      { key: 'warrantyNote', label: '质保与后续', normalize: (value) => cleanText(value, 500) },
      { key: 'settlementNote', label: '费用与结算说明', normalize: (value) => cleanText(value, 2000) },
      { key: 'finalMileage', label: '交车里程', normalize: mileageDigits },
      { key: 'fuelLevel', label: '交车油量', normalize: (value) => cleanText(value, 30) }
    ],
    fieldRule: 'completedItems 写本次实际完成的项目，只写有施工记录的；reworkQuality 写返工与质量记录，没有就留空；unprocessed 写本次未处理的项目和原因；warrantyNote 写已登记的质保期限与后续注意事项，没登记就留空；settlementNote 只写支付方式和店员说过的实收金额，金额不能估算、不能改写；finalMileage 是交车时仪表里程，只写数字；fuelLevel 是交车时油量（如「半箱油」）。照片和文字里没有的一律留空。',
    photoRule: 'photos 里交车照片的 kind 统一填 delivery，一张照片只记一次。',
    photoKinds: ['delivery'],
    correctRule: '店员在改判已起草的交车报告内容（intent 为 correct）时：只把被点名要改的那一处写进 corrections，key 用表单字段名（completedItems、reworkQuality、unprocessed、warrantyNote、settlementNote、finalMileage、fuelLevel），value 写改后的完整新内容，reason 写为什么改；没点名的段落不要动，也不要再写进 fields。',
    correctExample: '{"kind":"field","key":"","value":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"field","key":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"fields":{"completedItems":{"value":"","confidence":"","sourceIndex":0},"reworkQuality":{"value":"","confidence":"","sourceIndex":0},"unprocessed":{"value":"","confidence":"","sourceIndex":0},"warrantyNote":{"value":"","confidence":"","sourceIndex":0},"settlementNote":{"value":"","confidence":"","sourceIndex":0},"finalMileage":{"value":"","confidence":"","sourceIndex":0},"fuelLevel":{"value":"","confidence":"","sourceIndex":0}},"items":[],"photos":[{"sourceIndex":1,"kind":"delivery"}],"custom":[],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  },

  case: {
    label: '案例',
    role: '汽车维修门店的案例文案助手',
    task: '根据本次维修的照片和店员文字，起草案例标题、概述与各段内容，供店员修改后送审。',
    itemsHeading: '案例各段（段名｜当前内容）',
    statusLabels: {},
    itemRule: 'items 留空数组，案例内容全部写在 fields 里。',
    fields: [
      { key: 'title', label: '标题', normalize: (value) => cleanText(value, 60) },
      { key: 'summary', label: '一句话概述', normalize: (value) => cleanText(value, 200) },
      { key: 'serviceName', label: '服务项目', normalize: (value) => cleanText(value, 60) },
      { key: 'symptom', label: '故障现象', normalize: (value) => cleanText(value, 300) },
      { key: 'solution', label: '解决方案', normalize: (value) => cleanText(value, 500) },
      { key: 'section.intake', label: '接车与诉求', normalize: (value) => cleanText(value, 2000) },
      { key: 'section.finding', label: '检测与发现', normalize: (value) => cleanText(value, 2000) },
      { key: 'section.quote', label: '报价与确认', normalize: (value) => cleanText(value, 2000) },
      { key: 'section.repair', label: '施工过程', normalize: (value) => cleanText(value, 2000) },
      { key: 'section.delivery', label: '交车与验证', normalize: (value) => cleanText(value, 2000) },
      { key: 'section.faq', label: '常见问题', normalize: (value) => cleanText(value, 2000) }
    ],
    fieldRule: 'title 写 12 到 30 字的案例标题，点明车型与解决的问题；summary 写一句话概述；serviceName 写这次的服务项目；symptom 写车主反映的故障现象；solution 写最终的解决方案与结果；section.intake 写接车与车主诉求，section.finding 写检测与发现，section.quote 写报价与车主确认，section.repair 写施工过程，section.delivery 写交车与验证，section.faq 写 2 到 4 条车主常问的问题与回答（每条一行）。只写照片和店员文字里有的内容，不编造金额，不写车主隐私（姓名、电话、车牌）。',
    photoRule: '案例图片由工单证据生成，photos 留空数组。',
    photoKinds: [],
    correctRule: '店员在改判已起草的案例文案（intent 为 correct）时：只把被点名要改的那一处写进 corrections，key 用表单字段名（title、summary、serviceName、symptom、solution 或 section.intake 到 section.faq），value 写改后的完整新内容，reason 写为什么改；没点名的地方不要动，也不要再写进 fields。',
    correctExample: '{"kind":"field","key":"","value":"","reason":"","confidence":"","sourceIndex":0}',
    removeExample: '{"kind":"field","key":"","reason":""}',
    output: '{"applicable":true,"intent":"record","reply":"","details":[{"label":"","text":""}],"fields":{"title":{"value":"","confidence":"","sourceIndex":0},"summary":{"value":"","confidence":"","sourceIndex":0},"serviceName":{"value":"","confidence":"","sourceIndex":0},"symptom":{"value":"","confidence":"","sourceIndex":0},"solution":{"value":"","confidence":"","sourceIndex":0},"section.intake":{"value":"","confidence":"","sourceIndex":0},"section.finding":{"value":"","confidence":"","sourceIndex":0},"section.quote":{"value":"","confidence":"","sourceIndex":0},"section.repair":{"value":"","confidence":"","sourceIndex":0},"section.delivery":{"value":"","confidence":"","sourceIndex":0},"section.faq":{"value":"","confidence":"","sourceIndex":0}},"items":[],"photos":[],"custom":[],"corrections":[],"removals":[],"nextSteps":[{"name":"","text":""}]}'
  }
};

function defOf(node) {
  return NODE_DEFS[node] || null;
}

function factsText(facts) {
  const value = facts || {};
  return [
    value.plate ? `车牌 ${value.plate}` : '',
    value.vin ? `车架号 ${value.vin}` : '',
    [value.brand, value.model].filter(Boolean).join(' ') ? `车型 ${[value.brand, value.model].filter(Boolean).join(' ')}` : '',
    value.mileage ? `里程 ${value.mileage}` : '',
    value.fuelLevel ? `油量 ${value.fuelLevel}` : '',
    value.abnormal ? `预检异常项 ${value.abnormal}` : ''
  ].filter(Boolean).join('；');
}

function normalizeIntent(value) {
  const text = String(value || '').trim().toLowerCase();
  return INTENTS.includes(text) ? text : 'record';
}

function workRecordText(item) {
  const parts = [];
  const note = cleanText(item.note, 500);
  if (note) parts.push(`说明：${note}`);
  const basis = WORK_BASIS.includes(item.actionBasis) ? WORK_BASIS_LABELS[item.actionBasis] : '';
  const basisNote = cleanText(item.actionBasisNote, 300);
  if (basis || basisNote) parts.push(`处理依据：${[basis, basisNote].filter(Boolean).join('，')}`);
  const station = cleanText(item.station, 40);
  if (station) parts.push(`工位：${station}`);
  const oldParts = OLD_PARTS.includes(item.oldPartsStatus) ? OLD_PARTS_LABELS[item.oldPartsStatus] : '';
  const oldPartsNote = cleanText(item.oldPartsNote, 300);
  if (oldParts || oldPartsNote) parts.push(`旧件：${[oldParts, oldPartsNote].filter(Boolean).join('，')}`);
  return parts.join('；');
}

function buildPrompt({ node, text, imageCount, facts, items, fields, history, archive }) {
  const def = defOf(node);
  if (!def) return '';
  // 全部清单项连同当前内容一起列出：模型要照实给本次结论，页面自己处理不一致。
  const itemText = (items || []).map((item) => {
    const statusCode = item.status || item.result || '';
    const status = statusCode ? (def.statusLabels[statusCode] || statusCode) : '未记录';
    if (node === 'teardown') {
      const authText = item.recordable === true
        ? '已授权可记录'
        : (item.authorizationStatus === 'pending' ? '待车主确认授权，不能记录' : '未授权，不能记录');
      const pieces = [
        item.checklistKey || '无编号',
        item.name,
        authText,
        status,
        `为什么必须拆：${cleanText(item.reason, 300) || '未填'}`,
        `拆完看什么：${cleanText(item.inspectTarget, 300) || '未填'}`
      ];
      const current = cleanText(item.finding || item.note, 300);
      if (current) pieces.push(`当前现象或未拆检原因：${current}`);
      return pieces.join('｜');
    }
    if (node === 'quote') {
      // 报价行按编号点名：没有编号就认名称，页面自己按同一口径匹配，避免同名重复加项。
      const amount = moneyText(item.amountText);
      return [
        item.checklistKey || '无编号',
        item.name,
        `数量 ${intText(item.qty) || '1'}`,
        amount ? `金额 ${amount} 元` : '金额未填',
        QUOTE_SUPPLY_LABELS[item.supplyType] || '类型未选',
        `当前说明：${cleanText(item.note, 200) || '未填'}`
      ].join('｜');
    }
    const current = node === 'work' ? workRecordText(item) : cleanText(item.note || item.text, 500);
    return `${item.checklistKey || '无编号'}｜${item.name}｜${status}${current ? `｜当前：${current}` : ''}`;
  }).join('\n');
  const historyText = (history || [])
    .map((turn) => `${turn.role === 'assistant' ? '助手' : '店员'}：${cleanText(turn.text, 80)}`)
    .join('\n');
  // 当前表单值一起列出：改判时模型要知道页面上已经有什么。
  const fieldValues = new Map();
  (fields || []).forEach((field) => {
    if (field && field.key) fieldValues.set(String(field.key), String(field.value == null ? '' : field.value));
  });
  const fieldText = def.fields.length
    ? `本节点可填的表单字段（键｜名称｜当前值）：${def.fields.map((field) => {
      const current = cleanText(fieldValues.get(field.key), 200);
      return `${field.key}（${field.label}）｜当前：${current || '未填'}`;
    }).join('、')}`
    : '';
  let step = 0;
  const line = (content) => {
    if (!content) return '';
    step += 1;
    return `${step}. ${content}`;
  };

  return [
    `你是${def.role}，正在和店员对话。店员这次发来 ${imageCount} 张现场照片（编号 1 到 ${imageCount}）${text ? '，并写了一段文字' : ''}。`,
    `${def.task}请只依据照片中直接可见的内容和店员文字，输出结构化草稿，帮助店员减少手工录入。店员这次说的每一件事都要有去处，不能丢。`,
    '要求：',
    line('只写看得见或店员明确说过的内容；看不清、拿不准的字段一律留空字符串，不要猜测，不要凭常识补全。'),
    line('先判断店员这次的话属于哪种意图，写进 intent：record＝上传照片或补充新内容，要起草填入；correct＝指出页面已有记录哪条不对、要改判（结果写进 corrections）；undo＝要求撤回上一次自动填入的改动（其余数组全部留空）；delete＝要求删除页面上的某条记录（写进 removals）；ask＝只是提问、不需要动页面（其余数组全部留空）。'),
    line(def.itemRule),
    line(def.fieldRule),
    line(fieldText),
    line(def.amountRule),
    line(def.questionRule),
    line(def.photoRule),
    line('note 与 nextSteps 必须明确、可执行：要么明确说清部位和看到的现象，要么明确说怎么才能确定——需要补拍就写拍什么部位、什么角度，需要拆检就写拆哪里、拆完看什么。禁止只写「需要进一步检测」「建议检查」「待查」这类没有下文的说法。nextSteps 只写这次确实需要店员跟进的下一步，没有就给空数组。'),
    line('每个字段、条目和照片都要给 confidence（high/medium/low）与 sourceIndex（依据的照片编号，从 1 开始；依据店员文字写 0）。'),
    line('先判断这批照片和文字与本次修车流程是否有关：无关时 applicable 填 false，reply 直接告诉店员与修车流程无关、不会应用到页面，其余字段全部留空；有关时 applicable 填 true。'),
    line(def.correctRule),
    line(`corrections 每项格式：${def.correctExample}。没有被点名纠正时 corrections 给空数组；改判只写被点名要改的那一项，不要顺手重写其他内容，也不要重新上传或改动照片。`),
    line(`店员明确要求删除某条记录（intent 为 delete）时，把要删的记录写进 removals，每项格式：${def.removeExample}；reason 写为什么删；删除时不要让这条记录出现在 items、fields、corrections 或 photos 里。`),
    line('reply 只写一句结论（不超过 40 字），只说这次从照片和文字里读到了什么，不要写成一大段，不要提醒缺什么——缺失项由页面在提交时校验。details 只列确实看到或明确说过的内容，按部位或项目逐条写，label 写部位或项目，text 写这一条的情况（不超过 40 字），一条只说一件事；看不清或照片里没有的一律不写。'),
    line('档案是这台车以前的进店记录，只作参考：本次结论必须以本次照片和文字为准；店员提到「上次／以前／之前」时 reply 里必须用一句话点明档案里的相关记录，档案里没有就直说没有，不相关就不要提历史。'),
    `只输出 JSON：${def.output}`,
    `本单已有事实（仅供对照，不要复述）：${factsText(facts) || '暂无'}`,
    `${def.itemsHeading}：\n${itemText || '暂无'}`,
    historyText ? `之前的对话（同一节点，仅供理解指代，不要复述）：\n${historyText}` : '',
    archive ? `这台车的历史档案（门店记录，仅供参考）：\n${archive}` : '',
    `店员这次说的话：${text || '无'}`
  ].filter(Boolean).join('\n');
}

function emptyDraft() {
  return {
    applicable: true,
    intent: 'record',
    reply: '',
    details: [],
    fields: [],
    items: [],
    photos: [],
    custom: [],
    corrections: [],
    removals: [],
    nextSteps: [],
    unclear: [],
    pending: []
  };
}

function buildFields(def, parsed, imageCount) {
  if (!def.fields.length) return [];
  const rawFields = parsed && parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)
    ? parsed.fields : {};
  const fields = [];
  def.fields.forEach((field) => {
    const raw = rawFields[field.key];
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { value: raw };
    const value = field.normalize(source.value);
    if (!value) return;
    fields.push({
      key: field.key,
      label: field.label,
      value,
      // 枚举字段的页面值是英文键，对话里要显示中文，否则店员看不懂 AI 填了什么。
      display: field.display ? field.display(value) : value,
      confidence: confidenceOf(source.confidence),
      sourceIndex: sourceIndexOf(source.sourceIndex, imageCount)
    });
  });
  return fields;
}

function buildDraft(parsed, context) {
  const { node, imageCount } = context || {};
  const items = Array.isArray(context && context.items) ? context.items : [];
  const contextFields = Array.isArray(context && context.fields) ? context.fields : [];
  const def = defOf(node);
  if (!def) return Object.assign(emptyDraft(), { applicable: false });
  const intent = normalizeIntent(parsed && parsed.intent);
  const { reply, details } = segmentReply(parsed && parsed.reply, parsed && parsed.details);
  // 模型明确判定与修车流程无关时不产出任何草稿，只在对话里说明。
  if (parsed && parsed.applicable === false) {
    return Object.assign(emptyDraft(), { applicable: false, intent, reply, details });
  }
  // 撤回由页面按快照执行，只问不动页面：这两类意图都不产出任何应用草稿。
  if (intent === 'undo' || intent === 'ask') {
    return Object.assign(emptyDraft(), { intent, reply, details });
  }

  const byKey = new Map();
  const byName = new Map();
  items.forEach((item) => {
    if (!item) return;
    if (item.checklistKey) byKey.set(item.checklistKey, item);
    if (item.name) byName.set(normalizeName(item.name), item);
  });
  const fieldDefByKey = new Map();
  (def.fields || []).forEach((field) => fieldDefByKey.set(field.key, field));
  const fieldByKey = new Map();
  contextFields.forEach((field) => {
    if (field && field.key) fieldByKey.set(String(field.key), field.value);
  });

  const previousFieldValue = (key) => {
    if (!fieldByKey.has(key)) return '';
    const value = fieldByKey.get(key);
    return String(value == null ? '' : value).slice(0, 2000);
  };
  const previousOf = (entry) => (node === 'work' ? {
    note: cleanText(entry.note, 500),
    actionBasis: WORK_BASIS.includes(String(entry.actionBasis || '').trim()) ? String(entry.actionBasis).trim() : '',
    actionBasisNote: cleanText(entry.actionBasisNote, 300),
    station: cleanText(entry.station, 40),
    oldPartsStatus: OLD_PARTS.includes(String(entry.oldPartsStatus || '').trim()) ? String(entry.oldPartsStatus).trim() : '',
    oldPartsNote: cleanText(entry.oldPartsNote, 300)
  } : {
    status: cleanText(entry.status || (node === 'teardown' ? entry.result : ''), 20),
    note: cleanText(node === 'teardown' ? (entry.note || entry.finding) : entry.note, 500)
  });

  const settled = [];
  const custom = [];
  const corrections = [];
  const removals = [];
  const nextSteps = [];
  const unclear = [];
  // 报价节点独有的两类内容：这次要加/补的报价行，和只给门店看的车主提问准备。
  const lines = [];
  const questions = [];
  const seen = new Set();
  const seenCustom = new Set();
  const seenCorrections = new Set();
  const seenRemovals = new Set();
  const seenLine = new Set();
  const seenQuestion = new Set();
  const statuses = def.statuses || [];
  const itemIdOf = (entry) => entry.checklistKey || `name:${normalizeName(entry.name)}`;
  const lineSnapshot = (entry) => ({
    name: cleanText(entry.name, 100),
    qty: intText(entry.qty) || '1',
    amountText: moneyText(entry.amountText),
    note: cleanText(entry.note, 500)
  });

  const pushStep = (name, text) => {
    const value = cleanText(text, 300);
    if (!value) return;
    if (nextSteps.some((step) => normalizeName(step.name) === normalizeName(name) && step.text === value)) return;
    nextSteps.push({ name: cleanText(name, 60), text: value });
  };

  const pushItem = (entry, raw) => {
    const allowed = def.statuses || [];
    if (!entry) return;
    if (node === 'teardown') {
      if (entry.recordable !== true) {
        pushStep(entry.name, entry.authorizationStatus === 'pending'
          ? '拆检授权还在等车主确认，确认后才能记录结果'
          : '还没有获得车主授权，先发起拆检授权并等车主确认后再记录结果');
        return;
      }
      const rawStatus = String(raw.status || raw.result || '').trim();
      const status = allowed.includes(rawStatus) ? rawStatus : '';
      if (!status) return;
      const id = entry.checklistKey || `name:${normalizeName(entry.name)}`;
      if (seen.has(id)) return;
      const rawNote = cleanText(raw.note || raw.finding || (status === 'unchecked' ? raw.reason : ''), 500);
      if (status !== 'normal' && !rawNote) {
        pushStep(entry.name, status === 'abnormal'
          ? '拆检发现异常需要写明看到的现象，写好后再记录结果'
          : '本次未拆检需要写明原因，写好后再记录结果');
        return;
      }
      seen.add(id);
      const note = status === 'normal' ? '' : rawNote;
      const confidence = confidenceOf(raw.confidence);
      const vague = VAGUE_NOTE_RE.test(rawNote) && !(raw.nextStep || raw.nextSteps);
      if (vague) unclear.push(entry.name);
      if (raw.nextStep || raw.nextSteps) pushStep(entry.name, raw.nextStep || raw.nextSteps);
      if (status === 'abnormal') pushStep(entry.name, '拆检发现异常，保存结果后可在报价页带出增项');
      settled.push({
        key: entry.checklistKey || '',
        name: entry.name,
        status,
        note,
        actionBasis: '',
        actionBasisNote: '',
        station: '',
        oldPartsStatus: '',
        oldPartsNote: '',
        text: cleanText(raw.text, 500),
        confidence,
        sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
        existingStatus: entry.status || '',
        // 与页面已有结论不一致：页面必须提醒店员选择，不能静默跳过。
        conflict: !!entry.status && entry.status !== status,
        // 把握较低或与已有结论冲突的判断必须逐项过目。
        requiresReview: confidence === 'low' || (!!entry.status && entry.status !== status) || vague
      });
      return;
    }
    const status = allowed.includes(String(raw.status || '').trim()) ? String(raw.status).trim() : '';
    // 有结论取值的节点（质检、竣工）没有合法结论就不产出；施工节点只按内容落地。
    if (allowed.length && !status) return;
    if (!allowed.length && !(raw.note || raw.actionBasis || raw.station || raw.oldPartsStatus)) return;
    const id = entry.checklistKey || `name:${normalizeName(entry.name)}`;
    if (seen.has(id)) return;
    seen.add(id);
    const rawNote = cleanText(raw.note, 500);
    // 质检通过项不保留备注；模型仍给出备注时按页面口径清空，但保留备注是否含糊的判断。
    const note = node === 'quality' && status === 'passed' ? '' : rawNote;
    const confidence = confidenceOf(raw.confidence);
    const vague = VAGUE_NOTE_RE.test(rawNote) && !(raw.nextStep || raw.nextSteps);
    if (vague) unclear.push(entry.name);
    if (raw.nextStep || raw.nextSteps) pushStep(entry.name, raw.nextStep || raw.nextSteps);
    settled.push({
      key: entry.checklistKey || '',
      name: entry.name,
      status,
      note,
      // 施工节点的处理内容：只保留合法取值，避免页面写进不认识的枚举。
      actionBasis: WORK_BASIS.includes(String(raw.actionBasis || '').trim()) ? String(raw.actionBasis).trim() : '',
      actionBasisNote: cleanText(raw.actionBasisNote, 300),
      station: cleanText(raw.station, 40),
      oldPartsStatus: OLD_PARTS.includes(String(raw.oldPartsStatus || '').trim()) ? String(raw.oldPartsStatus).trim() : '',
      oldPartsNote: cleanText(raw.oldPartsNote, 300),
      text: cleanText(raw.text, 500),
      confidence,
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      existingStatus: entry.status || '',
      // 与页面已有结论不一致：页面必须提醒店员选择，不能静默跳过。
      conflict: !!entry.status && entry.status !== status,
      // 把握较低或与已有结论冲突的判断必须逐项过目。
      requiresReview: confidence === 'low' || (!!entry.status && entry.status !== status) || vague
    });
  };

  const pushCustom = (raw) => {
    const name = cleanText(raw.name, 60);
    const key = normalizeName(name);
    if (!name || seenCustom.has(key)) return;
    if (node === 'teardown') {
      const reason = cleanText(raw.reason || raw.why, 300);
      const inspectTarget = cleanText(raw.inspectTarget || raw.lookFor, 300);
      if (!reason || !inspectTarget) {
        pushStep(name, '新拆检部位要写明为什么必须拆、拆完看什么，才能登记进拆检清单');
        return;
      }
      const note = cleanText(raw.note || raw.text, 500);
      const vague = VAGUE_NOTE_RE.test(note) && !(raw.nextStep || raw.nextSteps);
      if (vague) unclear.push(name);
      if (raw.nextStep || raw.nextSteps) pushStep(name, raw.nextStep || raw.nextSteps);
      seenCustom.add(key);
      custom.push({
        name,
        note,
        status: statuses.includes(String(raw.status || '').trim()) ? String(raw.status).trim() : '',
        reason,
        inspectTarget,
        confidence: confidenceOf(raw.confidence),
        sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
        // 清单之外的内容没有既有结论可比，一律要店员过目。
        requiresIndividualReview: true
      });
      return;
    }
    seenCustom.add(key);
    const note = cleanText(raw.note || raw.text, 500);
    const vague = VAGUE_NOTE_RE.test(note) && !(raw.nextStep || raw.nextSteps);
    if (vague) unclear.push(name);
    if (raw.nextStep || raw.nextSteps) pushStep(name, raw.nextStep || raw.nextSteps);
    custom.push({
      name,
      note,
      status: statuses.includes(String(raw.status || '').trim()) ? String(raw.status).trim() : '',
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      // 清单之外的内容没有既有结论可比，一律要店员过目。
      requiresIndividualReview: true
    });
  };

  const resolveEntry = (raw) => {
    const rawKey = cleanText(raw.checklistKey || raw.key || raw.lineKey || raw.existingLineKey, 60);
    const name = cleanText(raw.name, 100);
    return (rawKey && byKey.get(rawKey))
      || (name && byName.get(normalizeName(name)))
      || (name && byKey.get(name))
      || null;
  };
  const resolveFieldKey = (raw) => {
    if (!def.fields.length) return '';
    const key = cleanText(raw.key || raw.field, 60);
    return key && fieldDefByKey.has(key) ? key : '';
  };
  const classify = (raw) => {
    const fieldKey = resolveFieldKey(raw);
    if (raw.kind === 'field') return fieldKey ? { kind: 'field', key: fieldKey } : null;
    if (def.fields.length && node !== 'completion') {
      // 交车与案例的内容全在表单字段里。
      return fieldKey ? { kind: 'field', key: fieldKey } : null;
    }
    const entry = resolveEntry(raw);
    if (raw.kind === 'item') return entry ? { kind: 'item', entry } : null;
    if (entry) return { kind: 'item', entry };
    return fieldKey ? { kind: 'field', key: fieldKey } : null;
  };

  // 报价行：AI 只整理店员这次说过的内容。金额没有说过就留空，页面留空由门店填写，绝不代填价格。
  const pushLine = (raw) => {
    const name = cleanText(raw.name, 100);
    if (!name) return;
    if (isInspectionQuoteName(name)) {
      pushStep(name, '检测/检查类项目不能列入报价单；如需收费，请在页面「深度诊断/拆检费」中合并设置');
      return;
    }
    const existing = resolveEntry(raw) || null;
    const id = existing ? itemIdOf(existing) : `name:${normalizeName(name)}`;
    if (seenLine.has(id)) return;
    const amountText = moneyText(raw.amountText != null ? raw.amountText : raw.amount);
    const note = cleanText(raw.note || raw.text, 500);
    const supplyType = ['service', 'parts'].includes(String(raw.supplyType || '').trim())
      ? String(raw.supplyType).trim() : '';
    if (!existing && !amountText && !note && !supplyType) return;
    seenLine.add(id);
    seen.add(id);
    lines.push({
      key: id,
      // 已有报价行的项目编号：页面据此补空白，不再新增同名收费项目。
      lineKey: existing ? (existing.checklistKey || '') : '',
      name: existing ? existing.name : name,
      qty: intText(raw.qty) || (existing ? (intText(existing.qty) || '1') : '1'),
      amountText,
      note,
      supplyType,
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount),
      // 没有金额的新项目必须由门店补价后才能发报价，页面逐项提示。
      requiresAmount: !amountText && !(existing && moneyText(existing.amountText))
    });
  };

  // 车主可能问的问题：只给门店照着答，不进入车主页面；一问一答都齐全才算一条。
  const pushQuestion = (raw) => {
    if (questions.length >= 4) return;
    const question = cleanText(raw.question || raw.name, 160);
    const answer = cleanText(raw.answer || raw.note, 300);
    if (!question || !answer) return;
    const key = normalizeName(question);
    if (seenQuestion.has(key)) return;
    seenQuestion.add(key);
    questions.push({ question, answer });
  };

  const pushQuoteCorrection = (entry, raw) => {
    const id = itemIdOf(entry);
    if (seenCorrections.has(id)) return;
    const prev = lineSnapshot(entry);
    const amountText = moneyText(raw.amountText != null ? raw.amountText : raw.amount);
    const qty = intText(raw.qty);
    const name = cleanText(raw.name, 100);
    const note = cleanText(raw.note, 500);
    const changesAmount = !!amountText && amountText !== prev.amountText;
    const changesQty = !!qty && qty !== prev.qty;
    const requestedName = !!name && normalizeName(name) !== normalizeName(prev.name);
    const blockedName = requestedName && isInspectionQuoteName(name);
    const changesName = requestedName && !blockedName;
    const changesNote = !!note && note !== prev.note;
    if (blockedName) {
      pushStep(entry.name, `检测/检查类项目不能列入报价单，不能改成「${name}」；如需收取检测费请在页面「深度诊断/拆检费」中合并处理`);
    }
    if (!changesAmount && !changesQty && !changesName && !changesNote) return;
    seenCorrections.add(id);
    seen.add(id);
    corrections.push({
      kind: 'quoteLine',
      checklistKey: entry.checklistKey || '',
      lineKey: entry.checklistKey || '',
      name: entry.name,
      amountText: changesAmount ? amountText : prev.amountText,
      qty: changesQty ? qty : prev.qty,
      nextName: changesName ? name : prev.name,
      note: changesNote ? note : prev.note,
      previous: prev,
      reason: cleanText(raw.reason, 200),
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount)
    });
  };

  const pushFieldCorrection = (fieldKey, raw) => {
    if (seenCorrections.has(`f:${fieldKey}`)) return;
    const fieldDef = fieldDefByKey.get(fieldKey);
    const value = fieldDef.normalize(raw.value != null ? raw.value : raw.text);
    const prevValue = previousFieldValue(fieldKey);
    if (!value || value === prevValue) return;
    seenCorrections.add(`f:${fieldKey}`);
    corrections.push({
      kind: 'field',
      key: fieldKey,
      label: fieldDef.label,
      value,
      previous: { value: prevValue },
      reason: cleanText(raw.reason, 200),
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount)
    });
  };

  const pushItemCorrection = (entry, raw) => {
    const id = itemIdOf(entry);
    if (seenCorrections.has(id)) return;
    if (node === 'quote') {
      pushQuoteCorrection(entry, raw);
      return;
    }
    const prev = previousOf(entry);
    if (node === 'work') {
      const pick = (list, value, fallback) => {
        const text = String(value || '').trim();
        if (!text) return fallback;
        return list.includes(text) ? text : fallback;
      };
      const next = {
        note: cleanText(raw.note, 500) || prev.note,
        actionBasis: pick(WORK_BASIS, raw.actionBasis, prev.actionBasis),
        actionBasisNote: cleanText(raw.actionBasisNote, 300) || prev.actionBasisNote,
        station: cleanText(raw.station, 40) || prev.station,
        oldPartsStatus: pick(OLD_PARTS, raw.oldPartsStatus, prev.oldPartsStatus),
        oldPartsNote: cleanText(raw.oldPartsNote, 300) || prev.oldPartsNote
      };
      const changed = ['note', 'actionBasis', 'actionBasisNote', 'station', 'oldPartsStatus', 'oldPartsNote']
        .some((key) => next[key] !== prev[key]);
      if (!changed) return;
      seenCorrections.add(id);
      seen.add(id);
      corrections.push(Object.assign({
        kind: 'item',
        checklistKey: entry.checklistKey || '',
        name: entry.name
      }, next, {
        previous: prev,
        reason: cleanText(raw.reason, 200),
        confidence: confidenceOf(raw.confidence),
        sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount)
      }));
      return;
    }
    const allowed = def.statuses || [];
    if (node === 'teardown') {
      if (entry.recordable !== true) {
        pushStep(entry.name, entry.authorizationStatus === 'pending'
          ? '拆检授权还在等车主确认，确认后才能改判结果'
          : '还没有获得车主授权，先发起拆检授权并等车主确认后再记录结果');
        return;
      }
      const rawStatus = String(raw.status || raw.result || '').trim();
      const nextStatus = allowed.includes(rawStatus) ? rawStatus : prev.status;
      if (!nextStatus) return;
      const rawNote = cleanText(raw.note || raw.finding || (nextStatus === 'unchecked' ? raw.reason : ''), 500);
      // 拆检未见异常不写现象；异常与未拆检必须写明新的现象或原因，改判结果时不能沿用旧结论的备注。
      const nextNote = nextStatus === 'normal' ? '' : (rawNote || (nextStatus === prev.status ? prev.note : ''));
      if (nextStatus !== 'normal' && !nextNote) return;
      if (nextStatus === prev.status && nextNote === prev.note) return;
      seenCorrections.add(id);
      seen.add(id);
      corrections.push({
        kind: 'item',
        checklistKey: entry.checklistKey || '',
        name: entry.name,
        status: nextStatus,
        result: nextStatus,
        note: nextNote,
        previous: prev,
        reason: cleanText(raw.reason, 200),
        confidence: confidenceOf(raw.confidence),
        sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount)
      });
      return;
    }
    const rawStatus = String(raw.status || raw.result || '').trim();
    const nextStatus = allowed.includes(rawStatus) ? rawStatus : prev.status;
    const rawNote = cleanText(raw.note, 500);
    const passStatus = nextStatus === 'passed' || nextStatus === 'pass';
    // 质检通过项不保留备注：改判为通过时一律清空，忽略模型写出的备注。
    const nextNote = node === 'quality' && passStatus ? '' : (rawNote || prev.note);
    if (nextStatus === prev.status && nextNote === prev.note) return;
    seenCorrections.add(id);
    seen.add(id);
    corrections.push({
      kind: 'item',
      checklistKey: entry.checklistKey || '',
      name: entry.name,
      status: nextStatus,
      result: nextStatus,
      note: nextNote,
      previous: prev,
      reason: cleanText(raw.reason, 200),
      confidence: confidenceOf(raw.confidence),
      sourceIndex: sourceIndexOf(raw.sourceIndex, imageCount)
    });
  };

  const pushRemoval = (raw) => {
    const target = classify(raw);
    if (!target) return;
    if (target.kind === 'field') {
      if (seenRemovals.has(`f:${target.key}`)) return;
      const prevValue = previousFieldValue(target.key);
      if (!prevValue) return;
      seenRemovals.add(`f:${target.key}`);
      removals.push({
        kind: 'field',
        key: target.key,
        label: fieldDefByKey.get(target.key).label,
        previous: { value: prevValue },
        reason: cleanText(raw.reason, 200)
      });
      return;
    }
    const entry = target.entry;
    const id = itemIdOf(entry);
    if (seenRemovals.has(id)) return;
    if (node === 'quote') {
      seenRemovals.add(id);
      seen.add(id);
      removals.push({
        kind: 'quoteLine',
        lineKey: entry.checklistKey || '',
        name: entry.name,
        previous: lineSnapshot(entry),
        reason: cleanText(raw.reason, 200)
      });
      return;
    }
    if (node === 'teardown') {
      pushStep(entry.name, '拆检清单部位不能通过对话删除；拆检结果不对请直接改判');
      return;
    }
    const prev = previousOf(entry);
    const hasContent = node === 'work'
      ? Object.keys(prev).some((key) => prev[key])
      : !!(prev.status || prev.note);
    if (!hasContent) return;
    seenRemovals.add(id);
    seen.add(id);
    removals.push({
      kind: 'item',
      checklistKey: entry.checklistKey || '',
      name: entry.name,
      previous: prev,
      reason: cleanText(raw.reason, 200)
    });
  };

  const rawCorrections = Array.isArray(parsed && parsed.corrections) ? parsed.corrections.slice(0, MAX_ITEMS) : [];
  rawCorrections.forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const target = classify(raw);
    if (!target) return;
    if (target.kind === 'field') pushFieldCorrection(target.key, raw);
    else pushItemCorrection(target.entry, raw);
  });

  const rawRemovals = Array.isArray(parsed && parsed.removals) ? parsed.removals.slice(0, MAX_ITEMS) : [];
  rawRemovals.forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    pushRemoval(raw);
  });

  // 改判与删除只动被点名的那几处记录，不再产出新的草稿条目。
  const recordMode = intent === 'record';
  if (recordMode) {
    // 报价节点的新增行单独走 lines，不复用 items：报价行的关键字段是数量与金额。
    (Array.isArray(parsed && parsed.lines) ? parsed.lines.slice(0, MAX_ITEMS) : []).forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      pushLine(raw);
    });
    (Array.isArray(parsed && parsed.questions) ? parsed.questions.slice(0, 4) : []).forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      pushQuestion(raw);
    });
    // 这两个节点没有「清单外新增一项」这件事：报价新增走 lines，结算全在表单字段里，
    // 模型顺带给出的条目页面接不住，只能当成没读到。
    const noItemList = node === 'quote' || node === 'settlement';
    if (!noItemList) {
      const rawItems = Array.isArray(parsed && parsed.items) ? parsed.items.slice(0, MAX_ITEMS) : [];
      rawItems.forEach((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const rawKey = cleanText(raw.checklistKey, 60);
        const name = cleanText(raw.name, 100);
        // 模型偶尔把编号写进 name：先按编号对，再按名称对，都对不上才落到清单外。
        const entry = (rawKey && byKey.get(rawKey))
          || (name && byName.get(normalizeName(name)))
          || (name && byKey.get(name))
          || null;
        // 对不上任何清单项的内容不丢弃：按清单外发现输出，页面另建可删除的推荐项或提示店员。
        if (!entry) {
          pushCustom(raw);
          return;
        }
        pushItem(entry, raw);
      });

      const rawCustom = Array.isArray(parsed && parsed.custom) ? parsed.custom.slice(0, MAX_CUSTOM) : [];
      rawCustom.forEach((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const name = cleanText(raw.name, 100);
        const entry = name ? (byName.get(normalizeName(name)) || byKey.get(name)) : null;
        // 模型把清单里已有的项写进 custom 时按清单项处理，避免同一件事记两次。
        if (entry && def.statuses) {
          pushItem(entry, raw);
          return;
        }
        pushCustom(raw);
      });
    }

    (Array.isArray(parsed && parsed.nextSteps) ? parsed.nextSteps : []).slice(0, 20).forEach((raw) => {
      if (!raw) return;
      if (typeof raw === 'string') {
        pushStep('', raw);
        return;
      }
      if (typeof raw !== 'object') return;
      pushStep(cleanText(raw.name, 60), raw.text);
    });
  }

  // 照片：只保留带有效序号与合法类别的记录，页面按序号取这次上传的照片。
  const photos = [];
  if (recordMode) {
    (Array.isArray(parsed && parsed.photos) ? parsed.photos : []).forEach((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const sourceIndex = sourceIndexOf(raw.sourceIndex, imageCount);
      const kind = cleanText(raw.kind, 20);
      if (!sourceIndex || !def.photoKinds.includes(kind)) return;
      if (photos.some((photo) => photo.sourceIndex === sourceIndex && photo.kind === kind)) return;
      const rawName = cleanText(raw.name, 100);
      let entry = rawName ? (byName.get(normalizeName(rawName)) || byKey.get(rawName)) : null;
      if (!entry && node === 'quality' && items.length === 1) entry = items[0];
      photos.push({
        sourceIndex,
        kind,
        key: entry ? (entry.checklistKey || '') : '',
        name: entry ? entry.name : (node === 'teardown' ? rawName : '')
      });
    });
  }

  const pending = recordMode && node !== 'quote' && node !== 'settlement'
    ? items
      .filter((item) => node !== 'teardown' || item.recordable === true)
      .filter((item) => !(item.status || (node === 'teardown' ? item.result : '')) && !seen.has(item.checklistKey || `name:${normalizeName(item.name)}`))
      .map((item) => item.name)
    : [];

  return {
    applicable: true,
    intent,
    reply,
    details,
    fields: recordMode ? buildFields(def, parsed, imageCount) : [],
    items: settled,
    photos,
    custom,
    corrections,
    removals,
    nextSteps,
    unclear,
    pending,
    lines: recordMode ? lines : [],
    questions
  };
}

module.exports = {
  NODE_DEFS,
  buildPrompt,
  buildDraft
};
