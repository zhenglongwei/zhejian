-- 极简案例文案小程序：案例套餐、AI 可见度套餐、订单与案例生成计数。
CREATE TABLE `MvpSubscription` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `casePlan` VARCHAR(20) NOT NULL DEFAULT 'trial',
  `casePaidThrough` DATETIME(3) NULL,
  `visibilityPaidThrough` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `MvpSubscription_storeId_key`(`storeId`),
  INDEX `MvpSubscription_visibilityPaidThrough_idx`(`visibilityPaidThrough`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `MvpSubscription`
  ADD CONSTRAINT `MvpSubscription_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE `MvpOrder` (
  `id` VARCHAR(191) NOT NULL,
  `outTradeNo` VARCHAR(40) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `product` VARCHAR(20) NOT NULL,
  `plan` VARCHAR(20) NOT NULL,
  `amount` INTEGER NOT NULL,
  `days` INTEGER NOT NULL,
  `channel` VARCHAR(20) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `transactionId` VARCHAR(64) NOT NULL DEFAULT '',
  `paidAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `MvpOrder_outTradeNo_key`(`outTradeNo`),
  INDEX `MvpOrder_storeId_createdAt_idx`(`storeId`, `createdAt`),
  INDEX `MvpOrder_storeId_status_idx`(`storeId`, `status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `MvpOrder`
  ADD CONSTRAINT `MvpOrder_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE `MvpCaseGeneration` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `MvpCaseGeneration_storeId_createdAt_idx`(`storeId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `MvpCaseGeneration`
  ADD CONSTRAINT `MvpCaseGeneration_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
