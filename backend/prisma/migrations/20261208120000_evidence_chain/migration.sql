-- 报价配件身份、按项目施工证据、质检核验与交车车况留证。
ALTER TABLE `QuoteLine`
  ADD COLUMN `supplyType` VARCHAR(20) NOT NULL DEFAULT 'service',
  ADD COLUMN `partBrand` VARCHAR(80) NOT NULL DEFAULT '',
  ADD COLUMN `partModel` VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN `partSource` VARCHAR(30) NOT NULL DEFAULT '',
  ADD COLUMN `warranty` VARCHAR(120) NOT NULL DEFAULT '';

ALTER TABLE `Photo`
  ADD COLUMN `workId` VARCHAR(191) NULL,
  ADD COLUMN `evidenceKind` VARCHAR(30) NOT NULL DEFAULT '';

ALTER TABLE `RepairOrder`
  ADD COLUMN `qualityChecks` JSON NULL;

ALTER TABLE `DeliveryReport`
  ADD COLUMN `finalMileage` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `fuelLevel` VARCHAR(30) NOT NULL DEFAULT '',
  ADD COLUMN `pendingConfirmed` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `warrantyConfirmed` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `warrantyNote` VARCHAR(500) NOT NULL DEFAULT '',
  ADD COLUMN `recordedByName` VARCHAR(80) NOT NULL DEFAULT '';

CREATE TABLE `RepairWork` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `quoteLineId` VARCHAR(191) NOT NULL,
  `name` VARCHAR(191) NOT NULL,
  `qty` INTEGER NOT NULL DEFAULT 1,
  `partInfo` JSON NULL,
  `note` TEXT NULL,
  `oldPartsStatus` VARCHAR(30) NOT NULL DEFAULT '',
  `oldPartsNote` VARCHAR(300) NOT NULL DEFAULT '',
  `completedAt` DATETIME(3) NULL,
  `completedById` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `RepairWork_quoteLineId_key`(`quoteLineId`),
  INDEX `RepairWork_orderId_completedAt_idx`(`orderId`, `completedAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `RepairWork_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `RepairWork_quoteLineId_fkey` FOREIGN KEY (`quoteLineId`) REFERENCES `QuoteLine`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `RepairWork_completedById_fkey` FOREIGN KEY (`completedById`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX `Photo_workId_evidenceKind_idx` ON `Photo`(`workId`, `evidenceKind`);

ALTER TABLE `Photo`
  ADD CONSTRAINT `Photo_workId_fkey` FOREIGN KEY (`workId`) REFERENCES `RepairWork`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
