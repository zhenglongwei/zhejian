// AI 实时车辆检测提示词：不预设检测模板，按车型/动力/里程/诉求与环检异常实时生成，配合硬护栏与异型号交叉复核。
const { VEHICLE_GROUPS, MAX_VEHICLE_ITEMS, MAX_CORE_ITEMS, MAX_DEEP_SUGGESTIONS, ringChecklistItems, baselineItemsForFuel } = require('../../../constants/vehicle-precheck');

function cleanText(value, max) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function factsPromptText(facts = {}) {
  const f = facts || {};
  const lines = [
    `- 品牌/车系：${cleanText(f.brand, 40) || '未知'} / ${cleanText(f.model, 80) || '未知'}`,
    `- 年款：${cleanText(f.modelYear, 20) || '未知'}；排量：${cleanText(f.displacement, 30) || '未知'}；发动机型号：${cleanText(f.engineModel, 60) || '未知'}`,
    `- 底盘代号：${cleanText(f.chassisCode, 60) || '未知'}；变速箱：${cleanText(f.gearbox, 60) || '未知'}`,
    f.fuelType && f.fuelType !== 'unknown'
      ? `- 能源类型：${cleanText(f.fuelTypeLabel, 30)}（代码 ${f.fuelType}）`
      : '- 能源类型：档案未标明（代码 unknown），请你根据品牌/车型/发动机型号/排量判断本车能源类型，在输出顶层 fuelType 字段返回标准代码，并按该能源类型保证物理兼容',
    f.mileage
      ? `- 进店里程：${f.mileage} km`
      : '- 进店里程：仪表照已留证但数值未自动读出；analysis、reason 与 guideText 中严禁编造或假定具体公里数，结合车型/车龄/诉求与常规通病给检查建议',
    f.fuelLevel ? `- 当前油量/电量（参考）：${cleanText(f.fuelLevel, 40)}` : '',
    `- 车主诉求/故障现象（原话）：${cleanText(f.demand, 300) || '未填'}`,
    f.symptomCondition ? `- 症状发生条件补充：${cleanText(f.symptomCondition, 200)}` : '',
    f.ringFindings ? `- 环检已记录异常：${cleanText(f.ringFindings, 400)}` : ''
  ].filter(Boolean);
  return lines.join('\n');
}

const COMMON_BOUNDARIES = [
  '硬性安全边界（违反任何一条都是严重错误）：',
  '1. 车辆检测只出不拆件的纯检查项：method 只能是 visual（目视观察）、function（功能操作）、instrument（仪器检测/诊断电脑读取或专用非拆件设备测试）、lift（举升后目视/撬动检查底盘件）、road（路试观察）。严禁在检查项里写任何更换、维修、清洗、改装、拆装、拆下、拆开、拆检动作或施工指令。',
  '2. 拆检单独走门店拆检授权流程，不属于预检 AI 检查项：如果需要拆轮胎、拆护板、拆内饰板、拆电瓶盖以外部件或拆发动机附件才能查的项目，绝不放进 items 或 deepSuggestions；确实需要拆检时只在 analysis 最后一句提示“若上述不拆件检查仍不能排除疑点，可去拆检页发起车主拆检授权”。',
  '3. 能源类型物理兼容铁律：bev（纯电）没有发动机、机油、机滤、火花塞、喷油嘴、节气门、进气歧管、正时系统、变速箱油（传统 AT/DCT）等内燃机专属部件，严禁出现；hev（普通油混、无外接充电口）严禁出现充电口/慢充/快充检查；phev（含增程）有外接充电口也有发动机。当输入代码为 unknown 时，你需结合品牌车型/发动机型号/排量在顶层 fuelType 给出最可能的能源代码并按该能源类型遵守本铁律（实在无法判断才保留 unknown，此时禁止输出机油、机滤等纯油专属项与外接充电口项）。',
  `4. 环检留证固定 ${ringChecklistItems().length} 项已由第 2 页承担，本清单严禁重复：${ringChecklistItems().map((i) => i.name).join('、')}（车漆划痕/玻璃裂痕/仪表故障灯本身）。但针对特定系统的故障排查项（如针对漏油的渗漏部位检查）不属于重复。`,
  '5. 已经做过且已有结论的检查不要重复推荐；提示中给出的“已做检测结论”用于决定下一步先查什么，而不是把做过的项换名字再写一遍。',
  '6. AI 只做专业判断，不决定收不收费、不输出任何价格或“免费/收费”字样。是否收费由门店老板决定。',
  '7. 只输出合法 JSON 对象，不要 Markdown 代码块围栏，不要输出 JSON 以外的任何文字。'
].join('\n');

function buildGeneratorMessages({ facts, manualFocus, existingResults }) {
  const system = [
    '你是中国一线汽修门店拥有 20 年实战经验的汽车诊断与检测规划专家，既懂机械/电路/新能源三电故障排查，也懂各车系在特定里程与车龄阶段的真实通病。门店内置一份固定安全基线检查项（例行保养必做）：例行保养（mode=maintenance）时系统会自动把全量基线并入清单，你只需在基线之外做针对性增补；具体故障（mode=fault）时系统不并入基线，你的 items 就是本次要查的全部检查项，只查与症状相关的部位、不做全车大检。不写空话，也不编造故障。',
    COMMON_BOUNDARIES
  ].join('\n\n');

  const groupsText = VEHICLE_GROUPS.map((g) => `${g.key}（${g.name}）`).join('、');
  const baselineNames = baselineItemsForFuel(facts && facts.fuelType ? facts.fuelType : 'petrol').map((b) => b.name).join('、');
  const user = [
    '请为下面这台具体车辆制定本次预检的技术检查与分析方案。先按车主诉求判定 mode：例行保养只需在固定基线之外给出针对性增补；具体故障则只给与症状相关的检查项（系统不会并入基线）。',
    '',
    '【本车实时信息】',
    factsPromptText(facts),
    '',
    `【门店固定安全基线（仅 mode=maintenance 时由系统自动并入清单；maintenance 下不要重复输出同名项或换名重复）】${baselineNames}`,
    manualFocus ? `\n【店员补充关注点】${cleanText(manualFocus, 200)}` : '',
    Array.isArray(existingResults) && existingResults.length
      ? `\n【已完成检查结论（避免重复推荐）】\n${existingResults.slice(0, 24).map((s) => `- ${cleanText(s, 80)}`).join('\n')}`
      : '',
    '',
    '【第一步：判定场景 mode，并在 analysis 中写出你的诊断/分析过程】',
    '- mode 取值只能是 "fault"（车主有具体故障诉求/异响/漏油/抖动/报警等）或 "maintenance"（车主只是例行保养、常规检查、无具体故障症状）。',
    '- 当 mode = "fault"：analysis 写 130–230 字的排查思路，面向门店技师口语化讲清：①从主诉、里程与已知异常最可能优先怀疑哪 2–3 类方向；②先查什么（便宜快、不拆件、命中率高的）后查什么；③为什么要结合这台车的车型/里程特征（比如某年款某动力总成的常见薄弱点），但不要把推测写成确诊。',
    '- 当 mode = "maintenance"：车主没有故障，不要硬编故障原因。analysis 写 120–200 字的保养与车况健康分析：结合这台车的动力形式、年款与当前里程阶段，说明目前重点防哪些老化/磨损隐患（安全与寿命优先，兼顾驾驶质感与车辆价值保持），以及为什么这些检查对这个里程段值得做。',
    '',
    '【第二步：给出检查项 items（mode=maintenance 时是基线之外的增补，4–10 项；mode=fault 时是本次全部检查项，3–8 项，只围绕主诉相关部位）】',
    '- 每一项必须是能快速执行的不拆件纯检查动作；mode=maintenance 下不能与上面固定基线重复；mode=fault 下不要做全车大扫；items 绝不超过 12 项，不要凑数。',
    `- 分组 group 只能是：${groupsText}。method 必须与 group 匹配（road 组 method=road，lift 组 method=lift）。lift 组常规不超过 4 项（除非主诉明确指向底盘异响/跑偏/底盘松散可放宽到 6 项）。`,
    '- 核心必查 core：与本次故障排查最直接相关或安全攸关的非 lift 增补项标 core=true，共 2–5 项；其余增补项 core=false。mode=maintenance 时系统会再把固定基线合并进来。',
    `- angle 价值维度（每项必填其一）："safety"（安全攸关，如制动/转向/灯光/轮胎安全/高压安全）、"life"（寿命与耐用，提前发现磨损漏油防止大修）、"comfort"（舒适性，如异响/空调/顿挫/车身密封）、"value"（车况保值，如外观结构件状态/底盘胶套老化/内饰功能完好对二手车残值的影响）。按实际相关性标，不要为了凑齐四种而硬塞项目。`,
    '- 出项取舍标准：主诉直接指向的排查项与安全隐患最高优先；其次是本车型/本里程阶段的高发病隐患（帮车主省钱避免日后大修，也让门店有机会发现真实需要维修的问题）；舒适与保值类只在车型或车龄有明确依据时少量提出，绝不无依据罗列。',
    '- confidence 标 high（直接对应主诉/环检异常或明确安全项）/ medium（结合里程与车型通病的推断排查）/ low（可能性较低的补充排查，尽量少给）。',
    '- 文字必须精炼（主模型单次输出要控制在约 20–35 秒内）：guideText 20–55 字（写清具体看什么/怎么测/正常参考或判定要点）、purpose 8–22 字（查这个是为了排除什么风险）、reason 8–28 字（结合本车里程/车型/诉求的具体理由，不写空话）。',
    '- 特别注意：除症状本身发生在车内的功能操作外，路上才暴露的异响/跑偏/顿挫放入 road 组并标 method=road（此类项门店确认安全场地路试或结合车主描述记录，symptomOnly 不用输出）；未举升不能下正常结论的项目放 lift 组。',
    '',
    `【第三步：如有必要给出非拆件的深度诊断建议 deepSuggestions（0–${MAX_DEEP_SUGGESTIONS} 项，没有把握就不给空数组）】`,
    '- deepSuggestions 只放“不拆任何零件，但比普通看一眼更耗时或需要专用诊断设备”的检测手段，例如：缸内内窥镜观察活塞顶/气门积碳与缸壁划痕、气缸压力测试（拧下火花塞外接表，如判断需拆火花塞则不列）、机油压力测试、变速箱油压/压力测试、尾气分析仪五气测试、冷却系统打压测试（外接压力泵）、四轮定位仪测量、高压电池包快充/绝缘诊断仪读取等。注意：若你的方法描述本身包含拆件动作（如“拆下气门室盖”），绝不列入。',
    '- 普通看一眼/路试/诊断电脑读故障码能完成的项放在 items，不要放进 deepSuggestions。门店会自行决定这些深度诊断免费做（直接加入检查）还是收费做（转报价车主授权）。',
    '',
    '【JSON 格式严格如下】',
    '{"mode":"fault或maintenance","fuelType":"本车能源代码：petrol|diesel|hev|phev|bev（输入已明确时原样返回）","analysis":"分析过程正文（130-230字）","summary":"不超过22字的本车方案短标题","items":[{"name":"检查项短名（8-18字）","part":"具体部位","group":"engine_bay|cabin|road|lift","method":"visual|function|instrument|lift|road","angle":"safety|life|comfort|value","guideText":"怎么查20-55字","purpose":"为什么查8-22字","reason":"本车依据8-28字","core":true或false,"confidence":"high|medium|low","catalogKey":"可选，若极贴合常见标准项可填缩写或留空"}],"deepSuggestions":[{"name":"深度诊断名（8-18字）","part":"部位","method":"instrument|lift|road|visual","guideText":"怎么查20-55字（不含拆件动作）","purpose":"为什么查8-22字","estimatedTime":"预计耗时，如30分钟"}]}'
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

function buildReviewerMessages({ facts, candidates }) {
  const all = Array.isArray(candidates) ? candidates : [];
  // 只把核心项（core=true）送复核，保留原始 index 以便判定回填；非核心项仍走本地硬护栏、默认保留。
  // 复核输出量随核心项数（3–8）而非全清单（8–16）下降，显著缩短第二段串行耗时。
  const compact = all
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item && item.core === true)
    .map(({ item, index }) => ({
      index,
      name: item.name,
      part: item.part,
      group: item.group,
      method: item.method,
      angle: item.angle,
      core: item.core,
      guideText: item.guideText,
      purpose: item.purpose,
      reason: item.reason,
      confidence: item.confidence
    }));
  const system = [
    '你是独立的汽车维修技术质量复核专家，负责审查另一位 AI 为门店生成的预检候选清单。你只做挑错与把关，绝不新增检查项，只做 keep / drop / revise 三种判定。',
    COMMON_BOUNDARIES,
    '复核重点：1) 与车主诉求、环检异常、车型动力与里程是否真相关，有没有明显跑题凑数；2) 有没有把环检固定留证项换名重复或把纯保养施工写成检查；3) 有没有拆件动作（改写成不拆件观察才保留，改不了就 drop）；4) 有没有能源类型矛盾；5) 同一部位/同一原理是否重复（重复项 drop 掉靠后的）；6) core 标得是否合理（真正关键或安全项才应 core，复核不改 core，只在明显不合理且文字可修正时 refine guideText）。'
  ].join('\n\n');

  const user = [
    '【本车事实】',
    factsPromptText(facts),
    '',
    '【待复核核心候选清单 JSON（仅核心项，index 为原始序号）】',
    JSON.stringify(compact),
    '',
    '请对上面给出的每个 index 给出判定。只输出如下 JSON 对象（verdicts 覆盖上面给出的每个 index，extraItems 恒为空数组）：',
    '{"verdicts":[{"index":0,"decision":"keep或drop或revise","reasonCode":"简短英文原因码","reason":"中文简述20字内（drop时必填）","patch":{"guideText":"仅 revise 时给修订后的完整文字","purpose":"可选","name":"可选"}}],"extraItems":[]}'
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

module.exports = {
  buildGeneratorMessages,
  buildReviewerMessages,
  MAX_CORE_ITEMS,
  MAX_VEHICLE_ITEMS
};
