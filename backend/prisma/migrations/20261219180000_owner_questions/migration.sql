-- 车主问答留痕：车主问、AI 答或转交店员答复，全部沉淀为证据；facts 记录回答所依据的本单结构化事实。
CREATE TABLE `OwnerQuestion` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `question` TEXT NOT NULL,
    `answer` TEXT NOT NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'answered',
    `handoff` BOOLEAN NOT NULL DEFAULT false,
    `handoffReason` VARCHAR(200) NOT NULL DEFAULT '',
    `factsHash` VARCHAR(64) NOT NULL DEFAULT '',
    `facts` JSON NULL,
    `model` VARCHAR(80) NOT NULL DEFAULT '',
    `askedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `answeredAt` DATETIME(3) NULL,
    `answeredByName` VARCHAR(80) NOT NULL DEFAULT '',

    INDEX `OwnerQuestion_orderId_askedAt_idx`(`orderId`, `askedAt`),
    INDEX `OwnerQuestion_storeId_status_idx`(`storeId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `OwnerQuestion`
  ADD CONSTRAINT `OwnerQuestion_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
