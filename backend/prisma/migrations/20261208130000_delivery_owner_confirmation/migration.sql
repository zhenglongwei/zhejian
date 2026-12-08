-- 交车时由店员如实记录车主现场核对结果；不是车主本人电子签名。
ALTER TABLE `DeliveryReport`
  ADD COLUMN `ownerConfirmed` BOOLEAN NOT NULL DEFAULT false;
