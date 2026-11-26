-- 报价行增加业务类型标签，用于按保养/维修/钣喷等分组（一张工单可多类型并存）
ALTER TABLE `repair_quote_lines`
  ADD COLUMN `business_type` VARCHAR(32) NOT NULL DEFAULT '';
