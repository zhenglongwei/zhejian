-- 案例自动生成段落的「已核对」留痕：只记录核对时间与核对人，不改正文、不影响内容版本。
-- 内容改动后由服务端清空，重新按自动生成段落处理。
ALTER TABLE `CaseSection`
  ADD COLUMN `reviewedAt` DATETIME(3) NULL,
  ADD COLUMN `reviewedByName` VARCHAR(80) NULL;
