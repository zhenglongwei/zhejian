-- O2 增项变更单：记录施工中发现的新问题、原因及施工影响。
ALTER TABLE `RepairQuote`
  ADD COLUMN `changeReason` VARCHAR(500) NOT NULL DEFAULT '';
