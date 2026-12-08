-- 区分检查项自动拼接的照片说明与店员单独确认的说明，避免后续输入覆盖人工内容。
ALTER TABLE `Photo`
  ADD COLUMN `captionSource` VARCHAR(20) NOT NULL DEFAULT '';
