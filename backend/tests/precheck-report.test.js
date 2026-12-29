const test = require('node:test');
const assert = require('node:assert/strict');
const { HANDLING_META, handlingLabel } = require('../../constants/precheck-report');
const { adviceHashOf, isItemLockedByQuoteReport, buildOwnerAdviceDraft } = require('../src/domain/precheck-advice');
const reportService = require('../src/services/precheck-report-service');
const { buildSnapshot, assertCanPublish } = reportService;
const { createOwnerToken, verifyOwnerToken } = require('../src/services/owner-access-service');
const ownerService = require('../src/services/owner-service');

function item(overrides = {}) {
  const base = {
    id: 'i1', name: '刹车片/刹车盘厚度', groupName: '举升底盘', checklistKey: 'brake_thickness',
    result: 'abnormal', handling: 'now', bodyPart: '左前刹车片', note: '剩余约 3mm',
    ownerAdvice: '建议本次检查并确认维修方案，处理后复检制动效果。',
    ownerAdviceStatus: 'confirmed', ownerAdviceHash: '', photos: []
  };
  base.ownerAdviceHash = adviceHashOf(base);
  return { ...base, ...overrides };
}

function order(items) {
  return {
    id: 'o1', storeId: 's1', plateNumber: '浙A12345', intakeMileage: 32000,
    ownerRequest: '刹车有异响', precheckMode: 'quick', precheckCompletedAt: new Date('2026-12-09T02:00:00Z'),
    createdAt: new Date('2026-12-09T01:00:00Z'), updatedAt: new Date('2026-12-09T02:00:00Z'),
    store: { name: '测试门店', phone: '0571-12345678' }, vehicle: { brand: '测试', model: '车型' },
    inspectionItems: items, photos: []
  };
}

test('三类处理结论使用直白中文且存储 key 不变', () => {
  assert.equal(handlingLabel('now'), '现在必须做');
  assert.equal(handlingLabel('suggest'), '可以再等等');
  assert.equal(handlingLabel('observe'), '暂时不用管');
  assert.deepEqual(Object.keys(HANDLING_META), ['now', 'suggest', 'observe']);
});

test('草稿不覆盖已确认理由，并按项目和结论生成有边界的建议', () => {
  const current = item();
  const draft = buildOwnerAdviceDraft(current);
  assert.match(draft, /制动系统/);
  assert.match(draft, /本次/);
  assert.ok(draft.length <= 300);
  const observe = buildOwnerAdviceDraft({ ...current, handling: 'observe' });
  assert.match(observe, /暂不要求立即施工|先观察/);
  assert.notEqual(draft, observe);
});

test('发布只校验预检完成与处理结论，不再校验建议和理由', () => {
  assert.throws(() => assertCanPublish({ ...order([item()]), precheckCompletedAt: null }), /请先完成预检/);
  assert.throws(() => assertCanPublish(order([item({ handling: '' })])), /请先补齐异常项的处理结论/);
  assert.doesNotThrow(() => assertCanPublish(order([item({ ownerAdvice: '' })])));
  assert.doesNotThrow(() => assertCanPublish(order([item({ ownerAdviceStatus: 'draft' })])));
  assert.doesNotThrow(() => assertCanPublish(order([item({ note: '现象已改变' })])));
  assert.doesNotThrow(() => assertCanPublish(order([item()])));
});

test('报告快照直接用现象说明，不再单独输出建议和理由', () => {
  const snapshot = buildSnapshot(order([item()]));
  const issue = snapshot.groups[0].items[0];
  assert.equal(issue.note, '剩余约 3mm');
  assert.equal('advice' in issue, false);
  assert.equal('adviceStatus' in issue, false);
  assert.equal('adviceNeedsReview' in issue, false);
});

test('报告列明异常、正常已检与未检查明细：不适用标不适用且不算未检查', () => {
  const items = [
    item(),
    item({ id: 'i2', name: '电瓶状态', checklistKey: 'battery', handling: 'suggest', ownerAdviceHash: '' }),
    item({ id: 'i3', name: '排气管', checklistKey: 'exhaust', handling: 'observe', ownerAdviceHash: '' }),
    { id: 'i4', name: '远近光', groupName: '车外环检', result: 'normal', handling: '' },
    { id: 'i5', name: '变速箱渗油', groupName: '举升底盘', result: '', handling: '' },
    { id: 'i6', name: '传动轴护套', groupName: '举升底盘', result: 'na', handling: '', note: '未举升' }
  ];
  items.slice(1, 3).forEach((entry) => { entry.ownerAdviceHash = adviceHashOf(entry); });
  const snapshot = buildSnapshot(order(items));
  const missingHandling = buildSnapshot(order([item({ handling: '' })]));
  assert.equal(missingHandling.groups.some((group) => group.key === 'unclassified' && group.items.length === 1), true);
  assert.equal(snapshot.summary.abnormal, 3);
  assert.equal(snapshot.summary.now, 1);
  assert.equal(snapshot.summary.suggest, 1);
  assert.equal(snapshot.summary.observe, 1);
  assert.equal(snapshot.summary.total, 6);
  assert.equal(snapshot.summary.checked, 5);
  assert.equal(snapshot.summary.inspected, 4, '已检查只算正常 1 + 异常 3，不把不适用算入');
  assert.equal(snapshot.summary.notApplicable, 1);
  assert.equal(snapshot.summary.unchecked, 1);
  assert.equal(snapshot.groups.length, 3);
  assert.deepEqual(snapshot.normalItems.map((entry) => [entry.name, entry.resultLabel]), [['远近光', '正常'], ['传动轴护套', '不适用']]);
  assert.equal(snapshot.summary.normal, 1);
  assert.deepEqual(snapshot.unchecked.map((entry) => entry.name), ['变速箱渗油']);
  assert.match(snapshot.notice, /不替代必要的拆检/);
  assert.equal(snapshot.store.phone, '0571-12345678');
});

test('已确认未检与未选都算未检查；没有拆检项时不输出拆检段', () => {
  const items = [
    { id: 'i1', name: '雾灯', groupName: '车外环检', checklistKey: 'light_fog', result: 'unchecked', handling: '' },
    { id: 'i2', name: '备胎与随车工具', groupName: '车外环检', checklistKey: 'tire_spare', result: '', handling: '', note: '车主未留钥匙' },
    { id: 'i3', name: '防冻液液位', groupName: '舱内/机舱', checklistKey: 'fluid_coolant', result: '', handling: '' }
  ];
  const snapshot = buildSnapshot(order(items));
  assert.deepEqual(snapshot.unchecked.map((entry) => entry.name), ['雾灯', '备胎与随车工具', '防冻液液位']);
  assert.equal(snapshot.summary.unchecked, 3);
  assert.equal(snapshot.summary.total, 3);
  assert.equal(snapshot.unchecked[1].reason, '车主未留钥匙');
  assert.equal(snapshot.teardown, null);
});

test('拆检部分单独成段：只记录已授权部位及进入有效报价范围的待确认部位，孤儿候选不展示', () => {
  const base = order([item()]);
  base.teardownItems = [
    {
      id: 't1', orderId: 'o1', part: '前刹车分泵', reason: '预检磨损接近极限', inspectTarget: '活塞是否卡滞',
      source: 'symptom', sourceItemName: '刹车片厚度', result: 'abnormal', finding: '活塞卡滞', photoId: '', authorizationId: 'da_1'
    },
    {
      id: 't2', orderId: 'o1', part: '刹车盘', reason: '磨损', inspectTarget: '厚度与跳动',
      source: 'manual', sourceItemName: '', result: '', finding: '', photoId: '', authorizationId: 'da_2'
    },
    {
      id: 't3', orderId: 'o1', part: '转向拉杆', reason: '异响', inspectTarget: '球头旷量',
      source: 'manual', sourceItemName: '', result: '', finding: '', photoId: '', authorizationId: ''
    }
  ];
  base.diagnosticAuthorizations = [
    { id: 'da_1', kind: 'disassembly', status: 'confirmed', amountCents: 20000, feeTerms: '不修也要付', risks: '可能损坏卡扣', confirmedAt: new Date('2026-12-09T03:00:00Z'), confirmChannel: 'owner_link' },
    { id: 'da_2', kind: 'disassembly', status: 'pending', amountCents: 10000, feeTerms: '不修也要付', risks: '可能损坏卡扣', confirmedAt: null, confirmChannel: 'pending' }
  ];
  const snapshot = buildSnapshot(base);
  assert.equal(snapshot.teardown.summary.total, 2, '未绑定授权且不在有效报价范围的孤儿部位不展示');
  assert.equal(snapshot.teardown.summary.abnormal, 1);
  assert.equal(snapshot.teardown.summary.pending, 1);
  assert.deepEqual(snapshot.teardown.findings.map((entry) => entry.part), ['前刹车分泵']);
  assert.equal(snapshot.teardown.findings[0].finding, '活塞卡滞');
  assert.equal(snapshot.teardown.authorizations.length, 1, '待确认的授权不进报告');
  assert.deepEqual(snapshot.teardown.pending.map((entry) => entry.part), ['刹车盘']);
  assert.equal(snapshot.teardown.pending[0].statusLabel, '待确认授权');
  assert.doesNotMatch(snapshot.teardown.pending[0].statusLabel, /未发起授权/);
  assert.match(snapshot.teardown.notice, /实际拆检/);

  // 报价中明确列明的未授权部位仍在车主报告展示，但标签面向车主而非“未发起授权”
  base.quotes = [{
    id: 'q1', kind: 'main', status: 'sent',
    lines: [{ id: 'ql1', kind: 'inspection', decision: 'pending', proposedScopeSnapshot: { items: [{ itemId: 't3', part: '转向拉杆' }] } }]
  }];
  const withQuote = buildSnapshot(base);
  assert.deepEqual(withQuote.teardown.pending.map((entry) => entry.part), ['刹车盘', '转向拉杆']);
  assert.equal(withQuote.teardown.pending[1].statusLabel, '报价中含拆检，待确认');
});

test('报价已去掉拆检且无授权时，历史已发布报告不再出现拆检卡，并补齐正常已检明细', async () => {
  const base = order([
    item({ id: 'n1', name: '左前灯光', result: 'normal', handling: '', note: '' }),
    item({ id: 'n2', name: '冷却液液位', result: 'normal', handling: '', note: '液位正常' }),
    item()
  ]);
  const legacySnapshot = buildSnapshot(base, { id: 'pr_old', version: 1 });
  delete legacySnapshot.normalItems;
  legacySnapshot.teardown = {
    summary: { total: 3, abnormal: 0, normal: 0, unchecked: 0, pending: 3 },
    pending: [{ id: 't1', part: '左前制动器', statusLabel: '未发起授权' }],
    findings: [], unchecked: [], authorizations: []
  };
  base.teardownItems = [
    { id: 't1', part: '左前制动器', authorizationId: '', result: '', reason: '异响' },
    { id: 't2', part: '左前刹车分泵', authorizationId: '', result: '', reason: '异响' }
  ];
  base.diagnosticAuthorizations = [];
  base.quotes = [
    { id: 'q1', kind: 'main', status: 'void', lines: [{ id: 'l_old', kind: 'inspection', decision: 'pending', priceCents: 10000 }] },
    { id: 'q2', kind: 'main', status: 'sent', lines: [{ id: 'l_new', kind: 'repair', name: '更换左前刹车片', decision: 'pending', priceCents: 80000 }] }
  ];
  base.precheckReports = [{
    id: 'pr_old', version: 1, scope: 'precheck', publishedAt: new Date(), snapshot: legacySnapshot
  }];
  const report = await reportService.getReportForOwner(base, 'pr_old');
  assert.equal(report.teardown, null, '报价去掉拆检后孤儿部位不再产生拆检卡');
  assert.deepEqual(report.normalItems.map((entry) => entry.name), ['左前灯光', '冷却液液位']);
  assert.equal(report.normalItems[1].resultLabel, '正常');
  assert.equal(report.normalItems[1].note, '液位正常');
  assert.equal(report.summary.normal, 2);
});

test('历史快照对外输出正常已检明细、不把不适用混入未检查', async () => {
  const legacy = {
    schemaVersion: 1,
    summary: { total: 3, checked: 2, abnormal: 0, now: 0, suggest: 0, observe: 0, normal: 1, unchecked: 2 },
    groups: [],
    normal: [{ id: 'i1', name: '远近光', groupName: '车外环检' }],
    unchecked: [
      { id: 'i2', name: '变速箱渗油', groupName: '举升底盘', result: 'unchecked', resultLabel: '本次未检查', reason: '' },
      { id: 'i3', name: '传动轴护套', groupName: '举升底盘', result: 'na', resultLabel: '不适用', reason: '未举升' }
    ]
  };
  const result = await reportService.getReportForOwner({
    storeId: 's1',
    photos: [],
    precheckReports: [{ id: 'pr1', version: 1, scope: 'precheck', publishedAt: new Date(), snapshot: legacy }]
  }, 'pr1');
  assert.equal(result.normal, undefined);
  assert.deepEqual(result.normalItems.map((entry) => entry.name), ['远近光']);
  assert.equal(result.normalItems[0].resultLabel, '正常');
  assert.equal(result.summary.normal, 1);
  assert.equal(result.summary.inspected, 1, '历史快照未存 inspected 时按正常+异常补齐');
  assert.equal(result.summary.notApplicable, 0);
  assert.deepEqual(result.unchecked.map((entry) => entry.name), ['变速箱渗油']);
  assert.equal(result.summary.unchecked, 1);

  const reportWxml = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../../components/precheck-report/index.wxml'), 'utf8'
  );
  assert.match(reportWxml, /已检查 \{\{report\.summary\.inspected\}\}/);
  assert.match(reportWxml, /正常与不适用明细/);
});

test('只有进入已报价报告版本的原异常项被锁定，新发现仍可补理由', () => {
  const original = item();
  const added = item({ id: 'i-new', name: '新发现', checklistKey: '' });
  const snapshot = buildSnapshot(order([original]));
  const orderWithQuote = {
    quotes: [{ precheckReportId: 'pr1' }],
    precheckReports: [{ id: 'pr1', snapshot }]
  };
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, original), true);
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, added), false);
  orderWithQuote.quotes = [{ precheckReportId: '' }];
  assert.equal(isItemLockedByQuoteReport(orderWithQuote, original), false);
});

test('precheck 车主链接使用独立 scope，不能改作报价或交车报告凭证', async () => {
  const link = createOwnerToken({ id: 'o1', storeId: 's1' }, 'precheck');
  const payload = verifyOwnerToken(link.token);
  assert.equal(payload.scope, 'precheck');
  assert.match(link.path, /^\/pages\/owner\/precheck\/index\?token=/);
  await assert.rejects(() => ownerService.getQuote(link.token, ''), (error) => error.status === 403 && error.code === 'OWNER_SCOPE_FORBIDDEN');
  await assert.rejects(() => ownerService.getReport(link.token), (error) => error.status === 403 && error.code === 'OWNER_SCOPE_FORBIDDEN');
});

test('旧报告照片使用快照稳定定位，不随当前照片替换而串图，输出剔除内部 key', async () => {
  const current = item();
  const raw = buildSnapshot(order([current]), {}, { signedPhotos: false });
  raw.groups[0].items[0].photos = [{ id: 'p1', stableKey: 'merchant-photos/s1/original.jpg', caption: '原始证据' }];
  const orderWithReport = {
    storeId: 's1', photos: [{ id: 'p1', url: 'merchant-photos/s1/replacement.jpg' }],
    precheckReports: [{ id: 'pr1', version: 1, publishedAt: new Date(), snapshot: raw }]
  };
  const result = await reportService.getReportForOwner(orderWithReport, 'pr1');
  const photo = result.groups[0].items[0].photos[0];
  assert.match(photo.url, /original\.jpg|signature=|sign=/);
  assert.equal(photo.url.includes('replacement.jpg'), false);
  assert.equal(JSON.stringify(result).includes('stableKey'), false);
  assert.equal(JSON.stringify(result).includes('storage://'), false);
});

test('报告快照不包含内部员工、openid、成本或存储 key', () => {
  const snapshot = buildSnapshot(order([item()]));
  const serialized = JSON.stringify(snapshot);
  for (const forbidden of ['openid', 'employeeId', 'costCents', 'storage://', 'ownerAdviceHash']) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test('车主报告诊断段：preview 与车主快照带初步排查方向，开关关闭或空诊断时不输出', async () => {
  const diagnosisRow = {
    id: 'aj1', kind: 'plan_diagnosis', createdAt: new Date('2026-12-25T10:00:00Z'),
    payload: {
      diagnosis: {
        symptomSummary: '冷车启动后前舱异响，跑热后减轻',
        directions: [
          { title: '发电机皮带及张紧轮', rationale: '冷车异响与橡胶件老化吻合', actionText: '检查皮带裂纹与张紧力', action: 'instrument', confidence: 'medium' },
          { title: '右前悬架顶胶', rationale: '转向或颠簸时异响需排查', actionText: '举升检查顶胶间隙', action: 'road_test', confidence: 'low' }
        ],
        needMoreInfo: { needed: true, question: '店员请补充冷车水温', reason: '信息少' },
        repairAdvice: '确认皮带老化后更换皮带及张紧组件'
      }
    }
  };
  const dbWithDiagnosis = {
    aiJudgment: { findMany: async (args) => (args.where.orderId === 'o1' ? [diagnosisRow] : []) }
  };
  const orderWithSwitch = order([item({ result: 'normal', handling: '' })]);
  const preview = await reportService.preview('o1', 's1', {
    loadOrder: async () => orderWithSwitch,
    prisma: dbWithDiagnosis
  });
  const d = preview.report.diagnosis;
  assert.ok(d, '诊断段应存在');
  assert.equal(d.symptomSummary, '冷车启动后前舱异响，跑热后减轻');
  assert.equal(d.directions.length, 2);
  assert.equal(d.directions[0].actionLabel, '仪器检测（不拆件）');
  assert.equal(d.directions[1].actionLabel, '路试确认');
  assert.equal('needMoreInfo' in d, false, '车主端不输出店员补信息提示');
  assert.equal('confidence' in d.directions[0], false);
  assert.match(d.notice, /初步排查方向/);
  assert.match(d.notice, /报价单/);

  const ownerView = await reportService.getReportForOwner({ ...orderWithSwitch, precheckReports: [{ id: 'pr1', scope: 'precheck', snapshot: preview.report, publishedAt: new Date() }] });
  assert.equal(ownerView.diagnosis.directions.length, 2);

  const offPreview = await reportService.preview('o1', 's1', {
    loadOrder: async () => ({ ...orderWithSwitch, aiAssistEnabled: false }),
    prisma: dbWithDiagnosis
  });
  assert.equal(offPreview.report.diagnosis, null, '本单关闭 AI 开关时报告不带诊断段');

  const emptyDb = { aiJudgment: { findMany: async () => [{ payload: { diagnosis: { symptomSummary: '', directions: [], repairAdvice: '', needMoreInfo: { needed: true } } } }] } };
  const emptyPreview = await reportService.preview('o1', 's1', {
    loadOrder: async () => orderWithSwitch,
    prisma: emptyDb
  });
  assert.equal(emptyPreview.report.diagnosis, null, '无实质诊断结论（纯追问店员）不输出空段');
});
