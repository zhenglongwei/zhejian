const test = require('node:test');
const assert = require('node:assert/strict');

const { createWorkflowTools, orderSummary } = require('../src/services/agent/workflow-tools');
const { createStageTools } = require('../src/services/agent/stage-tools');
const { validateArguments, findTool } = require('../src/services/agent/registry');
const teardownCap = require('../src/services/agent/teardown-capability');
const workCap = require('../src/services/agent/work-capability');
const qualityCap = require('../src/services/agent/quality-capability');
const completionCap = require('../src/services/agent/completion-capability');
const settlementCap = require('../src/services/agent/settlement-capability');
const deliveryCap = require('../src/services/agent/delivery-capability');
const caseCap = require('../src/services/agent/case-capability');
const quoteCap = require('../src/services/agent/quote-capability');
const { resolveInspectionAuthorization } = require('../src/services/quote-service');

const STORE = 's1';
const AUTH = { storeId: STORE, employeeId: 'u1', actorName: '测试员工', name: '测试员工', roles: ['owner'] };
const PHOTO = (name) => `storage://merchant-photos/${STORE}/inspection/2026/12/22/${name}.jpg`;

function confirmedQuote(lines = []) {
  return {
    id: 'q1',
    kind: 'main',
    status: 'confirmed',
    version: 1,
    createdAt: new Date('2026-12-22T02:00:00Z'),
    confirmedAt: new Date('2026-12-22T02:00:00Z'),
    lines: lines.map((line) => Object.assign({
      id: 'l1',
      kind: 'repair',
      name: '更换前刹车片',
      qty: 1,
      priceCents: 32000,
      decision: 'agree',
      supplyType: 'parts'
    }, line))
  };
}

function baseOrder(overrides = {}) {
  const { quoteLines, ...rest } = overrides;
  const quotes = rest.quotes !== undefined
    ? rest.quotes
    : (quoteLines && quoteLines.length ? [confirmedQuote(quoteLines)] : []);
  return Object.assign({
    id: 'o1',
    storeId: STORE,
    plateNumber: '浙A12345',
    ownerName: '张三',
    ownerPhone: '13800000000',
    ownerRequest: '刹车异响',
    intakeMileage: 52000,
    fuelLevel: '半箱',
    belongings: '无贵重物品',
    precheckMode: 'quick',
    liftDone: true,
    precheckCompletedAt: new Date('2026-12-22T01:00:00Z'),
    inspectState: 'done',
    deliveredAt: null,
    cancelledAt: null,
    startedAt: null,
    repairCompletedAt: null,
    qualityStatus: '',
    qualityChecks: null,
    finalChecks: null,
    completionDeclaredAt: null,
    certificateIssued: null,
    certificateNo: '',
    certificateNote: '',
    roadTestDistanceKm: null,
    roadTestResult: '',
    assignedToId: '',
    assignedTo: null,
    settlement: null,
    repairWorks: [],
    inspectionItems: [],
    photos: [],
    diagnosticAuthorizations: [],
    teardownItems: [],
    precheckReports: [],
    teardownReports: [],
    cases: [],
    vehicle: { brand: '大众', model: '朗逸' },
    quotes
  }, rest);
}

function orderServiceOf(getOrder) {
  return { loadOrder: async () => getOrder() };
}

test('阶段工具目录：42 个工具、权限、只读与需确认标记完整', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  assert.equal(tools.length, 42);
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, 42);
  assert.ok(names.includes('set_detection_fee'));
  assert.ok(names.includes('batch_mark_precheck_normal'));
  assert.deepEqual(tools.filter((tool) => tool.readOnly).map((tool) => tool.name).sort(), [
    'diagnose_precheck',
    'read_case_state',
    'read_completion_state',
    'read_delivery_state',
    'read_order',
    'read_precheck_state',
    'read_quality_state',
    'read_quote_state',
    'read_settlement_state',
    'read_teardown_state',
    'read_work_state'
  ]);
  assert.deepEqual(tools.filter((tool) => tool.requiresConfirmation).map((tool) => tool.name).sort(), [
    'add_precheck_suggestions',
    'complete_precheck',
    'complete_repair',
    'complete_work_item',
    'confirm_case_publication',
    'create_teardown_authorization',
    'handover_order',
    'issue_quote',
    'publish_case',
    'publish_teardown_report',
    'quality_check',
    'save_completion',
    'settle_order'
  ]);
  assert.equal(tools.filter((tool) => tool.readOnly && tool.requiresConfirmation).length, 0);
  tools.forEach((tool) => {
    assert.ok(tool.title);
    assert.ok(tool.permission);
    assert.ok(tool.node);
    assert.ok(tool.description);
  });
  assert.deepEqual(
    [...new Set(tools.map((tool) => tool.node))].sort(),
    ['any', 'case', 'completion', 'delivery', 'precheck', 'quality', 'quote', 'settlement', 'teardown', 'work']
  );
});

test('阶段工具参数校验：必填、枚举、最少项与多余参数', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  const check = (name, args) => validateArguments(findTool(tools, name), args);

  assert.match(check('add_quote_lines', { lines: [] }), /至少 1 项/);
  assert.match(check('set_detection_fee', { priceYuan: '200' }), /必须是数字/);
  assert.match(check('set_detection_fee', { authorizationId: 'da1', kind: 'bad' }), /只能是 main\/supplement/);
  assert.equal(check('set_detection_fee', { priceYuan: 200, feeTerms: '可抵扣', note: '拆检异响' }), '');
  assert.match(check('save_work_evidence', {}), /缺少必填参数 project/);
  assert.match(check('save_work_evidence', { project: '更换前刹车片', photos: [{ url: PHOTO('a') }] }), /缺少必填参数 photos\[0\]\.evidenceKind/);
  assert.match(check('create_teardown_authorization', { amountYuan: 100, feeTerms: '可抵扣' }), /缺少必填参数 risks/);
  assert.match(check('save_teardown_results', { items: [{ part: '左前下摆臂', result: 'bad' }] }), /只能是 normal\/abnormal\/unchecked/);
  assert.match(check('quality_check', { passed: 'yes' }), /必须是 true 或 false/);
  assert.match(check('settle_order', { paymentMethod: 'bitcoin' }), /只能是 wechat\/alipay\/cash\/card\/other/);
  assert.match(check('handover_order', { finalMileage: 1, photos: [] }), /缺少必填参数 ownerConfirmed/);
  assert.match(check('edit_case', { expectedVersion: 1.5 }), /必须是整数/);
  assert.match(check('update_teardown_items', { items: [{ part: 'a', reason: 'b', inspectTarget: 'c', extra: 1 }] }), /不支持的参数 items\[0\]\.extra/);
  assert.match(check('batch_mark_precheck_normal', {}), /缺少必填参数 scope/);
  assert.match(check('batch_mark_precheck_normal', { scope: 'safety' }), /只能是 non_safety\/all/);
  assert.equal(check('batch_mark_precheck_normal', { scope: 'all' }), '');
  assert.equal(check('save_completion', {
    checks: { torque: true, roadTest: true, projects: { l1: true } },
    roadTestDistanceKm: 3,
    roadTestResult: '正常',
    certificateIssued: false,
    certificateNote: '未购买合格证'
  }), '');
  assert.equal(check('handover_order', {
    finalMileage: 52000,
    ownerConfirmed: true,
    photos: [{ url: PHOTO('delivery'), evidenceKind: 'delivery' }]
  }), '');
});

function teardownView(overrides = {}) {
  return Object.assign({
    orderId: 'o1',
    plate: '浙A12345',
    step: 'items',
    stepLabel: '登记拆检清单',
    canEditItems: true,
    canAuthorize: true,
    canRecord: false,
    canPublish: false,
    abnormalItems: [{ name: '左前下摆臂胶套老化', bodyPart: '左前', note: '开裂' }],
    items: [
      {
        id: 'ti1',
        part: '左前下摆臂胶套',
        reason: '异响需拆检确认',
        inspectTarget: '是否开裂',
        source: 'precheck',
        result: '',
        resultLabel: '',
        finding: '',
        photos: [],
        authorizationId: '',
        authorizationStatus: '',
        editable: true,
        recordable: false
      },
      {
        id: 'ti2',
        part: '右前平衡杆球头',
        reason: '松动',
        inspectTarget: '间隙',
        source: 'manual',
        result: '',
        resultLabel: '',
        finding: '',
        photos: [],
        authorizationId: '',
        authorizationStatus: '',
        editable: true,
        recordable: false
      }
    ],
    counts: { total: 2 },
    missingResultParts: [],
    authorizations: [],
    latestReport: null
  }, overrides);
}

function teardownHarness(options = {}) {
  const calls = { saveItems: [], createAuthorization: [], saveResults: [], publishReport: 0, publishPrecheck: 0 };
  const state = {
    order: options.order || baseOrder(),
    view: options.view || teardownView()
  };
  const teardown = {
    getTeardown: async () => state.view,
    saveItems: async (orderId, payload) => {
      calls.saveItems.push(payload);
      return state.view;
    },
    createAuthorization: async (orderId, payload) => {
      calls.createAuthorization.push(payload);
      const status = payload.confirmChannel === 'staff_recorded' ? 'confirmed' : 'pending';
      state.view = Object.assign({}, state.view, {
        authorizations: [{
          id: 'da1',
          status,
          amount: payload.amount,
          feeTerms: payload.feeTerms,
          confirmChannel: status === 'confirmed' ? 'staff_recorded' : 'pending',
          parts: ['左前下摆臂胶套']
        }]
      });
      return state.view;
    },
    saveResults: async (orderId, payload) => {
      calls.saveResults.push(payload);
      return state.view;
    },
    publishReport: async () => {
      calls.publishReport += 1;
      const latest = { id: 'tr1', version: 2, summary: { total: 2 } };
      state.view = Object.assign({}, state.view, { latestReport: latest });
      return Object.assign({ id: 'tr1', version: 2, reports: [latest] }, state.view);
    }
  };
  const precheckReports = {
    publish: async () => {
      calls.publishPrecheck += 1;
      if (options.precheckReject) throw new Error('预检未完成，不能生成报告');
      state.order = Object.assign({}, state.order, { precheckReports: [{ id: 'pr1', version: 1 }] });
      return { id: 'pr1', version: 1 };
    }
  };
  return {
    state,
    calls,
    services: {
      teardownService: teardown,
      precheckReports,
      orderService: orderServiceOf(() => state.order)
    }
  };
}

test('拆检：登记清单按部位名解析移除项，授权按车位链接发起并补发检查报告', async () => {
  const harness = teardownHarness();
  const nonTeardownBasis = {
    doubt: '左前下摆臂异响来源未明，现有路试无法定性胶套内部撕裂',
    checks: [{ status: 'not_done', reasonCode: 'cannot_observe_target' }]
  };
  await assert.rejects(
    () => teardownCap.saveTeardownItems('o1', {
      items: [{ part: '左前下摆臂胶套', reason: '异响需拆检', inspectTarget: '是否开裂', source: 'precheck' }]
    }, AUTH, harness.services),
    (error) => error.code === 'NON_TEARDOWN_BASIS_REQUIRED'
  );
  const saved = await teardownCap.saveTeardownItems('o1', {
    items: [{ part: '左前下摆臂胶套', reason: '异响需拆检', inspectTarget: '是否开裂', source: 'precheck', nonTeardownBasis }],
    removeParts: ['右前平衡杆球头']
  }, AUTH, harness.services);
  assert.equal(harness.calls.saveItems.length, 1);
  assert.deepEqual(harness.calls.saveItems[0].removeIds, ['ti2']);
  assert.equal(harness.calls.saveItems[0].items[0].part, '左前下摆臂胶套');
  assert.equal(harness.calls.saveItems[0].items[0].source, 'precheck');
  assert.match(saved.receipt, /已登记拆检部位：左前下摆臂胶套/);
  assert.match(saved.receipt, /已移除 1 项/);
  assert.deepEqual(saved.cues[0], { type: 'focus', stage: 'teardown', items: ['左前下摆臂胶套'] });
  await assert.rejects(
    () => teardownCap.saveTeardownItems('o1', { removeParts: ['不存在的部位'] }, AUTH, harness.services),
    /拆检清单里找不到「不存在的部位」/
  );
  await assert.rejects(
    () => teardownCap.saveTeardownItems('o1', {}, AUTH, harness.services),
    /请说明要新增、修改还是移除/
  );

  const authorized = await teardownCap.createTeardownAuthorization('o1', {
    amountYuan: 120,
    feeTerms: '拆检后确认维修可抵扣',
    risks: '拆装可能损伤老化胶套',
    parts: ['左前下摆臂胶套']
  }, AUTH, harness.services);
  assert.equal(harness.calls.createAuthorization.length, 1);
  assert.equal(harness.calls.createAuthorization[0].amount, 12000);
  assert.deepEqual(harness.calls.createAuthorization[0].itemIds, ['ti1']);
  assert.equal(harness.calls.createAuthorization[0].confirmChannel, 'pending');
  assert.equal(harness.calls.publishPrecheck, 1, '没有检查报告时先补发布预检报告');
  assert.equal(authorized.data.status, 'pending');
  assert.equal(authorized.data.amountYuan, 120);
  assert.equal(authorized.data.ownerLink.scope, 'package');
  assert.match(authorized.data.ownerLink.path, /^\/pages\/owner\/package\/index\?token=/);
  assert.match(authorized.receipt, /等待车主通过专属链接确认/);
  assert.ok(authorized.cues.some((cue) => cue.type === 'newAuthorization'));

  const freeAuth = await teardownCap.createTeardownAuthorization('o1', {
    amountYuan: 0, feeTerms: '本次免费拆检，不收取拆检费用', risks: '拆装风险', parts: ['左前下摆臂胶套']
  }, AUTH, harness.services);
  assert.equal(freeAuth.data.amountYuan, 0, '0 元免费拆检授权支持发起');
  assert.equal(harness.calls.createAuthorization.at(-1).amount, 0);
  await assert.rejects(
    () => teardownCap.createTeardownAuthorization('o1', {
      amountYuan: -1, feeTerms: '可抵扣', risks: '拆装风险', parts: ['左前下摆臂胶套']
    }, AUTH, harness.services)
  );
  await assert.rejects(
    () => teardownCap.createTeardownAuthorization('o1', {
      amountYuan: 100, feeTerms: '可抵扣', risks: '', parts: ['左前下摆臂胶套']
    }, AUTH, harness.services),
    /请写明拆检可预见风险/
  );
});

test('拆检：检查报告未完成时不阻塞待确认授权，线下确认渠道不生成车主链接', async () => {
  const rejectedHarness = teardownHarness({ precheckReject: true });
  const pending = await teardownCap.createTeardownAuthorization('o1', {
    amountYuan: 120,
    feeTerms: '可抵扣维修费',
    risks: '拆装可能损伤旧件',
    parts: ['左前下摆臂胶套']
  }, AUTH, rejectedHarness.services);
  assert.equal(pending.ok, true);
  assert.equal(pending.data.ownerLink, null);
  assert.equal(rejectedHarness.calls.publishPrecheck, 1);

  const offline = teardownHarness();
  const recorded = await teardownCap.createTeardownAuthorization('o1', {
    amountYuan: 150,
    feeTerms: '确认维修可抵扣',
    risks: '拆装风险已当面告知',
    parts: ['左前下摆臂胶套'],
    confirmChannel: 'staff_recorded'
  }, AUTH, offline.services);
  assert.equal(offline.calls.createAuthorization[0].confirmChannel, 'staff_recorded');
  assert.equal(offline.calls.publishPrecheck, 0);
  assert.equal(recorded.data.status, 'confirmed');
  assert.equal(recorded.data.ownerLink, null);
  assert.match(recorded.receipt, /线下确认/);
  assert.ok(recorded.cues.some((cue) => cue.type === 'recordedAuthorization'));
});

test('拆检：结果按部位匹配并校验照片地址，发布报告返回车主链接', async () => {
  const harness = teardownHarness();
  const recorded = await teardownCap.saveTeardownResults('o1', {
    items: [{
      part: '左前下摆臂',
      result: 'abnormal',
      finding: '胶套开裂',
      photos: [{ url: PHOTO('teardown-1'), caption: '开裂位置' }]
    }]
  }, AUTH, harness.services);
  assert.equal(harness.calls.saveResults.length, 1);
  assert.equal(harness.calls.saveResults[0].items[0].id, 'ti1');
  assert.equal(harness.calls.saveResults[0].items[0].finding, '胶套开裂');
  assert.equal(harness.calls.saveResults[0].items[0].photos[0].url, PHOTO('teardown-1'));
  assert.match(recorded.receipt, /左前下摆臂胶套：异常/);
  assert.ok(recorded.cues.some((cue) => cue.type === 'fill' && cue.stage === 'teardown'));

  await assert.rejects(
    () => teardownCap.saveTeardownResults('o1', {
      items: [{ part: '左前下摆臂胶套', result: 'normal', photos: [{ url: 'https://evil.test/a.jpg' }] }]
    }, AUTH, harness.services),
    /照片必须先在对话框上传/
  );
  await assert.rejects(
    () => teardownCap.saveTeardownResults('o1', { items: [{ part: '不存在', result: 'normal' }] }, AUTH, harness.services),
    /找不到「不存在」/
  );

  const published = await teardownCap.publishTeardownReport('o1', AUTH, harness.services);
  assert.equal(harness.calls.publishReport, 1);
  assert.equal(published.data.reportId, 'tr1');
  assert.equal(published.data.version, 2);
  assert.equal(published.data.ownerLink.scope, 'teardown');
  assert.match(published.data.ownerLink.path, /^\/pages\/owner\/teardown\/index\?token=/);
  assert.match(published.receipt, /第 2 版/);
  assert.ok(published.cues.some((cue) => cue.type === 'publishedReport'));
});

function workOrder(overrides = {}) {
  const lines = [
    { id: 'l1', name: '更换前刹车片', qty: 1, priceCents: 32000, kind: 'repair', supplyType: 'parts', decision: 'agree' },
    { id: 'l2', name: '更换机油', qty: 1, priceCents: 20000, kind: 'repair', supplyType: 'service', decision: 'agree' }
  ];
  return baseOrder(Object.assign({
    startedAt: new Date('2026-12-22T02:30:00Z'),
    quotes: [confirmedQuote(lines)],
    photos: [
      {
        id: 'p_inspect',
        stage: 'inspect',
        url: PHOTO('old-part'),
        evidenceKind: 'old_part',
        captionStatus: 'confirmed',
        inspectionItemId: 'ii1'
      },
      {
        id: 'p_new',
        stage: 'repair',
        workId: 'w1',
        url: PHOTO('new-part'),
        evidenceKind: 'new_part',
        captionStatus: 'confirmed'
      },
      {
        id: 'p_finish',
        stage: 'repair',
        workId: 'w1',
        url: PHOTO('finish'),
        evidenceKind: 'finish',
        captionStatus: 'confirmed'
      }
    ],
    repairWorks: [{
      id: 'w1',
      quoteLineId: 'l1',
      name: '更换前刹车片',
      qty: 1,
      note: '已更换',
      actionBasis: 'confirmed_fault',
      oldPartsStatus: 'take',
      oldPartPhotoIds: ['p_inspect'],
      station: '',
      completedAt: new Date('2026-12-22T03:00:00Z'),
      completedById: 'u1'
    }]
  }, overrides));
}

function workHarness(order) {
  const calls = { assign: [], start: 0, saveWork: [], completeRepair: 0 };
  const employees = [
    { id: 'e1', name: '张师傅', status: 'active' },
    { id: 'e2', name: '李师傅', status: 'active' },
    { id: 'e3', name: '已停用师傅', status: 'disabled' },
    { id: 'e4', name: '张助理', status: 'active' }
  ];
  return {
    calls,
    services: {
      orderService: orderServiceOf(() => order),
      employeeService: { listEmployees: async () => ({ employees }) },
      workflowService: {
        assign: async (orderId, payload) => {
          calls.assign.push({ orderId, payload });
          return order;
        },
        start: async () => {
          calls.start += 1;
          return order;
        },
        completeRepair: async () => {
          calls.completeRepair += 1;
          return order;
        }
      },
      workService: {
        saveWorkEvidence: async (orderId, payload) => {
          calls.saveWork.push({ orderId, payload });
          return {
            repairWorks: [{
              id: 'w1',
              quoteLineId: payload.quoteLineId,
              name: '更换前刹车片',
              completed: !!payload.complete
            }]
          };
        }
      }
    }
  };
}

test('施工：读取状态时旧件依据支持引用预检照片，不再误报缺旧件依据', async () => {
  const harness = workHarness(workOrder());
  const state = await workCap.readWorkState('o1', AUTH, harness.services);
  assert.equal(state.projects.length, 2);
  const first = state.projects[0];
  assert.equal(first.quoteLineId, 'l1');
  assert.deepEqual(first.missing, []);
  assert.deepEqual(first.photos.map((photo) => photo.evidenceKind).sort(), ['finish', 'new_part']);
  assert.equal(first.photos.some((photo) => photo.url === PHOTO('old-part')), false, '展示仍是本项施工照片，不把检查照片列成施工照');
  assert.equal(first.work.oldPartPhotoIds[0], 'p_inspect');
  const second = state.projects[1];
  assert.ok(second.missing.includes('逐项完工确认'));
  assert.deepEqual(state.employees.map((employee) => employee.name), ['张师傅', '李师傅', '张助理']);
  assert.equal(state.canCompleteRepair, true);

  const noOldRef = workOrder();
  noOldRef.repairWorks[0].oldPartPhotoIds = [];
  const missingState = await workCap.readWorkState('o1', AUTH, workHarness(noOldRef).services);
  assert.ok(missingState.projects[0].missing.includes('旧件依据或选择无旧件'));
});

test('施工：派工按姓名/编号选在职人员，保存留证与单项完工映射完整', async () => {
  const order = workOrder({ startedAt: null });
  const harness = workHarness(order);
  const assigned = await workCap.assignRepair('o1', { name: '张师傅' }, AUTH, harness.services);
  assert.deepEqual(harness.calls.assign[0].payload, { assignedToId: 'e1' });
  assert.match(assigned.receipt, /已派工给 张师傅/);
  assert.ok(assigned.cues.some((cue) => cue.type === 'assign'));

  await assert.rejects(
    () => workCap.assignRepair('o1', { name: '张' }, AUTH, harness.services),
    /找到多位相近的施工人员/
  );
  await assert.rejects(
    () => workCap.assignRepair('o1', { name: '王师傅' }, AUTH, harness.services),
    /门店没有找到施工人员「王师傅」/
  );
  const started = await workCap.startRepair('o1', AUTH, harness.services);
  assert.equal(harness.calls.start, 1);
  assert.equal(started.data.started, true);
  assert.ok(started.cues.some((cue) => cue.type === 'start'));

  const saved = await workCap.saveWorkEvidence('o1', {
    project: '前刹车片',
    note: '拆装更换',
    actionBasis: 'confirmed_fault',
    oldPartsStatus: 'take',
    oldPartPhotoIds: ['p_inspect'],
    photos: [
      { url: PHOTO('work-new'), evidenceKind: 'new_part' },
      { url: PHOTO('work-finish'), evidenceKind: 'finish', caption: '完工照' }
    ]
  }, AUTH, harness.services);
  assert.equal(harness.calls.saveWork.length, 1);
  assert.equal(harness.calls.saveWork[0].payload.quoteLineId, 'l1');
  assert.equal(harness.calls.saveWork[0].payload.complete, false);
  assert.equal(harness.calls.saveWork[0].payload.photos.length, 2);
  assert.deepEqual(harness.calls.saveWork[0].payload.oldPartPhotoIds, ['p_inspect']);
  assert.equal('actionBasis' in harness.calls.saveWork[0].payload, false, 'Agent 传入的处理依据也不再下发');
  assert.match(saved.receipt, /尚未标记完工/);
  assert.deepEqual(saved.cues.find((cue) => cue.type === 'fill'), {
    type: 'fill', stage: 'work', item: '更换前刹车片', fields: ['photos', 'note']
  });

  const completed = await workCap.completeWorkItem('o1', {
    project: '更换前刹车片',
    photos: [{ url: PHOTO('work-finish-2'), evidenceKind: 'finish' }]
  }, AUTH, harness.services);
  assert.equal(harness.calls.saveWork[1].payload.complete, true);
  assert.match(completed.receipt, /已完工并保存施工证据/);
  assert.ok(completed.cues.some((cue) => cue.type === 'complete' && cue.item === '更换前刹车片'));

  await assert.rejects(
    () => workCap.saveWorkEvidence('o1', {
      project: '更换前刹车片',
      photos: [{ url: 'https://evil.test/a.jpg', evidenceKind: 'finish' }]
    }, AUTH, harness.services),
    /照片必须先在对话框上传/
  );
  await assert.rejects(
    () => workCap.saveWorkEvidence('o1', { project: '不存在的项目' }, AUTH, harness.services),
    /已确认报价里没有「不存在的项目」/
  );

  const submitted = await workCap.completeRepair('o1', AUTH, harness.services);
  assert.equal(harness.calls.completeRepair, 1);
  assert.equal(submitted.data.qualityStatus, 'pending');
  assert.ok(submitted.cues.some((cue) => cue.type === 'submitQuality'));
});

test('施工：留证工具支持同工位共用完工照，字段说明覆盖口吻与占位词', async () => {
  const order = workOrder({ repairWorks: [] });
  const harness = workHarness(order);
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  const saveWork = findTool(tools, 'save_work_evidence');
  assert.equal(saveWork.parameters.properties.sharedFinishPhotoId.type, 'string');
  assert.match(saveWork.parameters.properties.note.description, /技师工作记录口吻/);
  assert.match(saveWork.parameters.properties.note.description, /待补充\/请填写/);
  assert.match(saveWork.description, /oldPartPhotoIds/);
  assert.match(saveWork.description, /sharedFinishPhotoId/);
  const completeWork = findTool(tools, 'complete_work_item');
  assert.equal(completeWork.parameters.properties.sharedFinishPhotoId.type, 'string');
  assert.match(completeWork.description, /服务端会校验该项留证是否齐全/);

  await workCap.saveWorkEvidence('o1', {
    project: '更换前刹车片',
    note: '拆下旧片后更换新刹车片并复紧卡钳螺栓',
    station: '工位 1',
    sharedFinishPhotoId: 'p_finish',
    photos: []
  }, AUTH, harness.services);
  assert.equal(harness.calls.saveWork.length, 1);
  assert.equal(harness.calls.saveWork[0].payload.station, '工位 1');
  assert.equal(harness.calls.saveWork[0].payload.sharedFinishPhotoId, 'p_finish');
  assert.equal(harness.calls.saveWork[0].payload.note, '拆下旧片后更换新刹车片并复紧卡钳螺栓');
});

test('质检：合格不强制照片，项目映射复验并可按 quoteLineId 关联照片，打回返工必须写原因', async () => {
  const order = workOrder({ repairCompletedAt: new Date('2026-12-22T04:00:00Z'), qualityStatus: 'pending' });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: {
      qualityCheck: async (orderId, payload) => {
        calls.push(payload);
        return order;
      }
    }
  };
  const state = await qualityCap.readQualityState('o1', AUTH, services);
  assert.equal(state.mode, 'projects');
  assert.equal(state.projects[0].quoteLineId, 'l1');
  assert.equal(state.canQualityCheck, true);
  assert.equal(state.requiresNewPhoto, false);
  assert.deepEqual(Object.keys(state.checkLabels), ['function', 'safety', 'leak']);

  await assert.rejects(
    () => qualityCap.qualityCheck('o1', { passed: false }, AUTH, services),
    /必须填写返工原因/
  );
  const rework = await qualityCap.qualityCheck('o1', { passed: false, reason: '刹车抖动' }, AUTH, services);
  assert.deepEqual(calls[0], { passed: false, note: '', reason: '刹车抖动', photos: [], checks: {} });
  assert.equal(rework.data.qualityStatus, 'rework');
  assert.ok(rework.cues.some((cue) => cue.type === 'rework'));

  await assert.rejects(
    () => qualityCap.qualityCheck('o1', {
      passed: true,
      projects: [{ name: '更换前刹车片', result: 'passed' }],
      photos: [{ url: 'https://evil.test/a.jpg', evidenceKind: 'quality' }]
    }, AUTH, services),
    /照片必须先在对话框上传/
  );
  const passed = await qualityCap.qualityCheck('o1', {
    passed: true,
    note: '路试正常',
    projects: [
      { name: '更换前刹车片', result: 'passed' },
      { name: '更换机油', result: 'passed' }
    ],
    checks: { function: { result: 'passed' } },
    photos: [{ url: PHOTO('quality-1'), evidenceKind: 'quality', quoteLineId: 'l1' }]
  }, AUTH, services);
  const sent = calls[1];
  assert.equal(sent.passed, true);
  assert.equal(sent.projectChecks[0].quoteLineId, 'l1');
  assert.equal(sent.projectChecks[0].result, 'passed');
  assert.equal(sent.projectChecks[1].quoteLineId, 'l2');
  assert.equal(sent.projectChecks[1].result, 'passed');
  assert.equal(sent.photos[0].evidenceKind, 'quality');
  assert.equal(sent.photos[0].quoteLineId, 'l1');
  assert.equal(passed.ok, true);
  assert.match(passed.receipt, /2\/2 个施工项目复验正常/);
  assert.equal(passed.data.qualityStatus, 'passed');
  assert.ok(passed.cues.some((cue) => cue.type === 'passed'));

  await assert.rejects(
    () => qualityCap.qualityCheck('o1', {
      passed: true,
      projects: [{ name: '更换前刹车片', result: 'wrong' }],
      photos: [{ url: PHOTO('quality-2'), evidenceKind: 'quality' }]
    }, AUTH, services),
    /复验结果只能是/
  );
});

test('质检：无结构化项目时走标准三检查维度，照片可选', async () => {
  const order = baseOrder({ repairCompletedAt: new Date('2026-12-22T04:00:00Z'), qualityStatus: 'pending' });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: { qualityCheck: async (orderId, payload) => { calls.push(payload); return order; } }
  };
  const state = await qualityCap.readQualityState('o1', AUTH, services);
  assert.equal(state.mode, 'standard');
  const passed = await qualityCap.qualityCheck('o1', {
    passed: true,
    checks: {
      function: { result: 'passed' },
      safety: { result: 'passed' },
      leak: { result: 'na', note: '纯电项目无油液检查' }
    }
  }, AUTH, services);
  assert.equal(calls[0].projectChecks, undefined);
  assert.equal(calls[0].checks.leak.result, 'na');
  assert.equal(calls[0].checks.leak.note, '纯电项目无油液检查');
  assert.deepEqual(calls[0].photos, []);
  assert.equal(passed.receipt, '质检合格');
});

test('竣工：项目模式按 quoteLineId 映射勾选，合格证照片校验地址', async () => {
  const order = workOrder({ qualityStatus: 'passed' });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: { saveCompletion: async (orderId, payload) => { calls.push(payload); return order; } }
  };
  const state = await completionCap.readCompletionState('o1', AUTH, services);
  assert.equal(state.mode, 'projects');
  assert.equal(state.projects.length, 2);
  assert.equal(state.canDeclare, true);

  const saved = await completionCap.saveCompletion('o1', {
    checks: { torque: true, roadTest: true, projects: { l1: true, l2: true } },
    roadTestDistanceKm: 5,
    roadTestResult: '路试制动正常',
    inspector: '张师傅',
    certificateIssued: true,
    certificateNo: 'ZJ-001',
    certificatePhoto: { url: PHOTO('cert-1'), caption: '合格证' }
  }, AUTH, services);
  assert.equal(calls[0].checks.torque, true);
  assert.equal(calls[0].checks.roadTest, true);
  assert.deepEqual(calls[0].checks.projects, { l1: true, l2: true });
  assert.equal(calls[0].roadTestDistanceKm, 5);
  assert.equal(calls[0].certificatePhoto.url, PHOTO('cert-1'));
  assert.equal(calls[0].inspector, '张师傅');
  assert.match(saved.receipt, /已登记合格证 ZJ-001/);
  assert.ok(saved.cues.some((cue) => cue.type === 'declared'));

  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      checks: { torque: true, roadTest: true, projects: { l1: true, l2: true } },
      roadTestDistanceKm: 5,
      roadTestResult: '正常',
      certificateIssued: true,
      certificateNo: 'ZJ-002',
      certificatePhoto: { url: 'https://evil.test/cert.jpg' }
    }, AUTH, services),
    /照片必须先在对话框上传/
  );
  const unsigned = await completionCap.saveCompletion('o1', {
    checks: { torque: true, roadTest: false, projects: { l1: true, l2: true } },
    roadTestDistanceKm: 0,
    roadTestResult: '车主未同意路试',
    certificateIssued: false,
    certificateNote: '门店未购买纸质合格证'
  }, AUTH, services);
  assert.equal(calls[1].certificatePhoto, null);
  assert.equal(calls[1].certificateIssued, false);
  assert.match(unsigned.receipt, /未签发说明：门店未购买纸质合格证/);

  const noMileage = await completionCap.saveCompletion('o1', {
    checks: { torque: true, roadTest: true, projects: { l1: true, l2: true } },
    roadTestResult: '路试制动正常',
    inspector: '张师傅'
  }, AUTH, services);
  assert.equal(calls[2].roadTestDistanceKm, null);
  assert.equal(calls[2].certificateIssued, null);
  assert.match(noMileage.receipt, /已路试（未登记里程）/);
  assert.match(noMileage.receipt, /本单无需签发合格证/);
});

test('竣工：无项目工单走标准模式，仍校验里程与合格证声明', async () => {
  const order = baseOrder({ qualityStatus: 'passed' });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: { saveCompletion: async (orderId, payload) => { calls.push(payload); return order; } }
  };
  const state = await completionCap.readCompletionState('o1', AUTH, services);
  assert.equal(state.mode, 'standard');
  const saved = await completionCap.saveCompletion('o1', {
    checks: { torque: true, roadTest: false },
    roadTestDistanceKm: 0,
    roadTestResult: '未路试，车主只做常规保养',
    certificateIssued: false,
    certificateNote: '本店未签发合格证'
  }, AUTH, services);
  assert.deepEqual(calls[0].checks, { torque: true, roadTest: false, projects: {} });
  assert.equal(saved.ok, true);
});

test('竣工检验：待检验工单走合并能力，逐项映射项目检验、照片归属与一次声明，打回返工只传原因', async () => {
  const order = workOrder({
    repairCompletedAt: new Date('2026-12-22T04:00:00Z'),
    qualityStatus: 'pending'
  });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: {
      submitCompletionInspection: async (orderId, payload) => {
        calls.push(payload);
        return order;
      },
      saveCompletion: async () => {
        throw new Error('待检验工单不应走只补录竣工声明的旧接口');
      }
    }
  };
  const state = await completionCap.readCompletionState('o1', AUTH, services);
  assert.equal(state.mode, 'projects');
  assert.equal(state.canInspect, true);
  assert.equal(state.canDeclare, false);
  assert.equal(state.inspectionDone, false);
  assert.equal(state.projects.length, 2);
  assert.equal(state.projects[0].quoteLineId, 'l1');
  assert.equal(state.projects[0].name, '更换前刹车片');
  assert.equal(state.projects[1].quoteLineId, 'l2');

  const waitingOrder = baseOrder({ repairCompletedAt: null, qualityStatus: 'pending' });
  const waiting = await completionCap.readCompletionState('o1', AUTH, {
    orderService: orderServiceOf(() => waitingOrder)
  });
  assert.equal(waiting.canInspect, false);
  assert.equal(waiting.canDeclare, false);

  await assert.rejects(
    () => completionCap.saveCompletion('o1', { passed: false }, AUTH, services),
    /必须填写返工原因/
  );
  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      passed: true,
      projects: [{ name: '更换前刹车片', result: 'wrong' }],
      roadTestDistanceKm: 0,
      roadTestResult: '未路试',
      certificateIssued: false,
      certificateNote: '未购买'
    }, AUTH, services),
    /检验结果只能是 passed \/ issue \/ not_checked/
  );
  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      passed: true,
      projects: [
        { name: '更换前刹车片', result: 'passed' },
        { quoteLineId: 'l2', result: 'passed' }
      ],
      photos: [{ url: 'https://evil.test/a.jpg', evidenceKind: 'quality' }],
      checks: { projects: { l1: true, l2: true }, roadTest: false },
      roadTestDistanceKm: 0,
      roadTestResult: '未路试',
      certificateIssued: false,
      certificateNote: '未购买'
    }, AUTH, services),
    /照片必须先在对话框上传/
  );
  assert.equal(calls.length, 0);

  const passed = await completionCap.saveCompletion('o1', {
    passed: true,
    note: '逐项复验正常',
    checks: { torque: true, roadTest: false, projects: { l1: true, l2: true } },
    projects: [
      { name: '更换前刹车片', result: 'passed' },
      { quoteLineId: 'l2', result: 'passed', note: '' }
    ],
    photos: [{ url: PHOTO('quality-1'), evidenceKind: 'quality', quoteLineId: 'l1' }],
    roadTestDistanceKm: 0,
    roadTestResult: '本次未安排道路试验，静态复验正常',
    inspector: '张师傅',
    certificateIssued: false,
    certificateNote: '门店未购买纸质合格证'
  }, AUTH, services);
  const sent = calls[0];
  assert.equal(sent.passed, true);
  assert.equal(sent.note, '逐项复验正常');
  assert.deepEqual(sent.checks.projects, { l1: true, l2: true });
  assert.equal(sent.checks.torque, true);
  assert.equal(sent.checks.roadTest, false);
  assert.deepEqual(sent.projectChecks, [
    { quoteLineId: 'l1', result: 'passed', note: '' },
    { quoteLineId: 'l2', result: 'passed', note: '' }
  ]);
  assert.equal(sent.photos[0].url, PHOTO('quality-1'));
  assert.equal(sent.photos[0].evidenceKind, 'quality');
  assert.equal(sent.photos[0].quoteLineId, 'l1');
  assert.equal(sent.roadTestDistanceKm, 0);
  assert.equal(sent.certificateIssued, false);
  assert.equal(sent.certificateNote, '门店未购买纸质合格证');
  assert.equal(sent.certificatePhoto, null);
  assert.equal(passed.ok, true);
  assert.equal(passed.receipt, '竣工检验通过并已留档：2/2 个施工项目检验正常；未路试（已说明原因）；未签发说明：门店未购买纸质合格证，留存 1 张检验照片');
  assert.equal(passed.data.qualityStatus, 'passed');
  assert.equal(passed.data.declared, true);
  assert.ok(passed.cues.some((cue) => cue.type === 'passed' && cue.stage === 'completion'));
  assert.ok(passed.cues.some((cue) => cue.type === 'declared' && cue.stage === 'completion'));

  const rework = await completionCap.saveCompletion('o1', {
    passed: false,
    reason: '刹车异响未解决'
  }, AUTH, services);
  assert.deepEqual(calls[1], { passed: false, reason: '刹车异响未解决' });
  assert.equal(rework.ok, true);
  assert.match(rework.receipt, /竣工检验已打回返工：刹车异响未解决/);
  assert.equal(rework.data.passed, false);
  assert.equal(rework.data.qualityStatus, 'rework');
  assert.equal(rework.data.reworkReason, '刹车异响未解决');
  assert.ok(rework.cues.some((cue) => cue.type === 'rework' && cue.stage === 'completion'));
});

test('竣工检验：待检验标准旧单一次提交三检验维度、路试与合格证声明', async () => {
  const order = baseOrder({
    repairCompletedAt: new Date('2026-12-22T04:00:00Z'),
    qualityStatus: 'pending'
  });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: {
      submitCompletionInspection: async (orderId, payload) => {
        calls.push(payload);
        return order;
      }
    }
  };
  const state = await completionCap.readCompletionState('o1', AUTH, services);
  assert.equal(state.mode, 'standard');
  assert.equal(state.canInspect, true);

  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      passed: true,
      checks: { torque: true, roadTest: false },
      roadTestDistanceKm: 0,
      roadTestResult: '未路试，已说明原因',
      certificateIssued: false,
      certificateNote: '未购买'
    }, AUTH, services),
    /请完成「功能与路试验证」检验/
  );
  assert.equal(calls.length, 0);

  const saved = await completionCap.saveCompletion('o1', {
    passed: true,
    checks: {
      function: { result: 'passed', note: '' },
      safety: { result: 'passed', note: '' },
      leak: { result: 'na', note: '纯电项目无油液检查' },
      torque: true, roadTest: false
    },
    roadTestDistanceKm: 0,
    roadTestResult: '未路试，车主只做常规检查',
    inspector: '张师傅',
    certificateIssued: false,
    certificateNote: '门店未购买纸质合格证'
  }, AUTH, services);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].projectChecks, undefined);
  assert.equal(calls[0].checks.function.result, 'passed');
  assert.equal(calls[0].checks.safety.result, 'passed');
  assert.equal(calls[0].checks.leak.result, 'na');
  assert.equal(calls[0].checks.leak.note, '纯电项目无油液检查');
  assert.equal(calls[0].checks.torque, true);
  assert.deepEqual(calls[0].photos, []);
  assert.equal(saved.receipt, '竣工检验通过并已留档：标准检验通过；未路试（已说明原因）；未签发说明：门店未购买纸质合格证');
  assert.equal(saved.data.qualityStatus, 'passed');
  assert.equal(saved.data.declared, true);
  assert.ok(saved.cues.some((cue) => cue.type === 'declared'));
});

function settlementOrder(overrides = {}) {
  const quote = confirmedQuote([{
    id: 'l1',
    name: '更换前刹车片',
    qty: 1,
    priceCents: 48000,
    kind: 'repair',
    supplyType: 'parts',
    decision: 'agree'
  }]);
  return baseOrder(Object.assign({
    quotes: [quote],
    qualityStatus: 'passed',
    completionDeclaredAt: new Date('2026-12-22T05:00:00Z'),
    certificateIssued: false,
    certificateNote: '未购买'
  }, overrides));
}

function settlementHarness(order) {
  const calls = [];
  return {
    calls,
    services: {
      orderService: orderServiceOf(() => order),
      workflowService: {
        settle: async (orderId, payload) => {
          calls.push(payload);
          return order;
        }
      }
    }
  };
}

test('结算：读取应收元口径与诊断费候选，收款映射分并生成结清链接', async () => {
  const order = settlementOrder();
  const harness = settlementHarness(order);
  const state = await settlementCap.readSettlementState('o1', AUTH, harness.services);
  assert.equal(state.quoteTotalYuan, 480);
  assert.equal(state.dueYuan, 480);
  assert.equal(state.paidYuan, 0);
  assert.equal(state.settled, false);
  assert.deepEqual(state.diagnosisCandidates, []);
  assert.deepEqual(state.paymentMethods, ['wechat', 'alipay', 'cash', 'card', 'other']);

  const settled = await settlementCap.settleOrder('o1', {
    paymentMethod: 'cash',
    paidYuan: 480,
    confirmSettled: true
  }, AUTH, harness.services);
  const payload = harness.calls[0];
  assert.equal(payload.kind, 'repair');
  assert.equal(payload.paid, 48000);
  assert.equal(payload.inspectionDiscount, 0);
  assert.equal(payload.otherDiscount, 0);
  assert.equal(payload.paymentMethod, 'cash');
  assert.equal(payload.confirmSettled, true);
  assert.equal(settled.data.settled, true);
  assert.equal(settled.data.dueYuan, 480);
  assert.equal(settled.data.paidYuan, 480);
  assert.equal(settled.data.ownerLink.scope, 'settlement');
  assert.match(settled.data.ownerLink.path, /^\/pages\/owner\/settlement\/index\?token=/);
  assert.match(settled.receipt, /维修费已收款结清：应收 480\.00 元，实收 480\.00 元（cash）/);
  assert.ok(settled.cues.some((cue) => cue.type === 'settled'));

  await settlementCap.settleOrder('o1', {}, AUTH, harness.services);
  assert.equal(harness.calls[1].paid, 48000, '不传实收且确认结清时按应收全额');
  assert.equal(harness.calls[1].paymentMethod, 'wechat');
  await assert.rejects(
    () => settlementCap.settleOrder('o1', { confirmSettled: false }, AUTH, harness.services),
    /待收款记录需要填写实收金额/
  );
  const pending = await settlementCap.settleOrder('o1', {
    paidYuan: 200,
    confirmSettled: false
  }, AUTH, harness.services);
  assert.equal(harness.calls[2].paid, 20000);
  assert.equal(harness.calls[2].confirmSettled, false);
  assert.equal(pending.data.settled, false);
  assert.equal(pending.data.ownerLink, null);
  assert.match(pending.receipt, /已记录待收款：应收 480\.00 元，已收 200\.00 元/);
  assert.ok(pending.cues.some((cue) => cue.type === 'pendingSettlement'));

  await assert.rejects(
    () => settlementCap.settleOrder('o1', { paymentMethod: 'bitcoin' }, AUTH, harness.services),
    /收款方式只能是/
  );
});

test('结算：仅诊断/拆检费按已确认授权金额结算并保留说明', async () => {
  const order = baseOrder({
    quotes: [],
    diagnosticAuthorizations: [{
      id: 'da1',
      kind: 'disassembly',
      status: 'confirmed',
      amountCents: 12000,
      feeTerms: '确认维修可抵扣',
      confirmChannel: 'face'
    }]
  });
  const harness = settlementHarness(order);
  const state = await settlementCap.readSettlementState('o1', AUTH, harness.services);
  assert.equal(state.diagnosisCandidates.length, 1);
  assert.equal(state.diagnosisCandidates[0].source, 'authorization');
  assert.equal(state.diagnosisCandidates[0].amountYuan, 120);
  assert.equal(state.diagnosisCandidates[0].authorizationId, 'da1');

  const settled = await settlementCap.settleOrder('o1', {
    kind: 'diagnosis_only',
    diagnosticAuthorizationId: 'da1',
    paidYuan: 120,
    note: '车主放弃维修，车辆已复原'
  }, AUTH, harness.services);
  const payload = harness.calls[0];
  assert.equal(payload.kind, 'diagnosis_only');
  assert.equal(payload.diagnosticAuthorizationId, 'da1');
  assert.equal(payload.paid, 12000);
  assert.equal(payload.note, '车主放弃维修，车辆已复原');
  assert.match(settled.receipt, /诊断\/拆检费已收款结清：应收 120\.00 元，实收 120\.00 元/);

  await assert.rejects(
    () => settlementCap.settleOrder('o1', {
      kind: 'diagnosis_only',
      diagnosticAuthorizationId: 'missing',
      paidYuan: 120
    }, AUTH, harness.services),
    /已确认的深度诊断\/拆检授权|请选择/
  );
});

function deliveryOrder(overrides = {}) {
  const quote = confirmedQuote([{ id: 'l1', name: '更换前刹车片', qty: 1, priceCents: 48000 }]);
  return baseOrder(Object.assign({
    quotes: [quote],
    qualityStatus: 'passed',
    completionDeclaredAt: new Date('2026-12-22T05:00:00Z'),
    certificateIssued: true,
    certificateNo: 'ZJ-001',
    finalChecks: { mode: 'standard', torque: true, roadTest: true },
    settlement: {
      kind: 'repair',
      status: 'settled',
      quoteTotalCents: 48000,
      inspectionDiscountCents: 0,
      otherDiscountCents: 0,
      dueCents: 48000,
      paidCents: 48000,
      paymentMethod: 'wechat'
    },
    cases: [{ id: 'c1' }]
  }, overrides));
}

test('交车：读取门槛与阻碍，交车映射照片/旧件/车主确认并带回案例草稿', async () => {
  const order = deliveryOrder();
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    deliveryService: {
      handover: async (orderId, payload) => {
        calls.push(payload);
        return { caseDraftId: 'case_new' };
      }
    }
  };
  const state = await deliveryCap.readDeliveryState('o1', AUTH, services);
  assert.deepEqual(state.blockers, []);
  assert.equal(state.canHandover, true);
  assert.equal(state.caseDraftId, 'c1');
  assert.deepEqual(state.confirmedItems, ['更换前刹车片']);
  assert.equal(state.photoKinds.join(','), 'delivery,dashboard,belongings');

  const result = await deliveryCap.handover('o1', {
    oldParts: 'take',
    cleaned: true,
    settled: true,
    finalMileage: 52345,
    fuelLevel: '半箱',
    pendingConfirmed: true,
    warrantyConfirmed: true,
    ownerConfirmed: true,
    warrantyNote: '质保 6 个月或 5000 公里',
    sectionsConfirmed: true,
    photos: [{ url: PHOTO('delivery-1'), evidenceKind: 'delivery', caption: '交车照' }]
  }, AUTH, services);
  const payload = calls[0];
  assert.equal(payload.oldParts, 'take');
  assert.equal(payload.finalMileage, 52345);
  assert.equal(payload.ownerConfirmed, true);
  assert.equal(payload.warrantyNote, '质保 6 个月或 5000 公里');
  assert.equal(payload.sectionsConfirmed, true);
  assert.equal(payload.photos.length, 1);
  assert.equal(payload.photos[0].evidenceKind, 'delivery');
  assert.equal(result.data.caseDraftId, 'case_new');
  assert.equal(result.data.delivered, true);
  assert.match(result.receipt, /交车完成（1 张交接照片），案例草稿已生成/);
  assert.ok(result.cues.some((cue) => cue.type === 'delivered'));

  await assert.rejects(
    () => deliveryCap.handover('o1', { ownerConfirmed: true, finalMileage: 52345, photos: [] }, AUTH, services),
    /至少需要一张本次最终车况或交接照片/
  );
  await assert.rejects(
    () => deliveryCap.handover('o1', {
      ownerConfirmed: true,
      finalMileage: 52345,
      photos: [{ url: PHOTO('delivery-2'), evidenceKind: 'report' }]
    }, AUTH, services),
    /照片用途只能是 delivery\/dashboard\/belongings/
  );
  await assert.rejects(
    () => deliveryCap.handover('o1', {
      ownerConfirmed: true,
      finalMileage: 52345,
      photos: [{ url: 'https://evil.test/a.jpg', evidenceKind: 'delivery' }]
    }, AUTH, services),
    /照片必须先在对话框上传/
  );
});

test('交车：仅诊断结算跳过维修门槛，旧件固定为无旧件', async () => {
  const order = baseOrder({
    quotes: [],
    qualityStatus: '',
    completionDeclaredAt: null,
    certificateIssued: null,
    settlement: {
      kind: 'diagnosis_only',
      status: 'settled',
      quoteTotalCents: 12000,
      dueCents: 12000,
      paidCents: 12000,
      inspectionDiscountCents: 0,
      otherDiscountCents: 0
    }
  });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    deliveryService: {
      handover: async (orderId, payload) => {
        calls.push(payload);
        return { id: 'o1' };
      }
    }
  };
  const state = await deliveryCap.readDeliveryState('o1', AUTH, services);
  assert.equal(state.diagnosisOnly, true);
  assert.equal(state.derivedOldParts, 'none');
  assert.deepEqual(state.blockers, []);
  const result = await deliveryCap.handover('o1', {
    finalMileage: 52010,
    ownerConfirmed: true,
    photos: [{ url: PHOTO('delivery-diag'), evidenceKind: 'delivery' }]
  }, AUTH, services);
  assert.equal(calls[0].oldParts, 'none');
  assert.equal(calls[0].cleaned, true, '诊断提车单随车主确认记为已复原');
  assert.equal(result.data.diagnosisOnly, true);
  assert.match(result.receipt, /车主现场提车确认/);
  assert.equal(result.data.caseDraftId, '');
});

function caseItem(overrides = {}) {
  return Object.assign({
    id: 'c1',
    orderId: 'o1',
    status: 'draft',
    displayStatus: '草稿',
    editable: true,
    readOnly: false,
    contentVersion: 2,
    summaryVersion: 3,
    summarySaveRequired: false,
    reviewStatus: 'stale',
    reviewStatusText: '',
    qualityScore: 80,
    qualityThreshold: 70,
    qualityPassed: true,
    privacyPassed: false,
    privacyBlockReasons: [],
    completenessTips: [],
    publishConfirmed: false,
    title: '刹车异响更换前刹车片',
    summary: '检测确认前刹车片磨损到极限，更换后路试正常。',
    questionSlug: 'brake',
    questionTitle: '刹车异响',
    serviceName: '更换前刹车片',
    symptom: '低速刹车异响',
    solution: '更换前刹车片并路试',
    sections: [{ key: 'finding', title: '检测', body: '拆检发现前刹车片磨损' }],
    images: [{ id: 'i1', sourcePhotoId: 'p1', caption: '旧件', excluded: false, sectionKey: 'finding' }],
    evidenceGroups: [],
    latestReviewBatchId: ''
  }, overrides);
}

function caseHarness(options = {}) {
  let current = options.item || caseItem();
  const calls = { edit: [], confirm: [], publish: [], review: [] };
  const services = {
    orderService: orderServiceOf(() => options.order || baseOrder({ cases: [{ id: 'c1' }] })),
    caseService: {
      getCase: async (id, storeId) => current,
      edit: async (id, auth, payload) => {
        calls.edit.push(payload);
        current = Object.assign({}, current, {
          contentVersion: current.contentVersion + 1,
          title: payload.title !== undefined ? payload.title : current.title,
          reviewStatus: 'stale'
        });
        return current;
      },
      confirmPublication: async (id, auth, payload) => {
        calls.confirm.push(payload);
        current = Object.assign({}, current, { publishConfirmed: true });
        return current;
      },
      publish: async (id, auth, payload) => {
        calls.publish.push(payload);
        current = Object.assign({}, current, { status: 'published', reviewStatus: 'passed' });
        return current;
      }
    },
    caseReviewService: {
      startReview: async (id, auth, payload) => {
        calls.review.push(payload);
        if (options.reviewResult === 'failed') {
          current = Object.assign({}, current, { reviewStatus: 'failed' });
          return {
            id: 'b_fail',
            status: 'failed',
            contentVersion: payload.expectedVersion,
            errorCode: 'CASE_RISK',
            errorMessage: '正文包含车主手机号',
            completedAt: new Date('2026-12-22T06:00:00Z')
          };
        }
        current = Object.assign({}, current, { reviewStatus: 'passed' });
        return {
          id: 'b_pass',
          status: 'passed',
          contentVersion: payload.expectedVersion,
          completedAt: new Date('2026-12-22T06:00:00Z')
        };
      }
    }
  };
  return { calls, services, getCurrent: () => current };
}

test('案例：读取草稿摘要，编辑按版本保存并映射正文与图片', async () => {
  const harness = caseHarness();
  const state = await caseCap.readCaseState('o1', {}, AUTH, harness.services);
  assert.equal(state.id, 'c1');
  assert.equal(state.contentVersion, 2);
  assert.equal(state.title, '刹车异响更换前刹车片');
  assert.deepEqual(state.sections[0], {
    key: 'finding',
    title: '检测',
    body: '拆检发现前刹车片磨损',
    source: '',
    reviewed: false
  });
  assert.equal(state.images[0].id, 'i1');

  const noCaseServices = Object.assign({}, harness.services, {
    orderService: orderServiceOf(() => baseOrder())
  });
  await assert.rejects(
    () => caseCap.readCaseState('o1', {}, AUTH, noCaseServices),
    /本单还没有案例草稿/
  );

  await assert.rejects(
    () => caseCap.editCase('o1', { title: '新标题' }, AUTH, harness.services),
    /expectedVersion/
  );
  await assert.rejects(
    () => caseCap.editCase('o1', { expectedVersion: 2 }, AUTH, harness.services),
    /请说明要修改案例的哪些内容/
  );
  const edited = await caseCap.editCase('o1', {
    expectedVersion: 2,
    title: '新标题：更换前刹车片',
    sections: [{ key: 'finding', title: '检测过程', body: '更新后的正文' }],
    images: [{ id: 'i1', caption: '旧件对比', excluded: false, sortOrder: 0 }]
  }, AUTH, harness.services);
  assert.equal(harness.calls.edit.length, 1);
  assert.equal(harness.calls.edit[0].expectedVersion, 2);
  assert.equal(harness.calls.edit[0].sections[0].key, 'finding');
  assert.equal(harness.calls.edit[0].images[0].caption, '旧件对比');
  assert.equal(edited.data.contentVersion, 3);
  assert.match(edited.receipt, /已保存为 v3/);
  assert.ok(edited.cues.some((cue) => cue.type === 'fill' && cue.stage === 'case'));
});

test('案例：检测未通过返回失败原因，通过后按版本确认并发布', async () => {
  const failing = caseHarness({ reviewResult: 'failed' });
  const failed = await caseCap.runCaseReview('o1', { expectedVersion: 2 }, AUTH, failing.services);
  assert.equal(failing.calls.review[0].expectedVersion, 2);
  assert.equal(failed.ok, false);
  assert.equal(failed.receipt, '');
  assert.match(failed.error, /正文包含车主手机号/);
  assert.equal(failed.data.id, 'b_fail');
  assert.equal(failed.data.case.reviewStatus, 'failed');

  const passing = caseHarness();
  const passed = await caseCap.runCaseReview('o1', { expectedVersion: 2 }, AUTH, passing.services);
  assert.equal(passed.ok, true);
  assert.match(passed.receipt, /全部检测通过/);
  assert.equal(passed.data.case.reviewStatus, 'passed');

  const confirmed = await caseCap.confirmCasePublication('o1', { expectedVersion: 2 }, AUTH, passing.services);
  assert.deepEqual(passing.calls.confirm[0], { expectedVersion: 2 });
  assert.match(confirmed.receipt, /已确认公开案例 v2/);
  assert.equal(confirmed.data.publishConfirmed, true);
  assert.ok(confirmed.cues.some((cue) => cue.type === 'confirmed'));

  const published = await caseCap.publishCase('o1', { expectedVersion: 2 }, AUTH, passing.services);
  assert.deepEqual(passing.calls.publish[0], { expectedVersion: 2 });
  assert.equal(published.data.status, 'published');
  assert.match(published.receipt, /已公开发布/);
  assert.ok(published.cues.some((cue) => cue.type === 'published'));

  await assert.rejects(
    () => caseCap.runCaseReview('o1', {}, AUTH, passing.services),
    /expectedVersion/
  );
});

test('报价：预检未完成强行发出时，检查报告发布失败不阻断强制报价路径', async () => {
  const order = baseOrder({ precheckCompletedAt: null });
  const drafts = new Map();
  const saved = [];
  const services = {
    orderService: orderServiceOf(() => order),
    precheckReports: {
      publish: async () => {
        throw new Error('请先完成预检，再生成检查报告');
      }
    },
    quoteService: {
      validateFeeSplits: () => {},
      saveAndIssue: async (orderId, payload) => {
        saved.push(payload);
        return { quotes: [{ id: 'q_forced', kind: 'main', status: 'sent', version: 1 }] };
      }
    },
    ownerAccess: {
      createOwnerToken: () => ({ scope: 'quote', path: '/pages/owner/quote/index?token=t', expiresIn: 3600 })
    },
    draftStore: {
      readDraft: async (ctx, query) => {
        const row = drafts.get(`${query.orderId}|${query.node}`);
        return row ? { data: row.data, revision: row.revision, updatedAt: row.updatedAt } : { data: null, revision: 0, updatedAt: null };
      },
      saveDraft: async (ctx, input) => {
        const key = `${input.orderId}|${input.node}`;
        const previous = drafts.get(key);
        const row = {
          orderId: input.orderId,
          node: input.node,
          data: JSON.parse(JSON.stringify(input.data)),
          revision: (previous ? previous.revision : 0) + 1,
          updatedAt: new Date('2026-12-22T07:00:00Z')
        };
        drafts.set(key, row);
        return row;
      },
      clearDraft: async (ctx, query) => {
        drafts.delete(`${query.orderId}|${query.node}`);
      }
    }
  };

  await quoteCap.addQuoteLines('o1', {
    lines: [{ name: '更换前刹车片', priceYuan: 480 }]
  }, AUTH, services, { secret: 'sec', messageId: 'm_q' });
  await assert.rejects(
    () => quoteCap.issueQuote('o1', {}, AUTH, services),
    /请先完成预检再发出报价/
  );
  assert.equal(saved.length, 0);

  const issued = await quoteCap.issueQuote('o1', { forceWithoutPrecheck: true }, AUTH, services);
  assert.equal(issued.ok, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].forceWithoutPrecheck, true);
  assert.equal(issued.data.quoteId, 'q_forced');
  assert.match(issued.receipt, /检测报价单已生成（1 项，合计 480 元），还没发给车主/);
  assert.match(issued.receipt, /发送给微信车主/);
  assert.equal(issued.data.ownerLink.path, '/pages/owner/quote/index?token=t');
  assert.equal(drafts.size, 0);
});

test('报价：深度诊断/拆检费可直接填写理由/范围/方法、价格与约定，也可关联已确认授权', async () => {
  const FEE_TERMS = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费';
  const order = baseOrder({
    precheckCompletedAt: new Date('2026-12-22T01:00:00Z'),
    teardownItems: [{ id: 'ti_scope1', orderId: 'o1', part: '左前轮毂轴承座', reason: '左前轮异响未定位', inspectTarget: '轮毂轴承间隙', authorizationId: '' }],
    diagnosticAuthorizations: [
      {
        id: 'da_confirmed',
        status: 'confirmed',
        kind: 'deep_diagnosis',
        amountCents: 20000,
        feeTerms: FEE_TERMS,
        scopeReason: '左前刹车分泵异响，需拆检确认',
        risks: '拆检后可能需要更换分泵',
        confirmedAt: new Date('2026-12-22T02:00:00Z')
      },
      {
        id: 'da_pending',
        status: 'pending',
        kind: 'deep_diagnosis',
        amountCents: 20000,
        feeTerms: FEE_TERMS,
        scopeReason: '右前轮异响',
        risks: '拆检后可能发现球头松动'
      }
    ]
  });
  const drafts = new Map();
  const saved = [];
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: {
      validateFeeSplits: () => {},
      resolveInspectionAuthorization,
      saveAndIssue: async (orderId, payload) => {
        saved.push(payload);
        return {
          quotes: [{
            id: 'q_inspection',
            kind: payload.kind,
            status: 'sent',
            version: 1,
            lines: payload.lines.map((line, index) => Object.assign({ id: `ql_${index}` }, line))
          }]
        };
      }
    },
    ownerAccess: {
      createOwnerToken: () => ({ scope: 'quote', path: '/pages/owner/quote/index?token=t', expiresIn: 3600 })
    },
    draftStore: {
      readDraft: async (ctx, query) => {
        const row = drafts.get(`${query.orderId}|${query.node}`);
        return row ? { data: row.data, revision: row.revision, updatedAt: row.updatedAt } : { data: null, revision: 0, updatedAt: null };
      },
      saveDraft: async (ctx, input) => {
        const key = `${input.orderId}|${input.node}`;
        const previous = drafts.get(key);
        const row = {
          orderId: input.orderId,
          node: input.node,
          data: JSON.parse(JSON.stringify(input.data)),
          revision: (previous ? previous.revision : 0) + 1,
          updatedAt: new Date('2026-12-23T07:00:00Z')
        };
        drafts.set(key, row);
        return row;
      },
      clearDraft: async (ctx, query) => {
        drafts.delete(`${query.orderId}|${query.node}`);
      }
    }
  };

  const state = await quoteCap.readQuoteState('o1', AUTH, services);
  assert.equal(state.confirmedAuthorizations.length, 1);
  assert.equal(state.confirmedAuthorizations[0].id, 'da_confirmed');
  assert.equal(state.confirmedAuthorizations[0].amountYuan, 200);
  assert.equal(state.confirmedAuthorizations[0].feeTerms, FEE_TERMS);

  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', {}, AUTH, services),
    (error) => error.code === 'QUOTE_SCOPE_ITEMS_REQUIRED'
  );
  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', { priceYuan: 180, feeTerms: FEE_TERMS, note: '旧式只传文字说明' }, AUTH, services),
    (error) => error.code === 'QUOTE_SCOPE_ITEMS_REQUIRED'
  );
  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', { itemIds: ['ti_fake'] }, AUTH, services),
    /不存在/
  );
  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', { authorizationId: 'da_unknown' }, AUTH, services),
    /不存在或不属于本单/
  );
  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', { authorizationId: 'da_pending' }, AUTH, services),
    /还没有得到车主确认/
  );

  // 允许把部位范围先写进拆检费草稿；金额与收取约定只认明确给出的内容，未给则留空待补齐。
  const scopeOnly = await quoteCap.setDetectionFee('o1', {
    itemIds: ['ti_scope1'],
    note: '预检未能定位左前轮异响，需拆下左前轮检查轮毂轴承、半轴外球笼与制动盘片间隙'
  }, AUTH, services);
  assert.equal(scopeOnly.ok, true);
  assert.equal(scopeOnly.data.inspectionFee.priceYuan, 0);
  assert.equal(scopeOnly.data.inspectionFee.feeTerms, '');
  assert.match(scopeOnly.receipt, /未擅自定价/);
  await assert.rejects(
    () => quoteCap.issueQuote('o1', { forceWithoutPrecheck: true }, AUTH, services),
    /「深度诊断\/拆检费」金额还未填写/
  );

  // 补金额但未给约定时保留提示约定未选；再补约定后收齐。
  const priceOnly = await quoteCap.setDetectionFee('o1', { itemIds: ['ti_scope1'], priceYuan: 180 }, AUTH, services);
  assert.equal(priceOnly.data.inspectionFee.priceYuan, 180);
  assert.equal(priceOnly.data.inspectionFee.feeTerms, '');
  assert.match(priceOnly.receipt, /收取约定未填/);
  await assert.rejects(
    () => quoteCap.issueQuote('o1', { forceWithoutPrecheck: true }, AUTH, services),
    /收取约定/
  );

  const directNote = '拆检左前轮异响，检查分泵活塞是否卡滞，需拆下前轮';
  const direct = await quoteCap.setDetectionFee('o1', {
    itemIds: ['ti_scope1'],
    priceYuan: 180,
    feeTerms: FEE_TERMS,
    note: directNote
  }, AUTH, services, { secret: 'sec', messageId: 'm0' });
  assert.equal(direct.ok, true);
  assert.match(direct.receipt, /深度诊断\/拆检费.*180 元/);
  assert.equal(direct.data.diagnosticAuthorizationId, '');
  assert.equal(direct.data.lines[0].kind, 'inspection');
  assert.equal(direct.data.lines[0].priceYuan, 180);
  assert.equal(direct.data.lines[0].feeTerms, FEE_TERMS);
  assert.ok(Array.isArray(direct.data.lines[0].itemIds) && direct.data.lines[0].itemIds[0] === 'ti_scope1');
  assert.equal(drafts.get('o1|quote').data.main.diagnosticAuthorizationId, '');

  const set = await quoteCap.setDetectionFee('o1', { authorizationId: 'da_confirmed' }, AUTH, services, { secret: 'sec', messageId: 'm1' });
  assert.equal(set.ok, true);
  assert.match(set.receipt, /深度诊断\/拆检费.*200 元/);
  assert.equal(set.data.kind, 'main');
  assert.equal(set.data.diagnosticAuthorizationId, 'da_confirmed');
  assert.equal(set.data.lines.length, 1);
  assert.equal(set.data.lines[0].kind, 'inspection');
  assert.equal(set.data.lines[0].name, '深度诊断/拆检费');
  assert.equal(set.data.lines[0].priceYuan, 200);
  assert.equal(set.data.lines[0].feeTerms, FEE_TERMS);
  assert.equal(set.data.lines[0].note, '左前刹车分泵异响，需拆检确认');
  assert.equal(set.data.totalYuan, 200);
  assert.equal(drafts.get('o1|quote').data.main.diagnosticAuthorizationId, 'da_confirmed');

  await assert.rejects(
    () => quoteCap.updateQuoteLine('o1', { target: '深度诊断/拆检费', priceYuan: 100 }, AUTH, services),
    /set_detection_fee/
  );

  const added = await quoteCap.addQuoteLines('o1', {
    lines: [{ name: '左前刹车分泵拆装检修', priceYuan: 150, supplyType: 'service', note: '卡钳导向销清理润滑' }]
  }, AUTH, services, { secret: 'sec', messageId: 'm2' });
  assert.equal(added.data.lines.length, 2);
  assert.equal(added.data.lines[0].kind, 'inspection');
  assert.equal(added.data.lines[1].name, '左前刹车分泵拆装检修');
  assert.equal(added.data.totalYuan, 350);

  const removed = await quoteCap.removeQuoteLine('o1', { target: '深度诊断/拆检费' }, AUTH, services, { secret: 'sec', messageId: 'm3' });
  assert.equal(removed.data.lines.length, 1);
  assert.equal(removed.data.diagnosticAuthorizationId, '');
  assert.equal(removed.data.totalYuan, 150);
  const reset = await quoteCap.setDetectionFee('o1', { authorizationId: 'da_confirmed' }, AUTH, services, { secret: 'sec', messageId: 'm4' });
  assert.equal(reset.data.lines.length, 2);
  assert.equal(reset.data.lines[0].kind, 'inspection');
  assert.equal(reset.data.totalYuan, 350);

  const draftRow = drafts.get('o1|quote');
  const originalPrice = draftRow.data.main.lines[0].price;
  draftRow.data.main.lines[0].price = 19900;
  await assert.rejects(
    () => quoteCap.issueQuote('o1', {}, AUTH, services),
    /与事前授权金额一致/
  );
  draftRow.data.main.lines[0].price = originalPrice;

  const issued = await quoteCap.issueQuote('o1', {}, AUTH, services);
  assert.equal(issued.ok, true);
  assert.equal(issued.receipt, '检测报价单已生成（2 项，合计 350 元），还没发给车主；请在报价页或工单详情点「发送给微信车主」或复制路径发给车主本人逐项确认');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].diagnosticAuthorizationId, 'da_confirmed');
  assert.equal(saved[0].lines.length, 2);
  assert.equal(saved[0].lines[0].kind, 'inspection');
  assert.equal(saved[0].lines[0].name, '深度诊断/拆检费');
  assert.equal(saved[0].lines[0].price, 20000);
  assert.equal(saved[0].lines[0].feeTerms, FEE_TERMS);
  assert.equal(saved[0].lines[0].evidence.note, '左前刹车分泵异响，需拆检确认');
  assert.equal(saved[0].lines[1].kind, 'repair');
  assert.equal(saved[0].lines[1].price, 15000);
  assert.equal(drafts.size, 0);

  drafts.set('o1|quote', {
    revision: 9,
    updatedAt: new Date('2026-12-23T08:00:00Z'),
    data: {
      main: {
        lines: [{
          id: 'dl_inspection_fee',
          kind: 'inspection',
          name: '深度诊断/拆检费',
          qty: 1,
          price: 20000,
          feeTerms: FEE_TERMS,
          evidence: { photoId: '', note: '检查左前分泵卡滞' }
        }],
        changeReason: '',
        diagnosticAuthorizationId: ''
      },
      supplement: { lines: [], changeReason: '', diagnosticAuthorizationId: '' }
    }
  });
  const draftIssued = await quoteCap.issueQuote('o1', {}, AUTH, services);
  assert.equal(draftIssued.ok, true);
  assert.match(draftIssued.receipt, /检测报价单已生成（1 项，合计 200 元）/);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].diagnosticAuthorizationId, '');
  assert.equal(saved[1].lines[0].evidence.note, '检查左前分泵卡滞');
  assert.equal(drafts.size, 0);
});

test('报价：车主确认按逐项决定汇总，已确认拆检授权标 preauthorized 且未同意的检测费不计入同意金额', async () => {
  const FEE_TERMS = '检测费可抵扣后续维修费';
  const withAuth = baseOrder({
    quotes: [{
      id: 'q_auth',
      kind: 'main',
      status: 'confirmed',
      version: 1,
      diagnosticAuthorizationId: 'da_confirmed',
      totalCents: 35000,
      lines: [
        {
          id: 'ql_inspection',
          kind: 'inspection',
          name: '深度诊断/拆检费',
          qty: 1,
          priceCents: 20000,
          feeTerms: FEE_TERMS,
          decision: 'agree'
        },
        {
          id: 'ql_repair',
          kind: 'repair',
          name: '左前刹车分泵拆装检修',
          qty: 1,
          priceCents: 15000,
          decision: 'defer',
          decisionNote: '本次先观察'
        }
      ]
    }],
    diagnosticAuthorizations: [{
      id: 'da_confirmed',
      status: 'confirmed',
      kind: 'deep_diagnosis',
      amountCents: 20000,
      feeTerms: FEE_TERMS,
      scopeReason: '左前刹车分泵异响',
      risks: '拆检后可能需要更换分泵'
    }]
  });
  const servicesFor = (order) => ({
    orderService: orderServiceOf(() => order),
    quoteService: { validateFeeSplits: () => {}, resolveInspectionAuthorization },
    draftStore: {
      readDraft: async () => ({ data: null, revision: 0, updatedAt: null }),
      saveDraft: async () => ({ revision: 1 }),
      clearDraft: async () => {}
    }
  });

  const state = await quoteCap.readQuoteState('o1', AUTH, servicesFor(withAuth));
  assert.equal(state.mainQuote.totalYuan, 350);
  assert.equal(state.mainQuote.agreedTotalYuan, 200);
  assert.deepEqual(state.mainQuote.decisionSummary, { agree: 1, defer: 1, reject: 0, pending: 0 });
  assert.equal(state.mainQuote.lines[0].preauthorized, true);
  assert.equal(state.mainQuote.lines[0].decision, 'agree');
  assert.equal(state.mainQuote.lines[1].preauthorized, false);
  assert.equal(state.mainQuote.lines[1].decision, 'defer');
  assert.equal(state.mainQuote.lines[1].decisionNote, '本次先观察');
  assert.match(state.hint, /不能只看 status=confirmed 就当全部同意/);
  const emptyState = await quoteCap.readQuoteState('o1', AUTH, servicesFor(baseOrder()));
  assert.match(emptyState.hint, /未关联已确认授权的拆检费车主可选择同意、暂缓或不做/);
  assert.match(emptyState.hint, /不能只看 status=confirmed 就当作每项都同意/);

  const summary = orderSummary(withAuth);
  assert.equal(summary.mainQuoteAgreedTotalYuan, 200);
  assert.deepEqual(summary.mainQuoteDecisionSummary, { agree: 1, defer: 1, reject: 0, pending: 0 });

  const deferredInspection = baseOrder({
    quotes: [{
      id: 'q_deferred',
      kind: 'main',
      status: 'confirmed',
      version: 1,
      diagnosticAuthorizationId: '',
      totalCents: 35000,
      lines: [
        {
          id: 'ql_inspection',
          kind: 'inspection',
          name: '深度诊断/拆检费',
          qty: 1,
          priceCents: 20000,
          feeTerms: FEE_TERMS,
          decision: 'defer',
          decisionNote: '暂缓拆检'
        },
        {
          id: 'ql_repair',
          kind: 'repair',
          name: '左前刹车分泵拆装检修',
          qty: 1,
          priceCents: 15000,
          decision: 'agree'
        }
      ]
    }]
  });
  const deferredState = await quoteCap.readQuoteState('o1', AUTH, servicesFor(deferredInspection));
  assert.equal(deferredState.mainQuote.lines[0].preauthorized, false);
  assert.equal(deferredState.mainQuote.lines[0].decision, 'defer');
  assert.equal(deferredState.mainQuote.lines[1].decision, 'agree');
  assert.equal(deferredState.mainQuote.agreedTotalYuan, 150);
  assert.deepEqual(deferredState.mainQuote.decisionSummary, { agree: 1, defer: 1, reject: 0, pending: 0 });
});

test('报价：车主链接生成失败时回执明确还没发给车主并返回空链接', async () => {
  const order = baseOrder();
  const drafts = new Map();
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: {
      validateFeeSplits: () => {},
      saveAndIssue: async () => ({
        quotes: [{ id: 'q_no_link', kind: 'main', status: 'sent', version: 1 }]
      })
    },
    ownerAccess: {
      createOwnerToken: () => {
        throw new Error('owner token secret missing');
      }
    },
    draftStore: {
      readDraft: async (_ctx, query) => {
        const row = drafts.get(`${query.orderId}|${query.node}`);
        return row ? { data: row.data, revision: row.revision, updatedAt: row.updatedAt } : { data: null, revision: 0, updatedAt: null };
      },
      saveDraft: async (_ctx, input) => {
        const key = `${input.orderId}|${input.node}`;
        const previous = drafts.get(key);
        const row = {
          orderId: input.orderId,
          node: input.node,
          data: JSON.parse(JSON.stringify(input.data)),
          revision: (previous ? previous.revision : 0) + 1,
          updatedAt: new Date('2026-12-23T07:00:00Z')
        };
        drafts.set(key, row);
        return row;
      },
      clearDraft: async (_ctx, query) => {
        drafts.delete(`${query.orderId}|${query.node}`);
      }
    }
  };
  await quoteCap.addQuoteLines('o1', {
    lines: [{ name: '更换前刹车片', priceYuan: 480 }]
  }, AUTH, services, { secret: 'sec', messageId: 'm_q' });
  const issued = await quoteCap.issueQuote('o1', {}, AUTH, services);
  assert.equal(issued.ok, true);
  assert.equal(issued.data.ownerLink, null);
  assert.match(issued.receipt, /检测报价单已生成（1 项，合计 480 元），但车主确认链接生成失败；还没发给车主/);
  assert.match(issued.receipt, /发送车主本人确认/);
  assert.equal(drafts.size, 0);
});

test('报价：增项不能设置深度诊断/拆检费', async () => {
  const FEE_TERMS = '检测费可抵扣后续维修费。如果车主拒绝后续维修，则检测费需单独支付。如果没有检测出问题，不收取检测费';
  const order = baseOrder({
    quotes: [confirmedQuote([{ name: '左前刹车分泵拆装检修', priceCents: 15000, supplyType: 'service' }])],
    diagnosticAuthorizations: [{
      id: 'da1',
      status: 'confirmed',
      kind: 'deep_diagnosis',
      amountCents: 20000,
      feeTerms: FEE_TERMS,
      scopeReason: '拆检确认',
      risks: '拆检风险'
    }]
  });
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: { validateFeeSplits: () => {}, resolveInspectionAuthorization },
    draftStore: {
      readDraft: async () => ({ data: null, revision: 0, updatedAt: null }),
      saveDraft: async () => ({ revision: 1 }),
      clearDraft: async () => {}
    }
  };
  await assert.rejects(
    () => quoteCap.setDetectionFee('o1', { kind: 'supplement', authorizationId: 'da1' }, AUTH, services),
    /新增报价不能包含「深度诊断\/拆检费」/
  );
});

test('报价能力：检测/检查类名称不能加入或改名，旧草稿中的检测行会被隐藏', async () => {
  const order = baseOrder();
  const saved = [];
  const drafts = new Map();
  drafts.set('o1|quote', {
    revision: 3,
    updatedAt: new Date('2026-12-23T08:00:00Z'),
    data: {
      main: {
        lines: [
          { id: 'dl_check', kind: 'repair', name: '灯光检查', qty: 1, price: 5000, supplyType: 'service' },
          { id: 'dl_ok', kind: 'repair', name: '更换前刹车片', qty: 1, price: 15000, supplyType: 'service' }
        ],
        changeReason: '',
        diagnosticAuthorizationId: ''
      },
      supplement: { lines: [], changeReason: '', diagnosticAuthorizationId: '' }
    }
  });
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: { validateFeeSplits: () => {}, resolveInspectionAuthorization },
    draftStore: {
      readDraft: async (_ctx, { orderId }) => drafts.get(`${orderId}|quote`) || { data: null, revision: 0, updatedAt: null },
      saveDraft: async (_ctx, payload) => {
        saved.push(payload);
        const next = {
          revision: (drafts.get(`${payload.orderId}|quote`).revision || 0) + 1,
          updatedAt: new Date('2026-12-23T08:10:00Z'),
          data: payload.data
        };
        drafts.set(`${payload.orderId}|quote`, next);
        return next;
      },
      clearDraft: async () => {}
    }
  };

  const state = await quoteCap.readQuoteState('o1', AUTH, services);
  assert.deepEqual(state.drafts.main.lines.map((line) => line.name), ['更换前刹车片']);

  await assert.rejects(
    () => quoteCap.addQuoteLines('o1', { lines: [{ name: '灯光检查', priceYuan: 50 }] }, AUTH, services),
    /「灯光检查」属于检测\/检查项目，不能作为正式报价项目；如需收费请合并在「深度诊断\/拆检费」中/
  );
  assert.equal(saved.length, 0, '被拒的检测项不写入草稿');

  await assert.rejects(
    () => quoteCap.updateQuoteLine('o1', { target: '更换前刹车片', name: '拆检正时罩盖', priceYuan: 200 }, AUTH, services),
    /「拆检正时罩盖」属于检测\/检查项目，不能作为正式报价项目/
  );
  assert.equal(saved.length, 0, '被拒的改名不写入草稿');

  await assert.rejects(
    () => quoteCap.addQuoteLines('o1', {
      lines: [{ name: '左前大灯检查与近光灯泡更换', priceYuan: 180 }]
    }, AUTH, services),
    /属于检测\/检查项目/
  );
  await assert.rejects(
    () => quoteCap.addQuoteLines('o1', {
      lines: [{ name: '检查并视情况更换刹车盘', priceYuan: 180 }]
    }, AUTH, services),
    /属于检测\/检查项目/
  );

  const added = await quoteCap.addQuoteLines('o1', {
    lines: [{ name: '左前大灯近光灯泡更换', priceYuan: 180 }]
  }, AUTH, services);
  assert.equal(added.ok, true);
  assert.deepEqual(drafts.get('o1|quote').data.main.lines.map((line) => line.name), [
    '更换前刹车片',
    '左前大灯近光灯泡更换'
  ]);
});

test('报价能力：补充报价也不能把检测/检查类名称加入草稿', async () => {
  const order = baseOrder({
    quotes: [confirmedQuote([{ name: '左前刹车分泵拆装检修', priceCents: 15000, supplyType: 'service' }])]
  });
  let saveCount = 0;
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: { validateFeeSplits: () => {}, resolveInspectionAuthorization },
    draftStore: {
      readDraft: async () => ({ data: null, revision: 0, updatedAt: null }),
      saveDraft: async () => { saveCount += 1; return { revision: 1 }; },
      clearDraft: async () => {}
    }
  };

  await assert.rejects(
    () => quoteCap.addQuoteLines('o1', {
      kind: 'supplement',
      lines: [{ name: '检查是否需要更换刹车片', priceYuan: 30 }]
    }, AUTH, services),
    /属于检测\/检查项目，不能作为正式报价项目；新增报价不能包含「深度诊断\/拆检费」/
  );
  assert.equal(saveCount, 0, '被拒的增项检测项不写入草稿');
});

test('报价：对话上传的照片随补充报价草稿绑定、可换图，生成报价单时落库', async () => {
  const order = baseOrder({
    quotes: [confirmedQuote([{ id: 'l_main', name: '更换机油', priceCents: 20000, supplyType: 'service' }])],
    photos: [{
      id: 'p_inspect',
      stage: 'inspect',
      url: PHOTO('inspect'),
      caption: '预检照片',
      captionStatus: 'confirmed'
    }]
  });
  const drafts = new Map();
  const saved = [];
  const draftStore = {
    readDraft: async (ctx, query) => {
      const row = drafts.get(`${query.orderId}|${query.node}`);
      return row ? { data: row.data, revision: row.revision, updatedAt: row.updatedAt } : { data: null, revision: 0, updatedAt: null };
    },
    saveDraft: async (ctx, input) => {
      const key = `${input.orderId}|${input.node}`;
      const previous = drafts.get(key);
      const row = {
        orderId: input.orderId,
        node: input.node,
        data: JSON.parse(JSON.stringify(input.data)),
        revision: (previous ? previous.revision : 0) + 1,
        updatedAt: new Date('2026-12-24T07:00:00Z')
      };
      drafts.set(key, row);
      return row;
    },
    clearDraft: async (ctx, query) => {
      drafts.delete(`${query.orderId}|${query.node}`);
    }
  };
  const services = {
    orderService: orderServiceOf(() => order),
    quoteService: {
      validateFeeSplits: () => {},
      saveAndIssue: async (orderId, payload) => {
        saved.push(payload);
        return { quotes: [{ id: 'q_sup', kind: payload.kind, status: 'sent', version: 1, lines: payload.lines }] };
      }
    },
    ownerAccess: {
      createOwnerToken: () => ({ scope: 'quote', path: '/pages/owner/quote/index?token=t', expiresIn: 3600 })
    },
    draftStore
  };
  const PHOTO_A = `storage://merchant-photos/${STORE}/quote/2026/12/24/disc-a.jpg`;
  const PHOTO_B = `storage://merchant-photos/${STORE}/quote/2026/12/24/disc-b.jpg`;

  const added = await quoteCap.addQuoteLines('o1', {
    kind: 'supplement',
    lines: [{
      name: '更换前刹车盘',
      priceYuan: 600,
      photoUrl: PHOTO_A,
      photoCaption: '旧刹车盘磨损起槽',
      note: '拆下后发现起槽'
    }]
  }, AUTH, services, { secret: 'sec', messageId: 'm_a' });
  const lineA = drafts.get('o1|quote').data.supplement.lines[0];
  assert.match(lineA.evidence.photoId, /^ap_/);
  assert.equal(lineA.evidence.photoUrl, PHOTO_A);
  assert.equal(lineA.evidence.photoCaption, '旧刹车盘磨损起槽');
  assert.equal(added.data.lines[0].photoUrl, PHOTO_A);
  assert.equal(added.data.lines[0].photoCaption, '旧刹车盘磨损起槽');

  await assert.rejects(
    () => quoteCap.updateQuoteLine('o1', {
      kind: 'supplement', target: '更换前刹车盘', photoCaption: '待配文'
    }, AUTH, services),
    /不能填「待配文」/
  );
  await assert.rejects(
    () => quoteCap.updateQuoteLine('o1', {
      kind: 'supplement', target: '更换前刹车盘', photoUrl: 'https://evil.test/a.jpg'
    }, AUTH, services),
    /照片必须先在对话框上传/
  );

  await quoteCap.updateQuoteLine('o1', {
    kind: 'supplement', target: '更换前刹车盘', photoId: 'p_inspect'
  }, AUTH, services, { secret: 'sec', messageId: 'm_b' });
  const lineStored = drafts.get('o1|quote').data.supplement.lines[0];
  assert.equal(lineStored.evidence.photoId, 'p_inspect');
  assert.equal(lineStored.evidence.photoUrl, '');
  assert.equal(lineStored.evidence.photoCaption, '');

  await quoteCap.updateQuoteLine('o1', {
    kind: 'supplement',
    target: '更换前刹车盘',
    photoUrl: PHOTO_B,
    photoCaption: '旧刹车盘边缘起槽'
  }, AUTH, services, { secret: 'sec', messageId: 'm_c' });
  const lineB = drafts.get('o1|quote').data.supplement.lines[0];
  assert.match(lineB.evidence.photoId, /^ap_/);
  assert.notEqual(lineB.evidence.photoId, lineA.evidence.photoId);
  assert.equal(lineB.evidence.photoUrl, PHOTO_B);
  assert.equal(lineB.evidence.photoCaption, '旧刹车盘边缘起槽');

  const pageDraft = quoteCap.draftForPage(drafts.get('o1|quote').data, STORE);
  assert.match(pageDraft.supplement.lines[0].evidence.photoPreviewUrl, /^http/);
  assert.deepEqual(quoteCap.draftForPage(null, STORE), {});

  await quoteCap.setQuoteMeta('o1', {
    kind: 'supplement', changeReason: '拆下后发现刹车盘磨损超差'
  }, AUTH, services, { secret: 'sec', messageId: 'm_d' });
  const issued = await quoteCap.issueQuote('o1', { kind: 'supplement' }, AUTH, services);
  assert.equal(issued.ok, true);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].pendingPhotos, [{
    clientId: lineB.evidence.photoId,
    url: PHOTO_B,
    caption: '旧刹车盘边缘起槽'
  }]);
  assert.equal(saved[0].lines[0].evidence.photoId, lineB.evidence.photoId);
  assert.equal(saved[0].lines[0].evidence.photoUrl, undefined);
  assert.equal(drafts.size, 0);
});
test('预检对话框加查工具 add_precheck_suggestions：需店员确认采用才落库、只收不拆件检查项、预览清晰', async () => {
  const calls = [];
  const planService = {
    addSuggestedChecks: async (orderId, auth, payload, options) => {
      calls.push({ orderId, payload, options });
      return {
        added: [{ name: '机油压力测试', part: '发动机润滑系统', purpose: '验证机油压力是否不足' }],
        skipped: ['右前下摆臂球头间隙']
      };
    },
    // 若误调 generatePlan 说明回退到了慢模型链路，直接失败。
    generatePlan: async () => { throw new Error('不应再调用慢速 generatePlan'); }
  };
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: { precheckPlan: planService } });
  const tool = findTool(tools, 'add_precheck_suggestions');
  assert.ok(tool, '存在 add_precheck_suggestions 工具');
  assert.equal(tool.node, 'precheck');
  assert.equal(tool.readOnly, false);
  assert.equal(tool.requiresConfirmation, true, 'AI 建议必须由店员在对话框确认采用后才执行');
  assert.equal(tool.companionTool, 'diagnose_precheck', '加查建议必须先有结构化诊断分析');
  assert.match(tool.preview({ checks: [{ name: '机油压力测试', part: '发动机润滑', purpose: '验证油压', method: 'visual' }] }), /1\. 机油压力测试（发动机润滑）：验证油压/);
  assert.match(tool.preview({ checks: [{ name: '机油压力测试', part: '发动机润滑', purpose: '验证油压', method: 'lift' }] }), /怎么查：举升检查/);
  assert.equal(findTool(tools, 'suggest_precheck_plan'), null, '旧的重模型工具已移除');

  const checkArgs = (args) => validateArguments(tool, args);
  assert.equal(checkArgs({ checks: [{ name: '机油压力测试', part: '发动机润滑', purpose: '查油压', method: 'visual' }] }), '');
  assert.match(checkArgs({ checks: [] }), /至少/);
  assert.match(checkArgs({}), /checks/);
  // 拆检绝不能通过普通加查工具绕过授权写入
  assert.match(checkArgs({ checks: [{ name: '拆检变速箱油底壳', purpose: '拆', method: 'teardown' }] }), /只能是/);
  assert.match(checkArgs({ checks: [{ name: '机油压力测试' }] }), /purpose/);
  assert.match(checkArgs({ checks: [{ name: '机油压力测试', purpose: '查' }], extra: 1 }), /不支持|额外/);

  const out = await tool.execute({
    checks: [
      { name: '机油压力测试', part: '发动机润滑', purpose: '查油压', method: 'visual' },
      { name: '右前下摆臂球头间隙', part: '右前悬挂', purpose: '查间隙', method: 'lift' }
    ]
  }, { services: {} });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orderId, 'o1');
  assert.equal(calls[0].payload.checks.length, 2);
  assert.equal(calls[0].options.ignoreSwitch, true);
  assert.deepEqual(out.data.added, ['机油压力测试']);
  assert.deepEqual(out.data.skipped, ['右前下摆臂球头间隙']);
  assert.match(out.receipt, /已按你的确认把 1 项检查加进预检清单/);
  assert.ok(out.cues.some((c) => c.type === 'refresh' && c.stage === 'precheck'));

  planService.addSuggestedChecks = async () => ({ added: [], skipped: ['机油压力测试'] });
  const skippedOut = await tool.execute({ checks: [{ name: '机油压力测试', purpose: '查油压' }] }, { services: {} });
  assert.equal(skippedOut.ok, true);
  assert.deepEqual(skippedOut.data.added, []);
  assert.match(skippedOut.receipt, /未重复添加/);
});

test('预检诊断工具 diagnose_precheck：只读结构化输出，缺归纳/原因/排查方案一律拦下', async () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  const tool = findTool(tools, 'diagnose_precheck');
  assert.ok(tool, '存在 diagnose_precheck 工具');
  assert.equal(tool.node, 'precheck');
  assert.equal(tool.readOnly, true, '诊断分析只输出结论，不改工单');
  assert.equal(tool.requiresConfirmation, false, '诊断卡不需要店员确认');

  const valid = {
    symptomSummary: '启动时底盘嗡嗡异响，路试异响项已记异常',
    causes: [{
      title: '发动机机脚胶老化',
      basis: '启动瞬间发动机抖动会通过机脚传到车身',
      confirm: '怠速时用听诊器听机脚附近，或轻踩油门看异响是否随转速变化',
      ruleOut: '机脚无裂纹、怠速无抖动且异响与转速无关'
    }],
    steps: [
      { type: 'ask_owner', text: '冷车启动和热车启动都有吗' },
      { type: 'instrument', text: '原地启动用听诊器听机脚与排气连接处' },
      { type: 'road_test', text: '路试重点听低速起步时异响是否重现' }
    ],
    missingInfo: '还没确认冷热车差异'
  };
  assert.equal(validateArguments(tool, valid), '');
  assert.match(validateArguments(tool, { causes: valid.causes, steps: valid.steps }), /symptomSummary/);
  assert.match(validateArguments(tool, { symptomSummary: valid.symptomSummary, steps: valid.steps }), /causes/);
  assert.match(validateArguments(tool, { symptomSummary: valid.symptomSummary, causes: valid.causes }), /steps/);
  assert.match(validateArguments(tool, Object.assign({}, valid, { causes: [] })), /至少 1 项/);
  assert.match(validateArguments(tool, Object.assign({}, valid, { causes: [{ title: '机脚胶' }] })), /缺少必填参数/);
  assert.match(validateArguments(tool, Object.assign({}, valid, { steps: [{ type: 'x', text: '看看' }] })), /只能是/);
  assert.match(validateArguments(tool, Object.assign({}, valid, { extra: 1 })), /不支持|额外/);

  const out = await tool.execute(valid, { services: {} });
  assert.equal(out.ok, true);
  assert.equal(out.data.diagnosis.symptomSummary, valid.symptomSummary);
  assert.equal(out.data.diagnosis.causes.length, 1);
  assert.equal(out.data.diagnosis.causes[0].confirm, valid.causes[0].confirm);
  assert.equal(out.data.diagnosis.steps.length, 3);
  assert.equal(out.data.diagnosis.steps[1].type, 'instrument');
  assert.equal(out.data.diagnosis.missingInfo, '还没确认冷热车差异');
});
