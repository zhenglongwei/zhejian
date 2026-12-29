const crypto = require('node:crypto');
const prisma = require('../lib/prisma');
const { conflict } = require('../lib/http-error');

// 测试或无数据库模型环境下的内存兜底；生产 MySQL 走 ConsumedConfirmation 主键原子核销。
const memoryLedger = new Map();

function tokenDigest(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function cleanMemory(now = Date.now()) {
  for (const [id, expiresAt] of memoryLedger) {
    if (expiresAt <= now) memoryLedger.delete(id);
  }
}

async function consumeConfirmation(dbOrTx, token, kind, orderId = '') {
  const client = dbOrTx || prisma;
  if (!token) return '';
  const id = tokenDigest(token);
  if (!client || !client.consumedConfirmation || typeof client.consumedConfirmation.create !== 'function') {
    cleanMemory();
    if (memoryLedger.has(id)) {
      throw conflict('该确认已执行或正在执行，请勿重复操作', 'CONFIRMATION_REPLAYED');
    }
    memoryLedger.set(id, Date.now() + 10 * 60 * 1000);
    return id;
  }
  try {
    await client.consumedConfirmation.create({
      data: { id, orderId: String(orderId || ''), kind: String(kind || '').slice(0, 40) }
    });
  } catch (error) {
    if (error && error.code === 'P2002') {
      throw conflict('该确认已执行或正在执行，请勿重复操作', 'CONFIRMATION_REPLAYED');
    }
    throw error;
  }
  return id;
}

async function consumeConfirmationForOrder(dbOrTx, token, kind, orderId) {
  return consumeConfirmation(dbOrTx, token, kind, orderId);
}

async function releaseConfirmation(dbOrTx, id) {
  if (!id) return;
  memoryLedger.delete(id);
  const client = dbOrTx || prisma;
  if (client && client.consumedConfirmation && typeof client.consumedConfirmation.deleteMany === 'function') {
    await client.consumedConfirmation.deleteMany({ where: { id } }).catch(() => {});
  }
}

module.exports = { consumeConfirmation, consumeConfirmationForOrder, releaseConfirmation, tokenDigest };
