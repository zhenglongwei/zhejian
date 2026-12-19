const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const quotes = require('../src/services/quote-service');
const reports = require('../src/services/precheck-report-service');
const owner = require('../src/services/owner-service');
const { scopeLabel, scopeOptions, isValidScope } = require('../../constants/precheck-report');
const prisma = require('../src/lib/prisma');

function assertThrows(fn, messageMatch, status) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  assert.ok(error, '应抛出错误');
  assert.match(error.message, messageMatch);
  if (status !== undefined) assert.equal(error.status, status);
}

// reports 已按 version desc 排序（loadOrder orderBy version desc），find 即取该范围最新
function reportsDesc(list) {
  return list.slice().sort((a, b) => (b.version || 0) - (a.version || 0));
}

test('AC-2 范围常量：三个范围标签与选项稳定，非法范围被拒', () => {
  assert.equal(scopeLabel('precheck'), '预检报告');
  assert.equal(scopeLabel('diagnosis'), '深度诊断报告（拆检报告）');
  assert.equal(scopeLabel('supplement'), '增项检查报告');
  assert.equal(scopeLabel('unknown'), '检查报告');
  const options = scopeOptions();
  assert.equal(options.length, 3);
  assert.deepEqual(options.map((o) => o.key), ['precheck', 'diagnosis', 'supplement']);
  options.forEach((o) => assert.ok(o.label && o.desc));
  assert.equal(isValidScope('precheck'), true);
  assert.equal(isValidScope('diagnosis'), true);
  assert.equal(isValidScope('supplement'), true);
  assert.equal(isValidScope(''), false);
  assert.equal(isValidScope('garbage'), false);
  assert.equal(isValidScope(undefined), false);
});

test('AC-2 deriveScope：首份/无确认授权为预检；主报价+确认诊断授权为深度诊断；增项为增项', () => {
  assert.equal(reports.deriveScope({ precheckReports: [], quotes: [] }), 'precheck');
  assert.equal(
    reports.deriveScope({ precheckReports: [{ id: 'r0' }], quotes: [] }),
    'precheck'
  );
  // 只有主报价、没有已确认诊断/拆检授权：不能默认成深度诊断
  assert.equal(
    reports.deriveScope({ precheckReports: [{ id: 'r0' }], quotes: [{ kind: 'main', status: 'sent' }] }),
    'precheck'
  );
  assert.equal(
    reports.deriveScope({
      precheckReports: [{ id: 'r0' }],
      quotes: [{ kind: 'main', status: 'sent' }],
      diagnosticAuthorizations: [{ status: 'confirmed' }]
    }),
    'diagnosis'
  );
  assert.equal(
    reports.deriveScope({ precheckReports: [{ id: 'r0' }], quotes: [{ kind: 'supplement', status: 'sent' }] }),
    'supplement'
  );
  // 有确认授权但没有主报价：仍不满足「主报价 + 确认授权」条件
  assert.equal(
    reports.deriveScope({
      precheckReports: [{ id: 'r0' }],
      quotes: [],
      diagnosticAuthorizations: [{ status: 'confirmed' }]
    }),
    'precheck'
  );
  assert.equal(
    reports.deriveScope({
      precheckReports: [{ id: 'r0' }],
      quotes: [{ kind: 'main', status: 'draft' }],
      diagnosticAuthorizations: [{ status: 'pending' }]
    }),
    'precheck'
  );
});

test('AC-3 pickReportForQuote：按报价阶段匹配范围，取该范围最新；增项其次主报价已钉范围', () => {
  const diag = { id: 'r_diag', scope: 'diagnosis', version: 2 };
  const pre = { id: 'r_pre', scope: 'precheck', version: 1 };
  const sup = { id: 'r_sup', scope: 'supplement', version: 3 };

  assert.equal(
    quotes.pickReportForQuote({ kind: 'main' }, { precheckReports: reportsDesc([diag, pre]), quotes: [] }),
    'r_diag'
  );
  assert.equal(
    quotes.pickReportForQuote({ kind: 'main' }, { precheckReports: reportsDesc([pre]), quotes: [] }),
    'r_pre'
  );
  assert.equal(
    quotes.pickReportForQuote({ kind: 'supplement' }, { precheckReports: reportsDesc([sup, diag, pre]), quotes: [] }),
    'r_sup'
  );
  // 增项无 supplement 报告时，取主报价已钉住的报告范围（pre），而非全局最新的 diag
  assert.equal(
    quotes.pickReportForQuote(
      { kind: 'supplement' },
      {
        precheckReports: reportsDesc([diag, pre]),
        quotes: [{ kind: 'main', status: 'sent', precheckReportId: 'r_pre' }]
      }
    ),
    'r_pre'
  );
  // 增项无 supplement 报告、主报价未钉报告时，兜底主范围 diagnosis
  assert.equal(
    quotes.pickReportForQuote(
      { kind: 'supplement' },
      { precheckReports: reportsDesc([diag, pre]), quotes: [{ kind: 'main', status: 'sent' }] }
    ),
    'r_diag'
  );
});

test('AC-1 / AC-3 resolveQuoteReportPairing：无报告拦截；缺省按范围选；显式报告校验归属', () => {
  const diag = { id: 'r_diag', scope: 'diagnosis', version: 2 };
  const pre = { id: 'r_pre', scope: 'precheck', version: 1 };
  const baseOrder = {
    precheckReports: reportsDesc([diag, pre]),
    quotes: [{ id: 'q_main', kind: 'main', status: 'sent', precheckReportId: null }]
  };

  // AC-1：无报告 → 400 拦截
  assertThrows(
    () => quotes.resolveQuoteReportPairing({ precheckReports: [], quotes: baseOrder.quotes }, {}),
    /请先发布车辆检查报告/,
    400
  );

  // 缺省：主报价 → diagnosis（r_diag）
  const d1 = quotes.resolveQuoteReportPairing(baseOrder, { quoteId: 'q_main' });
  assert.equal(d1.quote.id, 'q_main');
  assert.equal(d1.reportId, 'r_diag');

  // 显式指定 precheck 报告
  const d2 = quotes.resolveQuoteReportPairing(baseOrder, { quoteId: 'q_main', reportId: 'r_pre' });
  assert.equal(d2.reportId, 'r_pre');

  // 显式指定不属于本单的报告 → 400
  assertThrows(
    () => quotes.resolveQuoteReportPairing(baseOrder, { quoteId: 'q_main', reportId: 'r_foreign' }),
    /请选择本单已发布的检查报告/,
    400
  );

  // 无匹配报价 → 400
  assertThrows(
    () => quotes.resolveQuoteReportPairing(baseOrder, { quoteId: 'q_absent' }),
    /当前没有可分享的报价/,
    400
  );
});

test('AC-4 fallbackReportIdForQuote：取发布时间不晚于报价发出时间的最近报告，而非全局最新', () => {
  const rPre = { id: 'r_pre', publishedAt: '2026-01-01T00:00:00Z', version: 1 };
  const rLate = { id: 'r_late', publishedAt: '2026-01-10T00:00:00Z', version: 2 }; // 全局最新（version 更高）
  const order = { precheckReports: reportsDesc([rLate, rPre]) };

  // 报价发出时间在 rPre 之后、rLate 之前 → 只能取 rPre
  const id = owner.fallbackReportIdForQuote(order, { issuedAt: '2026-01-05T00:00:00Z' });
  assert.equal(id, 'r_pre');

  // 无 issuedAt → 取发布时间最近的（rLate）
  const idNoIssued = owner.fallbackReportIdForQuote(order, { issuedAt: null });
  assert.equal(idNoIssued, 'r_late');

  // 所有报告都晚于 issuedAt → 空
  const idNone = owner.fallbackReportIdForQuote(order, { issuedAt: '2025-12-01T00:00:00Z' });
  assert.equal(idNone, '');
});

test('TR-5.2 getReportForOwner：车主输出带范围标签，且不暴露 version 身份字段（保留 schemaVersion）', async () => {
  const order = {
    id: 'o_owner_scope',
    storeId: 's_1',
    store: { id: 's_1', name: '测试门店' },
    vehicle: { brand: '测试', model: '车型' },
    plateNumber: '浙A1',
    intakeMileage: 12000,
    ownerRequest: '',
    precheckCompletedAt: new Date('2026-01-01T00:00:00Z'),
    photos: [{ id: 'p_1', category: 'appearance', uri: 'https://example.com/a.jpg', takenAt: '2026-01-01T00:00:00Z' }],
    inspectionItems: [
      { id: 'i_1', name: '机油', category: 'engine', groupName: '发动机', result: 'normal', photos: [] }
    ],
    quotes: [],
    diagnosticAuthorizations: []
  };
  const snapshot = reports.buildSnapshot(order, { scope: 'diagnosis', version: 2, id: 'r_diag' });
  const report = {
    id: 'r_diag', version: 2, scope: 'diagnosis', snapshot, status: 'published',
    publishedAt: new Date('2026-01-02T00:00:00Z')
  };
  const result = await reports.getReportForOwner({ precheckReports: [report] }, 'r_diag');
  assert.equal(result.id, 'r_diag');
  assert.equal(result.scope, 'diagnosis');
  assert.equal(result.scopeLabel, '深度诊断报告（拆检报告）');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.version, undefined, '车主可见输出不应把 version 作为报告身份');
});

// ---- Review R1 / I-2,I-3：发布持久化、重发继承、钉住保护与实际钉住写入 ----

function publishOrder() {
  const base = {
    id: 'o_pub', storeId: 's1', plateNumber: '浙A9', intakeMileage: 10000,
    ownerRequest: '保养', precheckMode: 'quick', precheckCompletedAt: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    store: { id: 's1', name: '测试门店' }, vehicle: { brand: '测试', model: '车型' },
    inspectionItems: [], photos: [], quotes: [], diagnosticAuthorizations: [], precheckReports: []
  };
  return base;
}

function publishHarness(order) {
  const creates = [];
  const updates = [];
  const tx = {
    precheckReport: {
      create: async (args) => { creates.push(args); return args.data; },
      update: async (args) => { updates.push(args); return args.data; }
    }
  };
  const db = { $transaction: async (fn) => fn(tx) };
  const auth = { storeId: 's1', employeeId: 'u1', name: '测试员工' };
  const deps = {
    prisma: db,
    loadOrder: async () => order,
    recordAudit: async () => {},
    reloadOrder: async () => order,
    planRows: []
  };
  return { order, creates, updates, auth, deps };
}

test('I-5 preview：已有最新报告时 defaultScope 与快照沿用 latest.scope，而非阶段推导值', async () => {
  const order = publishOrder();
  order.quotes = [{ id: 'q1', kind: 'main', status: 'sent' }]; // 无确认授权 → deriveScope=precheck
  order.precheckReports = [{ id: 'r_diag', version: 1, scope: 'diagnosis', publishedAt: new Date() }];
  const result = await reports.preview('o_pub', 's1', { loadOrder: async () => order, planRows: [] });
  assert.equal(result.defaultScope, 'diagnosis');
  assert.equal(result.scopeLabel, '深度诊断报告（拆检报告）');
  assert.equal(result.report.scope, 'diagnosis');
  assert.equal(result.report.scopeLabel, '深度诊断报告（拆检报告）');
});

test('I-2 publish：显式 scope 持久化到列与快照；非法 scope 顶层 code=INVALID_REPORT_SCOPE', async () => {
  const harness = publishHarness(publishOrder());
  const result = await reports.publish('o_pub', harness.auth, 'diagnosis', harness.deps);
  assert.equal(result.scope, 'diagnosis');
  assert.equal(result.scopeLabel, '深度诊断报告（拆检报告）');
  assert.equal(harness.creates.length, 1);
  assert.equal(harness.creates[0].data.scope, 'diagnosis');
  assert.equal(harness.creates[0].data.snapshot.scope, 'diagnosis');
  assert.equal(harness.creates[0].data.snapshot.scopeLabel, '深度诊断报告（拆检报告）');

  const bad = publishHarness(publishOrder());
  await assert.rejects(
    () => reports.publish('o_pub', bad.auth, 'garbage', bad.deps),
    (error) => error.status === 400 && error.code === 'INVALID_REPORT_SCOPE'
      && /无效的报告范围/.test(error.message)
  );
  assert.equal(bad.creates.length, 0);
});

test('I-2/I-3 内容未变重发：未提交 scope 时复用最新范围，即使报告已被报价钉住也不 409', async () => {
  const order = publishOrder();
  const snapshot = reports.buildSnapshot(order, { scope: 'precheck', version: 1, publishedAt: new Date('2026-01-02T00:00:00Z') });
  const latest = {
    id: 'r_pre', version: 1, scope: 'precheck', status: 'published',
    publishedAt: new Date('2026-01-02T00:00:00Z'), snapshot
  };
  order.precheckReports = [latest];
  order.quotes = [{ id: 'q1', kind: 'main', status: 'sent', precheckReportId: 'r_pre' }];
  const harness = publishHarness(order);

  const result = await reports.publish('o_pub', harness.auth, '', harness.deps);
  assert.equal(result.id, 'r_pre');
  assert.equal(result.scope, 'precheck');
  assert.equal(result.version, 1);
  assert.equal(harness.creates.length, 0, '不得产生仅范围不同的空版本');
  assert.equal(harness.updates.length, 0, '未主动改范围不得更新报告');
});

test('I-2 主动改范围：未钉住时原地更新；已随报价发出时 409 且不产生新版本', async () => {
  const order = publishOrder();
  const snapshot = reports.buildSnapshot(order, { scope: 'precheck', version: 1, publishedAt: new Date('2026-01-02T00:00:00Z') });
  const latest = {
    id: 'r_pre', version: 1, scope: 'precheck', status: 'published',
    publishedAt: new Date('2026-01-02T00:00:00Z'), snapshot
  };
  order.precheckReports = [latest];
  order.quotes = [];
  const harness = publishHarness(order);
  const changed = await reports.publish('o_pub', harness.auth, 'diagnosis', harness.deps);
  assert.equal(changed.id, 'r_pre');
  assert.equal(changed.scope, 'diagnosis');
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0].data.scope, 'diagnosis');
  assert.equal(harness.creates.length, 0);

  order.quotes = [{ id: 'q1', kind: 'main', status: 'sent', precheckReportId: 'r_pre' }];
  const pinned = publishHarness(order);
  await assert.rejects(
    () => reports.publish('o_pub', pinned.auth, 'diagnosis', pinned.deps),
    (error) => error.status === 409 && /范围不能修改/.test(error.message)
  );
  assert.equal(pinned.updates.length, 0);
  assert.equal(pinned.creates.length, 0);
});

test('I-3 pinReportToQuote：实际把 reportId 写入报价（mock update 校验参数）', async (t) => {
  const original = prisma.repairQuote.update;
  const calls = [];
  t.after(() => { prisma.repairQuote.update = original; });
  prisma.repairQuote.update = async (args) => { calls.push(args); return { id: args.where.id, precheckReportId: args.data.precheckReportId }; };
  const updated = await quotes.pinReportToQuote('o1', 'q1', 'r_diag');
  assert.equal(updated.precheckReportId, 'r_diag');
  assert.deepEqual(calls[0], { where: { id: 'q1' }, data: { precheckReportId: 'r_diag' } });
});

test('I-4/AC-5 关键报告与报价发送界面无“报告版本替换”措辞（报价自身版本不在此列）', () => {
  const root = path.resolve(__dirname, '../..');
  const files = [
    'pages/precheck-report/index.wxml',
    'components/precheck-report/index.wxml',
    'pages/owner/quote/index.wxml',
    'pages/quote/edit/index.wxml',
    'pages/order/detail/index.wxml',
    'pages/workbench/index.wxml',
    'backend/src/services/precheck-report-service.js'
  ];
  const forbidden = [/已发布\s*V/i, /报告\s*V\{\{/i, /报告\s*v\d/i, /新版本/, /已发布版本/, /对应\s*V\{/];
  for (const relative of files) {
    const text = fs.readFileSync(path.join(root, relative), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(text), false, `${relative} 不应包含 ${pattern}`);
    }
  }
});
