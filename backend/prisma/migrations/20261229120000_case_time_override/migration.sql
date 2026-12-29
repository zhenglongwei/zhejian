-- 门店可修正案例展示的施工时间与耗时；为空时按工单时间戳计算。
ALTER TABLE `PublicCase`
  ADD COLUMN `serviceMonthOverride` VARCHAR(40) NULL,
  ADD COLUMN `durationOverride` VARCHAR(40) NULL;
