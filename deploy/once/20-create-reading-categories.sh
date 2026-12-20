#!/bin/bash
# 一次性任务：阅读分类表 reading_categories + 用已有条目的 category 回填分类
#
# 背景: 阅读的分类此前只是 reading_items.category 上的自由文本，没有分类实体，
#       无法新建空分类 / 改名 / 合并 / 排序。本任务建表并把历史分类回填成行。
#
# 安全性: 幂等。CREATE TABLE IF NOT EXISTS + INSERT IGNORE，不含任何 DROP/TRUNCATE，
#         不修改 reading_items 业务数据。
set +e

echo "[once] ===== 阅读分类表 reading_categories ====="
cd "$PROJECT_DIR" || exit 1

mysql -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME" 2>/dev/null <<'SQL'
CREATE TABLE IF NOT EXISTS `reading_categories` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `user_id` bigint(20) NOT NULL,
  `name` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `color` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '#6366f1',
  `sort_order` int(11) NOT NULL DEFAULT '0',
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_reading_categories_user_name` (`user_id`,`name`),
  KEY `idx_reading_categories_sort` (`user_id`,`sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
SQL

if [ $? -ne 0 ]; then
  echo "  ✗ 建表失败"
  exit 1
fi
echo "  ✓ reading_categories 已存在（或已创建）"

# 回填：把历史条目上出现过的分类名登记成分类行（已存在则跳过）
mysql -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME" 2>/dev/null <<'SQL'
INSERT IGNORE INTO `reading_categories` (`user_id`, `name`, `color`, `sort_order`)
SELECT `user_id`, TRIM(`category`), '#6366f1', 0
FROM `reading_items`
WHERE `category` IS NOT NULL AND TRIM(`category`) <> ''
GROUP BY `user_id`, TRIM(`category`);
SQL

if [ $? -ne 0 ]; then
  echo "  ✗ 回填失败"
  exit 1
fi

COUNT=$(mysql -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME" -N -e \
  "SELECT COUNT(*) FROM reading_categories;" 2>/dev/null)
echo "  ✓ 回填完成，当前分类行数: ${COUNT:-unknown}"

echo ""
echo "[once] ===== 完成 ====="
exit 0
