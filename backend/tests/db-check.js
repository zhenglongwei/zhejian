const originalDatabaseUrl = process.env.DATABASE_URL || '';
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

function safeTarget(databaseUrl) {
  if (!databaseUrl) return null;
  const target = new URL(databaseUrl);
  return {
    host: target.hostname,
    port: target.port,
    database: target.pathname.replace(/^\//, '')
  };
}

function json(value) {
  return JSON.stringify(value, (key, entry) => typeof entry === 'bigint' ? Number(entry) : entry);
}

(async () => {
  console.log(json({ processTarget: safeTarget(originalDatabaseUrl), fileTarget: safeTarget(process.env.DATABASE_URL) }));
  const tables = await prisma.$queryRawUnsafe('SHOW TABLES');
  const tableNames = tables.map((row) => Object.values(row)[0]);
  console.log('tables:', json({
    count: tableNames.length,
    relevant: tableNames.filter((name) => /^(Store|Employee|Vehicle|RepairOrder|InspectionItem|Photo|RepairQuote|QuoteLine|DeliveryReport|PublicCase|CaseSection|AuditTrail|store|stores)$/i.test(name))
  }));
  const migrations = await prisma.$queryRawUnsafe('SELECT migration_name, finished_at, applied_steps_count FROM _prisma_migrations ORDER BY started_at');
  console.log('migrations:', json(migrations));
  const settings = await prisma.$queryRawUnsafe('SELECT @@lower_case_table_names AS lower_case_table_names');
  console.log('table-name setting:', json(settings));

  const counts = {
    stores: await prisma.store.count(),
    employees: await prisma.employee.count(),
    vehicles: await prisma.vehicle.count(),
    orders: await prisma.repairOrder.count(),
    quotes: await prisma.repairQuote.count(),
    photos: await prisma.photo.count(),
    cases: await prisma.publicCase.count(),
    audits: await prisma.auditTrail.count()
  };
  console.log(JSON.stringify({
    authMode: process.env.AUTH_MODE || 'mock',
    jwtConfigured: (process.env.JWT_SECRET || '').length >= 32,
    counts
  }, null, 2));
})()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
