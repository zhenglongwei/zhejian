-- 图片跟着具体项目：检查项（inspection）或施工项（work）。
ALTER TABLE `CaseImage`
  ADD COLUMN `refType` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `refKey` VARCHAR(191) NOT NULL DEFAULT '';

CREATE INDEX `CaseImage_caseId_refType_refKey_idx` ON `CaseImage`(`caseId`, `refType`, `refKey`);
