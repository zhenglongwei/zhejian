// 报价工具集：读报价状态、改服务端报价草稿（可撤回）、确认后生成报价单与车主确认链接。
const { defineTool } = require('./registry');
const quote = require('./quote-capability');
const { PERMISSIONS } = require('../../domain/permissions');

const kindProp = {
  type: 'string',
  enum: ['main', 'supplement'],
  description: 'main=主报价（未确认前）；supplement=补充报价（主报价已确认后的增项）。不传按当前阶段自动判断'
};

const lineProps = {
  name: { type: 'string', minLength: 1, maxLength: 120, description: '报价项目名称；不能是检测/检查类项目（检查、检测、诊断、拆检、排查、路试等），检测收费只能合并到深度诊断/拆检费' },
  priceYuan: { type: 'number', description: '单价，单位元' },
  qty: { type: 'integer', description: '数量，正整数，默认 1' },
  supplyType: { type: 'string', enum: ['service', 'parts'], description: 'service=服务/工时，parts=配件' },
  partSource: { type: 'string', enum: ['store', 'customer', 'other', ''], description: '配件来源：store=门店，customer=车主自带，other=其他' },
  partBrand: { type: 'string', maxLength: 80, description: '配件品牌（选填，不知道品牌可不填，不要填“无品牌”）' },
  partModel: { type: 'string', maxLength: 120, description: '配件型号/规格（选填）' },
  warranty: { type: 'string', maxLength: 120, description: '质保说明（选填，写具体期限或里程；不知道就留空，不要填“按门店质保政策执行”这类空话）' },
  partsFeeYuan: { type: 'number', description: '配件/材料费（元）。三项费用拆分时，配件+工时+其他必须等于项目金额' },
  laborFeeYuan: { type: 'number', description: '工时费（元）' },
  otherFeeYuan: { type: 'number', description: '其他费用（元）' },
  feeSplitNote: { type: 'string', maxLength: 120, description: '费用拆分说明' },
  note: { type: 'string', maxLength: 500, description: '项目说明/依据' },
  photoId: { type: 'string', maxLength: 80, description: '关联工单已有检测或施工照片编号（补充报价至少关联一张：已有照片传 photoId；本轮对话新上传的照片传 photoUrl 和 photoCaption，不要自行编 photoId）' },
  photoUrl: { type: 'string', maxLength: 2000, description: '本轮对话框上传、尚未入库的照片地址（storage://...），照抄本轮附带照片地址；生成报价时系统会落成正式施工照片并绑定到项目。与 photoId 二选一' },
  photoCaption: { type: 'string', maxLength: 500, description: '本轮照片的图片说明（配 photoUrl 使用，写清照片反映的问题和部位，不能填“待配文”）；不传则用项目说明或项目名称' }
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
      description: '读取报价现状：预检是否完成、检查报告是否已发布、主报价与历次补充报价的状态、总额和车主逐项决定（agreedTotalYuan、decisionSummary、每行 decision 与 preauthorized；status=confirmed 不代表每项都同意）、已确认的拆检授权列表（confirmedAuthorizations）、当前服务端报价草稿（main 与 supplement 两份，含每行已关联照片 photoId/photoUrl/photoCaption）、预检异常项。改报价草稿、设置检测费或生成报价单前先调用它。',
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
      description: '向报价草稿一次加入一个或多个维修项目。名称、数量、价格只认店员明确给出的内容，不擅自定价；价格单位是元。任何检测/检查类项目（检查、检测、诊断、拆检、排查、路试等）都不能作为正式报价项目加入，检测收费只能合并到深度诊断/拆检费；深度诊断/拆检费不是普通维修项目，必须用 set_detection_fee 填写理由/范围/方法、金额与约定加入。补充报价的行要关联照片：工单已有照片传 photoId，本轮对话上传的新照片传 photoUrl+photoCaption（生成报价时自动落成施工照片）。草稿自动保存到服务端并返回撤回令牌。',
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
      name: 'set_detection_fee',
      title: '设置深度诊断/拆检费',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '把深度诊断/拆检费设为主报价草稿的固定首行，随报价单一起让车主确认（生成报价单不等于发给车主）。未关联已确认拆检授权时，车主可对检测费选择同意、暂缓或不做；关联车主已确认的拆检授权时该项随授权固定为同意。默认直接填写理由/范围/方法（note）、金额（priceYuan）和收取约定（feeTerms，不超过 80 字），只认店员明确给出的价格和约定；所有检测/检查类收费都合并在这里。如果店员明确沿用已有的车主已确认拆检授权，可传 authorizationId（照抄 read_quote_state 返回的 confirmedAuthorizations.id），金额与条款会照抄授权原文；此时 note 不传则沿用授权里的范围说明。补充报价不能设置检测费。设置后草稿自动保存并返回撤回令牌。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          priceYuan: { type: 'number', description: '深度诊断/拆检费金额，单位元（直接填写时必填；传 authorizationId 时忽略）' },
          feeTerms: { type: 'string', maxLength: 80, description: '收取约定（直接填写时必填，不超过 80 字；传 authorizationId 时忽略）' },
          note: { type: 'string', maxLength: 500, description: '理由/范围/方法（直接填写时必填；如为什么拆检、检查哪些部位、怎么操作）' },
          authorizationId: { type: 'string', maxLength: 80, description: '选填：已有车主已确认的拆检授权编号，照抄 read_quote_state 的 confirmedAuthorizations.id' }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.setDetectionFee(orderId, args, auth, ctx.services || services, undoOptions)
    }),
    defineTool({
      name: 'update_quote_line',
      title: '修改报价项目',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '修改报价草稿里的某一项：target 传项目名称、行号或项目编号；只传要改的字段。价格单位是元。不能把项目名称改成检测/检查类项目，检测收费只能合并到深度诊断/拆检费；深度诊断/拆检费本身请改用 set_detection_fee 修改。关联照片可改：已有照片传 photoId，本轮新上传照片传 photoUrl+photoCaption，传 photoId="" 清空关联。改完自动保存并返回撤回令牌。',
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
      title: '生成报价单',
      node: 'quote',
      requiresConfirmation: true,
      permission: PERMISSIONS.QUOTE_WRITE,
      preview: (args) => {
        const kind = args && args.kind === 'supplement' ? '补充报价' : '检测报价单';
        return `保存${kind}并生成车主确认链接（还没发给车主，执行后需在页面分享）`;
      },
      description: '把服务端报价草稿保存为正式报价，并生成车主确认链接（不会自动通过微信发给车主）；执行前会请店员在界面上确认。只能在店员明确要求发出/发送/生成报价单时调用。确认执行后还没发给车主，需店员在报价页或工单详情点「发送给微信车主」或复制路径发给车主本人逐项确认。补充报价必须有增项原因，且至少一项关联了工单已有照片（photoId）或本轮对话上传的照片（photoUrl+photoCaption）；本轮照片会在生成时落成正式施工照片并绑定到项目。主报价含深度诊断/拆检费时会随报价单一起让车主确认，草稿里需有理由/范围/方法、金额和收取约定（如关联了拆检授权，金额与条款需与授权一致）；未关联已确认授权的拆检费，车主可选择同意、暂缓或不做。主报价未完成预检时默认会被拦住，只有店员明确坚持先报价才传 forceWithoutPrecheck=true。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          changeReason: { type: 'string', maxLength: 500, description: '不传则沿用草稿里的增项原因/说明' },
          forceWithoutPrecheck: { type: 'boolean', description: '预检未完成仍要生成报价单时必须由店员明确确认才传 true' }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.issueQuote(orderId, args, auth, ctx.services || services)
    })
  ];
}

module.exports = { createQuoteTools };
