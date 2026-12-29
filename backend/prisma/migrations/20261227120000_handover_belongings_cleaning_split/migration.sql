-- 交车交接拆分：cleaned 表示工具无遗留、随车物品已核对（必填）；cleaningDone 表示车内外已清洁（选填）。
ALTER TABLE `DeliveryReport`
  ADD COLUMN `cleaningDone` BOOLEAN NOT NULL DEFAULT FALSE;
