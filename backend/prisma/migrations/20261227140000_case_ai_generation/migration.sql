-- 案例正文改为 AI 生成：记录生成进度、保底标记、模板版本，并把 FAQ 改为结构化存储。
ALTER TABLE `PublicCase`
  ADD COLUMN `aiStatus` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `aiStep` VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN `aiError` TEXT NULL,
  ADD COLUMN `aiStartedAt` DATETIME(3) NULL,
  ADD COLUMN `aiGeneratedAt` DATETIME(3) NULL,
  ADD COLUMN `aiFallback` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `templateVersion` INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN `faq` JSON NULL;

-- 图片含暂时无法自动打码的敏感信息时置位，发布/复制前必须打码或删除。
ALTER TABLE `CaseImage` ADD COLUMN `needsMask` BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX `CaseImage_caseId_needsMask_idx` ON `CaseImage`(`caseId`, `needsMask`);
