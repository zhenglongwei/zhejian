#!/usr/bin/env node
// 每日售后提醒汇总定时任务：由服务器 crontab 每天调用一次（默认北京时间 09:00）。
// 直接复用后端服务与生产库连接，不依赖运营后台口令；输出一行 JSON 便于查看日志。
process.env.TZ = process.env.TZ || 'Asia/Shanghai';

const prisma = require('../src/lib/prisma');
const reminderDigest = require('../src/services/reminder-digest-service');

(async () => {
  const result = await reminderDigest.runDailyDigest();
  console.log(`[reminder-digest-cron] ${new Date().toISOString()} ${JSON.stringify(result)}`);
  if (!result.ok) process.exitCode = 1;
})().catch((error) => {
  console.error('[reminder-digest-cron] failed', error && error.stack ? error.stack : error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    await prisma.$disconnect();
  } catch (error) {
    // ignore disconnect error
  }
});
