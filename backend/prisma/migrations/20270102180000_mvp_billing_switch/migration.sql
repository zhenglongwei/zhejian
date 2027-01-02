-- 极简案例文案小程序全局收费开关：默认关闭（全部免费），运营后台可随时开启/关闭。
CREATE TABLE `MvpBillingSetting` (
  `id` VARCHAR(40) NOT NULL,
  `billingEnabled` BOOLEAN NOT NULL DEFAULT false,
  `updatedByName` VARCHAR(40) NOT NULL DEFAULT '',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `MvpBillingSetting` (`id`, `billingEnabled`, `updatedByName`, `createdAt`, `updatedAt`)
VALUES ('default', false, '', NOW(3), NOW(3));
