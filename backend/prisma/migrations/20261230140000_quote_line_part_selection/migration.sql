-- 报价行记录配件类型与选择依据：公开案例与门店页只展示真实记录，不推断门店偏好。
ALTER TABLE `QuoteLine`
  ADD COLUMN `partTier` VARCHAR(30) NOT NULL DEFAULT '',
  ADD COLUMN `partBasis` VARCHAR(30) NOT NULL DEFAULT '';
