// 工单能力工具集：把页面背后的业务能力注册成模型可调用的工具。
// 每个工具声明归属节点、参数校验、是否需要店员确认，并返回回执、语义动作与撤回信息。
const { defineTool } = require('./registry');
const precheck = require('./precheck-capability');
const precheckPlanService = require('../precheck-plan-service');
const { createQuoteTools } = require('./quote-tools');
const { createStageTools } = require('./stage-tools');
const { PERMISSIONS } = require('../../domain/permissions');
const { workflowOf } = require('../../domain/workflow');
const { agreedQuoteTotal, quoteDecisionSummary } = require('../../domain/owner-decisions');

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
      photos: (order.photos || []).length,
      quotes: quotes.length
    }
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
        const state = await precheck.readPrecheckState(orderId, auth, ctx.services || services);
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
      name: 'add_precheck_suggestions',
      title: '追加预检建议检查项',
      node: 'precheck',
      readOnly: false,
      requiresConfirmation: false,
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '【预检对话框加查落库工具】当你（对话助手）结合车主诉求、已记异常、路试症状和检查结果分析后，判断需要补充【不拆件】的检查项目且现有清单还没有时，把建议加查项写入预检清单（纯数据库落库、毫秒级完成，不预填检查结果，前端会自动刷新显示）。只在你确实要往清单里加新项目时调用；只是口头分析原因、建议补问车主、建议路试或建议拆检时不要调用（拆检方向只能在回复文字里说明并建议去发起拆检授权，绝不作为普通加查项写入）。非预检节点不要调用。',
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
          ? `已把 ${added.length} 项建议检查加进预检清单：${added.map((item) => item.name).join('、')}`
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
          photos: {
            type: 'array',
            maxItems: 6,
            description: '仅异常项：绑定到该检查项的现场照片，地址只能照抄本轮附带照片 url',
            items: {
              type: 'object',
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 2000, description: '照片地址（storage://...），照抄附带照片' },
                caption: { type: 'string', maxLength: 200, description: '照片说明：画面里实际看到的现象' },
                bodyPart: { type: 'string', maxLength: 120, description: '照片对应的部位（路试症状照片可留空）' }
              },
              required: ['url'],
              additionalProperties: false
            }
          }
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
