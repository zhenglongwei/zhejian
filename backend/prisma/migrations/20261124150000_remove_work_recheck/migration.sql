-- 取消复检环节：历史“待复检”施工项直接视为已完成。
-- 保留原 acceptance / acceptance_note 字段作为历史留痕，不再写入新数据。
UPDATE `repair_works`
SET `status` = 'done'
WHERE `status` = 'recheck';
