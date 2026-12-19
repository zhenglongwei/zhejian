require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { PRECHECK_CHECKLIST } = require('../../constants/precheck-checklist');

const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const prisma = new PrismaClient();
const storage = require('../src/services/storage-service');
const baseUrl = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000/api/v1';

function headersFor(storeId, employeeId) {
  if ((process.env.AUTH_MODE || 'mock') === 'jwt') {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${jwt.sign({ storeId, employeeId, aud: 'merchant' }, process.env.JWT_SECRET, { expiresIn: '10m' })}`
    };
  }
  return { 'content-type': 'application/json', 'x-store-id': storeId, 'x-employee-id': employeeId };
}

const mainHeaders = headersFor('s_001', 'u_001');
const otherHeaders = headersFor('s_other', 'u_other');
let orderId;
let vehicleId;
const auxiliaryOrderIds = [];
const appointmentIds = [];

async function request(path, options) {
  const config = options || {};
  const response = await fetch(baseUrl + path, {
    method: config.method || 'GET',
    headers: { 'content-type': 'application/json', ...(config.headers || mainHeaders) },
    body: config.body ? JSON.stringify(config.body) : undefined
  });
  const body = await response.json();
  return { status: response.status, body };
}

function expectSuccess(result) {
  assert.equal(result.status >= 200 && result.status < 300, true, JSON.stringify(result.body));
  assert.equal(result.body.code, 0);
  return result.body.data;
}

// 快速上检必检项（举升组未举升时记不适用）
function quickChecklistItems() {
  const items = [];
  for (const group of PRECHECK_CHECKLIST) {
    for (const entry of group.items) {
      if (entry.quick !== 'required') continue;
      items.push({
        key: 'c_' + entry.key,
        checklistKey: entry.key,
        name: entry.name,
        groupName: group.groupName,
        result: group.liftRequired ? 'na' : 'normal',
        note: group.liftRequired ? '未举升，无法检查' : ''
      });
    }
  }
  return items;
}

async function completeQuickPrecheck(orderId, overrides = {}) {
  return expectSuccess(await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: {
      inspectState: 'done',
      complete: true,
      precheckMode: 'quick',
      liftDone: false,
      items: quickChecklistItems(),
      ...overrides
    }
  }));
}

async function cleanup() {
  if (appointmentIds.length) {
    await prisma.appointment.deleteMany({ where: { id: { in: appointmentIds } } });
  }
  if (orderId) {
    await prisma.publicCase.deleteMany({ where: { orderId } });
    await prisma.auditTrail.deleteMany({ where: { orderId } });
    await prisma.repairOrder.deleteMany({ where: { id: orderId } });
  }
  if (auxiliaryOrderIds.length) {
    await prisma.publicCase.deleteMany({ where: { orderId: { in: auxiliaryOrderIds } } });
    await prisma.auditTrail.deleteMany({ where: { orderId: { in: auxiliaryOrderIds } } });
    const auxiliaryVehicles = await prisma.repairOrder.findMany({
      where: { id: { in: auxiliaryOrderIds } },
      select: { vehicleId: true }
    });
    await prisma.repairOrder.deleteMany({ where: { id: { in: auxiliaryOrderIds } } });
    await prisma.vehicle.deleteMany({
      where: { id: { in: auxiliaryVehicles.map((order) => order.vehicleId) } }
    });
  }
  if (vehicleId) await prisma.vehicle.deleteMany({ where: { id: vehicleId } });
  await prisma.employee.deleteMany({ where: { id: 'u_owner_http' } });
  await prisma.store.updateMany({ where: { id: 's_001' }, data: { certificateNoteDefault: '' } });
  await prisma.employee.deleteMany({ where: { id: 'u_other' } });
  await prisma.store.deleteMany({ where: { id: 's_other' } });
}

(async () => {
  await cleanup();
  await prisma.store.create({ data: { id: 's_other', name: '隔离测试门店' } });
  await prisma.employee.create({ data: { id: 'u_other', storeId: 's_other', name: '隔离测试员' } });
  await prisma.storeCertification.upsert({
    where: { storeId: 's_001' },
    update: { status: 'approved' },
    create: { storeId: 's_001', status: 'approved', creditCode: 'TEST-S001-HTTP' }
  });

  const health = expectSuccess(await request('/health'));
  assert.equal(health.ok, true);
  console.log('1. health: ok');

  const orders = expectSuccess(await request('/merchant/orders?filter=all'));
  assert.equal(Array.isArray(orders), true);
  console.log(`2. seeded order list: ${orders.length} records`);

  const created = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  orderId = created.id;
  vehicleId = (await prisma.repairOrder.findUnique({ where: { id: orderId } })).vehicleId;
  assert.equal(created.stage, 'intake');
  console.log('3. create order: ok');

  const intake = expectSuccess(await request(`/merchant/orders/${orderId}/intake`, {
    method: 'PATCH',
    body: {
      plate: '浙A·M0TEST',
      vin: 'LSVAM4187C2184847',
      brand: '测试品牌',
      model: '主链路验证车',
      modelYear: '2021款',
      engineModel: 'EA211',
      chassisCode: 'MQB',
      displacement: '1.5L',
      gearbox: '6AT',
      mileage: '12,345 km',
      demand: '集成测试：冷车刹车异响',
      ownerName: '测试车主',
      ownerPhone: '13800000000',
      fuelLevel: '62%',
      belongings: '随车工具、脚垫已确认',
      photos: [{ id: 'p_intake', url: 'test-image://灯光.jpg', caption: '', stage: 'intake' }]
    }
  }));
  assert.equal(intake.mileage, '12,345 km');
  assert.equal(intake.vin, 'LSVAM4187C2184847');
  assert.equal(intake.modelYear, '2021款');
  assert.equal(intake.engineModel, 'EA211');
  assert.equal(intake.chassisCode, 'MQB');
  assert.equal(intake.displacement, '1.5L');
  assert.equal(intake.gearbox, '6AT');
  assert.equal(intake.inspectState, 'none');
  assert.equal(intake.photos[0].stage, 'intake');
  assert.equal(intake.photos[0].captionStatus, 'pending');

  const intakeLink = expectSuccess(await request(`/merchant/orders/${orderId}/owner-link`, {
    method: 'POST', body: { scope: 'intake' }
  }));
  assert.match(intakeLink.path, /^\/pages\/owner\/intake\/index\?token=/);
  const intakeHeaders = { 'content-type': 'application/json', 'x-owner-token': intakeLink.token };
  const ownerIntake = expectSuccess(await request('/owner/intake', { method: 'GET', headers: intakeHeaders }));
  assert.equal(ownerIntake.status, 'pending');
  assert.equal(ownerIntake.canConfirm, true);
  assert.equal(ownerIntake.photos.length, 1);
  const intakeWithoutCheck = await request('/owner/intake/confirm', {
    method: 'POST', headers: intakeHeaders, body: { confirmed: false, expectedHash: ownerIntake.currentHash }
  });
  assert.equal(intakeWithoutCheck.status, 400);
  const intakeConfirmed = expectSuccess(await request('/owner/intake/confirm', {
    method: 'POST',
    headers: intakeHeaders,
    body: { confirmed: true, expectedHash: ownerIntake.currentHash, name: '测试车主' }
  }));
  assert.equal(intakeConfirmed.status, 'confirmed');
  assert.equal(intakeConfirmed.revision, 1);
  assert.equal(intakeConfirmed.confirmedByName, '测试车主（车主专属链接）');
  const duplicateIntakeConfirm = expectSuccess(await request('/owner/intake/confirm', {
    method: 'POST',
    headers: intakeHeaders,
    body: { confirmed: true, expectedHash: ownerIntake.currentHash, name: '重复提交' }
  }));
  assert.equal(duplicateIntakeConfirm.revision, 1);
  assert.equal(await prisma.ownerIntakeConfirmation.count({ where: { orderId } }), 1);
  const staleHashConfirm = await request('/owner/intake/confirm', {
    method: 'POST',
    headers: intakeHeaders,
    body: { confirmed: true, expectedHash: 'a'.repeat(64) }
  });
  assert.equal(staleHashConfirm.status, 409);
  const merchantIntakeConfirmed = expectSuccess(await request(`/merchant/orders/${orderId}`));
  assert.equal(merchantIntakeConfirmed.ownerIntakeConfirmation.revision, 1);
  assert.equal(merchantIntakeConfirmed.ownerIntakeConfirmation.changed, false);
  console.log('4. intake and optional photos save together: ok');

  const doing = expectSuccess(await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: { inspectState: 'doing', timelineText: '开始检测' }
  }));
  assert.equal(doing.stage, 'inspect');
  console.log('5. start inspection: ok');

  const done = expectSuccess(await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: {
      inspectState: 'done',
      complete: true,
      precheckMode: 'quick',
      liftDone: false,
      quotePath: 'direct',
      fuelLevel: '62%',
      belongings: '随车工具、脚垫已确认',
      photos: [
        { id: 'p_chassis', url: 'test-image://底盘1.jpg', caption: '底盘悬挂与轮胎内侧检查', captionSource: 'manual', stage: 'inspect' },
        { id: 'p_oil', url: 'test-image://机油.jpg', caption: '旧机滤与新机滤对比', stage: 'inspect' }
      ],
      items: quickChecklistItems().concat([
        { name: '前刹车片', groupName: '轮胎底盘', disposition: 'quote', state: 'fix', photoId: 'p_chassis', note: '厚度不足' },
        { name: '机油滤芯', groupName: '油液', disposition: 'observe', state: 'watch', photoId: 'p_oil', note: '下次保养更换' }
      ])
    }
  }));
  const brakeItem = done.inspectionItems.find((item) => item.name === '前刹车片');
  assert.equal(brakeItem.state, 'fix');
  assert.equal(brakeItem.groupName, '轮胎底盘');
  assert.equal(brakeItem.disposition, 'quote');
  assert.equal(brakeItem.result, 'abnormal');
  assert.equal(brakeItem.handling, 'now');
  const filterItem = done.inspectionItems.find((item) => item.name === '机油滤芯');
  assert.equal(filterItem.disposition, 'observe');
  assert.equal(filterItem.handling, 'observe');
  const liftItem = done.inspectionItems.find((item) => item.name === '刹车片/刹车盘厚度');
  assert.equal(liftItem.result, 'na');
  assert.equal(done.precheckMode, 'quick');
  assert.equal(done.liftDone, false);
  assert.equal(done.quotePath, 'direct');
  assert.equal(done.fuelLevel, '62%');
  assert.equal(done.belongings, '随车工具、脚垫已确认');
  assert.equal(done.photos.find((photo) => photo.id === 'p_chassis').caption, '底盘悬挂与轮胎内侧检查');
  assert.equal(done.photos.find((photo) => photo.id === 'p_chassis').captionSource, 'manual');
  assert.ok(done.photos.some((photo) => photo.id === 'p_intake'));
  const intakeAfterInspection = expectSuccess(await request('/owner/intake', {
    method: 'GET', headers: intakeHeaders
  }));
  assert.equal(intakeAfterInspection.status, 'confirmed', '检测阶段新增照片不影响接车确认');

  const updatedIntake = expectSuccess(await request(`/merchant/orders/${orderId}/intake`, {
    method: 'PATCH',
    body: {
      plate: '浙A·M0TEST', mileage: '12345 km', demand: '集成测试：冷车刹车异响',
      fuelLevel: '62%', belongings: '随车工具、脚垫、行车记录仪存储卡'
    }
  }));
  assert.ok(updatedIntake.ownerIntakeConfirmation.changed);
  const intakeChanged = expectSuccess(await request('/owner/intake', {
    method: 'GET', headers: intakeHeaders
  }));
  assert.equal(intakeChanged.status, 'changed');
  assert.equal(intakeChanged.canConfirm, true);
  const intakeReconfirmed = expectSuccess(await request('/owner/intake/confirm', {
    method: 'POST',
    headers: intakeHeaders,
    body: { confirmed: true, expectedHash: intakeChanged.currentHash }
  }));
  assert.equal(intakeReconfirmed.revision, 2);
  assert.equal(await prisma.ownerIntakeConfirmation.count({ where: { orderId } }), 2);
  console.log('6. checklist-based inspection and confirmed caption: ok');

  const quoted = expectSuccess(await request(`/merchant/orders/${orderId}/quote`, {
    method: 'POST',
    body: {
      lines: [{
        name: '前刹车片更换',
        qty: 1,
        price: 38000,
        supplyType: 'parts',
        partSource: 'store',
        partBrand: '博世',
        partModel: '0986AB1195',
        warranty: '配件质保 2 年 / 4 万公里',
        evidence: { photoId: 'p_chassis', note: '底盘照片与刹车片检查说明对应' }
      }]
    }
  }));
  assert.equal(quoted.mainQuote.status, 'sent');
  assert.equal(quoted.mainQuote.total, 38000);
  assert.equal(quoted.mainQuote.lines[0].partBrand, '博世');
  assert.equal(quoted.mainQuote.lines[0].partModel, '0986AB1195');
  const mainRepairLineId = quoted.mainQuote.lines[0].id;
  const persistedImages = expectSuccess(await request(`/merchant/orders/${orderId}`));
  assert.ok(persistedImages.photos.some((photo) => photo.url === 'test-image://底盘1.jpg' && photo.caption === '底盘悬挂与轮胎内侧检查'));
  assert.ok(persistedImages.photos.some((photo) => photo.url === 'test-image://机油.jpg'));
  assert.equal(persistedImages.mainQuote.lines[0].evidence.photoId, 'p_chassis');
  assert.equal(persistedImages.fuelLevel, '62%');
  assert.equal(persistedImages.belongings, '随车工具、脚垫、行车记录仪存储卡');
  console.log('7. quote and real-image metadata with evidence persisted: ok');

  const originalPhoto = done.photos.find((photo) => photo.id === 'p_chassis');
  const originalItem = done.inspectionItems.find((item) => item.name === '前刹车片');
  let currentSnapshot = done;
  const lockedPayload = () => ({
    inspectState: 'done',
    photos: currentSnapshot.photos.filter((photo) => photo.stage !== 'intake').map((photo) => ({
      id: photo.id,
      url: photo.url,
      caption: photo.caption,
      stage: photo.stage,
      bodyPart: photo.bodyPart || '',
      inspectionItemId: photo.inspectionItemId || ''
    })),
    items: currentSnapshot.inspectionItems.map((item) => ({
      id: item.id,
      name: item.name,
      state: item.state,
      disposition: item.disposition,
      photoId: item.photoId,
      note: item.note
    }))
  });

  const tamperedPhoto = lockedPayload();
  tamperedPhoto.photos[0].caption = '报价发出后篡改原始说明';
  const tamperedPhotoResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: tamperedPhoto
  });
  assert.equal(tamperedPhotoResult.status, 409);
  assert.match(tamperedPhotoResult.body.message, /原照片及说明不可修改/);
  const photoAfterRejectedWrite = await prisma.photo.findUnique({ where: { id: originalPhoto.id } });
  assert.equal(photoAfterRejectedWrite.caption, originalPhoto.caption);

  const deletedPhoto = lockedPayload();
  deletedPhoto.photos = [];
  const deletedPhotoResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: deletedPhoto
  });
  assert.equal(deletedPhotoResult.status, 409);
  assert.match(deletedPhotoResult.body.message, /原照片及说明不可删除/);
  assert.ok(await prisma.photo.findUnique({ where: { id: originalPhoto.id } }));

  const deletedItem = lockedPayload();
  deletedItem.items = [];
  const deletedItemResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: deletedItem
  });
  assert.equal(deletedItemResult.status, 409);
  assert.match(deletedItemResult.body.message, /原检测项不可删除/);
  assert.ok(await prisma.inspectionItem.findUnique({ where: { id: originalItem.id } }));
  console.log('8. issued quote evidence cannot be edited or deleted: ok');

  const appended = lockedPayload();
  appended.photos.push({
    id: 'p_after_quote',
    url: 'test-image://悬挂.jpg',
    caption: '报价后补拍的底盘照片',
    stage: 'inspect'
  });
  appended.items.push({
    id: 'new_after_quote',
    name: '报价后新发现的底盘渗油',
    state: 'watch',
    photoId: 'p_after_quote',
    note: '建议关注，本次暂不处理'
  });
  const rollbackProbe = lockedPayload();
  rollbackProbe.photos.push({
    id: 'p_rollback_probe',
    url: 'test-image://rollback-should-not-persist.jpg',
    caption: '这条照片应随失败事务回滚',
    stage: 'inspect'
  });
  rollbackProbe.items[0].note = '先写入新照片，再篡改旧检测项';
  const rollbackResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: rollbackProbe
  });
  assert.equal(rollbackResult.status, 409);
  assert.equal(await prisma.photo.findUnique({ where: { id: 'p_rollback_probe' } }), null);
  assert.equal((await prisma.inspectionItem.findUnique({ where: { id: originalItem.id } })).note, originalItem.note);

  const appendedOrder = expectSuccess(await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: appended
  }));
  currentSnapshot = appendedOrder;
  const inspectionPhotos = appendedOrder.photos.filter((photo) => photo.stage !== 'intake');
  assert.equal(inspectionPhotos.length, 3);
  assert.ok(appendedOrder.photos.some((photo) => photo.id === 'p_intake'));
  assert.equal(appendedOrder.inspectionItems.length, quickChecklistItems().length + 3);
  assert.equal(inspectionPhotos.find((photo) => photo.id === originalPhoto.id).caption, originalPhoto.caption);
  assert.equal(appendedOrder.inspectionItems.find((item) => item.name === '前刹车片').state, 'fix');
  console.log('9. supplementary photos and findings can be appended; failed writes roll back: ok');

  const rollbackState = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: { inspectState: 'skipped' }
  });
  assert.equal(rollbackState.status, 409);
  console.log('10. issued quote cannot be rolled back to uninspected: ok');

  const confirmed = expectSuccess(await request(`/merchant/orders/${orderId}/confirm`, { method: 'POST', body: {} }));
  assert.equal(confirmed.stage, 'repair');

  const afterConfirm = lockedPayload();
  afterConfirm.items[0].note = '车主确认后篡改检测结论';
  const afterConfirmResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: afterConfirm
  });
  assert.equal(afterConfirmResult.status, 409);
  assert.equal((await prisma.inspectionItem.findUnique({ where: { id: originalItem.id } })).note, originalItem.note);

  const confirmedQuoteRewrite = await request(`/merchant/orders/${orderId}/quote`, {
    method: 'POST',
    body: {
      lines: [{
        name: '确认后试图改价',
        qty: 1,
        price: 1,
        evidence: { photoId: originalPhoto.id, note: originalPhoto.caption }
      }]
    }
  });
  assert.equal(confirmedQuoteRewrite.status, 409);
  assert.match(confirmedQuoteRewrite.body.message, /主报价不能修改/);

  const tamperedWithoutIds = lockedPayload();
  tamperedWithoutIds.items.forEach((item) => { delete item.id; });
  const fixItem = tamperedWithoutIds.items.find((item) => item.state === 'fix');
  fixItem.state = 'ok';
  const tamperedResult = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: tamperedWithoutIds
  });
  assert.equal(tamperedResult.status, 409);
  assert.match(tamperedResult.body.message, /原检测项不可修改/);
  assert.equal((await prisma.inspectionItem.findUnique({ where: { id: originalItem.id } })).state, 'fix');
  console.log('11. confirmed quote evidence rejects missing identities and tampering: ok');

  const earlyHandover = await request(`/merchant/orders/${orderId}/handover`, {
    method: 'POST',
    body: { oldParts: 'keep', cleaned: true, settled: true }
  });
  assert.equal(earlyHandover.status, 409);
  assert.match(earlyHandover.body.message, /质检合格/);

  const employees = expectSuccess(await request('/merchant/employees'));
  assert.ok(employees.employees.length, 'seeded technician required');
  const technician = employees.employees[0];
  const assigned = expectSuccess(await request(`/merchant/orders/${orderId}/assign`, {
    method: 'POST', body: { assignedToId: technician.id }
  }));
  assert.equal(assigned.workflowStatus, 'ready_to_start');
  const started = expectSuccess(await request(`/merchant/orders/${orderId}/start`, { method: 'POST', body: {} }));
  assert.equal(started.workflowStatus, 'repairing');
  const intakeAfterStart = await request('/owner/intake/confirm', {
    method: 'POST',
    headers: intakeHeaders,
    body: { confirmed: true, expectedHash: intakeReconfirmed.currentHash }
  });
  assert.equal(intakeAfterStart.status, 409, '开工后不能重新或补做接车确认');

  const firstSupplement = expectSuccess(await request(`/merchant/orders/${orderId}/quote`, {
    method: 'POST',
    body: {
      kind: 'supplement',
      changeReason: '施工前检查发现刹车油含水量偏高，建议本次一起更换',
      lines: [{ name: '补充：刹车油更换', qty: 1, price: 12000, supplyType: 'service', evidence: { photoId: originalPhoto.id, note: '检测照片与增项原因对应' } }]
    }
  }));
  const firstSupplementQuote = firstSupplement.supplements[0];
  assert.equal(firstSupplementQuote.status, 'sent');
  assert.match(firstSupplementQuote.changeReason, /刹车油/);
  const progressLink = expectSuccess(await request(`/merchant/orders/${orderId}/owner-link`, {
    method: 'POST', body: { scope: 'progress' }
  }));
  assert.match(progressLink.path, /^\/pages\/owner\/progress\/index\?token=/);
  const ownerHeaders = { 'content-type': 'application/json' };
  const progressBefore = expectSuccess(await request(`/owner/progress`, {
    method: 'GET', headers: { 'x-owner-token': progressLink.token }
  }));
  assert.equal(progressBefore.pendingSupplement.id, firstSupplementQuote.id);
  assert.equal(progressBefore.pendingSupplement.changeNo, 1);
  assert.equal(progressBefore.pendingSupplement.evidence.length, 1);
  assert.equal(progressBefore.items.length, 1);
  assert.equal(progressBefore.items[0].status, 'waiting');
  const rejectedSupplement = expectSuccess(await request(`/owner/progress/supplements/${firstSupplementQuote.id}/decision`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'x-owner-token': progressLink.token },
    body: { action: 'reject', reason: '本次不处理，后续观察' }
  }));
  assert.equal(rejectedSupplement.supplements[0].status, 'rejected');
  const quoteTokenOnly = await request(`/owner/progress`, {
    method: 'GET', headers: { 'x-owner-token': 'invalid' }
  });
  assert.equal(quoteTokenOnly.status, 401);

  const secondSupplement = expectSuccess(await request(`/merchant/orders/${orderId}/quote`, {
    method: 'POST',
    body: {
      kind: 'supplement',
      changeReason: '拆检后发现空调滤芯污染，需同步更换',
      lines: [{ name: '再次增项：空调滤芯', qty: 1, price: 18000, supplyType: 'service', evidence: { photoId: originalPhoto.id, note: '现场照片已确认说明' } }]
    }
  }));
  const secondSupplementQuote = secondSupplement.supplements
    .slice().sort((a, b) => b.version - a.version)[0];
  assert.equal(secondSupplementQuote.version, 2);
  const progressSecond = expectSuccess(await request(`/owner/progress`, {
    method: 'GET', headers: { 'x-owner-token': progressLink.token }
  }));
  assert.equal(progressSecond.pendingSupplement.changeNo, 2);
  const supplementConfirmed = expectSuccess(await request(`/owner/progress/supplements/${secondSupplementQuote.id}/decision`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'x-owner-token': progressLink.token },
    body: {
      action: 'confirm',
      decisions: secondSupplementQuote.lines.map((line) => ({ lineId: line.id, decision: 'agree', note: '' }))
    }
  }));
  assert.equal(supplementConfirmed.supplements.find((item) => item.id === secondSupplementQuote.id).status, 'confirmed');
  assert.equal(supplementConfirmed.items.length, 2);
  assert.equal(supplementConfirmed.amounts, undefined);
  const merchantAfterOwnerDecision = expectSuccess(await request(`/merchant/orders/${orderId}`));
  assert.equal(merchantAfterOwnerDecision.amounts.supplementTotal, 18000);

  const earlyCompletion = await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} });
  assert.equal(earlyCompletion.status, 409);
  assert.match(earlyCompletion.body.message, /施工说明|完工照/);

  const mainWorkSaved = expectSuccess(await request(`/merchant/orders/${orderId}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: mainRepairLineId,
      note: '已更换前刹车片，完成复紧与路试；本次为修复处理，没有更换旧件',
      actionBasis: 'replaced_recovered',
      oldPartsStatus: 'not_applicable',
      complete: true,
      photos: [
        { url: 'test-image://新件刹车片.jpg', evidenceKind: 'new_part' },
        { url: 'test-image://刹车片完工.jpg', evidenceKind: 'finish' }
      ]
    }
  }));
  assert.equal(mainWorkSaved.works.length, 1);
  assert.ok(mainWorkSaved.photos.some((photo) => photo.stage === 'repair' && photo.evidenceKind === 'new_part'));

  const completionWithMissingSupplement = await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} });
  assert.equal(completionWithMissingSupplement.status, 409);
  assert.match(completionWithMissingSupplement.body.message, /空调滤芯/);

  const supplementLineId = secondSupplementQuote.lines[0].id;
  expectSuccess(await request(`/merchant/orders/${orderId}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: supplementLineId,
      note: '已更换空调滤芯并核对出风',
      actionBasis: 'replaced_recovered',
      complete: true,
      photos: [{ url: 'test-image://空调滤芯完工.jpg', evidenceKind: 'finish' }]
    }
  }));

  const completed = expectSuccess(await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} }));
  assert.equal(completed.workflowStatus, 'quality_pending');
  const duplicateComplete = await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} });
  assert.equal(duplicateComplete.status, 409);
  assert.match(duplicateComplete.body.message, /请勿重复完工/);
  const rejectedQuality = expectSuccess(await request(`/merchant/orders/${orderId}/quality-check`, {
    method: 'POST', body: { passed: false, reason: '路试仍有轻微异响' }
  }));
  assert.equal(rejectedQuality.workflowStatus, 'rework');
  assert.equal(rejectedQuality.reworkCount, 1);
  const earlySettlement = await request(`/merchant/orders/${orderId}/settlement`, {
    method: 'POST',
    body: { paid: 56000, paymentMethod: 'wechat' }
  });
  assert.equal(earlySettlement.status, 409);
  assert.match(earlySettlement.body.message, /质检合格/);
  const reworkWithoutRecord = await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} });
  assert.equal(reworkWithoutRecord.status, 409);
  assert.match(reworkWithoutRecord.body.message, /返工记录/);
  expectSuccess(await request(`/merchant/orders/${orderId}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: mainRepairLineId,
      note: '重新检查并复紧，路试异响已消失',
      actionBasis: 'confirmed_fault',
      oldPartsStatus: 'keep',
      complete: true,
      photos: [
        { url: 'test-image://返工旧件复查.jpg', evidenceKind: 'old_part' },
        { url: 'test-image://返工后完工.jpg', evidenceKind: 'finish' }
      ]
    }
  }));
  const reworkCompleted = expectSuccess(await request(`/merchant/orders/${orderId}/complete-repair`, { method: 'POST', body: {} }));
  assert.equal(reworkCompleted.workflowStatus, 'quality_pending');
  const qualityPassed = expectSuccess(await request(`/merchant/orders/${orderId}/quality-check`, {
    method: 'POST',
    body: {
      passed: true,
      note: '复检通过',
      projectChecks: [
        { quoteLineId: mainRepairLineId, result: 'passed', note: '制动与路试正常' },
        { quoteLineId: supplementLineId, result: 'passed', note: '空调出风正常' }
      ],
      checks: {
        function: { result: 'passed', note: '项目复验正常' },
        safety: { result: 'passed', note: '制动与轮胎复紧' },
        leak: { result: 'na', note: '本项目不涉及油液管路' }
      },
      photos: [{ url: 'test-image://质检复核.jpg', evidenceKind: 'quality' }]
    }
  }));
  assert.equal(qualityPassed.workflowStatus, 'completion_pending');
  const settlementBeforeCompletion = await request(`/merchant/orders/${orderId}/settlement`, {
    method: 'POST',
    body: { kind: 'repair', paid: 56000, paymentMethod: 'wechat', confirmSettled: true }
  });
  assert.equal(settlementBeforeCompletion.status, 409);
  assert.match(settlementBeforeCompletion.body.message, /竣工自检/);

  const settlementLink = expectSuccess(await request(`/merchant/orders/${orderId}/owner-link`, {
    method: 'POST', body: { scope: 'settlement' }
  }));
  assert.match(settlementLink.path, /^\/pages\/owner\/settlement\/index\?token=/);
  const settlementOwnerHeaders = { 'content-type': 'application/json', 'x-owner-token': settlementLink.token };
  const noSettlementYet = expectSuccess(await request('/owner/settlement', {
    method: 'GET', headers: settlementOwnerHeaders
  }));
  assert.equal(noSettlementYet.settlementStatus, 'not_created');
  assert.equal(noSettlementYet.canNotify, false);
  assert.equal(noSettlementYet.amounts.due, 56000);
  const notifyBeforeSettlement = await request('/owner/settlement/payment-notice', {
    method: 'POST', headers: settlementOwnerHeaders, body: { note: '已在前台付款' }
  });
  assert.equal(notifyBeforeSettlement.status, 409);

  const completionForSettlement = expectSuccess(await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [mainRepairLineId]: true, [supplementLineId]: true }, roadTest: true, cleaning: true },
      roadTestDistanceKm: 3.5,
      roadTestResult: '结算前路试复核正常，无异响和跑偏',
      inspector: '陈师傅',
      certificateIssued: false,
      certificateNote: '本店暂无二类以上维修资质，未签发纸质合格证',
      certificatePhoto: null
    }
  }));
  assert.equal(completionForSettlement.finalInspection.declared, true);

  const pendingSettlement = expectSuccess(await request(`/merchant/orders/${orderId}/settlement`, {
    method: 'POST',
    body: {
      kind: 'repair', paid: 0, paymentMethod: 'wechat',
      differenceReason: '门店尚未核到实际收款，暂记待核对', confirmSettled: false
    }
  }));
  assert.equal(pendingSettlement.settlement.status, 'pending');
  assert.equal(pendingSettlement.workflowStatus, 'settlement_pending');
  const ownerBill = expectSuccess(await request('/owner/settlement', {
    method: 'GET', headers: settlementOwnerHeaders
  }));
  assert.equal(ownerBill.amounts.quoteTotal, 56000);
  assert.equal(ownerBill.amounts.supplementTotal, 18000);
  assert.equal(ownerBill.amounts.due, 56000);
  assert.equal(ownerBill.items.length, 2);
  assert.equal(ownerBill.canNotify, true);
  const paidNotice = expectSuccess(await request('/owner/settlement/payment-notice', {
    method: 'POST',
    headers: settlementOwnerHeaders,
    body: { note: '微信付款，请核对' }
  }));
  assert.equal(paidNotice.notifiedNote, '微信付款，请核对');
  assert.ok(paidNotice.notifiedAt);
  assert.equal(paidNotice.canNotify, false);
  assert.equal(paidNotice.amounts.settled, false);
  const merchantAfterNotice = expectSuccess(await request(`/merchant/orders/${orderId}`));
  assert.equal(merchantAfterNotice.settlement.paid, 0);
  assert.equal(merchantAfterNotice.settlement.status, 'pending');
  assert.equal(merchantAfterNotice.settlement.ownerPaymentNote, '微信付款，请核对');
  assert.ok(merchantAfterNotice.settlement.ownerPaymentNotifiedAt);
  const duplicateNotice = expectSuccess(await request('/owner/settlement/payment-notice', {
    method: 'POST', headers: settlementOwnerHeaders, body: { note: '重复告知' }
  }));
  assert.equal(duplicateNotice.notifiedNote, '微信付款，请核对', '重复告知不覆盖首次备注');
  const quoteTokenOnSettlement = await request('/owner/settlement', {
    method: 'GET', headers: { 'x-owner-token': progressLink.token }
  });
  assert.equal(quoteTokenOnSettlement.status, 403);

  const settlement = expectSuccess(await request(`/merchant/orders/${orderId}/settlement`, {
    method: 'POST',
    body: {
      kind: 'repair',
      inspectionDiscount: 0,
      otherDiscount: 0,
      paid: 56000,
      paymentMethod: 'wechat',
      confirmSettled: true
    }
  }));
  assert.equal(settlement.amounts.quoteTotal, 56000);
  assert.equal(settlement.amounts.settled, true);
  assert.equal(settlement.workflowStatus, 'paid');
  const duplicateSettlement = await request(`/merchant/orders/${orderId}/settlement`, {
    method: 'POST',
    body: { kind: 'repair', paid: 1, paymentMethod: 'cash', confirmSettled: true }
  });
  assert.equal(duplicateSettlement.status, 409);
  assert.match(duplicateSettlement.body.message, /已结清/);
  const ownerSettled = expectSuccess(await request('/owner/settlement', {
    method: 'GET', headers: settlementOwnerHeaders
  }));
  assert.equal(ownerSettled.amounts.settled, true);
  assert.equal(ownerSettled.canNotify, false);
  assert.equal(ownerSettled.payment.methodLabel, '微信支付');
  const noticeAfterSettled = await request('/owner/settlement/payment-notice', {
    method: 'POST', headers: settlementOwnerHeaders, body: {}
  });
  assert.equal(noticeAfterSettled.status, 409);

  const completionLink = expectSuccess(await request(`/merchant/orders/${orderId}/owner-link`, {
    method: 'POST', body: { scope: 'completion' }
  }));
  assert.match(completionLink.path, /^\/pages\/owner\/completion\/index\?token=/);
  const completionOwnerHeaders = { 'x-owner-token': completionLink.token };
  const completionBefore = expectSuccess(await request('/owner/completion', {
    method: 'GET', headers: completionOwnerHeaders
  }));
  assert.equal(completionBefore.declared, true);
  assert.equal(completionBefore.checkMode, 'projects');
  assert.equal(completionBefore.certificate.issued, false);

  const handoverPayload = {
    oldParts: 'keep',
    cleaned: true,
    settled: true,
    note: '集成测试交车记录',
    finalMileage: '42680 km',
    fuelLevel: '半箱油',
    pendingConfirmed: true,
    warrantyConfirmed: true,
    ownerConfirmed: true,
    warrantyNote: '配件按门店登记质保；刹车系统如有异响及时回店检查',
    completedItems: '前刹车片项目已按施工记录完成，具体以施工档案为准。',
    reworkQuality: '本单返工与质量检查已按记录复核。',
    unprocessed: '拒绝的增项与遗留观察项已向车主逐项说明。',
    settlementNote: '应收与实收一致，微信支付，无差额。',
    sectionsConfirmed: true,
    aiSectionsUsed: ['completed'],
    photos: [
      { url: 'test-image://最终车况.jpg', evidenceKind: 'delivery' },
      { url: 'test-image://交车里程.jpg', evidenceKind: 'dashboard' }
    ]
  };
  // 质检已逐项出结果时，竣工核验以质检结果为准：请求里漏选项目不再拦截，两个项目都按已核验留档。
  const completionOmittingProject = expectSuccess(await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [mainRepairLineId]: true }, roadTest: true, cleaning: true },
      roadTestDistanceKm: 3.5,
      roadTestResult: '漏选增项项目，以质检结果为准',
      inspector: '陈师傅',
      certificateIssued: false,
      certificateNote: '本店未签发'
    }
  }));
  assert.deepEqual(
    completionOmittingProject.finalInspection.checks.projects.map((item) => [item.quoteLineId, item.checked]),
    [[mainRepairLineId, true], [supplementLineId, true]]
  );

  const invalidCompletion = await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { torque: true, roadTest: true, cleaning: true },
      roadTestDistanceKm: 0,
      roadTestResult: '',
      certificateIssued: false,
      certificateNote: '本店未签发'
    }
  });
  assert.equal(invalidCompletion.status, 400);

  const completionSaved = expectSuccess(await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [mainRepairLineId]: true, [supplementLineId]: true }, roadTest: true, cleaning: true },
      roadTestDistanceKm: 3.5,
      roadTestResult: '返工后路试无异响、不跑偏，制动正常',
      inspector: '陈师傅',
      certificateIssued: false,
      certificateNo: '',
      certificateNote: '本店暂无二类以上维修资质，未签发纸质合格证',
      certificatePhoto: null
    }
  }));
  assert.equal(completionSaved.finalInspection.declared, true);
  assert.equal(completionSaved.finalInspection.certificateIssued, false);
  const ownerCompletion = expectSuccess(await request('/owner/completion', {
    method: 'GET', headers: completionOwnerHeaders
  }));
  assert.equal(ownerCompletion.declared, true);
  assert.equal(ownerCompletion.checkMode, 'projects');
  assert.equal(ownerCompletion.passCount, 4);
  assert.equal(ownerCompletion.roadTest.distanceKm, 3.5);
  assert.match(ownerCompletion.certificate.note, /二类以上/);
  assert.equal(ownerCompletion.qualityChecks[0].result, 'passed');
  const progressTokenOnCompletion = await request('/owner/completion', {
    method: 'GET', headers: { 'x-owner-token': progressLink.token }
  });
  assert.equal(progressTokenOnCompletion.status, 403);

  const completionIssued = expectSuccess(await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [mainRepairLineId]: true, [supplementLineId]: true }, roadTest: true, cleaning: true },
      roadTestDistanceKm: 3.5,
      roadTestResult: '返工后路试无异响、不跑偏，制动正常',
      inspector: '陈师傅',
      certificateIssued: true,
      certificateNo: 'HG-TEST-20261209-001',
      certificateNote: '',
      certificatePhoto: { url: 'test-image://竣工出厂合格证.jpg', caption: '纸质合格证' }
    }
  }));
  assert.equal(completionIssued.finalInspection.certificateNo, 'HG-TEST-20261209-001');
  assert.ok(completionIssued.finalInspection.certificatePhotoUrl);
  const ownerIssued = expectSuccess(await request('/owner/completion', {
    method: 'GET', headers: completionOwnerHeaders
  }));
  assert.equal(ownerIssued.certificate.issued, true);
  assert.equal(ownerIssued.certificate.no, 'HG-TEST-20261209-001');
  const changeCertificateNo = await request(`/merchant/orders/${orderId}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [mainRepairLineId]: true, [supplementLineId]: true }, roadTest: true, cleaning: true },
      roadTestDistanceKm: 3.5,
      roadTestResult: '返工后路试无异响、不跑偏，制动正常',
      inspector: '陈师傅',
      certificateIssued: true,
      certificateNo: 'HG-CHANGED',
      certificateNote: ''
    }
  });
  assert.equal(changeCertificateNo.status, 409);

  const delivered = expectSuccess(await request(`/merchant/orders/${orderId}/handover`, {
    method: 'POST',
    body: {
      oldParts: 'keep',
      cleaned: true,
      settled: true,
      note: '集成测试交车记录',
      finalMileage: '42680 km',
      fuelLevel: '半箱油',
      pendingConfirmed: true,
      warrantyConfirmed: true,
      ownerConfirmed: true,
      warrantyNote: '配件按门店登记质保；刹车系统如有异响及时回店检查',
      completedItems: '前刹车片项目已按施工记录完成，具体以施工档案为准。',
      reworkQuality: '本单返工与质量检查已按记录复核。',
      unprocessed: '拒绝的增项与遗留观察项已向车主逐项说明。',
      settlementNote: '应收与实收一致，微信支付，无差额。',
      sectionsConfirmed: true,
      aiSectionsUsed: ['completed'],
      photos: [
        { url: 'test-image://最终车况.jpg', evidenceKind: 'delivery' },
        { url: 'test-image://交车里程.jpg', evidenceKind: 'dashboard' }
      ]
    }
  }));
  assert.equal(delivered.stage, 'delivery');
  assert.equal(delivered.report.finalMileage, 42680);
  assert.ok(delivered.report.recordedByName);
  assert.match(delivered.report.completedItems, /前刹车片/);
  assert.equal(delivered.report.reworkQuality, '本单返工与质量检查已按记录复核。');
  assert.match(delivered.report.unprocessed, /拒绝的增项/);
  assert.equal(delivered.report.settlementNote, '应收与实收一致，微信支付，无差额。');
  assert.deepEqual(delivered.report.aiSectionsUsed, ['completed']);
  const reportAiAfterDelivery = await request(`/merchant/orders/${orderId}/delivery-report/ai`, {
    method: 'POST', body: { section: 'completed' }
  });
  assert.equal(reportAiAfterDelivery.status, 409);
  assert.match(reportAiAfterDelivery.body.message, /已归档/);
  assert.ok(delivered.photos.some((photo) => photo.stage === 'delivery' && photo.evidenceKind === 'delivery'));
  assert.ok(delivered.caseDraftId);

  const afterDelivery = await request(`/merchant/orders/${orderId}/inspection`, {
    method: 'PATCH',
    body: { inspectState: 'doing', timelineText: '交车后试图改写' }
  });
  assert.equal(afterDelivery.status, 409);
  assert.match(afterDelivery.body.message, /已交车/);
  assert.equal((await prisma.repairOrder.findUnique({ where: { id: orderId } })).inspectState, 'done');

  const intakeAfterDelivery = await request(`/merchant/orders/${orderId}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·AFTER', mileage: '1 km', demand: '交车后试图修改' }
  });
  assert.equal(intakeAfterDelivery.status, 409);
  assert.match(intakeAfterDelivery.body.message, /已交车/);
  console.log('12. handover and post-delivery read-only protection: ok');

  const blocked = await request(`/merchant/cases/${delivered.caseDraftId}/publish`, { method: 'POST', body: {} });
  assert.equal(blocked.status, 409);
  console.log('13. unpublished without privacy review: ok');

  const isolated = await request(`/merchant/orders/${orderId}`, { headers: otherHeaders });
  assert.equal(isolated.status, 404);
  console.log('14. cross-store read blocked as not found: ok');

  const quickCreated = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(quickCreated.id);
  const quickIntake = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·QUICK', mileage: '8000 km', demand: '快速预检后报价验证' }
  }));
  assert.equal(quickIntake.precheckCompleted, false);
  const quickPrecheck = await completeQuickPrecheck(quickCreated.id);
  assert.equal(quickPrecheck.inspectState, 'done');
  assert.equal(quickPrecheck.precheckCompleted, true);

  const invalidFeeTerms = await request(`/merchant/orders/${quickCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '' }]
    }
  });
  assert.equal(invalidFeeTerms.status, 400);
  assert.match(invalidFeeTerms.body.message, /收取约定/);

  const quoteWithoutPreauthorization = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '后续抵扣维修费' }]
    }
  }));
  assert.equal(quoteWithoutPreauthorization.mainQuote.diagnosticAuthorizationId, '');

  const authorized = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/diagnostic-authorizations`, {
    method: 'POST',
    body: {
      kind: 'deep_diagnosis', amount: 10000, feeTerms: '后续抵扣维修费',
      scopeReason: '检查间歇性漏电位置', risks: '可能需要拆卸部分内饰板', confirmChannel: 'pending'
    }
  }));
  const authorizationId = authorized.diagnosticAuthorizations[0].id;
  assert.equal(authorized.diagnosticAuthorizations[0].status, 'pending');
  const diagnosisLink = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/owner-link`, {
    method: 'POST',
    body: { scope: 'diagnosis', authorizationId }
  }));
  const diagnosisToken = decodeURIComponent(diagnosisLink.path.split('token=')[1].split('&')[0]);
  const diagnosisHeaders = { 'x-owner-token': diagnosisToken };
  const diagnosisFacts = expectSuccess(await request('/owner/diagnosis', { headers: diagnosisHeaders }));
  assert.equal(diagnosisFacts.authorization.scopeReason, '检查间歇性漏电位置');
  const diagnosisConfirmed = expectSuccess(await request('/owner/diagnosis/confirm', {
    method: 'POST', headers: diagnosisHeaders, body: { confirmed: true }
  }));
  assert.equal(diagnosisConfirmed.authorization.status, 'confirmed');
  assert.equal(diagnosisConfirmed.authorization.confirmChannel, 'owner_link');
  const repeatedDiagnosisConfirm = await request('/owner/diagnosis/confirm', {
    method: 'POST', headers: diagnosisHeaders, body: { confirmed: true }
  });
  assert.equal(repeatedDiagnosisConfirm.status, 409);

  const mismatchedTerms = await request(`/merchant/orders/${quickCreated.id}/quote`, {
    method: 'POST',
    body: {
      diagnosticAuthorizationId: authorizationId,
      lines: [{ kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '不修也要付' }]
    }
  });
  assert.equal(mismatchedTerms.status, 400);
  assert.match(mismatchedTerms.body.message, /条款必须与车主事前确认/);

  const quickQuote = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/quote`, {
    method: 'POST',
    body: {
      diagnosticAuthorizationId: authorizationId,
      lines: [
        { kind: 'inspection', name: '深度诊断/拆检费', qty: 1, price: 10000, feeTerms: '后续抵扣维修费' },
        { kind: 'repair', name: '空调滤芯更换', qty: 1, price: 18000, supplyType: 'service', evidence: { note: '', photoId: '' } }
      ]
    }
  }));
  assert.equal(quickQuote.mainQuote.total, 28000);
  assert.equal(quickQuote.mainQuote.lines[0].kind, 'inspection');
  assert.equal(quickQuote.mainQuote.lines[0].feeTerms, '后续抵扣维修费');
  assert.equal(quickQuote.mainQuote.lines[1].kind, 'repair');
  assert.equal(quickQuote.mainQuote.lines[1].evidence.note, '');
  assert.equal(quickQuote.precheckCompleted, true);
  console.log('15. quick precheck, authorized diagnostic fee and quote without photos: ok');

  const aiNotConfigured = await request(`/merchant/orders/${quickCreated.id}/quote/draft`, {
    method: 'POST',
    body: {}
  });
  if (aiNotConfigured.status === 503) {
    assert.match(aiNotConfigured.body.message, /手工填写/);
  } else {
    expectSuccess(aiNotConfigured);
  }
  console.log('16. AI quote draft endpoint fails safe or returns a draft: ok');

  const alertsRead = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/alerts`));
  assert.equal(alertsRead.aiUsed, false);
  assert.ok(alertsRead.alerts.some((item) => item.type === 'no_basis' && item.targetName === '空调滤芯更换'), '报价项目没有检测依据时提醒');
  assert.ok(alertsRead.alerts.every((item) => item.persisted === false), '只读查看不写判断');

  const alertsScan = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/alerts/scan`, {
    method: 'POST',
    body: { finalMileage: '8000' }
  }));
  assert.ok(alertsScan.alerts.some((item) => item.type === 'mileage_anomaly'), '交车里程仍填着进店里程时提醒');
  assert.ok(alertsScan.alerts.every((item) => item.persisted && item.judgmentId && item.reason));

  const alertsRescan = expectSuccess(await request(`/merchant/orders/${quickCreated.id}/alerts/scan`, {
    method: 'POST',
    body: { finalMileage: '8000' }
  }));
  assert.deepEqual(
    alertsRescan.alerts.map((item) => item.judgmentId).sort(),
    alertsScan.alerts.map((item) => item.judgmentId).sort(),
    '同一输入重复扫描不新增判断'
  );
  console.log('17. AI 主动预警只读与扫描接口可用: ok');


  const appointment = expectSuccess(await request('/merchant/appointments', {
    method: 'POST',
    body: {
      plate: '浙A·APPT',
      ownerName: '预约车主',
      ownerPhone: '13900000000',
      scheduledAt: Date.now() + 3600000,
      request: '预约保养与刹车片检查'
    }
  }));
  appointmentIds.push(appointment.id);
  const appointmentList = expectSuccess(await request('/merchant/appointments'));
  const listedAppointment = appointmentList.appointments.find((item) => item.id === appointment.id);
  assert.equal(listedAppointment.status, 'booked');
  assert.equal(listedAppointment.request, '预约保养与刹车片检查');
  assert.equal(listedAppointment.plate, '浙AAPPT');

  const cancelledAppointment = expectSuccess(await request('/merchant/appointments', {
    method: 'POST',
    body: {
      plate: '浙A·CANCEL',
      scheduledAt: Date.now() + 7200000,
      request: '取消后不能转单'
    }
  }));
  appointmentIds.push(cancelledAppointment.id);
  const cancelled = expectSuccess(await request(`/merchant/appointments/${cancelledAppointment.id}/cancel`, {
    method: 'POST', body: { reason: '客户改期' }
  }));
  assert.equal(cancelled.status, 'cancelled');
  const cancelledList = expectSuccess(await request('/merchant/appointments'));
  assert.equal(cancelledList.appointments.find((item) => item.id === cancelledAppointment.id).status, 'cancelled');
  const cancelledArrival = await request(`/merchant/appointments/${cancelledAppointment.id}/arrive`, {
    method: 'POST', body: {}
  });
  assert.equal(cancelledArrival.status, 409);
  assert.match(cancelledArrival.body.message, /已取消预约不能到店/);

  const arrived = expectSuccess(await request(`/merchant/appointments/${appointment.id}/arrive`, {
    method: 'POST', body: {}
  }));
  auxiliaryOrderIds.push(arrived.order.id);
  assert.equal(arrived.appointment.status, 'arrived');
  assert.equal(arrived.order.plate, '浙AAPPT');
  assert.equal(arrived.order.demand, '预约保养与刹车片检查');
  assert.equal(arrived.order.precheckCompleted, false);
  assert.equal(arrived.order.mileage, '');
  const arrivedAgain = expectSuccess(await request(`/merchant/appointments/${appointment.id}/arrive`, {
    method: 'POST', body: {}
  }));
  assert.equal(arrivedAgain.order.id, arrived.order.id);

  const appointmentIntake = expectSuccess(await request(`/merchant/orders/${arrived.order.id}/intake`, {
    method: 'PATCH',
    body: {
      plate: arrived.order.plate,
      brand: '预约品牌',
      model: '预约车型',
      mileage: '8800 km',
      demand: arrived.order.demand,
      ownerName: '预约车主',
      ownerPhone: '13900000000',
      photos: [{ id: 'p_appt_intake', url: 'test-image://预约外观.jpg', caption: '到店外观', stage: 'intake' }]
    }
  }));
  const appointmentPrecheck = expectSuccess(await request(`/merchant/orders/${arrived.order.id}/inspection`, {
    method: 'PATCH',
    body: {
      inspectState: 'done',
      complete: true,
      fuelLevel: '半箱油',
      belongings: '随车工具',
      photos: [{ id: 'p_appt_check', url: 'test-image://预约底盘.jpg', caption: '底盘检查', stage: 'inspect' }],
      items: quickChecklistItems().concat([
        { name: '刹车片', groupName: '轮胎底盘', disposition: 'observe', state: 'watch', note: '建议下次复查' }
      ])
    }
  }));
  assert.equal(appointmentIntake.mileage, '8,800 km');
  assert.equal(appointmentPrecheck.precheckCompleted, true);
  assert.equal(appointmentPrecheck.fuelLevel, '半箱油');
  assert.ok(appointmentPrecheck.photos.some((photo) => photo.id === 'p_appt_intake' && photo.stage === 'intake'));
  assert.ok(appointmentPrecheck.photos.some((photo) => photo.id === 'p_appt_check' && photo.stage !== 'intake'));

  const concurrentAppointment = expectSuccess(await request('/merchant/appointments', {
    method: 'POST',
    body: { plate: '浙A·RACE', scheduledAt: Date.now() + 10800000, request: '并发到店' }
  }));
  appointmentIds.push(concurrentAppointment.id);
  const concurrentResults = await Promise.all([
    request(`/merchant/appointments/${concurrentAppointment.id}/arrive`, { method: 'POST', body: {} }),
    request(`/merchant/appointments/${concurrentAppointment.id}/arrive`, { method: 'POST', body: {} })
  ]);
  concurrentResults.forEach((result) => expectSuccess(result));
  const concurrentOrderIds = new Set(concurrentResults.map((result) => result.body.data.order.id));
  assert.equal(concurrentOrderIds.size, 1);
  auxiliaryOrderIds.push(...concurrentOrderIds);
  const concurrentOrderCount = await prisma.repairOrder.count({ where: { id: { in: [...concurrentOrderIds] } } });
  assert.equal(concurrentOrderCount, 1);
  console.log('17. appointment list/cancel/arrival, one combined precheck and concurrent idempotence: ok');

  const diagnosisOrder = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(diagnosisOrder.id);
  expectSuccess(await request(`/merchant/orders/${diagnosisOrder.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·DIAG', mileage: '66000 km', demand: '偶发漏电，深度诊断' }
  }));
  await completeQuickPrecheck(diagnosisOrder.id);
  const diagnosisAuthorized = expectSuccess(await request(`/merchant/orders/${diagnosisOrder.id}/diagnostic-authorizations`, {
    method: 'POST',
    body: {
      kind: 'deep_diagnosis', amount: 30000, feeTerms: '不修也要付',
      scopeReason: '拆解检查漏电部位', risks: '拆装件可能产生正常卡扣损耗', confirmChannel: 'staff_recorded'
    }
  }));
  const diagnosisAuthId = diagnosisAuthorized.diagnosticAuthorizations[0].id;
  const blockedFreeEnd = await request(`/merchant/orders/${diagnosisOrder.id}/end`, {
    method: 'POST',
    body: { reason: '车主不修，试图直接结束', endType: 'rejected_quote', settlementMode: 'none' }
  });
  assert.equal(blockedFreeEnd.status, 409);
  assert.match(blockedFreeEnd.body.message, /先在结算页/);
  const missingRestorationNote = await request(`/merchant/orders/${diagnosisOrder.id}/settlement`, {
    method: 'POST',
    body: {
      kind: 'diagnosis_only', diagnosticAuthorizationId: diagnosisAuthId,
      paid: 30000, paymentMethod: 'cash', confirmSettled: true
    }
  });
  assert.equal(missingRestorationNote.status, 400);
  assert.match(missingRestorationNote.body.message, /放弃维修及车辆复原说明/);
  const diagnosisSettlement = expectSuccess(await request(`/merchant/orders/${diagnosisOrder.id}/settlement`, {
    method: 'POST',
    body: {
      kind: 'diagnosis_only',
      diagnosticAuthorizationId: diagnosisAuthId,
      paid: 30000,
      paymentMethod: 'cash',
      confirmSettled: true,
      note: '车主放弃维修，待复原提车'
    }
  }));
  assert.equal(diagnosisSettlement.workflowStatus, 'diagnosis_delivery');
  assert.equal(diagnosisSettlement.cancelledAt, null);
  const diagnosisHandover = expectSuccess(await request(`/merchant/orders/${diagnosisOrder.id}/handover`, {
    method: 'POST',
    body: {
      oldParts: 'none',
      cleaned: true,
      settled: true,
      note: '已复原并交接随车物品',
      finalMileage: '66020 km',
      pendingConfirmed: true,
      warrantyConfirmed: true,
      ownerConfirmed: true,
      photos: [{ url: 'test-image://复原提车车况.jpg', evidenceKind: 'delivery' }]
    }
  }));
  assert.equal(diagnosisHandover.workflowStatus, 'archived');
  assert.equal(diagnosisHandover.caseDraftId, null);
  console.log('18. diagnosis-only fee settlement, restoration pickup and archive without case: ok');

  const abandoned = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(abandoned.id);
  const precheckRequired = await request(`/merchant/orders/${abandoned.id}/quote`, {
    method: 'POST',
    body: { lines: [{ name: '未预检直接报价', qty: 1, price: 10000, supplyType: 'service' }] }
  });
  assert.equal(precheckRequired.status, 409);
  assert.match(precheckRequired.body.message, /先完成预检/);
  expectSuccess(await request(`/merchant/orders/${abandoned.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·FREE', mileage: '12000 km', demand: '只问问价格' }
  }));
  await completeQuickPrecheck(abandoned.id);
  const ended = expectSuccess(await request(`/merchant/orders/${abandoned.id}/end`, {
    method: 'POST',
    body: { reason: '客户觉得价格高，放弃维修', endType: 'rejected_quote', settlementMode: 'none' }
  }));
  assert.equal(ended.workflowStatus, 'ended');
  assert.ok(ended.cancelledAt);
  const endedMutation = await request(`/merchant/orders/${abandoned.id}/inspection`, {
    method: 'PATCH', body: { fuelLevel: '结束后试图修改' }
  });
  assert.equal(endedMutation.status, 409);
  assert.match(endedMutation.body.message, /工单已结束/);
  console.log('19. precheck gate, no-fee abandonment and read-only ended order: ok');

  const startedAbandon = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(startedAbandon.id);
  expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·BUSY', mileage: '3000 km', demand: '施工后争议' }
  }));
  await completeQuickPrecheck(startedAbandon.id);
  expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/precheck-report/publish`, {
    method: 'POST', body: {}
  }));
  const busyQuote = expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/quote`, {
    method: 'POST', body: { lines: [{ name: '常规维修', qty: 1, price: 10000, supplyType: 'service' }] }
  }));
  const ownerQuoteLink = expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/owner-link`, {
    method: 'POST', body: { scope: 'quote', quoteId: busyQuote.mainQuote.id }
  }));
  const ownerQuoteHeaders = { 'x-owner-token': ownerQuoteLink.token };
  const ownerQuoteBefore = expectSuccess(await request(`/owner/quotes/${busyQuote.mainQuote.id}`, { headers: ownerQuoteHeaders }));
  assert.equal(ownerQuoteBefore.canDecide, true);
  const ownerQuoteDecisions = ownerQuoteBefore.quote.lines.map((line) => ({ lineId: line.id, decision: 'agree', note: '' }));
  const ownerQuoteConfirmed = expectSuccess(await request(`/owner/quotes/${busyQuote.mainQuote.id}/decision`, {
    method: 'POST',
    headers: ownerQuoteHeaders,
    body: { action: 'confirm', decisions: ownerQuoteDecisions }
  }));
  assert.equal(ownerQuoteConfirmed.quote.status, 'confirmed');
  const ownerDecidedLine = await prisma.quoteLine.findFirst({ where: { quoteId: busyQuote.mainQuote.id } });
  assert.equal(ownerDecidedLine.decidedBy, '车主本人（专属链接）');
  const confirmedAuditCount = await prisma.auditTrail.count({
    where: { orderId: startedAbandon.id, action: 'quote.confirmed' }
  });
  const ownerQuoteReplay = await request(`/owner/quotes/${busyQuote.mainQuote.id}/decision`, {
    method: 'POST',
    headers: ownerQuoteHeaders,
    body: { action: 'confirm', decisions: ownerQuoteDecisions }
  });
  const ownerQuoteReplayResult = expectSuccess(ownerQuoteReplay);
  assert.equal(ownerQuoteReplayResult.quote.status, 'confirmed');
  const replayAuditCount = await prisma.auditTrail.count({
    where: { orderId: startedAbandon.id, action: 'quote.confirmed' }
  });
  assert.equal(replayAuditCount, confirmedAuditCount, '重复提交应幂等，不得重复写确认审计');
  expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/assign`, { method: 'POST', body: { assignedToId: technician.id } }));
  expectSuccess(await request(`/merchant/orders/${startedAbandon.id}/start`, { method: 'POST', body: {} }));
  const blockedStartedEnd = await request(`/merchant/orders/${startedAbandon.id}/end`, {
    method: 'POST', body: { reason: '施工中想直接放弃', endType: 'abandoned', settlementMode: 'none' }
  });
  assert.equal(blockedStartedEnd.status, 409);
  assert.match(blockedStartedEnd.body.message, /已开始施工/);
  console.log('20. started repair cannot bypass actual work with no-fee abandonment: ok');

  const assistCreated = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(assistCreated.id);
  expectSuccess(await request(`/merchant/orders/${assistCreated.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·ASSIST', mileage: '30000 km', demand: '施工留证 AI 辅助验证' }
  }));
  await completeQuickPrecheck(assistCreated.id);
  const assistQuote = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [
        {
          name: '更换前刹车片', qty: 1, price: 38000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: '0986AB1195', warranty: '2 年 / 4 万公里'
        },
        { name: '四轮定位', qty: 1, price: 12000, supplyType: 'service' }
      ]
    }
  }));
  const assistPartsLineId = assistQuote.mainQuote.lines[0].id;
  const assistServiceLineId = assistQuote.mainQuote.lines[1].id;
  expectSuccess(await request(`/merchant/orders/${assistCreated.id}/confirm`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${assistCreated.id}/assign`, {
    method: 'POST', body: { assignedToId: technician.id }
  }));
  expectSuccess(await request(`/merchant/orders/${assistCreated.id}/start`, { method: 'POST', body: {} }));

  const assistRead = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/work-assist`));
  assert.equal(assistRead.canAssist, true);
  assert.ok(assistRead.gaps.every((gap) => gap.persisted === false), '只读查看不写判断');

  const assistScan = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/work-assist/scan`, {
    method: 'POST', body: { items: [] }
  }));
  assert.ok(assistScan.gaps.some((gap) => gap.type === 'missing_finish' && gap.quoteLineId === assistPartsLineId));
  assert.ok(assistScan.gaps.some((gap) => gap.type === 'missing_new_part'));
  assert.ok(assistScan.gaps.some((gap) => gap.type === 'missing_old_parts'));
  assert.ok(assistScan.gaps.every((gap) => gap.persisted && gap.judgmentId && gap.reason));
  assert.equal(
    assistScan.gaps.filter((gap) => gap.quoteLineId === assistServiceLineId).map((gap) => gap.type).join(','),
    'missing_finish',
    '纯工时项目只提示缺完工照'
  );

  // AI 通道未配置时默认起草静默降级：不写判断，手工填写不受影响。
  const assistDraft = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/work-assist/notes`, {
    method: 'POST', body: {}
  }));
  assert.equal(assistDraft.drafted, 0);
  assert.ok(assistDraft.failures.length >= 1);

  const assistAttributed = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/work-assist/photos`, {
    method: 'POST',
    body: {
      photos: [{ clientId: 'assist_1', url: 'storage://merchant-photos/s_001/repair/assist-1.jpg' }],
      items: []
    }
  }));
  assert.equal(assistAttributed.visionUsed, false, '未启用内部视觉服务时不发送施工照片');
  const assistAttribution = assistAttributed.attributions[0];
  assert.equal(assistAttribution.proposal.quoteLineId, assistPartsLineId);
  assert.equal(assistAttribution.proposal.evidenceKind, 'finish');
  assert.equal(assistAttribution.requiresIndividualReview, true, '本地建议把握低，必须逐张核对');

  const assistBlockedOverride = await request(
    `/merchant/orders/${assistCreated.id}/work-assist/judgments/${assistAttribution.judgmentId}/decide`,
    { method: 'POST', body: { action: 'override', quoteLineId: assistServiceLineId, evidenceKind: 'new_part' } }
  );
  assert.equal(assistBlockedOverride.status, 400, '工时项目不支持新件照用途');

  const assistOverridden = expectSuccess(await request(
    `/merchant/orders/${assistCreated.id}/work-assist/judgments/${assistAttribution.judgmentId}/decide`,
    { method: 'POST', body: { action: 'override', quoteLineId: assistServiceLineId, evidenceKind: 'finish' } }
  ));
  assert.equal(assistOverridden.judgment.status, 'rejected');
  assert.equal(assistOverridden.judgment.overridden, true);
  assert.equal(assistOverridden.judgment.override.quoteLineId, assistServiceLineId);

  const assistFinishGap = assistScan.gaps.find((gap) => gap.quoteLineId === assistServiceLineId);
  expectSuccess(await request(
    `/merchant/orders/${assistCreated.id}/work-assist/judgments/${assistFinishGap.judgmentId}/decide`,
    { method: 'POST', body: { action: 'reject', note: '定位项目本次不拍完工照' } }
  ));
  const assistRescan = expectSuccess(await request(`/merchant/orders/${assistCreated.id}/work-assist/scan`, {
    method: 'POST', body: { items: [] }
  }));
  assert.equal(assistRescan.skipped, 1, '已被否决的同一缺口不再重试');
  assert.equal(
    assistRescan.gaps.find((gap) => gap.judgmentId === assistFinishGap.judgmentId).status,
    'rejected'
  );
  assert.equal(
    await prisma.aiJudgment.count({ where: { orderId: assistCreated.id, kind: { startsWith: 'work_' } } }),
    assistScan.gaps.length + 1,
    '重复扫描与否决都不新增判断'
  );
  console.log('21. 施工留证 AI 辅助只读、缺口提醒、默认起草降级、照片归属与留痕接口可用: ok');

  // 22. 留证门槛放宽：同一工位连续施工可共用一张完工照，纯工时项目可免完工照。
  const relaxCreated = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(relaxCreated.id);
  expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·RELAX', mileage: '20000 km', demand: '留证门槛放宽验证' }
  }));
  await completeQuickPrecheck(relaxCreated.id);
  const relaxQuote = expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [
        {
          name: '更换空调滤芯', qty: 1, price: 12000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: 'AF-1', warranty: '1 年 / 2 万公里'
        },
        {
          name: '更换空气滤芯', qty: 1, price: 9000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: 'AF-2', warranty: '1 年 / 2 万公里'
        },
        { name: '清洗空调风道', qty: 1, price: 8000, supplyType: 'service' }
      ]
    }
  }));
  const [relaxLine1, relaxLine2, relaxLine3] = relaxQuote.mainQuote.lines.map((line) => line.id);
  expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/confirm`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/assign`, {
    method: 'POST', body: { assignedToId: technician.id }
  }));
  expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/start`, { method: 'POST', body: {} }));

  const relaxFirst = expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: relaxLine1,
      note: '已更换空调滤芯并复位手套箱',
      actionBasis: 'owner_request',
      oldPartsStatus: 'keep',
      station: '1号举升机',
      complete: true,
      photos: [
        { url: 'test-image://空调滤芯新件.jpg', evidenceKind: 'new_part' },
        { url: 'test-image://空调滤芯旧件.jpg', evidenceKind: 'old_part' },
        { url: 'test-image://空调滤芯完工.jpg', evidenceKind: 'finish' }
      ]
    }
  }));
  const relaxFinishPhoto = relaxFirst.photos.find((photo) => photo.evidenceKind === 'finish');
  assert.equal(relaxFirst.works[0].station, '1号举升机');

  // 不同工位不能共用别人的完工照。
  const relaxCrossStation = await request(`/merchant/orders/${relaxCreated.id}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: relaxLine2,
      station: '2号举升机',
      sharedFinishPhotoId: relaxFinishPhoto.id,
      complete: false,
      photos: []
    }
  });
  assert.equal(relaxCrossStation.status, 400);
  assert.match(relaxCrossStation.body.message, /同一工位/);

  const relaxSecond = expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: relaxLine2,
      note: '已更换空气滤芯并复紧卡扣',
      actionBasis: 'owner_request',
      oldPartsStatus: 'keep',
      station: '1号举升机',
      sharedFinishPhotoId: relaxFinishPhoto.id,
      complete: true,
      photos: [
        { url: 'test-image://空气滤芯新件.jpg', evidenceKind: 'new_part' },
        { url: 'test-image://空气滤芯旧件.jpg', evidenceKind: 'old_part' }
      ]
    }
  }));
  const relaxSecondWork = relaxSecond.works.find((work) => work.quoteLineId === relaxLine2);
  assert.equal(relaxSecondWork.sharedFinishPhotoId, relaxFinishPhoto.id);
  assert.equal(
    relaxSecond.photos.filter((photo) => photo.id === relaxFinishPhoto.id).length, 1,
    '共用只引用原图，不复制照片'
  );

  // 纯工时项目不拍完工照也能完工。
  const relaxThird = expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/work-evidence`, {
    method: 'PUT',
    body: { quoteLineId: relaxLine3, note: '已清洗空调风道并核对出风', complete: true, photos: [] }
  }));
  assert.equal(relaxThird.works.find((work) => work.quoteLineId === relaxLine3).completedAt > 0, true);

  const relaxCompleted = expectSuccess(await request(`/merchant/orders/${relaxCreated.id}/complete-repair`, {
    method: 'POST', body: {}
  }));
  assert.equal(relaxCompleted.workflowStatus, 'quality_pending');
  console.log('22. 留证门槛放宽：同工位共用完工照、纯工时项目免完工照: ok');

  // 23. 质检 AI 预填：同一核验方法的项目合并为一行；预填可见、可否决、可留痕；合并行提交不削弱如实记录。
  const qualityCreated = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(qualityCreated.id);
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·QCPRE', mileage: '31000 km', demand: '质检预填验证' }
  }));
  await completeQuickPrecheck(qualityCreated.id);
  const qualityQuote = expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [
        {
          name: '更换前刹车片', qty: 1, price: 38000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: 'BP-1', warranty: '1 年 / 2 万公里'
        },
        {
          name: '更换后刹车片', qty: 1, price: 36000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: 'BP-2', warranty: '1 年 / 2 万公里'
        },
        {
          name: '更换机油机滤', qty: 1, price: 29800, supplyType: 'parts',
          partSource: 'store', partBrand: '美孚', partModel: '5W-30', warranty: '1 年 / 1 万公里'
        }
      ]
    }
  }));
  const [qLine1, qLine2, qLine3] = qualityQuote.mainQuote.lines.map((line) => line.id);
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/confirm`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/assign`, {
    method: 'POST', body: { assignedToId: technician.id }
  }));
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/start`, { method: 'POST', body: {} }));

  // 施工未完工不能预填：判断可以早，但必须建立在已完工事实之上。
  const earlyAssist = await request(`/merchant/orders/${qualityCreated.id}/quality-assist`, {
    method: 'POST', body: {}
  });
  assert.equal(earlyAssist.status, 409);
  assert.match(earlyAssist.body.message, /施工完工后才能预填/);

  for (const [lineId, name] of [[qLine1, '前刹车片'], [qLine2, '后刹车片'], [qLine3, '机油机滤']]) {
    expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/work-evidence`, {
      method: 'PUT',
      body: {
        quoteLineId: lineId,
        note: `已按确认项目完成：${name}`,
        actionBasis: 'owner_request',
        oldPartsStatus: 'keep',
        station: '1号举升机',
        complete: true,
        photos: [
          { url: `test-image://${name}新件.jpg`, evidenceKind: 'new_part' },
          { url: `test-image://${name}旧件.jpg`, evidenceKind: 'old_part' },
          { url: `test-image://${name}完工.jpg`, evidenceKind: 'finish' }
        ]
      }
    }));
  }
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/complete-repair`, { method: 'POST', body: {} }));

  // 只读查看不写任何判断。
  const qualityRead = expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/quality-assist`));
  assert.equal(qualityRead.canAssist, true);
  assert.equal(qualityRead.groups.length, 2);
  assert.equal(qualityRead.groups[0].prefill, null);
  assert.equal(
    await prisma.aiJudgment.count({ where: { orderId: qualityCreated.id, kind: 'quality_prefill' } }),
    0
  );

  const qualityDraft = expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/quality-assist`, {
    method: 'POST', body: {}
  }));
  assert.equal(qualityDraft.drafted, 2);
  const brakeGroup = qualityDraft.groups.find((group) => group.methodKey === 'brake');
  const oilGroup = qualityDraft.groups.find((group) => group.methodKey === 'oil');
  assert.deepEqual(brakeGroup.quoteLineIds, [qLine1, qLine2], '两条刹车项目合并为一行');
  assert.equal(brakeGroup.prefill.result, 'passed');
  assert.equal(brakeGroup.prefill.risk, 'safety');
  assert.equal(brakeGroup.prefill.requiresIndividualReview, true, '涉及安全部位的预填禁止批量确认');
  assert.equal(oilGroup.prefill.result, 'passed');
  assert.equal(oilGroup.prefill.requiresIndividualReview, false);

  const qualityRedraft = expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/quality-assist`, {
    method: 'POST', body: {}
  }));
  assert.equal(qualityRedraft.drafted, 0, '同一份事实已有判断不再重试');

  const blockedBatch = await request(`/merchant/orders/${qualityCreated.id}/ai-judgments/decide`, {
    method: 'POST',
    body: { judgmentIds: [brakeGroup.prefill.judgmentId, oilGroup.prefill.judgmentId], action: 'accept' }
  });
  assert.equal(blockedBatch.status, 400);
  assert.match(blockedBatch.body.message, /必须逐项确认/);

  expectSuccess(await request(
    `/merchant/orders/${qualityCreated.id}/quality-assist/judgments/${brakeGroup.prefill.judgmentId}/decide`,
    { method: 'POST', body: { action: 'accept' } }
  ));
  expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/ai-judgments/decide`, {
    method: 'POST', body: { judgmentIds: [oilGroup.prefill.judgmentId], action: 'accept' }
  }));

  // 合并行缺一行、未知方法都不能按合格提交。
  const missingGroup = await request(`/merchant/orders/${qualityCreated.id}/quality-check`, {
    method: 'POST',
    body: {
      passed: true,
      projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }],
      photos: [{ url: 'test-image://质检核验.jpg', evidenceKind: 'quality' }]
    }
  });
  assert.equal(missingGroup.status, 400);
  assert.match(missingGroup.body.message, /请选择「更换机油机滤」的复验结果/);

  const unknownGroup = await request(`/merchant/orders/${qualityCreated.id}/quality-check`, {
    method: 'POST',
    body: {
      passed: true,
      projectGroups: [{ methodKey: 'not_a_method', result: 'passed', note: '' }],
      photos: [{ url: 'test-image://质检核验.jpg', evidenceKind: 'quality' }]
    }
  });
  assert.equal(unknownGroup.status, 400);
  assert.match(unknownGroup.body.message, /合并核验行与本单项目不一致/);

  const qualityPassedOrder = expectSuccess(await request(`/merchant/orders/${qualityCreated.id}/quality-check`, {
    method: 'POST',
    body: {
      passed: true,
      note: '合并行提交',
      projectGroups: [
        { methodKey: 'brake', result: 'passed', note: '' },
        { methodKey: 'oil', result: 'passed', note: '' }
      ],
      photos: [{ url: 'test-image://质检核验.jpg', evidenceKind: 'quality' }]
    }
  }));
  assert.equal(qualityPassedOrder.qualityStatus, 'passed');
  assert.equal(qualityPassedOrder.qualityChecks.projectResults.length, 3, '合并行按核验方法展开到每个项目');
  assert.equal(qualityPassedOrder.qualityChecks.projectResults.every((item) => item.result === 'passed'), true);

  const lockedAssist = await request(`/merchant/orders/${qualityCreated.id}/quality-assist`, {
    method: 'POST', body: {}
  });
  assert.equal(lockedAssist.status, 409);
  assert.match(lockedAssist.body.message, /质检已通过/);
  console.log('23. 质检 AI 预填：同法项目合并为一行、预填可见可否决、合并行提交不削弱如实记录: ok');

  // 24. 竣工与交车简化：未路试开关、合格证未签发门店默认说明、交车引用竣工车容结论。
  const simplifyCreated = expectSuccess(await request('/merchant/orders', { method: 'POST', body: {} }));
  auxiliaryOrderIds.push(simplifyCreated.id);
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/intake`, {
    method: 'PATCH',
    body: { plate: '浙A·SIMPL', mileage: '52000 km', demand: '竣工与交车简化验证' }
  }));
  await completeQuickPrecheck(simplifyCreated.id);
  const simplifyQuote = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/quote`, {
    method: 'POST',
    body: {
      lines: [
        {
          name: '更换前刹车片', qty: 1, price: 38000, supplyType: 'parts',
          partSource: 'store', partBrand: '博世', partModel: 'BP-1', warranty: '1 年 / 2 万公里'
        }
      ]
    }
  }));
  const [simplifyLine] = simplifyQuote.mainQuote.lines.map((line) => line.id);
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/confirm`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/assign`, {
    method: 'POST', body: { assignedToId: technician.id }
  }));
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/start`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/work-evidence`, {
    method: 'PUT',
    body: {
      quoteLineId: simplifyLine,
      note: '已更换前刹车片并复紧',
      actionBasis: 'owner_request',
      oldPartsStatus: 'keep',
      complete: true,
      photos: [
        { url: 'test-image://简化新件.jpg', evidenceKind: 'new_part' },
        { url: 'test-image://简化旧件.jpg', evidenceKind: 'old_part' },
        { url: 'test-image://简化完工.jpg', evidenceKind: 'finish' }
      ]
    }
  }));
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/complete-repair`, { method: 'POST', body: {} }));
  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/quality-check`, {
    method: 'POST',
    body: {
      passed: true,
      note: '复验正常',
      projectGroups: [{ methodKey: 'brake', result: 'passed', note: '' }],
      photos: [{ url: 'test-image://简化质检.jpg', evidenceKind: 'quality' }]
    }
  }));

  // 门店级默认说明由老板维护；员工无权改门店资料。
  await prisma.employee.upsert({
    where: { id: 'u_owner_http' },
    update: { roles: 'owner', status: 'active' },
    create: { id: 'u_owner_http', storeId: 's_001', name: '集成测试老板', roles: 'owner' }
  });
  const simplifyOwnerHeaders = headersFor('s_001', 'u_owner_http');
  const storeDefault = '本店暂无二类以上维修资质，未签发竣工出厂合格证';
  const staffStoreWrite = await request('/merchant/store', {
    method: 'PATCH', body: { certificateNoteDefault: storeDefault }
  });
  assert.equal(staffStoreWrite.status, 403, '员工不能改门店级默认说明');
  const storeUpdated = expectSuccess(await request('/merchant/store', {
    method: 'PATCH', headers: simplifyOwnerHeaders, body: { certificateNoteDefault: storeDefault }
  }));
  assert.equal(storeUpdated.store.certificateNoteDefault, storeDefault);
  const storeRead = expectSuccess(await request('/merchant/store'));
  assert.equal(storeRead.store.certificateNoteDefault, storeDefault);

  // 未路试：里程 0 + 原因即可留档，不再强制手填里程。
  const simplifyCompletion = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/completion`, {
    method: 'POST',
    body: {
      checks: { projects: { [simplifyLine]: true }, roadTest: false, cleaning: true },
      roadTestDistanceKm: 0,
      roadTestResult: '本次未安排道路试验',
      certificateIssued: false,
      certificateNote: storeDefault
    }
  }));
  assert.equal(simplifyCompletion.finalInspection.declared, true);
  assert.equal(simplifyCompletion.finalInspection.roadTestDistanceKm, 0);
  assert.equal(simplifyCompletion.finalInspection.checks.roadTest, false);
  assert.equal(simplifyCompletion.finalInspection.cleaningConfirmed, true);
  assert.equal(simplifyCompletion.finalInspection.certificateNote, storeDefault);

  // 结算前不能起草交车报告；起草只读事实、不写库。
  const draftBeforeSettlement = await request(`/merchant/orders/${simplifyCreated.id}/delivery-report/draft`, {
    method: 'POST', body: {}
  });
  assert.equal(draftBeforeSettlement.status, 409, '结算完成后才能起草交车报告');

  expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/settlement`, {
    method: 'POST',
    body: { kind: 'repair', paid: 38000, paymentMethod: 'wechat', confirmSettled: true }
  }));

  // 25. 交车报告全文默认起草：一次返回全部段落草稿，店员核对后随交车写入。
  const fullDraft = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/delivery-report/draft`, {
    method: 'POST', body: {}
  }));
  assert.equal(fullDraft.aiUsed, false, '未配置 AI 时退回本单事实初稿');
  assert.deepEqual(fullDraft.sections.map((section) => section.section), [
    'completed', 'quality', 'unprocessed', 'warranty', 'settlement'
  ]);
  assert.equal(fullDraft.sections.every((section) => section.local === true && String(section.text).trim()), true);
  assert.match(fullDraft.notice, /核对/);
  const draftByKey = new Map(fullDraft.sections.map((section) => [section.section, section.text]));
  assert.match(draftByKey.get('completed'), /更换前刹车片/);
  assert.match(draftByKey.get('settlement'), /380/);
  assert.equal(await prisma.deliveryReport.findFirst({ where: { orderId: simplifyCreated.id } }), null, '起草不写库');
  console.log('25. 交车报告全文默认起草：一次返回五段草稿且不写库: ok');

  // 交车不再重复勾选车容与随车物品：直接引用竣工核验结论。
  const simplifyHandover = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/handover`, {
    method: 'POST',
    body: {
      oldParts: 'keep',
      cleaned: false,
      settled: true,
      finalMileage: '52000 km',
      pendingConfirmed: true,
      warrantyConfirmed: true,
      ownerConfirmed: true,
      warrantyNote: '前刹车片质保 1 年 / 2 万公里',
      completedItems: draftByKey.get('completed'),
      reworkQuality: draftByKey.get('quality'),
      unprocessed: draftByKey.get('unprocessed'),
      settlementNote: draftByKey.get('settlement'),
      sectionsConfirmed: true,
      photos: [{ url: 'test-image://简化交车车况.jpg', evidenceKind: 'delivery' }]
    }
  }));
  assert.equal(simplifyHandover.report.cleaned, true, '车容与随车物品引用竣工核验结论');
  assert.equal(simplifyHandover.report.completedItems, draftByKey.get('completed'));
  assert.equal(simplifyHandover.report.settlementNote, draftByKey.get('settlement'));
  const simplifyAudit = await prisma.auditTrail.findFirst({
    where: { orderId: simplifyCreated.id, action: 'delivery.completed' }
  });
  assert.match(simplifyAudit.text, /引用竣工核验结论/);
  console.log('24. 竣工与交车简化：未路试开关、合格证门店默认说明、交车引用竣工结论: ok');

  // 26. 案例自动打码与段落折叠：未改动段落保持自动生成、标记核对留痕、车牌自动识别只给候选区域。
  const caseId = simplifyHandover.caseDraftId;
  assert.ok(caseId, '交车后生成案例草稿');
  const caseBefore = expectSuccess(await request(`/merchant/cases/${caseId}`));
  const generatedSection = caseBefore.sections.find((section) => section.source === 'generated');
  assert.ok(generatedSection, '存在自动生成的段落');

  // 保存一次但不改段落正文：来源仍是自动生成，不会因为保存就变成人工改写。
  const caseSaved = expectSuccess(await request(`/merchant/cases/${caseId}`, {
    method: 'PATCH',
    body: {
      expectedVersion: caseBefore.contentVersion,
      sections: caseBefore.sections.map((section) => ({ key: section.key, title: section.title, body: section.body }))
    }
  }));
  assert.equal(caseSaved.sections.find((section) => section.key === generatedSection.key).source, 'generated');

  // 标记核对只写留痕，不改内容版本。
  const caseReviewed = expectSuccess(await request(`/merchant/cases/${caseId}/sections/${generatedSection.key}/reviewed`, {
    method: 'POST', body: {}
  }));
  const reviewedSection = caseReviewed.sections.find((section) => section.key === generatedSection.key);
  assert.ok(reviewedSection.reviewedAt, '已记录核对时间');
  assert.equal(reviewedSection.source, 'generated');
  assert.equal(caseReviewed.contentVersion, caseSaved.contentVersion, '标记核对不推进内容版本');

  // 人工段落不能标记核对；改动正文后段落变为人工修改并清空核对记录。
  const manualSection = caseReviewed.sections.find((section) => section.source === 'manual');
  if (manualSection) {
    const manualReview = await request(`/merchant/cases/${caseId}/sections/${manualSection.key}/reviewed`, {
      method: 'POST', body: {}
    });
    assert.equal(manualReview.status, 400, '人工段落不需要标记核对');
  }
  const caseEdited = expectSuccess(await request(`/merchant/cases/${caseId}`, {
    method: 'PATCH',
    body: {
      expectedVersion: caseReviewed.contentVersion,
      sections: caseReviewed.sections.map((section) => ({
        key: section.key,
        title: section.title,
        body: section.key === generatedSection.key ? `${section.body}（店员补充）` : section.body
      }))
    }
  }));
  const editedSection = caseEdited.sections.find((section) => section.key === generatedSection.key);
  assert.equal(editedSection.source, 'manual', '改动正文后变为人工修改');
  assert.equal(editedSection.reviewedAt, null, '内容改动后核对记录作废');

  // 车牌自动识别：本地规则找候选区域，只读、不生成公开副本、不推进内容版本。
  const plateWidth = 800;
  const plateHeight = 600;
  const plateData = Buffer.alloc(plateWidth * plateHeight * 3, 132);
  for (let y = 250; y < 320; y += 1) {
    for (let x = 200; x < 420; x += 1) {
      const inText = (x - 200) % 5 < 1 && y > 264 && y < 306;
      const offset = (y * plateWidth + x) * 3;
      plateData[offset] = inText ? 236 : 24;
      plateData[offset + 1] = inText ? 236 : 62;
      plateData[offset + 2] = inText ? 236 : 170;
    }
  }
  const plateBuffer = await sharp(plateData, { raw: { width: plateWidth, height: plateHeight, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
  const savedPlate = await storage.saveImage('s_001', plateBuffer, 'plate.jpg', 'repair');
  const platePhoto = await prisma.photo.create({
    data: {
      orderId: simplifyCreated.id,
      url: savedPlate.url,
      stage: 'repair',
      evidenceKind: 'before',
      caption: '车牌自动识别验证',
      sortOrder: 0
    }
  });
  const caseWithPhoto = expectSuccess(await request(`/merchant/cases/${caseId}`, {
    method: 'PATCH',
    body: {
      expectedVersion: caseEdited.contentVersion,
      images: [{ sourcePhotoId: platePhoto.id, excluded: false, sectionKey: 'repair', caption: '车牌自动识别验证' }]
    }
  }));
  const caseImage = caseWithPhoto.images.find((image) => image.sourcePhotoId === platePhoto.id);
  assert.ok(caseImage && caseImage.id, '案例已选入该照片');
  const detected = expectSuccess(await request(`/merchant/cases/${caseId}/images/${caseImage.id}/auto-mask`, {
    method: 'POST', body: {}
  }));
  assert.equal(detected.detected, true, '识别到车牌位置');
  assert.equal(detected.regions.length, 1);
  assert.match(detected.notice, /核对/);
  const caseAfterDetect = expectSuccess(await request(`/merchant/cases/${caseId}`));
  assert.equal(caseAfterDetect.contentVersion, caseWithPhoto.contentVersion, '识别不推进内容版本');
  assert.equal(caseAfterDetect.images.find((image) => image.id === caseImage.id).hasPublicCopy, false, '识别不生成公开副本');

  // 店员核对候选区域后保存，才生成公开副本。
  const masked = expectSuccess(await request(`/merchant/cases/${caseId}/images/${caseImage.id}/mask`, {
    method: 'POST',
    body: { expectedVersion: caseAfterDetect.contentVersion, regions: detected.regions }
  }));
  assert.equal(masked.hasPublicCopy, true);
  assert.equal(masked.maskRegions.length, 1);
  console.log('26. 案例自动打码与段落折叠：自动段落保持来源、标记核对留痕、车牌自动识别只给候选区域: ok');

  // 27. 车主端 AI 问答：未配置模型时如实转交门店并沉淀为证据；店员答复后车主可见。
  const qaLink = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/owner-link`, {
    method: 'POST', body: { scope: 'progress' }
  }));
  const qaHeaders = { 'content-type': 'application/json', 'x-owner-token': qaLink.token };
  const invalidTokenQa = await request('/owner/qa', {
    method: 'GET', headers: { 'content-type': 'application/json', 'x-owner-token': 'invalid' }
  });
  assert.equal(invalidTokenQa.status, 401, '无效车主链接不能提问');
  const emptyAsk = await request('/owner/qa', { method: 'POST', headers: qaHeaders, body: { question: '   ' } });
  assert.equal(emptyAsk.status, 400, '空问题被拒');
  const tooLongAsk = await request('/owner/qa', {
    method: 'POST', headers: qaHeaders, body: { question: '问'.repeat(301) }
  });
  assert.equal(tooLongAsk.status, 400, '超长问题被拒');

  const asked = expectSuccess(await request('/owner/qa', {
    method: 'POST', headers: qaHeaders, body: { question: '什么时候能取车？' }
  }));
  assert.equal(asked.status, 'pending_staff', '未配置模型时如实转交门店');
  assert.equal(asked.handoff, true);
  assert.match(asked.answer, /转交门店/);
  const stored = await prisma.ownerQuestion.findFirst({ where: { orderId: simplifyCreated.id } });
  assert.equal(stored.question, '什么时候能取车？');
  assert.equal(stored.status, 'pending_staff');
  assert.ok(stored.facts && stored.facts.confirmedItems.length === 1, '回答所依据的本单事实随对话沉淀');
  assert.doesNotMatch(JSON.stringify(stored.facts), /SIMPL/);
  const qaAudit = await prisma.auditTrail.findFirst({
    where: { orderId: simplifyCreated.id, action: 'owner.question_asked' }
  });
  assert.ok(qaAudit, '提问留痕');

  // 店员看到待答复并答复；车主读取到门店答复。
  const staffList = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/owner-questions`));
  assert.equal(staffList.pendingCount, 1);
  assert.equal(staffList.items[0].question, '什么时候能取车？');
  const emptyAnswer = await request(`/merchant/orders/${simplifyCreated.id}/owner-questions/${asked.id}/answer`, {
    method: 'POST', body: { answer: '  ' }
  });
  assert.equal(emptyAnswer.status, 400, '空答复被拒');
  const answered = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/owner-questions/${asked.id}/answer`, {
    method: 'POST', body: { answer: '今天下午 5 点可以取车，届时门店会电话联系您。' }
  }));
  assert.equal(answered.status, 'answered_by_staff');
  const ownerList = expectSuccess(await request('/owner/qa', { method: 'GET', headers: qaHeaders }));
  assert.equal(ownerList.items.length, 1);
  assert.equal(ownerList.items[0].status, 'answered_by_staff');
  assert.match(ownerList.items[0].answer, /下午 5 点/);
  const staffAfter = expectSuccess(await request(`/merchant/orders/${simplifyCreated.id}/owner-questions`));
  assert.equal(staffAfter.pendingCount, 0);
  const crossAnswer = await request(`/merchant/orders/${orderId}/owner-questions/${asked.id}/answer`, {
    method: 'POST', body: { answer: '越权答复' }
  });
  assert.equal(crossAnswer.status, 404, '不能答复其他工单的问题');
  console.log('27. 车主端 AI 问答：未配置模型如实转交、对话沉淀为证据、店员答复后车主可见: ok');

  // 28. 悬浮 AI 助手：统一入口只出草稿；未配置模型时如实降级；采纳与否留痕。
  const emptyAssistant = await request('/merchant/assistant/recognize', {
    method: 'POST', body: { node: 'precheck', orderId: simplifyCreated.id, images: [], text: '' }
  });
  assert.equal(emptyAssistant.status, 400, '没有照片也没有文字被拒');
  const unknownNode = await request('/merchant/assistant/recognize', {
    method: 'POST', body: { node: 'unknown', orderId: simplifyCreated.id, text: '行驶证' }
  });
  assert.equal(unknownNode.status, 400, '未知节点被拒');
  const missingOrder = await request('/merchant/assistant/recognize', {
    method: 'POST', body: { node: 'precheck', orderId: 'o_not_exist', text: '行驶证' }
  });
  assert.equal(missingOrder.status, 404, '不存在的工单被拒');
  const foreignImage = await request('/merchant/assistant/recognize', {
    method: 'POST',
    body: {
      node: 'precheck',
      orderId: simplifyCreated.id,
      images: [{ url: 'storage://merchant-photos/s_other/inspection/a.jpg' }]
    }
  });
  assert.equal(foreignImage.status, 404, '他店照片被拒');

  const assistantDraft = expectSuccess(await request('/merchant/assistant/recognize', {
    method: 'POST',
    body: {
      node: 'precheck',
      orderId: simplifyCreated.id,
      text: '行驶证和仪表盘',
      context: { items: [{ name: '转向灯', result: '', safety: true }] }
    }
  }));
  if (assistantDraft.aiUsed) {
    assert.ok(Array.isArray(assistantDraft.checked));
  } else {
    assert.match(assistantDraft.notice, /手工填写/);
    assert.deepEqual(assistantDraft.checked, []);
  }
  const notOpenNode = expectSuccess(await request('/merchant/assistant/recognize', {
    method: 'POST', body: { node: 'work', orderId: simplifyCreated.id, text: '施工照片' }
  }));
  assert.equal(notOpenNode.aiUsed, false, '非预检节点暂不开放');
  assert.match(notOpenNode.notice, /下一阶段/);
  const badMessageId = await request('/merchant/assistant/recognize', {
    method: 'POST',
    body: { node: 'precheck', orderId: simplifyCreated.id, text: '行驶证', userMessageId: 'abc' }
  });
  assert.equal(badMessageId.status, 400, '对话记录编号格式不对被拒');

  const assistantMessages = expectSuccess(await request(
    `/merchant/assistant/messages?orderId=${encodeURIComponent(simplifyCreated.id)}&node=precheck`
  ));
  assert.ok(Array.isArray(assistantMessages.messages), '按工单和节点读取对话');
  const missingMessages = await request('/merchant/assistant/messages?orderId=o_not_exist&node=precheck');
  assert.equal(missingMessages.status, 404, '不存在的工单读不到对话');

  const assistantApplied = expectSuccess(await request('/merchant/assistant/trace', {
    method: 'POST',
    body: {
      orderId: simplifyCreated.id,
      messageId: 'm_1797669028959_a1',
      fields: ['车牌'],
      items: ['转向灯'],
      summary: { fieldsText: '车牌 浙A·12345', itemsText: '转向灯（正常）', reviewText: '', evidenceText: '', skippedText: '' }
    }
  }));
  assert.equal(assistantApplied.recorded, true);
  const assistantAudit = await prisma.auditTrail.findFirst({
    where: { orderId: simplifyCreated.id, action: 'ai.assistant_applied' }
  });
  assert.ok(assistantAudit, '应用留痕');
  assert.match(assistantAudit.text, /转向灯/);
  assert.match(assistantAudit.text, /待店员确认/);
  console.log('28. 对话式 AI 助手：参数校验、未配置模型如实降级、对话读取、应用留痕: ok');

  console.log('HTTP integration: all checks passed');
})()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    await prisma.$disconnect();
  });
