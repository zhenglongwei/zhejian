-- 重新报价按“来源报价行”处理，不再依赖名称匹配。
-- origin_line_id：新版本中复制来源的报价行；parent_work_id：重新报价后追加在原施工项下的子施工项。
ALTER TABLE `repair_quote_lines`
  ADD COLUMN `origin_line_id` VARCHAR(191) NOT NULL DEFAULT '';

ALTER TABLE `repair_works`
  ADD COLUMN `parent_work_id` VARCHAR(191) NOT NULL DEFAULT '';

ALTER TABLE `repair_quote_lines`
  ADD INDEX `repair_quote_lines_origin_line_id_idx` (`origin_line_id`);

ALTER TABLE `repair_works`
  ADD INDEX `repair_works_parent_work_id_idx` (`parent_work_id`);
