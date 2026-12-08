const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { badRequest, conflict, notFound } = require('../lib/http-error');
const orderService = require('./order-service');
const { millis } = require('../domain/view');
const { normalizePlate } = require('../domain/plate');

function appointmentView(item) {
  return {
    id: item.id,
    plate: item.plateNumber,
    ownerName: item.ownerName,
    ownerPhone: item.ownerPhone,
    scheduledAt: millis(item.scheduledAt),
    request: item.request,
    status: item.status,
    orderId: item.orderId || '',
    cancelReason: item.cancelledReason || '',
    createdAt: millis(item.createdAt)
  };
}

async function listAppointments(storeId, date) {
  const where = { storeId };
  if (date) {
    const start = new Date(date);
    if (Number.isNaN(start.getTime())) throw badRequest('预约日期不正确');
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    where.scheduledAt = { gte: start, lt: end };
  }
  const items = await prisma.appointment.findMany({
    where,
    orderBy: { scheduledAt: 'asc' },
    take: 100
  });
  return items.map(appointmentView);
}

async function createAppointment(payload, auth) {
  const appointment = await prisma.appointment.create({
    data: {
      id: `a_${crypto.randomUUID()}`,
      storeId: auth.storeId,
      plateNumber: normalizePlate(payload.plate),
      ownerName: payload.ownerName || '',
      ownerPhone: payload.ownerPhone || '',
      scheduledAt: new Date(payload.scheduledAt),
      request: payload.request || ''
    }
  });
  return appointmentView(appointment);
}

async function loadAppointment(id, storeId) {
  const appointment = await prisma.appointment.findFirst({ where: { id, storeId } });
  if (!appointment) throw notFound('预约不存在');
  return appointment;
}

async function cancelAppointment(id, payload, auth) {
  const appointment = await loadAppointment(id, auth.storeId);
  if (appointment.status === 'arrived') throw conflict('预约已转工单，不能取消');
  if (appointment.status === 'cancelled') return appointmentView(appointment);
  const updated = await prisma.appointment.update({
    where: { id },
    data: {
      status: 'cancelled',
      cancelledReason: payload.reason || '门店取消预约'
    }
  });
  return appointmentView(updated);
}

async function arriveAppointment(id, auth) {
  let orderId = '';
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM Appointment WHERE id = ${id} AND storeId = ${auth.storeId} FOR UPDATE`;
    const appointment = await tx.appointment.findFirst({ where: { id, storeId: auth.storeId } });
    if (!appointment) throw notFound('预约不存在');
    if (appointment.orderId) {
      orderId = appointment.orderId;
      return;
    }
    if (appointment.status === 'cancelled') throw conflict('已取消预约不能到店');

    const result = await orderService.createOrder(auth, tx);
    orderId = result.id;
    const created = await tx.repairOrder.findUnique({ where: { id: orderId } });
    const appointmentPlate = normalizePlate(appointment.plateNumber);
    const existingVehicle = await tx.vehicle.findFirst({
      where: { storeId: auth.storeId, plateNumber: appointmentPlate },
      orderBy: { updatedAt: 'desc' }
    });
    if (existingVehicle) {
      await tx.repairOrder.update({
        where: { id: orderId },
        data: { vehicleId: existingVehicle.id }
      });
      // 新单自带的 PENDING 车辆没有其他工单引用，直接清理。
      await tx.vehicle.delete({ where: { id: created.vehicleId } });
    } else {
      await tx.vehicle.update({
        where: { id: created.vehicleId },
        data: { plateNumber: appointmentPlate }
      });
    }
    await tx.repairOrder.update({
      where: { id: orderId },
      data: {
        plateNumber: appointmentPlate,
        ownerName: appointment.ownerName,
        ownerPhone: appointment.ownerPhone,
        ownerRequest: appointment.request || '预约到店'
      }
    });
    await tx.appointment.update({
      where: { id },
      data: { status: 'arrived', arrivedAt: new Date(), orderId }
    });
  });
  const order = await orderService.getOrder(orderId, auth);
  return { appointment: appointmentView(await loadAppointment(id, auth.storeId)), order };
}

module.exports = { listAppointments, createAppointment, cancelAppointment, arriveAppointment };
