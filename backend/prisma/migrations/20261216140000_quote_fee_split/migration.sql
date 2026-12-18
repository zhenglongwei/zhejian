-- 可选费用拆分：历史报价三项均为 NULL，继续表示“打包价未拆分”。
ALTER TABLE `QuoteLine`
  ADD COLUMN `partsFeeCents` INTEGER NULL,
  ADD COLUMN `laborFeeCents` INTEGER NULL,
  ADD COLUMN `otherFeeCents` INTEGER NULL,
  ADD COLUMN `feeSplitNote` VARCHAR(120) NOT NULL DEFAULT '';
