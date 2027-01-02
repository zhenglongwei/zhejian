const mock = require('./mock');
const { sumLines } = require('../utils/format');

const { request, rawRequest, upload } = require('../utils/request');

function useMock() {
  const app = getApp();
  return !app || app.globalData.env !== 'api';
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeOrder(order) {
  if (!order) return order;
  order.quotes = order.quotes || [];
  order.mainQuote = order.mainQuote || null;
  order.supplements = order.supplements || [];
  order.diagnosticAuthorizations = order.diagnosticAuthorizations || [];
  order.amounts = Object.assign({
    quoteTotal: order.mainQuote ? order.mainQuote.total : 0,
    supplementTotal: 0,
    inspectionDiscount: 0,
    otherDiscount: 0,
    due: order.mainQuote ? order.mainQuote.total : 0,
    paid: 0,
    settled: false
  }, order.amounts || {});
  if (!order.workflowStatus) {
    if (order.deliveredAt) order.workflowStatus = 'archived';
    else if (order.cancelledAt) order.workflowStatus = 'ended';
    else if (order.settlement && order.settlement.status === 'settled') order.workflowStatus = 'paid';
    else if (order.qualityStatus === 'passed') {
      const declared = !!(order.finalInspection && order.finalInspection.declared);
      order.workflowStatus = declared ? 'settlement_pending' : 'completion_pending';
    }
    else if (order.qualityStatus === 'pending') order.workflowStatus = 'quality_pending';
    else if (order.qualityStatus === 'rework') order.workflowStatus = 'rework';
    else if (order.repairCompletedAt) order.workflowStatus = 'quality_pending';
    else if (order.startedAt) order.workflowStatus = 'repairing';
    else if (order.assignedToId) order.workflowStatus = 'ready_to_start';
    else if (order.mainQuote && order.mainQuote.status === 'confirmed') order.workflowStatus = 'assignment_pending';
    else if (order.mainQuote && order.mainQuote.status === 'sent') order.workflowStatus = 'quote_pending';
    else if (order.precheckCompletedAt) order.workflowStatus = 'quote_ready';
    else order.workflowStatus = 'prechecking';
  }
  const labels = {
    prechecking: '预检中', quote_ready: '待报价', supplement_ready: '待报价', quote_pending: '报价待车主确认',
    quote_rejected: '报价未接受', assignment_pending: '待派工', ready_to_start: '待开工',
    repairing: '施工中', supplement_pending: '增项待确认', quality_pending: '待竣工检验',
    rework: '返工中', completion_pending: '待竣工检验', settlement_pending: '待结算', paid: '已收款，待交车',
    diagnosis_delivery: '待复原提车', archived: '已交车归档', ended: '已结束'
  };
  order.workflowLabel = order.workflowLabel || labels[order.workflowStatus] || '进行中';
  return order;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms || 80));
}

function findOrder(id) {
  return mock.orders.find((order) => order.id === id);
}

function findCase(id) {
  return mock.cases.find((item) => item.id === id);
}

function matchesFilter(order, filter) {
  if (!filter || filter === 'all') return true;
  if (filter === 'quote') {
    return !order.mainQuote || order.mainQuote.status === 'draft';
  }
  if (filter === 'confirm') {
    return !!order.mainQuote && order.mainQuote.status === 'sent';
  }
  if (filter === 'progress') {
    return order.stage === 'repair' || order.stage === 'done';
  }
  if (filter === 'done') {
    return !!order.deliveredAt;
  }
  return true;
}

function addTimeline(order, text, operator) {
  order.timeline = order.timeline || [];
  order.timeline.push({ at: Date.now(), text, operator });
}

function assertMockRecordsMutable(order, patch, isIntake) {
  if (order.deliveredAt || order.report) throw new Error('本单已交车，维修单记录不能再修改');
  if (isIntake && order.intakeLocked) throw new Error('正式报价发出后，接车信息已锁定');
  if (!order.mainQuote || !['sent', 'confirmed'].includes(order.mainQuote.status)) return;

  if (patch.inspectState && patch.inspectState !== order.inspectState
    && (order.inspectState === 'normal' || !['doing', 'done'].includes(patch.inspectState))) {
    throw new Error('报价发出后，原检测结论不能覆盖或回退；新发现请追加照片和检测项');
  }

  if (Array.isArray(patch.photos)) {
    patch.photos.forEach((photo) => {
      if (photo.caption === '待配文') photo.caption = '';
    });
    const incoming = new Map(patch.photos.map((photo) => [photo.id, photo]));
    const scopedPhotos = (order.photos || []).filter((photo) => {
      return isIntake ? (photo.stage || 'intake') === 'intake' : photo.stage !== 'intake';
    });
    scopedPhotos.forEach((photo) => {
      const next = incoming.get(photo.id);
      if (!next) throw new Error('报价发出后，原照片及说明不可删除');
      if ((photo.url || '') !== (next.url || '')
        || (photo.caption || '') !== (next.caption || '')
        || (photo.stage || 'inspect') !== (next.stage || 'inspect')) {
        throw new Error('报价发出后，原照片及说明不可修改；请保留原记录，仅追加新内容');
      }
    });
  }

  if (Array.isArray(patch.items)) {
    const existingItems = order.inspectionItems || (order.findings || []).map((finding) => ({
      id: finding.id,
      name: finding.title,
      state: finding.severity === 'minor' ? 'watch' : 'fix',
      photoId: finding.photoId || '',
      note: finding.note || ''
    }));
    const incoming = new Map(patch.items.map((item) => [item.id, item]));
    existingItems.forEach((item) => {
      const next = incoming.get(item.id);
      if (!next) throw new Error('报价发出后，原检测项不可删除');
      if ((item.name || '') !== (next.name || '')
        || (item.state || '') !== (next.state || '')
        || (item.photoId || '') !== (next.photoId || '')
        || (item.note || '') !== (next.note || '')) {
        throw new Error('报价发出后，原检测项不可修改；请保留原记录，仅追加新内容');
      }
    });
  }
}

// 列表按 createdAt 游标分页返回 { items, nextCursor }；活跃单（待报价/待确认/进行中）由服务端一次给全。
function listOrders(filter, options) {
  const opts = options || {};
  if (!useMock()) {
    const query = ['filter=' + encodeURIComponent(filter || 'all')];
    if (opts.cursor) query.push('cursor=' + encodeURIComponent(opts.cursor));
    if (opts.limit) query.push('limit=' + encodeURIComponent(opts.limit));
    return request({ url: '/merchant/orders?' + query.join('&') });
  }
  return delay(60).then(() => {
    const pageSize = Number(opts.limit) || 20;
    const matched = mock.orders.filter((order) => matchesFilter(order, filter)).map(normalizeOrder);
    const anchor = opts.cursor ? matched.findIndex((order) => order.id === opts.cursor) : -1;
    const start = anchor >= 0 ? anchor + 1 : 0;
    const items = clone(matched.slice(start, start + pageSize));
    return {
      items,
      nextCursor: start + pageSize < matched.length && items.length ? items[items.length - 1].id : '',
      truncated: false
    };
  });
}

function listTodo() {
  if (!useMock()) return request({ url: '/merchant/orders/todo' });
  return delay(60).then(() => ({
    items: clone(mock.orders.filter((order) => !order.deliveredAt).map(normalizeOrder)),
    truncated: false
  }));
}

function getOverview() {
  if (!useMock()) return request({ url: '/merchant/overview' });
  return delay(60).then(() => {
    const active = mock.orders.filter((order) => !order.deliveredAt && !order.cancelledAt).map(normalizeOrder);
    const statuses = active.map((order) => order.workflowStatus);
    const countIn = (list) => statuses.filter((status) => list.includes(status)).length;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return clone({
      activeCount: active.length,
      doneToday: mock.orders.filter((order) => order.deliveredAt && Number(order.deliveredAt) >= today.getTime()).length,
      truncated: false,
      counts: {
        confirm: countIn(['quote_pending', 'supplement_pending']),
        quote: countIn(['quote_ready', 'supplement_ready']),
        repair: countIn(['repairing', 'rework', 'quality_pending']),
        settlement: countIn(['completion_pending', 'settlement_pending', 'paid'])
      }
    });
  });
}

function ownerRequest(path, options) {
  return rawRequest(Object.assign({
    url: '/owner' + path,
    skipAuth: true,
    skipPermissionRefresh: true
  }, options || {}));
}

function getOwnerIntake(token) {
  return ownerRequest('/intake', { header: { 'x-owner-token': token } });
}

function confirmOwnerIntake(token, payload) {
  return ownerRequest('/intake/confirm', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || {}
  });
}

function getOwnerPrecheckReport(token) {
  return ownerRequest('/precheck', { header: { 'x-owner-token': token } });
}

function getOwnerTeardownReport(token) {
  return ownerRequest('/teardown', { header: { 'x-owner-token': token } });
}

function getPrecheckReport(orderId) {
  return request({ url: '/merchant/orders/' + encodeURIComponent(orderId) + '/precheck-report' });
}

function publishPrecheckReport(orderId, scope) {
  return request({
    url: '/merchant/orders/' + encodeURIComponent(orderId) + '/precheck-report/publish',
    method: 'POST',
    data: scope ? { scope } : {}
  });
}

// 车主对未检查项目要求补检后，门店安排补检；补检进度仍按预检页真实补录的结论自动计算。
function planUncheckedFollowUp(orderId, payload) {
  return request({
    url: '/merchant/orders/' + encodeURIComponent(orderId) + '/unchecked-follow-up',
    method: 'POST',
    data: payload || {}
  });
}

function getOwnerDiagnosis(token) {
  return ownerRequest('/diagnosis', { header: { 'x-owner-token': token } });
}

function confirmOwnerDiagnosis(token, payload) {
  return ownerRequest('/diagnosis/confirm', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || { confirmed: true }
  });
}

// 合并包：预检报告、拆检方案、拆检报价一次发送、一次确认。
function getOwnerPackage(token) {
  return ownerRequest('/package', { header: { 'x-owner-token': token } });
}

function confirmOwnerPackage(token, payload) {
  return ownerRequest('/package/confirm', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || { confirmed: true }
  });
}

function getOwnerQuote(token, quoteId) {
  const suffix = quoteId ? '/' + encodeURIComponent(quoteId) : '';
  return ownerRequest('/quotes' + suffix, { header: { 'x-owner-token': token } });
}

function decideOwnerQuote(token, quoteId, payload) {
  return ownerRequest('/quotes/' + encodeURIComponent(quoteId) + '/decision', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || {}
  });
}

function ackOwnerUnchecked(token, quoteId, payload) {
  return ownerRequest('/quotes/' + encodeURIComponent(quoteId) + '/unchecked-ack', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || {}
  });
}

function getOwnerProgress(token) {
  return ownerRequest('/progress', { header: { 'x-owner-token': token } });
}

function decideOwnerSupplement(token, quoteId, payload) {
  return ownerRequest('/progress/supplements/' + encodeURIComponent(quoteId) + '/decision', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || {}
  });
}

function getOwnerCompletion(token) {
  return ownerRequest('/completion', { header: { 'x-owner-token': token } });
}

function getOwnerSettlement(token) {
  return ownerRequest('/settlement', { header: { 'x-owner-token': token } });
}

function notifyOwnerPayment(token, payload) {
  return ownerRequest('/settlement/payment-notice', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || {}
  });
}

function getOwnerReport(token) {
  return ownerRequest('/report', { header: { 'x-owner-token': token } });
}

function confirmOwnerReport(token, payload) {
  return ownerRequest('/report/confirm', {
    method: 'POST',
    header: { 'x-owner-token': token },
    data: payload || { confirmed: true }
  });
}

function createOwnerLink(orderId, scope, quoteId, authorizationId, reportId) {
  return request({
    url: '/merchant/orders/' + encodeURIComponent(orderId) + '/owner-link',
    method: 'POST',
    data: { scope, quoteId: quoteId || '', authorizationId: authorizationId || '', reportId: reportId || '' }
  });
}

function getOrder(id) {
  if (!useMock()) return request({ url: '/merchant/orders/' + encodeURIComponent(id) });
  return delay(60).then(() => {
    const order = findOrder(id);
    if (!order) throw new Error('维修单不存在');
    return normalizeOrder(clone(order));
  });
}

let pendingCreateOrder = null;

function createOrder() {
  // 建单是重操作，预发/弱网下经常超过默认 15 秒；这里单独放宽到 25 秒，减少「点了没反应」。
  // 不做自动重放：写请求重放会重复建单，超时后由页面先认领已建好的工单再决定是否重试。
  // 连点会叠出多个建单页并发请求：同一时刻只放行一次，其余复用同一个请求，从根上避免重复工单。
  if (!useMock()) {
    if (pendingCreateOrder) return pendingCreateOrder;
    pendingCreateOrder = request({ url: '/merchant/orders', method: 'POST', data: {}, timeout: 25000 })
      .finally(() => { pendingCreateOrder = null; });
    return pendingCreateOrder;
  }
  const id = 'o_' + Date.now();
  const order = {
    id,
    plate: '浙A·待登记',
    vin: '',
    brand: '',
    model: '',
    mileage: '',
    demand: '',
    stage: 'intake',
    inspectState: 'none',
    ownerName: '',
    ownerPhone: '',
    intakeAt: Date.now(),
    expectedDeliveryAt: null,
    deliveredAt: null,
    intakeLocked: false,
    photos: [],
    inspectionItems: [],
    findings: [],
    mainQuote: null,
    quotes: [],
    supplements: [],
    diagnosticAuthorizations: [],
    report: null,
    caseDraftId: null,
    timeline: [{ at: Date.now(), text: '新建维修单', operator: '陈师傅' }]
  };
  mock.orders.unshift(order);
  return delay(60).then(() => normalizeOrder(clone(order)));
}

function updateOrder(orderId, patch) {
  if (!useMock()) {
    const next = Object.assign({}, patch || {});
    const intakeKeys = ['plate', 'vin', 'brand', 'model', 'mileage', 'demand', 'ownerName', 'ownerPhone', 'expectedDeliveryAt'];
    const isIntake = intakeKeys.some((key) => Object.prototype.hasOwnProperty.call(next, key));
    delete next.stage;
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + (isIntake ? '/intake' : '/inspection'),
      method: 'PATCH',
      data: next
    });
  }
  return delay(60).then(() => {
    const order = findOrder(orderId);
    if (!order) throw new Error('维修单不存在');
    const next = Object.assign({}, patch || {});
    const timelineText = next.timelineText;
    delete next.timelineText;
    const intakeKeys = ['plate', 'vin', 'brand', 'model', 'mileage', 'demand', 'ownerName', 'ownerPhone', 'expectedDeliveryAt'];
    const isIntake = intakeKeys.some((key) => Object.prototype.hasOwnProperty.call(next, key));
    assertMockRecordsMutable(order, next, isIntake);

    const prevState = order.inspectState;
    if (next.items) {
      order.inspectionItems = clone(next.items).map((item) => Object.assign({}, item, {
        state: next.inspectState === 'normal' ? 'ok' : item.state
      }));
      order.findings = order.inspectionItems
        .filter((item) => item.state === 'fix' || item.state === 'watch')
        .map((item) => ({
          id: item.id,
          title: item.name,
          severity: item.state === 'fix' ? 'major' : 'minor',
          advice: item.state === 'fix' ? '需处理，已与车主说明' : '建议关注，车主可决定',
          photoId: item.photoId || '',
          note: item.note || ''
        }));
      delete next.items;
    }
    if (next.photos) {
      const incomingPhotos = clone(next.photos).map((photo) => Object.assign({}, photo, {
        captionStatus: photo.caption ? 'confirmed' : 'pending'
      }));
      const managedStage = isIntake ? 'intake' : 'inspect';
      const untouchedPhotos = (order.photos || []).filter((photo) => {
        return isIntake ? (photo.stage || 'intake') !== 'intake' : photo.stage === 'intake';
      });
      next.photos = untouchedPhotos.concat(incomingPhotos.map((photo) => Object.assign({}, photo, {
        stage: photo.stage || managedStage
      })));
    }
    Object.assign(order, next);

    if (timelineText) {
      addTimeline(order, timelineText, '陈师傅');
    } else if (next.inspectState && next.inspectState !== prevState) {
      const map = {
        skipped: '未检测，直接报价',
        doing: '开始检测',
        normal: '检测完成，全车无异常',
        done: '检测完成'
      };
      addTimeline(order, map[next.inspectState] || '更新检测状态', '陈师傅');
    } else {
      addTimeline(order, '更新接车信息', '陈师傅');
    }
    return clone(order);
  });
}

function suggestPhotoCaption(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/photos/caption',
      method: 'POST',
      data: payload,
      timeout: 45000
    });
  }
  return delay(500).then(() => ({
    bodyPart: '',
    note: '',
    caption: '照片中可见检查部位的实际状态，具体现象请店员核对后补充',
    unclear: false,
    cached: false
  }));
}

function listAiJudgments(orderId, filters) {
  const query = filters || {};
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/ai-judgments',
      method: 'GET',
      data: query
    });
  }
  return delay(60).then(() => ({ judgments: [] }));
}

function decideAiJudgment(orderId, judgmentId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/ai-judgments/' + encodeURIComponent(judgmentId) + '/decide',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => ({ id: judgmentId, status: 'accepted' }));
}

function decideAiJudgments(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/ai-judgments/decide',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => ({ judgments: [] }));
}

// 演示环境没有 AI 编排：返回空清单，页面按预检固定项检查。
function emptyPrecheckPlan() {
  return {
    generated: false,
    stale: false,
    canGenerate: false,
    checks: [],
    fixedHints: [],
    roadTest: { decided: false, required: false, reason: '', confidenceLabel: '' },
    teardownItems: [],
    summary: { total: 0, pending: 0, landed: 0, rejected: 0, teardown: 0 }
  };
}

function getPrecheckPlan(orderId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/precheck-plan',
      method: 'GET'
    });
  }
  return delay(60).then(emptyPrecheckPlan);
}

function generatePrecheckPlan(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/precheck-plan',
      method: 'POST',
      data: payload || {},
      timeout: 40000
    });
  }
  return delay(200).then(emptyPrecheckPlan);
}

// v2 车辆检测专用接口：不触发旧 precheck-plan 的直接 accepted 落库，也不走对话框确认。
function getVehicleDetection(orderId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/vehicle-detection',
      method: 'GET'
    });
  }
  return delay(40).then(() => ({ session: null }));
}

function generateVehicleDetection(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/vehicle-detection/generate',
      method: 'POST',
      data: payload || {},
      timeout: 180000
    });
  }
  return delay(120).then(() => ({ id: '', status: 'accepted', items: [], excludedNames: [], review: { status: 'skipped', label: '演示环境未调用模型' } }));
}

function adoptVehicleDetection(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/vehicle-detection/adopt',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(80).then(() => ({ session: null, adoptedCount: 0, deletedCount: 0 }));
}

function rejectVehicleDetection(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/vehicle-detection/reject',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => null);
}

function excludeVehicleDetection(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/vehicle-detection/exclude',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(40).then(() => ({ excludedNames: (payload && payload.names) || [] }));
}

function removePrecheckPlanItem(orderId, judgmentId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/precheck-plan/judgments/'
        + encodeURIComponent(judgmentId),
      method: 'DELETE'
    });
  }
  return delay(60).then(emptyPrecheckPlan);
}

// 拆检是独立环节：独立清单、独立授权、独立报告。演示环境没有拆检数据，返回空视图由页面手工登记。
function emptyTeardown(orderId) {
  const labels = ['预检', '授权', '拆检', '报告'];
  return {
    orderId: orderId || '',
    plate: '',
    vehicle: '',
    finished: false,
    precheckCompleted: false,
    step: 0,
    stepLabel: labels[0],
    steps: labels.map((label, index) => ({ label, done: false, current: index === 0 })),
    canDraft: false,
    canEditItems: false,
    canAuthorize: false,
    canRecord: false,
    canPublish: false,
    abnormalItems: [],
    items: [],
    counts: { total: 0, unbound: 0, authorized: 0, pending: 0, missingResult: 0 },
    missingResultParts: [],
    authorizations: [],
    judgments: [],
    reports: [],
    latestReport: null
  };
}

function getTeardown(orderId) {
  if (!useMock()) {
    return request({ url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown' });
  }
  return delay(60).then(() => emptyTeardown(orderId));
}

function generateTeardownPlan(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/plan',
      method: 'POST',
      data: payload || {},
      timeout: 40000
    });
  }
  return delay(200).then(() => Object.assign(emptyTeardown(orderId), { reused: false, undecided: [] }));
}

function decideTeardownPlanItem(orderId, judgmentId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/plan/judgments/'
        + encodeURIComponent(judgmentId) + '/decide',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => ({ judgment: null, teardown: emptyTeardown(orderId) }));
}

function saveTeardownItems(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/items',
      method: 'PUT',
      data: payload || {}
    });
  }
  return delay(60).then(() => emptyTeardown(orderId));
}

function createTeardownAuthorization(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/authorizations',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => emptyTeardown(orderId));
}

function saveTeardownResults(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/results',
      method: 'PUT',
      data: payload || {}
    });
  }
  return delay(60).then(() => emptyTeardown(orderId));
}

function publishTeardownReport(orderId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/teardown/report/publish',
      method: 'POST',
      data: {}
    });
  }
  return delay(60).then(() => Object.assign(emptyTeardown(orderId), { id: '', version: 0 }));
}

function saveQuote(orderId, lines, options) {
  const extra = options || {};
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/quote',
      method: 'POST',
      data: Object.assign({ lines }, extra)
    });
  }
  return delay(80).then(() => {
    const order = findOrder(orderId);
    if (!order) throw new Error('维修单不存在');
    if (order.deliveredAt || order.report) throw new Error('本单已交车，报价不能再修改');
    if (order.mainQuote && order.mainQuote.status === 'confirmed') throw new Error('车主已确认的报价单不能修改；新增项目请重新发起报价');
    const total = sumLines(lines);
    const quote = {
      id: extra.kind === 'supplement' ? 'qs_' + Date.now() : (order.mainQuote ? order.mainQuote.id : 'q_' + Date.now()),
      kind: extra.kind === 'supplement' ? 'supplement' : 'main',
      version: extra.kind === 'supplement' ? (order.supplements.length + 1) : 1,
      status: 'sent',
      lines: clone(lines),
      total,
      risk: null
    };
    if (quote.kind === 'supplement') {
      order.supplements.push(quote);
      order.quotes.push(quote);
    } else {
      order.mainQuote = quote;
      order.quotes = [quote];
    }
    order.stage = 'quote';
    order.intakeLocked = true;
    addTimeline(order, '报价已发出，等待车主确认', '陈师傅');
    return clone(order);
  });
}

function confirmQuote(orderId) {
  if (!useMock()) return request({ url: '/merchant/orders/' + encodeURIComponent(orderId) + '/confirm', method: 'POST', data: {} });
  return delay(80).then(() => {
    const order = findOrder(orderId);
    if (!order || !order.mainQuote) throw new Error('报价不存在');
    order.mainQuote.status = 'confirmed';
    order.stage = 'repair';
    addTimeline(order, '车主确认报价', '车主本人');
    return clone(order);
  });
}

function handover(orderId, payload) {
  if (!useMock()) return request({ url: '/merchant/orders/' + encodeURIComponent(orderId) + '/handover', method: 'POST', data: payload });
  return delay(80).then(() => {
    const order = findOrder(orderId);
    if (!order) throw new Error('维修单不存在');
    order.stage = 'delivery';
    order.deliveredAt = Date.now();
    order.report = {
      id: 'r_' + Date.now(),
      oldParts: payload.oldParts || 'take',
      cleaned: !!payload.cleaned,
      cleaningDone: !!payload.cleaningDone,
      settled: !!payload.settled,
      note: payload.note || '',
      finalMileage: payload.finalMileage || 0,
      fuelLevel: payload.fuelLevel || '',
      pendingConfirmed: !!payload.pendingConfirmed,
      warrantyConfirmed: !!payload.warrantyConfirmed,
      ownerConfirmed: !!payload.ownerConfirmed,
      warrantyNote: payload.warrantyNote || '',
      recordedByName: '陈师傅'
    };
    (payload.photos || []).forEach((photo) => {
      order.photos = order.photos || [];
  order.pendingPhotos = order.pendingPhotos || [];
      order.photos.push(Object.assign({}, photo, {
        id: 'p_delivery_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        stage: 'delivery',
        captionStatus: 'confirmed',
        previewUrl: photo.url
      }));
    });
    addTimeline(order, '交车完成', '车主本人');

    if (!order.caseDraftId) {
      const caseId = 'c_' + Date.now();
      const firstLine = order.mainQuote && order.mainQuote.lines && order.mainQuote.lines[0];
      mock.cases.unshift({
        id: caseId,
        orderId: order.id,
        title: order.brand + ' ' + order.model + '：' + (firstLine ? firstLine.name : '维修记录'),
        vehicle: order.brand + ' ' + order.model,
        symptom: order.findings && order.findings[0] ? order.findings[0].title : '车主诉求待补充',
        solution: firstLine ? firstLine.name : '施工内容待补充',
        price: order.mainQuote ? order.mainQuote.total : 0,
        status: 'draft',
        qualityScore: 70,
        publishedAt: null,
        cover: '',
        sections: [
          { key: 'intake', title: '车主诉求', body: '系统从维修单带出，待门店补充。' },
          { key: 'finding', title: '检查发现', body: order.findings && order.findings[0] ? order.findings[0].title : '待补充' },
          { key: 'quote', title: '报价', body: order.mainQuote ? '合计 ' + (order.mainQuote.total / 100) + ' 元' : '待补充' },
          { key: 'repair', title: '施工', body: firstLine ? firstLine.name : '待补充' },
          { key: 'delivery', title: '交车', body: '交车完成，待补充说明。' }
        ]
      });
      order.caseDraftId = caseId;
    }

    return clone(order);
  });
}

function uploadImage(filePath, method, options) {
  const meta = options && typeof options === 'object' ? options : {};
  if (!useMock()) {
    const formData = { method: method || 'general' };
    ['orderId', 'stage', 'pendingRef', 'evidenceKind', 'bodyPart'].forEach((key) => {
      if (meta[key] !== undefined && meta[key] !== null && String(meta[key]) !== '') formData[key] = String(meta[key]);
    });
    return upload({
      url: '/merchant/uploads/images',
      filePath,
      formData,
      timeout: 60000
    });
  }
  return delay(120).then(() => ({
    key: 'mock/' + Date.now() + '.jpg',
    url: 'mock://photo/' + Date.now() + '_' + Math.floor(Math.random() * 10000),
    previewUrl: filePath,
    driver: 'mock'
  }));
}

function deletePendingPhoto(orderId, photoId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/pending-photos/' + encodeURIComponent(photoId),
      method: 'DELETE'
    });
  }
  return delay(60).then(() => ({ id: photoId, deleted: true, fileDeleted: false }));
}

function uploadCertification(filePath, kind) {
  if (!useMock()) {
    return upload({
      url: '/merchant/certification/uploads',
      filePath,
      timeout: 60000,
      formData: { kind }
    });
  }
  return Promise.reject(new Error('本地 mock 不上传真实证件'));
}

function getCertification() {
  if (!useMock()) return request({ url: '/merchant/certification' });
  return Promise.reject(new Error('本地 mock 无认证资料'));
}

function submitCertification(payload) {
  if (!useMock()) {
    // 提交要在服务端跑两次 OCR，默认 15s 容易误报网络问题。
    return request({ url: '/merchant/certification', method: 'POST', data: payload, timeout: 60000 });
  }
  return Promise.reject(new Error('本地 mock 不执行资质认证'));
}

function recognizeVehicleImage(filePath, type, fields) {
  if (!useMock()) {
    const formData = { type };
    if (Array.isArray(fields) && fields.length) formData.fields = fields.join(',');
    return upload({
      url: '/merchant/vehicle/ocr',
      filePath,
      formData,
      timeout: 60000
    });
  }
  if (['dashboard', 'odometer', 'fuel_level'].includes(type)) {
    return delay(200).then(() => {
      if (Array.isArray(fields) && fields.length) {
        const picked = { type };
        if (fields.includes('mileage')) picked.mileage = 68000;
        if (fields.includes('fuelLevel')) picked.fuelLevel = '半箱油';
        return picked;
      }
      return { type, mileage: 68000, fuelLevel: '半箱油' };
    });
  }
  return delay(500).then(() => ({
    type,
    plate: '浙A12345',
    vin: 'LSVAM4187C2184847',
    ownerName: '张三'
  }));
}

function decodeVin(vin) {
  if (!useMock()) {
    return request({
      url: '/merchant/vehicle/vin-decode',
      method: 'POST',
      data: { vin },
      timeout: 20000
    });
  }
  return delay(500).then(() => ({
    vin,
    brand: '大众',
    model: '朗逸 2024款',
    source: 'mock'
  }));
}

// 演示环境没有 AI 助手：返回空草稿，页面按手工流程继续。
function emptyAssistantDraft(node) {
  return {
    node: node || 'precheck',
    nodeLabel: '预检',
    aiUsed: false,
    applicable: false,
    model: '',
    notice: '演示环境没有 AI 助手，请手工填写',
    reply: '',
    details: [],
    vehicle: {},
    decoded: null,
    checked: [],
    pending: []
  };
}

function assistantRecognize(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/recognize',
      method: 'POST',
      data: Object.assign({ orderId }, payload || {}),
      timeout: 120000
    });
  }
  return delay(300).then(() => emptyAssistantDraft((payload || {}).node));
}

// 读取某个节点已保存的对话，下次打开直接加载。
function assistantMessages(orderId, node) {
  if (!useMock()) {
    return request({
      url: `/merchant/assistant/messages?orderId=${encodeURIComponent(orderId)}&node=${encodeURIComponent(node || 'precheck')}`
    });
  }
  return delay(60).then(() => ({ messages: [] }));
}

// 跨节点对话记录列表：每个节点有多少条对话，点进去再读该节点的消息。
function assistantThreads(orderId) {
  if (!useMock()) {
    return request({
      url: `/merchant/assistant/threads?orderId=${encodeURIComponent(orderId)}`
    });
  }
  return delay(60).then(() => ({ threads: [] }));
}

function assistantTrace(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/trace',
      method: 'POST',
      data: Object.assign({ orderId }, payload || {})
    });
  }
  return delay(40).then(() => ({ recorded: false }));
}

// 统一工单 agent：页面上下文随消息一起带上，返回回复、动作回执与待确认动作。
function agentRun(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/agent',
      method: 'POST',
      data: Object.assign({ orderId }, payload || {}),
      timeout: 120000
    });
  }
  return delay(300).then(() => ({
    node: (payload && payload.node) || 'precheck',
    nodeLabel: '预检',
    aiUsed: false,
    applicable: false,
    notice: '演示环境没有 AI 助手，请手工填写',
    reply: '',
    actions: [],
    confirmations: [],
    changed: false,
    steps: 0
  }));
}

// 店员确认后执行被拦截的动作。
function agentQuickPrompts(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/agent/quick-prompts',
      method: 'POST',
      data: Object.assign({ orderId }, payload || {}),
      timeout: 15000
    });
  }
  return delay(120).then(() => ({ items: [], source: 'fallback' }));
}

function agentConfirm(orderId, token) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/agent/confirm',
      method: 'POST',
      data: { orderId, token }
    });
  }
  return delay(120).then(() => ({ ok: false, receipt: '', error: '演示环境没有 AI 助手，请手工填写', cues: [], data: {} }));
}

// 撤回最近一步服务端草稿修改：令牌绑定修订号，草稿变了就失效。
function agentUndo(orderId, token) {
  if (!useMock()) {
    return request({
      url: '/merchant/assistant/agent/undo',
      method: 'POST',
      data: { orderId, token },
      timeout: 30000
    });
  }
  return delay(120).then(() => ({ ok: false, receipt: '', error: '演示环境没有 AI 助手，请手工填写', cues: [], data: {} }));
}

// 读取阶段服务端草稿：页面打开或 AI 动作执行后恢复到最新草稿。
function agentDraft(orderId, node) {
  if (!useMock()) {
    return request({
      url: `/merchant/assistant/agent/draft?orderId=${encodeURIComponent(orderId)}&node=${encodeURIComponent(node || 'quote')}`,
      timeout: 20000
    });
  }
  return delay(60).then(() => ({ node: node || 'quote', data: {}, revision: 0, updatedAt: null }));
}

// 同一台车的统一档案：车辆信息 + 历次进店与 AI 对话摘要。
function vehicleArchive(vehicleId) {
  if (!useMock()) return request({ url: `/merchant/vehicles/${encodeURIComponent(vehicleId)}/archive` });
  return delay(80).then(() => ({
    vehicle: { id: vehicleId, plate: '浙A·12345', vin: '', brand: '大众', model: '朗逸', modelYear: '2021', engineModel: '', chassisCode: '', displacement: '', gearbox: '' },
    summary: { orderCount: 0, lastVisitAt: null, lastMileage: 0, totalCents: 0 },
    orders: []
  }));
}

function listCases(filter) {
  if (!useMock()) return request({ url: '/merchant/cases?filter=' + encodeURIComponent(filter || 'all') });
  return delay(60).then(() => {
    return clone(mock.cases.filter((item) => {
      if (!filter || filter === 'all') return true;
      return item.status === filter;
    }));
  });
}

function getCase(id) {
  if (!useMock()) return request({ url: '/merchant/cases/' + encodeURIComponent(id) });
  return delay(60).then(() => {
    const item = findCase(id);
    if (!item) throw new Error('案例不存在');
    return clone(item);
  });
}

// 编辑与图片选择统一走内容版本；images 项为 {sourcePhotoId, excluded, sortOrder}。
function updateCase(id, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id),
      method: 'PATCH',
      data: payload || {}
    });
  }
  return delay(60).then(() => {
    const item = findCase(id);
    if (!item) throw new Error('案例不存在');
    if (item.status === 'published') throw new Error('已发布案例请先撤回');
    const data = payload || {};
    ['title', 'symptom', 'solution'].forEach((key) => {
      if (data[key] !== undefined) item[key] = data[key];
    });
    if (Array.isArray(data.sections)) {
      data.sections.forEach((section) => {
        const old = (item.sections || []).find((entry) => entry.key === section.key);
        if (old) Object.assign(old, section);
        else (item.sections = item.sections || []).push(section);
      });
    }
    item.contentVersion = Number(data.expectedVersion || item.contentVersion || 1) + 1;
    item.summarySaveRequired = false;
    item.reviewStatus = 'stale';
    item.publishConfirmed = false;
    return clone(item);
  });
}

// 重新生成汇总：只覆盖自动生成的段落；fields=true 时连标题、结论等顶部字段一起重写。
function regenerateCaseSummary(id, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/regenerate',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => {
    const item = findCase(id);
    if (!item) throw new Error('案例不存在');
    if (item.status === 'published') throw new Error('已发布案例请先撤回');
    item.contentVersion = Number((payload && payload.expectedVersion) || item.contentVersion || 1) + 1;
    item.summarySaveRequired = false;
    item.reviewStatus = 'stale';
    item.publishConfirmed = false;
    return clone(item);
  });
}

function reviewCase(id, expectedVersion) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/review',
      method: 'POST',
      data: { expectedVersion },
      timeout: 120000
    });
  }
  return delay(80).then(() => ({
    status: 'review_incomplete',
    outcome: 'review_incomplete',
    contentVersion: expectedVersion,
    results: {
      items: [{
        field: '全部公开内容',
        reason: '本地 mock 不执行真实图文检测，不能判定通过',
        suggestion: '请连接 API 环境完成检测'
      }]
    }
  }));
}

function getLatestCaseReview(id) {
  if (!useMock()) {
    return request({ url: '/merchant/cases/' + encodeURIComponent(id) + '/review/latest' });
  }
  return delay(40).then(() => ({
    status: 'review_incomplete',
    results: { items: [{ reason: '本地 mock 没有真实检测批次' }] }
  }));
}

// imageId 必须是案例图片记录 ID；尚未创建记录时先调用 updateCase 保存选择。
// 车牌自动识别：只给出候选打码区域，由店员核对后保存；演示环境不做识别，直接退回手动框选。
function detectCaseImagePlates(id, imageId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/images/' + encodeURIComponent(imageId) + '/auto-mask',
      method: 'POST',
      data: payload || {},
      timeout: 30000
    });
  }
  return delay(200).then(() => ({
    detected: false,
    regions: [],
    notice: '演示环境不做自动识别，请手动框选需要遮挡的位置'
  }));
}

// 自动生成的段落标记「已核对」：不改内容、不影响检测结果。
function markCaseSectionReviewed(id, sectionKey) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/sections/' + encodeURIComponent(sectionKey) + '/reviewed',
      method: 'POST',
      data: {}
    });
  }
  return delay(60).then(() => {
    const item = findCase(id);
    if (!item) throw new Error('案例不存在');
    const section = (item.sections || []).find((entry) => entry.key === sectionKey);
    if (!section) throw new Error('案例正文分组不存在');
    section.reviewedAt = Date.now();
    return { item };
  });
}

function maskCaseImage(id, imageId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/images/' + encodeURIComponent(imageId) + '/mask',
      method: 'POST',
      data: payload || {},
      timeout: 60000
    });
  }
  return Promise.reject(new Error('本地 mock 不生成安全公开副本，请连接 API 环境'));
}

// 生成 / 重新生成案例正文：AI 按工单事实写标题、正文和 FAQ，并筛图打码。
function generateCaseContent(id) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/ai-generate',
      method: 'POST',
      data: {},
      timeout: 60000
    });
  }
  return Promise.reject(new Error('本地 mock 不生成案例正文，请连接 API 环境'));
}

// 「复制文案和图片」：返回拼好的文案与可下载的图片地址（未发布也可用）。
function getCaseCopyPack(id) {
  if (!useMock()) return request({ url: '/merchant/cases/' + encodeURIComponent(id) + '/copy-pack' });
  return getCase(id).then((item) => ({
    caseId: item.id,
    title: item.title,
    text: [item.title, '', item.bodyText || ''].join('\n').trim(),
    images: (item.images || [])
      .filter((image) => !image.excluded && image.publicPreviewUrl)
      .map((image) => ({ imageId: image.id, caption: image.caption || '', url: image.publicPreviewUrl }))
  }));
}

function getCasePublicPreview(id, expectedVersion) {
  const query = expectedVersion ? '?expectedVersion=' + encodeURIComponent(expectedVersion) : '';
  if (!useMock()) {
    return request({ url: '/merchant/cases/' + encodeURIComponent(id) + '/public-preview' + query });
  }
  return getCase(id).then((item) => ({
    contentVersion: item.contentVersion || 1,
    title: item.title,
    symptom: item.symptom,
    solution: item.solution,
    sections: item.sections || [],
    amounts: item.amounts || null,
    priceNote: item.priceNote || '',
    images: (item.images || []).filter((image) => !image.excluded && image.publicPreviewUrl)
  }));
}

function confirmCasePublication(id, expectedVersion) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/confirm',
      method: 'POST',
      data: { expectedVersion }
    });
  }
  return Promise.reject(new Error('请先在 API 环境完成真实检测，再确认公开'));
}

function publishCase(id, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/publish',
      method: 'POST',
      data: payload || {}
    });
  }
  return Promise.reject(new Error('本地 mock 未完成真实检测，不能公开'));
}

function withdrawCase(id, expectedVersion) {
  if (!useMock()) {
    return request({
      url: '/merchant/cases/' + encodeURIComponent(id) + '/withdraw',
      method: 'POST',
      data: { expectedVersion }
    });
  }
  return delay(60).then(() => {
    const item = findCase(id);
    if (!item) throw new Error('案例不存在');
    item.status = 'withdrawn';
    item.publishedAt = null;
    return clone(item);
  });
}

function merchantPost(path, data) {
  if (!useMock()) return request({ url: '/merchant' + path, method: 'POST', data: data || {} });
  return workflowMock(path, data || {});
}

function applyCompletionMock(order, data) {
  const checks = data.checks || {};
  const now = Date.now();
  order.finalChecks = checks;
  order.roadTestDistanceKm = data.roadTestDistanceKm;
  order.roadTestResult = data.roadTestResult;
  order.completionDeclaredAt = order.completionDeclaredAt || now;
  order.completionInspector = data.certificateIssued ? data.inspector : (data.inspector || '');
  order.certificateIssued = data.certificateIssued;
  order.certificateNo = data.certificateIssued ? data.certificateNo : '';
  order.certificateNote = data.certificateIssued ? '' : data.certificateNote;
  order.certificateIssuedAt = data.certificateIssued ? now : null;
  order.finalInspection = {
    declared: true,
    checks,
    roadTestDistanceKm: data.roadTestDistanceKm,
    roadTestResult: data.roadTestResult,
    inspector: data.certificateIssued ? data.inspector : (data.inspector || ''),
    declaredAt: order.completionDeclaredAt,
    certificateIssued: data.certificateIssued,
    certificateNo: data.certificateIssued ? data.certificateNo : '',
    certificateNote: data.certificateIssued ? '' : data.certificateNote
  };
}

function workflowMock(path, data) {
  const parts = path.split('/').filter(Boolean);
  const orderIndex = parts.indexOf('orders');
  const order = orderIndex > -1 ? findOrder(parts[orderIndex + 1]) : null;
  const action = parts[orderIndex + 2];
  return delay(60).then(() => {
    if (path === '/employees') return { employees: [{ id: 'u_chen', name: '陈师傅', roles: ['staff'] }] };
    if (path.startsWith('/appointments')) return { appointments: mock.appointments || [] };
    if (!order) throw new Error('维修单不存在');
    if (action === 'diagnostic-authorizations') {
      order.diagnosticAuthorizations = order.diagnosticAuthorizations || [];
      order.diagnosticAuthorizations.unshift(Object.assign({
        id: 'da_' + Date.now(), status: 'confirmed', confirmedAt: Date.now()
      }, data));
    } else if (action === 'assign') {
      order.assignedToId = data.assignedToId;
      order.assignedToName = '陈师傅';
    } else if (action === 'start') {
      order.startedAt = Date.now();
    } else if (action === 'complete-repair') {
      order.repairCompletedAt = Date.now();
      order.qualityStatus = 'pending';
    } else if (action === 'quality-check') {
      order.qualityStatus = data.passed ? 'passed' : 'rework';
      order.reworkReason = data.reason || '';
      order.qualityChecks = data.passed ? data.checks : null;
      order.qualityNote = data.passed ? data.note || '' : '';
      if (data.projectChecks) {
        order.qualityChecks = Object.assign({}, order.qualityChecks, {
          projectResults: data.projectChecks.map((item) => Object.assign({}, item, { checked: item.result === 'passed' }))
        });
      }
      if (!data.passed) order.repairCompletedAt = null;
      (data.photos || []).forEach((photo) => {
        order.photos = order.photos || [];
        const work = (order.works || order.repairWorks || []).find((item) => item.quoteLineId === photo.quoteLineId);
        order.photos.push(Object.assign({}, photo, {
          id: 'p_quality_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          stage: 'quality',
          workId: work ? work.id : undefined,
          captionStatus: 'confirmed',
          previewUrl: photo.url
        }));
      });
    } else if (action === 'completion-inspection') {
      if (!data.passed) {
        order.qualityStatus = 'rework';
        order.reworkReason = data.reason || '';
        order.qualityChecks = null;
        order.repairCompletedAt = null;
        order.finalChecks = null;
        order.finalInspection = null;
        order.roadTestDistanceKm = null;
        order.roadTestResult = null;
        order.certificateIssued = null;
        order.certificateNo = '';
        order.certificateNote = '';
        order.workflowStatus = 'rework';
      } else {
        order.qualityStatus = 'passed';
        order.qualityNote = data.note || '';
        order.qualityCheckedAt = Date.now();
        order.qualityChecks = Object.assign({}, data.checks || {});
        if (data.projectChecks) {
          order.qualityChecks.projectResults = data.projectChecks.map((item) => Object.assign({}, item, {
            checked: item.result === 'passed'
          }));
        }
        (data.photos || []).forEach((photo) => {
          order.photos = order.photos || [];
          const work = (order.works || order.repairWorks || []).find((item) => item.quoteLineId === photo.quoteLineId);
          order.photos.push(Object.assign({}, photo, {
            id: 'p_quality_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            stage: 'quality',
            workId: work ? work.id : undefined,
            captionStatus: 'confirmed',
            previewUrl: photo.url
          }));
        });
        applyCompletionMock(order, data);
        order.workflowStatus = 'settlement_pending';
      }
    } else if (action === 'completion') {
      applyCompletionMock(order, data);
      order.workflowStatus = 'settlement_pending';
    } else if (action === 'settlement') {
      const total = order.amounts.quoteTotal || (order.mainQuote ? order.mainQuote.total : 0);
      const due = Math.max(0, total - (data.inspectionDiscount || 0) - (data.otherDiscount || 0));
      order.settlement = Object.assign({}, data, { due, quoteTotal: total, status: 'settled', settledAt: Date.now() });
      order.amounts = { quoteTotal: total, due, paid: data.paid, settled: true };
      if (data.kind === 'diagnosis_only') {
        order.endType = 'diagnosis_only';
        order.workflowStatus = 'diagnosis_delivery';
      } else {
        order.workflowStatus = 'paid';
      }
    } else if (action === 'end') {
      order.cancelledAt = Date.now();
      order.endType = data.endType;
      order.cancelReason = data.reason;
    }
    return normalizeOrder(clone(order));
  });
}

function listAppointments(date) {
  if (!useMock()) {
    return request({ url: '/merchant/appointments' + (date ? '?date=' + encodeURIComponent(date) : '') });
  }
  return delay(60).then(() => ({ appointments: clone(mock.appointments || []) }));
}

function createAppointment(payload) {
  if (!useMock()) return request({ url: '/merchant/appointments', method: 'POST', data: payload });
  const item = Object.assign({ id: 'a_' + Date.now(), status: 'booked' }, payload);
  mock.appointments = mock.appointments || [];
  mock.appointments.unshift(item);
  return delay(60).then(() => clone(item));
}

function cancelAppointment(id, reason) {
  if (!useMock()) return request({ url: '/merchant/appointments/' + id + '/cancel', method: 'POST', data: { reason } });
  return delay(60).then(() => {
    const item = (mock.appointments || []).find((entry) => entry.id === id);
    if (item) item.status = 'cancelled';
    return clone(item || {});
  });
}

function arriveAppointment(id) {
  if (!useMock()) return request({ url: '/merchant/appointments/' + id + '/arrive', method: 'POST', data: {} });
  return createOrder().then((order) => {
    const item = (mock.appointments || []).find((entry) => entry.id === id);
    if (item) {
      item.status = 'arrived';
      item.orderId = order.id;
      order.plate = item.plate;
      order.ownerName = item.ownerName;
      order.ownerPhone = item.ownerPhone;
      order.demand = item.request;
    }
    return { appointment: item, order };
  });
}

function listReminders(query) {
  const opts = query || {};
  if (!useMock()) {
    const params = [];
    if (opts.filter) params.push('filter=' + encodeURIComponent(opts.filter));
    if (opts.type) params.push('type=' + encodeURIComponent(opts.type));
    if (opts.vehicleId) params.push('vehicleId=' + encodeURIComponent(opts.vehicleId));
    return request({ url: '/merchant/reminders' + (params.length ? '?' + params.join('&') : '') });
  }
  return delay(60).then(() => {
    const reminders = clone(mock.reminders || []);
    return {
      reminders,
      summary: {
        total: reminders.length,
        overdue: 0,
        due: 0,
        notified: 0,
        upcoming: reminders.length,
        done: 0,
        ignored: 0,
        needsAction: 0
      }
    };
  });
}

function createReminder(payload) {
  if (!useMock()) return request({ url: '/merchant/reminders', method: 'POST', data: payload });
  const item = Object.assign({
    id: 'rem_mock_' + Date.now(),
    status: 'pending',
    stage: 'upcoming',
    typeLabel: '提醒',
    title: '提醒',
    plate: '',
    dueText: '',
    notifyBefore: [30, 15, 7]
  }, payload);
  mock.reminders = mock.reminders || [];
  mock.reminders.unshift(item);
  return delay(60).then(() => clone(item));
}

function updateReminder(id, payload) {
  if (!useMock()) return request({ url: '/merchant/reminders/' + encodeURIComponent(id), method: 'PATCH', data: payload });
  const item = (mock.reminders || []).find((entry) => entry.id === id);
  if (item) Object.assign(item, payload);
  return delay(60).then(() => clone(item || Object.assign({ id }, payload)));
}

function completeReminder(id, resultNote) {
  if (!useMock()) {
    return request({
      url: '/merchant/reminders/' + encodeURIComponent(id) + '/done',
      method: 'POST',
      data: { resultNote: resultNote || '' }
    });
  }
  const item = (mock.reminders || []).find((entry) => entry.id === id);
  if (item) {
    item.status = 'done';
    item.stage = 'done';
    item.resultNote = resultNote || '';
  }
  return delay(60).then(() => clone(item || { id, status: 'done', resultNote: resultNote || '' }));
}

function ignoreReminder(id, reason) {
  if (!useMock()) {
    return request({
      url: '/merchant/reminders/' + encodeURIComponent(id) + '/ignore',
      method: 'POST',
      data: { reason: reason || '' }
    });
  }
  const item = (mock.reminders || []).find((entry) => entry.id === id);
  if (item) {
    item.status = 'ignored';
    item.stage = 'ignored';
    item.resultNote = reason || '';
  }
  return delay(60).then(() => clone(item || { id, status: 'ignored', resultNote: reason || '' }));
}

function getReminderDigest() {
  if (!useMock()) return request({ url: '/merchant/reminders/digest' });
  return delay(30).then(() => ({ configured: false, templateId: '', bound: false, enabled: false, quota: 0, lastDigestAt: 0 }));
}

function subscribeReminderDigest(count) {
  if (!useMock()) {
    return request({
      url: '/merchant/reminders/digest/subscribe',
      method: 'POST',
      data: { count: count || 1 }
    });
  }
  return delay(30).then(() => ({ configured: false, enabled: true, quota: count || 1 }));
}

function getStore() {
  if (!useMock()) return request({ url: '/merchant/store' });
  const app = getApp();
  return delay(30).then(() => ({
    store: Object.assign({ contactName: '' }, app.globalData.store, { certificationStatus: 'none' })
  }));
}

function updateStore(payload) {
  if (!useMock()) return request({ url: '/merchant/store', method: 'PATCH', data: payload });
  return Promise.reject(new Error('本地 mock 不支持修改门店资料'));
}

function mockSubscriptionPayload() {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const periodEnd = now + 5 * day;
  return clone({
    subscription: {
      state: 'trial',
      allowed: true,
      trialEndsAt: new Date(periodEnd).toISOString(),
      paidThroughAt: null,
      periodEndsAt: new Date(periodEnd).toISOString(),
      graceEndsAt: new Date(periodEnd + 7 * day).toISOString(),
      daysLeft: 5,
      rules: { trialDays: 7, graceDays: 7 }
    },
    plans: [
      { key: 'monthly', name: '月付', amount: 9900, days: 30, priceText: '99元/月', periodText: '30天' },
      { key: 'yearly', name: '年付', amount: 99900, days: 365, priceText: '999元/年', periodText: '365天' }
    ],
    payable: false,
    orders: []
  });
}

function getSubscription() {
  if (!useMock()) return request({ url: '/merchant/subscription' });
  return delay(40).then(() => mockSubscriptionPayload());
}

function createSubscriptionOrder(plan) {
  if (!useMock()) return request({ url: '/merchant/subscription/orders', method: 'POST', data: { plan }, timeout: 20000 });
  return Promise.reject(new Error('本地 mock 不支持在线支付'));
}

function syncSubscriptionOrder(orderId) {
  if (!useMock()) {
    return request({
      url: '/merchant/subscription/orders/' + encodeURIComponent(orderId) + '/sync',
      method: 'POST',
      data: {},
      allowAuthRetry: true
    });
  }
  return Promise.reject(new Error('本地 mock 不支持在线支付'));
}

function getRecentFeeTerms() {
  if (!useMock()) return request({ url: '/merchant/fee-terms' });
  return Promise.resolve({ terms: [] });
}

function saveRecentFeeTerm(term) {
  if (!useMock()) return request({ url: '/merchant/fee-terms', method: 'POST', data: { term } });
  return Promise.resolve({ terms: [] });
}

function getCommonParts() {
  if (!useMock()) return request({ url: '/merchant/common-parts' });
  return Promise.resolve({ parts: [] });
}

function listEmployees() {
  if (!useMock()) return request({ url: '/merchant/employees' });
  return merchantPost('/employees', {});
}

function listEmployeesForManage() {
  if (!useMock()) return request({ url: '/merchant/employees/manage' });
  const app = getApp();
  const current = app && app.globalData.user ? app.globalData.user : {};
  const roles = current.roles || [current.role || 'staff'];
  const employees = [
    { id: 'u_owner_demo', name: '演示老板', phone: '', roles: ['owner'], status: 'active', wechatBound: true, wechatBoundAt: Date.now(), createdAt: Date.now() },
    { id: 'u_001', name: '陈师傅', phone: '', roles: ['staff'], status: 'active', wechatBound: false, wechatBoundAt: null, createdAt: Date.now() },
    { id: 'u_tech_demo', name: '演示员工', phone: '', roles: ['staff'], status: 'active', wechatBound: false, wechatBoundAt: null, createdAt: Date.now() }
  ];
  if (!roles.includes('owner')) {
    const error = new Error('当前角色无此操作权限');
    error.statusCode = 403;
    error.code = 'FORBIDDEN';
    return Promise.reject(error);
  }
  return delay(60).then(() => ({ employees }));
}

function createEmployee(payload) {
  if (!useMock()) {
    return request({ url: '/merchant/employees', method: 'POST', data: payload });
  }
  return Promise.reject(new Error('本地 mock 仅支持查看员工列表；新增与管理请连接后端 JWT 环境'));
}

function updateEmployee(id, payload) {
  if (!useMock()) {
    return request({ url: '/merchant/employees/' + encodeURIComponent(id), method: 'PATCH', data: payload });
  }
  return Promise.reject(new Error('本地 mock 不支持员工资料修改'));
}

function unbindEmployee(id) {
  if (!useMock()) {
    return request({ url: '/merchant/employees/' + encodeURIComponent(id) + '/unbind', method: 'POST', data: {} });
  }
  return Promise.reject(new Error('本地 mock 不支持解绑微信'));
}

function createEmployeeInvite(id) {
  if (!useMock()) {
    return request({ url: '/merchant/employees/' + encodeURIComponent(id) + '/invites', method: 'POST', data: {} });
  }
  return Promise.reject(new Error('本地 mock 不生成真实绑定码'));
}

function diagnose(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/diagnostic-authorizations', payload);
}

function assignOrder(orderId, assignedToId) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/assign', { assignedToId });
}

function startRepair(orderId) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/start', {});
}

function completeRepair(orderId) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/complete-repair', {});
}

function saveWorkEvidence(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-evidence',
      method: 'PUT',
      data: payload
    });
  }
  const lines = [];
  (mock.orders.find((order) => order.id === orderId)?.quotes || []).forEach((quote) => {
    (quote.lines || []).forEach((line) => lines.push(line));
  });
  const line = lines.find((item) => item.id === payload.quoteLineId);
  if (!line) return Promise.reject(new Error('施工项目不存在'));
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/work-evidence', payload).then((order) => {
    order.works = order.works || [];
    const existing = order.works.find((item) => item.quoteLineId === payload.quoteLineId);
    const work = Object.assign(existing || { id: 'w_' + Date.now(), quoteLineId: payload.quoteLineId }, payload, {
      completedAt: payload.complete ? Date.now() : (existing && existing.completedAt) || null
    });
    if (!existing) order.works.push(work);
    (payload.photos || []).forEach((photo) => {
      if (!photo.id) {
        order.photos = order.photos || [];
        order.photos.push(Object.assign({}, photo, {
          id: 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          stage: 'repair',
          workId: work.id,
          captionStatus: 'confirmed',
          previewUrl: photo.url
        }));
      }
    });
    return normalizeOrder(clone(order));
  });
}

function workAi(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-evidence/ai',
      method: 'POST',
      data: payload,
      timeout: 60000
    });
  }
  if (payload && payload.action === 'recognize') {
    return delay(400).then(() => ({
      note: payload.note || '已完成照片对应的施工内容（演示）',
      unclear: false,
      message: ''
    }));
  }
  return delay(400).then(() => ({
    note: payload.note || '',
    missing: [],
    completionPending: false,
    photoChecks: []
  }));
}

// 演示环境没有施工留证 AI 辅助：返回空视图，页面按手工流程继续。
function emptyWorkAssist(orderId) {
  const zero = { total: 0, pending: 0, accepted: 0, rejected: 0 };
  return {
    orderId: orderId || '',
    canAssist: false,
    stage: 'work',
    stageLabel: '施工',
    gaps: [],
    notes: [],
    photos: [],
    history: [],
    counts: { gaps: zero, notes: zero, photos: zero },
    drafted: 0,
    skipped: 0,
    failures: [],
    attributions: [],
    visionUsed: false
  };
}

function getWorkAssist(orderId) {
  if (!useMock()) {
    return request({ url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-assist' });
  }
  return delay(60).then(() => emptyWorkAssist(orderId));
}

function scanWorkAssist(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-assist/scan',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(120).then(() => emptyWorkAssist(orderId));
}

function draftWorkNotes(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-assist/notes',
      method: 'POST',
      data: payload || {},
      timeout: 60000
    });
  }
  return delay(120).then(() => emptyWorkAssist(orderId));
}

function attributeWorkPhotos(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-assist/photos',
      method: 'POST',
      data: payload || {},
      timeout: 60000
    });
  }
  return delay(120).then(() => emptyWorkAssist(orderId));
}

function decideWorkAssist(orderId, judgmentId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/work-assist/judgments/'
        + encodeURIComponent(judgmentId) + '/decide',
      method: 'POST',
      data: payload || {}
    });
  }
  return delay(60).then(() => ({ judgment: null, assist: emptyWorkAssist(orderId) }));
}

// 交车报告全文默认起草：演示环境没有 AI，返回空草稿由页面按手工填写继续。
function draftDeliveryReport(orderId, payload) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/delivery-report/draft',
      method: 'POST',
      data: payload || {},
      timeout: 60000
    });
  }
  return delay(120).then(() => ({ aiUsed: false, notice: '', sections: [] }));
}

function suggestDeliveryReport(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/delivery-report/ai', payload);
}

function qualityCheck(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/quality-check', payload);
}

function saveCompletion(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/completion', payload);
}

function submitCompletionInspection(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/completion-inspection', payload);
}

function settleOrder(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/settlement', payload);
}

function endOrder(orderId, payload) {
  return merchantPost('/orders/' + encodeURIComponent(orderId) + '/end', payload);
}

function confirmQuoteById(orderId, quoteId) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/quotes/' + encodeURIComponent(quoteId) + '/confirm',
      method: 'POST',
      data: {}
    });
  }
  return delay(60).then(() => {
    const order = findOrder(orderId);
    const quote = order && order.quotes.find((item) => item.id === quoteId);
    if (quote) {
      quote.status = 'confirmed';
      quote.confirmedAt = Date.now();
      if (quote.kind === 'main') order.mainQuote = quote;
    }
    return normalizeOrder(clone(order || {}));
  });
}

function rejectQuote(orderId, quoteId, reason) {
  if (!useMock()) {
    return request({
      url: '/merchant/orders/' + encodeURIComponent(orderId) + '/quotes/' + encodeURIComponent(quoteId) + '/reject',
      method: 'POST',
      data: { reason }
    });
  }
  return delay(60).then(() => {
    const order = findOrder(orderId);
    const quote = order && order.quotes.find((item) => item.id === quoteId);
    if (quote) {
      quote.status = 'rejected';
      quote.rejectionReason = reason;
      quote.rejectedAt = Date.now();
    }
    return normalizeOrder(clone(order || {}));
  });
}

module.exports = {
  get USE_MOCK() {
    return useMock();
  },
  listOrders,
  listTodo,
  getOverview,
  getOrder,
  getOwnerIntake,
  confirmOwnerIntake,
  getOwnerPrecheckReport,
  getOwnerTeardownReport,
  getPrecheckReport,
  publishPrecheckReport,
  planUncheckedFollowUp,
  getOwnerQuote,
  decideOwnerQuote,
  ackOwnerUnchecked,
  getOwnerDiagnosis,
  confirmOwnerDiagnosis,
  getOwnerPackage,
  confirmOwnerPackage,
  getOwnerProgress,
  decideOwnerSupplement,
  getOwnerCompletion,
  getOwnerSettlement,
  notifyOwnerPayment,
  getOwnerReport,
  confirmOwnerReport,
  createOwnerLink,
  createOrder,
  updateOrder,
  uploadImage,
  deletePendingPhoto,
  uploadCertification,
  getCertification,
  submitCertification,
  recognizeVehicleImage,
  decodeVin,
  assistantRecognize,
  assistantMessages,
  assistantThreads,
  assistantTrace,
  agentRun,
  agentQuickPrompts,
  agentConfirm,
  agentUndo,
  agentDraft,
  vehicleArchive,
  saveQuote,
  suggestPhotoCaption,
  listAiJudgments,
  decideAiJudgment,
  decideAiJudgments,
  getPrecheckPlan,
  generatePrecheckPlan,
  removePrecheckPlanItem,
  getVehicleDetection,
  generateVehicleDetection,
  adoptVehicleDetection,
  rejectVehicleDetection,
  excludeVehicleDetection,
  getTeardown,
  generateTeardownPlan,
  decideTeardownPlanItem,
  saveTeardownItems,
  createTeardownAuthorization,
  saveTeardownResults,
  publishTeardownReport,
  confirmQuote,
  confirmQuoteById,
  rejectQuote,
  listAppointments,
  createAppointment,
  cancelAppointment,
  arriveAppointment,
  listReminders,
  createReminder,
  updateReminder,
  completeReminder,
  ignoreReminder,
  getReminderDigest,
  subscribeReminderDigest,
  getStore,
  updateStore,
  getSubscription,
  createSubscriptionOrder,
  syncSubscriptionOrder,
  getRecentFeeTerms,
  saveRecentFeeTerm,
  getCommonParts,
  listEmployees,
  listEmployeesForManage,
  createEmployee,
  updateEmployee,
  unbindEmployee,
  createEmployeeInvite,
  diagnose,
  assignOrder,
  startRepair,
  completeRepair,
  saveWorkEvidence,
  workAi,
  getWorkAssist,
  scanWorkAssist,
  draftWorkNotes,
  attributeWorkPhotos,
  decideWorkAssist,
  suggestDeliveryReport,
  draftDeliveryReport,
  qualityCheck,
  saveCompletion,
  submitCompletionInspection,
  settleOrder,
  endOrder,
  handover,
  listCases,
  getCase,
  updateCase,
  regenerateCaseSummary,
  reviewCase,
  getLatestCaseReview,
  maskCaseImage,
  detectCaseImagePlates,
  markCaseSectionReviewed,
  getCasePublicPreview,
  generateCaseContent,
  getCaseCopyPack,
  confirmCasePublication,
  publishCase,
  withdrawCase
};
