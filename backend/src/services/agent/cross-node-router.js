// 跨节点意图路由：默认仍按当前页面节点裁剪工具（控制上下文成本与误选），
// 只有店员明确要求办理其他节点的业务动作时，才在本轮临时开放目标节点的写工具。
// 只决定“工具目录是否临时扩域”，不改变权限、业务校验与确认卡。
const { resolveNode, labelOf } = require('./node-profiles');
const { explicitWriteIntent } = require('./runtime');

// 每个业务域只匹配“动作对象”关键词；纯咨询/疑问句在入口先排除。
const DOMAINS = [
  {
    node: 'quote',
    pattern: /(报价单|增项报价|补充报价|增项|加项|报价草稿|改价|改一下价|价格改|工时费|配件费|检测费|拆检费|报价|报个价|报一下价|改报价|删.*报价|报价项)/
  },
  {
    node: 'teardown',
    // “拆检费”属于报价域，不因这三个字误开放拆检写工具。
    pattern: /(拆检(?!费)|拆检授权|发起授权|授权拆检|拆检结果|拆检报告|拆.*部位|授权范围)/
  },
  {
    node: 'work',
    pattern: /(派工|指派|安排.*(?:师傅|技师|人|工位)|开始施工|开工|开始修|施工留证|施工记录|留证|旧件去向|旧件|新件照|完工记录|报完工|提交完工|施工说明)/
  },
  {
    node: 'completion',
    pattern: /(竣工|竣工检验|竣工检查|检验通过|质检|验收|打回返工|返工|合格证)/
  },
  {
    node: 'settlement',
    pattern: /(结算|收款|收钱|结账|收款确认|结清|付款|已付款)/
  },
  {
    node: 'delivery',
    pattern: /(交车|交付|交车报告|接车确认|交车确认|交车归档|交付归档)/
  },
  {
    node: 'case',
    pattern: /(案例|发布案例|公开案例|案例审核|案例草稿)/
  },
  {
    node: 'precheck',
    pattern: /(预检|接车|接车信息|检查项|加查|举升|标记正常|标正常|标为正常|诊断分析)/
  }
];

// 店员直接以动作开头的口语命令，如「派工给王师傅」「交车」「收款确认」。
const DIRECT_COMMAND_RE = /^(?:那就|那|直接|先|帮我|给我|请|麻烦)*(?:写入|写到|写进|加到|加进|加上|加入|添加|新增|追加|改成|改为|改价|修改|设成|设为|设置|标记|标为|标成|记为|记录|保存|提交|发起|派工|指派|安排|开始|开工|完工|完成|通过|发布|生成|删除|删掉|移除|结算|收款|交车|归档|登记|上传|绑定|开单|报价|报个价|打回|返工|做增项|做个增项)/;

// 纯咨询/确认题不扩域，避免“要不要拆检/报价合理吗”把整套写工具塞进本轮。
const QUESTION_RE = /(怎么|如何|为什么|为啥|是什么|什么意思|什么情况|能不能|可不可以|是否|要不要|该不该|哪里|哪个|哪家|谁|吗|呢|[?？])/;

function detectCrossNodeTargets(text, currentNode) {
  const raw = String(text || '').replace(/\s+/g, '');
  if (!raw) return { nodes: [], labels: [] };
  if (QUESTION_RE.test(raw)) return { nodes: [], labels: [] };
  const wantsWrite = explicitWriteIntent(raw) || DIRECT_COMMAND_RE.test(raw);
  if (!wantsWrite) return { nodes: [], labels: [] };
  const current = resolveNode(currentNode || '');
  const nodes = [];
  DOMAINS.forEach((domain) => {
    if (domain.node === current) return;
    if (!domain.pattern.test(raw)) return;
    if (!nodes.includes(domain.node)) nodes.push(domain.node);
  });
  return { nodes, labels: nodes.map((node) => labelOf(node, node)) };
}

module.exports = {
  DOMAINS,
  detectCrossNodeTargets
};
