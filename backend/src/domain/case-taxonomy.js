'use strict';

// 通用知识只写稳定、保守的判断框架；个案事实必须来自工单。
// 没有对应知识条目的故障可以归档服务名，但不生成空问题页。
const QUESTION_LIBRARY = [
  {
    slug: 'brake-noise',
    title: '刹车有异响，可能是什么原因？',
    serviceNames: ['刹车片更换', '刹车盘更换', '制动系统检查'],
    keywords: ['刹车异响', '刹车有响声', '制动异响', '冷车刹车', '刹车咯噔', '刹车尖叫'],
    quickAnswer: '刹车异响不能只凭声音确定原因。刹车片磨损、刹车盘异常、异物、卡钳或底盘相关部件异常都可能产生响声，需要结合出现条件、刹车片与刹车盘状态以及路试检查判断。',
    generalGuidance: [
      { heading: '先确认异响出现的条件', body: '留意是冷车、低速、制动、转向还是经过颠簸路面时出现，以及是持续摩擦声、尖叫声还是金属敲击声。这些信息能帮助区分制动系统与底盘问题，但不能替代拆检。' },
      { heading: '检查制动系统的实际状态', body: '通常需要检查刹车片厚度、刹车盘磨损与沟槽、卡钳和分泵状态、是否有异物或渗漏，并结合路试确认声音与制动表现。' },
      { heading: '出现这些情况应尽快检修', body: '如果同时出现制动距离明显变长、踏板变软或过低、持续金属摩擦声、明显跑偏、制动抖动或故障警示，应停止勉强行驶并尽快联系维修机构；影响制动安全时应请求救援。' }
    ],
    whenToVisit: ['异响持续出现或越来越明显', '制动踏板手感、制动距离或方向稳定性发生变化', '刹车片或刹车盘已经接近维修界限', '无法判断声音来自制动系统还是底盘'],
    faqs: [
      {
        question: '刹车异响一定是刹车片磨损吗？',
        answer: '不一定。异响还可能与刹车盘、异物、卡钳、悬挂或轴承有关，需要结合声音条件和实际检查判断。'
      },
      {
        question: '刹车异响还能继续开吗？',
        answer: '如果只是偶发轻微声音且制动状态正常，也应尽快检查；若伴随踏板变软、制动距离变长、持续金属摩擦声、跑偏或警示灯，不应继续勉强行驶。'
      },
      {
        question: '检查刹车异响通常要看哪些部位？',
        answer: '一般先核对异响出现条件，再检查刹车片、刹车盘、卡钳、分泵和渗漏情况，必要时检查底盘并进行路试。具体项目由车型和故障表现决定。'
      }
    ]
  },
  {
    slug: 'brake-pad-replacement',
    title: '刹车片什么时候需要更换？',
    serviceNames: ['刹车片更换', '前刹车片更换', '后刹车片更换'],
    keywords: ['刹车片', '制动片', '刹车皮'],
    quickAnswer: '刹车片是否需要更换，应看实际摩擦材料厚度、磨损是否均匀、刹车盘状态和使用情况，不能只按固定里程判断。已接近维修界限、出现偏磨或伴随制动异常时，应及时检查并由维修人员给出处理建议。',
    generalGuidance: [
      { heading: '厚度是重要依据，但不是唯一依据', body: '不同车型和刹车片结构的维修界限不同。除了剩余厚度，还要看内外侧是否偏磨、是否有开裂或硬化，以及刹车盘是否同时存在沟槽、变形或磨损超限。' },
      { heading: '更换范围取决于同轴实际状态', body: '刹车片通常按同轴成套处理，但是否需要同时更换刹车盘、刹车油或进行其他维修，应依据实测结果，而不是把所有相关项目默认打包。' },
      { heading: '更换后的验证同样重要', body: '施工后应确认安装、复紧和制动状态，并按门店与配件的实际说明进行初期磨合。若出现踏板异常、持续异响或跑偏，应立即复查。' }
    ],
    whenToVisit: ['检查发现摩擦材料接近车型规定的维修界限', '内外侧磨损明显不均', '刹车盘出现深沟槽、抖动或异常磨损', '制动时出现异响、跑偏或踏板手感变化'],
    faqs: [
      {
        question: '刹车片多久换一次？',
        answer: '没有适用于所有车型的固定更换周期。市区拥堵、驾驶习惯、车辆负载和配件材质都会影响寿命，应以实际厚度和磨损状态为准。'
      },
      {
        question: '换刹车片必须同时换刹车盘吗？',
        answer: '不一定。刹车盘是否需要更换取决于厚度、磨损、沟槽、变形和试车表现；如果仍在可用范围，通常不需要仅因更换刹车片就一并更换。'
      },
      {
        question: '更换刹车片的费用主要包括什么？',
        answer: '通常包括刹车片配件费和工时费，是否涉及刹车盘、刹车油、检测或其他项目取决于车况。不同车型、配件品牌和施工范围会造成价格差异，应以门店确认的项目清单为准。'
      }
    ]
  },
  {
    slug: 'routine-oil-maintenance',
    title: '常规保养一定要换机油和机滤吗？',
    serviceNames: ['机油机滤保养', '常规保养', '小保养', '更换机油', '机油机滤更换'],
    keywords: ['常规保养', '小保养', '机油机滤', '更换机油', '保养周期'],
    quickAnswer: '常规保养的项目应结合车辆保养要求、上次保养记录、行驶里程和实际车况确定。机油和机滤是常见保养项目，但空滤、空调滤、制动液、轮胎和底盘检查是否需要同时处理，应依据检查结果，不应一概而论。',
    generalGuidance: [
      { heading: '先核对保养周期和车辆要求', body: '不同车型对机油规格、更换周期和检查项目的要求不同，时间与里程要结合使用条件判断。长期短途、拥堵或恶劣环境使用时，可按车辆要求重点检查油液和滤芯状态。' },
      { heading: '更换与检查要分开', body: '机油、机滤是否需要更换，与空气滤芯、空调滤芯、刹车油、轮胎等是否需要处理不是同一件事。检查后应把“本次更换”“继续观察”和“暂不处理”分别说明。' },
      { heading: '费用按实际项目计算', body: '小保养通常包含机油、机滤和相应工时，但机油规格、用量、车型和是否包含其他检查会影响价格。公开案例中的金额只代表该单已确认的项目。' }
    ],
    whenToVisit: ['已接近车辆要求的保养时间或里程', '机油灯报警、油液状态异常或发现渗漏', '滤芯明显脏污、异味或出风量下降', '准备长途出行，需要检查轮胎、油液和制动状态'],
    faqs: [
      {
        question: '机油和机滤必须一起换吗？',
        answer: '在常规更换机油时，机滤通常一并更换，具体以车型保养要求和维修方案为准。其他滤芯或油液不应默认捆绑更换。'
      },
      {
        question: '保养周期只看里程就可以吗？',
        answer: '还要考虑时间、车辆要求和实际使用条件。即使里程较少，机油也可能随时间和使用状态变化，应结合保养手册与检查结果。'
      },
      {
        question: '为什么同样叫小保养，价格会不同？',
        answer: '机油规格、用量、配件品牌、工时和是否包含检查项目都可能不同。比较价格时应先核对具体项目、规格和数量，而不是只看套餐名称。'
      }
    ]
  },
  {
    slug: 'steering-pull',
    title: '开车方向跑偏，可能是什么原因？',
    serviceNames: ['四轮定位', '下摆臂更换', '转向系统检查', '轮胎更换'],
    keywords: ['跑偏', '方向跑偏', '方向盘不正', '一直要修方向'],
    quickAnswer: '方向跑偏可能与轮胎气压或磨损、四轮定位、悬挂与转向部件、制动拖拽等有关。仅凭“松手跑偏”不能直接判定需要做四轮定位，应先检查轮胎、底盘和制动状态，再决定是否定位或更换部件。',
    generalGuidance: [
      { heading: '先区分道路与车辆因素', body: '路面倾斜、横风、轮胎气压不一致也可能让车辆偏离直线。应在安全、平整的道路上观察，并核对轮胎规格、气压和磨损情况。' },
      { heading: '检查底盘和转向部件', body: '下摆臂、球头、拉杆、轴承和悬挂间隙异常都可能影响定位与行驶稳定性。存在松旷或损坏时，通常应先修复部件，再考虑四轮定位。' },
      { heading: '定位不是所有跑偏的唯一答案', body: '如果跑偏来自制动拖拽、轮胎锥度或部件损坏，只做定位可能无法解决。施工后还应通过路试确认方向盘居中、行驶稳定且没有再次跑偏。' }
    ],
    whenToVisit: ['在平整路面上持续需要修正方向', '伴随轮胎偏磨、方向盘不正或底盘异响', '转向间隙变大、抖动或制动时跑偏', '撞击坑洼或路沿后出现方向变化'],
    faqs: [
      {
        question: '方向跑偏是不是做一次四轮定位就好？',
        answer: '不一定。应先排除轮胎、制动、悬挂和转向部件问题；如果存在松旷或损坏，单纯定位不能消除根因。'
      },
      {
        question: '四轮定位能解决轮胎偏磨吗？',
        answer: '定位异常可能导致偏磨，但已经磨损的轮胎不会因定位恢复。是否需要同时更换轮胎，要看剩余花纹、损伤和使用安全。'
      },
      {
        question: '跑偏检查为什么还要看刹车和底盘？',
        answer: '一侧制动拖拽、悬挂松旷或转向球头异常都可能让车辆跑偏。先排除这些问题，可以避免反复定位却没有解决根因。'
      }
    ]
  },
  {
    slug: 'headlight-dimness',
    title: '汽车大灯亮度不足，可能是什么原因？',
    serviceNames: ['大灯检查', '近光灯泡更换', '大灯灯泡更换', '车灯维修', '灯罩修复', '大灯翻新'],
    keywords: ['大灯亮度不足', '近光亮度不足', '车灯不亮', '大灯昏暗', '灯光昏暗', '灯罩发黄', '大灯发黄', '近光不亮', '远光不亮', '大灯进水'],
    quickAnswer: '大灯亮度不足不能只按灯泡老化处理。灯泡、供电与接地、反光碗、灯罩老化以及大灯密封进水都可能影响照明，应先确认是单侧还是双侧、近光还是远光异常，再检查灯泡、供电和灯罩状态，施工后复测远近光。',
    generalGuidance: [
      { heading: '先确认故障范围', body: '区分单侧或双侧、近光或远光、突然不亮还是逐渐变暗，并留意是否伴随闪烁、进水、起雾或灯罩发黄。这些信息有助于区分灯泡、电路与灯罩问题。' },
      { heading: '灯泡、供电和灯罩要分别判断', body: '灯泡损坏只是可能原因之一。插接件、线路、接地或控制异常也会造成不亮或闪烁；灯罩老化、发黄和反光状态异常则可能让灯光看起来更暗。不能在未检查前统一建议换灯泡或翻新灯罩。' },
      { heading: '维修后必须复测灯光', body: '更换灯泡或处理电路后，应确认远近光、转向灯等相关功能正常，并检查安装、密封和灯光照射状态。若灯罩已经明显老化或大灯内部进水，仅更换灯泡不一定能恢复照明效果。' }
    ],
    whenToVisit: ['夜间照明明显变差或远近光缺失', '灯光闪烁、单侧不亮或仪表出现灯光报警', '大灯持续进水、起雾或灯罩明显发黄开裂', '更换灯泡后仍反复不亮或亮度异常'],
    faqs: [
      {
        question: '大灯亮度不足一定是灯泡坏了吗？',
        answer: '不一定。除了灯泡老化或损坏，供电、接地、插接件、控制状态以及灯罩和反光碗老化都可能影响亮度。应先确认故障范围，再决定更换灯泡、检修电路或处理灯罩。'
      },
      {
        question: '灯罩发黄会影响灯光亮度吗？',
        answer: '灯罩老化、发黄或浑浊会降低透光效果，可能让灯光看起来更暗。是否适合翻新或更换，要看老化位置、是否开裂、密封是否良好以及内部反光状态；如果大灯持续进水，还需要同时处理密封问题。'
      },
      {
        question: '更换大灯灯泡需要同时检查线路吗？',
        answer: '建议结合故障现象检查。若灯泡反复损坏、灯光闪烁或更换后仍不亮，通常需要检查插接件、供电、接地和控制部分。施工后还应复测远近光，确认功能恢复。'
      },
      {
        question: '大灯维修的费用通常包括哪些项目？',
        answer: '通常包括检查诊断、灯泡或其他配件以及相应工时；是否涉及线路检修、灯罩修复、大灯总成或密封处理，取决于实际检查结果。不同车型和配件规格会造成价格差异，应以确认的项目清单为准。'
      }
    ]
  },
  {
    slug: 'air-conditioning-not-cooling',
    title: '汽车空调不制冷，通常要检查什么？',
    serviceNames: ['空调维修', '冷媒补充', '空调压缩机维修', '冷凝器更换'],
    keywords: ['空调不制冷', '空调不凉', '冷媒', '压缩机', '空调异响'],
    quickAnswer: '空调不制冷不一定是缺少冷媒，也可能与压缩机、冷凝器、散热、鼓风机、传感器或电路有关。应先检查制冷系统压力、温度、泄漏和电气状态，再决定补充冷媒、维修部件或其他处理。',
    generalGuidance: [
      { heading: '先确认出风和压缩机状态', body: '区分完全不出风、出风但不凉、间歇制冷或只有一侧温度异常，并观察压缩机是否吸合、散热风扇是否工作，有助于缩小检查范围。' },
      { heading: '缺少冷媒通常要找泄漏原因', body: '如果系统压力不足，不能只反复补充冷媒。应检查管路、接头、冷凝器和蒸发箱等是否存在泄漏，再按车型要求进行维修和加注。' },
      { heading: '电气与散热问题也会导致不凉', body: '压缩机控制、温度传感器、散热不良或空调滤芯堵塞都可能影响效果。具体维修应依据检测数据，而不是统一加注冷媒。' }
    ],
    whenToVisit: ['空调持续不制冷或间歇性失效', '伴随异响、焦味、漏水或故障警示', '制冷效果逐渐变差', '维修后仍反复出现冷媒不足'],
    faqs: [
      {
        question: '空调不制冷就是缺冷媒吗？',
        answer: '不一定。压缩机、散热、电路、传感器和泄漏都可能导致不制冷，应先检测压力、温度和工作状态。'
      },
      {
        question: '冷媒可以直接补充吗？',
        answer: '应先判断是否存在泄漏以及系统是否正常。反复缺少冷媒时，只补充而不处理泄漏，通常不能解决根本问题。'
      },
      {
        question: '为什么空调有时凉、有时不凉？',
        answer: '间歇制冷可能与压缩机控制、散热、压力保护、传感器或电路有关，需要结合出现条件和检测数据判断。'
      }
    ]
  }
];

const QUESTION_BY_SLUG = new Map(QUESTION_LIBRARY.map((item) => [item.slug, item]));

function textOf(value) {
  return value == null ? '' : String(value);
}

function classifyCaseInput(input) {
  const value = input || {};
  const projects = Array.isArray(value.projects) ? value.projects : [];
  const findings = Array.isArray(value.findings) ? value.findings : [];
  const serviceName = textOf(value.serviceName || (projects[0] && projects[0].name));
  const primaryFinding = findings[0];
  const symptomText = [
    value.symptom,
    primaryFinding && primaryFinding.name,
    primaryFinding && primaryFinding.bodyPart,
    primaryFinding && primaryFinding.note
  ].map(textOf).join(' ').toLowerCase();
  const allText = [
    value.title, value.symptom, value.solution, serviceName, value.vehicle,
    ...projects.map((item) => typeof item === 'string' ? item : item && item.name),
    ...findings.map((item) => typeof item === 'string' ? item : `${item && item.name || ''} ${item && item.note || ''}`)
  ].map(textOf).join(' ').toLowerCase();

  let best = { score: 0, question: null };
  for (const question of QUESTION_LIBRARY) {
    const keywordHit = (text) => question.keywords.some((keyword) => text.includes(keyword.toLowerCase()));
    const serviceHit = question.serviceNames.some((name) => serviceName.includes(name));
    let score = 0;
    if (keywordHit(symptomText)) score = 100;
    else if (serviceHit) score = 80;
    else if (keywordHit(allText)) score = 20;
    if (score > best.score) best = { score, question };
  }
  return best.question
    ? { slug: best.question.slug, title: best.question.title }
    : { slug: '', title: '' };
}

function questionForSlug(slug) {
  return QUESTION_BY_SLUG.get(String(slug || '')) || null;
}

function publicQuestion(question) {
  if (!question) return null;
  return {
    slug: question.slug,
    question: question.title,
    title: question.title,
    summary: question.quickAnswer,
    quickAnswer: question.quickAnswer,
    generalGuidance: question.generalGuidance,
    whenToVisit: question.whenToVisit,
    faq: question.faqs
  };
}

module.exports = {
  QUESTION_LIBRARY,
  classifyCaseInput,
  questionForSlug,
  publicQuestion
};
