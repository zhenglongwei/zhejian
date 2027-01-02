const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_VEHICLE_ITEMS,
  MAX_CORE_ITEMS,
  VEHICLE_SESSION_KIND,
  VEHICLE_RING_ITEM_KEYS,
  guardVehicleItems,
  missingIntakeEvidencePhotos,
  ringChecklistItems,
  normalizeVehicleFacts,
  baselineItemsForFuel,
  mergeBaselineIntoItems
} = require('../../constants/vehicle-precheck');
const { assertPrecheckComplete, precheckGaps } = require('../src/domain/precheck');
const { intakeReadiness } = require('../src/domain/intake-confirmation');
const { assertMainQuoteIntakeEvidence } = require('../src/services/quote-service');
const {
  crossReviewModelOf,
  generateVehicleDetection,
  adoptVehicleDetection,
  rejectVehicleDetection,
  excludeVehicleDetectionItems
} = require('../src/services/vehicle-detection-service');

function cand(name, extra = {}) {
  return Object.assign({
    name,
    part: name,
    group: 'engine_bay',
    method: 'visual',
    guideText: '原地怠速目视观察外观、接插件与管路连接，不拆任何部件',
    purpose: '确认该部件外观与连接状态是否正常',
    reason: '结合本车车龄里程与车主诉求，该部位故障率较高且不需先拆检',
    core: true
  }, extra);
}

const VALID_PHOTOS = [{ id: 'p_dash', url: 'intake/dash.jpg', stage: 'intake', evidenceKind: 'dashboard' }];

// 会话 items = 固定安全基线 + AI 增补；只断言 AI 增补部分时用这两个辅助函数。
const aiItemsOf = (session) => (session.items || []).filter((it) => it.baseline !== true);
const baselineItemsOf = (session) => (session.items || []).filter((it) => it.baseline === true);

function ringPayload(result = 'normal') {
  return ringChecklistItems().map((entry) => ({
    name: entry.name,
    checklistKey: entry.key,
    result,
    note: ''
  }));
}

function v2Order(extra = {}) {
  return Object.assign({
    id: 'o_v2',
    precheckSchemaVersion: 2,
    plateNumber: '浙A12345',
    intakeMileage: 68000,
    ownerRequest: '冷车启动抖动',
    fuelLevel: '半箱油',
    liftDone: false,
    inspectionItems: [],
    photos: VALID_PHOTOS.slice(),
    diagnosticAuthorizations: [],
    teardownItems: []
  }, extra);
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { choices: [{ message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) } }] };
    }
  };
}

function createServiceHarness(options = {}) {
  const order = options.order || v2Order({
    vehicleId: 'veh1',
    vehicle: {
      id: 'veh1', vin: 'LVGBM74K2NG123456', brand: '丰田', model: '凯美瑞', modelYear: '2022',
      engineModel: 'M20C', displacement: '2.0L', gearbox: 'CVT', fuelType: 'petrol'
    }
  });
  const items = order.inspectionItems;
  const judgments = [];
  const vehicleUpdates = [];
  let seq = 0;

  function matchJudgment(row, where = {}) {
    if (where.id && row.id !== where.id) return false;
    if (where.orderId && row.orderId !== where.orderId) return false;
    if (where.stage && row.stage !== where.stage) return false;
    if (where.kind && row.kind !== where.kind) return false;
    if (where.status && row.status !== where.status) return false;
    if (where.id && typeof where.id === 'object' && where.id.not && row.id === where.id.not) return false;
    if (where.id && typeof where.id === 'object' && where.id.in && !where.id.in.includes(row.id)) return false;
    return true;
  }

  const db = {
    aiJudgment: {
      async findFirst({ where, orderBy } = {}) {
        const list = judgments.filter((r) => matchJudgment(r, where));
        if (orderBy && orderBy.createdAt === 'desc') list.sort((a, b) => b.createdAt - a.createdAt);
        return list[0] || null;
      },
      async create({ data }) {
        seq += 1;
        const row = Object.assign({ id: 'aj_' + seq, createdAt: new Date(1700000000000 + seq * 1000) }, data);
        judgments.push(row);
        return Object.assign({}, row);
      },
      async update({ where, data }) {
        const row = judgments.find((r) => r.id === where.id);
        if (!row) throw new Error('session not found');
        Object.assign(row, data);
        return Object.assign({}, row);
      },
      async updateMany({ where, data }) {
        judgments.filter((r) => matchJudgment(r, where)).forEach((row) => Object.assign(row, data));
        return { count: 1 };
      }
    },
    inspectionItem: {
      async create({ data }) {
        const row = Object.assign({ id: 'ii_' + (items.length + 1) + '_' + Date.now() }, data);
        items.push(row);
        return Object.assign({}, row);
      },
      async update({ where, data }) {
        const row = items.find((it) => it.id === where.id);
        if (!row) throw new Error('item not found');
        Object.assign(row, data);
        return Object.assign({}, row);
      },
      async deleteMany({ where }) {
        const ids = (where && where.id && where.id.in) || [];
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (ids.includes(items[i].id)) items.splice(i, 1);
        }
        return { count: ids.length };
      }
    },
    vehicle: {
      async update({ where, data }) {
        vehicleUpdates.push({ where, data });
        if (order.vehicle) order.vehicle.fuelType = data.fuelType;
        return Object.assign({}, order.vehicle, data);
      }
    },
    async $transaction(fn) {
      return fn(db);
    }
  };

  const fetchCalls = [];
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    const model = JSON.parse(init.body).model;
    if (model === 'review-model') return jsonResponse({ verdicts: [] });
    return jsonResponse({ mode: 'maintenance', summary: '凯美瑞 2.0L 定向检测', items: [cand('气门室盖渗油观察', { part: '气门室盖' })] });
  });

  const baseOptions = {
    db,
    loadOrder: async () => order,
    fetchImpl,
    primaryConfig: { enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'k1', model: 'qwen-primary' },
    reviewConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k2', model: 'review-model' },
    fallbackConfigs: [],
    reviewFallbackConfigs: []
  };
  return { db, order, items, judgments, vehicleUpdates, fetchCalls, baseOptions, runOptions: (patch) => Object.assign({}, baseOptions, patch) };
}

const AUTH = { storeId: 's1', employeeId: 'e1', actorName: '店长' };

// ---------- 本地硬护栏 ----------

test('v2 护栏：拦施工词、拆件动作、纯电燃油车项、HEV 外接充电口，数量与核心上限、去重与环车重名生效', () => {
  const raw = [
    cand('气门室盖渗油观察', { part: '气门室盖' }),
    cand('更换火花塞', { part: '点火系统' }),
    cand('缸盖拆解检测', { guideText: '拆下气门室盖查看凸轮轴磨损' }),
    cand('节气门清洗', {}),
    cand('减震器检查', { method: 'teardown' }),
    cand('机油液位与油尺检查', { part: '机油尺' }),
    cand('空气滤清器状态', { name: '空气滤清器外观' }),
    cand('气门室盖渗油观察', { part: '气门室盖总成' }),
    cand('车身划痕、漆面与外观件', { part: '车身' })
  ];
  const bev = guardVehicleItems(raw, { fuelType: 'bev', existingNames: ringChecklistItems().map((i) => i.name) });
  const names = bev.items.map((i) => i.name);
  assert.ok(names.includes('空气滤清器外观'));
  assert.equal(names.includes('气门室盖渗油观察'), false, '纯电车不应生成燃油车机油/气门室盖项时也应按词表处理');
  assert.equal(names.includes('车身划痕、漆面与外观件'), false);
  assert.ok(names.every((n) => !/更换|清洗|拆解/.test(n)));
  assert.equal(bev.items.length, 1, '气门室盖与油尺项在纯电动力下均应剔除，仅保留空气滤清器外观');

  const hev = guardVehicleItems([cand('外接充电口密封检查', { part: '充电口' }), cand('动力电池冷却液液位', { part: '电池冷却液' })], { fuelType: 'hev' });
  assert.deepEqual(hev.items.map((i) => i.name), ['动力电池冷却液液位']);

  const many = guardVehicleItems(
    Array.from({ length: 32 }, (_, i) => cand('专项检测部位' + (i + 1) + '号', { part: '部位' + (i + 1), core: i < 20 })),
    { fuelType: 'petrol' }
  );
  assert.equal(many.items.length, MAX_VEHICLE_ITEMS);
  assert.ok(many.items.filter((i) => i.core).length <= MAX_CORE_ITEMS);
});

test('v2 仪表留证判定：只硬卡里程表照片，油量表选拍；dashboard 同屏照可抵里程表；上传失败/无 URL/非 intake 不算', () => {
  assert.equal(missingIntakeEvidencePhotos(VALID_PHOTOS).length, 0);
  assert.equal(missingIntakeEvidencePhotos([
    { url: 'a.jpg', stage: 'intake', evidenceKind: 'odometer' },
    { url: 'b.jpg', evidenceKind: 'fuel_level' }
  ]).length, 0);
  assert.equal(missingIntakeEvidencePhotos([
    { url: 'a.jpg', stage: 'intake', evidenceKind: 'odometer' }
  ]).length, 0, '只拍里程表、不拍油量表也算留证齐全');
  assert.deepEqual(missingIntakeEvidencePhotos([
    { url: 'b.jpg', stage: 'intake', evidenceKind: 'fuel_level' }
  ]).map((m) => m.kind), ['odometer'], '只拍油量表不能代替里程表');
  assert.equal(missingIntakeEvidencePhotos([
    { url: '', stage: 'intake', evidenceKind: 'dashboard' },
    { url: 'x.jpg', uploadError: true, stage: 'intake', evidenceKind: 'dashboard' },
    { url: 'w.jpg', stage: 'inspect', evidenceKind: 'dashboard' }
  ]).length, 1);
  assert.equal(normalizeVehicleFacts({ mileage: '9.2万公里', fuelType: '增程式' }).mileage, 92000);
  assert.equal(normalizeVehicleFacts({ mileage: '9.2万公里', fuelType: '增程式' }).fuelType, 'phev');
});

// ---------- 完成校验 / 缺口 / 接车确认 / 强行报价 ----------

test('v2 完成校验：环车3项可选未检，核心项必确认、选检可不填，异常不要求照片，仪表只卡里程表且不再卡油量文字', () => {
  const coreAbnormal = {
    name: '气门室盖渗油观察', checklistKey: 'vp_core1', planSource: 'ai_vehicle', planRequired: true, planMethod: 'visual',
    result: 'abnormal', handling: 'now', bodyPart: '气门室盖', note: '垫片渗油', photos: []
  };
  const optionalBlank = { name: '座椅记忆功能', checklistKey: 'vp_opt1', planSource: 'ai_vehicle', planRequired: false, planMethod: 'function', result: '' };
  const payload = {
    precheckSchemaVersion: 2, fuelLevel: '半箱油', liftDone: false,
    items: ringPayload('unchecked').concat([coreAbnormal, optionalBlank]),
    photos: VALID_PHOTOS
  };
  assert.doesNotThrow(() => assertPrecheckComplete(v2Order(), payload, { roadTestRequired: false }));

  assert.doesNotThrow(() => assertPrecheckComplete(v2Order(), { ...payload, fuelLevel: '' }), '油量文字为空也允许通过');
  assert.doesNotThrow(() => assertPrecheckComplete(v2Order(), { ...payload, photos: [{ url: 'a.jpg', stage: 'intake', evidenceKind: 'odometer' }] }), '只拍里程表、没拍油量表也允许通过');
  assert.throws(() => assertPrecheckComplete(v2Order(), { ...payload, photos: [{ url: 'a.jpg', stage: 'intake', evidenceKind: 'fuel_level' }] }), /里程表照片/);

  const missingRing = payload.items.filter((it) => it.name !== ringChecklistItems()[0].name);
  assert.throws(() => assertPrecheckComplete(v2Order(), { ...payload, items: missingRing }), /尚未确认/);
  assert.throws(() => assertPrecheckComplete(v2Order(), { ...payload, items: payload.items.map((it) => it.checklistKey === 'vp_core1' ? { ...it, result: '' } : it) }), /尚未确认/);

  // 路试核心项异常豁免部位但需说明；未举升时举升项不能填正常/异常
  const roadItem = { name: '低速收油顿挫', checklistKey: 'vp_road', planSource: 'ai_vehicle', planRequired: true, planMethod: 'road', result: 'abnormal', handling: 'suggest', bodyPart: '', note: '20-40km/h收油时顿挫一次' };
  assert.doesNotThrow(() => assertPrecheckComplete(v2Order(), { ...payload, items: ringPayload('unchecked').concat([roadItem]) }));
  const liftNormal = { name: '下摆臂胶套', checklistKey: 'vp_lift', planSource: 'ai_vehicle', planRequired: false, planMethod: 'lift', result: 'normal' };
  assert.throws(() => assertPrecheckComplete(v2Order(), { ...payload, items: payload.items.concat([liftNormal]) }), /需举升后才能检查/);
  assert.doesNotThrow(() => assertPrecheckComplete(v2Order(), { ...payload, items: payload.items.concat([{ ...liftNormal, result: 'unchecked' }]) }));
});

test('v2 缺口与接车确认 readiness：只卡里程表照片不卡油量，挂单 pendingRef 照片不算，v1 口径不受双照影响', () => {
  const gaps = precheckGaps(v2Order({ fuelLevel: '', photos: [] }));
  assert.ok(!gaps.some((g) => g.kind === 'intake' && g.text.includes('油量/电量')), '缺口列表不再要求手填油量/电量');
  assert.ok(gaps.some((g) => g.kind === 'intake_photo' && g.blocking));
  assert.ok(gaps.find((g) => g.kind === 'required').text.includes('车身划痕'));

  const readyV2 = intakeReadiness(v2Order({ precheckCompletedAt: null }));
  assert.equal(readyV2.ready, true);
  const pendingOnly = intakeReadiness(v2Order({
    photos: [{ id: 'p1', url: 'dash.jpg', stage: 'intake', evidenceKind: 'dashboard', pendingRef: 'node:intake' }]
  }));
  assert.equal(pendingOnly.ready, false);
  assert.ok(pendingOnly.missing.includes('里程表照片'));

  assertMainQuoteIntakeEvidence(v2Order());
  assertMainQuoteIntakeEvidence(v2Order({ photos: [{ url: 'a.jpg', stage: 'intake', evidenceKind: 'odometer' }] }));
  assert.throws(() => assertMainQuoteIntakeEvidence(v2Order({ photos: [] })), (err) => err.status === 400 && (err.data === 'INTAKE_EVIDENCE_REQUIRED' || JSON.stringify(err).includes('INTAKE_EVIDENCE_REQUIRED')));

  // v1 不受双照/油量约束
  const v1Order = v2Order({ precheckSchemaVersion: 1, fuelLevel: '', photos: [] });
  assert.equal(intakeReadiness(v1Order).ready, true);
});

// ---------- AI 生成、交叉复核、降级、缓存、采用与生命周期 ----------

test('交叉复核判定只认同模型通道但型号不同，不把同模型跑两遍冒充互审', () => {
  const p = { enabled: true, baseUrl: 'https://dash/v1', apiKey: 'k1', model: 'qwen-plus' };
  assert.equal(crossReviewModelOf({ enabled: true, baseUrl: 'https://dash/v1', apiKey: 'k1', model: 'qwen-plus' }, p), '');
  assert.equal(crossReviewModelOf({ enabled: true, baseUrl: 'https://dash/v1', apiKey: 'k1', model: 'qwen-max' }, p), 'qwen-max');
});

test('生成结果直接写入正式 InspectionItem（无待采用候选）；未配异模型时降级单模型+护栏并标注；同输入缓存不重复调模型', async () => {
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      h.fetchCalls.push({ url, body: JSON.parse(init.body) });
      assert.equal(JSON.parse(init.body).enable_thinking, false, '车辆检测显式关闭思考链以提速');
      return jsonResponse({
        mode: 'maintenance',
        summary: '纯电定向',
        items: [cand('高压线束绝缘外观检查', { part: '高压线束' }), cand('机油液位与油尺检查', { part: '机油尺' })]
      });
    }
  });
  const reviewOff = { enabled: false, baseUrl: '', apiKey: '', model: '' };
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'bev', brand: '比亚迪', model: '汉EV' } }, AUTH, h.runOptions({ reviewConfig: reviewOff }));
  assert.equal(session.status, 'accepted');
  const bevAi = aiItemsOf(session);
  assert.equal(bevAi.length, 1, 'BEV 下机油项应被本地护栏剔除');
  assert.equal(bevAi[0].name, '高压线束绝缘外观检查');
  assert.equal(baselineItemsOf(session).length, 10, 'BEV 基线自动去掉机油/空滤两项（12 - 2）');
  assert.ok(!session.items.some((it) => /机油|滤芯/.test(it.name)), 'BEV 全清单不含机油与燃油车滤芯项');
  assert.equal(session.review.applied, false);
  assert.equal(session.review.mode, 'local_guard_only');
  assert.equal(h.items.length, 11, '生成即落正式检查项：10 项基线 + 1 项 AI 增补');
  assert.ok(h.items.every((it) => it.planSource === 'ai_vehicle'));
  assert.equal(h.items.filter((it) => /^vb_/.test(String(it.checklistKey || ''))).length, 10, '基线沿用 vb_ 稳定 key');
  assert.equal(session.items.filter((it) => it.itemId).length, 11, '会话项回填正式检查项 id');
  assert.equal(h.fetchCalls.length, 1);

  const cached = await generateVehicleDetection('o_v2', { facts: { fuelType: 'bev', brand: '比亚迪', model: '汉EV' } }, AUTH, h.runOptions({ reviewConfig: reviewOff }));
  assert.equal(cached.cached, true);
  assert.equal(cached.id, session.id);
  assert.equal(h.items.length, 11, '缓存命中不重复写入');
  assert.equal(h.fetchCalls.length, 1, '同指纹不 force 时直接命中缓存');
});

test('审计表写入异常不影响已落库的生成结果（真实 Prisma 必填约束兜底）', async () => {
  const h = createServiceHarness();
  h.db.auditTrail = { create: async () => { throw new Error('actorName missing'); } };
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({ reviewConfig: { enabled: false, model: '' } }));
  assert.equal(session.status, 'accepted');
  assert.equal(aiItemsOf(session).length, 1);
  assert.equal(session.items.length, 13, '12 项固定基线 + 1 项 AI 增补');
  assert.equal(h.items.length, 13, '生成即写入正式检查项');
  assert.equal(h.judgments.length, 1);
});

test('异模型交叉复核 drop/revise 生效且不自由加项；复核失败或缺 verdicts 降级而不冒充通过', async () => {
  const three = [
    cand('冷启动点火线圈与缸线外观', { part: '点火线圈', group: 'engine_bay', method: 'visual' }),
    cand('怠速进气歧管真空管密封', { part: '进气歧管', group: 'engine_bay', method: 'visual', guideText: '怠速听诊并目视管路接头有无老化裂纹' }),
    cand('变速箱换挡杆机构旷量', { part: '换挡机构', group: 'cabin', method: 'function' })
  ];
  const calls = [];
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.model === 'review-model') {
        assert.ok(body.max_tokens >= 1800, '复核 token 预算至少 1800 防推理模型空输出');
        return jsonResponse({
          verdicts: [
            { index: 0, decision: 'drop', reasonCode: 'low_relevance', reason: '直列四缸新机点火线圈故障关联弱' },
            { index: 1, decision: 'revise', patch: { guideText: '冷车怠速用听诊器贴近歧管接头查漏气嘶鸣，不拆管' } },
            { index: 2, decision: 'revise', patch: { name: '更换变速箱油' } },
            { index: 99, decision: 'drop' }
          ],
          extraItems: [cand('复核私加项')]
        });
      }
      return jsonResponse({ mode: 'maintenance', summary: '凯美瑞定向', items: three });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol' } }, AUTH, h.runOptions());
  assert.equal(session.review.applied, true);
  const reviewedAi = aiItemsOf(session);
  assert.equal(reviewedAi.length, 1);
  assert.equal(reviewedAi[0].name, '怠速进气歧管真空管密封');
  assert.match(reviewedAi[0].guideText, /听诊器/);
  assert.ok(!session.items.some((i) => i.name === '复核私加项'), '复核绝不能私加项目');
  assert.equal(session.review.reviewDroppedCount, 2);

  // 复核返回无 verdicts 数组：按失败降级
  const h2 = createServiceHarness({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'review-model') return jsonResponse({ ok: true });
      return jsonResponse({ mode: 'maintenance', summary: 's', items: three });
    }
  });
  const degraded = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol' } }, AUTH, h2.runOptions());
  assert.equal(degraded.review.applied, false);
  assert.equal(degraded.review.status, 'degraded');
  assert.equal(aiItemsOf(degraded).length, 3);
  assert.equal(baselineItemsOf(degraded).length, 12, '复核降级时固定基线仍完整保留');

  // 主模型全部候选违规或接口 500：不写新会话、不覆盖已有项
  const before = h2.judgments.length;
  const badPrimary = h2.runOptions({
    fetchImpl: async () => jsonResponse({ mode: 'maintenance', summary: 's', items: [cand('拆检变速箱总成', { guideText: '拆解变速箱壳体检查离合器片磨损程度' })] })
  });
  await assert.rejects(() => generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol' }, force: true }, AUTH, badPrimary), (err) => err.status === 502);
  assert.equal(h2.judgments.length, before);
});

test('直写正式清单合并：保留已录结论、更新未做项、清理未做旧 AI 项、保留手动补充、防护栏与锁定', async () => {
  const genItems = [
    cand('气门室盖垫渗油观察', { part: '气门室盖', group: 'engine_bay' }),
    cand('节气门阀体积碳外观', { part: '节气门', group: 'engine_bay' }),
    cand('后副车架衬套举升检查', { part: '后副车架衬套', group: 'lift', method: 'lift', core: false })
  ];
  const h = createServiceHarness({
    order: v2Order({
      vehicleId: 'veh1',
      vehicle: { id: 'veh1', brand: '丰田', model: '凯美瑞', fuelType: '' },
      inspectionItems: [
        { id: 'old_empty', name: '旧未做AI项', checklistKey: 'vp_old1', planSource: 'ai_vehicle', result: '' },
        { id: 'old_unchecked', name: '旧举升未做AI项', checklistKey: 'vp_old3', planSource: 'ai_vehicle', result: 'unchecked' },
        { id: 'old_done', name: '旧已做AI项', checklistKey: 'vp_old2', planSource: 'ai_vehicle', planRequired: true, result: 'normal', note: '正常' },
        { id: 'exist_c1', name: '节气门阀体积碳外观', checklistKey: 'vp_tb_old', planSource: 'ai_vehicle', planRequired: true, result: 'abnormal', handling: 'suggest', bodyPart: '节气门', note: '轻微积碳' },
        { id: 'manual_extra', name: '车主自述异响', planSource: '', result: '' }
      ]
    })
  });
  const generated = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol' } }, AUTH, h.runOptions({
    fetchImpl: async () => jsonResponse({ mode: 'maintenance', summary: 's', items: genItems })
  }));
  const [c0, c1, c2] = aiItemsOf(generated);
  assert.equal(generated.status, 'accepted');
  assert.equal(h.order.vehicle.fuelType, 'petrol', '推断/上送能源类型回写车辆');
  const byKey = (k) => h.items.find((it) => it.checklistKey === k);
  assert.equal(byKey(c0.key).planRequired, true);
  assert.equal(byKey(c0.key).planSource, 'ai_vehicle');
  assert.equal(byKey(c2.key).planRequired, false, '举升项强制非核心必检');
  // 已有同结论的旧行（按名称命中）：原样保留结果、说明、处理结论、部位与必查标记，不被新文案覆盖
  const keptC1 = h.items.find((it) => it.id === 'exist_c1');
  assert.equal(keptC1.result, 'abnormal');
  assert.equal(keptC1.note, '轻微积碳');
  assert.equal(keptC1.handling, 'suggest');
  assert.equal(keptC1.bodyPart, '节气门');
  assert.equal(keptC1.planRequired, true);
  assert.equal(keptC1.checklistKey, 'vp_tb_old', '已录结论行不改 checklistKey');
  assert.equal(h.items.some((it) => it.id === 'old_empty'), false, '未做的旧 AI 行被清理');
  assert.equal(h.items.some((it) => it.id === 'old_unchecked'), false, 'result=unchecked 的旧 AI 行按未做清理');
  const oldDone = h.items.find((it) => it.id === 'old_done');
  assert.equal(oldDone.result, 'normal', '有结论的旧项永远保留');
  assert.equal(oldDone.planSource, 'ai_vehicle', '有结论的旧项留在原分组，不转其他发现');
  assert.equal(h.items.find((it) => it.id === 'manual_extra').name, '车主自述异响', '门店手动补充项不受影响');
  assert.equal(h.items.filter((it) => /^vb_/.test(String(it.checklistKey || ''))).length, 12, '基线 12 项写入且无重复');

  // 已自动写入的会话不可再否决撤回
  await assert.rejects(() => rejectVehicleDetection('o_v2', { sessionId: generated.id }, AUTH, h.runOptions()), (err) => err.status === 409);

  // 预检已完成后拒绝再次生成/采用
  h.order.precheckCompletedAt = new Date();
  await assert.rejects(() => generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol' }, force: true }, AUTH, h.runOptions({
    fetchImpl: async () => jsonResponse({ mode: 'maintenance', summary: 's', items: genItems })
  })), (err) => err.status === 409);
  await assert.rejects(() => adoptVehicleDetection('o_v2', { sessionId: generated.id }, AUTH, h.runOptions()), (err) => err.status === 409);
});

test('重新分析合并：排除名单不加回、按整单出结果不清空未赋结果项、手动项与免费深度项不被清理、已有结论不被覆盖', async () => {
  const reply = { items: [] };
  const h = createServiceHarness({
    fetchImpl: async () => jsonResponse({ mode: 'maintenance', summary: 's', items: reply.items })
  });
  const opts = () => h.runOptions({ reviewConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' } });
  reply.items = [cand('旧未做AI项', { part: '旧部位' }), cand('冷启动点火线圈外观', { part: '点火线圈' })];
  const first = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, opts());
  assert.equal(first.status, 'accepted');
  const firstRows = h.items.length;
  assert.equal(firstRows, 14, '12 基线 + 2 AI 增补');

  // 店员录了一项异常结论，并把基线「电瓶电压与状态」删掉（写入排除名单）
  const coil = h.items.find((it) => it.name === '冷启动点火线圈外观');
  Object.assign(coil, { result: 'abnormal', note: '线圈插头松动', handling: 'suggest', bodyPart: '点火线圈' });
  const excluded = await excludeVehicleDetectionItems('o_v2', { names: ['电瓶电压与状态'] }, AUTH, h.runOptions());
  assert.deepEqual(excluded.excludedNames, ['电瓶电压与状态']);
  assert.deepEqual(h.judgments[0].payload.excludedNames, ['电瓶电压与状态'], '排除名单并入最近会话');

  // 第二次分析：AI 给整单（仍带冷启动线圈 + 制动液），旧未做项不再出现
  reply.items = [cand('冷启动点火线圈外观', { part: '点火线圈' }), cand('制动液含水率检测', { part: '制动液壶', method: 'instrument' })];
  const second = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' }, force: true }, AUTH, opts());
  assert.equal(second.status, 'accepted');
  assert.deepEqual(second.excludedNames, ['电瓶电压与状态'], '生成时继承并透出排除名单');
  const coilAfter = h.items.find((it) => it.id === coil.id);
  assert.equal(coilAfter.result, 'abnormal', '已录结论不被重新分析覆盖');
  assert.equal(coilAfter.note, '线圈插头松动');
  assert.equal(h.items.some((it) => it.name === '旧未做AI项'), false, '上一轮 AI 生成且无结论、本轮不再出现的项被清理');
  assert.equal(h.items.some((it) => /电瓶电压/.test(it.name)), false, '门店删掉的基线项不再加回');
  assert.equal(h.items.some((it) => it.name === '制动液含水率检测'), true, '本轮新增项写入');
  assert.equal(h.items.filter((it) => /^vb_/.test(String(it.checklistKey || ''))).length, 11, '基线 12 - 被删 1 项');

  // 门店追加：免费深度诊断项（ai_vehicle, 无结论）与手动补充项；第三次分析 AI 改出别的项
  h.items.push(
    { id: 'deep_row', name: '缸内内窥镜观察', checklistKey: 'vp_deep', planSource: 'ai_vehicle', planRequired: true, result: '' },
    { id: 'extra_row', name: '车主自述异响', planSource: '', result: '' }
  );
  reply.items = [cand('气门室盖垫渗油观察', { part: '气门室盖' })];
  const third = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' }, force: true }, AUTH, opts());
  assert.equal(third.status, 'accepted');
  assert.equal(h.items.some((it) => it.id === 'deep_row'), true, '门店免费做加入的深度诊断项不被重新分析清理');
  assert.equal(h.items.some((it) => it.id === 'extra_row'), true, '手动补充项不被清理');
  assert.equal(h.items.some((it) => it.id === coil.id && it.result === 'abnormal'), true, '已录结论项持续保留');
  assert.equal(h.items.some((it) => it.name === '制动液含水率检测'), false, '上一轮无结论且本轮未出现的 AI 项被清理');
  assert.equal(h.items.some((it) => /电瓶电压/.test(it.name)), false, '排除名单跨多轮仍生效');

  // 全被排除名单过滤：报错且不写行、不清空既有清单
  const allNames = third.items.map((it) => it.name).concat(['旧未做AI项', '旧已做AI项']);
  const beforeJudgments = h.judgments.length;
  const beforeRows = JSON.stringify(h.items);
  await assert.rejects(() => generateVehicleDetection('o_v2', {
    facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' }, force: true, excludedNames: allNames
  }, AUTH, opts()), (err) => err.status === 502 && err.code === 'VEHICLE_DETECTION_ALL_EXCLUDED');
  assert.equal(h.judgments.length, beforeJudgments, '失败不写新会话');
  assert.equal(JSON.stringify(h.items), beforeRows, '失败不写/不删正式项');
});

test('三页方案：环检固定 3 项不含车门开合；angle 白名单与标签、重跑阈值（里程 <10% 不重跑）', () => {
  assert.deepEqual(VEHICLE_RING_ITEM_KEYS, ['body_parts', 'glass_damage', 'fault_light']);
  assert.equal(ringChecklistItems().length, 3);
  const { shouldRerunVehicleDetection, buildVehicleRerunSnapshot } = require('../../constants/vehicle-precheck');
  const base = { brand: '丰田', model: '凯美瑞', modelYear: '2021', fuelType: 'petrol', mileage: 80000, demand: '冷车启动抖动', fuelLevel: '半箱', ringFindings: '' };
  const prev = buildVehicleRerunSnapshot(base);
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, mileage: 80200 }).rerun, false, '里程差 200 不重跑');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, mileage: 83900 }).rerun, false, '里程差 3900（<4%）不重跑');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, fuelLevel: '三分之一箱' }).rerun, false, '改油量不重跑');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, mileage: 88000 }).rerun, true, '里程涨 10% 重跑');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, mileage: 88000 }).reason, 'mileage');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, demand: '高速刹车抖动' }).reason, 'demand');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, fuelType: 'hev' }).reason, 'fuel_type');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, model: '亚洲龙' }).reason, 'car_model');
  assert.equal(shouldRerunVehicleDetection(prev, { ...base, ringFindings: '左前翼子板划痕明显' }).reason, 'ring_abnormal');
  assert.equal(shouldRerunVehicleDetection(prev, base, false).reason, 'first');

  const { guardDeepSuggestions } = require('../../constants/vehicle-precheck');
  const deep = guardDeepSuggestions([
    { name: '缸内内窥镜积碳观察', part: '气缸', method: 'instrument', guideText: '经火花塞孔伸入内窥镜观察缸壁与活塞顶积碳', purpose: '判断烧机油与拉缸风险', estimatedTime: '30分钟' },
    { name: '拆检变速箱阀体', part: '变速箱', method: 'instrument', guideText: '拆下油底壳检查阀体磨损与电磁阀间隙', purpose: '排查顿挫根源' },
    { name: '更换刹车油测试', part: '制动', method: 'instrument', guideText: '用刹车油含水率笔检测含水量是否超标', purpose: '判断制动液沸点安全' }
  ], { fuelType: 'bev' });
  assert.equal(deep.items.length, 1, '拆件与含水笔含“换”施工词/方法不符项均被过滤');
  assert.equal(deep.items[0].name, '缸内内窥镜积碳观察');

  const { sanitizeVehicleItem } = require('../../constants/vehicle-precheck');
  const withAngle = sanitizeVehicleItem(cand('制动盘边缘台阶观察', { angle: 'value' }));
  assert.equal(withAngle.item.angle, 'value');
  assert.equal(withAngle.item.angleLabel, '保值');
  assert.equal(sanitizeVehicleItem(cand('非法角度测试', { angle: 'profit' })).item.angle, 'safety');
});

test('后端会话落 mode/analysis/deepSuggestions 并透出；deepNames 仅 appendOnly 追加免费深度诊断不清理旧项', async () => {
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'review-model') return jsonResponse({ verdicts: [] });
      return jsonResponse({
        mode: 'maintenance',
        summary: '凯美瑞保养隐患检查',
        analysis: '本车 8 万公里，正处橡胶件与油液老化阶段，重点先排除制动与冷却系统隐患，再查悬挂与密封件。',
        items: [cand('制动液含水率检测', { part: '制动液壶', method: 'instrument', angle: 'safety' }), cand('发动机机脚胶外观', { part: '机脚胶', core: false, angle: 'comfort' })],
        deepSuggestions: [
          { name: '缸内内窥镜观察', part: '气缸', method: 'instrument', guideText: '内窥镜观察缸壁划痕与积碳厚度情况', purpose: '评估活塞环磨损与拉缸风险', estimatedTime: '30分钟' },
          { name: '拆装油底壳检查', part: '油底壳', method: 'instrument', guideText: '拆下油底壳检查内部磨损碎屑情况', purpose: '排查异常磨损' }
        ]
      });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions());
  assert.equal(session.status, 'accepted');
  assert.equal(session.mode, 'maintenance');
  assert.match(session.analysis, /8 万公里/);
  assert.equal(session.deepSuggestions.length, 1, '含拆装施工词的深度建议被后端护栏剔除');
  assert.equal(session.deepSuggestions[0].estimatedTime, '30分钟');
  assert.equal(aiItemsOf(session)[0].angleLabel, '安全');
  assert.equal(h.items.length, 14, '12 项基线 + 2 项 AI 增补直接写入正式清单');

  // 自动直写后再 appendOnly 追加免费深度诊断，主清单不被清掉
  const appended = await adoptVehicleDetection('o_v2', {
    sessionId: session.id,
    items: [],
    deepNames: [session.deepSuggestions[0].name, '不存在的深度项'],
    appendOnly: true
  }, AUTH, h.runOptions());
  assert.equal(appended.adoptedCount, 1);
  assert.equal(h.items.length, 15, 'appendOnly 不清理已直写的主清单项');
  const deepRow = h.items.find((it) => it.name === session.deepSuggestions[0].name);
  assert.ok(deepRow, '免费深度诊断建议落为正式检查项');
  assert.equal(deepRow.planRequired, true);
  assert.equal(deepRow.planSource, 'ai_vehicle');
  assert.equal(deepRow.groupName, '深度诊断', '深度诊断项单独标记，页面统一放到检查清单最下方');
});

test('采用接口 schema 必须保留 deepNames/appendOnly，否则路由层丢弃导致「免费做」静默加入 0 项', async () => {
  const { vehicleDetectionAdoptSchema } = require('../src/schemas/order');
  const parsed = vehicleDetectionAdoptSchema.parse({
    sessionId: 's1', items: [], deepNames: ['冷却系统打压测试'], appendOnly: true
  });
  assert.deepEqual(parsed.deepNames, ['冷却系统打压测试'], '深names不能被 schema 丢弃');
  assert.equal(parsed.appendOnly, true, 'appendOnly 不能被 schema 丢弃');
});

test('生成/排除接口 schema 保留 excludedNames，排除名单按规范名去重', () => {
  const { vehicleDetectionGenerateSchema, vehicleDetectionExcludeSchema } = require('../src/schemas/order');
  const generated = vehicleDetectionGenerateSchema.parse({ facts: { fuelType: 'petrol' }, excludedNames: ['电瓶电压与状态'] });
  assert.deepEqual(generated.excludedNames, ['电瓶电压与状态'], 'generate 不能丢弃 excludedNames');
  const excluded = vehicleDetectionExcludeSchema.parse({ names: ['电瓶电压与状态'] });
  assert.deepEqual(excluded.names, ['电瓶电压与状态']);
  const { normalizeExcludedNames } = require('../src/services/vehicle-detection-service');
  assert.deepEqual(
    normalizeExcludedNames(['电瓶电压', ' 电瓶 电压 ', '电瓶电压检查', '']),
    ['电瓶电压'],
    '空格/尾缀「检查」按规范键去重，空串忽略'
  );
});

test('采用匹配不到任何项必须报错且不改会话/不动清单；旧 result=unchecked 行按未做清理', async () => {
  const h = createServiceHarness({
    order: v2Order({
      vehicleId: 'veh1',
      vehicle: { id: 'veh1', brand: '丰田', model: '凯美瑞', fuelType: 'petrol' },
      inspectionItems: [
        { id: 'old_unchecked', name: '旧未举升AI项', checklistKey: 'vp_old9', planSource: 'ai_vehicle', result: 'unchecked' }
      ]
    }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'review-model') return jsonResponse({ verdicts: [] });
      return jsonResponse({
        summary: 's',
        items: [cand('制动液含水率检测', { part: '制动液壶', method: 'instrument', angle: 'safety' })],
        deepSuggestions: [{ name: '冷却系统打压测试', part: '冷却系统', method: 'instrument', guideText: '外接压力泵打压保压观察压降', purpose: '排除隐性渗漏', estimatedTime: '20分钟' }]
      });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions());
  assert.equal(h.items.some((it) => it.id === 'old_unchecked'), false, '生成直写合并时 result=unchecked 的旧 AI 行按「未做」清理');
  const before = JSON.stringify(h.judgments[0].payload.items);
  const rowsBefore = JSON.stringify(h.items);
  // 传入不存在的深度名：必须报错，会话与正式清单都不能被改写
  await assert.rejects(() => adoptVehicleDetection('o_v2', {
    sessionId: session.id, items: [], deepNames: ['不存在的项'], appendOnly: true
  }, AUTH, h.runOptions()), (err) => err.status === 400);
  assert.equal(JSON.stringify(h.judgments[0].payload.items), before, '失败调用不得改写会话 items');
  assert.equal(JSON.stringify(h.items), rowsBefore, '失败调用不得清理/新增正式项');
  // appendOnly 免费深度项仍可追加
  const appended = await adoptVehicleDetection('o_v2', {
    sessionId: session.id, items: [], deepNames: ['冷却系统打压测试'], appendOnly: true
  }, AUTH, h.runOptions());
  assert.equal(appended.adoptedCount, 1);
  assert.ok(h.items.some((it) => it.name === '冷却系统打压测试'));
});

// ---------- 容灾兜底：生成三级 / 复核跨平台 / 全挂降级 ----------
test('容灾：主模型挂→同平台备1成功，留痕实际模型与兜底级别', async () => {
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model;
      if (m === 'gen-fail') throw new Error('model down');
      if (m === 'review-ok') return jsonResponse({ verdicts: [] });
      return jsonResponse({ mode: 'maintenance', summary: 's', items: [cand('高压线束绝缘外观检查', { part: '高压线束' })] });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'bev', brand: '比亚迪', model: '汉EV' } }, AUTH, h.runOptions({
    primaryConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'gen-fail' },
    fallbackConfigs: [{ enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'gen-ok-fb1' }],
    reviewConfig: { enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'k2', model: 'review-ok' },
    reviewFallbackConfigs: []
  }));
  assert.equal(h.judgments[0].model, 'gen-ok-fb1', '会话记录实际生效的备1模型');
  assert.equal(h.judgments[0].payload.fallback.genLevel, 1);
  assert.equal(aiItemsOf(session).length, 1);
  assert.equal(session.review.applied, true, '复核与备1生成模型不同型号，仍交叉复核');
});

test('容灾：方舟整体挂（主+备1均失败）→跨平台 DashScope 备2成功；复核也跨平台兜底', async () => {
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model;
      if (m === 'gen-fail' || m === 'gen-fail2' || m === 'review-fail') throw new Error('ark down');
      if (m === 'review-ok-dash') return jsonResponse({ verdicts: [] });
      return jsonResponse({ mode: 'maintenance', summary: 's', items: [cand('气门室盖渗油观察', { part: '气门室盖' })] });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({
    primaryConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'gen-fail' },
    fallbackConfigs: [
      { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'gen-fail2' },
      { enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'kd', model: 'gen-ok-dash' }
    ],
    reviewConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'review-fail' },
    reviewFallbackConfigs: [{ enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'kd', model: 'review-ok-dash' }]
  }));
  assert.equal(h.judgments[0].model, 'gen-ok-dash');
  assert.equal(h.judgments[0].payload.fallback.genLevel, 2, '生成走到跨平台备2');
  assert.equal(h.judgments[0].payload.fallback.reviewLevel, 1, '复核走到跨平台备1');
  assert.equal(session.review.applied, true);
  assert.equal(aiItemsOf(session).length, 1);
});

test('容灾：生成所有通道均挂→抛出不可用，不静默落空清单', async () => {
  const h = createServiceHarness({
    fetchImpl: async () => { throw new Error('all down'); }
  });
  await assert.rejects(
    generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({
      primaryConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'gen-fail' },
      fallbackConfigs: [{ enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'kd', model: 'gen-fail2' }],
      reviewConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' },
      reviewFallbackConfigs: []
    })),
    /暂不可用|down/
  );
  assert.equal(h.judgments.length, 0, '全挂时不落库候选');
});

test('容灾：复核主+备均挂→降级生成模型+本地硬护栏，清单仍可用', async () => {
  const h = createServiceHarness({
    fetchImpl: async (url, init) => {
      const m = JSON.parse(init.body).model;
      if (m === 'review-fail' || m === 'review-fail2') throw new Error('review down');
      return jsonResponse({ mode: 'maintenance', summary: 's', items: [cand('气门室盖渗油观察', { part: '气门室盖' })] });
    }
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({
    primaryConfig: { enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'k', model: 'gen-ok' },
    fallbackConfigs: [],
    reviewConfig: { enabled: true, baseUrl: 'https://ark.example/v3', apiKey: 'k', model: 'review-fail' },
    reviewFallbackConfigs: [{ enabled: true, baseUrl: 'https://dash.example/v1', apiKey: 'kd', model: 'review-fail2' }]
  }));
  assert.equal(session.review.applied, false);
  assert.equal(session.review.status, 'degraded');
  assert.equal(aiItemsOf(session).length, 1, '降级后清单仍由生成模型+本地护栏产出');
  assert.equal(session.items.length, 13, 'AI 降级时固定基线照常保留');
  assert.equal(h.judgments[0].payload.fallback.reviewLevel, -1);
});

// ---------- 固定安全基线 + AI 增补 ----------
test('固定安全基线：燃油车 12 项 / 纯电 10 项，能源过滤生效，基线带稳定 key 且不依赖模型', () => {
  const petrol = baselineItemsForFuel('petrol');
  assert.equal(petrol.length, 12);
  const bev = baselineItemsForFuel('bev');
  assert.equal(bev.length, 10, 'BEV 去掉机油与燃油滤芯两项');
  assert.ok(!bev.some((it) => /机油|滤芯/.test(it.name)));
  assert.ok(petrol.every((it) => it.baseline === true && /^vb_/.test(it.key)), '基线 key 固定为 vb_ 前缀');
  assert.ok(petrol.every((it) => it.guideText && it.purpose && it.reason && it.method && it.groupName), '基线自带怎么查/目的/依据，无需 AI');
  const lights = petrol.find((it) => it.key === 'vb_lights');
  assert.match(lights.name, /外部灯光（远近光\/转向\/刹车\/倒车）与喇叭/, '与环检「仪表故障灯」区分命名，点明外部灯光');
  assert.ok(petrol.every((it) => it.method !== 'lift' || it.core === false), '举升项不强标重点必查');
  // 全部基线都能通过现有硬护栏，不会被误当成施工/拆件项
  const guarded = guardVehicleItems(petrol, { fuelType: 'petrol' });
  assert.equal(guarded.items.length, 12, '基线项必须能通过 guardVehicleItems');
});

test('基线合并：基线排前且稳定落库、AI 同名项归并到基线 key、AI 不能减少基线、核心数封顶', () => {
  const ai = [
    { key: 'vp_a1', name: '轮胎磨损与胎压', part: '轮胎', group: 'lift', groupName: '举升底盘', method: 'lift', methodLabel: '举升检查', angle: 'safety', angleLabel: '安全', guideText: 'AI 给的更细轮胎检查说明', purpose: '查胎', reason: '本车依据', core: false, confidence: 'high' },
    { key: 'vp_a2', name: '冷启动点火线圈检查', part: '点火线圈', group: 'engine_bay', groupName: '机舱检查', method: 'visual', methodLabel: '目视', angle: 'safety', angleLabel: '安全', guideText: '冷车检查点火线圈外观', purpose: '排查抖动', reason: '主诉冷车抖动', core: true, confidence: 'high' }
  ];
  const merged = mergeBaselineIntoItems(ai, 'petrol');
  assert.equal(merged.length, 13, '12 项基线 + 1 项未重复的 AI 增补');
  assert.equal(merged[0].baseline, true, '基线排在最前');
  const tire = merged.find((it) => it.name === '轮胎磨损与胎压');
  assert.equal(tire.key, 'vb_tires', 'AI 同名项归并到基线固定 key');
  assert.equal(tire.baseline, true);
  assert.match(tire.guideText, /更细/, '同名时沿用 AI 的针对性文案');
  assert.equal(merged.filter((it) => it.name === '轮胎磨损与胎压').length, 1, '同名不重复');
  assert.ok(merged.some((it) => it.name === '冷启动点火线圈检查' && it.core === true), 'AI 核心增补保留');
  // AI 增补核心超过上限时截断，基线核心优先保留
  const many = Array.from({ length: 10 }, (_, i) => ({ key: 'vp_c' + i, name: '增补核心项' + i, part: '部位' + i, group: 'engine_bay', groupName: '机舱检查', method: 'visual', methodLabel: '目视', angle: 'safety', angleLabel: '安全', guideText: '目视检查', purpose: '排查', reason: '依据', core: true, confidence: 'high' }));
  const capped = mergeBaselineIntoItems(many, 'petrol');
  assert.ok(capped.filter((it) => it.core).length <= MAX_CORE_ITEMS);
  assert.ok(capped.filter((it) => it.baseline && it.core).every((it) => it.core === true), '基线核心不被挤出');
});

test('生成会话 = 固定基线 + AI 增补；AI 重复基线同名项被剔除；管线全挂仍报错不静默落空清单', async () => {
  const h = createServiceHarness({
    fetchImpl: async () => jsonResponse({
      mode: 'maintenance',
      summary: 's',
      items: [
        cand('轮胎磨损与胎压', { part: '轮胎', group: 'lift', method: 'lift', core: false }), // 与基线同名 → 剔除
        cand('冷启动点火线圈外观', { part: '点火线圈', group: 'engine_bay' })
      ]
    })
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({ reviewConfig: { enabled: false, model: '' } }));
  const base = baselineItemsOf(session);
  const ai = aiItemsOf(session);
  assert.equal(base.length, 12, '基线 12 项全部在会话');
  assert.equal(ai.length, 1, '与基线同名的 AI 项被剔除，只留不重复的增补');
  assert.equal(ai[0].name, '冷启动点火线圈外观');
  assert.equal(session.items.length, 13);
  assert.ok(session.items.slice(0, 12).every((it) => it.baseline === true), '基线排在候选清单最前');
});

test('采用落库：基线保留 vb_ 稳定 key 与 baseline 标记，核心按店员入参勾选，未勾的基线不落库', async () => {
  const h = createServiceHarness({
    fetchImpl: async () => jsonResponse({ mode: 'maintenance', summary: 's', items: [cand('冷启动点火线圈外观', { part: '点火线圈', group: 'engine_bay' })] })
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞' } }, AUTH, h.runOptions({ reviewConfig: { enabled: false, model: '' } }));
  // 店员取消勾选了一项基线（vb_dtc）与 AI 增补，且把灯光从重点必查点成了常规项
  const selected = session.items.filter((it) => it.key !== 'vb_dtc' && it.baseline === true);
  const res = await adoptVehicleDetection('o_v2', {
    sessionId: session.id,
    items: selected.map((it) => ({ key: it.key })),
    coreKeys: ['vb_tires', 'vb_12v_battery']
  }, AUTH, h.runOptions());
  const light = h.items.find((it) => it.name === '外部灯光（远近光/转向/刹车/倒车）与喇叭');
  assert.equal(light.checklistKey, 'vb_lights', '基线落库沿用 vb_ key（重载后靠它识别标准项）');
  assert.equal(light.planRequired, false, '店员取消基线的重点必查要生效');
  const battery = h.items.find((it) => it.name === '电瓶电压与状态');
  assert.equal(battery.planRequired, true, '店员给基线加重点必查要生效');
  const tire = h.items.find((it) => it.name === '轮胎磨损与胎压');
  assert.equal(tire.checklistKey, 'vb_tires');
  assert.equal(tire.planRequired, false, '举升基线不因入参 coreKeys 变重点必查');
  assert.equal(h.items.some((it) => it.checklistKey === 'vb_dtc'), false, '未勾选的基线不落库');
  const stored = res.session.items.filter((it) => it.baseline === true);
  assert.equal(stored.length, 11, '会话回传保留已采用的 11 项基线标记');
  assert.ok(stored.every((it) => /^vb_/.test(it.key)), '基线 key 不被重算为 vp_ 哈希');
});

test('工单分流：故障单（mode=fault）不并入全量固定基线，只保留症状相关检查项', async () => {
  const h = createServiceHarness({
    fetchImpl: async () => jsonResponse({
      mode: 'fault',
      summary: '怠速抖动排查',
      items: [cand('节气门积碳与开度检查', { part: '节气门', group: 'engine_bay' })]
    })
  });
  const session = await generateVehicleDetection('o_v2', { facts: { fuelType: 'petrol', brand: '丰田', model: '凯美瑞', demand: '怠速抖动' } }, AUTH, h.runOptions({ reviewConfig: { enabled: false, model: '' } }));
  assert.equal(session.mode, 'fault');
  assert.equal(baselineItemsOf(session).length, 0, '故障单不并入 12 项全量基线');
  assert.equal(session.items.length, 1, '只保留症状相关的 AI 检查项');
  assert.equal(session.items[0].name, '节气门积碳与开度检查');
});
