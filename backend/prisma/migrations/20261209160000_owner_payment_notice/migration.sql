-- 车主付款告知只用于提醒门店核账，不写入 paidCents/status/settledAt。
ALTER TABLE `Settlement`
  ADD COLUMN `ownerPaymentNotifiedAt` DATETIME(3) NULL,
  ADD COLUMN `ownerPaymentNote` VARCHAR(200) NOT NULL DEFAULT '';
