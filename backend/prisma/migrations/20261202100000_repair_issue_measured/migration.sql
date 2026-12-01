-- 拆检项实测值（维修主线 v3 · P2）
ALTER TABLE `repair_issues`
  ADD COLUMN `measured_json` JSON NOT NULL DEFAULT ('[]');
