-- 报价单加工费/维修委托书与配件属性（维修主线 v3 · P3）
ALTER TABLE `repair_quotes`
  ADD COLUMN `processing_fee` INT NOT NULL DEFAULT 0,
  ADD COLUMN `entrust_confirmed` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `entrust_confirmed_at` DATETIME(3) NULL;

ALTER TABLE `repair_quote_lines`
  ADD COLUMN `part_type` VARCHAR(32) NOT NULL DEFAULT '';
