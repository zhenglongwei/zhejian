-- 报价行增加免费标记，区分「免费项目」与「未定价项目」
ALTER TABLE "repair_quote_lines"
  ADD COLUMN IF NOT EXISTS "is_free" BOOLEAN NOT NULL DEFAULT false;
