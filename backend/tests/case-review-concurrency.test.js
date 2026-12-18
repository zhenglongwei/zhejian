const test = require('node:test');
const assert = require('node:assert/strict');

const prisma = require('../src/lib/prisma');
const service = require('../src/services/case-review-service');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('同一检测批次被并发处理时，未领取者立即失败且不能读取案例或调用模型', async () => {
  const original = {
    findUnique: prisma.caseReviewBatch.findUnique,
    updateMany: prisma.caseReviewBatch.updateMany,
    update: prisma.caseReviewBatch.update,
    findCase: prisma.publicCase.findFirst,
    transaction: prisma.$transaction
  };
  const gate = deferred();
  const claimEntered = deferred();
  const state = {
    batch: {
      id: 'rb-concurrent', caseId: 'c1', contentVersion: 1,
      scope: 'all', status: 'pending', completedAt: null, startedAt: null
    },
    claims: 0,
    caseReads: 0,
    transactions: 0
  };
  const auth = { storeId: 's1', employeeId: 'e1', actorName: '测试顾问' };

  try {
    prisma.caseReviewBatch.findUnique = async () => ({ ...state.batch });
    prisma.caseReviewBatch.updateMany = async ({ where, data }) => {
      assert.equal(where.id, 'rb-concurrent');
      assert.equal(where.completedAt, null);
      assert.equal(where.status, 'pending');
      if (state.batch.status !== 'pending' || state.batch.completedAt) return { count: 0 };

      state.claims += 1;
      Object.assign(state.batch, data);
      claimEntered.resolve();
      if (state.claims === 1) await gate.promise;
      return { count: 1 };
    };
    prisma.caseReviewBatch.update = async ({ data }) => {
      Object.assign(state.batch, data);
      return { ...state.batch };
    };
    prisma.publicCase.findFirst = async ({ where }) => {
      state.caseReads += 1;
      assert.equal(where.id, 'c1');
      assert.equal(where.storeId, 's1');
      // 让领取者在读取案例后因版本变化结束，不进入图片读取和模型调用。
      return {
        id: 'c1', storeId: 's1', orderId: 'o1',
        contentVersion: 2, images: []
      };
    };
    prisma.$transaction = async () => {
      state.transactions += 1;
      throw new Error('版本变化时不应写入检测完成事务');
    };

    const first = service.processBatch('rb-concurrent', auth);
    await claimEntered.promise;

    await assert.rejects(
      service.processBatch('rb-concurrent', auth),
      (error) => error.status === 409
        && error.code === 'CASE_REVIEW_IN_PROGRESS'
        && error.message.includes('其他进程')
    );

    gate.resolve();
    const winner = await first;
    assert.equal(winner.status, 'failed');
    assert.equal(winner.errorCode, 'CASE_VERSION_CHANGED');
    assert.equal(state.claims, 1, '只有一个执行者能原子领取');
    assert.equal(state.caseReads, 1, '未领取者不能继续读取案例');
    assert.equal(state.transactions, 0);
  } finally {
    gate.resolve();
    prisma.caseReviewBatch.findUnique = original.findUnique;
    prisma.caseReviewBatch.updateMany = original.updateMany;
    prisma.caseReviewBatch.update = original.update;
    prisma.publicCase.findFirst = original.findCase;
    prisma.$transaction = original.transaction;
  }
});

test('当前批次不可用时稳定错误码位于顶层，附加数据保留批次状态', async () => {
  const tx = {
    caseReviewBatch: {
      findFirst: async () => null
    }
  };
  await assert.rejects(
    service.assertCurrentBatchUsable(tx, {
      id: 'c1', contentVersion: 1, latestReviewBatchId: 'rb-missing', images: []
    }),
    (error) => error.status === 409
      && error.code === 'CASE_REVIEW_REQUIRED'
      && error.data.latestBatchStatus === 'missing'
  );
});
