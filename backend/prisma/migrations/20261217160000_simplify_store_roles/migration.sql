-- 门店角色简化为老板与员工：顾问、师傅统一归为员工，含老板的兼岗收敛为老板。
-- 未分配角色的账号保持为空，避免迁移后被静默授予权限。
UPDATE `Employee`
SET `roles` = CASE
  WHEN FIND_IN_SET('owner', REPLACE(`roles`, ' ', '')) > 0 THEN 'owner'
  ELSE 'staff'
END
WHERE TRIM(`roles`) <> '' AND `roles` <> 'owner' AND `roles` <> 'staff';

ALTER TABLE `Employee` MODIFY `roles` VARCHAR(191) NOT NULL DEFAULT 'staff';
