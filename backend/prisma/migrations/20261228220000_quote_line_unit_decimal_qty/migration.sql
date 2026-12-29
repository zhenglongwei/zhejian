-- 报价行数量支持小数（如机油 4.5 升）并新增选填单位；建设施工记录数量同步改为小数；0 元免费/赠送行沿用原金额列。
ALTER TABLE `QuoteLine` MODIFY `qty` DOUBLE NOT NULL,
  ADD COLUMN `unit` VARCHAR(20) NOT NULL DEFAULT '' AFTER `qty`;
ALTER TABLE `RepairWork` MODIFY `qty` DOUBLE NOT NULL DEFAULT 1;