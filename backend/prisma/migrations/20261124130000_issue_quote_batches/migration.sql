ALTER TABLE `repair_quote_lines`
  ADD COLUMN `part_fee` INTEGER NOT NULL DEFAULT 0 AFTER `part_brand`;

ALTER TABLE `repair_quotes`
  ADD COLUMN `issue_id` VARCHAR(191) NULL AFTER `album_id`;

UPDATE `repair_quotes` AS q
JOIN (
  SELECT `quote_id`, MIN(`issue_id`) AS `issue_id`
  FROM `repair_quote_lines`
  WHERE `issue_id` IS NOT NULL
  GROUP BY `quote_id`
  HAVING COUNT(DISTINCT `issue_id`) = 1
) AS matched ON matched.`quote_id` = q.`id`
SET q.`issue_id` = matched.`issue_id`;

ALTER TABLE `repair_quotes`
  DROP INDEX `repair_quotes_order_id_code_key`;

-- 历史单问题报价按问题、按 V/S 类型分别重排，避免不同问题共用订单级序号。
UPDATE `repair_quotes` AS q
JOIN (
  SELECT
    ranked.`id`,
    CONCAT(ranked.`prefix`, ranked.`seq`) AS `new_code`
  FROM (
    SELECT
      `id`,
      LEFT(`code`, 1) AS `prefix`,
      ROW_NUMBER() OVER (
        PARTITION BY `order_id`, `issue_id`, LEFT(`code`, 1)
        ORDER BY `sort_order`, `created_at`, `id`
      ) AS `seq`
    FROM `repair_quotes`
    WHERE `issue_id` IS NOT NULL
      AND (`code` REGEXP '^V[0-9]+$' OR `code` REGEXP '^S[0-9]+$')
  ) AS ranked
) AS renumbered ON renumbered.`id` = q.`id`
SET q.`code` = renumbered.`new_code`;

ALTER TABLE `repair_quotes`
  ADD UNIQUE INDEX `repair_quotes_order_id_issue_id_code_key`(`order_id`, `issue_id`, `code`),
  ADD CONSTRAINT `repair_quotes_issue_id_fkey`
    FOREIGN KEY (`issue_id`) REFERENCES `repair_issues`(`id`)
    ON DELETE SET NULL ON UPDATE CASCADE;
