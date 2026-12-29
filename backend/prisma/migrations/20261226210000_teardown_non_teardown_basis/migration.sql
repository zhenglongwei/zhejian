-- 拆检非拆检评估依据、报价拆检范围快照与一次性确认令牌核销。
ALTER TABLE `TeardownItem`
  ADD COLUMN `partKey` VARCHAR(60) NOT NULL DEFAULT '',
  ADD COLUMN `side` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `nonTeardownBasis` JSON NULL,
  ADD COLUMN `basisConfirmedHash` CHAR(64) NOT NULL DEFAULT '';

ALTER TABLE `QuoteLine`
  ADD COLUMN `proposedScopeSnapshot` JSON NULL,
  ADD COLUMN `includedInspectionParts` JSON NULL;

ALTER TABLE `AgentDraft`
  ADD COLUMN `revision` INTEGER NOT NULL DEFAULT 1;

UPDATE `AgentDraft`
SET `revision` = COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(`payload`, '$.revision')), ''), '1') + 0;

CREATE TABLE `ConsumedConfirmation` (
  `id` VARCHAR(64) NOT NULL,
  `orderId` VARCHAR(191) NOT NULL,
  `kind` VARCHAR(40) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  INDEX `ConsumedConfirmation_orderId_createdAt_idx` (`orderId`, `createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
