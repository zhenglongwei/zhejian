-- AI 助手按门店自然月统计对话轮数（role = 'user'）。
CREATE INDEX `AssistantMessage_storeId_role_createdAt_idx`
  ON `AssistantMessage`(`storeId`, `role`, `createdAt`);