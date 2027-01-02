-- AI 可见度监测：门店监测问题、单轮采样与逐条回答结果。
CREATE TABLE `AiVisibilityQuestion` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `text` VARCHAR(120) NOT NULL,
  `category` VARCHAR(20) NOT NULL DEFAULT 'service',
  `isCore` BOOLEAN NOT NULL DEFAULT false,
  `sortOrder` INTEGER NOT NULL DEFAULT 0,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `version` INTEGER NOT NULL DEFAULT 1,
  `confirmedAt` DATETIME(3) NULL,
  `confirmedById` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  INDEX `AiVisibilityQuestion_storeId_status_sortOrder_idx`(`storeId`, `status`, `sortOrder`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiVisibilityQuestion`
  ADD CONSTRAINT `AiVisibilityQuestion_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE `AiVisibilityRun` (
  `id` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `questionVersion` INTEGER NOT NULL DEFAULT 1,
  `status` VARCHAR(20) NOT NULL DEFAULT 'running',
  `trigger` VARCHAR(20) NOT NULL DEFAULT 'initial',
  `platformCount` INTEGER NOT NULL DEFAULT 0,
  `questionCount` INTEGER NOT NULL DEFAULT 0,
  `totalCalls` INTEGER NOT NULL DEFAULT 0,
  `completedCalls` INTEGER NOT NULL DEFAULT 0,
  `answeredCount` INTEGER NOT NULL DEFAULT 0,
  `mentionCount` INTEGER NOT NULL DEFAULT 0,
  `coreAnsweredCount` INTEGER NOT NULL DEFAULT 0,
  `coreMentionCount` INTEGER NOT NULL DEFAULT 0,
  `citedCount` INTEGER NOT NULL DEFAULT 0,
  `mentionRate` INTEGER NOT NULL DEFAULT 0,
  `coreMentionRate` INTEGER NOT NULL DEFAULT 0,
  `error` TEXT NULL,
  `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `finishedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `AiVisibilityRun_storeId_createdAt_idx`(`storeId`, `createdAt`),
  INDEX `AiVisibilityRun_storeId_status_finishedAt_idx`(`storeId`, `status`, `finishedAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiVisibilityRun`
  ADD CONSTRAINT `AiVisibilityRun_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE `AiVisibilityAnswer` (
  `id` VARCHAR(191) NOT NULL,
  `runId` VARCHAR(191) NOT NULL,
  `storeId` VARCHAR(191) NOT NULL,
  `questionId` VARCHAR(191) NOT NULL,
  `platform` VARCHAR(30) NOT NULL,
  `platformName` VARCHAR(40) NOT NULL DEFAULT '',
  `model` VARCHAR(80) NOT NULL DEFAULT '',
  `mentioned` BOOLEAN NOT NULL DEFAULT false,
  `rank` INTEGER NULL,
  `cited` BOOLEAN NOT NULL DEFAULT false,
  `answerText` TEXT NOT NULL,
  `excerpt` VARCHAR(600) NOT NULL DEFAULT '',
  `error` VARCHAR(300) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `AiVisibilityAnswer_runId_idx`(`runId`),
  INDEX `AiVisibilityAnswer_storeId_questionId_idx`(`storeId`, `questionId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiVisibilityAnswer`
  ADD CONSTRAINT `AiVisibilityAnswer_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `AiVisibilityRun`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `AiVisibilityAnswer`
  ADD CONSTRAINT `AiVisibilityAnswer_questionId_fkey` FOREIGN KEY (`questionId`) REFERENCES `AiVisibilityQuestion`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
