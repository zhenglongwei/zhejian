-- 案例内容版本、公开确认、下架与检测生命周期。
-- 旧草稿统一保持 unreviewed；privacyPassed 仅为历史字段，不能替代最新检测批次。
ALTER TABLE `PublicCase`
  ADD COLUMN `contentVersion` INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN `summaryVersion` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `contentEdited` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `reviewStatus` VARCHAR(20) NOT NULL DEFAULT 'unreviewed',
  ADD COLUMN `latestReviewBatchId` VARCHAR(191) NULL,
  ADD COLUMN `reviewedAt` DATETIME(3) NULL,
  ADD COLUMN `mainQuoteCents` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `supplementCents` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `agreedItemCount` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `amountSummary` JSON NULL,
  ADD COLUMN `priceNote` TEXT NULL,
  ADD COLUMN `lastEditedAt` DATETIME(3) NULL,
  ADD COLUMN `lastEditedById` VARCHAR(191) NULL,
  ADD COLUMN `lastEditedByName` VARCHAR(80) NULL,
  ADD COLUMN `publishConfirmedAt` DATETIME(3) NULL,
  ADD COLUMN `publishConfirmedById` VARCHAR(191) NULL,
  ADD COLUMN `publishConfirmedByName` VARCHAR(80) NULL,
  ADD COLUMN `confirmedContentVersion` INTEGER NULL,
  ADD COLUMN `publishedContentVersion` INTEGER NULL,
  ADD COLUMN `publishedById` VARCHAR(191) NULL,
  ADD COLUMN `publishedByName` VARCHAR(80) NULL,
  ADD COLUMN `offlineAt` DATETIME(3) NULL,
  ADD COLUMN `withdrawnById` VARCHAR(191) NULL,
  ADD COLUMN `withdrawnByName` VARCHAR(80) NULL,
  ADD COLUMN `withdrawnContentVersion` INTEGER NULL;

CREATE INDEX `PublicCase_storeId_reviewStatus_idx` ON `PublicCase`(`storeId`, `reviewStatus`);

ALTER TABLE `CaseSection`
  ADD COLUMN `contentVersion` INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN `source` VARCHAR(20) NOT NULL DEFAULT 'generated',
  ADD COLUMN `editedById` VARCHAR(191) NULL,
  ADD COLUMN `editedByName` VARCHAR(80) NULL,
  ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

CREATE TABLE `CaseImage` (
  `id` VARCHAR(191) NOT NULL,
  `caseId` VARCHAR(191) NOT NULL,
  `sourcePhotoId` VARCHAR(191) NOT NULL,
  `publicKey` TEXT NULL,
  `publicUrl` TEXT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'selected',
  `excluded` BOOLEAN NOT NULL DEFAULT false,
  `sortOrder` INTEGER NOT NULL DEFAULT 0,
  `maskRegions` JSON NULL,
  `reviewStatus` VARCHAR(20) NOT NULL DEFAULT 'unreviewed',
  `latestReviewBatchId` VARCHAR(191) NULL,
  `contentVersion` INTEGER NOT NULL DEFAULT 1,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `CaseImage_caseId_sourcePhotoId_key`(`caseId`, `sourcePhotoId`),
  INDEX `CaseImage_caseId_excluded_sortOrder_idx`(`caseId`, `excluded`, `sortOrder`),
  INDEX `CaseImage_sourcePhotoId_idx`(`sourcePhotoId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `CaseReviewBatch` (
  `id` VARCHAR(191) NOT NULL,
  `caseId` VARCHAR(191) NOT NULL,
  `contentVersion` INTEGER NOT NULL,
  `scope` VARCHAR(20) NOT NULL DEFAULT 'all',
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `trigger` VARCHAR(40) NOT NULL DEFAULT 'content_change',
  `ruleVersion` VARCHAR(80) NOT NULL DEFAULT '',
  `modelVersion` VARCHAR(120) NOT NULL DEFAULT '',
  `provider` VARCHAR(80) NOT NULL DEFAULT '',
  `results` JSON NULL,
  `errorCode` VARCHAR(80) NULL,
  `errorMessage` TEXT NULL,
  `startedAt` DATETIME(3) NULL,
  `completedAt` DATETIME(3) NULL,
  `createdById` VARCHAR(191) NULL,
  `createdByName` VARCHAR(80) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `CaseReviewBatch_caseId_createdAt_idx`(`caseId`, `createdAt`),
  INDEX `CaseReviewBatch_caseId_contentVersion_status_idx`(`caseId`, `contentVersion`, `status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `CaseImage`
  ADD CONSTRAINT `CaseImage_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `PublicCase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `CaseReviewBatch`
  ADD CONSTRAINT `CaseReviewBatch_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `PublicCase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- 历史已发布记录保持已发布；旧草稿仍为 unreviewed，不能借迁移获得发布资格。
UPDATE `PublicCase`
SET `publishedContentVersion` = `contentVersion`
WHERE `status` = 'published' AND `publishedContentVersion` IS NULL;

-- 所有历史草稿均需重新保存汇总并检测；历史 privacyPassed 不能替代新批次。
UPDATE `PublicCase`
SET `privacyPassed` = false
WHERE `status` = 'draft';

