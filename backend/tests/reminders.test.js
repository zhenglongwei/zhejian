const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const domain = require('../src/domain/reminder');
const reminders = require('../src/services/reminder-service');
const { createReminderSchema, updateReminderSchema, completeReminderSchema, ignoreReminderSchema } = require('../src/schemas/reminder');

const AUTH = { storeId: 's1', actorId: 'e1', actorName: '王师傅' };
const OTHER = { storeId: 's2', actorId: 'e9', actorName: '别家' };
const NOW = new Date('2027-01-01T04:00:00.000Z');

function matches(row, where = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      if (Array.isArray(value.in)) return value.in.includes(row[key]);
      return true;
    }
    return row[key] === value;
  });
}

function makeDb(seed = {}) {
  const state = {
    reminders: new Map(),
    vehicles: new Map((seed.vehicles || []).map((v) => [v.id, v])),
    orders: new Map((seed.orders || []).map((o) => [o.id, o])),
    employees: new Map((seed.employees || []).map((e) => [e.id, e]))
  };
  const db = {
    reminder: {
      findFirst: async ({ where }) => {
        const found = [...state.reminders.values()].find((row) => matches(row, where));
        if (!found) return null;
        const vehicle = state.vehicles.get(found.vehicleId);
        return vehicle ? { ...found, vehicle: { ...vehicle } } : { ...found };
      },
      findMany: async ({ where }) => [...state.reminders.values()]
        .filter((row) => matches(row, where))
        .map((row) => {
          const vehicle = state.vehicles.get(row.vehicleId);
          return vehicle ? { ...row, vehicle: { ...vehicle } } : { ...row };
        }),
      create: async ({ data }) => {
        if (data.orderId && [...state.reminders.values()].some((row) => row.orderId === data.orderId && row.type === data.type)) {
          const error = new Error('unique');
          error.code = 'P2002';
          throw error;
        }
        const row = { ...data };
        state.reminders.set(row.id, row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const current = state.reminders.get(where.id);
        if (!current) throw new Error('missing');
        const next = { ...current, ...data };
        state.reminders.set(where.id, next);
        return { ...next };
      }
    },
    vehicle: {
      findFirst: async ({ where }) => {
        const found = [...state.vehicles.values()].find((row) => Object.entries(where).every(([k, v]) => row[k] === v));
        return found ? { ...found } : null;
      }
    },
    repairOrder: {
      findFirst: async ({ where }) => {
        const order = state.orders.get(where.id);
        return order && order.storeId === where.storeId ? { ...order } : null;
      }
    },
    employee: {
      findFirst: async ({ where }) => {
        const employee = state.employees.get(where.id);
        if (!employee || employee.storeId !== where.storeId) return null;
        if (where.status && employee.status !== where.status) return null;
        return { ...employee };
      }
    }
  };
  return { db, state };
}

function zodParse(schema, input) {
  const result = schema.safeParse(input);
  assert.equal(result.success, true, JSON.stringify(result.error && result.error.issues));
  return result.data;
}

// ── 口径：纯函数 ──────────────────────────────────────────────────────

test('交车自动提醒：回访 3 天；保养 6 个月且里程 +5000；诊断单只做回访', () => {
  const deliveredAt = new Date('2027-01-01T04:00:00.000Z');
  const list = domain.buildDeliveryReminders({
    storeId: 's1', orderId: 'o1', vehicleId: 'v1', plateNumber: '浙A12345',
    deliveredAt, finalMileage: 32100
  });
  assert.equal(list.length, 2);
  const followup = list.find((item) => item.type === 'followup');
  const maintenance = list.find((item) => item.type === 'maintenance');
  assert.equal(followup.dueAt.getTime(), deliveredAt.getTime() + 3 * domain.DAY_MS);
  assert.deepEqual(followup.notifyBefore, [0]);
  assert.equal(followup.status, 'pending');
  assert.equal(followup.source, 'delivery');
  assert.equal(maintenance.dueMileage, 37100);
  assert.equal(maintenance.dueAt.toISOString().slice(0, 10), '2027-07-01');
  assert.deepEqual(maintenance.notifyBefore, [7]);
  assert.match(maintenance.note, /37100 km/);

  const diagnosisOnly = domain.buildDeliveryReminders({
    storeId: 's1', orderId: 'o2', deliveredAt, diagnosisOnly: true, intakeMileage: 30000
  });
  assert.deepEqual(diagnosisOnly.map((item) => item.type), ['followup']);

  // 没填交车里程时退回进店里程；两者都没有则仅按时间提醒。
  const byIntake = domain.buildDeliveryReminders({ storeId: 's1', orderId: 'o3', deliveredAt, intakeMileage: 15000 });
  assert.equal(byIntake.find((item) => item.type === 'maintenance').dueMileage, 20000);
  const noMileage = domain.buildDeliveryReminders({ storeId: 's1', orderId: 'o4', deliveredAt });
  assert.equal(noMileage.find((item) => item.type === 'maintenance').dueMileage, null);
});

test('月份跨月末不溢出（1 月 31 日 + 6 个月不跳到 8 月）', () => {
  const base = new Date(2027, 0, 31, 10, 0, 0);
  const next = domain.addMonths(base, 6);
  assert.equal(next.getMonth(), 6);
  assert.equal(next.getDate(), 31);
  const leap = domain.addMonths(new Date(2027, 0, 31), 1);
  assert.equal(leap.getMonth(), 1);
  assert.equal(leap.getDate(), 28);
});

test('提醒阶段：提前 30/15/7 天进入待跟进，过期为已过期，完成后不再催', () => {
  const dueAt = new Date(NOW.getTime() + 10 * domain.DAY_MS);
  const insurance = { type: 'insurance', status: 'pending', dueAt, notifyBefore: [30, 15, 7] };
  assert.equal(domain.reminderStage(insurance, NOW), 'due');
  assert.equal(domain.daysLeftOf(insurance, NOW), 10);

  const far = { ...insurance, dueAt: new Date(NOW.getTime() + 31 * domain.DAY_MS) };
  assert.equal(domain.reminderStage(far, NOW), 'upcoming');

  const overdue = { ...insurance, dueAt: new Date(NOW.getTime() - domain.DAY_MS) };
  assert.equal(domain.reminderStage(overdue, NOW), 'overdue');

  // 回访只提前 0 天：到期当天才算待跟进，前一天不算。
  const followupToday = { type: 'followup', status: 'pending', dueAt: NOW, notifyBefore: [0] };
  assert.equal(domain.reminderStage(followupToday, NOW), 'due');
  const followupTomorrow = { type: 'followup', status: 'pending', dueAt: new Date(NOW.getTime() + domain.DAY_MS), notifyBefore: [0] };
  assert.equal(domain.reminderStage(followupTomorrow, NOW), 'upcoming');

  assert.equal(domain.reminderStage({ ...insurance, status: 'done' }, NOW), 'done');
  assert.equal(domain.reminderStage({ ...insurance, status: 'ignored' }, NOW), 'ignored');
  const view = domain.reminderView({ id: 'r1', ...insurance, dueAt, createdAt: NOW }, NOW);
  assert.equal(view.stage, 'due');
  assert.equal(view.needsAction, true);
  assert.equal(view.typeLabel, '保险提醒');
  assert.equal(view.stageLabel, '待跟进');
});

// ── 服务：列表 / 新建 / 修改 / 完成 / 忽略 ────────────────────────────

test('列表：默认只看未处理，按紧迫度排序并给出计数，门店之间隔离', async () => {
  const { db, state } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '奔驰', model: 'C260L' }]
  });
  state.reminders.set('r_over', { id: 'r_over', storeId: 's1', vehicleId: 'v1', type: 'insurance', title: '保险到期', dueAt: new Date(NOW.getTime() - 2 * domain.DAY_MS), status: 'pending', notifyBefore: [30, 15, 7], createdAt: NOW });
  state.reminders.set('r_due', { id: 'r_due', storeId: 's1', vehicleId: 'v1', type: 'maintenance', title: '下次保养', dueAt: new Date(NOW.getTime() + 5 * domain.DAY_MS), dueMileage: 37100, status: 'pending', notifyBefore: [7], createdAt: NOW });
  state.reminders.set('r_far', { id: 'r_far', storeId: 's1', vehicleId: 'v1', type: 'inspection', title: '年检到期', dueAt: new Date(NOW.getTime() + 90 * domain.DAY_MS), status: 'pending', notifyBefore: [30, 15, 7], createdAt: NOW });
  state.reminders.set('r_done', { id: 'r_done', storeId: 's1', vehicleId: 'v1', type: 'followup', title: '交车回访', dueAt: NOW, status: 'done', createdAt: NOW });
  state.reminders.set('r_other', { id: 'r_other', storeId: 's2', vehicleId: 'v9', type: 'insurance', title: '别家保险', dueAt: NOW, status: 'pending', createdAt: NOW });

  const open = await reminders.listReminders(AUTH, {}, { db, now: NOW });
  assert.deepEqual(open.reminders.map((item) => item.id), ['r_over', 'r_due', 'r_far']);
  assert.equal(open.summary.total, 3);
  assert.equal(open.summary.overdue, 1);
  assert.equal(open.summary.due, 1);
  assert.equal(open.summary.upcoming, 1);
  assert.equal(open.summary.needsAction, 2);
  assert.equal(open.reminders[1].dueMileage, 37100);
  assert.equal(open.reminders[1].vehicle.brand, '奔驰');

  const all = await reminders.listReminders(AUTH, { filter: 'all' }, { db, now: NOW });
  assert.equal(all.summary.total, 4);
  assert.equal(all.reminders[all.reminders.length - 1].id, 'r_done');

  const doneOnly = await reminders.listReminders(AUTH, { filter: 'done' }, { db, now: NOW });
  assert.deepEqual(doneOnly.reminders.map((item) => item.id), ['r_done']);

  const byType = await reminders.listReminders(AUTH, { type: 'insurance' }, { db, now: NOW });
  assert.deepEqual(byType.reminders.map((item) => item.id), ['r_over']);

  await assert.rejects(() => reminders.listReminders(AUTH, { filter: 'weird' }, { db, now: NOW }), /filter 只能是/);
  await assert.rejects(() => reminders.listReminders(AUTH, { type: 'unknown' }, { db, now: NOW }), /提醒类型不正确/);
});

test('新建保险提醒：默认提前 30/15/7 天；同车同类型再次录入合并更新不重复', async () => {
  const { db, state } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '奔驰', model: 'C260L' }],
    orders: [{ id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345' }]
  });
  const first = await reminders.createReminder(AUTH, {
    type: 'insurance', vehicleId: 'v1', dueAt: '2027-03-01T00:00:00.000Z'
  }, { db, now: NOW });
  assert.equal(first.type, 'insurance');
  assert.equal(first.typeLabel, '保险提醒');
  assert.deepEqual(first.notifyBefore, [30, 15, 7]);
  assert.equal(first.status, 'pending');
  assert.equal(first.source, 'manual');
  assert.equal(first.stage, 'upcoming');
  assert.equal(first.plate, '浙A·12345');
  assert.match(first.title, /保险/);
  assert.equal(state.reminders.size, 1);

  // 同一台车改填新的保险到期日 → 更新原待办，不新增。
  const second = await reminders.createReminder(AUTH, {
    type: 'insurance', vehicleId: 'v1', dueAt: '2027-04-15T00:00:00.000Z', note: '车主说换人保'
  }, { db, now: NOW });
  assert.equal(second.id, first.id);
  assert.equal(state.reminders.size, 1);
  assert.equal(second.dueDate, '2027-04-15');
  assert.equal(second.note, '车主说换人保');

  // 年检是另一类，单独一条。
  const inspection = await reminders.createReminder(AUTH, {
    type: 'inspection', orderId: 'o1', dueAt: '2027-06-01T00:00:00.000Z'
  }, { db, now: NOW });
  assert.equal(inspection.vehicleId, 'v1');
  assert.notEqual(inspection.id, first.id);
  assert.equal(state.reminders.size, 2);
});

test('新建提醒校验：类型 / 时间 / 里程 / 车辆归属', async () => {
  const { db } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '奔驰', model: 'C260L' }],
    orders: [{ id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345' }]
  });
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'nope', dueAt: NOW }, { db }), /提醒类型不正确/);
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'insurance' }, { db }), /请填写到期时间或到期里程/);
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'insurance', dueAt: '不是日期' }, { db }), /到期时间不正确/);
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'insurance', dueMileage: -5 }, { db }), /到期里程不正确/);
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'insurance', vehicleId: 'v_missing', dueAt: NOW }, { db }), /车辆不存在/);
  await assert.rejects(() => reminders.createReminder(AUTH, { type: 'insurance', orderId: 'o_missing', dueAt: NOW }, { db }), /工单不存在/);
  // 跨门店车辆不可用。
  await assert.rejects(() => reminders.createReminder(OTHER, { type: 'insurance', vehicleId: 'v1', dueAt: NOW }, { db }), /车辆不存在/);

  // 只有车牌、还没建车辆档也能记一条。
  const byPlate = await reminders.createReminder(AUTH, { type: 'warranty', plate: '浙B88888', dueAt: '2027-09-01T00:00:00.000Z' }, { db, now: NOW });
  assert.equal(byPlate.plate, '浙B·88888');
  assert.equal(byPlate.vehicleId, '');
  assert.deepEqual(byPlate.notifyBefore, [15]);

  // 保养提醒可以只填到期里程（不看日期）。
  const byMileage = await reminders.createReminder(AUTH, { type: 'maintenance', vehicleId: 'v1', dueMileage: 45000 }, { db, now: NOW });
  assert.equal(byMileage.dueMileage, 45000);
  assert.equal(byMileage.dueAt, 0);
  assert.equal(byMileage.stage, 'upcoming');
});

test('修改提醒：改到期日、清空两侧校验、已处理不能再改、跨门店找不到', async () => {
  const { db } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '奔驰', model: 'C260L' }]
  });
  const created = await reminders.createReminder(AUTH, {
    type: 'maintenance', vehicleId: 'v1', dueAt: '2027-07-01T00:00:00.000Z', dueMileage: 37100
  }, { db, now: NOW });

  const moved = await reminders.updateReminder(AUTH, created.id, { dueMileage: 42000, dueAt: '2027-08-01T00:00:00.000Z' }, { db, now: NOW });
  assert.equal(moved.dueMileage, 42000);
  assert.equal(moved.dueDate, '2027-08-01');

  await assert.rejects(() => reminders.updateReminder(AUTH, created.id, { dueAt: '', dueMileage: null }, { db, now: NOW }), /请填写到期时间或到期里程/);
  await assert.rejects(() => reminders.updateReminder(OTHER, created.id, { dueMileage: 1 }, { db, now: NOW }), /提醒不存在/);

  await reminders.completeReminder(AUTH, created.id, { resultNote: '已到店保养' }, { db, now: NOW });
  await assert.rejects(() => reminders.updateReminder(AUTH, created.id, { dueMileage: 50000 }, { db, now: NOW }), /已处理的提醒不能再修改/);
});

test('完成与忽略：记录跟进人、反馈与时间；完成幂等；忽略后不能再完成', async () => {
  const { db } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '奔驰', model: 'C260L' }]
  });
  const followup = await reminders.createReminder(AUTH, {
    type: 'followup', vehicleId: 'v1', dueAt: '2027-01-04T00:00:00.000Z'
  }, { db, now: NOW });
  const done = await reminders.completeReminder(AUTH, followup.id, { resultNote: '车主说空调很凉，异味没了' }, { db, now: NOW });
  assert.equal(done.status, 'done');
  assert.equal(done.stage, 'done');
  assert.equal(done.needsAction, false);
  assert.equal(done.resultNote, '车主说空调很凉，异味没了');
  assert.equal(done.handledByName, '王师傅');
  assert.equal(done.handledAt, NOW.getTime());

  // 幂等：再点完成不改反馈和跟进人。
  const again = await reminders.completeReminder({ ...AUTH, actorName: '李师傅' }, followup.id, { resultNote: '改口' }, { db, now: new Date(NOW.getTime() + 60000) });
  assert.equal(again.resultNote, '车主说空调很凉，异味没了');
  assert.equal(again.handledByName, '王师傅');

  // 忽略后不能再完成。
  const insurance = await reminders.createReminder(AUTH, {
    type: 'insurance', vehicleId: 'v1', dueAt: '2027-02-01T00:00:00.000Z'
  }, { db, now: NOW });
  const ignored = await reminders.ignoreReminder(AUTH, insurance.id, { reason: '车主已在外地续保' }, { db, now: NOW });
  assert.equal(ignored.status, 'ignored');
  assert.equal(ignored.stage, 'ignored');
  assert.equal(ignored.resultNote, '车主已在外地续保');
  await assert.rejects(() => reminders.completeReminder(AUTH, insurance.id, {}, { db, now: NOW }), /提醒已忽略/);

  // 已完成的不能再忽略。
  await assert.rejects(() => reminders.ignoreReminder(AUTH, followup.id, {}, { db, now: NOW }), /已完成的提醒不能忽略/);
});

// ── 交车自动生成 ─────────────────────────────────────────────────────

test('交车自动落回访 + 保养：幂等不重复，诊断单只落回访，无 reminder 模型时静默跳过', async () => {
  const { db, state } = makeDb();
  const order = {
    id: 'o1', storeId: 's1', vehicleId: 'v1', plateNumber: '浙A12345', intakeMileage: 32000
  };
  const deliveredAt = new Date('2027-01-01T04:00:00.000Z');
  const first = await reminders.createDeliveryReminders(db, order, { deliveredAt, finalMileage: 32100 });
  assert.deepEqual(first.map((row) => row.type).sort(), ['followup', 'maintenance']);
  assert.equal(state.reminders.size, 2);

  // 重复调用（交车重试）不新增。
  const second = await reminders.createDeliveryReminders(db, order, { deliveredAt, finalMileage: 32100 });
  assert.equal(second.length, 0);
  assert.equal(state.reminders.size, 2);

  // 诊断单只落回访。
  const diagnosis = await reminders.createDeliveryReminders(db, { ...order, id: 'o2' }, { deliveredAt, diagnosisOnly: true });
  assert.deepEqual(diagnosis.map((row) => row.type), ['followup']);
  assert.equal(state.reminders.size, 3);

  // 假事务里没有 reminder 模型（旧测试替身）时安全跳过。
  const skipped = await reminders.createDeliveryReminders({}, order, { deliveredAt });
  assert.deepEqual(skipped, []);
});

test('提醒接收人：默认当前员工，可指定同店在职员工，跨店/停用拒绝，修改可换人', async () => {
  const { db } = makeDb({
    vehicles: [{ id: 'v1', storeId: 's1', plateNumber: '浙A12345', brand: '宝马', model: '3系' }],
    employees: [
      { id: 'e1', storeId: 's1', name: '王师傅', status: 'active' },
      { id: 'e2', storeId: 's1', name: '张三', status: 'active' },
      { id: 'e3', storeId: 's1', name: '已离职', status: 'disabled' },
      { id: 'e9', storeId: 's2', name: '别家', status: 'active' }
    ]
  });
  const own = await reminders.createReminder(AUTH, { type: 'insurance', vehicleId: 'v1', dueAt: '2027-03-01T00:00:00.000Z' }, { db, now: NOW });
  assert.equal(own.recipientEmployeeId, 'e1');
  assert.equal(own.recipientName, '王师傅');

  const assigned = await reminders.createReminder(AUTH, {
    type: 'inspection', vehicleId: 'v1', dueAt: '2027-04-01T00:00:00.000Z', recipientEmployeeId: 'e2'
  }, { db, now: NOW });
  assert.equal(assigned.recipientEmployeeId, 'e2');
  assert.equal(assigned.recipientName, '张三');

  await assert.rejects(() => reminders.createReminder(AUTH, {
    type: 'warranty', vehicleId: 'v1', dueAt: '2027-05-01T00:00:00.000Z', recipientEmployeeId: 'e3'
  }, { db, now: NOW }), (error) => error.status === 400 && /接收人/.test(error.message));
  await assert.rejects(() => reminders.createReminder(AUTH, {
    type: 'warranty', vehicleId: 'v1', dueAt: '2027-05-01T00:00:00.000Z', recipientEmployeeId: 'e9'
  }, { db, now: NOW }), (error) => error.status === 400 && /接收人/.test(error.message));

  const switched = await reminders.updateReminder(AUTH, assigned.id, { recipientEmployeeId: 'e1' }, { db, now: NOW });
  assert.equal(switched.recipientEmployeeId, 'e1');
  assert.equal(switched.recipientName, '王师傅');

  const schemaOk = zodParse(updateReminderSchema, { recipientEmployeeId: 'e2' });
  assert.equal(schemaOk.recipientEmployeeId, 'e2');
});

test('校验器：新建 / 修改 / 完成 / 忽略的入参在路由层就会被拦截', () => {
  const created = zodParse(createReminderSchema, { type: 'insurance', vehicleId: 'v1', dueAt: '2027-03-01T00:00:00.000Z', recipientEmployeeId: 'e2' });
  assert.equal(created.type, 'insurance');
  assert.equal(created.recipientEmployeeId, 'e2');
  assert.equal(createReminderSchema.safeParse({ type: 'bad' }).success, false);
  assert.equal(createReminderSchema.safeParse({ type: 'insurance', note: 'x'.repeat(domain.NOTE_MAX + 1) }).success, false);

  const patched = zodParse(updateReminderSchema, { dueMileage: '42000' });
  assert.equal(patched.dueMileage, '42000');
  assert.equal(updateReminderSchema.safeParse({ title: 'x'.repeat(domain.TITLE_MAX + 1) }).success, false);

  assert.equal(zodParse(completeReminderSchema, { resultNote: '回访完' }).resultNote, '回访完');
  assert.equal(completeReminderSchema.safeParse({ resultNote: 'x'.repeat(domain.RESULT_NOTE_MAX + 1) }).success, false);
  assert.equal(zodParse(ignoreReminderSchema, { reason: '已有安排' }).reason, '已有安排');
});

test('接线：路由、交车钩子、Prisma 模型与迁移都已就位', () => {
  const root = path.resolve(__dirname, '..');
  const merchant = fs.readFileSync(path.join(root, 'src/routes/merchant.js'), 'utf8');
  for (const line of [
    "router.get('/reminders'",
    "router.post('/reminders'",
    "router.patch('/reminders/:id'",
    "router.post('/reminders/:id/done'",
    "router.post('/reminders/:id/ignore'"
  ]) {
    assert.ok(merchant.includes(line), `缺少路由 ${line}`);
  }
  const delivery = fs.readFileSync(path.join(root, 'src/services/delivery-service.js'), 'utf8');
  assert.ok(delivery.includes('reminders.createDeliveryReminders(tx, order'));
  const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  assert.ok(/model Reminder \{/.test(schema));
  const migration = path.join(root, 'prisma/migrations/20270101120000_customer_reminders/migration.sql');
  assert.ok(fs.existsSync(migration));
  assert.ok(fs.readFileSync(migration, 'utf8').includes('CREATE TABLE `Reminder`'));

  // Reminder 不建 vehicle 外键（手录提醒可以只填车牌）；服务层不得对 reminder 查询写 include: { vehicle }，否则 Prisma 校验直接 500。
  const service = fs.readFileSync(path.join(root, 'src/services/reminder-service.js'), 'utf8');
  assert.equal(/include:\s*\{\s*vehicle/.test(service), false, 'reminder-service 不得 include vehicle');
  const reminderModel = schema.slice(schema.indexOf('model Reminder {'));
  assert.equal(/^\s*vehicle\s+Vehicle/m.test(reminderModel.split('\n}')[0]), false, 'Reminder 模型不应声明 vehicle 关系');
});
