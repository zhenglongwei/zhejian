const test = require('node:test');
const assert = require('node:assert/strict');
const archive = require('../src/services/vehicle-archive-service');

const AUTH = { storeId: 's1' };

function dbWith(vehicle, calls = []) {
  return {
    vehicle: { findFirst: async (args) => { calls.push(args); return vehicle; } }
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
  assert.equal(result.summary.aiMessageCount, 4);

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
