-- 门店级诊断/拆检费自定义约定：同门店同一条约定唯一，最近用过的排最前。
CREATE TABLE `StoreFeeTerm` (
    `id` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `term` VARCHAR(80) NOT NULL,
    `createdById` VARCHAR(191) NOT NULL DEFAULT '',
    `createdByName` VARCHAR(80) NOT NULL DEFAULT '',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `StoreFeeTerm_storeId_term_key`(`storeId`, `term`),
    INDEX `StoreFeeTerm_storeId_lastUsedAt_idx`(`storeId`, `lastUsedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `StoreFeeTerm`
  ADD CONSTRAINT `StoreFeeTerm_storeId_fkey`
  FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
