-- 门店常用配件：报价里用过的品牌 + 型号，门店级共享，最近用过的排最前。
CREATE TABLE `StorePart` (
    `id` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(120) NOT NULL DEFAULT '',
    `partBrand` VARCHAR(80) NOT NULL,
    `partModel` VARCHAR(120) NOT NULL,
    `createdById` VARCHAR(191) NOT NULL DEFAULT '',
    `createdByName` VARCHAR(80) NOT NULL DEFAULT '',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `StorePart_storeId_partBrand_partModel_key`(`storeId`, `partBrand`, `partModel`),
    INDEX `StorePart_storeId_lastUsedAt_idx`(`storeId`, `lastUsedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `StorePart`
  ADD CONSTRAINT `StorePart_storeId_fkey`
  FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
