import { Pool, type PoolClient } from "pg";
import { setTimeout } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export type Tx = PoolClient;
export type AdvisoryLockScope = "account" | "payout";

export async function packagedSchemaMigrations(versions: readonly number[]) {
  return Promise.all(versions.map(async (version) => {
    if (!Number.isInteger(version) || version < 1 || version > 999)
      throw new Error("Invalid migration version");
    const sql = await readFile(new URL(`../../sql/${String(version).padStart(3, "0")}.sql`, import.meta.url), "utf8");
    return { version, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  }));
}

export class Database {
  readonly pool: Pool;
  private readonly lockPools?: Record<AdvisoryLockScope, Pool>;
  private readonly advisoryContext = new AsyncLocalStorage<AbortSignal>();

  constructor(
    url: string,
    readonly schema = "zer0",
    readonly migrationVersions: readonly number[] = [1, 2],
    private readonly options: {
      isolateQuantumLocks?: boolean;
      onConnectionError?: () => void;
    } = {},
  ) {
    if (!/^[a-z][a-z0-9_]*$/.test(schema)) throw new Error("Invalid schema");
    const config = {
      connectionString: url,
      statement_timeout: 10000,
      connectionTimeoutMillis: 5000,
      options: `-c search_path=${schema}`,
    };
    const createPool = (max: number) =>
      new Pool({ ...config, max }).on("error", () => options.onConnectionError?.());
    this.pool = createPool(options.isolateQuantumLocks ? 12 : 16);
    if (options.isolateQuantumLocks) {
      this.lockPools = {
        account: createPool(3),
        payout: createPool(1),
      };
    }
  }
  get advisoryLockSignal(): AbortSignal | undefined {
    return this.advisoryContext.getStore();
  }
  async withAdvisoryLock<T>(
    key: string,
    scope: AdvisoryLockScope,
    work: () => Promise<T>,
  ): Promise<T> {
    const parent = this.advisoryLockSignal;
    parent?.throwIfAborted();
    const connection = await (this.lockPools?.[scope] ?? this.pool).connect();
    const lockKey = scope === "payout" ? `payout:${key}` : key;
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const onDisconnect = () => {
      if (controller.signal.aborted) return;
      controller.abort(new Error("Database advisory lock connection was lost."));
      this.options.onConnectionError?.();
    };
    connection.on("error", onDisconnect);
    connection.on("end", onDisconnect);
    let unlocked = false;
    try {
      signal.throwIfAborted();
      await connection.query(
        "SELECT pg_advisory_lock(hashtextextended($1,73))",
        [lockKey],
      );
      try {
        signal.throwIfAborted();
        const result = await this.advisoryContext.run(signal, work);
        signal.throwIfAborted();
        return result;
      } finally {
        if (!controller.signal.aborted) {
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
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      connection.off("error", onDisconnect);
      connection.off("end", onDisconnect);
      connection.release(!unlocked);
    }
  }
  async migrate(guard?: { lockTimeoutMs: number; verifyExistingSchema(tx: Tx): Promise<void> }): Promise<void> {
    const migrations = await packagedSchemaMigrations(this.migrationVersions);
    await this.atomic(async (tx) => {
      if (guard)
        await tx.query("SELECT pg_catalog.set_config('lock_timeout',$1,true)", [`${guard.lockTimeoutMs}ms`]);
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `schema:${this.schema}`,
      ]);
      if (guard) await guard.verifyExistingSchema(tx);
      else {
        await tx.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
        await tx.query(
          "CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY,checksum text NOT NULL)",
        );
      }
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
    }, guard ? { requireCommitAcknowledgement: true } : undefined);
  }
  async atomic<T>(
    work: (tx: Tx) => Promise<T>,
    options?: {
      requireCommitAcknowledgement?: boolean;
      onConfirmedPreCommitRollback?(tx: Tx): void;
      readOnly?: boolean;
    },
  ): Promise<T> {
    const lock = this.advisoryLockSignal;
    const requireAcknowledgement = options?.requireCommitAcknowledgement || options?.onConfirmedPreCommitRollback !== undefined;
    for (let attempt = 0; ; attempt++) {
      lock?.throwIfAborted();
      const tx = await this.pool.connect();
      let disconnected = false;
      let reusable = true;
      let transactionStarted = false;
      let commitAttempted = false;
      const onDisconnect = () => {
        if (disconnected) return;
        disconnected = true;
        reusable = false;
        this.options.onConnectionError?.();
      };
      const assertConnected = () => {
        if (disconnected) throw new Error("Database transaction connection was lost.");
        lock?.throwIfAborted();
      };
      tx.on("error", onDisconnect);
      tx.on("end", onDisconnect);
      try {
        assertConnected();
        const begin = await tx.query(options?.readOnly
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
          : "BEGIN ISOLATION LEVEL SERIALIZABLE");
        transactionStarted = begin.command === "BEGIN";
        if (requireAcknowledgement && !transactionStarted)
          throw new Error("Database did not acknowledge the transaction start.");
        assertConnected();
        const result = await work(tx);
        assertConnected();
        commitAttempted = true;
        const commit = await tx.query("COMMIT");
        if (requireAcknowledgement && commit.command !== "COMMIT")
          throw new Error("Database did not acknowledge the transaction commit.");
        return result;
      } catch (error) {
        let rollbackConfirmed = false;
        if (!disconnected) {
          try {
            const rollback = await tx.query("ROLLBACK");
            rollbackConfirmed = rollback.command === "ROLLBACK";
          } catch {
            reusable = false;
          }
        }
        assertConnected();
        if (options?.onConfirmedPreCommitRollback) {
          if (transactionStarted && !commitAttempted && rollbackConfirmed)
            options.onConfirmedPreCommitRollback(tx);
          throw error;
        }
        if (requireAcknowledgement && (!transactionStarted || commitAttempted || !rollbackConfirmed))
          throw error;
        const code = (error as { code?: string }).code;
        if (!reusable || attempt >= 7 || (code !== "40001" && code !== "40P01"))
          throw error;
      } finally {
        tx.off("error", onDisconnect);
        tx.off("end", onDisconnect);
        tx.release(!reusable);
      }
      await setTimeout(2 ** attempt + Math.floor(Math.random() * 8));
    }
  }
  async close(): Promise<void> {
    await Promise.all([this.pool, ...Object.values(this.lockPools ?? {})]
      .map((pool) => pool.end()));
  }
}
