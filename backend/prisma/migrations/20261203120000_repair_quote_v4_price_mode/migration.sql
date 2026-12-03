-- v4 报价：三档价格（定值 / 区间 / 待拆检）与改价次数
ALTER TABLE `repair_quote_lines`
  ADD COLUMN `price_mode` VARCHAR(191) NOT NULL DEFAULT 'fixed' AFTER `amount`,
  ADD COLUMN `amount_max` INT NOT NULL DEFAULT 0 AFTER `price_mode`,
  ADD COLUMN `price_note` VARCHAR(191) NOT NULL DEFAULT '' AFTER `amount_max`;

ALTER TABLE `repair_orders`
  ADD COLUMN `price_change_count` INT NOT NULL DEFAULT 0 AFTER `eta_text`;
