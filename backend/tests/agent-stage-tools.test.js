const test = require('node:test');
const assert = require('node:assert/strict');

const { createWorkflowTools } = require('../src/services/agent/workflow-tools');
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

test('阶段工具目录：36 个工具、权限、只读与需确认标记完整', () => {
  const tools = createWorkflowTools({ orderId: 'o1', auth: AUTH, services: {} });
  assert.equal(tools.length, 36);
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, 36);
  assert.deepEqual(tools.filter((tool) => tool.readOnly).map((tool) => tool.name).sort(), [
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
  assert.match(check('save_work_evidence', {}), /缺少必填参数 project/);
  assert.match(check('save_work_evidence', { project: '更换前刹车片', photos: [{ url: PHOTO('a') }] }), /缺少必填参数 photos\[0\]\.evidenceKind/);
  assert.match(check('create_teardown_authorization', { amountYuan: 100, feeTerms: '可抵扣' }), /缺少必填参数 risks/);
  assert.match(check('save_teardown_results', { items: [{ part: '左前下摆臂', result: 'bad' }] }), /只能是 normal\/abnormal\/unchecked/);
  assert.match(check('quality_check', { passed: 'yes' }), /必须是 true 或 false/);
  assert.match(check('settle_order', { paymentMethod: 'bitcoin' }), /只能是 wechat\/alipay\/cash\/card\/other/);
  assert.match(check('handover_order', { finalMileage: 1, photos: [] }), /缺少必填参数 ownerConfirmed/);
  assert.match(check('edit_case', { expectedVersion: 1.5 }), /必须是整数/);
  assert.match(check('update_teardown_items', { items: [{ part: 'a', reason: 'b', inspectTarget: 'c', extra: 1 }] }), /不支持的参数 items\[0\]\.extra/);
  assert.equal(check('save_completion', {
    checks: { torque: true, roadTest: true, cleaning: true, projects: { l1: true } },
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
  const saved = await teardownCap.saveTeardownItems('o1', {
    items: [{ part: '左前下摆臂胶套', reason: '异响需拆检', inspectTarget: '是否开裂', source: 'precheck' }],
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

  await assert.rejects(
    () => teardownCap.createTeardownAuthorization('o1', {
      amountYuan: 0, feeTerms: '可抵扣', risks: '拆装风险', parts: ['左前下摆臂胶套']
    }, AUTH, harness.services),
    /拆检费用必须大于 0/
  );
  await assert.rejects(
    () => teardownCap.createTeardownAuthorization('o1', {
      amountYuan: 100, feeTerms: '可抵扣', risks: '短', parts: ['左前下摆臂胶套']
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

test('质检：合格需照片并按项目映射复验，打回返工必须写原因', async () => {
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
    () => qualityCap.qualityCheck('o1', { passed: true, projects: [{ name: '更换前刹车片', result: 'passed' }] }, AUTH, services),
    /至少需要一张本次核验照片/
  );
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
    photos: [{ url: PHOTO('quality-1'), evidenceKind: 'quality' }]
  }, AUTH, services);
  const sent = calls[1];
  assert.equal(sent.passed, true);
  assert.equal(sent.projectChecks[0].quoteLineId, 'l1');
  assert.equal(sent.projectChecks[0].result, 'passed');
  assert.equal(sent.projectChecks[1].quoteLineId, 'l2');
  assert.equal(sent.projectChecks[1].result, 'passed');
  assert.equal(sent.photos[0].evidenceKind, 'quality');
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

test('质检：无结构化项目时走标准三检查维度', async () => {
  const order = baseOrder({ repairCompletedAt: new Date('2026-12-22T04:00:00Z'), qualityStatus: 'pending' });
  const calls = [];
  const services = {
    orderService: orderServiceOf(() => order),
    workflowService: { qualityCheck: async (orderId, payload) => { calls.push(payload); return order; } }
  };
  const state = await qualityCap.readQualityState('o1', AUTH, services);
  assert.equal(state.mode, 'standard');
  await qualityCap.qualityCheck('o1', {
    passed: true,
    checks: {
      function: { result: 'passed' },
      safety: { result: 'passed' },
      leak: { result: 'na', note: '纯电项目无油液检查' }
    },
    photos: [{ url: PHOTO('quality-std'), evidenceKind: 'quality' }]
  }, AUTH, services);
  assert.equal(calls[0].projectChecks, undefined);
  assert.equal(calls[0].checks.leak.result, 'na');
  assert.equal(calls[0].checks.leak.note, '纯电项目无油液检查');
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
    checks: { torque: true, roadTest: true, cleaning: true, projects: { l1: true, l2: true } },
    roadTestDistanceKm: 5,
    roadTestResult: '路试制动正常',
    inspector: '张师傅',
    certificateIssued: true,
    certificateNo: 'ZJ-001',
    certificatePhoto: { url: PHOTO('cert-1'), caption: '合格证' }
  }, AUTH, services);
  assert.equal(calls[0].checks.torque, true);
  assert.equal(calls[0].checks.roadTest, true);
  assert.equal(calls[0].checks.cleaning, true);
  assert.deepEqual(calls[0].checks.projects, { l1: true, l2: true });
  assert.equal(calls[0].roadTestDistanceKm, 5);
  assert.equal(calls[0].certificatePhoto.url, PHOTO('cert-1'));
  assert.equal(calls[0].inspector, '张师傅');
  assert.match(saved.receipt, /已登记合格证 ZJ-001/);
  assert.ok(saved.cues.some((cue) => cue.type === 'declared'));

  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      checks: { torque: true, cleaning: true },
      roadTestResult: '未路试',
      certificateIssued: false,
      certificateNote: '未购买'
    }, AUTH, services),
    /请填写路试里程/
  );
  await assert.rejects(
    () => completionCap.saveCompletion('o1', {
      checks: { torque: true, roadTest: true, cleaning: true, projects: { l1: true, l2: true } },
      roadTestDistanceKm: 5,
      roadTestResult: '正常',
      certificateIssued: true,
      certificateNo: 'ZJ-002',
      certificatePhoto: { url: 'https://evil.test/cert.jpg' }
    }, AUTH, services),
    /照片必须先在对话框上传/
  );
  const unsigned = await completionCap.saveCompletion('o1', {
    checks: { torque: true, roadTest: false, cleaning: true, projects: { l1: true, l2: true } },
    roadTestDistanceKm: 0,
    roadTestResult: '车主未同意路试',
    certificateIssued: false,
    certificateNote: '门店未购买纸质合格证'
  }, AUTH, services);
  assert.equal(calls[1].certificatePhoto, null);
  assert.equal(calls[1].certificateIssued, false);
  assert.match(unsigned.receipt, /未签发说明：门店未购买纸质合格证/);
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
    checks: { torque: true, roadTest: false, cleaning: true },
    roadTestDistanceKm: 0,
    roadTestResult: '未路试，车主只做常规保养',
    certificateIssued: false,
    certificateNote: '本店未签发合格证'
  }, AUTH, services);
  assert.deepEqual(calls[0].checks, { torque: true, roadTest: false, cleaning: true, projects: {} });
  assert.equal(saved.ok, true);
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
    finalChecks: { mode: 'standard', torque: true, roadTest: true, cleaning: true },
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
  assert.equal(state.cleaningConfirmed, true);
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
  assert.equal(calls[0].cleaned, true, '无竣工勾选时由能力默认按交车条件复核通过');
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
  assert.match(issued.receipt, /检测报价单已发出（1 项，合计 480 元）/);
  assert.equal(drafts.size, 0);
});
