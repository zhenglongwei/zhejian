-- 对齐既有门店字段的 Prisma 默认值；仅修改默认值，不重写历史行。
ALTER TABLE `Store`
  MODIFY COLUMN `contactName` VARCHAR(191) NOT NULL DEFAULT '';

ALTER TABLE `StoreCertification`
  MODIFY COLUMN `status` VARCHAR(191) NOT NULL DEFAULT 'none';
