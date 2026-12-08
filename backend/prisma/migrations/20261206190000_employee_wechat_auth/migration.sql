-- 门店员工微信身份；OpenID 仅由服务端 code2Session 获取，不保存 session_key。
ALTER TABLE `Employee`
  ADD COLUMN `wechatOpenId` VARCHAR(64) NULL,
  ADD COLUMN `wechatUnionId` VARCHAR(64) NULL,
  ADD COLUMN `wechatBoundAt` DATETIME(3) NULL;

CREATE UNIQUE INDEX `Employee_wechatOpenId_key` ON `Employee`(`wechatOpenId`);
