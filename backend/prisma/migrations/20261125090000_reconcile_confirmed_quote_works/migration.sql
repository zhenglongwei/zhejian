-- 修复历史数据：旧逻辑按“同问题同名”去重生成施工项，新版本重报已完工项目时不会生成施工项，
-- 导致同一项目同时显示“已完成”（旧施工项）和“待施工”（新版报价行虚拟项）。
-- 1) 先将这些报价行绑定到同问题下同名同价的在用施工项。
UPDATE `repair_quote_lines` AS `line`
INNER JOIN `repair_quotes` AS `quote` ON `quote`.`id` = `line`.`quote_id`
INNER JOIN `repair_works` AS `work`
  ON `work`.`order_id` = `line`.`order_id`
  AND `work`.`issue_id` = `line`.`issue_id`
  AND TRIM(`work`.`name`) = TRIM(`line`.`name`)
  AND `work`.`amount` = `line`.`amount`
  AND `work`.`status` IN ('pending_auth', 'pending', 'working', 'rework', 'done')
SET `line`.`work_id` = `work`.`id`
WHERE `quote`.`status` = 'confirmed'
  AND `line`.`decision` = 'agree'
  AND `line`.`creates_work` = 1
  AND `line`.`issue_id` IS NOT NULL
  AND (`line`.`work_id` IS NULL OR `line`.`work_id` = '');

-- 2) 其余已确认同意且确实没有施工项的报价行，补建“待施工”，保证报价行与施工项一一对应。
INSERT INTO `repair_works`
  (`id`, `order_id`, `album_id`, `issue_id`, `quote_line_id`, `name`, `amount`,
   `status`, `evidence_note`, `auth_note`, `acceptance`, `acceptance_note`,
   `images_json`, `completed_at`, `sort_order`, `created_at`, `updated_at`)
SELECT
  CONCAT('rwk_fix_', `line`.`id`), `line`.`order_id`, `line`.`album_id`, `line`.`issue_id`,
  `line`.`id`, `line`.`name`, `line`.`amount`, 'pending', '', '', '', '', '[]', NULL,
  `line`.`sort_order`, NOW(3), NOW(3)
FROM `repair_quote_lines` AS `line`
INNER JOIN `repair_quotes` AS `quote` ON `quote`.`id` = `line`.`quote_id`
WHERE `quote`.`status` = 'confirmed'
  AND `line`.`decision` = 'agree'
  AND `line`.`creates_work` = 1
  AND `line`.`issue_id` IS NOT NULL
  AND (`line`.`work_id` IS NULL OR `line`.`work_id` = '')
  AND NOT EXISTS (
    SELECT 1 FROM `repair_works` AS `work` WHERE `work`.`quote_line_id` = `line`.`id`
  );
