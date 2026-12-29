-- 未保存意向：照片上传即登记到工单，保存时才写进正式归属并清空。
ALTER TABLE `Photo` ADD COLUMN `pendingRef` VARCHAR(191) NULL;

CREATE INDEX `Photo_orderId_pendingRef_idx` ON `Photo`(`orderId`, `pendingRef`);
