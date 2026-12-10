-- 车主预检报告：仅新增理由、快照与授权告知字段，不改变 now/suggest/observe 历史值。
ALTER TABLE `InspectionItem`
  ADD COLUMN `bodyPart` VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN `ownerAdvice` VARCHAR(300) NULL,
  ADD COLUMN `ownerAdviceStatus` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `ownerAdviceSource` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `ownerAdviceHash` CHAR(64) NOT NULL DEFAULT '',
  ADD COLUMN `ownerAdviceConfirmedAt` DATETIME(3) NULL;

-- 旧检查项的部位优先从已绑定照片回填；没有部位的保持空串，由店员补全。
UPDATE `InspectionItem` i
JOIN (
  SELECT p.`inspectionItemId`, MIN(p.`bodyPart`) AS `bodyPart`
  FROM `Photo` p
  WHERE p.`inspectionItemId` IS NOT NULL AND p.`bodyPart` <> ''
  GROUP BY p.`inspectionItemId`
) p ON p.`inspectionItemId` = i.`id`
SET i.`bodyPart` = p.`bodyPart`
WHERE i.`bodyPart` = '';

CREATE TABLE `PrecheckReport` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `version` INTEGER NOT NULL DEFAULT 1,
  `status` VARCHAR(20) NOT NULL DEFAULT 'published',
  `snapshot` JSON NOT NULL,
  `summary` JSON NULL,
  `publishedById` VARCHAR(191) NOT NULL DEFAULT '',
  `publishedByName` VARCHAR(80) NOT NULL DEFAULT '',
  `publishedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `PrecheckReport_orderId_version_key`(`orderId`, `version`),
  INDEX `PrecheckReport_orderId_publishedAt_idx`(`orderId`, `publishedAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `PrecheckReport_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `RepairQuote`
  ADD COLUMN `precheckReportId` VARCHAR(191) NULL;

CREATE INDEX `RepairQuote_precheckReportId_idx` ON `RepairQuote`(`precheckReportId`);

ALTER TABLE `RepairQuote`
  ADD CONSTRAINT `RepairQuote_precheckReportId_fkey`
  FOREIGN KEY (`precheckReportId`) REFERENCES `PrecheckReport`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `DiagnosticAuthorization`
  ADD COLUMN `scopeReason` VARCHAR(500) NOT NULL DEFAULT '',
  ADD COLUMN `risks` VARCHAR(500) NOT NULL DEFAULT '',
  ADD COLUMN `createdById` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `createdByName` VARCHAR(80) NOT NULL DEFAULT '';
