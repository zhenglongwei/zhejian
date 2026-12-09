-- O0 车主接车确认：每次确认保存独立资料快照，不覆盖历史。
CREATE TABLE `OwnerIntakeConfirmation` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `revision` INTEGER NOT NULL DEFAULT 1,
  `snapshot` JSON NOT NULL,
  `snapshotHash` CHAR(64) NOT NULL,
  `confirmedByName` VARCHAR(80) NOT NULL DEFAULT '车主本人（专属链接）',
  `channel` VARCHAR(30) NOT NULL DEFAULT 'owner_link',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `OwnerIntakeConfirmation_orderId_revision_key`(`orderId`, `revision`),
  INDEX `OwnerIntakeConfirmation_orderId_createdAt_idx`(`orderId`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `OwnerIntakeConfirmation`
  ADD CONSTRAINT `OwnerIntakeConfirmation_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
