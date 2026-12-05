import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SqlValue } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { D1Prepared, PortalD1 } from "../../lib/portal/d1";

function migrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "../../migrations");
}

export function loadMigrationSql(name = "0001_init.sql"): string {
  if (!/^[0-9]+_[a-z0-9_]+\.sql$/.test(name)) throw new Error("bad migration name");
  return readFileSync(join(migrationsDir(), name), "utf8");
}

/** A PortalD1 that can also run raw SQL, so a test can apply a later migration to an older schema. */
export type MemoryD1 = PortalD1 & { exec(sql: string): void };

/**
 * skip: leave out named migration files (e.g. to test receipts before 0018).
 * through: stop after the migration whose file name starts with this prefix (e.g. "0016").
 */
export function createMemoryD1(options: { skip?: string[]; through?: string } = {}): MemoryD1 {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const files = readdirSync(migrationsDir())
    .filter((name) => name.endsWith(".sql") && !(options.skip ?? []).includes(name))
    .filter((name) => options.through === undefined || name.slice(0, 4) <= options.through)
    .sort();
  for (const name of files) db.exec(readFileSync(join(migrationsDir(), name), "utf8"));
  // Cloudflare D1 runs one batch at a time per database, each as one transaction. The shared
  // connection here would interleave two concurrent batches, so queue them the same way.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    exec(sql: string) {
      db.exec(sql);
    },
    batch(statements: D1Prepared[]) {
      const run = async () => {
        db.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    prepare(query: string): D1Prepared {
      const statement = db.prepare(query);
      let bound: SqlValue[] = [];
      const prepared: D1Prepared = {
        bind(...values: unknown[]) {
          bound = values.map((value) => {
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "bigint" ||
              value === null
            ) {
              return value;
            }
            throw new Error("unsupported sql value");
          });
          return prepared;
        },
        async all<T>() {
          return { results: statement.all(...bound) as T[] };
        },
        async first<T>() {
          const row = statement.get(...bound) as T | undefined;
          return row ?? null;
        },
        async run() {
          const info = statement.run(...bound);
          return {
            success: true,
            meta: {
              last_row_id: Number(info.lastInsertRowid),
              changes: Number(info.changes),
            },
          };
        },
      };
      return prepared;
    },
  };
}
