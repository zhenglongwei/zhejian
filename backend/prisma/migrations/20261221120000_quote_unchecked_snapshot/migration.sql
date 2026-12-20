-- 报价发出时固化「本次未检查项目」清单，并留存车主对该清单的回执。
ALTER TABLE `RepairQuote`
  ADD COLUMN `uncheckedSnapshot` JSON NULL,
  ADD COLUMN `uncheckedAck` JSON NULL;
