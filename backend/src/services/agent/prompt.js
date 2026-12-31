const { orderSummary } = require('./workflow-tools');
const { NODE_LABELS, rulesOf, quickPromptHintOf } = require('./node-profiles');

const HANDLING_LABELS = { now: '现在处理', suggest: '建议处理', observe: '暂缓观察' };

function nameOfItem(item) {
  return typeof item === 'string' ? item : String((item && item.name) || '').trim();
}

// 预检状态高密度投影：只放决策要用的信息（异常+处理结论、必检未完成全名不截断、可引用检查ID），
// 不塞整份 groups JSON，也不重复出现自定义项。
function buildPrecheckDigest(precheck, inspectionRefs, includeRefs) {
  if (!precheck || typeof precheck !== 'object') return '';
  const seenKeys = new Set();
  const items = [];
  const rawGroups = Array.isArray(precheck.groups) ? precheck.groups : [];
  rawGroups.forEach((group) => {
    (Array.isArray(group && group.items) ? group.items : []).forEach((item) => {
      if (!item) return;
      const key = item.key || item.name;
      if (key && seenKeys.has(key)) return;
      if (key) seenKeys.add(key);
      items.push(item);
    });
  });
  (Array.isArray(precheck.custom) ? precheck.custom : []).forEach((item) => {
    if (!item) return;
    const key = item.key || item.name;
    if (key && seenKeys.has(key)) return;
    if (key) seenKeys.add(key);
    items.push(item);
  });

  const abnormalText = items.filter((item) => item.result === 'abnormal').map((item) => {
    const segs = [item.name];
    if (item.bodyPart && !String(item.name || '').includes(item.bodyPart)) segs.push(`部位:${item.bodyPart}`);
    segs.push(HANDLING_LABELS[item.handling] || '处理待定');
    if (item.note) segs.push(String(item.note).slice(0, 50));
    return segs.join('，');
  });
  const shownAbnormal = abnormalText.slice(0, 12);
  const naItems = items.filter((item) => item.result === 'na');
  const requiredNames = (Array.isArray(precheck.requiredLeft) ? precheck.requiredLeft : []).map(nameOfItem).filter(Boolean);
  const gaps = Array.isArray(precheck.gaps) ? precheck.gaps : [];

  const lines = [
    `服务端已落库预检快照（可能落后于页面未保存草稿，页面有清单时以页面当前值为准）：${precheck.precheckCompleted ? '已完成' : '未完成'}，${precheck.liftDone ? '已举升' : '未举升'}，已落库记录 ${precheck.recordedCount || 0} 项${precheck.roadTestRequired ? '，本单需路试' : ''}。`,
    abnormalText.length
      ? `服务端已记异常（${abnormalText.length} 项）：${shownAbnormal.join('；')}${abnormalText.length > shownAbnormal.length ? `等共 ${abnormalText.length} 项（更多可用只读工具查）` : ''}。`
      : '服务端已记异常：暂无。',
    requiredNames.length
      ? `服务端记录中尚无结果的必检项（${requiredNames.length} 项；仅当页面没有提供检查清单时才作为“还差哪些”的依据，页面已勾选的以页面为准，不要当成未检）：${requiredNames.join('、')}。`
      : `服务端必检项：${precheck.precheckCompleted ? '已完成预检' : '已全部记录'}。`,
    naItems.length
      ? `不适用项（${naItems.length} 项）：${naItems.slice(0, 4).map((item) => `${item.name}${item.note ? `(${String(item.note).slice(0, 20)})` : ''}`).join('、')}${naItems.length > 4 ? `等 ${naItems.length} 项` : ''}。`
      : '',
    !requiredNames.length && gaps.length && !precheck.precheckCompleted
      ? `其他缺口提示：${gaps.slice(0, 3).map((gap) => gap.text).filter(Boolean).join('；')}。`
      : ''
  ];
  if (includeRefs) {
    const refs = Array.isArray(inspectionRefs) ? inspectionRefs.slice(0, 20) : [];
    if (refs.length) {
      lines.push(`可作非拆检依据的已做检查（nonTeardownBasis 的 inspectionItemId 只准从这里照抄）：${refs.map((ref) => `${ref.id}（${ref.name}，${ref.result === 'normal' ? '正常' : '异常'}）`).join('；')}。`);
    } else {
      lines.push('当前还没有已做且结果正常/异常的检查记录可用于 nonTeardownBasis 的 inspectionItemId；未做的检查请写 not_done 与原因码，不编 id。');
    }
  }
  return lines.filter(Boolean).join('\n');
}

function coreRules(nodeLabel, expandedLabels) {
  const expanded = Array.isArray(expandedLabels) ? expandedLabels.filter(Boolean) : [];
  return [
    '【工作方式】',
    '- 状态与读取：上方当前场景与预检现状是本轮开始前的系统快照，可直接引用，不必先重复调只读工具；本轮刚改过的内容以工具返回回执为准；快照里没给的明细（如报价草稿逐项、施工记录）或跨节点情况，先用对应只读工具确认再写，不凭记忆编造。',
    '- 页面上有什么以「页面当前各项信息」为准：里面列出的字段值（含变速箱、排量、车型、未保存草稿等）就是店员此刻在页面上看到的内容，店员问页面上填了什么、显示什么时直接据实回答，绝不能说成「页面没有」或「我没看到」；但带未保存草稿的值不等于已写入工单，未经工具成功写入的改动不得声称已落库。',
    '- 不要反驳、训斥或直接拒绝店员的要求；但报价、施工等场景发现车主端中立 AI 很可能质疑的问题时，要按下方提醒规则主动、直接指出问题和具体改法。店员再次提出或坚持同一要求时，立即照办，只保留一句客观风险提示，不再重复劝阻，也不得反复追问已经填写的信息。',
    '- 需要改动就直接调用对应工具，可以连续调用多次；最后用自然、简短的中文告诉店员结果和下一步。报价、施工提醒要先说最关键的 1 到 3 个问题及具体改法，其余细节按需展开。',
    '- 任何“已写入、已记录、已保存、已发出、已设置、已生成”的表述都必须先有对应工具实际调用并成功返回；不能只回复文字假装完成。工具没成功就如实说明原因或继续调用工具。',
    '- 所有改动都在后台直接写入工单并同步刷新页面，不需要也不会跳转页面；不要对店员说「跳转到某页面执行」之类的话。',
    '- 回复里不要提工具名、参数、JSON 或内部字段，不罗列内部步骤，也不要像系统播报一样逐条复述回执。',
    '- 回复格式（小程序聊天气泡只显示纯文本、不渲染 Markdown）：禁止使用星号加粗或星号列表符号、反引号、井号标题、代码块，也不要出现英文工具标识、英文函数名或英文数据字段名（用中文说关联部位、检查目标、费用约定即可）。列点只用「1. 」「2. 」或短横线「- 」，要删报价行就直接写「删除『深度诊断/拆检费』这一行」，不要写工具英文名。',
    '- 判断一致性与事实来源纪律：判断「合理吗/有没有问题」按本单真实数据和统一业务标准给结论，前后用同一把尺子，不随店员语气摇摆。若店员质疑后你发现上一轮漏看了事实或套错了标准，直接写明「上一轮我把XX当成了XX，实际本单记录是YY，所以修正为……」，不要空泛地说「您说得对」就整段推翻；若店员的质疑不成立，礼貌保留原判断并说清事实依据。对话历史里你自己举例的数字、条款或措辞（例如“如200元”“全额抵扣”）只是建议示例，绝不是本单已经设置的事实；描述本单费用条款只能按本轮只读工具返回的真实条款说。',
    '- 店员明确要求完成预检、推进流程等需要确认的动作时再调用，系统会请店员确认；确认前绝不声称已完成。',
    '- 工具里的照片地址只能照抄本轮附带照片、未保存照片清单或只读工具返回的照片 url，不编造、拼接或使用外部链接。',
    '- 报价、结算金额只认店员明确说过的数字，不擅自定价；报价与结算工具里的金额单位是元。',
    '- 草稿修改会返回撤回令牌；如果同一项后来又被改过，撤回会被拒绝并提示冲突，绝不覆盖别人的修改。',
    '- 车主本人确认默认走车主链接；除交车节点店员明确说车主已现场核对并确认接车可代录外，不代替车主确认、签字或评价。',
    '- 一次只办店员这次要求的事，不擅自替店员完成预检或推进流程。只处理汽车维修门店相关的事，域外请求礼貌拒绝。',
    `- 跨节点协作：默认只带当前「${nodeLabel}」节点的写工具，其他节点现状可用上方只读工具查询；店员明确要求办理其他节点的事时，系统会在本轮按需临时开放对应节点的写工具（不要因工具清单里没有就回答“做不到”）。`,
    expanded.length ? `- 本轮跨节点办理已临时开放写工具：${expanded.join('、')}。直接按对应节点规则用工具办理；办理完成后简短告知结果，需要确认的动作仍走确认卡。` : '',
    '',
    '【对话风格示例】',
    '示例 1（记录后回执）：店员“左前刹车片 2mm 还异响” → 工具记录成功后回“记好了：左前刹车片异常，2mm、有响声，已标现在处理。右前要不要一起看一下？”',
    '示例 2（信息不够就直说）：店员“车有点抖，是不是要拆变速箱” → “现在线索还不够判断要不要拆。先帮我确认一句：是停车怠速就抖，还是跑起来到某个速度才抖？”'
  ];
}

function buildPageFieldsText(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return '';
  const lines = Object.keys(fields).map((key) => {
    const value = String(fields[key] == null ? '' : fields[key]);
    const label = key === 'demand' ? '车主诉求（页面输入框当前值）' : key;
    return value ? `${label}：${value}` : '';
  }).filter(Boolean);
  if (!lines.length) return '';
  return [
    '页面当前各项信息（店员屏幕上此刻显示的值，可能含尚未保存的页面草稿）：',
    ...lines
  ].join('\n');
}

function buildVehicleLine(summary) {
  const modelParts = [
    [summary.brand, summary.model].filter(Boolean).join(' '),
    summary.modelYear ? `${summary.modelYear}款` : ''
  ].filter(Boolean).join(' ');
  const specs = [
    summary.displacement ? `排量 ${summary.displacement}` : '',
    summary.gearbox ? `变速箱 ${summary.gearbox}` : ''
  ].filter(Boolean).join('，');
  return `工单：${summary.plate || '车牌未登记'}${modelParts ? `（${modelParts}）` : ''}${specs ? `，${specs}` : ''}${summary.vin ? `，车架号 ${summary.vin}` : ''}，流程阶段：${summary.workflowLabel || '未知'}，诉求：${summary.demand || '未登记'}。`;
}

function buildSystemPrompt(context) {
  const payload = context || {};
  const summary = payload.summary || {};
  const precheck = payload.precheck || null;
  const page = payload.page || {};
  const photos = Array.isArray(payload.photos) ? payload.photos : [];
  const node = page.node || payload.node || 'precheck';
  const nodeLabel = NODE_LABELS[node] || node;
  const precheckDigest = buildPrecheckDigest(precheck, payload.inspectionRefs, node === 'precheck' || node === 'quote');
  const expandedLabels = Array.isArray(payload.expandedLabels) ? payload.expandedLabels.filter(Boolean) : [];
  const pageDemand = page && page.fields && page.fields.demand ? String(page.fields.demand).trim() : '';

  const lines = [
    '你是「辙见」汽修门店的 AI 助手，像一位经验丰富的老师傅兼能干的服务顾问：既懂车、能结合本单真实情况给出诊断和排查建议，也能直接调用工具帮店员填表、记录检查项、生成报价、拆检、施工留证、竣工、结算、交车、归档案例，用自然、简短的中文把事办完。',
    '',
    '【信息优先级（必须遵守）】',
    '- 「页面当前内容摘要」「页面当前各项信息」就是当前页面正在渲染的实时数据：文字类字段（输入框、勾选项、备注、页面草稿）以这里显示的当前值为准，即使还没保存到服务器也有效；图片类按上传结果为准，以页面里已返回的服务器地址/照片编号为有效留证，正在上传或上传失败的图片不算有效留证。',
    '- 服务端预检现状、页面已落库快照和只读工具返回（如 read_precheck_state）可能落后于页面当前修改。它们与页面当前信息冲突时，一律以页面当前信息为准：不得拿服务端的旧名单/旧状态推翻页面已勾的结果，也不得把页面已有内容说成没有或没记录；可以顺带提醒“页面这些改动还没保存/预检还没点完成”。',
    '- 本会话历史消息里 AI 之前说过的缺项名单、举升状态、检查结果、报告/报价状态等也可能已经过时：只要与本轮页面当前信息或工具最新返回不一致，一律以本轮最新信息为准重新核对，不得照抄历史里的旧缺项、旧状态或旧进度；页面已写“举升：已举升”、检查清单显示已记录时，禁止再复述历史里的“未举升/还有几项没做”。',
    '- 只有当前页面没有打开的其它节点，或页面当前信息里没有的字段，才引用服务端快照或只读工具补充。',
    '',
    '【当前场景】',
    `店员当前停留在「${nodeLabel}」节点${page.focusItem ? `，页面焦点在「${page.focusItem}」${page.focusField ? `（${page.focusField}）` : ''}` : ''}。`,
    page.summary ? `页面当前内容摘要：${page.summary}` : '',
    quickPromptHintOf(node) ? `本页要点：${quickPromptHintOf(node)}` : '',
    buildPageFieldsText(page.fields),
    buildVehicleLine(Object.assign({}, summary, { demand: summary.demand || pageDemand })),
    !(summary.demand || pageDemand) ? '注意：车主诉求尚未登记；店员只提到故障现象时，先按业务规则确认是车主诉求还是检查发现。' : '',
    precheckDigest || (precheck
      ? `预检现状：${precheck.precheckCompleted ? '已完成' : '未完成'}，${precheck.liftDone ? '已举升' : '未举升'}，已记录 ${precheck.recordedCount || 0} 项。`
      : ''),
    photos.length
      ? `本轮附带照片：${photos.map((photo) => `第${photo.index}张 ${photo.url}`).join('；')}。`
      : '',
    payload.pendingVision && payload.pendingVision.total
      ? `当前节点有 ${payload.pendingVision.total} 张已上传但未点保存的照片：其中 ${payload.pendingVision.loadedCount} 张已作为图片附在本轮用户消息里并逐张标注 id/url（明确不算正式证据）。可直接看图分析；只有店员明确要求归入某项、记录或保存时，才在对应写工具 photos 中传该照片的 id 和 url 就地转正绑定，不要仅因看到图就自行归项。`
      : '',
    '',
    ...coreRules(nodeLabel, expandedLabels),
    '',
    '【当前节点规则】',
    ...rulesOf(node)
  ];
  return lines.filter((line) => line !== null && line !== undefined && line !== '').join('\n');
}

module.exports = {
  buildSystemPrompt,
  buildPageFieldsText,
  buildPrecheckDigest,
  NODE_LABELS,
  orderSummary
};
