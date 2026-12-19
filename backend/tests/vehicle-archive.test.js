const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../src/services/vehicle-archive-service');

const AUTH = { storeId: 's1' };

function dbWith(vehicle, calls = []) {
  return {
    vehicle: {
      findFirst: async (args) => {
        calls.push(args);
        if (!vehicle) return null;
        const exclude = args.include.orders.where.id && args.include.orders.where.id.not;
        return exclude
          ? Object.assign({}, vehicle, { orders: vehicle.orders.filter((order) => order.id !== exclude) })
          : vehicle;
      }
    }
  };
}

test('车辆档案汇总历次进店的施工、异常项与 AI 对话', async () => {
  const calls = [];
  const vehicle = {
    id: 'v1',
    plateNumber: '浙A12345',
    vin: 'LSVAM4187C2184847',
    brand: '大众',
    model: '朗逸',
    modelYear: '2021',
    engineModel: 'EA211',
    chassisCode: '',
    displacement: '',
    gearbox: '',
    orders: [
      {
        id: 'o2',
        createdAt: new Date('2026-12-19T02:00:00Z'),
        intakeMileage: 52000,
        ownerRequest: '刹车异响',
        deliveredAt: null,
        repairWorks: [{ name: '更换前刹车片', qty: 1 }, { name: '四轮定位', qty: 2 }],
        quotes: [{ status: 'confirmed', totalCents: 68000 }, { status: 'draft', totalCents: 99999 }],
        inspectionItems: [{ name: '胎纹深度、鼓包与偏磨', bodyPart: '右前轮' }, { name: '刹车片/刹车盘厚度', bodyPart: '' }],
        assistantMessages: [{ text: '已识别车辆铭牌VIN及仪表盘里程。其它内容没有写。' }],
        _count: { assistantMessages: 4 }
      },
      {
        id: 'o1',
        createdAt: new Date('2026-06-01T02:00:00Z'),
        intakeMileage: 42300,
        ownerRequest: '常规保养',
        deliveredAt: new Date('2026-06-01T08:00:00Z'),
        repairWorks: [],
        quotes: [],
        inspectionItems: [],
        assistantMessages: [],
        _count: { assistantMessages: 0 }
      }
    ]
  };

  const result = await archive.getArchive(AUTH, 'v1', { db: dbWith(vehicle, calls) });
  assert.deepEqual(calls[0].where, { id: 'v1', storeId: 's1' });
  // 已取消的工单不进档案。
  assert.deepEqual(calls[0].include.orders.where, { cancelledAt: null });

  assert.equal(result.vehicle.plate, '浙A12345');
  assert.equal(result.vehicle.vin, 'LSVAM4187C2184847');
  assert.equal(result.summary.orderCount, 2);
  assert.equal(result.summary.lastVisitAt.toISOString(), '2026-12-19T02:00:00.000Z');
  assert.equal(result.summary.lastMileage, 52000);
  assert.equal(result.summary.totalCents, 68000);

  const [latest, older] = result.orders;
  assert.equal(latest.id, 'o2');
  assert.equal(latest.status, 'open');
  // 只算已确认的报价。
  assert.equal(latest.totalCents, 68000);
  assert.deepEqual(latest.works, [{ name: '更换前刹车片', qty: 1 }, { name: '四轮定位', qty: 2 }]);
  assert.deepEqual(latest.abnormalItems, [
    { name: '胎纹深度、鼓包与偏磨', bodyPart: '右前轮' },
    { name: '刹车片/刹车盘厚度', bodyPart: '' }
  ]);
  assert.deepEqual(latest.ai, { count: 4, lastReply: '已识别车辆铭牌VIN及仪表盘里程。' });

  assert.equal(older.status, 'delivered');
  assert.equal(older.totalCents, 0);
  assert.deepEqual(older.ai, { count: 0, lastReply: '' });

  // 摘要：历次工单压成几行，不含「未处理」这类没有依据的判断。
  assert.match(result.digest, /车辆：大众 朗逸 2021；进店 2 次；累计 ¥680；最近一次 2026-12-19，52000 km。/);
  assert.match(result.digest, /- 2026-12-19 52000km 刹车异响：更换前刹车片、四轮定位×2；发现 胎纹深度、鼓包与偏磨（右前轮）、刹车片\/刹车盘厚度/);
  assert.match(result.digest, /- 2026-06-01 42300km 常规保养/);
  assert.doesNotMatch(result.digest, /未处理/);
});

test('摘要标出多次出现的异常；排除当前工单后没有历史就不给摘要', async () => {
  const vehicle = {
    id: 'v4',
    plateNumber: '浙A12345',
    vin: '',
    brand: '起亚',
    model: '赛拉图',
    modelYear: '2010',
    engineModel: '',
    chassisCode: '',
    displacement: '',
    gearbox: '',
    orders: [
      {
        id: 'o3', createdAt: new Date('2026-12-01T02:00:00Z'), intakeMileage: 50000, ownerRequest: '抖动', deliveredAt: null,
        repairWorks: [], quotes: [], inspectionItems: [{ name: '胎纹深度、鼓包与偏磨', bodyPart: '右前轮' }],
        assistantMessages: [], _count: { assistantMessages: 0 }
      },
      {
        id: 'o2', createdAt: new Date('2026-07-01T02:00:00Z'), intakeMileage: 45000, ownerRequest: '保养', deliveredAt: new Date('2026-07-01T08:00:00Z'),
        repairWorks: [], quotes: [], inspectionItems: [{ name: '胎纹深度、鼓包与偏磨', bodyPart: '右前轮' }],
        assistantMessages: [], _count: { assistantMessages: 0 }
      },
      {
        id: 'o1', createdAt: new Date('2026-01-01T02:00:00Z'), intakeMileage: 40000, ownerRequest: '首保', deliveredAt: new Date('2026-01-01T08:00:00Z'),
        repairWorks: [], quotes: [], inspectionItems: [], assistantMessages: [], _count: { assistantMessages: 0 }
      }
    ]
  };

  const full = await archive.getArchive(AUTH, 'v4', { db: dbWith(vehicle) });
  assert.match(full.digest, /多次出现的异常：胎纹深度、鼓包与偏磨（2 次）/);

  const withoutCurrent = await archive.getArchive(AUTH, 'v4', { db: dbWith(vehicle), excludeOrderId: 'o3' });
  assert.equal(withoutCurrent.summary.orderCount, 2);
  assert.equal(withoutCurrent.orders[0].id, 'o2');

  // 只有当前这一单时没有历史，摘要为空，不占提示词。
  const single = Object.assign({}, vehicle, { id: 'v5', orders: [vehicle.orders[0]] });
  assert.equal(await archive.getDigestText(AUTH, 'v5', { db: dbWith(single), excludeOrderId: 'o3' }), '');
  // 查不到车辆、或没有车辆编号时也返回空，不影响识别。
  assert.equal(await archive.getDigestText(AUTH, 'v6', { db: dbWith(null) }), '');
  assert.equal(await archive.getDigestText(AUTH, '', { db: dbWith(null) }), '');
});

test('工单还没保存车牌时，按店员当前填的车牌找历史档案', async () => {
  const placeholder = {
    id: 'v9', plateNumber: 'PENDING_x', vin: '', brand: '', model: '', modelYear: '', engineModel: '', chassisCode: '', displacement: '', gearbox: '', orders: []
  };
  const withHistory = {
    id: 'v1', plateNumber: '浙A·VA001', vin: '', brand: '起亚', model: '赛拉图', modelYear: '2010', engineModel: '', chassisCode: '', displacement: '', gearbox: '',
    orders: [{
      id: 'o1', createdAt: new Date('2026-06-01T02:00:00Z'), intakeMileage: 42300, ownerRequest: '常规保养', deliveredAt: new Date('2026-06-01T08:00:00Z'),
      repairWorks: [{ name: '更换机油机滤', qty: 1 }], quotes: [], inspectionItems: [], assistantMessages: [], _count: { assistantMessages: 0 }
    }]
  };
  const calls = [];
  const db = {
    vehicle: {
      findFirst: async (args) => {
        calls.push(args);
        return args.where.id === 'v9' ? placeholder : withHistory;
      }
    }
  };

  const text = await archive.getDigestText(AUTH, 'v9', { db, excludeOrderId: 'o9', plate: '浙A·VA001' });
  assert.match(text, /- 2026-06-01 42300km 常规保养：更换机油机滤/);
  assert.deepEqual(calls[1].where, { storeId: 's1', plateNumber: { in: ['浙A·VA001', '浙AVA001'] } });
});

test('车牌还没识别出来时不展示内部占位标识，其他门店的车辆查不到', async () => {
  const pending = {
    id: 'v2',
    plateNumber: 'PENDING_abc',
    vin: '',
    brand: '',
    model: '',
    modelYear: '',
    engineModel: '',
    chassisCode: '',
    displacement: '',
    gearbox: '',
    orders: []
  };
  const result = await archive.getArchive(AUTH, 'v2', { db: dbWith(pending) });
  assert.equal(result.vehicle.plate, '待登记');
  assert.equal(result.summary.orderCount, 0);
  assert.equal(result.summary.lastVisitAt, null);

  await assert.rejects(
    () => archive.getArchive(AUTH, 'v3', { db: dbWith(null) }),
    (error) => error.status === 404
  );
});
