-- 案例结构化事实：检测清单（全部/异常）与报价明细，正文文本只写结论。
ALTER TABLE `PublicCase` ADD COLUMN `caseFacts` JSON NULL;
