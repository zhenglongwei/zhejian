const prisma = require('../lib/prisma');
const { notFound } = require('../lib/http-error');

const MAX_ORDERS = 30;

function firstSentence(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  const end = value.search(/[。！？；]/);
  const cut = end > 0 ? value.slice(0, end + 1) : value;
  return cut.length > max ? `${cut.slice(0, max)}…` : cut;
}

// 档案只收有效历史：已取消的工单不进档案。
function toOrderEntry(order) {
  const confirmed = order.quotes.filter((quote) => quote.status === 'confirmed');
  const lastAi = (order.assistantMessages || [])[0];
  return {
    id: order.id,
    createdAt: order.createdAt,
    mileage: order.intakeMileage || 0,
    demand: order.ownerRequest || '',
    status: order.deliveredAt ? 'delivered' : 'open',
    deliveredAt: order.deliveredAt || null,
    totalCents: confirmed.reduce((sum, quote) => sum + (quote.totalCents || 0), 0),
    works: order.repairWorks.map((work) => ({ name: work.name, qty: work.qty })),
    abnormalItems: order.inspectionItems.map((item) => ({ name: item.name, bodyPart: item.bodyPart || '' })),
    ai: {
      count: order._count ? order._count.assistantMessages : 0,
      lastReply: lastAi ? firstSentence(lastAi.text, 60) : ''
    }
  };
}

// 同一台车的统一档案：车辆信息 + 历次进店（做了什么、查出什么异常、AI 聊了什么）。
async function getArchive(auth, vehicleId, options = {}) {
  const db = options.db || prisma;
  const vehicle = await db.vehicle.findFirst({
    where: { id: vehicleId, storeId: auth.storeId },
    include: {
      orders: {
        where: { cancelledAt: null },
        orderBy: { createdAt: 'desc' },
        take: MAX_ORDERS,
        include: {
          repairWorks: { select: { name: true, qty: true }, orderBy: { createdAt: 'asc' } },
          quotes: { select: { status: true, totalCents: true } },
          inspectionItems: { where: { result: 'abnormal' }, select: { name: true, bodyPart: true } },
          assistantMessages: { where: { role: 'ai' }, orderBy: { createdAt: 'desc' }, take: 1, select: { text: true } },
          _count: { select: { assistantMessages: true } }
        }
      }
    }
  });
  if (!vehicle) throw notFound('车辆不存在');

  const orders = vehicle.orders.map(toOrderEntry);
  return {
    vehicle: {
      id: vehicle.id,
      // 车牌还没识别出来时车辆挂的是内部占位标识，不对外展示。
      plate: vehicle.plateNumber.startsWith('PENDING_') ? '待登记' : vehicle.plateNumber,
      vin: vehicle.vin || '',
      brand: vehicle.brand || '',
      model: vehicle.model || '',
      modelYear: vehicle.modelYear || '',
      engineModel: vehicle.engineModel || '',
      chassisCode: vehicle.chassisCode || '',
      displacement: vehicle.displacement || '',
      gearbox: vehicle.gearbox || ''
    },
    summary: {
      orderCount: orders.length,
      lastVisitAt: orders.length ? orders[0].createdAt : null,
      lastMileage: orders.length ? orders[0].mileage : 0,
      aiMessageCount: orders.reduce((sum, order) => sum + order.ai.count, 0)
    },
    orders
  };
}

module.exports = { getArchive };
