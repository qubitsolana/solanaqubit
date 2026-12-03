import { Pool, type PoolClient } from "pg";
import { setTimeout } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

export type Tx = PoolClient;
export type AdvisoryLockScope = "account" | "payout";

export class Database {
  readonly pool: Pool;
  private readonly lockPools?: Record<AdvisoryLockScope, Pool>;

  constructor(
    url: string,
    readonly schema = "zer0",
    readonly migrationVersions: readonly number[] = [1, 2],
    { isolateQuantumLocks = false }: { isolateQuantumLocks?: boolean } = {},
  ) {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error("Invalid schema");
    const config = {
      connectionString: url,
      statement_timeout: 10000,
      connectionTimeoutMillis: 5000,
      options: `-c search_path=${schema}`,
    };
    this.pool = new Pool({ ...config, max: isolateQuantumLocks ? 12 : 16 });
    if (isolateQuantumLocks) {
      this.lockPools = {
        account: new Pool({ ...config, max: 3 }),
        payout: new Pool({ ...config, max: 1 }),
      };
    }
  }
  async withAdvisoryLock<T>(
    key: string,
    scope: AdvisoryLockScope,
    work: () => Promise<T>,
  ): Promise<T> {
    const connection = await (this.lockPools?.[scope] ?? this.pool).connect();
    const lockKey = scope === "payout" ? `payout:${key}` : key;
    let unlocked = false;
    try {
      await connection.query(
        "SELECT pg_advisory_lock(hashtextextended($1,73))",
        [lockKey],
      );
      try {
        return await work();
      } finally {
        try {
          const { rows: [result] } = await connection.query<{ unlocked: boolean }>(
            "SELECT pg_advisory_unlock(hashtextextended($1,73)) AS unlocked",
            [lockKey],
          );
          unlocked = result?.unlocked === true;
        } catch {
          // An uncertain unlock leaves this session unsafe to reuse.
        }
      }
    } finally {
      connection.release(!unlocked);
    }
  }
  async migrate(): Promise<void> {
    const migrations = await Promise.all(
      this.migrationVersions.map(async (version) => {
        if (!Number.isInteger(version) || version < 1 || version > 999)
          throw new Error("Invalid migration version");
        const sql = await readFile(
          new URL(
            `../../sql/${String(version).padStart(3, "0")}.sql`,
            import.meta.url,
          ),
          "utf8",
        );
        return {
          version,
          sql,
          checksum: createHash("sha256").update(sql).digest("hex"),
        };
      }),
    );
    await this.atomic(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `schema:${this.schema}`,
      ]);
      await tx.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
      await tx.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY,checksum text NOT NULL)",
      );
      for (const { version, sql, checksum } of migrations) {
        const applied = await tx.query(
          "SELECT checksum FROM schema_migrations WHERE version=$1",
          [version],
        );
        if (applied.rowCount) {
          if (applied.rows[0].checksum !== checksum)
            throw new Error("An applied schema migration was modified");
          continue;
        }
        await tx.query(
          sql.replace(/^BEGIN;\s*/, "").replace(/COMMIT;\s*$/, ""),
        );
        await tx.query(
          "INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)",
          [version, checksum],
        );
      }
    });
  }
  async atomic<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const tx = await this.pool.connect();
      try {
        await tx.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
        const result = await work(tx);
        await tx.query("COMMIT");
        return result;
      } catch (error) {
        await tx.query("ROLLBACK").catch(() => {});
        const code = (error as { code?: string }).code;
        if (attempt >= 7 || (code !== "40001" && code !== "40P01")) throw error;
      } finally {
        tx.release();
      }
      await setTimeout(2 ** attempt + Math.floor(Math.random() * 8));
    }
  }
  async close(): Promise<void> {
    await Promise.all([this.pool, ...Object.values(this.lockPools ?? {})]
      .map((pool) => pool.end()));
  }
}
