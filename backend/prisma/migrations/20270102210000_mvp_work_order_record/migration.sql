-- 极简案例小程序：工单记录用于客户管理，保存首屏录入/识别出的结构化维修内容（症状、检测、施工、报价、结果、质保）。
ALTER TABLE `RepairOrder`
  ADD COLUMN `mvpRecord` JSON NULL;
