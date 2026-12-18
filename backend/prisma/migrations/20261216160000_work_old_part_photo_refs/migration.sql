-- 旧件依据可引用本单已有检查照片；NULL/空数组表示未引用，历史数据不变。
ALTER TABLE `RepairWork`
  ADD COLUMN `oldPartPhotoIds` JSON NULL;
