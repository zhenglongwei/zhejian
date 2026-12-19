-- 店员与 AI 助手的对话记录：按工单和节点分别保存，下次打开直接加载。
CREATE TABLE `AssistantMessage` (
    `id` VARCHAR(40) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `node` VARCHAR(20) NOT NULL,
    `role` VARCHAR(12) NOT NULL,
    `text` TEXT NOT NULL,
    `photos` JSON NULL,
    `payload` JSON NULL,
    `applied` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AssistantMessage_orderId_node_createdAt_idx`(`orderId`, `node`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AssistantMessage`
  ADD CONSTRAINT `AssistantMessage_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
