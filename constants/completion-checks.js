// 竣工核验按本单已同意的施工项目生成，避免所有工单重复填写同一套内容。
// 只提供检查方法，不自动判定合格；结果必须由店员逐项确认。
const PROJECT_CHECK_RULES = [
  {
    key: 'brake',
    test: /制动|刹车|刹车片|制动盘|制动液|ABS|驻车/,
    label: '制动功能与紧固',
    hint: '检查制动响应、异响、渗漏及相关紧固件；需要路试时如实记录。',
    roadTest: true,
    qualityDimensions: ['function', 'safety', 'leak']
  },
  {
    key: 'steering',
    test: /转向|方向机|拉杆|球头|四轮定位|跑偏/,
    label: '转向与定位复核',
    hint: '检查转向自由行程、拉杆球头、紧固和跑偏情况；需要路试时如实记录。',
    roadTest: true,
    qualityDimensions: ['function', 'safety']
  },
  {
    key: 'suspension',
    test: /悬挂|减震|减振|摆臂|衬套|底盘|后桥|前桥|半轴|传动轴/,
    label: '底盘装配与异响复核',
    hint: '检查安装位置、紧固件、胶套和渗漏；需要路试时如实记录。',
    roadTest: true,
    qualityDimensions: ['function', 'safety', 'leak']
  },
  {
    key: 'drivetrain',
    test: /变速箱|离合器|离合|发动机|正时|皮带|水泵|节温器|怠速|抖动/,
    label: '运转、装配与渗漏复核',
    hint: '检查启动与运转状态、管路连接、油液渗漏和异响；需要路试时如实记录。',
    roadTest: true,
    qualityDimensions: ['function', 'safety', 'leak']
  },
  {
    key: 'oil',
    test: /机油|机滤|保养|空滤|空调滤|燃油滤|防冻液|冷却液|玻璃水|油液/,
    label: '油液液位与渗漏复查',
    hint: '核对油液规格、液位、滤清器安装及周边渗漏。',
    roadTest: false,
    qualityDimensions: ['leak']
  },
  {
    key: 'electrical',
    test: /灯|电瓶|蓄电池|电路|线束|保险|传感器|电脑|车机|屏幕|空调|风机|喇叭|窗|锁/,
    label: '电气功能复测',
    hint: '逐项操作相关功能，确认报警消失、插接牢固且无新增异常。',
    roadTest: false,
    qualityDimensions: ['function']
  },
  {
    key: 'tire',
    test: /轮胎|轮毂|动平衡|补胎|充气|气门嘴/,
    label: '轮胎与车轮紧固复查',
    hint: '检查胎压、气门嘴、轮胎装配及车轮螺栓紧固情况。',
    roadTest: false,
    qualityDimensions: ['function', 'safety']
  },
  {
    key: 'body',
    test: /钣金|喷漆|漆面|玻璃|后视镜|内饰|座椅|车门|机盖|后备箱|雨刮/,
    label: '外观、装配与清洁复查',
    hint: '核对维修面、间隙、外观和相关部件功能，确认工具与旧件已清理。',
    roadTest: false,
    qualityDimensions: ['function']
  }
];

const DEFAULT_PROJECT_CHECK = {
  key: 'general',
  label: '完工功能与装配复查',
  hint: '按施工说明核对项目已完成、安装牢固、功能正常，且无新增异常。',
  roadTest: false,
  qualityDimensions: ['function']
};

function projectCheckRule(name) {
  const value = String(name || '');
  return PROJECT_CHECK_RULES.find((rule) => rule.test.test(value)) || DEFAULT_PROJECT_CHECK;
}

function generatedWorkNote(line) {
  return `已按确认项目完成：${line && line.name || '施工项目'}`.slice(0, 1000);
}

function workNeedsActionBasis(line) {
  const name = String(line && line.name || '');
  const supplyType = line && (line.supplyType || (line.partInfo && line.partInfo.supplyType));
  return supplyType === 'parts' || /更换|替换|重装|翻新|修复/.test(name);
}

// 留证门槛：含配件的项目必须留完工照；纯工时项目可免，但涉及安全部位的项目仍需完工照。
function workRequiresFinishPhoto(line) {
  const supplyType = line && (line.supplyType || (line.partInfo && line.partInfo.supplyType));
  if (supplyType === 'parts') return true;
  return (projectCheckRule(line && line.name).qualityDimensions || []).includes('safety');
}

function buildProjectCheckDefinitions(lines) {
  const seen = new Set();
  return (Array.isArray(lines) ? lines : []).filter((line) => {
    if (!line || !line.id || seen.has(line.id)) return false;
    if ((line.kind || 'repair') !== 'repair') return false;
    if (line.decision && line.decision !== 'agree') return false;
    seen.add(line.id);
    return true;
  }).map((line) => {
    const rule = projectCheckRule(line.name);
    return {
      quoteLineId: line.id,
      name: String(line.name || '施工项目'),
      methodKey: rule.key,
      methodLabel: rule.label,
      hint: rule.hint,
      roadTest: !!rule.roadTest,
      qualityDimensions: rule.qualityDimensions || ['function']
    };
  });
}

function qualityDimensionsForProjects(projects) {
  const dimensions = new Set(['function']);
  (projects || []).forEach((project) => {
    (project.qualityDimensions || ['function']).forEach((key) => dimensions.add(key));
  });
  return {
    function: true,
    safety: dimensions.has('safety'),
    leak: dimensions.has('leak')
  };
}

// 同一核验方法的项目合并为一行：组内项目的核验方法、提示与维度完全一致，合并不会丢信息。
// 合并只是默认展示与默认提交方式；店员仍可逐项改（展开后按项目单独记录）。
function groupProjectCheckDefinitions(projects) {
  const groups = [];
  const byKey = new Map();
  (Array.isArray(projects) ? projects : []).forEach((project) => {
    if (!project || !project.quoteLineId) return;
    const key = project.methodKey || DEFAULT_PROJECT_CHECK.key;
    let group = byKey.get(key);
    if (!group) {
      group = {
        methodKey: key,
        methodLabel: project.methodLabel || DEFAULT_PROJECT_CHECK.label,
        hint: project.hint || '',
        roadTest: !!project.roadTest,
        qualityDimensions: (project.qualityDimensions || ['function']).slice(),
        projects: []
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.projects.push({ quoteLineId: project.quoteLineId, name: project.name });
  });
  return groups.map((group) => Object.assign({}, group, {
    quoteLineIds: group.projects.map((project) => project.quoteLineId),
    projectNames: group.projects.map((project) => project.name).join('、')
  }));
}

module.exports = {
  PROJECT_CHECK_RULES,
  DEFAULT_PROJECT_CHECK,
  projectCheckRule,
  generatedWorkNote,
  workNeedsActionBasis,
  workRequiresFinishPhoto,
  buildProjectCheckDefinitions,
  groupProjectCheckDefinitions,
  qualityDimensionsForProjects
};
