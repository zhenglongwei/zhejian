-- 留证门槛放宽：同一工位连续施工的项目可共用一张完工照（只引用不复制）；
-- 纯工时项目免完工照由应用层判定，不需要新增字段。历史数据为空字符串，互不影响。
ALTER TABLE `RepairWork`
  ADD COLUMN `station` VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN `sharedFinishPhotoId` VARCHAR(80) NOT NULL DEFAULT '';
