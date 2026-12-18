-- 案例引用结构与门店公开资料；新增列均有安全默认值，不改变既有发布状态。
ALTER TABLE `Store`
  ADD COLUMN `city` VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN `openingHours` VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN `intro` VARCHAR(2000) NOT NULL DEFAULT '',
  ADD COLUMN `services` JSON NULL,
  ADD COLUMN `capabilities` JSON NULL,
  ADD COLUMN `certificates` JSON NULL,
  ADD COLUMN `publicProfile` BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE `PublicCase`
  ADD COLUMN `summary` VARCHAR(2000) NOT NULL DEFAULT '',
  ADD COLUMN `questionSlug` VARCHAR(80) NOT NULL DEFAULT '',
  ADD COLUMN `questionTitle` VARCHAR(160) NOT NULL DEFAULT '',
  ADD COLUMN `serviceName` VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN `mileageKm` INTEGER NULL;

CREATE INDEX `PublicCase_questionSlug_status_idx` ON `PublicCase`(`questionSlug`, `status`);
CREATE INDEX `PublicCase_serviceName_status_idx` ON `PublicCase`(`serviceName`, `status`);

ALTER TABLE `CaseImage`
  ADD COLUMN `caption` VARCHAR(2000) NOT NULL DEFAULT '',
  ADD COLUMN `sectionKey` VARCHAR(40) NOT NULL DEFAULT '';

CREATE TABLE `CaseReport` (
  `id` VARCHAR(191) NOT NULL,
  `caseId` VARCHAR(191) NULL,
  `storeId` VARCHAR(191) NULL,
  `reason` VARCHAR(80) NOT NULL,
  `detail` VARCHAR(2000) NOT NULL,
  `contact` VARCHAR(120) NOT NULL DEFAULT '',
  `path` VARCHAR(300) NOT NULL DEFAULT '',
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `handledAt` DATETIME(3) NULL,
  INDEX `CaseReport_status_createdAt_idx`(`status`, `createdAt`),
  INDEX `CaseReport_caseId_idx`(`caseId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PublicLead` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `caseId` VARCHAR(191) NULL,
  `action` VARCHAR(30) NOT NULL,
  `sourcePath` VARCHAR(300) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `PublicLead_storeId_createdAt_idx`(`storeId`, `createdAt`),
  INDEX `PublicLead_caseId_createdAt_idx`(`caseId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
