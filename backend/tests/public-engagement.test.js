'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicEngagementService } = require('../src/services/public-engagement-service');

function fakeDb() {
  const db = {
    reports: [],
    leads: []
  };
  db.caseReport = { create: async ({ data }) => { db.reports.push(data); return data; } };
  db.publicLead = { create: async ({ data }) => { db.leads.push(data); return data; } };
  return db;
}

test('举报校验原因和说明，成功保存且不公开联系方式', async () => {
  const db = fakeDb();
  const service = createPublicEngagementService(db, null);
  await assert.rejects(service.createReport({ reason: 'privacy', detail: '短' }), (error) => error.status === 400);
  const result = await service.createReport({
    caseId: 'c1', storeId: 's1', reason: 'privacy', detail: '图片中仍有车牌', contact: '13800000000', path: '/cases/c1'
  }, { ip: '127.0.0.1' });
  assert.equal(result.accepted, true);
  assert.equal(db.reports.length, 1);
  assert.equal(db.reports[0].caseId, 'c1');
  assert.equal(db.reports[0].status, 'pending');
});

test('联系动作只接受白名单类型，并校验来源案例属于该门店', async () => {
  const db = fakeDb();
  const calls = [];
  const cases = {
    async findVisiblePublicCase(id, query) {
      calls.push({ id, query });
      return query.storeId === 's1' ? { id } : null;
    },
    async findVisiblePublicCases({ storeId }) { return storeId === 's1' ? [{}] : []; }
  };
  const service = createPublicEngagementService(db, cases);
  await assert.rejects(service.trackLead({ action: 'script', storeId: 's1' }), (error) => error.status === 400);
  await assert.rejects(service.trackLead({ action: 'phone', storeId: 's2', caseId: 'c1' }), (error) => error.status === 404);
  await service.trackLead({ action: 'phone', storeId: 's1', caseId: 'c1', path: '/cases/c1' }, { ip: '127.0.0.2' });
  assert.equal(db.leads.length, 1);
  assert.deepEqual(calls.at(-1), { id: 'c1', query: { storeId: 's1' } });
  assert.equal(db.leads[0].action, 'phone');
});

test('案例详情页联系动作累加点击次数，门店页动作不归属案例', async () => {
  const db = fakeDb();
  const clickUpdates = [];
  db.publicCase = { updateMany: async (args) => { clickUpdates.push(args); return { count: 1 }; } };
  const cases = {
    async findVisiblePublicCase(id, query) { return query.storeId === 's1' ? { id } : null; },
    async findVisiblePublicCases() { return [{ id: 'c1' }]; }
  };
  const service = createPublicEngagementService(db, cases);
  await service.trackLead({ action: 'map', storeId: 's1', caseId: 'c1', path: '/cases/c1' }, { ip: '127.0.0.3' });
  assert.deepEqual(clickUpdates[0], {
    where: { id: 'c1', storeId: 's1', status: 'published' },
    data: { clickCount: { increment: 1 } }
  });
  await service.trackLead({ action: 'phone', storeId: 's1', path: '/stores/s1' }, { ip: '127.0.0.4' });
  assert.equal(clickUpdates.length, 1, '没有具体案例时不累加点击');
});
