const crypto = require('crypto');
const { committedPhotos } = require('./photo-pending');
const { missingIntakeEvidencePhotos } = require('../../../constants/vehicle-precheck');

const SNAPSHOT_VERSION = 1;

function iso(value) {
  return value ? new Date(value).toISOString() : null;
}

function intakeCore(order) {
  return {
    plateNumber: order.plateNumber || '',
    vin: order.vehicle && order.vehicle.vin || order.vin || '',
    brand: order.vehicle && order.vehicle.brand || '',
    model: order.vehicle && order.vehicle.model || '',
    intakeMileage: Number(order.intakeMileage) || 0,
    ownerRequest: order.ownerRequest || '',
    fuelLevel: order.fuelLevel || '',
    belongings: order.belongings || '',
    expectedDeliveryAt: iso(order.expectedDeliveryAt)
  };
}

function intakePhotos(order) {
  return committedPhotos(order.photos)
    .filter((photo) => photo.stage === 'intake')
    .slice()
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || new Date(a.createdAt) - new Date(b.createdAt))
    .map((photo) => ({
      id: photo.id,
      url: photo.url || '',
      caption: photo.caption && photo.caption !== '待配文' ? photo.caption : '',
      bodyPart: photo.bodyPart || '',
      evidenceKind: photo.evidenceKind || ''
    }));
}

function intakeAuthorizations(order) {
  return (order.diagnosticAuthorizations || [])
    .slice()
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .map((item) => ({
      id: item.id,
      kind: item.kind || 'deep_diagnosis',
      amountCents: Number(item.amountCents) || 0,
      feeTerms: item.feeTerms || '',
      status: item.status || '',
      confirmedAt: iso(item.confirmedAt),
      confirmedByName: item.confirmedByName || '',
      confirmChannel: item.confirmChannel || 'face'
    }));
}

function buildIntakeSnapshot(order) {
  return {
    version: SNAPSHOT_VERSION,
    core: intakeCore(order),
    photos: intakePhotos(order),
    authorizations: intakeAuthorizations(order)
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      if (value[key] !== undefined) result[key] = canonical(value[key]);
      return result;
    }, {});
  }
  return value;
}

function hashSnapshot(snapshot) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(snapshot)), 'utf8').digest('hex');
}

function intakeRevision(order) {
  return hashSnapshot(buildIntakeSnapshot(order));
}

function intakeReadiness(order) {
  const core = intakeCore(order);
  const missing = [];
  if (!core.plateNumber || core.plateNumber.includes('待登记') || core.plateNumber.startsWith('PENDING_')) missing.push('车牌');
  if (Number(order.precheckSchemaVersion) !== 2 && !core.intakeMileage) missing.push('进店里程');
  if (!core.ownerRequest.trim()) missing.push('车主诉求');
  if (Number(order.precheckSchemaVersion) === 2) {
    missingIntakeEvidencePhotos(committedPhotos(order.photos))
      .forEach((entry) => missing.push(entry.label));
  }
  return { ready: missing.length === 0, missing };
}

// 核心资料、授权、原照片变化或新增接车照片都需要重新核对；其他阶段的检测/施工照片不参与比较。
function compareConfirmedIntake(order, snapshot) {
  if (!snapshot || !snapshot.core) {
    return { changed: false, coreChanged: false, authorizationChanged: false, changedPhotoIds: [], addedPhotoCount: 0 };
  }
  const currentCore = intakeCore(order);
  const coreChanged = Object.keys(snapshot.core).some((key) => currentCore[key] !== snapshot.core[key]);
  const authorizationChanged = hashSnapshot(snapshot.authorizations || []) !== hashSnapshot(intakeAuthorizations(order));
  const currentPhotos = new Map(intakePhotos(order).map((photo) => [photo.id, photo]));
  const changedPhotoIds = [];
  for (const oldPhoto of snapshot.photos || []) {
    const current = currentPhotos.get(oldPhoto.id);
    if (!current || ['url', 'caption', 'bodyPart', 'evidenceKind'].some((key) => current[key] !== oldPhoto[key])) {
      changedPhotoIds.push(oldPhoto.id);
    }
  }
  const oldIds = new Set((snapshot.photos || []).map((photo) => photo.id));
  const addedPhotoCount = intakePhotos(order).filter((photo) => !oldIds.has(photo.id)).length;
  return {
    changed: coreChanged || authorizationChanged || changedPhotoIds.length > 0 || addedPhotoCount > 0,
    coreChanged,
    authorizationChanged,
    changedPhotoIds,
    addedPhotoCount
  };
}

module.exports = {
  SNAPSHOT_VERSION,
  buildIntakeSnapshot,
  hashSnapshot,
  intakeRevision,
  intakeReadiness,
  compareConfirmedIntake
};
