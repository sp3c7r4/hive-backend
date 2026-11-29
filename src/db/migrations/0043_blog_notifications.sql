/* @info - A published blog post can notify readers in-app. `ALTER TYPE ... ADD VALUE` cannot
 * be used in the same transaction that inserts the value, so this file only adds it; the
 * inserts happen at runtime. Forward only and idempotent. */
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'blog';
