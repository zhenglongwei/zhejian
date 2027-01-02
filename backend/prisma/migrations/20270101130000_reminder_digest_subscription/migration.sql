-- 每日售后提醒汇总订阅消息：员工级开关 + 可发条数（一次性订阅每授权一次 +1，发送一次 -1）。
ALTER TABLE `Employee`
  ADD COLUMN `reminderDigestEnabled` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `reminderDigestQuota` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `reminderDigestLastAt` DATETIME(3) NULL;
