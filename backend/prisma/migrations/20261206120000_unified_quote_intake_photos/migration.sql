-- 报价行区分检测费与普通维修项目；新报价的照片依据改为选填。
ALTER TABLE `QuoteLine`
  ADD COLUMN `kind` VARCHAR(191) NOT NULL DEFAULT 'repair' AFTER `evidencePhotoId`,
  ADD COLUMN `feeTerms` VARCHAR(80) NULL AFTER `evidenceNote`,
  MODIFY `evidenceNote` TEXT NULL;

CREATE INDEX `QuoteLine_quoteId_kind_idx` ON `QuoteLine`(`quoteId`, `kind`);
