const prisma = require('../lib/prisma');
const { notFound, conflict } = require('../lib/http-error');
const { toCaseView } = require('../domain/view');
const { recordAudit } = require('./audit-service');

const caseInclude = { sections: { orderBy: { sortOrder: 'asc' } } };
const caseDetailInclude = {
  sections: { orderBy: { sortOrder: 'asc' } },
  order: { include: { photos: { orderBy: { sortOrder: 'asc' } } } }
};

async function listCases(storeId, filter) {
  const cases = await prisma.publicCase.findMany({
    where: {
      storeId,
      status: filter && filter !== 'all' ? filter : undefined
    },
    include: caseInclude,
    orderBy: { createdAt: 'desc' }
  });
  return cases.map(toCaseView);
}

async function getCase(id, storeId) {
  const item = await prisma.publicCase.findFirst({ where: { id, storeId }, include: caseDetailInclude });
  if (!item) throw notFound('案例不存在');
  return toCaseView(item);
}

async function publish(id, auth) {
  await prisma.$transaction(async (tx) => {
    const item = await tx.publicCase.findFirst({ where: { id, storeId: auth.storeId } });
    if (!item) throw notFound('案例不存在');
    if (item.status === 'published') return;
    const store = await tx.store.findUnique({
      where: { id: auth.storeId },
      select: { certification: { select: { status: true } } }
    });
    if (!store || !store.certification || store.certification.status !== 'approved') {
      throw conflict('门店资质认证通过后才能公开案例', {
        certificationRequired: true,
        certificationStatus: store && store.certification ? store.certification.status : 'none'
      });
    }
    if (!item.privacyPassed) {
      throw conflict('案例尚未通过真实脱敏与内容机审，不能公开', {
        reasons: item.privacyBlockReasons || []
      });
    }

    await tx.publicCase.update({
      where: { id },
      data: { status: 'published', publishedAt: new Date(), privacyBlockReasons: [] }
    });
    await recordAudit(tx, {
      auth,
      orderId: item.orderId,
      action: 'case.published',
      text: '案例已通过脱敏与机审，确认公开'
    });
  });
  return getCase(id, auth.storeId);
}

module.exports = { listCases, getCase, publish };
