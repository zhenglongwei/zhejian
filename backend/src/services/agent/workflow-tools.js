// 工单能力工具集：把页面背后的业务能力注册成模型可调用的工具。
// 每个工具声明归属节点、参数校验、是否需要店员确认，并返回回执、语义动作与撤回信息。
const { defineTool } = require('./registry');
const precheck = require('./precheck-capability');
const precheckPlanService = require('../precheck-plan-service');
const { checkMethodLabel } = require('../../../../constants/precheck-plan');
const { createQuoteTools } = require('./quote-tools');
const { createStageTools } = require('./stage-tools');
const { PERMISSIONS } = require('../../domain/permissions');
const { workflowOf } = require('../../domain/workflow');
const { agreedQuoteTotal, quoteDecisionSummary } = require('../../domain/owner-decisions');
const { currentConfirmedQuote } = require('../../domain/rules');
const { committedPhotos } = require('../../domain/photo-pending');
const pendingContext = require('./pending-photo-context');
const basisRules = require('../../domain/teardown-basis');
const { loadOrderFor, ownerLinkOf } = require('./stage-helpers');
const { photoArraySchema } = require('./photo-schema');

// 诊断分析的排查步骤类型：补问车主 / 原地目视听诊 / 上仪器检测（不拆件）/ 路试 / 拆检（需车主授权）。
const DIAGNOSIS_STEP_TYPES = ['ask_owner', 'visual', 'lift', 'instrument', 'road_test', 'teardown'];
// 步骤类型到展示文案由服务端统一给出，前端对话壳只负责渲染，不再维护类型映射。
const DIAGNOSIS_STEP_LABELS = {
  ask_owner: '补问车主',
  visual: '原地检查',
  instrument: '仪器检测 · 不拆件',
  road_test: '路试',
  lift: '举升检查',
  teardown: '拆检 · 需车主授权'
};

function cleanDiagnosisText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

// 诊断分析统一成一份结构：症状归纳 + 可能原因（依据/怎么确认/怎么排除）+ 排查方案 + 还缺什么信息。
function normalizeDiagnosis(args, options = {}) {
  const source = args || {};
  const inspectionItems = options.inspectionItems || [];
  let hasTeardown = false;
  let anyNeedsCheck = false;
  const steps = (Array.isArray(source.steps) ? source.steps : []).slice(0, 6).map((step) => {
    const type = DIAGNOSIS_STEP_TYPES.includes(step && step.type) ? step.type : 'visual';
    const base = { type, label: DIAGNOSIS_STEP_LABELS[type], text: cleanDiagnosisText(step && step.text, 200) };
    if (type !== 'teardown') return base;
    hasTeardown = true;
    let validStructure = false;
    try {
      basisRules.validateBasisHard(step && step.nonTeardownBasis, inspectionItems);
      validStructure = true;
    } catch (error) {
      validStructure = false;
    }
    const checked = validStructure
      && basisRules.verifiedDoneChecks(step.nonTeardownBasis, inspectionItems).length > 0;
    if (!checked) anyNeedsCheck = true;
    return Object.assign(base, {
      basisState: checked ? 'non_teardown_checked' : 'needs_staff_check',
      basisLabel: checked ? '已关联检查记录' : '非拆检依据待核实'
    });
  });
  return {
    symptomSummary: cleanDiagnosisText(source.symptomSummary, 200),
    causes: (Array.isArray(source.causes) ? source.causes : []).slice(0, 3).map((cause) => ({
      title: cleanDiagnosisText(cause && cause.title, 60),
      basis: cleanDiagnosisText(cause && cause.basis, 200),
      confirm: cleanDiagnosisText(cause && cause.confirm, 200),
      ruleOut: cleanDiagnosisText(cause && cause.ruleOut, 200)
    })),
    steps,
    basisState: !hasTeardown ? '' : (anyNeedsCheck ? 'needs_staff_check' : 'non_teardown_checked'),
    missingInfo: cleanDiagnosisText(source.missingInfo, 200)
  };
}

function orderSummary(order) {
  const workflow = workflowOf(order);
  const quotes = order.quotes || [];
  const mainQuotes = quotes.filter((quote) => quote.kind !== 'supplement');
  const latestMain = mainQuotes[mainQuotes.length - 1] || null;
  return {
    orderId: order.id,
    plate: order.plateNumber || '',
    brand: order.vehicle ? order.vehicle.brand || '' : '',
    model: order.vehicle ? order.vehicle.model || '' : '',
    modelYear: order.vehicle ? order.vehicle.modelYear || '' : '',
    engineModel: order.vehicle ? order.vehicle.engineModel || '' : '',
    chassisCode: order.vehicle ? order.vehicle.chassisCode || '' : '',
    displacement: order.vehicle ? order.vehicle.displacement || '' : '',
    gearbox: order.vehicle ? order.vehicle.gearbox || '' : '',
    vin: order.vehicle ? order.vehicle.vin || '' : '',
    mileage: order.intakeMileage || 0,
    demand: order.ownerRequest || '',
    ownerName: order.ownerName || '',
    ownerPhone: order.ownerPhone || '',
    fuelLevel: order.fuelLevel || '',
    belongings: order.belongings || '',
    stage: workflow.stage,
    workflowStatus: workflow.status,
    workflowLabel: workflow.label,
    precheckCompleted: !!order.precheckCompletedAt,
    precheckMode: order.precheckMode || 'quick',
    inspectState: order.inspectState || '',
    liftDone: !!order.liftDone,
    intakeLocked: !!order.intakeLocked,
    recordsLocked: !!(latestMain && ['sent', 'confirmed', 'paid'].includes(latestMain.status)),
    mainQuoteStatus: latestMain ? latestMain.status : '',
    mainQuoteAgreedTotalYuan: latestMain ? Number((agreedQuoteTotal(latestMain) / 100).toFixed(2)) : 0,
    mainQuoteDecisionSummary: latestMain ? quoteDecisionSummary(latestMain) : null,
    delivered: !!order.deliveredAt,
    cancelled: !!order.cancelledAt,
    counts: {
      inspectionRecorded: (order.inspectionItems || []).filter((item) => !!item.result).length,
      photos: committedPhotos(order.photos).length,
      quotes: quotes.length
    },
    // 未保存照片单独列出并标明不算正式证据；photos 计数只算已保存正式照片。
    ...pendingContext.allForOrder(order, 30)
  };
}

function createWorkflowTools(options = {}) {
  const orderId = String(options.orderId || '').trim();
  const auth = options.auth;
  const services = options.services || {};
  if (!orderId) throw new Error('createWorkflowTools 需要 orderId');
  if (!auth || !auth.storeId) throw new Error('createWorkflowTools 需要门店鉴权信息');
  const undoOptions = { messageId: options.messageId, secret: options.confirmSecret };

  return [
    defineTool({
      name: 'read_order',
      title: '查看工单',
      node: 'any',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取当前维修单的最新概况：车辆、车主诉求、流程阶段、举升状态、是否已锁单、主报价车主逐项同意汇总（mainQuoteAgreedTotalYuan / mainQuoteDecisionSummary）等。回答涉及工单现状的问题前先调用它，不要凭记忆编造；要看报价逐项决定和明细时再调用 read_quote_state。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const order = await precheck.readOrderForTool(orderId, auth, ctx.services || services);
        return { ok: true, data: orderSummary(order) };
      }
    }),
    defineTool({
      name: 'create_owner_share_link',
      title: '生成车主分享链接',
      node: 'any',
      permission: PERMISSIONS.ORDER_READ,
      description: '生成给车主本人查看/确认的链接（页面内复制路径或转发，不自动发微信）：scope=report 交车报告（交车后）、precheck 车辆检查报告（报告已发布）、teardown 拆检报告（拆检报告已发布）、completion 完工验收、progress 施工进度、settlement 结算单、quote 报价确认（返回最新待确认报价或已确认报价的链接）。只有店员明确要求把某份报告/交车报告/报价链接再发给车主或复制给店员时才调用；不改变任何工单状态。',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['report', 'precheck', 'teardown', 'completion', 'progress', 'settlement', 'quote'],
            description: 'report=交车报告，precheck=车辆检查报告，teardown=拆检报告，completion=完工验收，progress=施工进度，settlement=结算单，quote=报价确认'
          }
        },
        required: ['scope'],
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const order = await precheck.readOrderForTool(orderId, auth, ctx.services || services);
        const scope = String(args.scope || '');
        const labels = {
          report: '交车报告', precheck: '车辆检查报告', teardown: '拆检报告',
          completion: '完工验收', progress: '施工进度', settlement: '结算单', quote: '报价确认'
        };
        if (!labels[scope]) throw new Error('不支持的车主链接类型');
        let quoteId = '';
        if (scope === 'report' && !order.deliveredAt) throw new Error('交车完成后才能生成交车报告链接');
        if (scope === 'precheck' && !(order.precheckReports || []).length) throw new Error('车辆检查报告还未发布，请先发布报告');
        if (scope === 'teardown' && !(order.teardownReports || []).length) throw new Error('拆检报告还未发布，请先发布拆检报告');
        if (scope === 'completion' && !order.completionDeclaredAt && order.qualityStatus !== 'passed') throw new Error('竣工检验还未通过，暂时不能生成完工验收链接');
        if (scope === 'progress' && !currentConfirmedQuote(order)) throw new Error('车主确认报价后才能发送施工进度');
        if (scope === 'settlement' && !order.settlement) throw new Error('还没有结算记录，暂时不能生成结算单链接');
        if (scope === 'quote') {
          const quotes = (order.quotes || []).slice().sort((a, b) => (b.version || 0) - (a.version || 0));
          const target = quotes.find((quote) => quote.status === 'sent') || quotes.find((quote) => quote.status === 'confirmed');
          if (!target) throw new Error('当前没有已发出或已确认的报价可分享');
          quoteId = target.id;
        }
        const link = ownerLinkOf(order, scope, { quoteId });
        return {
          ok: true,
          receipt: `已生成${labels[scope]}车主链接，请复制路径发给车主本人`,
          data: {
            scope,
            quoteId,
            ownerLink: link ? { scope: link.scope, path: link.path, expiresIn: link.expiresIn } : null
          }
        };
      }
    }),
    ...createStageTools({ orderId, auth, services, messageId: options.messageId, confirmSecret: options.confirmSecret }),
    ...createQuoteTools({ orderId, auth, services, messageId: options.messageId, confirmSecret: options.confirmSecret }),
    defineTool({
      name: 'read_precheck_state',
      title: '查看预检清单',
      node: 'precheck',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取预检清单完整状态：清单固定项名称与各自级别、当前记录结果、举升状态、必检缺口、未检查清单、能否完成预检。记录或修改任何预检项之前先调用它，项目名称照抄返回的清单全名。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const state = await precheck.readPrecheckState(orderId, auth, ctx.services || services, ctx.page);
        return { ok: true, data: state };
      }
    }),
    defineTool({
      name: 'update_intake',
      title: '更新接车信息',
      node: 'precheck',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '更新接车登记信息。只传要改的字段，未传的保持不变；车牌与车主诉求不能改成空。里程按公里数传整数。车型、年款、车架号等车辆资料也可一并写入；车辆资料是这台车共用的，填入空值不会清空已有资料。页面诉求框已有文字或工单已登记诉求时，就算车主诉求已存在，不要再确认来源，也不要重复写入 demand；只有工单和页面都没有诉求、店员只描述故障现象且未说明来源时，才先确认是车主诉求还是检查发现，确认是车主诉求再写入 demand。',
      parameters: {
        type: 'object',
        properties: {
          plate: { type: 'string', maxLength: 20, description: '车牌号，如 浙A12345' },
          ownerName: { type: 'string', maxLength: 40, description: '车主姓名' },
          ownerPhone: { type: 'string', maxLength: 30, description: '联系电话' },
          demand: { type: 'string', maxLength: 500, description: '车主诉求/进店问题' },
          mileage: { type: 'integer', description: '进店里程，单位公里，整数' },
          fuelLevel: { type: 'string', maxLength: 40, description: '油量或电量，如 半箱、80%' },
          belongings: { type: 'string', maxLength: 200, description: '随车物品与贵重物品确认' },
          symptomCondition: { type: 'string', maxLength: 200, description: '故障出现时间与条件（冷/热车、低/高速）' },
          brand: { type: 'string', maxLength: 60, description: '车辆品牌，如 大众' },
          model: { type: 'string', maxLength: 80, description: '车型，如 朗逸' },
          modelYear: { type: 'string', maxLength: 20, description: '年款，如 2024款' },
          vin: { type: 'string', maxLength: 17, description: '17 位车架号' },
          engineModel: { type: 'string', maxLength: 80, description: '发动机型号' },
          chassisCode: { type: 'string', maxLength: 80, description: '底盘代号' },
          displacement: { type: 'string', maxLength: 40, description: '排量' },
          gearbox: { type: 'string', maxLength: 60, description: '变速箱' }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => precheck.updateIntake(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'diagnose_precheck',
      title: '诊断分析',
      node: 'precheck',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '【预检诊断分析（结构化输出，系统自动展示为「AI 诊断分析」卡）】店员问「可能什么毛病/故障原因」「怎么查」「还要查什么/帮我诊断一下」「要不要路试或拆检」时必须调用：把症状归纳、可能原因方向和排查方案结构化交给系统。必须先读 read_order 和 read_precheck_state，基于本单车主诉求、故障工况、已记异常和未检查项分析，不下定论、不报价、不替车主决定。注意：本工具只生成诊断分析卡，诊断卡本身不带「采用并加入清单」按钮！若你希望店员能一键把检查项加入清单，必须在之后紧接着调用 add_precheck_suggestions 生成确认卡；未调用 add_precheck_suggestions 时，正文绝不允许出现「采用并加入清单」或「点击建议卡」。诊断卡由系统展示，回复正文只写一两句引导，不要重复整篇分析。',
      parameters: {
        type: 'object',
        properties: {
          symptomSummary: { type: 'string', minLength: 4, maxLength: 200, description: '一句话归纳症状，必须引用本单事实（车主诉求、故障工况、已记录的异常）' },
          causes: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            description: '可能原因方向 1 到 3 个，按可能性从高到低',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', minLength: 2, maxLength: 60, description: '原因方向名称，如「发动机机脚胶老化」' },
                basis: { type: 'string', minLength: 2, maxLength: 200, description: '依据：什么现象指向它' },
                confirm: { type: 'string', minLength: 2, maxLength: 200, description: '怎么查才算确认它' },
                ruleOut: { type: 'string', minLength: 2, maxLength: 200, description: '怎么查才算排除它' }
              },
              required: ['title', 'basis', 'confirm', 'ruleOut'],
              additionalProperties: false
            }
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 6,
            description: '排查方案，按先后顺序',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: DIAGNOSIS_STEP_TYPES, description: 'ask_owner 补问车主，visual 原地目视/听诊，lift 举升检查底盘/机脚/悬挂（不拆件、不用授权），instrument 上仪器检测（不拆件、不用授权），road_test 路试观察，teardown 拆检（需车主授权）' },
                text: { type: 'string', minLength: 2, maxLength: 200, description: '具体怎么做、观察什么' },
                nonTeardownBasis: {
                  type: 'object',
                  description: 'type=teardown 时必填：非拆检选项排除依据（具体未明疑点 doubt + 已做检查 inspectionItemId 引用或未做原因 reasonCode）',
                  properties: {
                    doubt: { type: 'string', maxLength: 300 },
                    checks: {
                      type: 'array',
                      maxItems: 12,
                      items: {
                        type: 'object',
                        properties: {
                          status: { type: 'string', enum: ['done', 'not_done'] },
                          inspectionItemId: { type: 'string', maxLength: 191 },
                          reasonCode: { type: 'string', enum: ['cannot_observe_target', 'no_equipment', 'cost_or_risk_disproportionate', 'inconclusive_by_method', 'technician_decision'] },
                          note: { type: 'string', maxLength: 200 }
                        },
                        required: ['status'],
                        additionalProperties: false
                      }
                    }
                  },
                  required: ['doubt'],
                  additionalProperties: false
                }
              },
              required: ['type', 'text'],
              additionalProperties: false
            }
          },
          missingInfo: { type: 'string', maxLength: 200, description: '信息不足时写明还缺什么、要补问车主哪一句或补做什么检测；信息足够时留空' }
        },
        required: ['symptomSummary', 'causes', 'steps'],
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const order = ctx && ctx.orderId ? await loadOrderFor(ctx.orderId, ctx.auth, ctx.services) : { inspectionItems: [] };
        return {
          ok: true,
          receipt: '',
          data: { diagnosis: normalizeDiagnosis(args, { inspectionItems: order.inspectionItems || [] }) }
        };
      }
    }),
    defineTool({
      name: 'add_precheck_suggestions',
      title: '建议补充检查项',
      node: 'precheck',
      readOnly: false,
      requiresConfirmation: true,
      companionTool: 'diagnose_precheck',
      permission: PERMISSIONS.PRECHECK_WRITE,
      preview: (args) => {
        const lines = (Array.isArray(args && args.checks) ? args.checks : []).slice(0, 6).map((item, index) => {
          const part = item && item.part ? `（${item.part}）` : '';
          const method = item && item.method ? `｜怎么查：${checkMethodLabel(item.method)}` : '';
          return `${index + 1}. ${(item && item.name) || ''}${part}：${(item && item.purpose) || ''}${method}`;
        });
        return ['建议补充以下检查项：', ...lines, '点「采用并加入清单」后才会加入预检清单，不自动填写检查结果。'].join('\n');
      },
      description: '【预检对话框加查建议卡（需店员确认采用才生效）】必须在 diagnose_precheck 之后调用：只有诊断后确实要补具体的不拆件检查项时才用。只要你的回复正文提到「采用并加入清单」按钮或建议卡，就必须调用本工具——只有调用本工具，对话框里才会真实出现带「采用并加入清单」「不用」按钮的建议卡。系统会在对话回复下方生成这张建议卡（列出项目名称、部位、验证哪个怀疑点、怎么查），由店员决定点「采用并加入清单」还是「不用」。未确认前绝不写入清单，确认后才纯落库把不拆件待检项加进清单且不预填结果。调用后绝不能对店员说「已加进清单」，要说「点下面采用并加入清单才会加进去」。店员在对话里明确说「把刚才的建议加进清单/写入页面/只要第 1 项」时，该请求本身就是写清单指令：本轮必须立即按店员选中的范围调用本工具生成确认卡，不得反问要不要生成、不得只复述检查项或说「请告诉我我再调用工具」；只收不拆件检查项，只能拆检确认的原因不要作为普通加查项。现有需要补不拆件检查项时，也不要等店员再次确认，直接调用本工具出卡。只是口头分析原因、建议补问车主、建议路试或建议拆检时不要调用（在诊断卡的排查方案里说明即可；拆检必须走拆检授权流程，不作为普通加查项写入）。非预检节点不要调用。',
      parameters: {
        type: 'object',
        properties: {
          checks: {
            type: 'array',
            minItems: 1,
            maxItems: 6,
            description: '要追加的不拆件检查项，1 到 6 项，须避开清单已有的部位',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 60, description: '简短具体的检查项名称，如「机油压力测试」「右前轮轴承检查」' },
                part: { type: 'string', maxLength: 120, description: '涉及的具体部位（路试工况类可写「行驶中」），不要空泛写「全车」' },
                purpose: { type: 'string', minLength: 1, maxLength: 200, description: '查这一项是为了验证哪个怀疑点' },
                method: { type: 'string', enum: ['visual', 'lift', 'road'], description: '检查方式：visual 目视/原地仪器检测，lift 举升检查，road 路试观察；不含拆检' }
              },
              required: ['name', 'purpose'],
              additionalProperties: false
            }
          }
        },
        required: ['checks'],
        additionalProperties: false
      },
      async execute(args, ctx) {
        const runtimeServices = Object.assign({}, services || {}, (ctx && ctx.services) || {});
        const planService = runtimeServices.precheckPlan || precheckPlanService;
        const result = await planService.addSuggestedChecks(orderId, auth, { checks: args.checks || [] }, { ignoreSwitch: true });
        const added = result.added || [];
        const skipped = (result.skipped || []).filter((name) => !added.some((item) => item.name === name));
        const receipt = added.length
          ? `已按你的确认把 ${added.length} 项检查加进预检清单：${added.map((item) => item.name).join('、')}`
          : (skipped.length ? '建议的部位已在清单中或已检查过，未重复添加' : '未新增检查项');
        return {
          ok: true,
          receipt,
          cues: [{ type: 'refresh', stage: 'precheck' }],
          data: {
            added: added.map((item) => item.name),
            skipped
          }
        };
      }
    }),
    defineTool({
      name: 'update_precheck_item',
      title: '记录预检项',
      node: 'precheck',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '记录或修改预检清单中某一项的检查结果。项目名用清单全名；清单外新发现也可以写项目名记录。异常项给 handling（默认按清单建议）与 note（部位项另填 bodyPart 具体部位；路试等行驶症状项只需 note 写清症状与工况，bodyPart 留空）；不适用必须写原因。给举升底盘组记正常或异常时，系统会自动勾选举升并回执。异常项必须有处理结论和现象说明才能完成预检（部位类需具体部位，行驶症状类免部位）；现场照片是选拍项，没有照片也能完成，不要强求店员补拍。本轮附带照片要传入 photos（url 照抄附带照片地址，caption 写清看到什么，bodyPart 写照片对应的具体部位），系统会写入工单并绑定到该项。不能把异常改成正常绕过校验。不得编造照片地址。页面诉求框已有文字或工单已登记诉求时不要追问是否车主诉求；只有工单和页面都没有诉求、店员只描述故障现象且未说明来源时，才先确认是车主诉求还是检查发现，确认是车主诉求应先写 demand，不要直接记检查项。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100, description: '检查项目名称（清单全名或清单外项目名）' },
          result: { type: 'string', enum: ['normal', 'abnormal', 'unchecked', 'na'], description: 'normal=正常，abnormal=异常，unchecked=未检查，na=不适用' },
          handling: { type: 'string', enum: ['now', 'suggest', 'observe'], description: '仅异常项：now=现在必须处理，suggest=建议处理，observe=暂时不用管；不传按清单默认' },
          bodyPart: { type: 'string', maxLength: 120, description: '部位类异常的具体部位，如左前下摆臂胶套；路试行驶症状类异常可留空' },
          note: { type: 'string', maxLength: 500, description: '异常现象说明；未检查原因；不适用原因' },
          photos: photoArraySchema({
            max: 6,
            description: '仅异常项：绑定到该检查项的现场照片，地址只能照抄本轮附带照片 url 或 pendingPhotos 未保存照片',
            extraProperties: {
              bodyPart: { type: 'string', maxLength: 120, description: '照片对应的部位（路试症状照片可留空）' }
            }
          })
        },
        required: ['name', 'result'],
        additionalProperties: false
      },
      execute: async (args, ctx) => precheck.recordPrecheckItem(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'batch_mark_precheck_normal',
      title: '批量标记预检正常',
      node: 'precheck',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '把预检清单固定项目批量记为正常。scope=non_safety 只把非安全项记为正常（未举升时跳过举升底盘组）；scope=all 把当前可见的固定清单项全部记为正常（含安全项与底盘项），未举升时自动勾选举升。店员要求把预检项全部标为正常时不要拒绝：第一次可以一句话建议先只标非安全项，店员再次要求、坚持全部标正常，或对话历史里已经建议/追问过一次时，立即无条件调用 scope=all 执行，不得再劝阻、提问或确认。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['non_safety', 'all'], description: 'non_safety=只标非安全项；all=全部固定项（含安全项与底盘项）并自动举升' }
        },
        required: ['scope'],
        additionalProperties: false
      },
      execute: async (args, ctx) => precheck.markPrecheckNormal(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'set_lift',
      title: '调整举升状态',
      node: 'precheck',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '勾选或取消举升。店员明确说没有举升时传 false：系统会取消举升并把已记的举升底盘组正常/异常结论改回未检查。已举升传 true。',
      parameters: {
        type: 'object',
        properties: {
          lifted: { type: 'boolean', description: 'true=已举升，false=未举升' }
        },
        required: ['lifted'],
        additionalProperties: false
      },
      execute: async (args, ctx) => precheck.setLift(orderId, args.lifted, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'complete_precheck',
      title: '完成预检',
      node: 'precheck',
      requiresConfirmation: true,
      permission: PERMISSIONS.PRECHECK_WRITE,
      preview: () => '完成预检并解锁报价',
      description: '完成预检并进入报价阶段。必须先满足全部必检项、异常证据、不适用原因等校验；只有店员明确要求完成预检时才调用。调用后系统会请店员确认，确认前不会执行。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async (args, ctx) => precheck.completePrecheck(orderId, auth, ctx.services || services)
    })
  ];
}

module.exports = {
  createWorkflowTools,
  orderSummary
};
