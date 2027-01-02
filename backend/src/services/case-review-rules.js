'use strict';

const { isValidVin } = require('../domain/vin');

const DEFAULT_RULE_VERSION = 'case-text-rules-v1';

const NON_CONTENT_KEYS = new Set([
  'id', 'caseid', 'orderid', 'storeid', 'photoid', 'sourcephotoid', 'imageid', 'workid', 'quoteid', 'quotelineid',
  'contentversion', 'summaryversion', 'status', 'reviewstatus', 'displaystatus', 'latestreviewbatchid',
  'reviewedat', 'createdat', 'updatedat', 'publishedat', 'offlineat', 'lasteditedat', 'lasteditedbyid',
  'publishconfirmedat', 'confirmedcontentversion', 'publishedcontentversion', 'publishedbyid', 'publishedbyname',
  'withdrawncontentversion', 'withdrawnbyid', 'withdrawnbyname', 'createdbyid', 'createdbyname',
  'startedat', 'completedat', 'trigger', 'scope', 'provider', 'modelversion', 'ruleversion', 'errorcode',
  'errormessage', 'qualityscore', 'qualitythreshold', 'qualitypassed', 'privacypassed', 'privacyblockreasons',
  'pricecents', 'mainquotecents', 'supplementcents', 'agreeditemcount', 'amountsummary', 'price',
  'contentedited', 'summarysaverequired', 'editable', 'readonly', 'publickey', 'publicurl', 'publicpreviewurl',
  'haspubliccopy', 'maskregions', 'excluded', 'sortorder', 'mimetype', 'buffer', 'base64', 'dataurl',
  'contenthash', 'sha256', 'confidence', 'certain', 'complete', 'passed', 'issues', 'risks', 'checks', 'results'
]);

const FIELD_LABELS = Object.freeze({
  title: '案例标题',
  subtitle: '案例副标题',
  summary: '案例结论摘要',
  questionTitle: '问题标题',
  serviceName: '服务项目',
  symptom: '检测发现 / 故障描述',
  ownerRequest: '车主诉求',
  ownerName: '车主姓名',
  customerName: '车主姓名',
  contactName: '联系人姓名',
  employeeName: '员工姓名',
  ownerPhone: '车主电话',
  contactPhone: '联系电话',
  phone: '联系电话',
  mobile: '手机号',
  plate: '车牌',
  plateNumber: '车牌',
  vin: '车架号',
  idCard: '身份证号',
  idNumber: '证件号码',
  repairDate: '维修日期',
  deliveryDate: '交车日期',
  faultDescription: '故障描述',
  diagnosis: '检查发现',
  finding: '检查发现',
  solution: '处理方案',
  repairPlan: '维修方案',
  construction: '施工说明',
  workNote: '施工说明',
  acceptance: '验收说明',
  quality: '质检说明',
  warranty: '质保说明',
  priceNote: '费用说明',
  amountNote: '费用说明',
  body: '正文',
  content: '正文',
  repairBrief: '维修简述',
  archiveCopy: '公开说明',
  description: '案例描述',
  vehicle: '车型信息',
  storeName: '门店名称',
  ownerqa: '车主关心的问题',
  address: '地址',
  text: '公开文字'
});

const RULE_META = Object.freeze({
  TEXT_PLATE: {
    reason: '疑似包含车牌号码或打码车牌，可能暴露车辆及车主身份',
    suggestion: '删除车牌，或使用“车牌已打码 / 某牌车辆”等不含号码的表述'
  },
  TEXT_PHONE: {
    reason: '疑似包含手机号、座机号或打码联系方式',
    suggestion: '删除电话号码；需要沟通时仅保留“通过门店公开渠道联系”'
  },
  TEXT_WECHAT: {
    reason: '疑似包含微信、QQ 等站外联系方式',
    suggestion: '删除个人社交账号，避免公开车主或员工联系方式'
  },
  TEXT_VIN: {
    reason: '疑似包含车架号 / VIN 或其打码片段',
    suggestion: '删除车架号、车辆识别代号及可还原的打码片段'
  },
  TEXT_ID_CARD: {
    reason: '疑似包含居民身份证号码或打码证件号码',
    suggestion: '删除证件号码；公开案例不需要任何身份证信息'
  },
  TEXT_OWNER_NAME: {
    reason: '疑似包含车主、联系人或员工姓名',
    suggestion: '改为“车主”“服务顾问”等泛称，不要保留真实姓名或称呼'
  },
  TEXT_ADDRESS: {
    reason: '疑似包含详细居住、联系或门牌地址',
    suggestion: '删除街道门牌、小区楼栋单元室等详细位置，仅保留必要的城市或区域级别信息'
  },
  TEXT_EXACT_DATE: {
    reason: '包含完整年月日，可能暴露精确维修或交付时间',
    suggestion: '删除具体年月日，改为“本次维修”“交付后”“近期”等匿名化时间表述'
  },
  TEXT_EXACT_DATETIME: {
    reason: '包含完整日期和具体时间，可能还原维修行程',
    suggestion: '删除精确日期、时刻及时区信息，仅保留必要的先后关系'
  },
  TEXT_ABSOLUTE_CLAIM: {
    reason: '包含绝对化或无法验证的安全、质量承诺',
    suggestion: '改为有事实边界的客观描述，例如“本次检查未见异常”“具体质保范围以门店凭证为准”'
  },
  TEXT_EFFICACY_PROMISE: {
    reason: '包含保证修复、根治、立刻见效或量化功效承诺',
    suggestion: '只描述本单已完成的检查、施工和验证事实，不承诺未来效果或通用功效'
  },
  TEXT_SUPERLATIVE: {
    reason: '包含绝对化宣传或无法验证的排名表述',
    suggestion: '删除“最好、第一、顶级”等宣传词，使用可核对的服务事实'
  }
});

const PLATE_SOURCE = '[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-Z][A-Z0-9*×X某•●■□_]{4,6}';
const PHONE_SOURCE = '(?:\\+?86)?1[3-9]\\d[\\d*]{8}';
const LANDLINE_SOURCE = '0\\d{2,3}\\d{7,8}';
const VIN_SOURCE = '[A-HJ-NPR-Z0-9*]{17}';
const MASKED_VIN_SOURCE = '[A-HJ-NPR-Z0-9*]{12,17}';
const ID_SOURCE = '\\d{17}[\\dXx]|\\d{15}';
const MASKED_ID_SOURCE = '(?:\\d{6}[\\d*]{11}[\\dXx*]|\\d{14}\\*{4}|\\d{6}\\*{8}\\d{4})';

function textOf(value) {
  return String(value == null ? '' : value);
}

function labelFor(fieldKey, explicitLabel) {
  if (explicitLabel) return textOf(explicitLabel);
  if (FIELD_LABELS[fieldKey]) return FIELD_LABELS[fieldKey];
  const sectionKey = String(fieldKey || '').match(/^sections\.([^.]+)\./);
  if (sectionKey && FIELD_LABELS[sectionKey[1]]) return FIELD_LABELS[sectionKey[1]];
  const collectionKey = String(fieldKey || '').match(/^(?:fields|contents|texts)\.([^.]+)/);
  if (collectionKey && FIELD_LABELS[collectionKey[1]]) return FIELD_LABELS[collectionKey[1]];
  return String(fieldKey || '公开文字');
}

function pushField(fields, seen, fieldKey, label, value, extra = {}) {
  const invalid = value != null && typeof value === 'object';
  const text = invalid ? '' : textOf(value);
  const key = String(fieldKey || 'text');
  const dedupeKey = `${key}\u0000${invalid ? '[invalid]' : text}`;
  if (seen.has(dedupeKey)) return;
  seen.add(dedupeKey);
  fields.push({ fieldKey: key, field: labelFor(key, label), text, invalid, ...extra });
}

function normalizeTextFields(input) {
  const fields = [];
  const seen = new Set();
  if (input == null) return fields;

  if (typeof input === 'string' || typeof input === 'number') {
    pushField(fields, seen, 'text', '公开文字', input);
    return fields;
  }

  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      if (entry == null) return;
      if (typeof entry === 'string') {
        pushField(fields, seen, `texts.${index}`, `公开文字 ${index + 1}`, entry);
        return;
      }
      if (typeof entry !== 'object') return;
      const fieldKey = entry.fieldKey || entry.key || entry.name || entry.id || `fields.${index}`;
      const body = entry.body != null ? entry.body : entry.text != null ? entry.text : entry.value;
      pushField(fields, seen, fieldKey, entry.field || entry.label || entry.title, body, {
        sectionKey: entry.sectionKey || entry.key || ''
      });
    });
    return fields;
  }

  if (typeof input !== 'object') return fields;

  if (input.fieldKey || input.body != null || input.text != null) {
    const body = input.body != null ? input.body : input.text;
    pushField(fields, seen, input.fieldKey || input.key || 'text', input.field || input.label || input.title, body);
  }

  for (const [key, value] of Object.entries(input)) {
    if (['sections', 'fields', 'contents', 'texts', 'facts', 'images', 'semantic'].includes(key)) continue;
    const normalizedKey = key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
    if (NON_CONTENT_KEYS.has(normalizedKey)) continue;
    if (input.fieldKey && ['body', 'text'].includes(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)
      && FIELD_LABELS[key] && ['vehicle', 'storeName'].includes(key) === false) {
      if (Object.prototype.hasOwnProperty.call(value, 'body')
        || Object.prototype.hasOwnProperty.call(value, 'text')
        || Object.prototype.hasOwnProperty.call(value, 'value')) {
        const nested = value.body != null ? value.body : value.text != null ? value.text : value.value;
        pushField(fields, seen, key, value.label || value.title || input[`${key}Label`], nested);
      } else if (['title', 'symptom', 'solution', 'diagnosis', 'finding', 'construction',
        'workNote', 'acceptance', 'quality', 'warranty', 'priceNote', 'description', 'body', 'content'].includes(key)) {
        pushField(fields, seen, key, input[`${key}Label`], value);
      }
      continue;
    }
    if (value == null || typeof value === 'object') continue;
    if (['id', 'caseId', 'orderId', 'storeId', 'contentVersion'].includes(key)) continue;
    if (FIELD_LABELS[key] || ['title', 'body', 'content', 'text'].includes(key)) {
      pushField(fields, seen, key, input[`${key}Label`], value);
    }
  }

  if (input.sections && typeof input.sections === 'object') {
    const sections = Array.isArray(input.sections)
      ? input.sections
      : Object.entries(input.sections).map(([key, value]) => (
        value && typeof value === 'object' && !Array.isArray(value)
          ? { sectionKey: key, ...value }
          : { sectionKey: key, body: value }
      ));
    sections.forEach((section, index) => {
      if (!section || typeof section !== 'object') {
        pushField(fields, seen, `sections.${index}.body`, `正文段落 ${index + 1}`, section);
        return;
      }
      const sectionKey = section.sectionKey || section.key || section.id || `${index}`;
      const sectionTitle = section.title || section.heading || '';
      if (section.title != null) {
        pushField(fields, seen, `sections.${sectionKey}.title`, `${sectionTitle || labelFor(sectionKey)}标题`, section.title, { sectionKey });
      }
      const body = section.body != null ? section.body : section.content != null ? section.content : section.text;
      pushField(fields, seen, `sections.${sectionKey}.body`, sectionTitle || labelFor(sectionKey), body, { sectionKey });
    });
  }

  for (const collectionKey of ['fields', 'contents', 'texts']) {
    if (input[collectionKey] == null) continue;
    const collection = input[collectionKey];
    if (Array.isArray(collection)) {
      collection.forEach((entry, index) => {
        if (typeof entry === 'string') {
          pushField(fields, seen, `${collectionKey}.${index}`, `公开文字 ${index + 1}`, entry);
        } else if (entry && typeof entry === 'object') {
          const key = entry.fieldKey || entry.key || entry.sectionKey || `${collectionKey}.${index}`;
          const body = entry.body != null ? entry.body : entry.text != null ? entry.text : entry.value;
          pushField(fields, seen, `${collectionKey}.${key}`, entry.field || entry.label || entry.title, body);
        }
      });
    } else if (typeof collection === 'object') {
      for (const [key, value] of Object.entries(collection)) {
        if (value && typeof value === 'object') {
          const body = value.body != null ? value.body : value.text;
          pushField(fields, seen, `${collectionKey}.${key}`, value.label || value.title, body);
        } else {
          pushField(fields, seen, `${collectionKey}.${key}`, '', value);
        }
      }
    }
  }

  return fields;
}

function validDateParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function validChineseId(value) {
  const id = String(value || '').toUpperCase();
  if (/^\d{15}$/.test(id)) {
    return validDateParts(`19${id.slice(6, 8)}`, id.slice(8, 10), id.slice(10, 12));
  }
  if (!/^\d{17}[\dX]$/.test(id)) return false;
  if (!validDateParts(id.slice(6, 10), id.slice(10, 12), id.slice(12, 14))) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checks = '10X98765432';
  const sum = weights.reduce((total, weight, index) => total + weight * Number(id[index]), 0);
  return checks[sum % 11] === id[17];
}

function isNegated(text, index) {
  const prefix = text.slice(Math.max(0, index - 14), index);
  return /(?:并非|不能|无法|不会|不可|不再|不作|不做|不构成|不保证|不承诺|没有|没|未|无|非|不|避免|防止)(?:再|会|能|可|保证|承诺|是|存在|出现|发生|进行|作|做|予|以|完全|彻底|永久|永远|任何)?\s*$/.test(prefix);
}

// 常见单字姓氏（百家姓常用字），用于区分「技师张伟」这类真实姓名与
// 「技师顺便检测」「技师使用扭力扳手」这类正常施工描述，避免把普通叙述误判为姓名。
const COMMON_SURNAMES = '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯管卢莫经房裘缪干解应宗丁宣邓郁单杭洪包诸左石崔吉龚程邢滑裴陆荣翁荀羊惠甄曲家封芮羿储靳汲松井段富巫乌焦巴弓牧山谷车侯全班仰秋仲伊宫宁仇甘厉戎祖武符刘景詹束龙叶幸司韶黎薄印宿白怀蒲从鄂索咸赖卓蔺屠蒙池乔阴苍双闻莘党翟谭贡劳姬申扶堵冉宰郦雍桑桂濮牛寿通边扈燕冀浦尚农温别庄晏柴瞿阎充慕连茹习艾鱼容向古易慎戈廖庾终居衡步都耿满弘匡国文寇广东欧沃利蔚越隆师巩聂晃勾敖融冷辛简饶曾沙鞠丰巢关查后荆红游权盖益桓';

function hasCommonSurname(name) {
  return !!name && COMMON_SURNAMES.includes(name[0]);
}

function nameFromCapture(capture, options = {}) {
  let name = String(capture || '').trim();
  name = name.split(/的|反映|反馈|描述|表示|说|称|确认|同意|拒绝|暂缓|选择|要求|希望|告知|来电|到店|负责|正在|已经|完成|进行|检查|检测|测量|观察|判断|发现|处理|施工|操作|培训|维修|保养|清理|清洁|拆卸|拆除|安装|更换|紧固|调整|测试|路试|试车|复测|交车|交付|记录|按照|根据|通过|借助|利用|使用|采用|顺便|快速|仔细|认真|随后|然后|接着|立即|马上|及时|重新|再次|分别|依次|同时|一起|逐一|高速|低速|行驶|已|未|将|需|建议/)[0];
  name = name.replace(/(?:先生|女士|小姐|师傅)$/, (match) => match);
  const honorific = name.match(/^(.+?)(?:先生|女士|小姐|师傅)$/);
  if (honorific) {
    const base = honorific[1];
    if (base.length < 1 || base.length > 3) return '';
    if (!options.allowPlain && !hasCommonSurname(base)) return '';
    return name;
  }
  const maxLength = options.allowPlain ? 12 : 4;
  if (name.length < 2 || name.length > maxLength) return '';
  if (/^(?:暂无|无|未知|未提供|未填写|不详|已隐藏|已打码|匿名|先生|女士|小姐|师傅)$/.test(name)) return '';
  if (/^(?:反映|反馈|描述|表示|说明|认为|要求|希望|确认|同意|拒绝|暂缓|选择|告知|沟通|来电|到店|地址|电话|手机|微信|联系方式|姓名|车辆|爱车|本次|案例|维修|保养|刹车|发动机|变速箱|轮胎|已|未|的|在|于|将|需|可|不|没有)/.test(name)) return '';
  if (/[的了着过和与及或在是有都也很]/.test(name)) return '';
  if (!options.allowPlain && !hasCommonSurname(name)) return '';
  return name;
}

function createIssue(code, field, extra = {}) {
  const meta = RULE_META[code] || {
    reason: '命中公开内容风险规则',
    suggestion: '请修改后重新检测'
  };
  const status = extra.status || 'risk';
  return {
    type: extra.type || 'text',
    status,
    severity: status === 'risk' ? 'block' : 'uncertain',
    blocking: true,
    code,
    riskCode: extra.riskCode || code,
    category: extra.category || code.replace(/^TEXT_/, '').toLowerCase(),
    fieldKey: field.fieldKey,
    field: field.field,
    sectionKey: field.sectionKey || '',
    reason: extra.reason || meta.reason,
    suggestion: extra.suggestion || meta.suggestion,
    certain: extra.certain !== false,
    confidence: Number.isFinite(extra.confidence) ? extra.confidence : null,
    provider: extra.provider || 'local_rules',
    modelVersion: extra.modelVersion || DEFAULT_RULE_VERSION,
    occurrences: extra.occurrences || 1,
    lines: extra.lines || [],
    ...(extra.imageId ? { imageId: extra.imageId } : {}),
    ...(extra.sourcePhotoId ? { sourcePhotoId: extra.sourcePhotoId } : {}),
    ...(extra.category && extra.type === 'image' ? { category: extra.category } : {}),
    ...(extra.regions ? { regions: extra.regions } : {})
  };
}

function scanLine(line, lineNumber, field, rule, issueMap) {
  const normalizedLine = line.normalize('NFKC');
  const prepared = rule.compact
    ? normalizedLine.toUpperCase().replace(rule.compact === 'phone' ? /[\s-]/g : /[\s·.\-]/g, '')
    : normalizedLine;
  const regex = new RegExp(rule.source, rule.flags || 'gi');
  const matches = [...prepared.matchAll(regex)];
  for (const match of matches) {
    const value = match[0];
    if (rule.validate && !rule.validate(value, normalizedLine, match)) continue;
    if (rule.negation && isNegated(normalizedLine, match.index || 0)) continue;
    const key = rule.code;
    let issue = issueMap.get(key);
    if (!issue) {
      issue = createIssue(rule.code, field, {
        reason: rule.reason,
        suggestion: rule.suggestion,
        riskCode: rule.riskCode
      });
      issue.occurrences = 0;
      issue.lines = [];
      issueMap.set(key, issue);
    }
    issue.occurrences += 1;
    if (!issue.lines.includes(lineNumber) && issue.lines.length < 10) issue.lines.push(lineNumber);
  }
}

const LOCAL_RULES = [
  {
    code: 'TEXT_PLATE',
    compact: 'plate',
    source: PLATE_SOURCE,
    validate: (value) => /[\d*某×•●■□_]/.test(value)
  },
  {
    code: 'TEXT_PHONE',
    compact: 'phone',
    source: `(?<!\\d)(?:${PHONE_SOURCE}|${LANDLINE_SOURCE})(?!\\d)`,
    validate: (value) => {
      const digits = value.replace(/\D/g, '');
      return digits.length >= 7;
    }
  },
  {
    code: 'TEXT_VIN',
    compact: 'vin',
    source: `(?<![A-Z0-9*])(?:${VIN_SOURCE}|(?:VIN|车架号|车辆识别代号)[A-Z0-9*:：=为是]{0,4}${MASKED_VIN_SOURCE})(?![A-Z0-9*])`,
    validate: (value) => {
      const raw = value.replace(/^(?:VIN|车架号|车辆识别代号)[A-Z0-9*:：=为是]{0,4}/i, '');
      if (raw.includes('*')) return raw.length >= 12;
      if (/^(?:VIN|车架号|车辆识别代号)/i.test(value)) return raw.length >= 12;
      return isValidVin(raw);
    }
  },
  {
    code: 'TEXT_ID_CARD',
    compact: 'id',
    source: `(?<!\\d)(?:${MASKED_ID_SOURCE}|${ID_SOURCE})(?!\\d)`,
    validate: (value, originalLine) => {
      const upper = value.toUpperCase();
      if (upper.includes('*')) return true;
      if (/(?:身份证|证件号)/.test(originalLine)) return upper.length === 15 || upper.length === 18;
      return validChineseId(upper);
    }
  },
  {
    code: 'TEXT_OWNER_NAME',
    source: '(?:车主姓名|客户姓名|联系人|员工姓名|技师姓名|员工|技师|服务顾问|顾问|车主(?!地址|电话|手机|微信|联系方式|姓名)|所有人(?!地址|电话|手机|联系方式|姓名))\\s*(?:[:：]|名叫|叫做|是)?\\s*[\\u4e00-\\u9fa5·]{2,20}|[\\u4e00-\\u9fa5·]{1,4}(?:先生|女士|小姐)',
    validate: (value) => {
      if (/(?:先生|女士|小姐)$/.test(value) && !/^(?:车主|所有人|联系人)/.test(value)) return true;
      const roleMatch = String(value || '').trim().match(/^(?:车主姓名|客户姓名|联系人|员工姓名|技师姓名|车主|所有人|员工|技师|服务顾问|顾问)\s*[:：]\s*(.+)$/);
      if (roleMatch) {
        const explicit = roleMatch[1].trim();
        if (!explicit || /^(?:暂无|无|未知|未提供|未填写|不详|已隐藏|已打码|匿名)$/.test(explicit)) return false;
        return explicit.length >= 1 && explicit.length <= 20;
      }
      const capture = String(value || '')
        .replace(/^(?:车主姓名|客户姓名|联系人|车主|所有人|员工姓名|技师姓名|员工|技师|服务顾问|顾问)/, '')
        .replace(/^[为是]\s*/, '')
        .replace(/^\s*(?:[:：]|名叫|叫做|是)?\s*/, '');
      // “车主诉求 / 车主地址 / 车主电话”等是栏目或字段泛称，后面没有姓名。
      if (/^(?:诉求|请求|描述|反馈|问题|现象|故障|需求|说明|陈述|原话|信息|资料|档案|车辆|爱车|地址|电话|手机|微信|联系方式|姓名)$/.test(capture.trim())) {
        return false;
      }
      const name = nameFromCapture(capture);
      return Boolean(name) && !/^(?:先生|女士|小姐|师傅|你好|您好|建议|推荐|提醒)/.test(name);
    }
  },
  {
    code: 'TEXT_WECHAT',
    source: '(?:微信号|微信|WeChat|wechat)\\s*[:：=]?\\s*[A-Za-z][A-Za-z0-9_-]{5,19}|(?:QQ|qq)\\s*[:：=]?\\s*[1-9]\\d{4,11}'
  },
  {
    code: 'TEXT_ADDRESS',
    source: [
      '(?:车主|家庭|居住|联系|收件)地址\\s*[:：]?\\s*[\\u4e00-\\u9fa5A-Za-z0-9·\\-]{4,60}',
      '[\\u4e00-\\u9fa5A-Za-z0-9]{2,20}(?:省|自治区|市|区|县|镇)?[\\u4e00-\\u9fa5A-Za-z0-9]{1,20}(?:路|街|巷|弄|大道|胡同)\\s*\\d+\\s*(?:号|号院)?\\s*(?:\\d+\\s*(?:栋|幢|座|号楼|单元|层|室))?',
      '[\\u4e00-\\u9fa5A-Za-z0-9]{2,20}(?:小区|花园|家园|公寓)\\s*\\d+\\s*(?:栋|幢|座|号楼)\\s*(?:\\d+\\s*单元)?\\s*\\d+\\s*室'
    ].join('|'),
    validate: (value, line, match) => {
      if (/^(?:门店|店铺|公司|工厂|服务站)/.test(value)) return false;
      if (/(?:门店地址|店铺地址|公司地址)/.test(value)) return false;
      if (/^(?:车主|家庭|居住|联系|收件)?地址\s*[:：]?\s*(?:未填写|未提供|不详|暂无|无|已隐藏|已打码)/.test(value)) return false;
      if (/(?:车主|家庭|居住|联系|收件)地址/.test(value) && !/\d/.test(value)
        && !/(?:路|街|巷|弄|大道|胡同|小区|花园|家园|公寓|村|镇|栋|幢|座|单元|室|层)/.test(value)) return false;
      const prefix = line.slice(Math.max(0, (match.index || 0) - 16), match.index || 0);
      if (/(?:门店|店铺|公司|服务站)(?:地址)?\s*(?:位于|在|[:：])?\s*$/.test(prefix)) return false;
      return /\d/.test(value) || /(?:车主|家庭|居住|联系|收件)地址/.test(value);
    }
  },
  {
    code: 'TEXT_EXACT_DATETIME',
    source: '(?:19|20)\\d{2}\\s*[-/.年]\\s*\\d{1,2}\\s*[-/.月]\\s*\\d{1,2}\\s*日?[T\\s]*\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?',
    validate: (value) => {
      const parts = value.match(/(19|20)\d{2}|\d{1,2}/g);
      return parts && validDateParts(parts[0], parts[1], parts[2]);
    }
  },
  {
    code: 'TEXT_EXACT_DATE',
    source: '(?<!\\d)(?:19|20)\\d{2}\\s*[-/.年]\\s*\\d{1,2}\\s*[-/.月]\\s*\\d{1,2}\\s*日?(?!\\d)|(?:接车|交车|完工|施工|维修|交付|建档|登记|发布)\\s*(?:时间|日期)?\\s*[:：]?\\s*(?:于|在)?\\s*\\d{1,2}月\\d{1,2}日|\\d{1,2}月\\d{1,2}日[^，。；;！？\\n]{0,8}(?:接车|交车|完工|施工|维修|交付)',
    validate: (value, line, match) => {
      const full = value.match(/((?:19|20)\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
      if (full) {
        const dateEnd = (match.index || 0) + value.indexOf(full[0]) + full[0].length;
        // 完整年月日时分由 TEXT_EXACT_DATETIME 报告，避免同一时间重复计为两类风险。
        if (/^\s*[T ]?\s*\d{1,2}:\d{2}/.test(line.slice(dateEnd))) return false;
        return validDateParts(full[1], full[2], full[3]);
      }
      return /(?:接车|交车|完工|施工|维修|交付|建档|登记|发布)/.test(value);
    }
  },
  {
    code: 'TEXT_ABSOLUTE_CLAIM',
    source: '绝对(?:安全|可靠|无故障|没问题)?|百分之百(?:安全|有效|成功)?|100%\\s*(?:安全|有效|成功|修好|满意)|零风险|(?:无|没有|不存在)任何风险|永久(?:正常|有效|安全|不复发)?|永不(?:复发|出问题|损坏|故障)?|永远(?:不会|不复发|正常)?|一劳永逸',
    negation: true
  },
  {
    code: 'TEXT_EFFICACY_PROMISE',
    source: '保证(?:修好|修复|正常|安全|无故障|不复发|满意|正品|原厂)|承诺(?:修好|修复|安全|无故障|不复发|终身)|包(?:修好|治好|满意)|根治|一次修好|一次修复|立竿见影|当场见效|立马见效|彻底解决|彻底修复|完全修复|完全恢复|恢复新车(?:状态|标准)|跟新车一样|焕然一新|终身(?:质保|保修|免费保养)|(?:降低|减少)油耗\\s*\\d+%|提升动力\\s*\\d+%|延长(?:发动机)?寿命\\s*\\d+%',
    negation: true
  },
  {
    code: 'TEXT_SUPERLATIVE',
    source: '(?:全国|全省|全市|全网|全行业|行业)?第一|(?:国家级|最高级|世界级|顶级|最佳|最好|极致|行业领先|唯一选择)',
    validate: (value, line, match) => {
      if (value === '最好') {
        const after = line.slice((match.index || 0) + value.length, (match.index || 0) + value.length + 16);
        if (/^\s*(?:定期|及时|尽快|每|在|建议|复查|检查|更换|保养|选择|使用|避免|不要|先|再)/.test(after)) return false;
      }
      return !/^第一$/.test(value) || /(?:全国|全省|全市|行业)/.test(value);
    },
    negation: true
  }
];

function analyzeLocalField(field, options = {}) {
  const ruleVersion = options.ruleVersion || DEFAULT_RULE_VERSION;
  if (field.invalid) {
    const issue = createIssue('TEXT_FIELD_INVALID', field, {
      reason: '该公开文字字段不是有效文本，无法完成检测',
      suggestion: '请将字段改为纯文本后重新检测',
      status: 'review_incomplete',
      certain: false,
      category: 'incomplete'
    });
    return {
      type: 'text',
      fieldKey: field.fieldKey,
      field: field.field,
      sectionKey: field.sectionKey || '',
      status: 'review_incomplete',
      complete: false,
      passed: false,
      certain: false,
      issues: [issue],
      risks: [issue],
      riskCodes: [issue.riskCode],
      reason: issue.reason,
      suggestion: issue.suggestion,
      provider: 'local_rules',
      modelVersion: ruleVersion
    };
  }
  const issueMap = new Map();
  const lines = field.text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const fieldKey = String(field.fieldKey || '');
    const isNameField = /(?:owner|customer|contact|employee|technician|advisor)[_-]?name/i.test(fieldKey)
      || /(?:车主姓名|联系人|员工姓名|技师姓名)/.test(field.field || '');
    const isPrivateAddressField = /address|地址/i.test(fieldKey)
      && !/store|shop|company|门店|店铺|公司/i.test(`${fieldKey} ${field.field || ''}`);
    for (const rule of LOCAL_RULES) {
      let ruleLine = line;
      if (rule.code === 'TEXT_OWNER_NAME' && isNameField && !/(?:车主|联系人|所有人|员工|技师|顾问|先生|女士)/.test(line)) {
        ruleLine = `车主姓名：${line}`;
      } else if (rule.code === 'TEXT_ADDRESS' && isPrivateAddressField && !/地址/.test(line)) {
        ruleLine = `车主地址：${line}`;
      }
      scanLine(ruleLine, index + 1, field, rule, issueMap);
    }
  });
  const issues = [...issueMap.values()].map((issue) => ({ ...issue, modelVersion: ruleVersion }));
  const riskCodes = [...new Set(issues.map((issue) => issue.riskCode))];
  return {
    type: 'text',
    fieldKey: field.fieldKey,
    field: field.field,
    sectionKey: field.sectionKey || '',
    status: issues.length ? 'risk' : 'passed',
    complete: true,
    passed: issues.length === 0,
    certain: true,
    issues,
    risks: issues,
    riskCodes,
    reason: issues.map((issue) => `${issue.reason}${issue.lines.length ? `（第 ${issue.lines.join('、')} 行）` : ''}`).join('；'),
    suggestion: [...new Set(issues.map((issue) => issue.suggestion))].join('；'),
    provider: 'local_rules',
    modelVersion: ruleVersion
  };
}

function analyzeLocalText(input, options = {}) {
  const fields = normalizeTextFields(input);
  if (!fields.length) {
    const issue = createIssue('TEXT_INPUT_MISSING', { fieldKey: 'text', field: '公开文字' }, {
      reason: '没有可检测的公开文字字段，不能默认通过',
      suggestion: '请提供标题、故障描述、处理方案和正文后重新检测',
      status: 'review_incomplete',
      certain: false,
      category: 'incomplete'
    });
    return {
      status: 'review_incomplete',
      complete: false,
      passed: false,
      fields: [],
      checks: [],
      issues: [issue],
      risks: [issue],
      riskCodes: [issue.riskCode],
      provider: 'local_rules',
      modelVersion: options.ruleVersion || DEFAULT_RULE_VERSION
    };
  }
  if (!fields.some((field) => field.text.trim())) {
    const issue = createIssue('TEXT_INPUT_MISSING', { fieldKey: 'text', field: '公开文字' }, {
      reason: '公开文字均为空，无法完成隐私、夸大宣传和事实一致性审核',
      suggestion: '请提供标题、故障描述、处理方案和正文后重新检测',
      status: 'review_incomplete',
      certain: false,
      category: 'incomplete'
    });
    return {
      status: 'review_incomplete',
      complete: false,
      passed: false,
      fields: [],
      checks: [],
      issues: [issue],
      risks: [issue],
      riskCodes: [issue.riskCode],
      provider: 'local_rules',
      modelVersion: options.ruleVersion || DEFAULT_RULE_VERSION
    };
  }
  const checks = fields.map((field) => analyzeLocalField(field, options));
  const issues = checks.flatMap((check) => check.issues);
  return {
    status: issues.some((issue) => issue.status === 'review_incomplete')
      ? 'review_incomplete'
      : issues.length ? 'risk' : 'passed',
    complete: true,
    passed: issues.length === 0,
    fields: fields.map((field) => ({
      fieldKey: field.fieldKey,
      field: field.field,
      sectionKey: field.sectionKey || '',
      length: field.text.length
    })),
    checks,
    issues,
    risks: issues,
    riskCodes: [...new Set(issues.map((issue) => issue.riskCode))],
    provider: 'local_rules',
    modelVersion: options.ruleVersion || DEFAULT_RULE_VERSION
  };
}

module.exports = {
  DEFAULT_RULE_VERSION,
  FIELD_LABELS,
  RULE_META,
  LOCAL_RULES,
  normalizeTextFields,
  validChineseId,
  validDateParts,
  analyzeLocalField,
  analyzeLocalText,
  createIssue,
  nameFromCapture
};
