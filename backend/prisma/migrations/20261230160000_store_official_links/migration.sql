-- 门店官方主页链接（官网/公众号/头条/地图等），输出到 AutoRepair.sameAs。
ALTER TABLE `Store`
  ADD COLUMN `officialLinks` JSON NULL;
