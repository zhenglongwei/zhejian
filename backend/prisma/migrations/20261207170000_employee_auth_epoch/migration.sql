-- 旧 JWT 不含 epoch；默认 0 保持现有会话兼容。
-- 解绑、停用/启用和重新绑定会递增该值，使历史 token 永久失效。
ALTER TABLE `Employee`
  ADD COLUMN `authEpoch` INTEGER NOT NULL DEFAULT 0 AFTER `status`;
