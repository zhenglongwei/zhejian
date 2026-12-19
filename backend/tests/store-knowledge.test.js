const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'mock';
process.env.MOCK_STORE_ID = 's_knowledge';
process.env.MOCK_EMPLOYEE_ID = 'u_staff_a';

const app = require('../src/app');
const prisma = require('../src/lib/prisma');
const quotes = require('../src/services/quote-service');
const storeKnowledge = require('../src/services/store-knowledge-service');

const STORE = 's_knowledge';
const OTHER_STORE = 's_knowledge_other';

const EMPLOYEES = {
  u_staff_a: { id: 'u_staff_a', storeId: STORE, name: '员工甲', roles: 'staff', status: 'active', authEpoch: 0 },
  u_staff_b: { id: 'u_staff_b', storeId: STORE, name: '员工乙', roles: 'staff', status: 'active', authEpoch: 0 },
  u_norole: { id: 'u_norole', storeId: STORE, name: '未分配角色', roles: '', status: 'active', authEpoch: 0 },
  u_other: { id: 'u_other', storeId: OTHER_STORE, name: '他店员工', roles: 'staff', status: 'active', authEpoch: 0 }
};

prisma.employee.findFirst = async ({ where }) => {
  const employee = EMPLOYEES[where.id];
  if (!employee || employee.storeId !== where.storeId || employee.status !== where.status) return null;
  return Object.assign({}, employee, {
    store: { id: employee.storeId, status: 'active', certification: null }
  });
};

// 门店常用配件的内存替身：迁移已执行，但测试不连真实库。
const partRows = [];

function byRecency(list) {
  return list.slice().sort((a, b) => (b.lastUsedAt.getTime() - a.lastUsedAt.getTime())
    || (b.createdAt.getTime() - a.createdAt.getTime()));
}

prisma.storePart = {
  async findMany({ where, take }) {
    return byRecency(partRows.filter((row) => row.storeId === where.storeId))
      .slice(0, take)
      .map((row) => Object.assign({}, row));
  },
  async findFirst({ where }) {
    const latest = byRecency(partRows.filter((row) => row.storeId === where.storeId))[0];
    return latest ? { lastUsedAt: latest.lastUsedAt } : null;
  },
  async upsert({ where, update, create }) {
    const key = where.storeId_partBrand_partModel;
    const existing = partRows.find((row) => row.storeId === key.storeId
      && row.partBrand === key.partBrand && row.partModel === key.partModel);
    if (existing) {
      Object.assign(existing, update);
      return Object.assign({}, existing);
    }
    const created = Object.assign({ createdAt: new Date() }, create);
    partRows.push(created);
    return Object.assign({}, created);
  }
};

// 历史报价行的内存替身：只实现本服务用到的筛选、排序与字段。
let priceRows = [];

function matchesPriceWhere(row, where) {
  if (where.kind && row.kind !== where.kind) return false;
  if (where.name && where.name.in && !where.name.in.includes(row.name)) return false;
  if (where.priceCents && where.priceCents.gt !== undefined && !(row.priceCents > where.priceCents.gt)) return false;
  const quote = where.quote || {};
  if (quote.status && quote.status.not && row.quote.status === quote.status.not) return false;
  const order = quote.order || {};
  if (order.storeId && row.quote.order.storeId !== order.storeId) return false;
  if (order.cancelledAt === null && row.quote.order.cancelledAt !== null) return false;
  if (order.id && order.id.not && row.quote.order.id === order.id.not) return false;
  return true;
}

prisma.quoteLine = {
  async findMany({ where, take }) {
    return priceRows
      .filter((row) => matchesPriceWhere(row, where))
      .slice()
      .sort((a, b) => new Date(b.quote.createdAt) - new Date(a.quote.createdAt))
      .slice(0, take)
      .map((row) => ({ name: row.name, priceCents: row.priceCents, quote: { createdAt: row.quote.createdAt } }));
  }
};

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/merchant`;
});

test.beforeEach(() => {
  partRows.length = 0;
  priceRows = [];
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function call(method, path, employeeId, storeId = STORE) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-store-id': storeId,
      'x-employee-id': employeeId
    }
  });
  return { status: response.status, body: await response.json() };
}

function partLine(overrides = {}) {
  return Object.assign({
    kind: 'repair',
    name: '更换前刹车片',
    qty: 1,
    price: 38000,
    supplyType: 'parts',
    partSource: 'store',
    partBrand: '博世',
    partModel: '0986AB1234',
    evidence: { photoId: '', note: '' }
  }, overrides);
}

function quoteOrder() {
  return {
    id: 'o_quote', storeId: STORE, plateNumber: '沪A12345', ownerName: '车主', ownerPhone: '13800000000',
    ownerRequest: '刹车异响', intakeMileage: 10000, inspectState: 'done', intakeLocked: false,
    precheckCompletedAt: new Date('2026-12-18T00:00:00Z'), qualityStatus: '',
    cancelledAt: null, deliveredAt: null, report: null, settlement: null, assignedTo: null,
    createdAt: new Date('2026-12-18T00:00:00Z'), updatedAt: new Date('2026-12-18T00:00:00Z'),
    vehicle: {
      vin: '', brand: '大众', model: '帕萨特', modelYear: '', engineModel: '',
      chassisCode: '', displacement: '', gearbox: ''
    },
    quotes: [], photos: [], inspectionItems: [], repairWorks: [], precheckReports: [],
    diagnosticAuthorizations: [], teardownItems: [], teardownReports: [],
    cases: [], audits: [], intakeConfirmations: []
  };
}

function priceRow(name, priceCents, overrides = {}) {
  return Object.assign({
    name,
    kind: 'repair',
    priceCents,
    quote: {
      status: 'confirmed',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      order: { id: 'o_hist', storeId: STORE, cancelledAt: null }
    }
  }, overrides);
}

test('只有门店提供的含配件项目沉淀为常用配件；自带件、纯工时、检测费、缺品牌型号都不沉淀', async () => {
  await storeKnowledge.rememberParts(prisma, [
    partLine(),
    partLine({ name: '自带件安装', partSource: 'customer', partBrand: '车主自带', partModel: 'X1' }),
    partLine({ name: '四轮定位', supplyType: 'service', partBrand: '', partModel: '' }),
    partLine({ name: '深度诊断/拆检费', kind: 'inspection', supplyType: 'service', partBrand: '', partModel: '' }),
    partLine({ name: '缺型号', partModel: '  ' }),
    partLine({ name: '缺品牌', partBrand: '' }),
    partLine({ name: '重复行', partBrand: ' 博世 ', partModel: '0986AB1234' })
  ], { storeId: STORE, employeeId: 'u_staff_a', actorName: '员工甲' });

  assert.deepEqual(partRows.map((row) => `${row.partBrand}｜${row.partModel}`), ['博世｜0986AB1234']);
  assert.equal(partRows[0].name, '更换前刹车片');
  assert.equal(partRows[0].createdByName, '员工甲');
});

test('常用配件按最近在前返回、跨门店互相不可见，最多 12 条', async () => {
  for (let index = 1; index <= 13; index += 1) {
    await storeKnowledge.rememberParts(prisma, [partLine({
      name: `项目${index}`, partBrand: `品牌${index}`, partModel: `型号${index}`
    })], { storeId: STORE, employeeId: 'u_staff_a', actorName: '员工甲' });
  }
  await storeKnowledge.rememberParts(prisma, [partLine({ partBrand: '他店品牌', partModel: '他店型号' })], {
    storeId: OTHER_STORE, employeeId: 'u_other', actorName: '他店员工'
  });
  // 再次使用最早那条：只置顶，不新增记录。
  await storeKnowledge.rememberParts(prisma, [partLine({
    name: '项目1', partBrand: '品牌1', partModel: '型号1'
  })], { storeId: STORE, employeeId: 'u_staff_b', actorName: '员工乙' });

  const mine = await call('GET', '/common-parts', 'u_staff_b');
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const parts = mine.body.data.parts;
  assert.equal(parts.length, 12);
  assert.equal(parts[0].partBrand, '品牌1');
  assert.equal(parts[1].partBrand, '品牌13');
  assert.ok(parts.every((part) => part.id && part.partBrand && part.partModel));
  assert.ok(parts.every((part) => part.partBrand !== '品牌2'), '最近用过的 12 条之外的不再返回');

  const other = await call('GET', '/common-parts', 'u_other', OTHER_STORE);
  assert.deepEqual(other.body.data.parts.map((part) => part.partBrand), ['他店品牌']);
});

test('报价发出时自动把用过的配件沉淀为门店常用配件', async (t) => {
  const originalTransaction = prisma.$transaction;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.repairOrder.findFirst = originalFindFirst;
  });

  const order = quoteOrder();
  const created = [];
  prisma.repairOrder.findFirst = async () => order;
  prisma.$transaction = async (callback) => callback({
    $queryRaw: async () => [],
    repairOrder: { findFirst: async () => order, update: async () => ({}) },
    repairQuote: { create: async ({ data }) => { created.push(data); return data; } },
    auditTrail: { create: async () => ({}) },
    storePart: prisma.storePart
  });

  await quotes.saveAndIssue('o_quote', {
    kind: 'main',
    lines: [
      partLine(),
      partLine({ name: '四轮定位', supplyType: 'service', partSource: '', partBrand: '', partModel: '', price: 12000 })
    ]
  }, { storeId: STORE, employeeId: 'u_staff_a', actorName: '员工甲' });

  assert.equal(created.length, 1, '报价已发出');
  assert.deepEqual(partRows.map((row) => `${row.partBrand}｜${row.partModel}`), ['博世｜0986AB1234']);

  const listed = await call('GET', '/common-parts', 'u_staff_a');
  assert.deepEqual(listed.body.data.parts.map((part) => part.name), ['更换前刹车片']);
});

test('本店历史项目价格：聚合区间、均价与最近价，排除作废报价、已取消工单、本单、0 元与他店', async () => {
  priceRows = [
    priceRow('更换前刹车片', 38000, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-01T00:00:00Z'), order: { id: 'o1', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('更换前刹车片', 42000, {
      quote: { status: 'sent', createdAt: new Date('2026-12-10T00:00:00Z'), order: { id: 'o2', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('更换前刹车片', 30000, {
      quote: { status: 'void', createdAt: new Date('2026-12-11T00:00:00Z'), order: { id: 'o3', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('更换前刹车片', 99000, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-12T00:00:00Z'), order: { id: 'o4', storeId: STORE, cancelledAt: new Date() } }
    }),
    priceRow('更换前刹车片', 50000, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-15T00:00:00Z'), order: { id: 'o_self', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('更换前刹车片', 0, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-16T00:00:00Z'), order: { id: 'o5', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('更换前刹车片', 88888, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-17T00:00:00Z'), order: { id: 'o6', storeId: OTHER_STORE, cancelledAt: null } }
    }),
    priceRow('四轮定位', 12000, {
      quote: { status: 'confirmed', createdAt: new Date('2026-12-05T00:00:00Z'), order: { id: 'o7', storeId: STORE, cancelledAt: null } }
    }),
    priceRow('深度诊断/拆检费', 10000, { kind: 'inspection' })
  ];

  const names = ['更换前刹车片', '四轮定位', '从未做过的项目'].map(encodeURIComponent).join(',');
  const result = await call('GET', `/knowledge/item-prices?names=${names}&orderId=o_self`, 'u_staff_a');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const items = result.body.data.items;
  assert.deepEqual(items.map((item) => item.name), ['更换前刹车片', '四轮定位'], '无历史的名称不返回');

  const brake = items[0];
  assert.equal(brake.sampleCount, 2);
  assert.equal(brake.minCents, 38000);
  assert.equal(brake.maxCents, 42000);
  assert.equal(brake.avgCents, 40000);
  assert.equal(brake.lastCents, 42000);
  assert.equal(new Date(brake.lastAt).toISOString(), '2026-12-10T00:00:00.000Z');

  // 不排除本单时，本单自己的报价也计入历史样本。
  const withSelf = await call('GET', `/knowledge/item-prices?names=${encodeURIComponent('更换前刹车片')}`, 'u_staff_a');
  assert.equal(withSelf.body.data.items[0].sampleCount, 3);
  assert.equal(withSelf.body.data.items[0].lastCents, 50000);
  assert.equal(withSelf.body.data.items[0].avgCents, 43333);
});

test('历史价格查询参数校验：必须给项目名称，一次最多 20 个', async () => {
  const empty = await call('GET', '/knowledge/item-prices', 'u_staff_a');
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.match(empty.body.message, /请提供项目名称/);

  const blank = await call('GET', '/knowledge/item-prices?names=%20%2C%20', 'u_staff_a');
  assert.equal(blank.status, 400, JSON.stringify(blank.body));

  const tooMany = await call('GET', `/knowledge/item-prices?names=${Array.from({ length: 21 }, (_, index) => `项目${index}`).join(',')}`, 'u_staff_a');
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  assert.match(tooMany.body.message, /20/);
});

test('没有分配角色的账号不能读取门店知识库', async () => {
  const parts = await call('GET', '/common-parts', 'u_norole');
  assert.equal(parts.status, 403, JSON.stringify(parts.body));
  assert.equal(parts.body.code, 'FORBIDDEN');

  const prices = await call('GET', `/knowledge/item-prices?names=${encodeURIComponent('更换前刹车片')}`, 'u_norole');
  assert.equal(prices.status, 403, JSON.stringify(prices.body));
  assert.equal(prices.body.code, 'FORBIDDEN');
});
