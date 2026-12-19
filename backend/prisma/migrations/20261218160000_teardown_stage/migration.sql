-- 拆检升格为正式环节：独立清单、独立报告；照片可绑定拆检清单项。
CREATE TABLE `TeardownItem` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `authorizationId` VARCHAR(191) NOT NULL DEFAULT '',
  `part` VARCHAR(60) NOT NULL,
  `reason` VARCHAR(300) NOT NULL,
  `inspectTarget` VARCHAR(300) NOT NULL,
  `source` VARCHAR(20) NOT NULL DEFAULT 'precheck',
  `sourceItemName` VARCHAR(100) NOT NULL DEFAULT '',
  `result` VARCHAR(20) NOT NULL DEFAULT '',
  `finding` VARCHAR(500) NOT NULL DEFAULT '',
  `photoId` VARCHAR(191) NOT NULL DEFAULT '',
  `sortOrder` INT NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  INDEX `TeardownItem_orderId_sortOrder_idx`(`orderId`, `sortOrder`),
  INDEX `TeardownItem_orderId_authorizationId_idx`(`orderId`, `authorizationId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `TeardownItem`
  ADD CONSTRAINT `TeardownItem_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE `TeardownReport` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `snapshot` JSON NOT NULL,
  `summary` JSON NULL,
  `publishedById` VARCHAR(191) NOT NULL DEFAULT '',
  `publishedByName` VARCHAR(80) NOT NULL DEFAULT '',
  `publishedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `TeardownReport_orderId_version_key`(`orderId`, `version`),
  INDEX `TeardownReport_orderId_publishedAt_idx`(`orderId`, `publishedAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `TeardownReport`
  ADD CONSTRAINT `TeardownReport_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `Photo` ADD COLUMN `teardownItemId` VARCHAR(191) NULL;
