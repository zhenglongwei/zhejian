-- 同一问题已有更新的已发出/已确认报价时，旧版未开工施工准备失效。
-- 施工中、返工中、已完工记录不在此迁移中修改。
UPDATE `repair_works` AS `work`
INNER JOIN `repair_quote_lines` AS `line` ON `line`.`id` = `work`.`quote_line_id`
INNER JOIN `repair_quotes` AS `old_quote` ON `old_quote`.`id` = `line`.`quote_id`
INNER JOIN `repair_quotes` AS `new_quote`
  ON `new_quote`.`order_id` = `old_quote`.`order_id`
  AND `new_quote`.`issue_id` = `old_quote`.`issue_id`
  AND `new_quote`.`sort_order` > `old_quote`.`sort_order`
  AND `new_quote`.`status` IN ('issued', 'confirmed')
SET `work`.`status` = 'cancelled'
WHERE `work`.`status` = 'pending';

-- 旧版本仅保留只读历史；只有较新的草稿不会触发旧版作废。
UPDATE `repair_quotes` AS `old_quote`
INNER JOIN `repair_quotes` AS `new_quote`
  ON `new_quote`.`order_id` = `old_quote`.`order_id`
  AND `new_quote`.`issue_id` = `old_quote`.`issue_id`
  AND `new_quote`.`sort_order` > `old_quote`.`sort_order`
  AND `new_quote`.`status` IN ('issued', 'confirmed')
SET `old_quote`.`status` = 'cancelled'
WHERE `old_quote`.`status` <> 'cancelled';
