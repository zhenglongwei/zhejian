// 报价工具集：读报价状态、改服务端报价草稿（可撤回）、确认后发出报价。
const { defineTool } = require('./registry');
const quote = require('./quote-capability');
const { PERMISSIONS } = require('../../domain/permissions');

const kindProp = {
  type: 'string',
  enum: ['main', 'supplement'],
  description: 'main=主报价（未确认前）；supplement=补充报价（主报价已确认后的增项）。不传按当前阶段自动判断'
};

const lineProps = {
  name: { type: 'string', minLength: 1, maxLength: 120, description: '报价项目名称' },
  priceYuan: { type: 'number', description: '单价，单位元' },
  qty: { type: 'integer', description: '数量，正整数，默认 1' },
  supplyType: { type: 'string', enum: ['service', 'parts'], description: 'service=服务/工时，parts=配件' },
  partSource: { type: 'string', enum: ['store', 'customer', 'other', ''], description: '配件来源：store=门店，customer=车主自带，other=其他' },
  partBrand: { type: 'string', maxLength: 80, description: '配件品牌' },
  partModel: { type: 'string', maxLength: 120, description: '配件型号' },
  warranty: { type: 'string', maxLength: 120, description: '质保说明' },
  partsFeeYuan: { type: 'number', description: '配件/材料费（元）。三项费用拆分时，配件+工时+其他必须等于项目金额' },
  laborFeeYuan: { type: 'number', description: '工时费（元）' },
  otherFeeYuan: { type: 'number', description: '其他费用（元）' },
  feeSplitNote: { type: 'string', maxLength: 120, description: '费用拆分说明' },
  note: { type: 'string', maxLength: 500, description: '项目说明/依据' },
  photoId: { type: 'string', maxLength: 80, description: '关联的检测或施工照片编号（补充报价必填）' }
};

function createQuoteTools(options = {}) {
  const orderId = String(options.orderId || '').trim();
  const auth = options.auth;
  const services = options.services || {};
  const messageId = options.messageId || '';
  const confirmSecret = options.confirmSecret;
  const undoOptions = { messageId, secret: confirmSecret };
  if (!orderId) throw new Error('createQuoteTools 需要 orderId');
  if (!auth || !auth.storeId) throw new Error('createQuoteTools 需要门店鉴权信息');

  return [
    defineTool({
      name: 'read_quote_state',
      title: '查看报价状态',
      node: 'quote',
      readOnly: true,
      permission: PERMISSIONS.QUOTE_READ,
      description: '读取报价现状：预检是否完成、检查报告是否已发布、主报价与历次补充报价的状态和金额、当前服务端报价草稿（main 与 supplement 两份）、预检异常项。改报价草稿或发报价前先调用它。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const state = await quote.readQuoteState(orderId, auth, ctx.services || services);
        return { ok: true, data: state };
      }
    }),
    defineTool({
      name: 'add_quote_lines',
      title: '加入报价项目',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '向报价草稿一次加入一个或多个维修项目。名称、数量、价格只认店员明确给出的内容，不擅自定价；价格单位是元。草稿自动保存到服务端并返回撤回令牌。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          lines: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
            items: {
              type: 'object',
              properties: lineProps,
              required: ['name', 'priceYuan'],
              additionalProperties: false
            }
          }
        },
        required: ['lines'],
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.addQuoteLines(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'update_quote_line',
      title: '修改报价项目',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '修改报价草稿里的某一项：target 传项目名称、行号或项目编号；只传要改的字段。价格单位是元。改完自动保存并返回撤回令牌。',
      parameters: {
        type: 'object',
        properties: Object.assign({
          kind: kindProp,
          target: { type: 'string', minLength: 1, maxLength: 120, description: '要修改的项目名称、序号或编号' },
          clearFeeSplit: { type: 'boolean', description: 'true=取消该项目的配件/工时/其他费用拆分' }
        }, lineProps),
        required: ['target'],
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.updateQuoteLine(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'remove_quote_line',
      title: '删除报价项目',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '从报价草稿中删除某一项。target 传项目名称、行号或项目编号。删除自动保存并返回撤回令牌。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          target: { type: 'string', minLength: 1, maxLength: 120, description: '要删除的项目名称、序号或编号' }
        },
        required: ['target'],
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.removeQuoteLine(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'set_quote_meta',
      title: '设置报价说明',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '修改当前报价草稿的说明：主报价为报价说明，补充报价为增项原因（发出补充报价前必须有至少 2 个字的增项原因）。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          changeReason: { type: 'string', maxLength: 500, description: '增项原因或报价说明' }
        },
        required: ['changeReason'],
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.setQuoteMeta(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'issue_quote',
      title: '发出报价',
      node: 'quote',
      requiresConfirmation: true,
      permission: PERMISSIONS.QUOTE_WRITE,
      preview: (args) => {
        const kind = args && args.kind === 'supplement' ? '补充报价' : '检测报价单';
        return `把报价草稿作为${kind}发给车主确认`;
      },
      description: '把服务端报价草稿正式发出，等待车主逐项确认；发出前会请店员在界面上确认。只能在店员明确要求发出/发报价时调用。主报价未完成预检时默认会被拦住，只有店员明确坚持先报价才传 forceWithoutPrecheck=true。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          changeReason: { type: 'string', maxLength: 500, description: '不传则沿用草稿里的增项原因/说明' },
          forceWithoutPrecheck: { type: 'boolean', description: '预检未完成仍要发出时必须由店员明确确认才传 true' }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.issueQuote(orderId, args, auth, ctx.services || services)
    })
  ];
}

module.exports = { createQuoteTools };
