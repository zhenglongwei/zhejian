// 施工能力层：派工、开工、逐项施工留证、单项完工与提交质检，复用施工与流程服务同一套校验。
const workflowService = require('../workflow-service');
const workService = require('../work-service');
const employeeService = require('../employee-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  dbOf,
  loadOrderFor,
  normalizeEvidencePhotos
} = require('./stage-helpers');
const { badRequest, conflict } = require('../../lib/http-error');
const {
  WORK_PHOTO_KINDS,
  confirmedRepairLines,
  linePartInfo,
  photosForWork,
  workMissingEvidence,
  storedSharedFinishPhoto
} = require('../../domain/evidence');

function resolveServices(services) {
  const source = services || {};
  return {
    workflow: serviceOf(source, 'workflowService', workflowService),
    work: serviceOf(source, 'workService', workService),
    employees: serviceOf(source, 'employeeService', employeeService),
    orderService: orderServiceOf(source),
    db: dbOf(source)
  };
}

async function listActiveEmployees(auth, services) {
  const resolved = resolveServices(services);
  if (resolved.employees && typeof resolved.employees.listEmployees === 'function') {
    const result = await resolved.employees.listEmployees(auth.storeId, { includePhone: false });
    const list = Array.isArray(result) ? result : ((result && result.employees) || []);
    return list.filter((item) => !item.status || item.status === 'active');
  }
  const db = resolved.db;
  if (db && db.employee && typeof db.employee.findMany === 'function') {
    const list = await db.employee.findMany({
      where: { storeId: auth.storeId, status: 'active' },
      select: { id: true, name: true, roles: true },
      orderBy: { createdAt: 'asc' }
    });
    return list.map((item) => ({ id: item.id, name: item.name, roles: item.roles || '' }));
  }
  return [];
}

function lineView(order, entry) {
  const line = entry.line;
  const work = (order.repairWorks || []).find((item) => item.quoteLineId === line.id) || null;
  const photos = work
    ? (order.photos || []).filter((photo) => photo.workId === work.id)
    : [];
  // 旧件依据可以是本项照片，也可以引用预检/接车时登记并带入的旧件照片。
  const evidencePhotos = work ? photosForWork(order, work.id) : [];
  const shared = work ? storedSharedFinishPhoto(order, work) : null;
  const missing = workMissingEvidence(line, work || {}, evidencePhotos, {
    requireActionBasis: true,
    allowGeneratedNote: true,
    sharedFinishPhoto: shared
  });
  return {
    quoteLineId: line.id,
    name: line.name,
    qty: line.qty,
    partInfo: linePartInfo(line),
    work: work ? {
      id: work.id,
      note: work.note || '',
      actionBasis: work.actionBasis || '',
      actionBasisNote: work.actionBasisNote || '',
      oldPartsStatus: work.oldPartsStatus || '',
      oldPartsNote: work.oldPartsNote || '',
      oldPartPhotoIds: work.oldPartPhotoIds || [],
      station: work.station || '',
      sharedFinishPhotoId: work.sharedFinishPhotoId || '',
      completed: !!work.completedAt,
      completedAt: work.completedAt || null
    } : null,
    photos: photos.map((photo) => ({
      id: photo.id,
      url: photo.url,
      evidenceKind: photo.evidenceKind || '',
      caption: photo.caption || ''
    })),
    missing
  };
}

async function readWorkState(orderId, auth, services) {
  const resolved = resolveServices(services);
  const order = await loadOrderFor(orderId, auth, services);
  const lines = confirmedRepairLines(order);
  const employees = await listActiveEmployees(auth, services);
  return {
    assignedToId: order.assignedToId || '',
    assignedToName: order.assignedTo ? order.assignedTo.name : '',
    started: !!order.startedAt,
    startedAt: order.startedAt || null,
    repairCompleted: !!order.repairCompletedAt,
    qualityStatus: order.qualityStatus || '',
    qualityNote: order.qualityNote || '',
    reworkReason: order.reworkReason || '',
    reworkCount: order.reworkCount || 0,
    employees: employees.map((item) => ({ id: item.id, name: item.name })),
    projects: lines.map((entry) => lineView(order, entry)),
    missingByProject: lines.map((entry) => {
      const item = lineView(order, entry);
      return { name: item.name, missing: item.missing };
    }).filter((item) => item.missing.length),
    canCompleteRepair: !!order.startedAt && !order.repairCompletedAt && lines.length > 0
  };
}

async function resolveEmployee(orderId, auth, services, input) {
  const employees = await listActiveEmployees(auth, services);
  const target = cleanText(input && (input.employeeId || input.name), 80);
  if (!target) throw badRequest('请说明要派工给哪位施工人员');
  const exact = employees.find((item) => item.id === target || item.name === target);
  if (exact) return exact;
  const loose = employees.filter((item) => item.name.includes(target) || target.includes(item.name));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) throw badRequest(`找到多位相近的施工人员（${loose.map((item) => item.name).join('、')}），请写完整姓名`);
  throw badRequest(`门店没有找到施工人员「${target}」`);
}

async function assignRepair(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const employee = await resolveEmployee(orderId, auth, services, args || {});
  await resolved.workflow.assign(orderId, { assignedToId: employee.id }, auth);
  return {
    ok: true,
    receipt: `已派工给 ${employee.name}`,
    data: { assignedToId: employee.id, assignedToName: employee.name },
    cues: [{ type: 'assign', stage: 'work', item: employee.name }, { type: 'refresh', stage: 'work' }]
  };
}

async function startRepair(orderId, auth, services) {
  const resolved = resolveServices(services);
  await resolved.workflow.start(orderId, auth);
  return {
    ok: true,
    receipt: '已开始施工',
    data: { started: true },
    cues: [{ type: 'start', stage: 'work' }, { type: 'refresh', stage: 'work' }]
  };
}

async function resolveLine(order, args, options = {}) {
  const entries = confirmedRepairLines(order);
  const target = cleanText(args.quoteLineId || args.project || args.name, 160);
  if (!target) throw badRequest('请说明是哪一项施工项目');
  const byId = entries.find(({ line }) => line.id === target);
  if (byId) return byId;
  const exact = entries.find(({ line }) => line.name === target);
  if (exact) return exact;
  const loose = entries.filter(({ line }) => line.name.includes(target) || target.includes(line.name));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    throw badRequest(`找到多个相近的施工项目（${loose.map(({ line }) => line.name).join('、')}），请写完整项目名`);
  }
  if (options.complete) throw conflict(`「${target}」不在已确认的施工项目里`);
  throw badRequest(`已确认报价里没有「${target}」这个施工项目`);
}

function buildWorkPayload(args, order, storeId) {
  const input = args || {};
  const payload = {};
  if (input.note !== undefined) payload.note = cleanText(input.note, 1000);
  if (input.actionBasis !== undefined) payload.actionBasis = cleanText(input.actionBasis, 40);
  if (input.actionBasisNote !== undefined) payload.actionBasisNote = cleanText(input.actionBasisNote, 300);
  if (input.oldPartsStatus !== undefined) payload.oldPartsStatus = cleanText(input.oldPartsStatus, 30);
  if (input.oldPartsNote !== undefined) payload.oldPartsNote = cleanText(input.oldPartsNote, 300);
  if (input.station !== undefined) payload.station = cleanText(input.station, 40);
  if (input.sharedFinishPhotoId !== undefined) payload.sharedFinishPhotoId = cleanText(input.sharedFinishPhotoId, 80);
  if (input.oldPartPhotoIds !== undefined) {
    payload.oldPartPhotoIds = (Array.isArray(input.oldPartPhotoIds) ? input.oldPartPhotoIds : [])
      .map((id) => cleanText(id, 80))
      .filter(Boolean);
  }
  payload.photos = normalizeEvidencePhotos(input.photos, storeId, {
    allowedKinds: WORK_PHOTO_KINDS,
    defaultKind: 'finish',
    captionMax: 200,
    max: 30
  });
  return payload;
}

async function saveWorkEvidence(orderId, args, auth, services, options = {}) {
  const resolved = resolveServices(services);
  const order = await loadOrderFor(orderId, auth, services);
  const target = await resolveLine(order, args, { complete: !!options.complete });
  const payload = buildWorkPayload(args, order, auth.storeId);
  payload.quoteLineId = target.line.id;
  payload.complete = !!options.complete;
  const updated = await resolved.work.saveWorkEvidence(orderId, payload, auth);
  const name = target.line.name;
  const result = options.complete
    ? `「${name}」已完工并保存施工证据`
    : `已保存「${name}」的施工记录${payload.photos.length ? `与 ${payload.photos.length} 张照片` : ''}`;
  return {
    ok: true,
    receipt: options.complete ? result : `${result}，尚未标记完工`,
    data: {
      quoteLineId: target.line.id,
      project: name,
      complete: !!options.complete,
      work: (updated && updated.repairWorks ? updated.repairWorks : (updated.works || []))
        .find((item) => item.quoteLineId === target.line.id) || null
    },
    cues: [
      { type: 'fill', stage: 'work', item: name, fields: ['photos', 'note'] },
      ...(options.complete ? [{ type: 'complete', stage: 'work', item: name }] : []),
      { type: 'refresh', stage: 'work' }
    ]
  };
}

async function completeWorkItem(orderId, args, auth, services) {
  return saveWorkEvidence(orderId, args, auth, services, { complete: true });
}

async function completeRepair(orderId, auth, services) {
  const resolved = resolveServices(services);
  await resolved.workflow.completeRepair(orderId, auth);
  return {
    ok: true,
    receipt: '施工已提交质检',
    data: { qualityStatus: 'pending' },
    cues: [{ type: 'submitQuality', stage: 'work' }, { type: 'refresh', stage: 'work' }]
  };
}

module.exports = {
  readWorkState,
  listActiveEmployees,
  assignRepair,
  startRepair,
  saveWorkEvidence,
  completeWorkItem,
  completeRepair
};
