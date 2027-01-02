-- 公开案例记录浏览次数与联系动作点击次数，供门店端历史案例与数据看板读取。
ALTER TABLE `PublicCase`
  ADD COLUMN `viewCount` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `clickCount` INTEGER NOT NULL DEFAULT 0;
