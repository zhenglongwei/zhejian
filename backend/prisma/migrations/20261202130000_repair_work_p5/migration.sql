-- P5 派工施工：主修技师、班组、工位、预计工时、开工时间、扭矩与六类留证
ALTER TABLE `repair_works`
  ADD COLUMN `assignee` VARCHAR(191) NOT NULL DEFAULT '' AFTER `auth_note`,
  ADD COLUMN `assignee_group` VARCHAR(191) NOT NULL DEFAULT '' AFTER `assignee`,
  ADD COLUMN `stall` VARCHAR(191) NOT NULL DEFAULT '' AFTER `assignee_group`,
  ADD COLUMN `planned_hours` DOUBLE NOT NULL DEFAULT 0 AFTER `stall`,
  ADD COLUMN `started_at` DATETIME(3) NULL AFTER `planned_hours`,
  ADD COLUMN `torque_json` JSON NOT NULL DEFAULT (JSON_ARRAY()) AFTER `started_at`,
  ADD COLUMN `evidence_json` JSON NOT NULL DEFAULT ('{}') AFTER `torque_json`;
