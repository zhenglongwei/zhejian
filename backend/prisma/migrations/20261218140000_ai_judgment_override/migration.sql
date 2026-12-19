-- 店员改判留痕：AI 的判断保留在 payload，店员自己的处置记在 override。
ALTER TABLE `AiJudgment` ADD COLUMN `override` JSON NULL;
