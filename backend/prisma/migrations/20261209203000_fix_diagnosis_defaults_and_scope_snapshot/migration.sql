-- 已执行 20261209190000 的环境使用本迁移补齐；历史授权行不更新。
ALTER TABLE `DiagnosticAuthorization`
  ALTER COLUMN `confirmedByName` SET DEFAULT '',
  ALTER COLUMN `confirmChannel` SET DEFAULT 'pending';

ALTER TABLE `QuoteLine`
  ADD COLUMN `authorizationSnapshot` JSON NULL;
