ALTER TABLE `Store`
  ADD COLUMN `profilePhotos` JSON NULL,
  ADD COLUMN `businessHours` JSON NULL,
  ADD COLUMN `equipmentTags` JSON NULL,
  ADD COLUMN `technicians` JSON NULL,
  ADD COLUMN `qualification` JSON NULL,
  ADD COLUMN `latitude` DOUBLE NULL,
  ADD COLUMN `longitude` DOUBLE NULL,
  ADD COLUMN `showLicense` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `showQualification` BOOLEAN NOT NULL DEFAULT false;
