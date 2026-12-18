/**
 * 仅用于一次性隔离库：验证全部迁移可从空库执行，以及案例迁移的备份/回滚 SQL。
 * 不连接或修改 DATABASE_URL 指向的现有业务库，除非调用方显式提供 TEST_MIGRATION_DATABASE_URL。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const root = process.env.MIGRATION_BACKEND_DIR || path.resolve(__dirname, '../../backend');
const envText = fs.readFileSync(path.join(root, '.env'), 'utf8');
const env = { ...process.env };
for (const line of envText.split(/\r?\n/)) {
  const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (match && env[match[1]] == null) env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
}

function databaseUrl() {
  if (process.env.TEST_MIGRATION_DATABASE_URL) return process.env.TEST_MIGRATION_DATABASE_URL;
  const base = new URL(env.DATABASE_URL);
  const name = `zhejian_migration_check_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  base.pathname = `/${name}`;
  return { url: base.toString(), name };
}

const target = databaseUrl();
const url = typeof target === 'string' ? target : target.url;
const dbName = typeof target === 'string' ? new URL(target).pathname.slice(1) : target.name;
const base = new URL(url);
const mysql = process.env.MYSQL_BIN || 'mysql';
const common = [`--host=${base.hostname}`, `--port=${base.port || 3306}`, `--user=${decodeURIComponent(base.username)}`, `--password=${decodeURIComponent(base.password)}`, '--default-character-set=utf8mb4'];

function sql(input, database = '') {
  const args = [...common, '--execute', input];
  if (database) args.push(database);
  const result = spawnSync(mysql, args, { encoding: 'utf8', env, timeout: 60000 });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `mysql exit ${result.status}`).trim());
  return result.stdout;
}

function prisma(args) {
  const result = spawnSync(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), ...args], {
    cwd: root,
    env: { ...env, DATABASE_URL: url },
    encoding: 'utf8',
    timeout: 180000
  });
  if (result.status !== 0) throw new Error((result.stdout + result.stderr).slice(-6000));
  return result.stdout;
}

const report = { database: dbName, startedAt: new Date().toISOString(), checks: [] };
try {
  sql(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  report.checks.push('create isolated database');
  const deploy = prisma(['migrate', 'deploy']);
  report.checks.push('all migrations deploy from empty database');
  const tables = sql('SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = DATABASE();', dbName);
  const count = Number((tables.match(/\d+/) || [])[0]);
  if (!(count > 20)) throw new Error(`unexpected table count ${count}`);
  report.tableCount = count;

  const caseTable = sql("SELECT COUNT(*) AS count FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='PublicCase' AND column_name='contentVersion';", dbName);
  if (!/1\s*$/.test(caseTable.trim())) throw new Error('case contentVersion missing');
  report.checks.push('case migration columns present');

  // 回滚演练只针对本次案例迁移；先删外键/表，再删新增列和索引。
  sql('ALTER TABLE `CaseImage` DROP FOREIGN KEY `CaseImage_caseId_fkey`;', dbName);
  sql('ALTER TABLE `CaseReviewBatch` DROP FOREIGN KEY `CaseReviewBatch_caseId_fkey`;', dbName);
  sql('DROP TABLE `CaseImage`;', dbName);
  sql('DROP TABLE `CaseReviewBatch`;', dbName);
  sql('ALTER TABLE `CaseSection` DROP COLUMN `contentVersion`, DROP COLUMN `source`, DROP COLUMN `editedById`, DROP COLUMN `editedByName`, DROP COLUMN `updatedAt`;', dbName);
  const columns = [
    'contentVersion', 'summaryVersion', 'contentEdited', 'reviewStatus', 'latestReviewBatchId',
    'reviewedAt', 'mainQuoteCents', 'supplementCents', 'agreedItemCount', 'amountSummary',
    'priceNote', 'lastEditedAt', 'lastEditedById', 'lastEditedByName', 'publishConfirmedAt',
    'publishConfirmedById', 'publishConfirmedByName', 'confirmedContentVersion',
    'publishedContentVersion', 'publishedById', 'publishedByName', 'offlineAt',
    'withdrawnById', 'withdrawnByName', 'withdrawnContentVersion'
  ];
  sql(`ALTER TABLE \`PublicCase\` ${columns.map((column) => `DROP COLUMN \`${column}\``).join(', ')};`, dbName);
  sql('DROP INDEX `PublicCase_storeId_reviewStatus_idx` ON `PublicCase`;', dbName);
  report.checks.push('manual rollback of case migration objects');

  // 仅删除该迁移记录后重放，验证回滚后的重新升级。
  sql("DELETE FROM `_prisma_migrations` WHERE migration_name='20261212120000_case_versions_review_images';", dbName);
  prisma(['migrate', 'deploy']);
  report.checks.push('reapply case migration after rollback');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = error.message;
  process.exitCode = 1;
} finally {
  try {
    sql(`DROP DATABASE IF EXISTS \`${dbName}\`;`);
    report.cleanup = 'dropped';
  } catch (error) {
    report.cleanup = `failed: ${error.message}`;
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  const outDir = process.env.MIGRATION_REPORT_DIR || path.resolve(__dirname, '../../test-reports/20261212-main-flow/evidence');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'migration-isolated.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
