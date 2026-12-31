-- 门店订阅付费：Store 加试用/付费截止时间；新增订阅订单表（微信支付 + 线下开通）。
ALTER TABLE `Store`
  ADD COLUMN `trialEndsAt` DATETIME(3) NULL,
  ADD COLUMN `paidThroughAt` DATETIME(3) NULL;

-- 存量门店从本次迁移执行起统一获得 7 天试用，避免上线即锁死已有门店。
UPDATE `Store`
  SET `trialEndsAt` = DATE_ADD(NOW(3), INTERVAL 7 DAY)
  WHERE `trialEndsAt` IS NULL;

CREATE TABLE `SubscriptionOrder` (
  `id` VARCHAR(191) NOT NULL,
  `outTradeNo` VARCHAR(40) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `plan` VARCHAR(20) NOT NULL,
  `amount` INTEGER NOT NULL,
  `days` INTEGER NOT NULL,
  `channel` VARCHAR(20) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `transactionId` VARCHAR(64) NOT NULL DEFAULT '',
  `operatorName` VARCHAR(40) NOT NULL DEFAULT '',
  `note` VARCHAR(200) NOT NULL DEFAULT '',
  `paidAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `SubscriptionOrder_outTradeNo_key`(`outTradeNo`),
  INDEX `SubscriptionOrder_storeId_createdAt_idx`(`storeId`, `createdAt`),
  INDEX `SubscriptionOrder_storeId_status_idx`(`storeId`, `status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `SubscriptionOrder`
  ADD CONSTRAINT `SubscriptionOrder_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
