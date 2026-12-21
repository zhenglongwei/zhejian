-- 门店对车主「请门店补检」的处理：记录安排补检的人、时间与说明。
-- 补检进度不落库，按预检页真实补录的结论实时计算，避免手工标记完成。
ALTER TABLE `RepairOrder`
  ADD COLUMN `uncheckedFollowUp` JSON NULL;
