-- 施工处理依据：仅记录店员主动选择的事实，历史记录保持空值。
ALTER TABLE `RepairWork`
  ADD COLUMN `actionBasis` VARCHAR(30) NOT NULL DEFAULT '',
  ADD COLUMN `actionBasisNote` VARCHAR(300) NOT NULL DEFAULT '';
