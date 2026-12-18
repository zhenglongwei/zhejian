require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const now = Date.now();
const ago = (hours) => new Date(now - hours * 60 * 60 * 1000);

const orderSeeds = [
  { id: 'o_001', plate: '浙A·8D2K5', brand: '宝马', model: '3系 325Li', mileage: 42300, demand: '前杠右侧被刮了，想修一下。', inspectState: 'skipped', quote: 'sent', total: 8000, item: '前杠右侧划痕补漆', note: '前杠右侧漆面划伤，照片已确认。' },
  { id: 'o_002', plate: '浙A·5T8M2', brand: '丰田', model: '凯美瑞 2.0G', mileage: 68450, demand: '刹车有异响，冷车明显。', inspectState: 'done', quote: 'confirmed', total: 38000, item: '前刹车片更换', note: '前刹车片磨损接近下限，与异响部位对应。', completed: true },
  { id: 'o_003', plate: '浙A·9P3L7', brand: '比亚迪', model: '宋PLUS DM-i', mileage: 31200, demand: '方向盘向左跑偏，直路要一直修方向。', inspectState: 'doing' },
  { id: 'o_004', plate: '浙A·3R6N8', brand: '大众', model: '迈腾 330TSI', mileage: 75800, demand: '做常规保养。', inspectState: 'done', quote: 'confirmed', total: 46000, item: '常规保养', note: '机油已到期，保养项目与实车一致。', delivered: true },
  { id: 'o_005', plate: '浙A·6W1Q9', brand: '特斯拉', model: 'Model 3', mileage: 21800, demand: '前杠有点剐蹭。', inspectState: 'skipped' },
  { id: 'o_006', plate: '浙A·2H5X8', brand: '大众', model: '朗逸 1.5L', mileage: 52100, demand: '刹车时有响声，尤其冷车。', inspectState: 'done', quote: 'confirmed', total: 32000, item: '前刹车片更换', note: '前刹车片磨损明显，照片已确认。', delivered: true }
];

const caseSeeds = [
  { id: 'c_001', orderId: 'o_001', title: '前杠右侧划痕补漆', vehicle: '宝马 3系', symptom: '前杠右侧划痕', solution: '补漆并检查漆面状态', price: 8000, status: 'draft', score: 70 },
  { id: 'c_002', orderId: 'o_002', title: '冷车刹车异响：前刹车片磨损接近下限', vehicle: '丰田 凯美瑞', symptom: '冷车时刹车有异响', solution: '检查并更换前刹车片', price: 38000, status: 'draft', score: 70 },
  { id: 'c_003', orderId: 'o_004', title: '常规保养：按里程更换机油机滤', vehicle: '大众 迈腾', symptom: '到店做常规保养', solution: '更换机油与机滤，检查常规项目', price: 46000, status: 'published', score: 80, privacyPassed: true }
];

async function seedOrder(store, employee, item) {
  const existing = await prisma.repairOrder.findUnique({ where: { id: item.id } });
  if (existing) return;

  const vehicle = await prisma.vehicle.upsert({
    where: { storeId_plateNumber: { storeId: store.id, plateNumber: item.plate } },
    update: { brand: item.brand, model: item.model },
    create: { storeId: store.id, plateNumber: item.plate, brand: item.brand, model: item.model }
  });

  const data = {
    id: item.id,
    storeId: store.id,
    vehicleId: vehicle.id,
    plateNumber: item.plate,
    ownerName: '演示车主',
    ownerPhone: '13800000000',
    intakeMileage: item.mileage,
    ownerRequest: item.demand,
    inspectState: item.inspectState,
    intakeLocked: !!item.quote,
    expectedDeliveryAt: new Date(now + 24 * 60 * 60 * 1000),
    precheckCompletedAt: item.quote ? ago(10) : null,
    repairCompletedAt: item.completed || item.delivered ? ago(3) : null,
    qualityStatus: item.completed || item.delivered ? 'passed' : '',
    qualityCheckedAt: item.completed || item.delivered ? ago(2) : null,
    deliveredAt: item.delivered ? ago(1) : null,
    createdById: employee.id,
    createdAt: ago(12),
    photos: {
      create: [{
        id: `p_${item.id}`,
        url: `mock://photo/${item.id}`,
        caption: item.note || `${item.demand}（演示照片说明）`,
        captionStatus: 'confirmed',
        stage: item.inspectState === 'skipped' ? 'intake' : 'inspect',
        maskStatus: 'pending',
        publicEligible: false
      }]
    },
    audits: {
      create: [{
        id: `a_${item.id}`,
        storeId: store.id,
        actorId: employee.id,
        actorName: employee.name,
        action: 'seed.imported',
        text: '演示维修单已建档'
      }]
    }
  };

  if (['doing', 'done', 'normal'].includes(item.inspectState)) {
    data.inspectionItems = {
      create: [{
        id: `i_${item.id}`,
        name: item.item || '按车主诉求完成检查',
        state: item.inspectState === 'normal' ? 'ok' : (item.item ? 'fix' : ''),
        photoId: `p_${item.id}`,
        note: item.note || null,
        sortOrder: 0
      }]
    };
  }

  if (item.quote) {
    data.quotes = {
      create: [{
        id: `q_${item.id}`,
        status: item.quote,
        kind: 'main',
        totalCents: item.total,
        version: 1,
        issuedAt: ago(8),
        confirmedAt: item.quote === 'confirmed' ? ago(6) : null,
        confirmedByName: item.quote === 'confirmed' ? '车主本人' : null,
        confirmChannel: item.quote === 'confirmed' ? 'face' : null,
        lines: {
          create: [{
            id: `l_${item.id}`,
            name: item.item,
            qty: 1,
            priceCents: item.total,
            evidencePhotoId: `p_${item.id}`,
            evidenceNote: item.note,
            sortOrder: 0
          }]
        }
      }]
    };
  }

  if (item.completed || item.delivered) {
    data.settlement = {
      create: {
        id: `s_${item.id}`,
        kind: 'repair',
        quoteTotalCents: item.total,
        dueCents: item.total,
        paidCents: item.delivered ? item.total : 0,
        paymentMethod: item.delivered ? 'wechat' : '',
        status: item.delivered ? 'settled' : 'pending',
        settledAt: item.delivered ? ago(1) : null,
        receivedByName: item.delivered ? employee.name : '',
        note: item.delivered ? '演示收款记录' : null
      }
    };
  }

  if (item.delivered) {
    data.report = {
      create: {
        id: `r_${item.id}`,
        oldParts: 'keep',
        cleaned: true,
        settled: true,
        note: '演示交车记录：车辆清洁与结算已确认。',
        deliveredAt: ago(1)
      }
    };
  }

  await prisma.repairOrder.create({ data });
}

async function seedCase(store, item) {
  const existing = await prisma.publicCase.findUnique({ where: { id: item.id } });
  if (existing) return;

  await prisma.publicCase.create({
    data: {
      id: item.id,
      orderId: item.orderId,
      storeId: store.id,
      title: item.title,
      vehicle: item.vehicle,
      symptom: item.symptom,
      solution: item.solution,
      priceCents: item.price,
      status: item.status,
      qualityScore: item.score,
      privacyPassed: !!item.privacyPassed,
      privacyBlockReasons: item.privacyPassed ? [] : ['待完成真实图片脱敏与内容机审'],
      publishedAt: item.status === 'published' ? ago(1) : null,
      sections: {
        create: [
          { sectionKey: 'intake', title: '车主诉求', body: item.symptom, sortOrder: 0 },
          { sectionKey: 'finding', title: '检查发现', body: item.symptom, sortOrder: 1 },
          { sectionKey: 'quote', title: '报价', body: `合计 ${(item.price / 100).toFixed(2)} 元。`, sortOrder: 2 },
          { sectionKey: 'repair', title: '施工', body: item.solution, sortOrder: 3 },
          { sectionKey: 'delivery', title: '交车', body: '交车记录以门店工单为准。', sortOrder: 4 }
        ]
      }
    }
  });
}

async function main() {
  const store = await prisma.store.upsert({
    where: { id: 's_001' },
    update: { name: '杭州临平 · 辙见示范店' },
    create: {
      id: 's_001',
      name: '杭州临平 · 辙见示范店',
      address: '浙江省杭州市临平区南苑街道',
      phone: '0571-8888 8888'
    }
  });
  const employee = await prisma.employee.upsert({
    where: { id: 'u_001' },
    update: { name: '陈师傅', roles: 'staff', status: 'active' },
    create: { id: 'u_001', storeId: store.id, name: '陈师傅', roles: 'staff' }
  });
  await prisma.employee.upsert({
    where: { id: 'u_owner_demo' },
    update: { name: '演示老板', roles: 'owner', status: 'active' },
    create: { id: 'u_owner_demo', storeId: store.id, name: '演示老板', roles: 'owner' }
  });
  await prisma.employee.upsert({
    where: { id: 'u_tech_demo' },
    update: { name: '演示员工', roles: 'staff', status: 'active' },
    create: { id: 'u_tech_demo', storeId: store.id, name: '演示员工', roles: 'staff' }
  });

  for (const item of orderSeeds) await seedOrder(store, employee, item);
  for (const item of caseSeeds) await seedCase(store, item);
  console.log(`Seed complete: ${orderSeeds.length} orders, ${caseSeeds.length} cases`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
