// 剩余阶段工具：拆检、施工、旧版质检、竣工检验、结算、交车与案例。
// 每个工具只做参数映射与预览，业务校验全部交给对应能力层和领域服务。
const { defineTool } = require('./registry');
const { PERMISSIONS } = require('../../domain/permissions');
const teardown = require('./teardown-capability');
const work = require('./work-capability');
const quality = require('./quality-capability');
const completion = require('./completion-capability');
const settlement = require('./settlement-capability');
const delivery = require('./delivery-capability');
const legalCase = require('./case-capability');

const EMPTY_PARAMS = { type: 'object', properties: {}, additionalProperties: false };

function photoArray(max, evidenceKinds, extraProperties) {
  const properties = {
    id: { type: 'string', maxLength: 80, description: '未保存照片编号（照抄只读工具 pendingPhotos 或本轮附图标注的 id）；传入后按原照片记录就地转正绑定，不新建第二条。本轮对话框新图不填' },
    url: { type: 'string', minLength: 1, maxLength: 2000, description: '照片地址（storage://...）：对话框照片照抄本轮附带地址，未保存照片照抄 pendingPhotos 或附图标注的 url' },
    caption: { type: 'string', maxLength: 200, description: '照片说明，写画面实际反映的情况，不要填“待配文”' }
  };
  if (evidenceKinds) {
    properties.evidenceKind = { type: 'string', enum: evidenceKinds, description: '照片用途（旧件/新件/装配过程/扭矩/完工）' };
  }
  Object.assign(properties, extraProperties || {});
  const item = { type: 'object', properties, required: ['url', ...(evidenceKinds ? ['evidenceKind'] : [])], additionalProperties: false };
  return { type: 'array', maxItems: max, items: item };
}

const partsArray = {
  type: 'array',
  maxItems: 20,
  items: { type: 'string', minLength: 1, maxLength: 120 }
};

const caseIdProp = { type: 'string', maxLength: 191, description: '案例 id；不传默认当前工单的案例草稿' };
const nonTeardownBasisProp = {
  type: 'object',
  properties: {
    doubt: { type: 'string', minLength: 2, maxLength: 300, description: '具体未明疑点：不拆检还无法排除什么（不能写“进一步检查/排除隐患”等套话）' },
    checks: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['done', 'not_done'] },
          inspectionItemId: { type: 'string', maxLength: 191, description: 'status=done 时照抄 read_teardown_state.inspectionChecks 中已出结果的 id，禁止编造' },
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
};
const versionProp = { type: 'integer', description: '当前案例 contentVersion，读取案例状态后原样传入' };

function completionRoadPreview(args) {
  const raw = args.roadTestDistanceKm;
  const hasDistance = raw !== undefined && raw !== null && raw !== '';
  if (hasDistance && Number(raw) > 0) return `路试 ${raw} 公里`;
  if (args.checks && args.checks.roadTest === true) return '已路试（未登记里程）';
  return '未路试';
}

function completionCertificatePreview(args) {
  if (args.certificateIssued === true) return `已签发合格证 ${args.certificateNo || ''}`.trim();
  if (args.certificateIssued === false) return '未签发合格证';
  return '本单无需签发合格证';
}

function createStageTools(options = {}) {
  return [
    // ---------------- 拆检 ----------------
    defineTool({
      name: 'read_teardown_state',
      title: '查看拆检状态',
      node: 'teardown',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取拆检清单完整状态：预检异常项、已登记部位及其授权/结果、待补结果部位、能否发布报告。登记或记录拆检前先调用它。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await teardown.readTeardownState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'update_teardown_items',
      title: '登记拆检清单',
      node: 'teardown',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '新增或修改拆检清单部位。必须先排除合理不拆检选项：新增部位除 part、reason（具体未明疑点，不能只写“进一步检查”）、inspectTarget 外，必须传 nonTeardownBasis（doubt 具体疑点 + checks 引用真实已做检查 id 或写未做原因码）。换刹车片等维修自带拆装工序内就能看到的检查，不要单独列成拆检费部位。修改已登记项传清单里的 id；移除未授权部位用 removeParts。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', maxLength: 80, description: '修改已有项时传清单 id' },
                part: { type: 'string', minLength: 1, maxLength: 80 },
                reason: { type: 'string', minLength: 1, maxLength: 300 },
                inspectTarget: { type: 'string', minLength: 1, maxLength: 300 },
                source: { type: 'string', enum: ['precheck', 'vehicle', 'manual'] },
                sourceItemName: { type: 'string', maxLength: 120 },
                nonTeardownBasis: nonTeardownBasisProp
              },
              required: ['part', 'reason', 'inspectTarget'],
              additionalProperties: false
            }
          },
          removeParts: partsArray
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => teardown.saveTeardownItems(ctx.orderId, args, ctx.auth, ctx.services, ctx)
    }),
    defineTool({
      name: 'create_teardown_authorization',
      title: '发起拆检授权',
      node: 'teardown',
      requiresConfirmation: true,
      permission: PERMISSIONS.DIAGNOSTIC_AUTHORIZE,
      description: '为拆检清单里的部位发起拆检授权（支持 0 元免费拆检，0 元也要授权）。itemIds 传指定部位 id（照抄 read_teardown_state.items.id），不传则选全部未绑定部位；amountYuan 单位元，免费传 0；feeTerms 写费用约定（免费写本次不收费），risks 写拆检可预见风险。默认待车主通过专属链接确认；只有店员明确说车主已线下确认并授权代录时才传 staff_recorded。',
      parameters: {
        type: 'object',
        properties: {
          amountYuan: { type: 'number', minimum: 0, description: '拆检费用，单位元；免费拆检传 0' },
          feeTerms: { type: 'string', minLength: 1, maxLength: 80 },
          risks: { type: 'string', minLength: 2, maxLength: 500 },
          parts: partsArray,
          itemIds: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 191 } },
          confirmChannel: { type: 'string', enum: ['pending', 'staff_recorded'] }
        },
        required: ['amountYuan', 'feeTerms', 'risks'],
        additionalProperties: false
      },
      preview: (args) => `发起拆检授权：${Number(args.amountYuan) === 0 ? '0 元免费' : `${args.amountYuan} 元`}，${args.feeTerms}，风险：${args.risks}${args.confirmChannel === 'staff_recorded' ? '（按线下确认代录）' : '（生成车主确认链接）'}`,
      confirmPreview: async (args, ctx) => {
        const state = await teardown.readTeardownState(ctx.orderId, ctx.auth, ctx.services);
        const items = state.items || [];
        const requested = Array.isArray(args.itemIds) && args.itemIds.length ? args.itemIds : [];
        const chosen = requested.length
          ? items.filter((item) => requested.includes(item.id))
          : items.filter((item) => !item.authorizationId);
        const partLines = chosen.map((item) => `- ${item.part}（看：${item.inspectTarget}）${item.basisNeedsConfirm ? '［未关联已做不拆检检查记录］' : ''}`).join('\n') || '- 清单内未绑定部位（发出前需先登记部位）';
        const basisFlag = chosen.some((item) => item.basisNeedsConfirm)
          ? '\n注意：有部位未关联已做的不拆检检查记录，点确认代表你已判断仍需拆检并愿向车主说明。'
          : '';
        return `发起拆检授权（${Number(args.amountYuan) === 0 ? '0 元免费' : `${args.amountYuan} 元`}；${args.feeTerms}）\n部位：\n${partLines}\n可预见风险：${args.risks}${basisFlag}${args.confirmChannel === 'staff_recorded' ? '\n方式：按店员核对线下确认代录' : '\n方式：生成车主确认链接，车主确认前不能拆'}`;
      },
      execute: async (args, ctx) => teardown.createTeardownAuthorization(ctx.orderId, args, ctx.auth, ctx.services, ctx)
    }),
    defineTool({
      name: 'save_teardown_results',
      title: '记录拆检结果',
      node: 'teardown',
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '记录已授权并已确认部位的拆检结果。result 只能是 normal（未见异常）、abnormal（异常，必须写 finding 和现场照片）或 unchecked（未拆检，必须写 finding 说明）。照片用对话框上传的地址。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                part: { type: 'string', maxLength: 120, description: '清单里的部位名称' },
                result: { type: 'string', enum: ['normal', 'abnormal', 'unchecked'] },
                finding: { type: 'string', maxLength: 500 },
                photos: photoArray(20)
              },
              required: ['part', 'result'],
              additionalProperties: false
            }
          }
        },
        required: ['items'],
        additionalProperties: false
      },
      preview: (args) => `记录 ${args.items.length} 个部位的拆检结果`,
      execute: async (args, ctx) => teardown.saveTeardownResults(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'publish_teardown_report',
      title: '发布拆检报告',
      node: 'teardown',
      requiresConfirmation: true,
      permission: PERMISSIONS.PRECHECK_WRITE,
      description: '把已完成的拆检结果发布为拆检报告，并返回车主查看链接。所有已授权部位都记录结果后才能发布。',
      parameters: EMPTY_PARAMS,
      preview: () => '发布拆检报告并生成车主查看链接',
      execute: async (args, ctx) => teardown.publishTeardownReport(ctx.orderId, ctx.auth, ctx.services)
    }),

    // ---------------- 施工 ----------------
    defineTool({
      name: 'read_work_state',
      title: '查看施工状态',
      node: 'work',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取施工状态：负责人、是否开工、已确认施工项目、每项已保存的施工记录/照片（含照片 id、用途与说明）与还缺哪些留证、门店在职施工人员。派工、上传施工证据、完工前先调用它。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await work.readWorkState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'assign_repair',
      title: '派工',
      node: 'work',
      permission: PERMISSIONS.ASSIGNMENT_WRITE,
      description: '选择门店在职施工人员。传员工 id 或姓名（照抄读取到的姓名）。主报价经车主确认后才能派工。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 40, description: '施工人员姓名' },
          employeeId: { type: 'string', maxLength: 80 }
        },
        additionalProperties: false
      },
      preview: (args) => `派工给 ${args.name || args.employeeId}`,
      execute: async (args, ctx) => work.assignRepair(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'start_repair',
      title: '开始施工',
      node: 'work',
      permission: PERMISSIONS.REPAIR_WRITE,
      description: '派工后开始施工。',
      parameters: EMPTY_PARAMS,
      preview: () => '开始施工',
      execute: async (args, ctx) => work.startRepair(ctx.orderId, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'save_work_evidence',
      title: '保存施工留证',
      node: 'work',
      permission: PERMISSIONS.REPAIR_WRITE,
      description: '为某个已确认施工项目保存施工说明/照片（不标记完工）。报价单是施工依据，project 写项目名或 quoteLineId。note 按技师工作记录口吻写做了什么、怎么做、结果或当前进度（单项完工时必填），不要写“照片显示/图片中/识别到”这类看图描述或“待补充/请填写”占位词。照片 kinds：old_part 旧件、new_part 单独新件、assembly 装配或修复过程、torque 扭矩复紧及标记（仅涉及螺栓复紧的项目才用）、finish 纯工时项目完工、work_result 含配件项目的完工与新件标识合照（优先用）；含配件项目要选 oldPartsStatus（旧件去向），可传 oldPartPhotoIds 引用本单检查照片作旧件依据，同工位连续施工可传 sharedFinishPhotoId 共用已保存的完工照。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', minLength: 1, maxLength: 160, description: '施工项目名称' },
          note: { type: 'string', maxLength: 1000, description: '施工说明（单项完工时必填）：按技师工作记录口吻写做了什么、怎么做、结果或当前进度；不要写“照片显示/从照片看/图片中/识别到”或留“待补充/请填写”占位词，只写照片和店员手写内容支持的事实。' },
          oldPartsStatus: { type: 'string', enum: ['take', 'keep', 'not_applicable'], description: '换件项目旧件去向：take 车主带走 / keep 门店保留 / not_applicable 无旧件' },
          oldPartsNote: { type: 'string', maxLength: 300, description: '旧件去向补充说明（选填）' },
          oldPartPhotoIds: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 80 }, description: '选填：引用本单已有检查照片作为旧件依据，照抄 read_work_state 或工单里的检查照片 id；不能引用施工照' },
          station: { type: 'string', maxLength: 40, description: '选填：施工工位；共用完工照时必须与上一项工位一致' },
          sharedFinishPhotoId: { type: 'string', maxLength: 80, description: '选填：同工位连续施工时，照抄 read_work_state 里同一工位上一项已保存的完工照片 id，共用完工照' },
          photos: photoArray(30, ['old_part', 'new_part', 'assembly', 'torque', 'finish', 'work_result'])
        },
        required: ['project'],
        additionalProperties: false
      },
      preview: (args) => `保存「${args.project}」施工留证${args.photos && args.photos.length ? `（${args.photos.length} 张照片）` : ''}`,
      execute: async (args, ctx) => work.saveWorkEvidence(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'complete_work_item',
      title: '单项完工',
      node: 'work',
      requiresConfirmation: true,
      permission: PERMISSIONS.REPAIR_WRITE,
      description: '把某个施工项目标记为已完工，可同时补充本次施工说明/照片/旧件去向。报价单是施工依据。施工说明按技师工作记录口吻写，不要写“照片显示/图片中/识别到”或留“待补充/请填写”占位词。服务端会校验该项留证是否齐全（含施工说明、完工照、新件照、旧件依据等）；缺留证时会返回缺少项，如实告诉店员还缺什么。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', minLength: 1, maxLength: 160, description: '施工项目名称' },
          note: { type: 'string', maxLength: 1000, description: '本次施工说明（已保存过可不再传，未保存则完工时必填）：按技师工作记录口吻写做了什么、怎么做、结果或当前进度；不要写“照片显示/图片中/识别到”或留“待补充/请填写”占位词。' },
          oldPartsStatus: { type: 'string', enum: ['take', 'keep', 'not_applicable'], description: '换件项目旧件去向：take 车主带走 / keep 门店保留 / not_applicable 无旧件' },
          oldPartsNote: { type: 'string', maxLength: 300, description: '旧件去向补充说明（选填）' },
          oldPartPhotoIds: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 80 }, description: '选填：引用本单已有检查照片作为旧件依据，照抄 read_work_state 或工单里的检查照片 id；不能引用施工照' },
          station: { type: 'string', maxLength: 40, description: '选填：施工工位；共用完工照时必须与上一项工位一致' },
          sharedFinishPhotoId: { type: 'string', maxLength: 80, description: '选填：同工位连续施工时，照抄 read_work_state 里同一工位上一项已保存的完工照片 id，共用完工照' },
          photos: photoArray(30, ['old_part', 'new_part', 'assembly', 'torque', 'finish', 'work_result'])
        },
        required: ['project'],
        additionalProperties: false
      },
      preview: (args) => `标记「${args.project}」完工`,
      execute: async (args, ctx) => work.completeWorkItem(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'complete_repair',
      title: '提交完工',
      node: 'work',
      requiresConfirmation: true,
      permission: PERMISSIONS.REPAIR_WRITE,
      description: '全部已确认施工项目都完工并留证齐全后，提交整车完工，进入竣工检验。',
      parameters: EMPTY_PARAMS,
      preview: () => '提交整车完工，进入竣工检验',
      execute: async (args, ctx) => work.completeRepair(ctx.orderId, ctx.auth, ctx.services)
    }),

    // ---------------- 质检 ----------------
    defineTool({
      name: 'read_quality_state',
      title: '查看旧版质检状态',
      node: 'quality',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取旧版质检状态（仅兼容历史工单）；当前工单的竣工检验请调用 read_completion_state。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await quality.readQualityState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'quality_check',
      title: '提交旧版质检结果',
      node: 'quality',
      requiresConfirmation: true,
      permission: PERMISSIONS.QUALITY_WRITE,
      description: '提交旧版质检结论（仅兼容历史工单）；当前工单的竣工检验与合格证记录请用 save_completion 一次提交。',
      parameters: {
        type: 'object',
        properties: {
          passed: { type: 'boolean' },
          note: { type: 'string', maxLength: 500 },
          reason: { type: 'string', maxLength: 500, description: '打回返工时的返工原因' },
          projects: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 160 },
                quoteLineId: { type: 'string', maxLength: 80 },
                result: { type: 'string', enum: ['passed', 'issue', 'not_checked'] },
                note: { type: 'string', maxLength: 300 }
              },
              additionalProperties: false
            }
          },
          checks: {
            type: 'object',
            properties: {
              function: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } },
              safety: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } },
              leak: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } }
            },
            additionalProperties: false
          },
          photos: photoArray(30, ['quality'], {
            quoteLineId: { type: 'string', maxLength: 80, description: '照片所属施工项目的 quoteLineId（来自 read_quality_state 的 projects；可不传）' }
          })
        },
        required: ['passed'],
        additionalProperties: false
      },
      preview: (args) => {
        if (!args.passed) return `质检打回返工：${args.reason || '未填写原因'}`;
        const photoCount = (args.photos || []).length;
        return `质检合格：${(args.projects || []).length ? `${args.projects.length} 个项目复验` : '标准维度核验'}${photoCount ? `，${photoCount} 张照片` : ''}`;
      },
      execute: async (args, ctx) => quality.qualityCheck(ctx.orderId, args, ctx.auth, ctx.services)
    }),

    // ---------------- 竣工检验 ----------------
    defineTool({
      name: 'read_completion_state',
      title: '查看竣工检验要求',
      node: 'completion',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取竣工检验状态：是否已完工可检验、是否已通过/已留档/返工中、竣工模式（projects/standard）、需逐项检验的施工项目、标准检查维度、已保存的检验结果、竣工声明与合格证记录、门店/负责人默认值。提交竣工检验或补录声明前先调用它。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await completion.readCompletionState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'save_completion',
      title: '提交竣工检验',
      node: 'completion',
      requiresConfirmation: true,
      permission: PERMISSIONS.QUALITY_WRITE,
      description: '提交竣工检验与竣工声明，或打回返工。待检验时：项目模式按 projects 逐个给检验结果（passed/issue/not_checked，非 passed 必须写 note 说明实际情况）；标准模式给 checks 的 function/safety/leak（passed/na，na 要写 note）；检验照片不强制，有照片放 photos 并用 quoteLineId 关联施工项目。同时填 checks 的 roadTest（是否路试）等确认项、路试结果（已路试时 roadTestDistanceKm 可省略或填 0–1000 公里；未路试时填 0 并在 roadTestResult 写原因）；合格证按需登记：只有店员明确说已签发或本店应签发而未签发时才传 certificateIssued，常规保养或一般维修可省略表示本单无需签发。passed=true 时一次完成检验与声明。passed=false 表示打回返工，只填 reason（返工原因）。已通过仅补录竣工声明时不用传 passed，按竣工声明字段保存。certificateIssued=true 必须写 certificateNo 和 inspector；false 必须写 certificateNote（未签发说明）。',
      parameters: {
        type: 'object',
        properties: {
          passed: { type: 'boolean', description: 'true=一次性通过竣工检验并留档；false=打回返工；已通过仅补录声明时省略' },
          note: { type: 'string', maxLength: 500 },
          reason: { type: 'string', maxLength: 500, description: '打回返工时的返工原因' },
          projects: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: 160 },
                quoteLineId: { type: 'string', maxLength: 80 },
                result: { type: 'string', enum: ['passed', 'issue', 'not_checked'] },
                note: { type: 'string', maxLength: 300 }
              },
              additionalProperties: false
            }
          },
          photos: photoArray(30, ['quality'], {
            quoteLineId: { type: 'string', maxLength: 80, description: '照片所属施工项目的 quoteLineId（来自 read_completion_state 的 projects；可不传）' }
          }),
          checks: {
            type: 'object',
            properties: {
              function: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } },
              safety: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } },
              leak: { type: 'object', properties: { result: { type: 'string', enum: ['passed', 'na'] }, note: { type: 'string', maxLength: 300 } } },
              torque: { type: 'boolean' },
              roadTest: { type: 'boolean' },
              projects: { type: 'object', properties: {} }
            },
            additionalProperties: false
          },
          roadTestDistanceKm: { type: 'number', description: '路试里程 0–1000 公里；已路试可省略，未路试填 0' },
          roadTestResult: { type: 'string', minLength: 1, maxLength: 300 },
          inspector: { type: 'string', maxLength: 40 },
          certificateIssued: { type: 'boolean', description: '是否签发竣工出厂合格证：省略=本单无需签发（常规保养/一般维修）；true=已签发（通常为营运车或安全相关维修，需 certificateNo 和 inspector）；false=应签发但本店未签发（需 certificateNote）' },
          certificateNo: { type: 'string', maxLength: 80 },
          certificateNote: { type: 'string', maxLength: 200 },
          certificatePhoto: {
            type: 'object',
            properties: {
              id: { type: 'string', maxLength: 80, description: '未保存合格证照片的 id（从 pendingPhotos 或附图标注照抄）' },
              url: { type: 'string', minLength: 1, maxLength: 2000 },
              caption: { type: 'string', maxLength: 200 }
            },
            required: ['url'],
            additionalProperties: false
          }
        },
        additionalProperties: false
      },
      preview: (args) => {
        if (args.passed === false) return `竣工检验打回返工：${args.reason || '未填写原因'}`;
        if (args.passed === true) {
          const projectText = args.projects && args.projects.length ? `${args.projects.length} 个项目检验` : '标准检验';
          const roadText = completionRoadPreview(args);
          const photoCount = (args.photos || []).length;
          return `竣工检验通过并留档：${projectText}，${roadText}${photoCount ? `，${photoCount} 张照片` : ''}`;
        }
        return `保存竣工声明：${completionRoadPreview(args)}，${completionCertificatePreview(args)}`;
      },
      execute: async (args, ctx) => completion.saveCompletion(ctx.orderId, args, ctx.auth, ctx.services)
    }),

    // ---------------- 结算 ----------------
    defineTool({
      name: 'read_settlement_state',
      title: '查看结算金额',
      node: 'settlement',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取结算依据：报价合计、补充报价合计、应收、已收、是否已结清、竣工检验与声明状态、可选的诊断/拆检费依据及收款方式。收款前先调用它，金额单位元。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await settlement.readSettlementState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'settle_order',
      title: '收款结算',
      node: 'settlement',
      requiresConfirmation: true,
      permission: PERMISSIONS.SETTLEMENT_WRITE,
      description: '提交结算收款（金额单位元），需店员在界面确认后生效。默认 kind=repair；只收诊断/拆检费时传 kind=diagnosis_only 并带读取到的依据 id。paidYuan 不传且 confirmSettled=true 时默认按应收全额收款；减免或实收不一致必须写明原因。confirmSettled=false 表示只记录待收款。仅诊断结算时若车主已确认过维修方案或已有报价决定，服务端会要求填写放弃维修与车辆复原说明 note。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['repair', 'diagnosis_only'] },
          paymentMethod: { type: 'string', enum: ['wechat', 'alipay', 'cash', 'card', 'other'] },
          paidYuan: { type: 'number' },
          inspectionDiscountYuan: { type: 'number' },
          otherDiscountYuan: { type: 'number' },
          discountReason: { type: 'string', maxLength: 500 },
          differenceReason: { type: 'string', maxLength: 500 },
          note: { type: 'string', maxLength: 1000 },
          confirmSettled: { type: 'boolean' },
          diagnosticAuthorizationId: { type: 'string', maxLength: 80 },
          diagnosisQuoteId: { type: 'string', maxLength: 191 },
          diagnosisQuoteLineId: { type: 'string', maxLength: 191 }
        },
        additionalProperties: false
      },
      preview: (args) => `${args.kind === 'diagnosis_only' ? '诊断/拆检费结算' : '维修结算'}：实收 ${args.paidYuan === undefined ? '按应收全额' : `${args.paidYuan} 元`}，${args.confirmSettled === false ? '记录待收款' : '确认已收款结清'}`,
      execute: async (args, ctx) => settlement.settleOrder(ctx.orderId, args, ctx.auth, ctx.services)
    }),

    // ---------------- 交车 ----------------
    defineTool({
      name: 'read_delivery_state',
      title: '查看交车条件',
      node: 'delivery',
      readOnly: true,
      permission: PERMISSIONS.ORDER_READ,
      description: '读取交车门槛与默认信息：是否已交车、竣工检验/结算是否齐备、旧件去向要求、进店里程与油量、已确认施工项目、案例草稿 id 和当前阻碍。交车前先调用它。',
      parameters: EMPTY_PARAMS,
      execute: async (args, ctx) => ({
        ok: true,
        data: await delivery.readDeliveryState(ctx.orderId, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'handover_order',
      title: '交车归档',
      node: 'delivery',
      requiresConfirmation: true,
      permission: PERMISSIONS.HANDOVER_WRITE,
      description: '提交交车归档并生成案例草稿，需店员在界面确认后生效。finalMileage 必填（交车当前仪表总里程，不要照抄进店里程），photos 至少一张本次最终车况/交接照片。ownerConfirmed 只有在店员明确说车主已现场核对并确认接车/提车时才传 true。旧件去向按施工登记自动引用。维修单必须 pendingConfirmed（已说明未施工/未检查项）、warrantyConfirmed 为 true 且写 warrantyNote（实际质保告知）。已完成、检验、未处理与费用段由系统自动汇总，无需传正文。',
      parameters: {
        type: 'object',
        properties: {
          oldParts: { type: 'string', enum: ['take', 'keep', 'mixed', 'not_applicable', 'none'] },
          cleaned: { type: 'boolean', description: '工具无遗留、随车物品已核对（非诊断单必填）' },
          cleaningDone: { type: 'boolean', description: '车内外已清洁（选填）' },
          note: { type: 'string', maxLength: 2000 },
          finalMileage: { type: 'number' },
          fuelLevel: { type: 'string', maxLength: 30 },
          pendingConfirmed: { type: 'boolean' },
          warrantyConfirmed: { type: 'boolean' },
          ownerConfirmed: { type: 'boolean' },
          warrantyNote: { type: 'string', maxLength: 500 },
          photos: photoArray(30, ['delivery', 'dashboard', 'belongings'])
        },
        required: ['finalMileage', 'ownerConfirmed', 'photos'],
        additionalProperties: false
      },
      preview: (args) => `交车归档：里程 ${args.finalMileage} 公里，${(args.photos || []).length} 张交接照片，${args.ownerConfirmed ? '已记录车主现场确认' : '车主尚未确认'}`,
      execute: async (args, ctx) => delivery.handover(ctx.orderId, args, ctx.auth, ctx.services)
    }),

    // ---------------- 案例 ----------------
    defineTool({
      name: 'read_case_state',
      title: '查看案例草稿',
      node: 'case',
      readOnly: true,
      permission: PERMISSIONS.CASE_READ,
      description: '读取本单案例草稿完整状态：标题、摘要、各正文分组、图片选择与说明、内容版本、质量分、检测状态及未完成提示。修改、检测、确认或发布案例前先调用它。',
      parameters: {
        type: 'object',
        properties: { caseId: caseIdProp },
        additionalProperties: false
      },
      execute: async (args, ctx) => ({
        ok: true,
        data: await legalCase.readCaseState(ctx.orderId, args, ctx.auth, ctx.services)
      })
    }),
    defineTool({
      name: 'edit_case',
      title: '修改案例内容',
      node: 'case',
      permission: PERMISSIONS.CASE_PUBLISH,
      description: '修改案例草稿内容并保存为新版本（保存后需要重新检测和确认）。必须带读取到的 expectedVersion。sections 按 key 修改标题或正文；images 可按 id/sourcePhotoId 改图片说明、排序或 excluded。',
      parameters: {
        type: 'object',
        properties: {
          caseId: caseIdProp,
          expectedVersion: versionProp,
          title: { type: 'string', maxLength: 160 },
          summary: { type: 'string', maxLength: 2000 },
          questionSlug: { type: 'string', maxLength: 80 },
          questionTitle: { type: 'string', maxLength: 160 },
          serviceName: { type: 'string', maxLength: 120 },
          symptom: { type: 'string', maxLength: 10000 },
          solution: { type: 'string', maxLength: 10000 },
          sections: {
            type: 'array',
            maxItems: 30,
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', minLength: 1, maxLength: 40 },
                title: { type: 'string', maxLength: 80 },
                body: { type: 'string', maxLength: 20000 }
              },
              required: ['key'],
              additionalProperties: false
            }
          },
          images: {
            type: 'array',
            maxItems: 100,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', maxLength: 80 },
                sourcePhotoId: { type: 'string', maxLength: 80 },
                caption: { type: 'string', maxLength: 2000 },
                excluded: { type: 'boolean' },
                sectionKey: { type: 'string', enum: ['finding', 'repair', 'delivery'] },
                sortOrder: { type: 'integer' }
              },
              additionalProperties: false
            }
          }
        },
        required: ['expectedVersion'],
        additionalProperties: false
      },
      preview: (args) => `保存案例修改（基于 v${args.expectedVersion}）`,
      execute: async (args, ctx) => legalCase.editCase(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'run_case_review',
      title: '运行案例检测',
      node: 'case',
      permission: PERMISSIONS.CASE_PUBLISH,
      description: '对案例当前内容版本运行全部检测（文字合规、隐私、图片打码等），通过后才能确认公开。必须在最新保存/确认当前版本内容后调用。',
      parameters: {
        type: 'object',
        properties: {
          caseId: caseIdProp,
          expectedVersion: versionProp
        },
        required: ['expectedVersion'],
        additionalProperties: false
      },
      preview: (args) => `对案例 v${args.expectedVersion} 运行公开前全部检测`,
      execute: async (args, ctx) => legalCase.runCaseReview(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'confirm_case_publication',
      title: '确认公开案例',
      node: 'case',
      requiresConfirmation: true,
      permission: PERMISSIONS.CASE_PUBLISH,
      description: '确认公开当前版本的案例内容（公开后任何人可见）。必须在当前版本检测通过后调用，需店员在界面确认。',
      parameters: {
        type: 'object',
        properties: {
          caseId: caseIdProp,
          expectedVersion: versionProp
        },
        required: ['expectedVersion'],
        additionalProperties: false
      },
      preview: (args) => `确认公开案例 v${args.expectedVersion}`,
      execute: async (args, ctx) => legalCase.confirmCasePublication(ctx.orderId, args, ctx.auth, ctx.services)
    }),
    defineTool({
      name: 'publish_case',
      title: '公开案例',
      node: 'case',
      requiresConfirmation: true,
      permission: PERMISSIONS.CASE_PUBLISH,
      description: '把已确认公开的当前版本案例正式公开到门店案例页。检测通过且已确认当前版本后调用，需店员在界面确认。',
      parameters: {
        type: 'object',
        properties: {
          caseId: caseIdProp,
          expectedVersion: versionProp
        },
        required: ['expectedVersion'],
        additionalProperties: false
      },
      preview: (args) => `正式公开案例 v${args.expectedVersion}`,
      execute: async (args, ctx) => legalCase.publishCase(ctx.orderId, args, ctx.auth, ctx.services)
    })
  ];
}

module.exports = { createStageTools };
