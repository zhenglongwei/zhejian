const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'mock';
process.env.MOCK_STORE_ID = 's_terms';
process.env.MOCK_EMPLOYEE_ID = 'u_staff_a';

const app = require('../src/app');
const prisma = require('../src/lib/prisma');

const STORE = 's_terms';
const OTHER_STORE = 's_terms_other';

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

// 门店级约定的内存替身：迁移尚未执行，测试不连真实库。
const rows = [];

function byRecency(list) {
  return list.slice().sort((a, b) => (b.lastUsedAt.getTime() - a.lastUsedAt.getTime())
    || (b.createdAt.getTime() - a.createdAt.getTime()));
}

prisma.storeFeeTerm = {
  async findMany({ where, take }) {
    return byRecency(rows.filter((row) => row.storeId === where.storeId))
      .slice(0, take)
      .map((row) => Object.assign({}, row));
  },
  async findFirst({ where }) {
    const latest = byRecency(rows.filter((row) => row.storeId === where.storeId))[0];
    return latest ? { lastUsedAt: latest.lastUsedAt } : null;
  },
  async upsert({ where, update, create }) {
    const key = where.storeId_term;
    const existing = rows.find((row) => row.storeId === key.storeId && row.term === key.term);
    if (existing) {
      Object.assign(existing, update);
      return Object.assign({}, existing);
    }
    const created = Object.assign({ createdAt: new Date() }, create);
    rows.push(created);
    return Object.assign({}, created);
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
  rows.length = 0;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function call(method, path, employeeId, body, storeId = STORE) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-store-id': storeId,
      'x-employee-id': employeeId
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function terms(result) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.code, 0);
  return result.body.data.terms;
}

test('新增约定后按最近在前返回，重复提交只保留一条并置顶', async () => {
  const created = await call('POST', '/fee-terms', 'u_staff_a', { term: '  本店维修则免收检测费  ' });
  assert.deepEqual(terms(created), ['本店维修则免收检测费']);

  await call('POST', '/fee-terms', 'u_staff_a', { term: '拆检费不抵扣' });
  assert.deepEqual(
    terms(await call('GET', '/fee-terms', 'u_staff_a')),
    ['拆检费不抵扣', '本店维修则免收检测费']
  );

  const reused = await call('POST', '/fee-terms', 'u_staff_a', { term: '本店维修则免收检测费' });
  assert.deepEqual(terms(reused), ['本店维修则免收检测费', '拆检费不抵扣']);
  assert.equal(rows.length, 2, '重复约定只保留一条记录');
});

test('最多返回最近用过的 5 条约定', async () => {
  for (const term of ['约定1', '约定2', '约定3', '约定4', '约定5', '约定6']) {
    await call('POST', '/fee-terms', 'u_staff_a', { term });
  }
  assert.deepEqual(
    terms(await call('GET', '/fee-terms', 'u_staff_a')),
    ['约定6', '约定5', '约定4', '约定3', '约定2']
  );
});

test('空串与超过 80 字的约定被拒绝，80 字可保存', async () => {
  const empty = await call('POST', '/fee-terms', 'u_staff_a', { term: '   ' });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.match(empty.body.message, /请填写自定义约定/);

  const tooLong = await call('POST', '/fee-terms', 'u_staff_a', { term: '约'.repeat(81) });
  assert.equal(tooLong.status, 400, JSON.stringify(tooLong.body));
  assert.match(tooLong.body.message, /80/);

  const exact = await call('POST', '/fee-terms', 'u_staff_a', { term: '约'.repeat(80) });
  assert.deepEqual(terms(exact), ['约'.repeat(80)]);
  assert.equal(rows.length, 1, '被拒绝的约定不落库');
});

test('同门店其他员工可读写同一份约定，跨门店互相不可见', async () => {
  await call('POST', '/fee-terms', 'u_staff_a', { term: '甲写的约定' });
  assert.deepEqual(terms(await call('GET', '/fee-terms', 'u_staff_b')), ['甲写的约定']);

  const written = await call('POST', '/fee-terms', 'u_staff_b', { term: '乙写的约定' });
  assert.deepEqual(terms(written), ['乙写的约定', '甲写的约定']);

  assert.deepEqual(terms(await call('GET', '/fee-terms', 'u_other', undefined, OTHER_STORE)), []);
  assert.equal(rows.filter((row) => row.storeId === OTHER_STORE).length, 0);
});

test('没有分配角色的账号不能读写门店约定', async () => {
  const read = await call('GET', '/fee-terms', 'u_norole');
  assert.equal(read.status, 403, JSON.stringify(read.body));
  assert.equal(read.body.code, 'FORBIDDEN');

  const write = await call('POST', '/fee-terms', 'u_norole', { term: '无角色写的约定' });
  assert.equal(write.status, 403, JSON.stringify(write.body));
  assert.equal(write.body.code, 'FORBIDDEN');
  assert.equal(rows.length, 0);
});
