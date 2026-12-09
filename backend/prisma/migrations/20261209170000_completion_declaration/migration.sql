-- O3 完工自检、真实路试记录与竣工出厂合格证有/无声明。
ALTER TABLE `RepairOrder`
  ADD COLUMN `finalChecks` JSON NULL,
  ADD COLUMN `roadTestDistanceKm` DOUBLE NULL,
  ADD COLUMN `roadTestResult` VARCHAR(300) NULL,
  ADD COLUMN `completionDeclaredAt` DATETIME(3) NULL,
  ADD COLUMN `completionInspector` VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN `certificateIssued` BOOLEAN NULL,
  ADD COLUMN `certificateNo` VARCHAR(80) NOT NULL DEFAULT '',
  ADD COLUMN `certificateNote` VARCHAR(200) NOT NULL DEFAULT '',
  ADD COLUMN `certificatePhotoId` VARCHAR(191) NULL,
  ADD COLUMN `certificateIssuedAt` DATETIME(3) NULL;
