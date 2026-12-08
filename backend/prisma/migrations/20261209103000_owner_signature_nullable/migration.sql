-- 历史交车记录没有签名；允许 NULL，与 Prisma 可空字段保持一致。
ALTER TABLE `DeliveryReport`
  MODIFY COLUMN `ownerSignatureUrl` TEXT NULL;
