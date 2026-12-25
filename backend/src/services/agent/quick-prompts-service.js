// 「猜你想问」动态快捷提问生成：根据当前页面状态与最近对话上下文，由模型给出店员下一步最可能想问的问题；
// 模型未配置/超时/返回异常时，用基于页面状态与对话关键词的本地规则兜底，绝不退回永远不变的固定按钮。
const config = require('../../config');
const { requestAgentModel } = require('./model');

const NODE_LABELS = {
  precheck: '接车与预检',
  quote: '报价与确认',
  teardown: '拆检授权与拆检',
  work: '施工维修',
  quality: '竣工检验',
  completion: '完工确认',
  settlement: '结算收款',
  handover: '交车',
  delivery: '交车离店',
  case: '维修案例'
};

const PART_WORDS = [
  '机油压力', '机油泵', '火花塞', '点火线圈', '喷油嘴', '节气门体', '进气道', '气缸压缩', '缸压', '气缸床',
  '正时链条', '正时皮带', '皮带轮', '涨紧轮', '发动机机脚胶', '机脚胶', '气门室盖', '油底壳', '油封',
  '冷却液', '水泵', '节温器', '散热器', '水箱', '电子扇', '风扇', '暖风', '水温传感器',
  '氧传感器', '三元催化', '前氧传感器', '后氧传感器', '排气管', '颗粒捕捉器', '碳罐电磁阀', '真空管',
  '空气流量计', '进气压力传感器', '节气门位置传感器', '曲轴位置传感器', '凸轮轴位置传感器', '传感器',
  '变速箱油', '阀体', '离合器', '变速箱', '半轴球笼', '半轴', '球笼防尘套', '防尘套',
  '下摆臂', '摆臂胶套', '摆臂球头', '球头', '拉杆球头', '方向机', '助力泵', '转向机', '羊角', '轴承',
  '轮毂轴承', '减震器', '顶胶', '平面轴承', '平衡杆胶套', '平衡杆球头', '胶套', '下摆臂衬套',
  '刹车片', '刹车盘', '制动液', '刹车油', '刹车分泵', '刹车总泵', '制动管路', '手刹拉线', '手刹片',
  'ABS传感器', '轮胎花纹', '轮胎气压', '四轮定位', '动平衡', '制动卡钳', '卡钳导向销',
  '电瓶', '蓄电池', '发电机', '启动机', '起动机', '保险丝', '继电器', '搭铁线', '线束插头', '搭铁',
  '燃油泵', '汽油泵', '燃油滤芯', '汽油格', '空气滤芯', '空调滤芯', '机油滤芯', '油泵压力',
  '火花塞间隙', '缸内积碳', '气门积碳', '喷油雾化', '混合气', '空燃比', '燃油压力', '油压'
];

const SYMPTOM_PATTERNS = /([\u4e00-\u9fa5]{2,6}(?:间隙|异响|抖动|压力|渗油|漏油|积碳|磨损|卡滞|老化|漏气|漏电|跑偏|吃胎|顿挫|打滑|高温|亏电|失灵|不制冷|不制热))/g;

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function stripLabel(value) {
  return cleanText(value, 30)
    .replace(/[「」『』《》【】""''\[\]]/g, '')
    .replace(/(\.\.\.|…)+/g, '')
    .replace(/\s+/g, '')
    .slice(0, 12);
}

function cleanItemName(name) {
  let text = cleanText(name, 60)
    .replace(/(…|\.\.\.)+$/g, '')
    .replace(/^(请帮我查一下|请检查|检查一下|检查|查看|查一下|查)/, '')
    .replace(/(的检查|检查项目|检查)$/, '')
    .trim();
  if (!text) text = cleanText(name, 30).replace(/(…|\.\.\.)+$/g, '');
  return text.slice(0, 12);
}

function shortLabelFor(name, suffix = '怎么查') {
  const clean = cleanItemName(name);
  if (!clean) return suffix === '怎么查' ? '这项怎么查' : clean;
  const maxPrefix = Math.max(2, 10 - suffix.length);
  const prefix = clean.length > maxPrefix ? clean.slice(0, maxPrefix) : clean;
  return `${prefix}${suffix}`;
}

// 从文本里挑出具体的部位/故障名词，优先取对话里出现过的专有部位词，让追问贴着刚聊的东西走。
function extractKeywords(text, limit = 3) {
  const source = String(text || '');
  const found = [];
  const push = (word) => {
    const w = cleanText(word, 12).trim();
    if (w && w.length >= 2 && w.length <= 8 && !found.includes(w)) found.push(w);
  };
  const quoted = source.match(/[「"]([^「」"]{2,10})[」"]/g) || [];
  quoted.forEach((q) => push(q.replace(/[「」"]/g, '')));
  PART_WORDS.slice().sort((a, b) => b.length - a.length).forEach((word) => {
    if (found.length >= limit) return;
    if (source.includes(word)) push(word);
  });
  if (found.length < limit) {
    let match;
    SYMPTOM_PATTERNS.lastIndex = 0;
    while ((match = SYMPTOM_PATTERNS.exec(source)) && found.length < limit) {
      push(match[1]);
    }
  }
  return found.slice(0, limit);
}

function dedupeItems(list, maxCount = 4) {
  const result = [];
  const seen = new Set();
  for (const item of list || []) {
    if (!item) continue;
    const label = stripLabel(item.label);
    const prompt = cleanText(item.prompt, 180);
    if (label.length < 2 || prompt.length < 6) continue;
    if (seen.has(label) || seen.has(prompt)) continue;
    seen.add(label);
    seen.add(prompt);
    result.push({ label, prompt });
    if (result.length >= maxCount) break;
  }
  return result;
}

function localQuickPrompts(input) {
  const node = input.node || 'precheck';
  const summary = input.summary || '';
  const demand = input.demand || '';
  const focusItem = cleanItemName(input.focusItem || '');
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const lastAi = [...messages].reverse().find((m) => m.role === 'ai' && m.text);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.text);
  const askedPrompts = new Set(messages.filter((m) => m.role === 'user').map((m) => m.text));

  const candidates = [];

  if (lastAi) {
    const keywords = extractKeywords(`${lastUser ? lastUser.text : ''} ${lastAi.text}`, 3);
    const kw = keywords[0] || '';

    if (input.hasPendingConfirm) {
      candidates.push({
        label: '只选其中一两项',
        prompt: '刚才建议的加查项目里，我只想先挑最关键的一两项，帮我推荐一下选哪个、为什么。'
      });
    }
    if (/路试/.test(lastAi.text)) {
      candidates.push({
        label: kw ? `${kw.slice(0, 4)}路试注意啥` : '路试注意什么',
        prompt: `关于你刚建议的路试${kw ? `（想排查${kw}）` : ''}，具体跑什么路况、车速多少、重点听什么感觉什么？`
      });
    }
    if (/拆检|拆开|分解/.test(lastAi.text)) {
      candidates.push({
        label: kw ? `${kw.slice(0, 4)}能不拆吗` : '能不拆先测吗',
        prompt: `你刚才提到可能要拆检${kw ? `「${kw}」` : ''}，在拆之前有没有不拆件的办法先测出来？另外拆检授权怎么发起？`
      });
    }
    if (kw) {
      candidates.push({
        label: shortLabelFor(kw, '怎么测'),
        prompt: `针对你刚提到的「${kw}」，在店里具体怎么测量或检查？用什么工具、正常值和异常表现是什么？`
      });
      candidates.push({
        label: shortLabelFor(kw, '怎么排除'),
        prompt: `怎么才能确认故障就是「${kw}」引起的？有没有简单的排除步骤，查到什么现象就能确定是它？`
      });
    }
    const userKws = extractKeywords(lastUser ? lastUser.text : '', 2);
    if (userKws.length && userKws[0] !== kw) {
      candidates.push({
        label: shortLabelFor(userKws[0], '呢'),
        prompt: `那刚才提到的「${userKws[0]}」方面也要不要一起排查？先查哪个比较划算省工？`
      });
    }
    candidates.push(
      { label: '先做哪一步最稳妥', prompt: '按你刚才说的思路，帮我排一个先后顺序：先做什么检查（优先不花钱不拆件的），再做哪步？' },
      { label: '这些项目费用怎么估', prompt: '先别生成正式报价，帮我按刚才分析的维修方向说说大概涉及哪些配件和工时、车主那边怎么沟通。' }
    );
  } else if (node === 'precheck') {
    const demandKeywords = extractKeywords(demand, 2);
    const topic = demandKeywords[0] || (demand ? demand.slice(0, 8).replace(/[，。,.\s]+.*$/, '') : '');

    if (!demand) {
      candidates.push({
        label: '怎么问清车主症状',
        prompt: '车主诉求还没写清楚，教我用三句大白话问清车主具体是什么故障现象、什么时候出现、什么条件下最明显。'
      });
    } else {
      candidates.push({
        label: topic ? `${topic.slice(0, 5)}怎么问诊` : '症状怎么问诊',
        prompt: `车主诉求是「${demand}」，帮我列 3 句最实用的大白话，教我怎么问清故障出现的具体工况和规律。`
      });
      candidates.push({
        label: topic ? `${topic.slice(0, 5)}查啥` : '先查哪几项',
        prompt: `车主来修「${demand}」，结合现在的预检进度，帮我按先后顺序列出最该先查的几项，先查不用拆件的。`
      });
      candidates.push({
        label: '可能什么原因',
        prompt: `车主反映「${demand}」，结合目前已记录的异常，帮我分析最可能的 2 到 3 个原因方向和验证方法。`
      });
    }
    if (focusItem && focusItem.length <= 10) {
      candidates.push({
        label: shortLabelFor(focusItem, '怎么查'),
        prompt: `我现在要查清单里的「${focusItem}」这一项，告诉我具体操作手法、重点看或听什么，出现什么现象算异常。`
      });
    }
    const abMatch = summary.match(/异常\s*(\d+)\s*项/);
    if (Number(abMatch && abMatch[1]) > 0) {
      candidates.push({
        label: '查到的异常要紧吗',
        prompt: '目前预检已经记了异常，帮我结合车主诉求讲讲这些异常哪个最要紧、先处理哪个，顺便教我哪些要建议路试确认。'
      });
    }
    candidates.push(
      { label: '要不要上路试', prompt: '根据当前车主诉求和已填的检查情况，帮我判断需不需要先做路试？如果要，路上重点观察哪些症状？' },
      { label: '核对预检还差啥', prompt: '帮我看看当前预检还有哪些必检项、异常说明或处理结论没填完，按重要程度给我列一下。' }
    );
  } else {
    candidates.push(
      { label: '这单下一步干啥', prompt: '帮我看看当前工单进行到哪一步了，下一步我该做什么、怎么做。' },
      { label: '帮我查漏项', prompt: '帮我核对一下当前环节还有哪些必填信息、必做项目或确认流程没完成。' }
    );
  }

  const filtered = candidates.filter((item) => !askedPrompts.has(item.prompt));
  return dedupeItems(filtered, 4);
}

function parseQuickPrompts(content) {
  const text = String(content || '').trim().replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!text) return [];
  const candidates = [];
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(text.slice(firstBracket, lastBracket + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
      if (list && list.length) return dedupeItems(list, 4);
    } catch (error) {
      // 尝试下一个候选片段
    }
  }
  return [];
}

function buildPrompts(input) {
  const dialogLines = (input.messages || []).map((m, index) => {
    const who = m.role === 'ai' ? 'AI助手' : '店员';
    return `${index + 1}. ${who}：${m.text}`;
  }).join('\n');
  const system = [
    '你是汽修门店小程序里「AI助手」的「猜你想问」生成器。使用者是修车门店店员，干活忙、喜欢短句大白话。',
    '你的任务是根据【当前页面状态和工单进度】以及【最近的对话记录】，猜出店员此刻最想问、最顺手的 3 到 4 个下一步问题。',
    '只输出一个 JSON 对象：{"items":[{"label":"按钮短文字","prompt":"点按钮后发给AI的完整问题"}]}，不要 Markdown 代码块，不要任何解释。',
    '规则：',
    '1. label 是按钮上显示的字：4~10 个汉字，简短口语，绝对不要带书名号「」或省略号。不要每次都用「分析故障原因」「生成加查清单」这种放之四海皆准的套话，要把具体部位、症状或刚聊的事写进去（如「球头间隙怎么测」「油压低了要拆吗」「刹车异响先查哪」）。',
    '2. prompt 是店员点这个按钮后发给 AI 的完整问题：用店员第一人称口语（15~60字），把指代补全（写清具体部位或项目名，不要只写「这个」「它」让 AI 猜不到）。',
    '3. 首次打开还没有对话时：围绕当前页面真实状态猜——车主诉求（有具体故障词就紧扣这个词猜问诊、可能原因、先查哪项）、当前环节进度、已记录异常、当前关注的检查项。诉求是保养等常规服务时，猜保养检查重点和潜在隐患排查。',
    '4. 已有对话时：必须顺着【店员刚问的】和【AI刚答的】往下接一步！AI 刚给了几个原因方向 → 猜怎么验证其中某个具体方向；AI 刚建议路试/测某项数据/拆检 → 猜具体怎么操作、标准值是多少、不拆件怎么先确认；刚出了加查建议卡 → 可猜怎么挑选或先后顺序。绝不重复对话里已经问过的原话。',
    '5. 不要编造页面上没有的故障或进度。业务边界：普通仪器检测不强制要授权；拆检必须先走车主拆检授权；AI 只给建议由店员决定采用。'
  ].join('\n');
  const user = [
    `当前环节：${NODE_LABELS[input.node] || input.node || '接车与预检'}`,
    `页面状态摘要：${input.summary || '无'}`,
    `车主诉求：${input.demand || '未填写'}`,
    `当前关注的检查项：${input.focusItem || '无'}`,
    `是否有店员还没点击采用的建议卡：${input.hasPendingConfirm ? '有（建议卡正在等店员决定）' : '无'}`,
    '最近对话记录（由旧到新）：',
    dialogLines || '（暂无对话，店员刚打开对话框）',
    '请给出此刻最贴情境的 4 个「猜你想问」按钮 JSON。'
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function suggestQuickPrompts(auth, payload = {}, options = {}) {
  const messages = (Array.isArray(payload.messages) ? payload.messages : [])
    .slice(-6)
    .map((m) => ({
      role: m && (m.role === 'ai' || m.role === 'assistant') ? 'ai' : 'user',
      text: cleanText(m && m.text, 600)
    }))
    .filter((m) => m.text);

  const page = (payload.page && typeof payload.page === 'object') ? payload.page : {};
  const input = {
    node: cleanText(payload.node || page.node || 'precheck', 30),
    summary: cleanText(payload.summary || page.summary || '', 900),
    focusItem: cleanText(payload.focusItem || page.focusItem || '', 60),
    demand: cleanText(payload.demand || page.demand || (page.fields && page.fields.demand) || '', 200),
    hasPendingConfirm: !!payload.hasPendingConfirm,
    messages
  };

  const ai = options.config || config.assistant;
  if (!ai || ai.enabled === false || !ai.apiKey) {
    return { items: localQuickPrompts(input), source: 'fallback' };
  }

  const requestModel = options.requestModel || ((reqOpts) => requestAgentModel(reqOpts));
  const promptMessages = buildPrompts(input);
  // 轻量短任务：压缩超时到 7 秒以内，外层再加 8 秒硬兜底，绝不让店员等。
  const fastConfig = Object.assign({}, ai, { timeoutMs: Math.min(Number(ai.timeoutMs) || 6500, 6500) });
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => requestModel({
        messages: promptMessages,
        config: fastConfig,
        fetchImpl: options.fetchImpl,
        maxTokens: 650
      })),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 8000); })
    ]);
    const items = result && result.content ? parseQuickPrompts(result.content) : [];
    if (items.length >= 2) return { items, source: 'ai' };
  } catch (error) {
    // 忽略模型异常，走本地动态兜底
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { items: localQuickPrompts(input), source: 'fallback' };
}

module.exports = {
  suggestQuickPrompts,
  parseQuickPrompts,
  localQuickPrompts,
  extractKeywords
};
