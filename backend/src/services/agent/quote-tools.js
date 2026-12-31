// 报价工具集：读报价状态、改服务端报价草稿（可撤回）、确认后生成报价单与车主确认链接。
const { defineTool } = require('./registry');
const { photoRefProperties } = require('./photo-schema');
const quote = require('./quote-capability');
const { PERMISSIONS } = require('../../domain/permissions');

const kindProp = {
  type: 'string',
  enum: ['main', 'supplement'],
  description: 'main=主报价（未确认前）；supplement=补充报价（主报价已确认后的增项）。不传按当前阶段自动判断'
};

const lineProps = {
  name: { type: 'string', minLength: 1, maxLength: 120, description: '已确诊维修项目的纯动作名称（如“更换前刹车盘”）；禁止带检查/检测/拆检/排查等字样，也禁止“视情况/按需/必要时更换”等未确诊条件名称——预检做不完的检查统一用 set_detection_fee 合并进深度诊断/拆检费范围' },
  priceYuan: { type: 'number', description: '单价，单位元；0 表示免费/赠送项' },
  qty: { type: 'number', description: '数量，大于 0、最多两位小数（如机油 4.5 升），默认 1' },
  unit: { type: 'string', maxLength: 10, description: '单位（选填，如 升/桶/条/面/套/次，店员明确说了才填）' },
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
  ...photoRefProperties()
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
      description: '读取报价现状：预检是否完成、检查报告是否已发布、主报价与历次补充报价的状态、总额和车主逐项决定（agreedTotalYuan、decisionSummary、每行 decision 与 preauthorized、行范围说明 note 与快照部位 scopeParts；status=confirmed 不代表每项都同意）、已确认的拆检授权列表（confirmedAuthorizations）、拆检异常发现（teardownAbnormalFindings：部位、检查发现与依据照片 photoId/photoUrl，可直接用于补充报价）、当前服务端报价草稿 drafts（仅对话草稿，不等于已发出的报价单）、候选部位池 teardownScopeItems（未绑定授权的部位，不等于报价已关联部位），以及 quoteReview（正式拆检费行的真实金额/条款性质/范围重叠证据 review）。店员问“报价单有没有问题/拆检费合理吗”必须先调用它并看 quoteReview.formalInspectionFee，不要用草稿金额当正式报价金额。改报价草稿、设置检测费或生成报价单前也先调用它。',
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
      description: '向报价草稿加入店员明确要求加入的已确诊维修项目。名称写纯维修动作（如“更换前刹车盘”），数量与价格只认店员明确给出的内容，不擅自定价；价格单位是元。任何检查/检测/拆检/排查项目及“视情况/按需/必要时更换”等未确诊条件项目都不能单独加入，预检做不完的检查一律用 set_detection_fee 合并到深度诊断/拆检费范围。补充报价的行要关联照片：工单已有照片传 photoId，本轮对话上传的新照片传 photoUrl+photoCaption。草稿自动保存到服务端并返回撤回令牌。',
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
      description: '把预检做不完、需要拆检才能确诊的明确部位范围，通过真实 itemIds 合并写入主报价固定的「深度诊断/拆检费」（服务端自动生成范围与排查依据说明，不靠自由文本 note 扩范围），不单独生成检查行或“视情况更换”行。itemIds 照抄 read_quote_state.teardownScopeItems 的 id；若清单里还没有对应部位，先用 update_teardown_items（含 nonTeardownBasis）登记后再取 itemIds。换件自带拆装工序内的常规检查不要单独列拆检费。店员只让先归并范围、还没给金额或约定时，传 itemIds（或沿用原金额/约定），不要把金额或条款编出来。金额与约定只认店员明确给出的内容；若店员明确沿用车主已确认的收费拆检授权，传 authorizationId（照抄 confirmedAuthorizations.id，0 元免费授权不走报价收费行）。车主确认这笔费用即视同拆检授权；未关联已确认授权时车主可对检测费选择同意、暂缓或不做。补充报价不能设置检测费。设置后草稿自动保存并返回撤回令牌。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          priceYuan: { type: 'number', description: '深度诊断/拆检费金额，单位元；仅店员明确给出金额时填写（不传则保留原金额或留空待店员在页面填；传 authorizationId 时忽略）' },
          feeTerms: { type: 'string', maxLength: 80, description: '收取约定（不超过 80 字）；仅店员明确给出约定时填写（不传则保留原约定或留空待店员选择；传 authorizationId 时忽略）' },
          itemIds: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 191 }, description: '本次拆检范围部位 id 列表（照抄 read_quote_state.teardownScopeItems.id；不传则沿用草稿原范围）' },
          risks: { type: 'string', maxLength: 500, description: '选填：拆检可预见风险补充说明（不传则保留原值或使用标准风险说明）' },
          note: { type: 'string', maxLength: 500, description: '选填：兼容旧调用；未关联部位时会忽略作为范围依据，范围说明由服务端按 itemIds 自动生成' },
          authorizationId: { type: 'string', maxLength: 80, description: '选填：已有车主已确认的收费拆检授权编号，照抄 read_quote_state 的 confirmedAuthorizations.id' }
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
      description: '修改报价草稿里的某一项：target 传项目名称、行号或项目编号；只传要改的字段。已发出待确认（sent）的报价草稿为空时会先自动载入最新已发版本，再只改这一项，改完 issue_quote 重发即可（旧待确认版作废）；已确认主报价不能改，新增项走 supplement。价格单位是元。不能把项目名称改成检测/检查类项目，检测收费只能合并到深度诊断/拆检费；深度诊断/拆检费本身请改用 set_detection_fee 修改。关联照片可改：已有照片传 photoId，本轮新上传照片传 photoUrl+photoCaption，传 photoId="" 清空关联。改完自动保存并返回撤回令牌。',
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
      description: '修改当前报价草稿的说明（主报价为报价说明，补充报价为报价原因，均为选填；报价单不依赖该字段）。',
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
      name: 'create_supplement_from_teardown',
      title: '拆检异常转增项',
      node: 'quote',
      permission: PERMISSIONS.QUOTE_WRITE,
      description: '把拆检已授权且结论为异常的部位直接生成补充报价草稿：自动带出该部位、检查发现和拆检依据照片作为项目说明与依据，只写入草稿不发出。finding 传拆检异常部位名称或 read_quote_state.teardownAbnormalFindings.id；name 写店员明确的纯维修动作名称，priceYuan 只认店员明确给出的价格；该异常没有拆检照片时用本轮照片 photoUrl+photoCaption，仍没有就如实说缺依据照片。主报价必须已被车主确认且竣工检验未通过；最终发出补充报价仍需 issue_quote 并由店员确认。',
      parameters: {
        type: 'object',
        properties: {
          finding: { type: 'string', minLength: 1, maxLength: 120, description: '拆检异常部位名称或 teardownAbnormalFindings.id' },
          name: { type: 'string', minLength: 1, maxLength: 120, description: '增项维修项目纯动作名称（如“更换启动机”），不能带检查/检测/拆检字样' },
          priceYuan: { type: 'number', minimum: 0, description: '增项项目单价，单位元，只认店员明确给出的数字' },
          qty: { type: 'number', description: '数量，默认 1' },
          unit: { type: 'string', maxLength: 10, description: '单位（选填）' },
          changeReason: { type: 'string', maxLength: 500, description: '选填：报价原因（兼容历史，不填不写）' },
          note: { type: 'string', maxLength: 500, description: '选填：项目说明；不传用拆检发现' },
          photoId: { type: 'string', maxLength: 80, description: '选填：改用本单已有其他照片编号；不传默认用该拆检异常自己的照片' },
          photoUrl: { type: 'string', maxLength: 2000, description: '选填：该异常没有拆检照片时，用本轮对话上传的依据照片地址' },
          photoCaption: { type: 'string', maxLength: 500, description: '选填：配合 photoUrl 的照片说明' }
        },
        required: ['finding', 'name', 'priceYuan'],
        additionalProperties: false
      },
      execute: async (args, ctx) => quote.createSupplementFromTeardown(orderId, args, auth, ctx.services || services, undoOptions)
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
      description: '把服务端报价草稿保存为正式报价，并生成车主确认链接（不会自动通过微信发给车主）；执行前会请店员在界面上确认。只能在店员明确要求发出/发送/生成/重发报价单时调用。若该类型已有待确认（sent）报价且草稿为空，会按最新已发版本重新生成新版，旧待确认版作废，执行后把新版车主链接给店员（仍由店员发送给车主本人）。补充报价至少一项关联了工单已有照片（photoId）或本轮对话上传的照片（photoUrl+photoCaption）（拆检已完成且未见异常时例外，可直接新增项目，不强制照片）；本轮照片会在生成时落成正式施工照片并绑定到项目。主报价含深度诊断/拆检费时会随报价单一起让车主确认，草稿里需有明确拆检部位 itemIds（或关联车主已确认的收费拆检授权）、金额和收取约定（如关联了拆检授权，金额与条款需与授权一致）；未关联已确认授权的拆检费，车主可选择同意、暂缓或不做。主报价未完成预检时默认会被拦住，只有店员明确坚持先报价才传 forceWithoutPrecheck=true。',
      parameters: {
        type: 'object',
        properties: {
          kind: kindProp,
          changeReason: { type: 'string', maxLength: 500, description: '选填：报价说明，不传则沿用草稿里的说明（兼容历史）' },
          forceWithoutPrecheck: { type: 'boolean', description: '预检未完成仍要生成报价单时必须由店员明确确认才传 true' },
          expectedDraftRevision: { type: 'integer', description: '服务端确认卡自动写入的草稿修订号，店员无需填写' }
        },
        additionalProperties: false
      },
      confirmPreview: async (args, ctx) => {
        const state = await quote.readQuoteState(ctx.orderId, ctx.auth, ctx.services);
        const part = args && args.kind === 'supplement' ? state.drafts.supplement : state.drafts.main;
        const fee = part && part.inspectionFee;
        if (!fee || (fee.itemIds || []).length === 0) return `保存报价单并生成车主确认链接（当前草稿未关联具体拆检部位清单）`;
        const chosen = (state.teardownScopeItems || []).filter((item) => fee.itemIds.includes(item.id));
        const names = chosen.length ? chosen.map((item) => `${item.part}${item.basisChecked ? '' : '［未关联已做不拆检检查记录］'}`).join('、') : fee.itemIds.join('、');
        const basisHint = chosen.some((item) => !item.basisChecked)
          ? '\n其中部分部位未关联已做的不拆检检查记录，点确认代表你判断仍需拆检并向车主承担说明。'
          : '';
        return `保存报价单并生成车主确认链接\n深度诊断/拆检费：${fee.priceYuan} 元（${fee.feeTerms || '未填约定'}）\n拆检范围仅限：${names}${basisHint}\n执行后需在页面发送给车主，车主确认前不会授权拆检`;
      },
      prepareArgs: async (args, ctx) => {
        const state = await quote.readQuoteState(ctx.orderId, ctx.auth, ctx.services);
        return Object.assign({}, args, { expectedDraftRevision: state.draftRevision || 0 });
      },
      execute: async (args, ctx) => quote.issueQuote(orderId, args, auth, ctx.services || services, { semanticGrant: ctx.semanticGrant })
    })
  ];
}

module.exports = { createQuoteTools };
