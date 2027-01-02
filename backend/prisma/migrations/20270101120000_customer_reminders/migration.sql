-- 售后提醒与客户回访：回访 / 保养 / 保险 / 年检 / 质保提醒表（门店级隔离）。
CREATE TABLE `Reminder` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `vehicleId` VARCHAR(191) NOT NULL DEFAULT '',
  `orderId` VARCHAR(191) NULL,
  `plateNumber` VARCHAR(40) NOT NULL DEFAULT '',
  `type` VARCHAR(20) NOT NULL,
  `title` VARCHAR(120) NOT NULL DEFAULT '',
  `dueAt` DATETIME(3) NULL,
  `dueMileage` INTEGER NULL,
  `notifyBefore` JSON NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `source` VARCHAR(20) NOT NULL DEFAULT 'manual',
  `note` TEXT NOT NULL,
  `resultNote` TEXT NOT NULL,
  `handledById` VARCHAR(191) NOT NULL DEFAULT '',
  `handledByName` VARCHAR(40) NOT NULL DEFAULT '',
  `handledAt` DATETIME(3) NULL,
  `notifiedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `Reminder_orderId_type_key`(`orderId`, `type`),
  INDEX `Reminder_storeId_status_dueAt_idx`(`storeId`, `status`, `dueAt`),
  INDEX `Reminder_storeId_vehicleId_idx`(`storeId`, `vehicleId`),
  INDEX `Reminder_storeId_type_idx`(`storeId`, `type`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `Reminder`
  ADD CONSTRAINT `Reminder_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
