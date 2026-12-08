-- 预约、统一预检、深度诊断/拆检授权、补充报价、施工质检与简版结算。
ALTER TABLE `RepairOrder`
  ADD COLUMN `precheckCompletedAt` DATETIME(3) NULL,
  ADD COLUMN `fuelLevel` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `belongings` VARCHAR(500) NOT NULL DEFAULT '',
  ADD COLUMN `assignedToId` VARCHAR(191) NULL,
  ADD COLUMN `startedAt` DATETIME(3) NULL,
  ADD COLUMN `repairCompletedAt` DATETIME(3) NULL,
  ADD COLUMN `qualityStatus` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `qualityNote` TEXT NULL,
  ADD COLUMN `qualityCheckedAt` DATETIME(3) NULL,
  ADD COLUMN `reworkReason` TEXT NULL,
  ADD COLUMN `reworkCount` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `cancelledAt` DATETIME(3) NULL,
  ADD COLUMN `cancelReason` TEXT NULL,
  ADD COLUMN `endType` VARCHAR(191) NOT NULL DEFAULT '',
  ADD CONSTRAINT `RepairOrder_assignedToId_fkey`
    FOREIGN KEY (`assignedToId`) REFERENCES `Employee`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX `RepairOrder_assignedToId_idx` ON `RepairOrder`(`assignedToId`);

ALTER TABLE `RepairQuote`
  ADD COLUMN `kind` VARCHAR(191) NOT NULL DEFAULT 'main',
  ADD COLUMN `rejectionReason` TEXT NULL,
  ADD COLUMN `rejectedAt` DATETIME(3) NULL,
  ADD COLUMN `diagnosticAuthorizationId` VARCHAR(191) NULL;

CREATE INDEX `RepairQuote_diagnosticAuthorizationId_idx`
  ON `RepairQuote`(`diagnosticAuthorizationId`);

ALTER TABLE `InspectionItem`
  ADD COLUMN `groupName` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `disposition` VARCHAR(191) NOT NULL DEFAULT '';

ALTER TABLE `QuoteLine` MODIFY `feeTerms` VARCHAR(120) NULL;

CREATE TABLE `Appointment` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NULL,
  `plateNumber` VARCHAR(191) NOT NULL,
  `ownerName` VARCHAR(191) NOT NULL DEFAULT '',
  `ownerPhone` VARCHAR(191) NOT NULL DEFAULT '',
  `scheduledAt` DATETIME(3) NOT NULL,
  `request` TEXT NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'booked',
  `cancelledReason` TEXT NULL,
  `arrivedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `Appointment_orderId_key`(`orderId`),
  INDEX `Appointment_storeId_scheduledAt_status_idx`(`storeId`, `scheduledAt`, `status`),
  PRIMARY KEY (`id`),
  CONSTRAINT `Appointment_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `Appointment_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `DiagnosticAuthorization` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `kind` VARCHAR(191) NOT NULL DEFAULT 'deep_diagnosis',
  `amountCents` INTEGER NOT NULL,
  `feeTerms` VARCHAR(120) NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'confirmed',
  `confirmedAt` DATETIME(3) NULL,
  `confirmedByName` VARCHAR(191) NOT NULL DEFAULT '车主本人',
  `confirmChannel` VARCHAR(191) NOT NULL DEFAULT 'face',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `DiagnosticAuthorization_orderId_createdAt_idx`(`orderId`, `createdAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `DiagnosticAuthorization_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `Settlement` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `diagnosticAuthorizationId` VARCHAR(191) NULL,
  `kind` VARCHAR(191) NOT NULL DEFAULT 'repair',
  `quoteTotalCents` INTEGER NOT NULL DEFAULT 0,
  `inspectionDiscountCents` INTEGER NOT NULL DEFAULT 0,
  `otherDiscountCents` INTEGER NOT NULL DEFAULT 0,
  `discountReason` TEXT NULL,
  `dueCents` INTEGER NOT NULL DEFAULT 0,
  `paidCents` INTEGER NOT NULL DEFAULT 0,
  `paymentMethod` VARCHAR(191) NOT NULL DEFAULT '',
  `differenceReason` TEXT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'pending',
  `settledAt` DATETIME(3) NULL,
  `receivedByName` VARCHAR(191) NOT NULL DEFAULT '',
  `note` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `Settlement_orderId_key`(`orderId`),
  UNIQUE INDEX `Settlement_diagnosticAuthorizationId_key`(`diagnosticAuthorizationId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `Settlement_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `Settlement_diagnosticAuthorizationId_fkey` FOREIGN KEY (`diagnosticAuthorizationId`) REFERENCES `DiagnosticAuthorization`(`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `RepairQuote`
  ADD CONSTRAINT `RepairQuote_diagnosticAuthorizationId_fkey`
  FOREIGN KEY (`diagnosticAuthorizationId`) REFERENCES `DiagnosticAuthorization`(`id`)
  ON DELETE SET NULL ON UPDATE CASCADE;




