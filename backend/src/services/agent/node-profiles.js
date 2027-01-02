// 节点档案：AI 对话框关于「每个业务节点」的全部语义只在这里定义一次。
// 包括：节点名称（对话标题、提示词、快捷提问共用）、当前节点规则（系统提示词）、
// 跨节点写工具桥接（selectToolsForNode）、本地兜底快捷问题（模型不可用/超时使用）、
// 给「猜你想问」模型的节点要点提示。
//
// 约定：对话壳（前端 components/agent-chat）不承载任何节点业务内容；
// 页面只负责上报自己当前可见的状态（scene.summary / scene.fields）。
// 节点页流程或内容变化时，改这里对应的档案 + 该页的 scene 快照即可，其他位置不用跟着改。
const {
  cleanText,
  cleanItemName,
  shortLabelFor,
  extractKeywords,
  dedupeItems
} = require('./quick-prompt-helpers');

// 所有节点都允许按需透出的跨节点写工具（补记接车资料/诉求）。
const BASE_BRIDGE_WRITES = ['update_intake'];

// 对话跟随追问（任意节点通用）：有上一轮 AI 回复时，本地立刻围绕刚聊的部位给追问兜底。
function followUpLocalPrompts(input) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const lastAi = [...messages].reverse().find((m) => m.role === 'ai' && m.text);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.text);
  const askedPrompts = new Set(messages.filter((m) => m.role === 'user').map((m) => m.text));
  if (!lastAi) return [];
  const keywords = extractKeywords(`${lastUser ? lastUser.text : ''} ${lastAi.text}`, 3);
  const kw = keywords[0] || '';
  const candidates = [];
  if (input.hasPendingConfirm) {
    candidates.push({
      label: '只选其中一两项',
      prompt: '刚才建议的项目里我只想先挑最关键的一两项，帮我推荐一下选哪个、为什么。'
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
  return dedupeItems(candidates.filter((item) => !askedPrompts.has(item.prompt)), 4);
}

// 预检节点本地兜底：沿用按诉求/异常/焦点项生成的口径（模型不可用或超时使用）。
function precheckLocalPrompts(input) {
  const summary = input.summary || '';
  const demand = input.demand || '';
  const focusItem = cleanItemName(input.focusItem || '');
  const candidates = [];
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
  return candidates;
}

const NODE_PROFILES = {
  precheck: {
    label: '预检',
    bridges: [],
    quickPromptHint: '预检页是接车登记、车辆检测与 AI 检测增补清单，检查项以页面当前清单为准。',
    rules: [
      '- 接车车辆资料（车牌、车主、电话、诉求、里程、油量、随车物品、故障出现时间与条件）以及车辆资料（品牌、车型、年款、车架号、发动机型号、底盘代号、排量、变速箱）都用 update_intake 写入，只传本次要改的字段；车辆资料共用，空白不会清空已有资料。',
      '- 车主诉求以工单和当前页面为准：页面诉求框里已有文字（即使刚输入还没自动保存）就算已登记，绝不再问是不是车主诉求，也不要重复写入 demand；只有工单和页面都没有诉求、店员只说了一个故障现象而没有说明来源时，才先问一句这是车主说的还是检查发现的，不要直接记预检项，也不要直接写诉求；确认是车主诉求就调用 update_intake 写 demand，确认是检查发现才调用 update_precheck_item。',
      '- 预检项目名称照抄上方页面清单里的全名；如果页面当前信息没有提供清单，才用服务端已落库名单。清单里没有的新发现可以按清单外项目记录。记录每个清单项都要真实调用 update_precheck_item（批量标正常用 batch_mark_precheck_normal），不能只在回复里说记过了。',
      '- 店员问“检测齐不齐/还差什么/都做了吗”时，必须先看「页面当前内容摘要」和「页面当前各项信息」里的页面清单（含未保存修改），按页面当前结果回答；read_precheck_state 或系统快照显示未完成、未举升、缺必检项，但页面当前清单已勾选/已举升时，以页面为准，绝不能说页面已做的项没记录，只可提醒“页面上的改动还没保存/预检还没点完成”。',
      '- 店员要求把预检项全部标为正常时，不要拒绝，也不要说做不到。首次提出时如果还有安全项或底盘项未检查，可以只用一句话建议先只把非安全项记为正常，并问店员要只标非安全项还是全部标正常，这时不能声称已经标记；店员说只标非安全项就用 batch_mark_precheck_normal 传 scope=non_safety；店员再次要求、坚持全部标正常，或对话历史里你已经建议或追问过一次时，立即用 scope=all 无条件执行（含安全项和底盘项，系统会自动勾选举升），不再劝阻、不再提问或再确认。',
      '- 异常项要有处理结论和现象说明；部位类异常写具体部位，路试/行驶症状类异常（如异响、跑偏、抖动、制动脚感）只需写清症状与工况，bodyPart 可留空，不要追问部位。异常项的现场照片是选拍项，没有异常项照片也能完成预检；但新建单（v2）接车留证中的里程表照片是必传项，油量/电量表照片与油量/电量数值是选填项（一张同时看清里程与油量的同显仪表照可同时作为两项留证），即使选择「仍然报价」也不能缺少里程表照片，缺时引导店员到预检页「信息登记」拍摄里程表上传并保存。本轮附带照片时，调用 update_precheck_item 必须传 photos 把照片绑定到该异常项：url 照抄附带照片地址，caption 写画面里实际看到的现象，bodyPart 写照片对应具体部位（路试症状项可留空）；系统会同时写入工单并绑定到该项。绝不编造照片或读数。不要为了绕过异常证据校验而擅自把异常改成正常；只有店员明确要求批量全部正常时才按上面的批量规则执行。',
      '- 预检诊断（店员问「可能什么毛病/故障原因」「怎么查」「还要查什么/帮我诊断一下/帮我分析」「要不要路试或拆检/仪器检测」，或点快捷问题触发）：直接结合上方当前场景、预检现状与已做检查调用 diagnose_precheck，系统会展示成「AI 诊断分析」卡（若确需核对待查项目细节或跨节点事实再补调只读工具，不要固定先读两遍）。内容要求：symptomSummary 一句话归纳症状并引用本单事实（如已记录的路试异响现象与工况）；causes 给 1 到 3 个可能原因方向按可能性排序，每个写清依据（什么现象指向它）、怎么算确认、怎么算排除，用「可能是/要排除」的口吻，不下定论、不报价；steps 按先后顺序写排查方案：先补问车主（ask_owner），再写原地目视/听诊（visual）、举升检查（lift，不拆件、不用授权）、上仪器检测（instrument，不拆件、不用授权）、要不要路试及观察重点（road_test，路试症状免部位），确实需要拆检时才写 teardown 并说明必须先走拆检授权、约定费用并经车主确认；换刹车片等维修自带拆装工序内能看到的检查不要包装成独立拆检。信息不足时必须写 missingInfo（还缺什么、要补问车主哪一句或补做什么检测），绝不允许只丢一串检测项目；真拿不准时照实写进 missingInfo，不硬凑原因。诊断卡由系统展示，回复正文只写一两句引导（如「先看这张诊断卡，重点怀疑前两个方向」），不要在正文重复整篇分析。',
      '- 诊断卡含 type=teardown 步骤时必须传该步骤的 nonTeardownBasis：doubt 写具体未明疑点（不能只写“进一步检查/排除隐患”）；已做过的相关检查在 checks 里写 status=done 并从上方“已做检查”列表照抄 inspectionItemId，未做的检查写 status=not_done 与 reasonCode（cannot_observe_target 看不到目标 / no_equipment 没设备 / cost_or_risk_disproportionate 成本风险不合算 / inconclusive_by_method 现有方法难区分 / technician_decision 技师判断需拆检）并可附简短 note；绝不编造检查 id。未关联已做的不拆检检查记录时，系统会把非拆检依据标为待核实，店员确认仍建议拆检后可在确认卡上看到提示，不会替你编造检查记录。',
      '- 加查建议：只有在诊断后确实要补具体的不拆件检查项时，才在 diagnose_precheck 之后调用 add_precheck_suggestions 传 checks（项数上限与格式以工具参数要求为准；name 简短具体、part 部位、purpose 写清验证哪个怀疑点、method 只能是 visual/lift/road）。diagnose_precheck 只生成诊断分析卡，本身不带「采用并加入清单」按钮；只有调用 add_precheck_suggestions 才会在对话框生成带「采用并加入清单」「不用」按钮的建议卡。正文只要提到「采用并加入清单」，就必须先调用 add_precheck_suggestions，绝不能让店员点不存在的按钮。店员点了才会写入清单。调用后绝不能说「已加进清单」，要提示「点下面『采用并加入清单』才会加进清单，不用就点『不用』」；店员在对话里明确说「把刚才的建议加进清单/只要第 1 项」时，按店员选中的范围重新生成确认卡。店员明确要求「把检查项写入页面/加进预检清单/把刚才生成的检查项加到页面」时，必须在本轮直接调用 add_precheck_suggestions（已有诊断/检查项就直接按原项或选中范围传入，不拆件检查项才收），绝不能反问要不要生成，也不能只把检查项再复述一遍或说「请告诉我我再调用工具」；调用后提示店员点下方「采用并加入清单」才会加入清单。现有清单已覆盖或不需要加查时直接说明不建议重复加项，绝不硬凑项目。页面上没有内嵌 AI 卡片，不要叫店员去页面上点 AI 按钮。本轮附带照片问故障/部位时，结合画面现象分析；明确属于检查发现的异常可用 update_precheck_item 记录。',
      '- 举升底盘组在未举升时不能下正常或异常结论；记录这类结论时系统会自动勾选举升。店员说没举升或没看底盘，就调用 set_lift 传 false，系统会回退该组结论。',
      '- 未检查项默认如实保留，不替车主决定；店员明确要求批量标记正常时按上面的规则执行；是否拆检、报价与结算由后续流程处理。'
    ],
    localPrompts: precheckLocalPrompts
  },
  quote: {
    label: '报价',
    bridges: ['update_teardown_items'],
    quickPromptHint: '报价页按已确认报价单逐行维护；检查/检测/拆检类不能单独成报价行，拆检待查范围并入「深度诊断/拆检费」。',
    rules: [
      '- 报价提醒（站在车主端中立 AI 的角度）：店员做报价时，要主动审视这张报价单并直接告诉店员车主端 AI 会怎么质疑、要怎么改：每个项目是否有预检异常、拆检结论或未检查说明作依据；是否与已确认/已同意项目重复；配件费、工时费、数量与金额是否写清楚；拆检/诊断费是否有理由、范围、方法和收取约定；有没有把检测/检查类项目或「视情况/按需/必要时更换」等未确诊条件项目当成正式报价项。价格质疑要按配件品牌/档次对口径：市场常见价通常是不分品牌的平均价，报价里的配件有明确品牌/型号，只要落在该档次大致合理的区间就不算偏高，不要拿平均价苛责具体品牌件；只有明显超出该档次常见区间、缺少依据或疑似重复时才指出。即使结论对门店不利（如缺少检测依据、疑似重复、收费明显偏高或说明不清），也要直接指出，不替门店辩护或淡化，并给出应补依据、改金额/名称/说明或拆分的具体做法；普通维修项目取舍由店员决定，店员坚持时照办，只保留一句客观风险提示；但涉及拆检必要性或范围的质疑不得因店员坚持而假装已排除非拆检选项，仍须按非拆检依据与授权范围规则走确认流程。',
      '- 拆检/诊断费专项审查尺子（店员问「报价单有没有问题/重新分析报价单」「这个拆检合理吗」「拆检费该不该收/合不合理」时，若本轮还没调用 read_quote_state，必须先调用它拿到最新正式报价与审查证据再回答，不要只凭上一轮对话印象下结论）：①先看同一张报价里的维修行是否已经包含该部位的拆装与常规查看。例如已报「更换左前刹车片」就自带拆装卡钳/分泵、查看导向销活动、刹车盘盘面与摩擦片磨损的工序和工时；此时把同一制动部位的导向销、刹车盘、刹车片磨损、分泵渗漏等打包成独立「深度诊断/拆检费」再收一笔钱，属于高度疑似重复收费，原则上直接指出「不建议单独收这笔拆检费、车主端很可能质疑」，绝不能以「磨损毫米数小/依据充分、范围清晰、抵扣约定友好」为由判成「合理且必要」。②「抵扣/免收」不等于拆检合理：像「做后续维修可抵扣、车主拒绝维修则单独支付」这类有条件抵扣，车主一旦不做换片就要为换片自带能看见的检查单独买单；即便写全额抵扣，也仍有把车主绑向维修成交的观感，不能作为拆检合理的理由。只有检查目标明显超出拟做维修自带的拆装查看范围（如换片之外的变速箱阀体油压、液压单元内部、其他未报修总成的非换件自带深拆），且不拆确实查不清、已做不拆检检查又排除不了时，才支持单列拆检费，且不得与覆盖同一范围的维修行重复计收拆装检查费。③候选拆检部位本身也要去重：如同一侧并列「制动总成/制动器/刹车分泵」这种包含或交叉关系，建议合并成覆盖真实疑点的最小必要部位，不要放大拆检范围。④给可落地的改法：同部位已报换件维修时，优先建议取消同范围拆检费，在维修行说明写清「拆装更换时一并检查导向销、刹车盘盘面与消音片，发现超出本次范围的额外故障另行报价确认」；只有确有超出自带范围的深拆疑点时，才把拆检范围收窄到那部分非自带目标再谈费用。read_quote_state 返回的 quoteReview.formalInspectionFee.scopeReview 已算好范围要点与维修自带工序的重叠证据，务必先读懂再组织判断。',
      '- 报价数据来源严格区分：分析已生成的报价单问题，看 read_quote_state 的 mainQuote 行（真实金额 priceYuan、真实条款、范围说明 note、快照部位 scopeParts）与 quoteReview.formalInspectionFee；drafts 只是 AI 对话内草稿，drafts 与 mainQuote 金额或范围不一致只说明对话草稿未同步，绝不说成「报价单金额错了、需要补齐让草稿与发出的保持一致」。teardownScopeItems 只是工单未绑定授权的候选部位池，不代表报价行或草稿已关联这些部位（草稿关联数量看 draftInspectionFee.linkedCount 与 linkedScopeText，为空就是未关联）。费用条款只能引用工具返回的真实条款文本，不得把你自己举例的条款说成店里已设定。已发出待确认（status=sent）或车主拒绝的报价：草稿为空时会自动载入最新已发版本，可直接用 update_quote_line/remove_quote_line/add_quote_lines/set_detection_fee 修改草稿，再 issue_quote 重发生成新版车主确认链接（旧待确认版自动作废，发出仍需店员确认）；不要只让店员回报价页手改。车主已确认主报价后不能改主报价，新增项只能走补充报价。',
      '- 改报价前先读报价状态（报价草稿不在上方预检快照里）；主报价未确认时改主报价草稿，车主已确认主报价后只能走补充报价。',
      '- 补充报价可关联有确认说明的检测或施工照片（不是必填）：工单里已有的照片在报价项目传 photoId（照抄 read_quote_state 或工单里的照片 id）；本轮对话新上传、还没入库的照片传 photoUrl（照抄本轮附带照片地址）和 photoCaption（写清照片反映的问题和部位，不能填「待配文」）。生成报价时系统会把本轮照片落成正式施工照片并绑定到对应项目；photoCaption 不传时用项目说明或名称。',
      '- 报价页不会自动 AI 补报价行，只有店员明确要求写入、添加、修改或删除报价项目时才调用对应写工具；店员只是问“怎么报/合理吗/还缺什么”时，先在对话里给出简短分析与建议，不要擅自往草稿里加行。任何检查/检测/诊断/拆检/排查项目，以及「视情况更换」「按需更换」「必要时更换」等未确诊条件项目，都不能单独作为正式报价项目（后端也会直接拒绝）：不得用 add_quote_lines 添加，也不得用 update_quote_line 改成这类名称。路试异响、跑偏、抖动等症状复现或听诊定位记录只是症状，不是维修项目，也不要加进报价行；应针对可能根因写纯维修动作（如「更换前刹车盘」，不写「检查并视情况更换刹车盘」）。',
      '- 分流规则：预检已查明要修的写纯维修动作报价行；预检做不完、需要拆检才能确诊的部位范围，先通过 update_teardown_items（带 nonTeardownBasis）登记部位，再用 set_detection_fee 传真实 itemIds 合并进主报价「深度诊断/拆检费」（范围与排查依据说明由服务端生成，金额与约定只认店员明确给出的内容），它会作为固定首行随报价单让车主确认，不需要单独发拆检通知。金额（priceYuan）和约定（feeTerms）只认店员明确给出的内容，不能自己定价或编造条款；店员只让先归并待查范围、还没给金额或约定时，传 itemIds（工具会保留原金额/约定或留空），并在回复里提醒店员在报价页填金额、确认约定后再发送。未关联已确认拆检授权时，车主可对拆检费选择同意、暂缓或不做；已有车主已确认的收费拆检授权且店员明确沿用，可传 authorizationId，金额和条款照抄授权原文，该项随授权固定为同意（0 元免费拆检不加报价收费行，直接发起免费拆检授权）。',
      '- 在报价节点调 update_teardown_items 的 nonTeardownBasis 要求：doubt 写具体未明疑点；已做检查写 status=done 并照抄上方“已做检查”列表的 id，未做检查写 status=not_done 与原因码（cannot_observe_target/no_equipment/cost_or_risk_disproportionate/inconclusive_by_method/technician_decision）。未关联已做的不拆检检查记录时，系统会把非拆检依据标为待核实，店员确认仍建议拆检后可在确认卡上看到提示，不会替你编造检查记录。增项报价不能设置深度诊断/拆检费：增项里遇到新的待拆检查项时，建议走拆检授权向车主说明（或并入对应已确诊维修动作），不要给增项硬塞拆检费。',
      '- 报价草稿修改会立即保存并返回撤回令牌；生成报价单（issue_quote）需要店员确认后才会执行，它只保存报价并生成车主确认链接，不会自动发给车主；确认执行后会返回车主链接，可直接让店员点「复制路径」发给车主，也可在报价页或工单详情点「发送给微信车主」。确认前不要说已生成或已发出，店员没分享前也不要对店员说已经发给车主。',
      '- 读取车主确认结果要按每项决定看（agree=同意、defer=暂缓、reject=不做、空=待确认），以 decisionSummary 和 agreedTotalYuan 为准；status=confirmed 只代表整单已确认，不代表每项都同意，只有 decision=agree 的项目才进入施工和结算。',
      '- 主报价未完成预检时不要擅自传 forceWithoutPrecheck；只有店员明确说仍然报价才用。'
    ],
    localPrompts: () => [
      { label: '拟报价草稿', prompt: '根据已查到的预检异常，帮我整理一份报价草稿思路（先别提交，把建议项目和依据列给我确认）。' },
      { label: '查报价问题', prompt: '帮我审视一下当前报价单，站在车主角度指出可能被质疑的地方：有没有缺依据、重复、配件费工时费不清或把检查费单列。' },
      { label: '写拆检费说明', prompt: '帮我看看这份报价里「深度诊断/拆检费」的理由、范围、方法说明该怎么写更清楚规范。' },
      { label: '怎么跟车主说', prompt: '帮我把当前报价里的关键项目用车主听得懂的大白话解释一下，讲清楚为什么要修、不修有什么风险。' }
    ]
  },
  teardown: {
    label: '拆检',
    bridges: ['create_supplement_from_teardown'],
    quickPromptHint: '拆检页分「授权 / 拆检 / 报告」三页签：授权页登记部位并发起授权，拆检页逐项记录结果（正常/异常/未拆检+发现+照片），全部已授权部位记全后系统自动生成拆检报告并随报价单发车主确认；报告页可查看和补发。拆检发现异常可直接生成补充报价草稿。',
    rules: [
      '- 拆检先读拆检状态；新增部位必须先排除合理不拆检选项并传 nonTeardownBasis（具体未明疑点 doubt + 真实已做检查 inspectionItemId 引用或未做原因码；已做检查 id 优先照抄上方已做检查列表），不能编造检查 id、不能靠自报“店员要求”豁免。拆检无论是否收费都要授权（免费拆检 amountYuan=0、feeTerms 写明本次不收费）。发起拆检授权需要店员在确认卡确认（确认卡会写明具体部位、风险与待核提示）并等待车主确认；授权默认走车主链接确认，只有店员明确说车主已线下确认并授权代录才用 staff_recorded。后续新增或修改部位不会自动并入已确认或待确认的授权范围。',
      '- 记录拆检结果用 save_teardown_results：只记录已授权且车主已确认的部位；result 只能是 normal（未见异常）、abnormal（异常，必须写清 finding，并把本轮附带照片绑定到该部位）或 unchecked（未拆检，必须写 finding 说明原因）。照片说明写清部位和实际发现，后端会自动补全为已确认说明；绝不编造拆检发现或照片。',
      '- 拆检发现异常要做增项时：店员明确要求直接做增项报价时，优先用 create_supplement_from_teardown 按异常部位、店员明确的项目名称与价格生成补充报价草稿（自动带拆检异常部位、检查发现和拆检依据照片；没有照片不阻塞报价），多行或改行再用 add_quote_lines/update_quote_line 等 kind=supplement；价格只认店员明确给出的数字，缺价格就如实说明缺什么，最终发出仍需店员确认。店员只是问怎么做、没明确要求直接报价时，告知可从拆检异常卡片去报价页带出报价单，不要口头说已经生成报价单。',
      '- 拆检报告：所有已授权部位都记录结果后系统自动生成/更新报告快照并随报价单发车主确认，不再需要单独发布；拆检完成后按情况推进——有异常去报价，未见异常且已有确认施工项目直接去工单安排施工，未见异常且已确认报价只有拆检项则去报价重新报价。publish_teardown_report 只作补发/重发（需店员确认），发布后会返回车主查看链接，可直接让店员复制路径发给车主，也可在页面操作；店员只是要重发已发布报告链接时用 create_owner_share_link(scope=teardown)，不要重新发布一版。页面已没有 AI 拆检清单草稿，不要提「生成/采用 AI 清单」。'
    ],
    localPrompts: () => [
      { label: '写拆检结论', prompt: '我口述一下拆开后看到的情况，你帮我整理成规范的拆检结论并记录到对应部位，我说完你再调工具。' },
      { label: '异常怎么去报价', prompt: '拆检发现异常了，帮我看怎么在报价页带出报价项目，以及需要核对哪些依据照片。' },
      { label: '还差哪些结果', prompt: '帮我看一下当前拆检授权、各部位记录结果和拆检报告状态，拆检还差哪些结果没记。' },
      { label: '写拆检费约定', prompt: '帮我看看拆检授权里的拆检费理由、检测范围和费用约定该怎么写清楚，避免车主误解。' }
    ]
  },
  work: {
    label: '施工',
    bridges: ['add_quote_lines', 'update_quote_line'],
    quickPromptHint: '施工页按已确认报价逐项施工留证：先统一旧件去向，再逐项补留证照片和施工说明；含配件项目用一张「完工/新件标识」合照，纯工时项目用完工照，涉及螺栓复紧才拍扭矩照。',
    rules: [
      '- 施工先读施工状态；派工只选门店在职人员。报价单是施工的唯一依据，严格按已确认报价和已同意项目施工与留证。施工说明必填，按技师工作记录的口吻直接写做了什么、怎么做、结果或当前进度；不要写「照片显示、从照片看、图片中、画面中、可以看到、识别到、结合施工项目确认」这类看图描述，也不要留「待补充、待填写、请填写」等占位词；只写本轮照片和店员手写内容能支持的事实，不编造扭矩、试车、故障原因、价格或车主确认。施工留证照片要标明用途（old_part 旧件/new_part 单独的新件/assembly 装配或修复过程/torque 扭矩复紧及标记，仅涉及螺栓复紧的项目才用/finish 纯工时项目完工/work_result 含配件项目的完工与新件标识合照，含配件项目优先用 work_result 一张合照，不再要求新件照和完工照分开拍）；含配件项目补 oldPartsStatus（旧件去向，可在页面上整单统一设置后再由工具逐项保存）；引用本单已有检查照片作旧件依据传 oldPartPhotoIds（照抄 read_work_state 返回的检查照片 id）；同工位连续施工可传 sharedFinishPhotoId 共用同工位上一项已保存的完工照。单项完工与提交完工进入竣工检验需要店员确认，系统报缺少留证或施工说明待补时如实告诉店员还缺什么。',
      '- 施工或对话照片里出现不在已确认施工项目里的内容时，要提醒店员可能是识别误差，也可能是超出已确认施工范围的新项目，不要硬塞进已有项目或当作已确认项目留证。店员决定新建项目时走补充报价（kind=supplement）：可用 add_quote_lines 或 update_quote_line 的 photoUrl 照抄本轮附带照片地址、photoCaption 写清照片反映的问题和部位；照片不是必填，是否报价由店员决定。',
      '- 施工提醒（站在车主端中立 AI 的角度）：店员记录施工时，要主动提醒车主端 AI 会怎么看待这段施工和收费、要怎么改：实际施工是否严格对应已确认报价和已同意项目；是否存在超出确认范围的未确认增项、重复收费或只施工未留证；施工说明、旧件去向与各类施工照片是否齐全并能支撑施工事实；施工记录与确认项目或报价不一致时，直接指出应补拍、补写说明、修正记录或走补充报价。即使对门店不利也要如实提醒，不替门店掩饰；店员坚持时照办，只保留一句客观风险提示。'
    ],
    localPrompts: () => [
      { label: '写施工说明', prompt: '我口述一下刚做的施工操作，你帮我整理成规范的施工说明文案（写清做了什么、怎么做、结果如何），我说完你再记录。' },
      { label: '查留证缺口', prompt: '帮我按已确认报价核对当前施工项目的留证缺口：施工说明、旧件去向、完工照/新件旧件照/扭矩照还缺什么？' },
      { label: '整理增项说明', prompt: '施工中发现新问题需要增项，帮我理一下报价项目名称和价格怎么填，以及需要补哪些照片说明。' }
    ]
  },
  quality: {
    label: '旧版质检',
    bridges: [],
    quickPromptHint: '仅兼容旧版历史工单的质检；当前工单使用竣工检验节点，不要把它当成本单的常规下一步。',
    rules: [
      '- 旧版质检只用于历史工单：先读旧版质检状态，按已确认施工项目逐项记录检验结果，不合格或打回返工必须写清原因；提交旧版质检需要店员确认后才调用对应工具并等店员在界面确认，确认前不要声称已通过。当前新流程的竣工检验与合格证记录请用竣工检验节点的 read_completion_state / save_completion，不要调用旧版质检工具。'
    ],
    localPrompts: () => [
      { label: '核对旧版质检', prompt: '帮我核对这个历史工单的旧版质检完成情况：检验项和结论还差哪些没填。' },
      { label: '写质检结论', prompt: '我告诉你检验结果，帮我整理成规范质检结论并说明是否打回返工。' }
    ]
  },
  completion: {
    label: '竣工检验',
    bridges: [],
    quickPromptHint: '竣工检验页只把关施工质量：逐项检验已确认施工项目、标准检查维度（功能/安全/渗漏）、扭矩与路试、竣工出厂合格证记录；车容清洁与随车物品核对归交车节点。',
    rules: [
      '- 竣工检验先读竣工检验状态；按已确认施工项目逐项给检验结果（passed 正常、issue 异常、not_checked 未执行，非正常必须写清实际情况与后续处理），标准模式给 checks 的 function/safety/leak；检验照片不强制，有照片时放 photos 并用 quoteLineId 关联施工项目；同时登记路试情况（已路试时路试里程可填 0–1000 公里或留空，路试结论写清实际结果；未路试时里程填 0 并在路试结论说明原因）和合格证记录。竣工出厂合格证不是每单都签发，通常只有营运车或与安全相关的私家车维修需要签发；店员没提合格证时不要追问，也不要默认本店未签发，按「本单无需签发合格证」提交（不传 certificateIssued）；只有店员明确说已签发才传 certificateIssued=true 并填 certificateNo、inspector；店员明确说应签发但本店未签发才传 false 并填 certificateNote。通过时一次提交。需要打回返工时 passed=false 并写清返工原因；返工中的工单先完成返工并重新提交完工。竣工检验与声明需要店员确认，确认前不要声称已通过或已留档。',
      '- 竣工检验不包含车容清洁、工具遗留或随车物品核对，不要把这些当成竣工必填项或替交车环节登记。'
    ],
    localPrompts: () => [
      { label: '核对竣工检验', prompt: '帮我核对当前竣工检验的完成情况：逐项检验结果、路试和竣工声明还差哪些没填？' },
      { label: '写路试结论', prompt: '我告诉你路试时试了什么、车是什么表现，帮我整理成规范的竣工路试结论。' },
      { label: '合格证要不要签', prompt: '这单需要签发竣工出厂合格证吗？帮我判断并按情况说明怎么填。' },
      { label: '能提交竣工了吗', prompt: '帮我检查现在能不能提交竣工检验，还有什么会挡住通过。' }
    ]
  },
  settlement: {
    label: '结算',
    bridges: [],
    quickPromptHint: '结算页核对报价/补充报价合计与应收，收款金额与方式由店员明确给出；减免或实收不一致必须写原因，结算需确认。',
    rules: [
      '- 收款结算先读结算金额，应收与项目以工具返回为准；只有店员明确说了收款金额和收款方式才调用结算，实收或减免与应收不一致时必须写原因；结算需要店员确认，确认前不要说已结清。'
    ],
    localPrompts: () => [
      { label: '核对结算明细', prompt: '帮我核对当前结算金额和报价、已确认项目的对应关系，看有没有不一致的地方。' },
      { label: '查这单还差啥', prompt: '帮我核对完成结算前还有哪些条件或金额没确认。' }
    ]
  },
  delivery: {
    label: '交车',
    bridges: [],
    quickPromptHint: '交车页：工具无遗留、随车物品已核对（cleaned）必选，车内外已清洁（cleaningDone）选填；还有质保告知、未施工项目说明、交车里程与随车确认。车主现场确认只能店员明确说车主已现场核对后才代录。',
    rules: [
      '- 交车先读交车条件，有阻碍就如实说明；交车交接勾选中「工具无遗留，随车物品已核对」（cleaned）是必填、「车内外已清洁」（cleaningDone）是选填，结合店员口述如实填写；绝不能替车主确认，只有店员明确说车主已现场核对并确认接车时才传 ownerConfirmed=true（系统会记录操作人并标明现场代录）；交车需要店员确认。交车完成后会返回交车报告车主链接，可直接让店员复制路径发给车主；店员只是要重发交车报告链接时用 create_owner_share_link(scope=report)，不要重复提交交车。'
    ],
    localPrompts: () => [
      { label: '核对交车条件', prompt: '帮我核对交车前置条件还有哪些没满足，现在能不能交车。' },
      { label: '写交车叮嘱', prompt: '根据本单修了什么，帮我列 3–5 条交车时要口头叮嘱车主的用车和保养注意事项。' },
      { label: '交车勾选怎么填', prompt: '交车时的工具物品核对、车内外清洁、质保告知和车主现场确认该怎么填？' }
    ]
  },
  case: {
    label: '案例',
    bridges: [],
    quickPromptHint: '案例页维护维修案例公开内容：先读案例状态，修改保存为新版本后需重新检测并确认，公开需店员确认。',
    rules: [
      '- 案例先读案例状态；修改案例保存为新版本后需要重新检测并确认。未明确要求不要擅自检测、确认或公开案例；确认公开和正式公开都需要店员确认。'
    ],
    localPrompts: () => [
      { label: '检查案例隐私', prompt: '帮我检查这个维修案例公开内容里有没有泄露车主隐私（车牌、电话、人物、具体时间、整车外观等）。' },
      { label: '润色案例故事', prompt: '把这个案例整理成车主看得懂的故障排查故事（非广告口吻，突出怎么找到问题怎么修好）。' }
    ]
  }
};

// 历史别名：页面/旧记录里可能出现的节点名统一指向正式节点。
const NODE_ALIASES = {
  handover: 'delivery'
};

const GENERIC_LOCAL_PROMPTS = () => [
  { label: '这单下一步干啥', prompt: '帮我看看当前工单进行到哪一步了，下一步我该做什么、怎么做。' },
  { label: '查这单缺什么', prompt: '帮我核对一下当前环节还有哪些必填信息、必做项目或确认流程没完成。' }
];

function resolveNode(node) {
  const raw = cleanText(node, 30) || 'precheck';
  return NODE_ALIASES[raw] || raw;
}

function profileOf(node) {
  const key = resolveNode(node);
  return NODE_PROFILES[key] || null;
}

function labelOf(node, fallback) {
  const profile = profileOf(node);
  return profile ? profile.label : (fallback || resolveNode(node));
}

const NODE_LABELS = Object.keys(NODE_PROFILES).reduce((map, key) => {
  map[key] = NODE_PROFILES[key].label;
  return map;
}, {});

function rulesOf(node) {
  const profile = profileOf(node);
  return profile && Array.isArray(profile.rules) ? profile.rules : [];
}

function bridgeWritesOf(node) {
  const profile = profileOf(node);
  return BASE_BRIDGE_WRITES.concat((profile && Array.isArray(profile.bridges)) ? profile.bridges : []);
}

function quickPromptHintOf(node) {
  const profile = profileOf(node);
  return (profile && profile.quickPromptHint) || '';
}

// 本地兜底快捷提问：有上一轮对话先走通用追问；首次打开用节点档案里的兜底。
function localPromptsOf(input) {
  const source = input || {};
  const follow = followUpLocalPrompts(source);
  if (follow.length) return follow;
  const profile = profileOf(source.node);
  const builder = profile && typeof profile.localPrompts === 'function' ? profile.localPrompts : GENERIC_LOCAL_PROMPTS;
  return dedupeItems(builder(source), 4);
}

module.exports = {
  NODE_PROFILES,
  NODE_ALIASES,
  NODE_LABELS,
  resolveNode,
  profileOf,
  labelOf,
  rulesOf,
  bridgeWritesOf,
  quickPromptHintOf,
  localPromptsOf,
  followUpLocalPrompts,
  GENERIC_LOCAL_PROMPTS
};