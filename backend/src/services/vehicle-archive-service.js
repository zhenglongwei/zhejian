const prisma = require('../lib/prisma');
const { notFound } = require('../lib/http-error');

const MAX_ORDERS = 30;
const DIGEST_ORDERS = 6;
const DIGEST_MAX = 800;

function pad2(value) {
  return value < 10 ? '0' + value : '' + value;
}

function formatDate(value) {
  const date = new Date(value);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function orderLine(order) {
  const works = order.works.slice(0, 4)
    .map((work) => (work.qty > 1 ? `${work.name}×${work.qty}` : work.name))
    .join('、');
  const found = order.abnormalItems.slice(0, 3)
    .map((item) => (item.bodyPart ? `${item.name}（${item.bodyPart}）` : item.name))
    .join('、');
  let line = `- ${formatDate(order.createdAt)}`;
  if (order.mileage) line += ` ${order.mileage}km`;
  if (order.demand) line += ` ${order.demand}`;
  if (works) line += `：${works}`;
  if (found) line += `${works ? '；' : '：'}发现 ${found}`;
  return line;
}

// 把历次工单压成一屏能看完的摘要：给店员看，也作为历史上下文交给模型。
// 只做提炼，不下结论；档案里没有关联「异常项是否已处理」，所以只写「发现」，不写「未处理」。
function buildDigest({ vehicle, summary, orders }) {
  if (!orders.length) return '';
  const head = [
    `车辆：${[vehicle.brand, vehicle.model, vehicle.modelYear].filter(Boolean).join(' ') || '未知车型'}`,
    `进店 ${summary.orderCount} 次`,
    summary.totalCents ? `累计 ¥${Math.round(summary.totalCents / 100)}` : '',
    summary.lastVisitAt ? `最近一次 ${formatDate(summary.lastVisitAt)}${summary.lastMileage ? `，${summary.lastMileage} km` : ''}` : ''
  ].filter(Boolean).join('；');

  const counts = new Map();
  orders.forEach((order) => order.abnormalItems.forEach((item) => {
    counts.set(item.name, (counts.get(item.name) || 0) + 1);
  }));
  const repeated = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([name, count]) => `${name}（${count} 次）`);

  const text = [`${head}。`, '历次进店：', ...orders.slice(0, DIGEST_ORDERS).map(orderLine)]
    .concat(repeated.length ? [`多次出现的异常：${repeated.join('、')}`] : [])
    .join('\n');
  return text.length > DIGEST_MAX ? text.slice(0, DIGEST_MAX) : text;
}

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

// 同一台车的统一档案：车辆信息 + 历次工单（做了什么、查出什么异常、聊了什么）。
// excludeOrderId：排除当前工单，只留「以前」的记录。
async function getArchive(auth, vehicleId, options = {}) {
  const db = options.db || prisma;
  const vehicle = await db.vehicle.findFirst({
    where: { id: vehicleId, storeId: auth.storeId },
    include: {
      orders: {
        where: {
          cancelledAt: null,
          ...(options.excludeOrderId ? { id: { not: options.excludeOrderId } } : {})
        },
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
  const archive = {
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
      totalCents: orders.reduce((sum, order) => sum + order.totalCents, 0)
    },
    orders
  };
  archive.digest = buildDigest(archive);
  return archive;
}

// 只要摘要文本：给模型当历史上下文。没有以前的记录就返回空，不占提示词。
// 工单还没保存车牌（预检进行中）时，按店员当前填的车牌找这台车。
async function getDigestText(auth, vehicleId, options = {}) {
  const db = options.db || prisma;
  let archive = null;
  if (vehicleId) {
    try {
      archive = await getArchive(auth, vehicleId, options);
    } catch (error) {
      if (!error || error.status !== 404) throw error;
    }
  }
  if ((!archive || !archive.digest) && options.plate) {
    const compact = options.plate.replace(/[·•\s-]/g, '');
    const found = await db.vehicle.findFirst({
      where: { storeId: auth.storeId, plateNumber: { in: [options.plate, compact] } },
      select: { id: true }
    });
    if (found) archive = await getArchive(auth, found.id, options);
  }
  return archive ? archive.digest : '';
}

module.exports = { getArchive, getDigestText };
