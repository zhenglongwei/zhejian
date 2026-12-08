-- 多店微信身份：同一 openid 可属于不同门店，同店仍只能绑定一个员工。
DROP INDEX `Employee_wechatOpenId_key` ON `Employee`;
CREATE UNIQUE INDEX `Employee_storeId_wechatOpenId_key` ON `Employee`(`storeId`, `wechatOpenId`);
CREATE INDEX `Employee_wechatOpenId_idx` ON `Employee`(`wechatOpenId`);

ALTER TABLE `Store`
  ADD COLUMN `contactName` VARCHAR(80) NOT NULL DEFAULT '' AFTER `phone`;

CREATE TABLE `StoreCertification` (
    `id` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'none',
    `licenseKey` VARCHAR(500) NULL,
    `idFrontKey` VARCHAR(500) NULL,
    `idBackKey` VARCHAR(500) NULL,
    `licenseName` VARCHAR(200) NULL,
    `legalPerson` VARCHAR(80) NULL,
    `creditCode` VARCHAR(32) NULL,
    `idName` VARCHAR(80) NULL,
    `ocrConfidence` DOUBLE NULL,
    `rejectReason` VARCHAR(500) NULL,
    `submittedAt` DATETIME(3) NULL,
    `reviewedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `StoreCertification_storeId_key`(`storeId`),
    UNIQUE INDEX `StoreCertification_creditCode_key`(`creditCode`),
    INDEX `StoreCertification_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `StoreCertification`
  ADD CONSTRAINT `StoreCertification_storeId_fkey`
  FOREIGN KEY (`storeId`) REFERENCES `Store`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
