-- AlterTable: 给 PrecheckReport 增加 scope 字段（预检/深度诊断/增项），默认 precheck，历史行回填。
ALTER TABLE `PrecheckReport` ADD COLUMN `scope` VARCHAR(20) NOT NULL DEFAULT 'precheck';
