-- 维修主线领域模型：维修单 / 问题 / 报价版本 / 报价行 / 施工 / 返工 / 事件 / 报告
CREATE TABLE `repair_orders` (
    `id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `store_id` VARCHAR(191) NOT NULL DEFAULT '',
    `status` VARCHAR(191) NOT NULL DEFAULT 'open',
    `mileage_km` INTEGER NULL,
    `advisor_name` VARCHAR(191) NOT NULL DEFAULT '',
    `eta_text` VARCHAR(191) NOT NULL DEFAULT '',
    `initial_state_json` JSON NOT NULL,
    `opened_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `delivered_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    UNIQUE INDEX `repair_orders_album_id_key`(`album_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_issues` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `summary` TEXT NOT NULL,
    `source` VARCHAR(191) NOT NULL DEFAULT 'detection',
    `owner_request` TEXT NOT NULL,
    `diagnosis` TEXT NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'open',
    `evidence_json` JSON NOT NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    INDEX `repair_issues_order_id_sort_order_idx`(`order_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_quotes` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL DEFAULT 'formal',
    `status` VARCHAR(191) NOT NULL DEFAULT 'draft',
    `confirm_copy` TEXT NOT NULL,
    `scope_text` TEXT NOT NULL,
    `boundary_text` TEXT NOT NULL,
    `discovery` TEXT NOT NULL,
    `impact` TEXT NOT NULL,
    `issued_at` DATETIME(3) NULL,
    `confirmed_at` DATETIME(3) NULL,
    `confirmed_by` VARCHAR(191) NOT NULL DEFAULT '',
    `channel_note` VARCHAR(191) NOT NULL DEFAULT '',
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    UNIQUE INDEX `repair_quotes_order_id_code_key`(`order_id`, `code`),
    INDEX `repair_quotes_order_id_sort_order_idx`(`order_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_quote_lines` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `quote_id` VARCHAR(191) NOT NULL,
    `issue_id` VARCHAR(191) NULL,
    `name` VARCHAR(191) NOT NULL,
    `note` TEXT NOT NULL,
    `amount` INTEGER NOT NULL DEFAULT 0,
    `creates_work` BOOLEAN NOT NULL DEFAULT true,
    `decision` VARCHAR(191) NOT NULL DEFAULT 'pending',
    `decision_note` VARCHAR(191) NOT NULL DEFAULT '',
    `decided_at` DATETIME(3) NULL,
    `decided_by` VARCHAR(191) NOT NULL DEFAULT '',
    `work_id` VARCHAR(191) NOT NULL DEFAULT '',
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    INDEX `repair_quote_lines_order_id_quote_id_sort_order_idx`(`order_id`, `quote_id`, `sort_order`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_works` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `issue_id` VARCHAR(191) NULL,
    `quote_line_id` VARCHAR(191) NOT NULL DEFAULT '',
    `name` VARCHAR(191) NOT NULL,
    `amount` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(191) NOT NULL DEFAULT 'pending',
    `evidence_note` TEXT NOT NULL,
    `auth_note` VARCHAR(191) NOT NULL DEFAULT '',
    `acceptance` VARCHAR(191) NOT NULL DEFAULT '',
    `acceptance_note` TEXT NOT NULL,
    `images_json` JSON NOT NULL,
    `completed_at` DATETIME(3) NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    INDEX `repair_works_order_id_status_idx`(`order_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_reworks` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `work_id` VARCHAR(191) NOT NULL DEFAULT '',
    `issue_id` VARCHAR(191) NULL,
    `item_names` JSON NOT NULL,
    `reason` TEXT NOT NULL,
    `amount` INTEGER NOT NULL DEFAULT 0,
    `status` VARCHAR(191) NOT NULL DEFAULT 'open',
    `done_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `repair_reworks_order_id_status_idx`(`order_id`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_events` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `issue_id` VARCHAR(191) NULL,
    `kind` VARCHAR(191) NOT NULL DEFAULT '',
    `title` VARCHAR(191) NOT NULL,
    `text` TEXT NOT NULL,
    `note` TEXT NOT NULL,
    `actor_role` VARCHAR(191) NOT NULL DEFAULT '',
    `actor_name` VARCHAR(191) NOT NULL DEFAULT '',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `repair_events_order_id_created_at_idx`(`order_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `repair_reports` (
    `id` VARCHAR(191) NOT NULL,
    `order_id` VARCHAR(191) NOT NULL,
    `album_id` VARCHAR(191) NOT NULL,
    `report_no` VARCHAR(191) NOT NULL DEFAULT '',
    `status` VARCHAR(191) NOT NULL DEFAULT 'draft',
    `snapshot_json` JSON NULL,
    `warranty_period` VARCHAR(191) NOT NULL DEFAULT '',
    `warranty_notes` TEXT NOT NULL,
    `conclusion` TEXT NOT NULL,
    `generated_at` DATETIME(3) NULL,
    `delivered_at` DATETIME(3) NULL,
    `confirmed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    UNIQUE INDEX `repair_reports_order_id_key`(`order_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `repair_orders` ADD CONSTRAINT `repair_orders_album_id_fkey` FOREIGN KEY (`album_id`) REFERENCES `albums`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_issues` ADD CONSTRAINT `repair_issues_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_quotes` ADD CONSTRAINT `repair_quotes_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_quote_lines` ADD CONSTRAINT `repair_quote_lines_quote_id_fkey` FOREIGN KEY (`quote_id`) REFERENCES `repair_quotes`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_quote_lines` ADD CONSTRAINT `repair_quote_lines_issue_id_fkey` FOREIGN KEY (`issue_id`) REFERENCES `repair_issues`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `repair_works` ADD CONSTRAINT `repair_works_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_works` ADD CONSTRAINT `repair_works_issue_id_fkey` FOREIGN KEY (`issue_id`) REFERENCES `repair_issues`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `repair_reworks` ADD CONSTRAINT `repair_reworks_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_reworks` ADD CONSTRAINT `repair_reworks_issue_id_fkey` FOREIGN KEY (`issue_id`) REFERENCES `repair_issues`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `repair_events` ADD CONSTRAINT `repair_events_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `repair_events` ADD CONSTRAINT `repair_events_issue_id_fkey` FOREIGN KEY (`issue_id`) REFERENCES `repair_issues`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `repair_reports` ADD CONSTRAINT `repair_reports_order_id_fkey` FOREIGN KEY (`order_id`) REFERENCES `repair_orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
