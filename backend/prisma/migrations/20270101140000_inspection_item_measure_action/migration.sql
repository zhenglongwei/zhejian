-- 预检检查项增加实测值与建议动作（日本点检式录入）
ALTER TABLE `InspectionItem` ADD COLUMN `measure` VARCHAR(40) NOT NULL DEFAULT '' AFTER `handling`;
ALTER TABLE `InspectionItem` ADD COLUMN `action` VARCHAR(20) NOT NULL DEFAULT '' AFTER `measure`;
