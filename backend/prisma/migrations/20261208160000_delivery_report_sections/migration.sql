-- 交车报告四段正文与 AI 逐段采用标记；历史记录保持 NULL，不回溯生成。
ALTER TABLE `DeliveryReport`
  ADD COLUMN `completedItems` TEXT NULL,
  ADD COLUMN `reworkQuality` TEXT NULL,
  ADD COLUMN `unprocessed` TEXT NULL,
  ADD COLUMN `settlementNote` TEXT NULL,
  ADD COLUMN `aiSectionsUsed` JSON NULL;
