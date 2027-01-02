-- 售后到期提醒：支持门店指定微信提醒接收人（同店员工），空串保持历史按门店全员发送的行为。
ALTER TABLE `Reminder`
  ADD COLUMN `recipientEmployeeId` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `recipientName` VARCHAR(40) NOT NULL DEFAULT '';

CREATE INDEX `Reminder_storeId_recipientEmployeeId_idx` ON `Reminder`(`storeId`, `recipientEmployeeId`);
