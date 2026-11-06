import type { SqliteDriver, SqliteStatement } from "./types";

/**
 * SQLite 预编译语句缓存工厂。
 *
 * 单一事实源：config、state、runs 等子存储的「查缓存、未命中 prepare、
 * 命中后缓存」逻辑统一收敛于此，新增存储类禁止再复制该实现。
 */

/** 语句缓存实例：按 SQL 文本复用预编译语句。 */
export interface StatementCache {
  /** 按 SQL 文本获取预编译语句（未命中时调用 driver.prepare 并缓存） */
  get(sql: string): SqliteStatement;
  /** 清空全部缓存语句（存储关闭时统一释放） */
  clear(): void;
}

/** 创建绑定指定驱动的语句缓存。 */
export function createStatementCache(driver: SqliteDriver): StatementCache {
  const cache = new Map<string, SqliteStatement>();
  return {
    get(sql: string): SqliteStatement {
      let stmt = cache.get(sql);
      if (!stmt) {
        stmt = driver.prepare(sql);
        cache.set(sql, stmt);
      }
      return stmt;
    },
    clear(): void {
      cache.clear();
    },
  };
}
