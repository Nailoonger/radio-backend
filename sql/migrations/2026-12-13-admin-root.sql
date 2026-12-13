-- -----------------------------------------------------------------
--  指导老师唯一化（2026-12-13）
--
--  「指导老师」从一句文案变成数据结构：admin 加一列 is_root，
--  全库有且仅有一行 = 1。这一列**没有任何接口可写**，
--  只能由本迁移 / 运维脚本设置，启动时 adminRootService.ensureSingleRoot() 兜底自检。
--
--  幂等：重复执行安全（先判列是否存在）。
--  已存在的库直接跑本文件；新库由 schema.sql 建表时自带。
-- -----------------------------------------------------------------

SET @has := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'admin' AND COLUMN_NAME = 'is_root'
);
SET @sql := IF(@has = 0,
  'ALTER TABLE `admin` ADD COLUMN `is_root` TINYINT NOT NULL DEFAULT 0 COMMENT ''1=指导老师（全库唯一，不可由接口写）'' AFTER `status`',
  'SELECT ''admin.is_root 已存在，跳过'' AS note');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 回填：优先 INIT_ADMIN_USERNAME（部署配置里的账号名），否则取 id 最小的 role=0
UPDATE `admin` SET `is_root` = 1
 WHERE `id` = COALESCE(
   (SELECT `id` FROM (SELECT `id` FROM `admin` WHERE `username` = 'teacher' ORDER BY `id` LIMIT 1) t),
   (SELECT `id` FROM (SELECT `id` FROM `admin` WHERE `role` = 0 ORDER BY `id` LIMIT 1) t2)
 )
 LIMIT 1;

-- 唯一那一行必须 role=0 / status=1（历史数据里 teacher 可能是 role=1）
UPDATE `admin` SET `role` = 0, `status` = 1 WHERE `is_root` = 1;
