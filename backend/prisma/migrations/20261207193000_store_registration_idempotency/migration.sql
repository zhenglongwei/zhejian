-- CreateTable
CREATE TABLE `StoreRegistration` (
    `id` VARCHAR(191) NOT NULL,
    `idempotencyKey` CHAR(64) NOT NULL,
    `openid` VARCHAR(64) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `StoreRegistration_idempotencyKey_key`(`idempotencyKey`),
    UNIQUE INDEX `StoreRegistration_storeId_key`(`storeId`),
    INDEX `StoreRegistration_openid_createdAt_idx`(`openid`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StoreRegistration` ADD CONSTRAINT `StoreRegistration_storeId_fkey` FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
