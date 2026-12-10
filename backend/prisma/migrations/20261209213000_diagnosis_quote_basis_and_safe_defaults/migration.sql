-- 仅诊断结算明确绑定报价来源；历史结算行保持为空。
ALTER TABLE `Settlement`
  ADD COLUMN `diagnosisQuoteId` VARCHAR(191) NULL,
  ADD COLUMN `diagnosisQuoteLineId` VARCHAR(191) NULL;

-- 安全默认值与 Prisma schema 保持一致：新授权默认待确认，而不是已确认。
ALTER TABLE `DiagnosticAuthorization`
  ALTER COLUMN `status` SET DEFAULT 'pending',
  ALTER COLUMN `confirmChannel` SET DEFAULT 'pending';
