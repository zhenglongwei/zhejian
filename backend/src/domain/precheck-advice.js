const crypto = require('crypto');
const { HANDLING_META } = require('../../../constants/precheck-report');
const { matchStandard, isStandardLevel } = require('../../../constants/detection-standards');

function adviceFacts(item) {
  return JSON.stringify([
    String(item.name || '').trim(),
    String(item.bodyPart || '').trim(),
    String(item.note || '').trim(),
    String(item.handling || '').trim()
  ]);
}

function adviceHashOf(item) {
  return crypto.createHash('sha256').update(adviceFacts(item)).digest('hex');
}

const TOPIC_RULES = [
  {
    keys: ['brake_thickness', 'road_brake', 'fluid_brake', 'light_brake'],
    reason: '制动系统关系到减速和停车安全，不能只按普通老化项处理。',
    now: '建议本次先检查并确认维修方案，处理后按需要复检制动效果。',
    suggest: '建议尽快安排一次针对性复查，并结合实测厚度、含水量或制动表现决定处理时间。',
    observe: '本次记录暂不要求立即施工；请留意制动踏板手感、异响和制动距离，出现变化及时复查。'
  },
  {
    keys: ['tire_pressure', 'tire_tread', 'tire_spare', 'tire_inner', 'road_pull', 'road_shake'],
    reason: '轮胎和行驶状态会影响抓地、制动与高速稳定性。',
    now: '建议本次确认是否需要修补、更换或做底盘定位，避免继续行驶扩大损坏。',
    suggest: '可结合磨损数值、使用里程和跑高速的频率安排处理；下次保养应复查变化。',
    observe: '可先观察使用，注意胎压、跑偏、抖动和偏磨是否加重，下次保养再复查。'
  },
  {
    keys: ['suspension', 'drive_boot', 'road_noise', 'leak_shock'],
    reason: '底盘松旷、胶套破损或减震渗油可能影响操控，并可能连带损坏相邻部件。',
    now: '建议本次进一步确认松旷或渗漏程度，再决定维修范围；维修后按需要做定位或路试。',
    suggest: '可先记录现状并安排复查，若异响、跑偏或渗油加重，应提前处理。',
    observe: '目前可先观察，暂时无需仅凭本次记录安排拆换；下次举升检查时对比变化。'
  },
  {
    keys: ['fluid_oil', 'fluid_coolant', 'fluid_steering', 'leak_engine', 'leak_gearbox', 'oil_pan', 'exhaust'],
    reason: '油液不足或渗漏继续发展，可能影响润滑、冷却或正常行驶。',
    now: '建议本次先确认油液量和渗漏来源，及时补足或维修，避免缺油、高温后扩大损失。',
    suggest: '可先观察液位和地面油迹，并在近期复查渗漏速度；若液位继续下降应尽快处理。',
    observe: '可先记录并定期检查液位、油迹变化；暂时不需要仅凭轻微渗油拆修，加重时再检查。'
  },
  {
    keys: ['battery', 'fault_light', 'light_low_high', 'light_turn', 'light_fog', 'wiper'],
    reason: '灯光、仪表报警或电瓶状态关系到行车可见性和车辆能否正常使用。',
    now: '建议本次先确认故障原因并处理，避免影响正常行驶或再次出现无法启动。',
    suggest: '可结合近期启动表现、报警是否复现和使用频率安排检查；若频繁出现应尽早处理。',
    observe: '可先留意报警、启动和灯光使用情况，出现复发或功能失效时及时检查。'
  }
];

function isItemLockedByQuoteReport(order, item) {
  const reportIds = new Set((order.quotes || []).map((quote) => quote.precheckReportId).filter(Boolean));
  if (!reportIds.size) return false;
  return (order.precheckReports || []).some((report) => {
    if (!reportIds.has(report.id)) return false;
    return ((report.snapshot || {}).groups || []).some((group) => {
      return (group.items || []).some((entry) => entry.id === item.id);
    });
  });
}

// 处理意见草稿：只走本地规则（检测判定标准表 + 部位主题兜底），不调用模型。
// context.brand 为车辆品牌（来自工单车辆信息），用于命中品牌厂家标准；缺省时退回国标 / 行标 / 经验判定。
function buildOwnerAdviceDraft(item, context = {}) {
  const handling = HANDLING_META[item.handling] ? item.handling : 'suggest';
  const key = String(item.checklistKey || '');
  const name = String(item.name || '');
  const brand = (context && (context.brand || (context.vehicle && context.vehicle.brand))) || item.brand || '';
  const match = matchStandard({
    brand,
    name,
    bodyPart: item.bodyPart || '',
    checklistKey: key,
    note: item.note || '',
    value: item.value
  });
  if (match && match.triggered && match.action && isStandardLevel(match.level)) {
    const tail = handling === 'now'
      ? `建议本次${match.action}。`
      : (handling === 'suggest'
        ? `建议近期安排${match.action}，现象加重时提前处理。`
        : `暂可先观察，下次保养复查；如现象加重及时处理。`);
    const basis = match.sourceName ? `${match.thresholdText}，${match.sourceName}` : match.thresholdText;
    return `${match.levelTag}（${basis}）：${match.summary}，${tail}`.slice(0, 300);
  }
  const topic = TOPIC_RULES.find((rule) => {
    return rule.keys.includes(key) || rule.keys.some((candidate) => name.includes(candidate));
  });
  const reason = topic ? topic.reason : '这一项需要结合本次记录的具体部位和现象判断，是否施工应以进一步检查和报价为准。';
  const action = topic ? topic[handling] : {
    now: '建议本次确认维修方案后处理，并在完工后复查功能是否恢复正常。',
    suggest: '可结合车辆使用情况和后续检查安排处理；若现象加重或反复出现，应提前复查。',
    observe: '可先观察，暂不仅凭本次记录安排维修；下次保养或现象变化时复查。'
  }[handling];
  return `${reason}${action}`.slice(0, 300);
}

module.exports = { adviceFacts, adviceHashOf, isItemLockedByQuoteReport, buildOwnerAdviceDraft };
