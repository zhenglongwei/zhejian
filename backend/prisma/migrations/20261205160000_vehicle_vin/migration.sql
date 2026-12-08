ALTER TABLE Vehicle ADD COLUMN vin VARCHAR(191) NOT NULL DEFAULT '';

CREATE INDEX `Vehicle_storeId_vin_idx` ON `Vehicle`(`storeId`, `vin`);
