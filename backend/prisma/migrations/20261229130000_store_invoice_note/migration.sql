-- 门店开票口径：写进案例固定 FAQ「能不能开票」。
ALTER TABLE `Store`
  ADD COLUMN `invoiceNote` VARCHAR(160) NOT NULL DEFAULT '';
