/* 一次性：仅将已明确授权的专属测试店在 m0 预发标记为认证通过。 */
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const STORE_ID = 's_db4a7275-5b76-4868-97f1-1994e431ace0';
const STORE_NAME = '自动化测试专属店-2026-12-12';

(async () => {
  const store = await prisma.store.findFirst({
    where: { id: STORE_ID, name: STORE_NAME },
    include: { certification: true }
  });
  if (!store) throw new Error('测试店 ID 与名称不匹配，停止操作');
  const cert = await prisma.storeCertification.upsert({
    where: { storeId: store.id },
    update: { status: 'approved', rejectReason: null, reviewedAt: new Date() },
    create: { storeId: store.id, status: 'approved', rejectReason: null, reviewedAt: new Date() }
  });
  console.log(JSON.stringify({ store: store.id, name: store.name, certification: cert.status }));
})().finally(() => prisma.$disconnect()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
