-- 阶段草稿：按工单 + 节点保存服务端草稿与撤回历史，换设备或重新打开都能接着做。
CREATE TABLE `AgentDraft` (
    `id` VARCHAR(40) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NOT NULL,
    `node` VARCHAR(20) NOT NULL,
    `payload` JSON NULL,
    `updatedById` VARCHAR(80) NOT NULL DEFAULT '',
    `updatedByName` VARCHAR(80) NOT NULL DEFAULT '',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AgentDraft_orderId_node_key`(`orderId`, `node`),
    INDEX `AgentDraft_storeId_node_idx`(`storeId`, `node`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AgentDraft`
  ADD CONSTRAINT `AgentDraft_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
