const crypto = require('crypto');
const prisma = require('../lib/prisma');

const RECENT_TERM_LIMIT = 5;

async function listRecentTerms(storeId) {
  const items = await prisma.storeFeeTerm.findMany({
    where: { storeId },
    orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
    take: RECENT_TERM_LIMIT
  });
  return { terms: items.map((item) => item.term) };
}

// 新增即置为最近：同一条约定只保留一条记录，重复使用时只刷新最近使用时间。
async function rememberTerm(payload, auth) {
  const term = String(payload.term || '').trim();
  const latest = await prisma.storeFeeTerm.findFirst({
    where: { storeId: auth.storeId },
    orderBy: { lastUsedAt: 'desc' },
    select: { lastUsedAt: true }
  });
  // 同一毫秒内连续写入时也保证后用的那条排最前。
  const latestAt = latest && latest.lastUsedAt ? new Date(latest.lastUsedAt).getTime() : 0;
  const lastUsedAt = new Date(Math.max(Date.now(), latestAt + 1));
  await prisma.storeFeeTerm.upsert({
    where: { storeId_term: { storeId: auth.storeId, term } },
    update: { lastUsedAt },
    create: {
      id: `ft_${crypto.randomUUID()}`,
      storeId: auth.storeId,
      term,
      createdById: auth.employeeId || '',
      createdByName: auth.actorName || '',
      lastUsedAt
    }
  });
  return listRecentTerms(auth.storeId);
}

module.exports = { RECENT_TERM_LIMIT, listRecentTerms, rememberTerm };
