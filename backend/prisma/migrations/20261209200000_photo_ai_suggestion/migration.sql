-- 预检照片 AI 识别结果缓存：只保存文字建议，不保存图片。
CREATE TABLE `PhotoAiSuggestion` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `photoKeyHash` VARCHAR(64) NOT NULL,
  `bodyPart` VARCHAR(120) NOT NULL DEFAULT '',
  `note` TEXT NOT NULL,
  `caption` TEXT NOT NULL,
  `unclear` BOOLEAN NOT NULL DEFAULT false,
  `message` TEXT NOT NULL,
  `model` VARCHAR(120) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `PhotoAiSuggestion_orderId_photoKeyHash_key`(`orderId`, `photoKeyHash`),
  INDEX `PhotoAiSuggestion_orderId_idx`(`orderId`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `PhotoAiSuggestion`
  ADD CONSTRAINT `PhotoAiSuggestion_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
