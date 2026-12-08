-- 预检清单化：检查项增加清单 key、四态结果与处理结论；照片绑定检查项与部位；工单增加预检模式与拆检信息。
ALTER TABLE `InspectionItem`
  ADD COLUMN `checklistKey` VARCHAR(80) NOT NULL DEFAULT '',
  ADD COLUMN `result` VARCHAR(20) NOT NULL DEFAULT '',
  ADD COLUMN `handling` VARCHAR(20) NOT NULL DEFAULT '';

ALTER TABLE `Photo`
  ADD COLUMN `inspectionItemId` VARCHAR(191) NULL,
  ADD COLUMN `bodyPart` VARCHAR(120) NOT NULL DEFAULT '';

ALTER TABLE `RepairOrder`
  ADD COLUMN `precheckMode` VARCHAR(20) NOT NULL DEFAULT 'quick',
  ADD COLUMN `quotePath` VARCHAR(30) NOT NULL DEFAULT '',
  ADD COLUMN `symptomCondition` VARCHAR(300) NOT NULL DEFAULT '',
  ADD COLUMN `liftDone` BOOLEAN NOT NULL DEFAULT FALSE;

-- 旧数据映射：state → result（ok 视为正常，fix/watch 视为异常）
UPDATE `InspectionItem` SET `result` = CASE
  WHEN `state` = 'ok' THEN 'normal'
  WHEN `state` IN ('fix', 'watch') THEN 'abnormal'
  ELSE ''
END;

-- 旧数据映射：state/disposition → handling（observe 观察；fix 本次做；watch 建议做）
UPDATE `InspectionItem` SET `handling` = CASE
  WHEN `disposition` = 'observe' THEN 'observe'
  WHEN `state` = 'fix' THEN 'now'
  WHEN `state` = 'watch' THEN 'suggest'
  ELSE ''
END;
