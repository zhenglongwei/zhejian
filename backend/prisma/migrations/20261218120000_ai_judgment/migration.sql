-- AI 判断留痕：每条判断带依据、把握程度和风险类别，店员可确认或否决。
-- 同一输入指纹被否决后不再重试，避免 AI 反复给出同一个已被否掉的答案。
CREATE TABLE `AiJudgment` (
  `id` VARCHAR(191) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `stage` VARCHAR(30) NOT NULL,
  `kind` VARCHAR(60) NOT NULL,
  `targetKey` VARCHAR(120) NOT NULL DEFAULT '',
  `inputHash` VARCHAR(64) NOT NULL,
  `payload` JSON NOT NULL,
  `reason` TEXT NOT NULL,
  `confidence` VARCHAR(10) NOT NULL DEFAULT 'medium',
  `risk` VARCHAR(10) NOT NULL DEFAULT '',
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `decidedById` VARCHAR(191) NOT NULL DEFAULT '',
  `decidedByName` VARCHAR(80) NOT NULL DEFAULT '',
  `decidedAt` DATETIME(3) NULL,
  `decisionNote` VARCHAR(300) NOT NULL DEFAULT '',
  `model` VARCHAR(120) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `AiJudgment_orderId_stage_kind_targetKey_inputHash_key`(`orderId`, `stage`, `kind`, `targetKey`, `inputHash`),
  INDEX `AiJudgment_orderId_stage_status_idx`(`orderId`, `stage`, `status`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiJudgment`
  ADD CONSTRAINT `AiJudgment_orderId_fkey`
  FOREIGN KEY (`orderId`) REFERENCES `RepairOrder`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
