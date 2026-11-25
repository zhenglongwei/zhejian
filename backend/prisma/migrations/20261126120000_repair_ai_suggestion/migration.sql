-- 维修主线 AI 建议表 + 返工说明字段（AI 采纳后写回）
ALTER TABLE `repair_reworks` ADD COLUMN `note` TEXT NOT NULL;

CREATE TABLE `repair_ai_suggestions` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `issue_id` VARCHAR(191) NULL,
    `quote_id` VARCHAR(191) NULL,
    `work_id` VARCHAR(191) NULL,
    `rework_id` VARCHAR(191) NULL,
    `stage` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `payload_json` JSON NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'suggested',
    `input_hash` VARCHAR(191) NOT NULL DEFAULT '',
    `model` VARCHAR(191) NOT NULL DEFAULT '',
    `model_version` VARCHAR(191) NOT NULL DEFAULT '',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `accepted_at` DATETIME(3) NULL,
    `accepted_by` VARCHAR(191) NOT NULL DEFAULT '',
    INDEX `repair_ai_suggestions_album_id_stage_created_at_idx`(`album_id`, `stage`, `created_at`),
    INDEX `repair_ai_suggestions_order_id_status_idx`(`order_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `repair_ai_suggestions` ADD CONSTRAINT `repair_ai_suggestions_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
