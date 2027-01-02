-- 客户管理：车辆档案补充车主姓名与电话（扫行驶证/聊天识别带出；历史工单各自保留原车主信息）。
ALTER TABLE `Vehicle`
  ADD COLUMN `ownerName` VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN `ownerPhone` VARCHAR(30) NOT NULL DEFAULT '';
