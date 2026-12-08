-- 车主逐项报价授权；历史已确认报价的空 decision 由业务层按 agree 兼容。
ALTER TABLE `QuoteLine`
  ADD COLUMN `decision` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `decisionNote` VARCHAR(200) NOT NULL DEFAULT '',
  ADD COLUMN `decidedAt` DATETIME(3) NULL,
  ADD COLUMN `decidedBy` VARCHAR(80) NOT NULL DEFAULT '';

-- 车主通过专属链接完成的交车签字；与店员当面代录分开留存。
ALTER TABLE `DeliveryReport`
  ADD COLUMN `ownerSignatureUrl` TEXT NULL,
  ADD COLUMN `ownerSignedAt` DATETIME(3) NULL,
  ADD COLUMN `ownerSignName` VARCHAR(40) NOT NULL DEFAULT '';
