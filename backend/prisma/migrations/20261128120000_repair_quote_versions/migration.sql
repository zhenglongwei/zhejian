-- 一个主项目一条报价版本链；报价行支持检测发现来源、行类型与拆检费免收标记。
ALTER TABLE `repair_quotes`
  ADD COLUMN `version_no` INT NOT NULL DEFAULT 1,
  ADD COLUMN `stage` VARCHAR(32) NOT NULL DEFAULT 'prequote',
  ADD COLUMN `base_version_id` VARCHAR(191) NOT NULL DEFAULT '';

ALTER TABLE `repair_quote_lines`
  ADD COLUMN `source_issue_id` VARCHAR(191) NOT NULL DEFAULT '',
  ADD COLUMN `line_type` VARCHAR(32) NOT NULL DEFAULT 'repair',
  ADD COLUMN `is_dismantle_fee` BOOLEAN NOT NULL DEFAULT false;

UPDATE `repair_quotes`
SET `version_no` = CAST(SUBSTRING(`code`, 2) AS UNSIGNED)
WHERE `code` REGEXP '^[VS][0-9]+$';

UPDATE `repair_quotes`
SET `stage` = 'addon'
WHERE `kind` = 'addon';

UPDATE `repair_quote_lines`
SET `source_issue_id` = `issue_id`
WHERE `issue_id` IS NOT NULL;

UPDATE `repair_quote_lines`
SET `line_type` = 'part'
WHERE `plan` = '换配件';

UPDATE `repair_quote_lines`
SET `line_type` = 'labor'
WHERE `plan` = '修复';

UPDATE `repair_quote_lines`
SET `line_type` = 'fee'
WHERE `creates_work` = false;

UPDATE `repair_quote_lines`
SET `line_type` = 'fee', `is_dismantle_fee` = true
WHERE `name` LIKE '%拆检费%';

CREATE INDEX `repair_quote_lines_source_issue_id_idx` ON `repair_quote_lines` (`source_issue_id`);
CREATE INDEX `repair_quotes_base_version_id_idx` ON `repair_quotes` (`base_version_id`);
