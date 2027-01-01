import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import * as postgresConnection from "./postgres-connection.js";
import { createBufferedGzipTextWriter, createBufferedTextFileWriter, publishBackupFile, runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
import { closeRegisteredClients, createDb, ensurePostgresDatabase, getPostgresDataDirectory } from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void> | void> = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function createSiblingDatabase(connectionString: string, databaseName: string): Promise<string> {
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = "/postgres";
  const targetUrl = new URL(connectionString);
  targetUrl.pathname = `/${databaseName}`;
  const targetConnectionString = targetUrl.toString();
  const creation = await ensurePostgresDatabase(adminUrl.toString(), databaseName);
  if (creation !== "created") {
    throw new Error(`Expected a new sibling test database, but ${databaseName} already exists`);
  }
  cleanups.push(async () => {
    const admin = postgresConnection.connectPostgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    try {
      try {
        await closeRegisteredClients(targetConnectionString, { scope: "database" });
      } finally {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      }
    } finally {
      await admin.end();
    }
  });
  return targetConnectionString;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
}, 60_000);

describe("database backup writers", () => {
  it("publishes a synced temporary archive without replacing an existing checkpoint", async () => {
    const tempDir = createTempDir("paperclip-publish-");
    const temporaryFile = path.join(tempDir, ".archive.tmp");
    const backupFile = path.join(tempDir, "archive.sql.gz");
    fs.writeFileSync(temporaryFile, "new archive");
    fs.writeFileSync(backupFile, "previous checkpoint");

    await expect(publishBackupFile(temporaryFile, backupFile)).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(backupFile, "utf8")).toBe("previous checkpoint");
    expect(fs.readFileSync(temporaryFile, "utf8")).toBe("new archive");
  });

  it("retains the temporary archive when sync or publication fails", async () => {
    const tempDir = createTempDir("paperclip-publish-failure-");
    const temporaryFile = path.join(tempDir, ".archive.tmp");
    const backupFile = path.join(tempDir, "archive.sql.gz");
    fs.writeFileSync(temporaryFile, "new archive");
    const syncFailure = new Error("synthetic sync failure");
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const file = await fs.promises.open(...args);
      return { sync: async () => { throw syncFailure; }, close: () => file.close() };
    };

    await expect(publishBackupFile(temporaryFile, backupFile, {
      openFile: open as unknown as typeof fs.promises.open,
      link: fs.linkSync,
      unlink: fs.unlinkSync,
    })).rejects.toBe(syncFailure);
    expect(fs.existsSync(temporaryFile)).toBe(true);
    expect(fs.existsSync(backupFile)).toBe(false);
  });

  it.each(["link", "unlink"] as const)("handles a synthetic %s failure without deleting the prior checkpoint", async stage => {
    const tempDir = createTempDir(`paperclip-publish-${stage}-`);
    const temporaryFile = path.join(tempDir, ".archive.partial.gz");
    const backupFile = path.join(tempDir, "archive.sql.gz");
    const previousFile = path.join(tempDir, "archive-previous.sql.gz");
    fs.writeFileSync(temporaryFile, "new archive");
    fs.writeFileSync(previousFile, "previous checkpoint");
    const failure = Object.assign(new Error(`synthetic ${stage} failure`), { code: `E${stage.toUpperCase()}` });

    await expect(publishBackupFile(temporaryFile, backupFile, {
      openFile: fs.promises.open,
      link: stage === "link" ? () => { throw failure; } : fs.linkSync,
      unlink: stage === "unlink" ? () => { throw failure; } : fs.unlinkSync,
    })).rejects.toBe(failure);
    expect(fs.readFileSync(previousFile, "utf8")).toBe("previous checkpoint");
    // On unlink failure the temporary name remains alongside the newly linked final archive.
    expect(fs.existsSync(temporaryFile)).toBe(true);
    expect(fs.existsSync(backupFile)).toBe(stage === "unlink");
  });

  it("rejects directory fsync failure after link while keeping the final archive intact", async () => {
    const tempDir = createTempDir("paperclip-publish-dirsync-");
    const temporaryFile = path.join(tempDir, ".archive.partial.gz");
    const backupFile = path.join(tempDir, "archive.sql.gz");
    fs.writeFileSync(temporaryFile, "verified archive");
    const dirSyncFailure = Object.assign(new Error("synthetic directory fsync failure"), { code: "EIO" });
    const open = async (...args: Parameters<typeof fs.promises.open>) => {
      const target = String(args[0]);
      const handle = await fs.promises.open(...args);
      if (target === tempDir) {
        return { sync: async () => { throw dirSyncFailure; }, close: () => handle.close() };
      }
      return handle;
    };

    await expect(publishBackupFile(temporaryFile, backupFile, {
      openFile: open as unknown as typeof fs.promises.open,
      link: fs.linkSync,
      unlink: fs.unlinkSync,
    })).rejects.toBe(dirSyncFailure);
    expect(fs.readFileSync(backupFile, "utf8")).toBe("verified archive");
    expect(fs.existsSync(temporaryFile)).toBe(false);
  });

  it("preserves line boundaries across buffered flushes", async () => {
    const tempDir = createTempDir("paperclip-buffered-writer-");
    const outputPath = path.join(tempDir, "backup.sql");
    const writer = createBufferedTextFileWriter(outputPath, 16);
    const lines = [
      "-- header",
      "BEGIN;",
      "",
      "INSERT INTO test VALUES (1);",
      "-- footer",
    ];

    for (const line of lines) {
      writer.emit(line);
    }

    await writer.close();

    expect(fs.readFileSync(outputPath, "utf8")).toBe(lines.join("\n"));
  });

  it("preserves COPY separation and both line feeds before the tail marker", async () => {
    const compressedChunks: Buffer[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        compressedChunks.push(Buffer.from(chunk));
        callback();
      },
    });
    const writer = createBufferedGzipTextWriter(output, 64);
    const ddlLines = ["CREATE TABLE synthetic_data (value text);", ""];
    for (const line of ddlLines) await writer.emit(line);
    await writer.emit("-- Data for: public.synthetic_data (1 rows)");
    await writer.emit("COPY public.synthetic_data (value) FROM stdin;");
    await writer.writeRaw(Buffer.from("\nПривет 🌍\tline\n\\.\n"));
    await writer.emit("-- tail marker");
    await writer.close();

    const expected = `${ddlLines.join("\n")}\n-- Data for: public.synthetic_data (1 rows)`
      + "\nCOPY public.synthetic_data (value) FROM stdin;\nПривет 🌍\tline\n\\.\n\n-- tail marker";
    expect(gunzipSync(Buffer.concat(compressedChunks)).toString("utf8")).toBe(expected);
  });

  it.each(["emit", "drain", "writeRaw", "close"] as const)(
    "surfaces an output error before the next %s flush",
    async operation => {
      const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      const writer = createBufferedGzipTextWriter(output, 1024);
      const failure = new Error("synthetic output failure before flush");
      await writer.emit("header");
      output.destroy(failure);
      await new Promise(resolve => setImmediate(resolve));

      const pending = operation === "emit" ? writer.emit(`next ${"x".repeat(2048)}`)
        : operation === "drain" ? writer.drain()
          : operation === "writeRaw" ? writer.writeRaw("raw")
            : writer.close();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("writer did not report output failure")), 100);
          }),
        ])).rejects.toBe(failure);
      } finally {
        if (timer) clearTimeout(timer);
        await writer.abort();
      }
    },
  );

  it("rejects a DDL write waiting on drain with the original output failure", async () => {
    let releaseFirstWrite!: () => void;
    let firstWriteStarted!: () => void;
    const firstWriteStartedPromise = new Promise<void>(resolve => { firstWriteStarted = resolve; });
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        releaseFirstWrite = callback;
        firstWriteStarted();
      },
    });
    const writer = createBufferedGzipTextWriter(output, 64);
    const failure = new Error("synthetic output failure during drain");
    let randomState = 0x12345678;
    const incompressibleText = Array.from({ length: 65_536 }, () => {
      randomState ^= randomState << 13;
      randomState ^= randomState >>> 17;
      randomState ^= randomState << 5;
      return (randomState >>> 0).toString(16).padStart(8, "0");
    }).join("");
    const emission = writer.emit(`-- ${incompressibleText}`);
    await firstWriteStartedPromise;
    output.destroy(failure);

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([
        emission,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("writer remained pending after output failure")), 100);
        }),
      ])).rejects.toBe(failure);
    } finally {
      if (timer) clearTimeout(timer);
      releaseFirstWrite?.();
      await writer.abort();
    }
  });

  it("preserves ENOSPC observed on a destroyed output before its error event", async () => {
    const failure = Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
    let firstWriteCompleted!: () => void;
    const firstWriteCompletedPromise = new Promise<void>(resolve => { firstWriteCompleted = resolve; });
    let releaseDestroy: (() => void) | undefined;
    let destroyStarted!: () => void;
    const destroyStartedPromise = new Promise<void>(resolve => { destroyStarted = resolve; });
    let errorEventEmitted = false;
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        callback();
        firstWriteCompleted();
      },
      destroy(error, callback) {
        if (error === failure) {
          destroyStarted();
          releaseDestroy = () => callback(error);
          return;
        }
        callback(error);
      },
    });
    output.once("error", () => { errorEventEmitted = true; });
    const writer = createBufferedGzipTextWriter(output, 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await writer.emit("first table DDL");
      await firstWriteCompletedPromise;

      output.destroy(failure);
      await destroyStartedPromise;
      expect(output.destroyed).toBe(true);
      expect(output.closed).toBe(false);
      expect(output.errored).toBe(failure);

      const failedEmit = writer.emit("next table DDL without COPY");
      expect(errorEventEmitted).toBe(false);
      await expect(Promise.race([
        failedEmit,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("writer did not surface ENOSPC before error")), 500);
        }),
      ])).rejects.toBe(failure);
      if (timer) clearTimeout(timer);
      timer = undefined;

      releaseDestroy?.();
      releaseDestroy = undefined;
      const abortCompleted = writer.abort().then(() => true);
      await expect(Promise.race([
        abortCompleted,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("writer abort did not finish after ENOSPC")), 500);
        }),
      ])).resolves.toBe(true);
      expect(output.destroyed).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
      releaseDestroy?.();
      await writer.abort();
    }
  });

  it("bounds DDL production while a Writable holds its callback, then resumes byte-exactly", async () => {
    const compressedChunks: Buffer[] = [];
    let releaseFirstWrite!: () => void;
    let firstWriteStarted!: () => void;
    const firstWriteStartedPromise = new Promise<void>(resolve => { firstWriteStarted = resolve; });
    let isFirstWrite = true;
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        compressedChunks.push(Buffer.from(chunk));
        if (isFirstWrite) {
          isFirstWrite = false;
          releaseFirstWrite = callback;
          firstWriteStarted();
        } else {
          callback();
        }
      },
    });
    const writer = createBufferedGzipTextWriter(output, 4096);
    const ddlLines = Array.from({ length: 8192 }, (_, index) => (
      `CREATE TABLE synthetic_${index}_${(index * 2654435761 >>> 0).toString(36)} (${"x".repeat(64)});`
    ));
    let produced = 0;
    const producer = (async () => {
      for (const line of ddlLines) {
        await writer.emit(line);
        produced++;
      }
    })();

    await firstWriteStartedPromise;
    await new Promise(resolve => setImmediate(resolve));
    const producedWhileBlocked = produced;
    releaseFirstWrite();
    await producer;
    await writer.close();

    expect(producedWhileBlocked).toBeLessThan(ddlLines.length);
    expect(producedWhileBlocked * 120).toBeLessThan(256 * 1024);
    const expected = ddlLines.join("\n");
    expect(gunzipSync(Buffer.concat(compressedChunks)).toString("utf8")).toBe(expected);
    expect(produced).toBe(ddlLines.length);
  });
});

describe("runDatabaseBackup", () => {
  let support: ReturnType<typeof getEmbeddedPostgresTestSupport> | undefined;
  beforeEach(async ({ skip }) => {
    const result = await (support ??= getEmbeddedPostgresTestSupport());
    if (!result.supported) skip(result.reason ?? "Embedded PostgreSQL is not supported");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("keeps auto INSERT and COPY output byte-compatible without an intermediate SQL file", async () => {
    let source: ReturnType<typeof postgres> | undefined;
    const backupTime = new Date("2026-06-07T08:09:10.000Z");
    let observations = 0;
    let intermediateSqlObserved = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    try {
      const clusterConnectionString = await createTempDatabase();
      const connectionString = await createSiblingDatabase(
        clusterConnectionString,
        `paperclip_stream_backup_source_${randomUUID().replaceAll("-", "")}`,
      );
      const backupDir = createTempDir("stream-backup-compat-");
      source = postgres(connectionString, { max: 1, onnotice: () => {} });
      await source.unsafe(`
        CREATE SCHEMA cmp_stream;
        CREATE TABLE cmp_stream.a_nullified (value text);
        CREATE TABLE cmp_stream.z_copied (value text);
        INSERT INTO cmp_stream.a_nullified VALUES ('redacted source value');
        INSERT INTO cmp_stream.z_copied VALUES ('COPY preserve π');
      `);
      vi.setSystemTime(backupTime);
      poll = setInterval(() => {
        observations++;
        if (fs.readdirSync(backupDir).some(name => name.endsWith(".sql") && !name.endsWith(".sql.gz"))) {
          intermediateSqlObserved = true;
        }
      }, 0);
      const backup = await runDatabaseBackup({
        connectionString,
        backupDir,
        backupEngine: "auto",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        nullifyColumns: { "cmp_stream.a_nullified": ["value"] },
      });
      clearInterval(poll);
      poll = undefined;

      const actualSql = gunzipSync(fs.readFileSync(backup.backupFile)).toString("utf8");
      const marker = "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900";
      // Fixed-time SQL fixture pinned to the baseline generator output at
      // 02bb481933777154e5adb3dd6cca063881a09b38.
      const expectedPrefix = [
        "-- Paperclip database backup",
        "-- Created: 2026-06-07T08:09:10.000Z",
        "",
        "BEGIN;",
        marker,
        "SET LOCAL session_replication_role = replica;",
        marker,
        "SET LOCAL client_min_messages = warning;",
        marker,
        "SET LOCAL check_function_bodies = false;",
        marker,
        "",
        "-- Schemas",
        'CREATE SCHEMA IF NOT EXISTS "cmp_stream";',
        marker,
        "",
        "-- Table: cmp_stream.a_nullified",
        'DROP TABLE IF EXISTS "cmp_stream"."a_nullified" CASCADE;',
        marker,
        'CREATE TABLE "cmp_stream"."a_nullified" (',
        '  "value" text',
        ");",
        marker,
        "",
        "-- Table: cmp_stream.z_copied",
        'DROP TABLE IF EXISTS "cmp_stream"."z_copied" CASCADE;',
        marker,
        'CREATE TABLE "cmp_stream"."z_copied" (',
        '  "value" text',
        ");",
        marker,
        "",
        "-- Data for: cmp_stream.a_nullified (1 rows)",
        'INSERT INTO "cmp_stream"."a_nullified" ("value") VALUES (NULL);',
        marker,
        "",
        "-- Data for: cmp_stream.z_copied (1 rows)",
        'COPY "cmp_stream"."z_copied" ("value") FROM stdin;',
      ].join("\n");
      const expectedSuffix = `\nCOPY preserve π\n\\.\n\n${marker}\n\nCOMMIT;\n${marker}\n`;

      expect(actualSql).toBe(`${expectedPrefix}${expectedSuffix}`);
      expect(actualSql).toContain('INSERT INTO "cmp_stream"."a_nullified" ("value") VALUES (NULL);');
      expect(actualSql).toContain('COPY "cmp_stream"."z_copied" ("value") FROM stdin;\nCOPY preserve π\n\\.');
      expect(observations).toBeGreaterThan(0);
      expect(intermediateSqlObserved).toBe(false);
      expect(fs.readdirSync(backupDir).some(name => name.endsWith(".sql") && !name.endsWith(".sql.gz"))).toBe(false);
    } finally {
      if (poll) clearInterval(poll);
      vi.useRealTimers();
      await source?.end();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("returns a gzip output failure and releases the SQL connection before the first flush", async () => {
    const backupTime = new Date("2026-06-07T08:09:10.000Z");
    let restoreConnectSpy: (() => void) | undefined;
    let releaseBackupClientEnd: (() => void) | undefined;
    let markBackupClientEndStarted!: () => void;
    let markBackupClientEndFinished!: () => void;
    const backupClientEndStarted = new Promise<void>(resolve => { markBackupClientEndStarted = resolve; });
    let backupClientEndFinished: Promise<void> | undefined;
    let backupClientEndCompleted = false;
    let backupClientEndCallStarted = false;
    let forceCloseBackupClient: (() => Promise<void>) | undefined;
    let backupPromise: ReturnType<typeof runDatabaseBackup> | undefined;
    let backupSettled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connectionString = await createTempDatabase();
      const backupDir = createTempDir("stream-output-error-");
      const setup = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        await setup.unsafe("CREATE TABLE public.stream_output_failure (value text)");
      } finally {
        await setup.end();
      }

      vi.setSystemTime(backupTime);
      const pad = (value: number) => String(value).padStart(2, "0");
      const timestamp = `${backupTime.getFullYear()}${pad(backupTime.getMonth() + 1)}${pad(backupTime.getDate())}`
        + `-${pad(backupTime.getHours())}${pad(backupTime.getMinutes())}${pad(backupTime.getSeconds())}`;
      const expectedTempPrefix = `.stream-output-error-${timestamp}.sql.gz.`;
      const realCreateWriteStream = fs.createWriteStream;
      const createWriteStreamSpy = vi.spyOn(fs, "createWriteStream").mockImplementation((...args) => {
        const targetPath = String(args[0]);
        if (path.basename(targetPath).startsWith(expectedTempPrefix) && targetPath.endsWith(".partial.gz")) {
          // Simulate a directory replacing the temp target right as the stream opens (EISDIR).
          return realCreateWriteStream(backupDir, { flags: "r+" });
        }
        return realCreateWriteStream(...args);
      });
      cleanups.push(() => createWriteStreamSpy.mockRestore());

      const connectPostgres = postgresConnection.connectPostgres;
      const connectSpy = vi.spyOn(postgresConnection, "connectPostgres").mockImplementation((...args) => {
        const sql = connectPostgres(...args);
        const end = sql.end.bind(sql);
        forceCloseBackupClient = async () => { await end(); };
        const endGate = new Promise<void>(resolve => { releaseBackupClientEnd = resolve; });
        backupClientEndFinished = new Promise<void>(resolve => { markBackupClientEndFinished = resolve; });
        sql.end = async (...endArgs) => {
          backupClientEndCallStarted = true;
          markBackupClientEndStarted();
          await endGate;
          try {
            const result = await end(...endArgs);
            backupClientEndCompleted = true;
            return result;
          } finally {
            markBackupClientEndFinished();
          }
        };
        return sql;
      });
      restoreConnectSpy = () => connectSpy.mockRestore();

      backupPromise = runDatabaseBackup({
        connectionString,
        backupDir,
        filenamePrefix: "stream-output-error",
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      void backupPromise.then(() => { backupSettled = true; }, () => { backupSettled = true; });
      await Promise.race([
        backupClientEndStarted,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("backup client did not reach closeSql")), 2_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      timer = undefined;
      await new Promise(resolve => setImmediate(resolve));
      expect(backupSettled).toBe(false);
      releaseBackupClientEnd?.();

      const failure = await backupPromise.then(() => null, error => error);
      expect(failure).toMatchObject({ code: "EISDIR" });
      expect(backupClientEndCompleted).toBe(true);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".sql.gz") && !name.startsWith("."))).toEqual([]);
    } finally {
      releaseBackupClientEnd?.();
      await backupPromise?.catch(() => {});
      if (backupClientEndCallStarted) await backupClientEndFinished;
      else await forceCloseBackupClient?.();
      if (timer) clearTimeout(timer);
      restoreConnectSpy?.();
      vi.useRealTimers();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves a post-pg_dump verification error without falling back or pruning", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("checkpoint-pg-dump-");
    const executable = path.join(backupDir, "pg-dump-fixture");
    fs.writeFileSync(executable, "#!/bin/sh\nprintf 'SELECT 1;\\n'\n", { mode: 0o700 });
    const history = path.join(backupDir, "paperclip-history.sql.gz");
    const historyBytes = gzipSync("SELECT 'history';");
    fs.writeFileSync(history, historyBytes);
    fs.utimesSync(history, new Date(0), new Date(0));
    const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = executable;
    const failure = new Error("fixture archive fsync failed");
    let verified = 0;
    try {
      await expect(runDatabaseBackup({
        connectionString, backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        verifyBeforePrune: async archive => {
          verified++;
          expect(gunzipSync(fs.readFileSync(archive)).toString()).toBe("SELECT 1;\n");
          throw failure;
        },
      })).rejects.toBe(failure);
      expect(verified).toBe(1);
      expect(fs.readFileSync(history)).toEqual(historyBytes);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".sql.gz"))).toEqual(["paperclip-history.sql.gz"]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("rejects corrupt gzip and empty SQL archives without verifyBeforePrune or pruning", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("corrupt-pg-dump-");
    const history = path.join(backupDir, "paperclip-history.sql.gz");
    const historyBytes = gzipSync("SELECT 'history';");
    fs.writeFileSync(history, historyBytes);
    fs.utimesSync(history, new Date(0), new Date(0));
    const executable = path.join(backupDir, "pg-dump-empty");
    fs.writeFileSync(executable, "#!/bin/sh\nprintf '   \\n'\n", { mode: 0o700 });
    const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = executable;
    try {
      await expect(runDatabaseBackup({
        connectionString,
        backupDir,
        backupEngine: "pg_dump",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      })).rejects.toThrow(/empty or contains no SQL/i);
      expect(fs.readFileSync(history)).toEqual(historyBytes);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".sql.gz") && !name.startsWith("."))).toEqual(["paperclip-history.sql.gz"]);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".partial.gz"))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves identity generation, sequence options and progress in JavaScript backups", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "identity_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`
        CREATE SCHEMA identity_fixture;
        CREATE TABLE identity_fixture.records (
          id bigint GENERATED ALWAYS AS IDENTITY (START WITH 7 INCREMENT BY 2) PRIMARY KEY,
          default_id integer GENERATED BY DEFAULT AS IDENTITY,
          value text NOT NULL
        );
        INSERT INTO identity_fixture.records (value) VALUES ('one'), ('two');
      `);
      const backup = await runDatabaseBackup({ connectionString: source, backupDir: createTempDir("identity-backup-"), backupEngine: "javascript", retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 } });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
      expect(await targetSql`SELECT id::text, default_id, value FROM identity_fixture.records ORDER BY id`)
        .toEqual([{ id: "7", default_id: 1, value: "one" }, { id: "9", default_id: 2, value: "two" }]);
      expect(await targetSql`INSERT INTO identity_fixture.records (value) VALUES ('three') RETURNING id::text, default_id`)
        .toEqual([{ id: "11", default_id: 3 }]);
      await expect(targetSql`INSERT INTO identity_fixture.records (id, value) VALUES (99, 'explicit')`).rejects.toThrow("non-DEFAULT");
    } finally {
      await sourceSql.end();
      await targetSql.end();
    }
  }, 30_000);

  it(
    "keeps the newest backup for each retained calendar month",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const backupDir = createTempDir("paperclip-db-backup-retention-");
      const realDateNow = Date.now;
      Date.now = () => Date.UTC(2026, 2, 31, 12, 0, 0);

      const janNewest = path.join(backupDir, "paperclip-test-2026-01-28T12-00-00.sql.gz");
      const janOlder = path.join(backupDir, "paperclip-test-2026-01-10T12-00-00.sql.gz");
      const decOld = path.join(backupDir, "paperclip-test-2025-12-15T12-00-00.sql.gz");

      try {
        fs.writeFileSync(janNewest, "jan-newest");
        fs.writeFileSync(janOlder, "jan-older");
        fs.writeFileSync(decOld, "dec-old");

        fs.utimesSync(janNewest, new Date("2026-01-28T12:00:00Z"), new Date("2026-01-28T12:00:00Z"));
        fs.utimesSync(janOlder, new Date("2026-01-10T12:00:00Z"), new Date("2026-01-10T12:00:00Z"));
        fs.utimesSync(decOld, new Date("2025-12-15T12:00:00Z"), new Date("2025-12-15T12:00:00Z"));

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          filenamePrefix: "paperclip-test",
        });

        expect(result.prunedCount).toBe(2);
        expect(fs.existsSync(janNewest)).toBe(true);
        expect(fs.existsSync(janOlder)).toBe(false);
        expect(fs.existsSync(decOld)).toBe(false);
      } finally {
        Date.now = realDateNow;
      }
    },
    30_000,
  );

  it(
    "backs up and restores large table payloads without materializing one giant string",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-backup-output-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE TYPE "public"."backup_test_state" AS ENUM ('pending', 'done');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_test_records" (
            "id" serial PRIMARY KEY,
            "title" text NOT NULL,
            "payload" text NOT NULL,
            "state" "public"."backup_test_state" NOT NULL,
            "metadata" jsonb,
            "created_at" timestamptz NOT NULL DEFAULT now()
          );
        `);
        await sourceSql.unsafe(`
          CREATE FUNCTION "public"."backup_test_mark_done"()
          RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            NEW."state" := 'done';
            RETURN NEW;
          END;
          $$;
          CREATE TRIGGER "backup_test_mark_done_trigger"
          BEFORE UPDATE OF "title" ON "public"."backup_test_records"
          FOR EACH ROW
          EXECUTE FUNCTION "public"."backup_test_mark_done"();
        `);

        const payload = "x".repeat(8192);
        for (let index = 0; index < 160; index += 1) {
          const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
          await sourceSql`
            INSERT INTO "public"."backup_test_records" (
              "title",
              "payload",
              "state",
              "metadata",
              "created_at"
            )
            VALUES (
              ${`row-${index}`},
              ${payload},
              ${index % 2 === 0 ? "pending" : "done"}::"public"."backup_test_state",
              ${JSON.stringify({ index, even: index % 2 === 0 })}::jsonb,
              ${createdAt}
            )
          `;
        }

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-test",
          backupEngine: "javascript",
        });

        expect(result.backupFile).toMatch(/paperclip-test-.*\.sql\.gz$/);
        expect(result.sizeBytes).toBeGreaterThan(0);
        expect(fs.existsSync(result.backupFile)).toBe(true);

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const counts = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."backup_test_records"
        `);
        expect(counts[0]?.count).toBe(160);

        const sampleRows = await restoreSql.unsafe<{
          title: string;
          payload: string;
          state: string;
          metadata: { index: number; even: boolean } | string;
        }[]>(`
          SELECT "title", "payload", "state"::text AS "state", "metadata"
          FROM "public"."backup_test_records"
          WHERE "title" IN ('row-0', 'row-159')
          ORDER BY "title"
        `);
        expect(sampleRows.map((row) => ({
          ...row,
          metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
        }))).toEqual([
          {
            title: "row-0",
            payload,
            state: "pending",
            metadata: { index: 0, even: true },
          },
          {
            title: "row-159",
            payload,
            state: "done",
            metadata: { index: 159, even: false },
          },
        ]);

        await restoreSql.unsafe(`
          UPDATE "public"."backup_test_records"
          SET "title" = 'triggered'
          WHERE "title" = 'row-0'
        `);
        const triggeredRows = await restoreSql.unsafe<{ state: string }[]>(`
          SELECT "state"::text AS "state"
          FROM "public"."backup_test_records"
          WHERE "title" = 'triggered'
        `);
        expect(triggeredRows).toEqual([{ state: "done" }]);
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "backs up and restores non-public database schemas and migration history",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_full_logical_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-full-logical-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA IF NOT EXISTS "drizzle";
          CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
            "id" serial PRIMARY KEY,
            "hash" text NOT NULL,
            "created_at" bigint
          );
          INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
          VALUES ('paperclip-migration-history', 1770000000000);
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          INSERT INTO "public"."backup_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "note" text NOT NULL
          );
          CREATE TABLE "public"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          INSERT INTO "public"."plugin_rows" ("note")
          VALUES ('public-collision');
          INSERT INTO "public"."audit_rows" ("secret_note")
          VALUES ('public-secret');
        `);
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_backup_scope";
          CREATE TYPE "plugin_backup_scope"."plugin_status" AS ENUM ('ready', 'done');
          CREATE TABLE "plugin_backup_scope"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."backup_parent_records"("id") ON DELETE CASCADE,
            "status" "plugin_backup_scope"."plugin_status" NOT NULL,
            "note" text NOT NULL
          );
          CREATE TABLE "plugin_backup_scope"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          CREATE UNIQUE INDEX "plugin_rows_note_uq" ON "plugin_backup_scope"."plugin_rows" ("note");
          INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'ready', 'first');
          INSERT INTO "plugin_backup_scope"."audit_rows" ("secret_note")
          VALUES ('plugin-secret');
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-full-logical-test",
          backupEngine: "javascript",
          excludeTables: ["plugin_rows"],
          nullifyColumns: {
            audit_rows: ["secret_note"],
          },
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const migrationRows = await restoreSql.unsafe<{ hash: string }[]>(`
          SELECT "hash"
          FROM "drizzle"."__drizzle_migrations"
          WHERE "hash" = 'paperclip-migration-history'
        `);
        expect(migrationRows).toEqual([{ hash: "paperclip-migration-history" }]);

        const pluginRows = await restoreSql.unsafe<{ note: string; status: string; parent_name: string }[]>(`
          SELECT r."note", r."status"::text AS "status", p."name" AS "parent_name"
          FROM "plugin_backup_scope"."plugin_rows" r
          JOIN "public"."backup_parent_records" p ON p."id" = r."parent_id"
        `);
        expect(pluginRows).toEqual([{ note: "first", status: "ready", parent_name: "parent" }]);

        const publicCollisionRows = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."plugin_rows"
        `);
        expect(publicCollisionRows[0]?.count).toBe(0);

        const publicAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "public"."audit_rows"
        `);
        expect(publicAuditRows).toEqual([{ secret_note: null }]);

        const pluginAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "plugin_backup_scope"."audit_rows"
        `);
        expect(pluginAuditRows).toEqual([{ secret_note: "plugin-secret" }]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'done', 'first')
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "preserves composite foreign key column order without duplicate referenced columns",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_composite_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-composite-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_composite_fk";
          CREATE TABLE "plugin_composite_fk"."content_cases" (
            "id" uuid PRIMARY KEY,
            "company_id" uuid NOT NULL,
            "title" text NOT NULL,
            CONSTRAINT "content_cases_company_case_unique" UNIQUE ("company_id", "id")
          );
          CREATE TABLE "plugin_composite_fk"."content_case_signals" (
            "company_id" uuid NOT NULL,
            "case_id" uuid NOT NULL,
            "signal" text NOT NULL,
            "scopes" text[] NOT NULL,
            "warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
            CONSTRAINT "content_case_signals_company_case"
              FOREIGN KEY ("company_id", "case_id")
              REFERENCES "plugin_composite_fk"."content_cases" ("company_id", "id")
              ON DELETE CASCADE
          );
          INSERT INTO "plugin_composite_fk"."content_cases" ("company_id", "id", "title")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'case'
          );
          INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes", "warnings")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'signal',
            ARRAY['upstream_import:preview', 'scope with space', 'quoted "scope"', 'NULL', 'null'],
            jsonb_build_array('json warning', jsonb_build_object('code', 'quoted "value"'))
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-composite-fk-test",
          backupEngine: "javascript",
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{
          signal: string;
          title: string;
          scopes: string[];
          warnings: Array<string | { code: string }>;
        }[]>(`
          SELECT s."signal", c."title", s."scopes", s."warnings"
          FROM "plugin_composite_fk"."content_case_signals" s
          JOIN "plugin_composite_fk"."content_cases" c
            ON c."company_id" = s."company_id"
           AND c."id" = s."case_id"
        `);
        expect(rows).toEqual([
          {
            signal: "signal",
            title: "case",
            scopes: ["upstream_import:preview", "scope with space", 'quoted "scope"', "NULL", "null"],
            warnings: ["json warning", { code: 'quoted "value"' }],
          },
        ]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes")
            VALUES (
              '11111111-1111-4111-8111-111111111111',
              '33333333-3333-4333-8333-333333333333',
              'orphan',
              ARRAY[]::text[]
            )
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores fallback COPY data when child tables are dumped before parent tables",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_copy_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-copy-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      process.env.PAPERCLIP_PG_DUMP_PATH = "/bin/false";
      process.env.PAPERCLIP_PSQL_PATH = "/bin/false";

      try {
        await sourceSql.unsafe(`
          CREATE TABLE "public"."zzz_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          CREATE TABLE "public"."aaa_child_records" (
            "id" uuid PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."zzz_parent_records"("id") ON DELETE CASCADE,
            "note" text NOT NULL
          );
          INSERT INTO "public"."zzz_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
          INSERT INTO "public"."aaa_child_records" ("id", "parent_id", "note")
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '11111111-1111-4111-8111-111111111111',
            'child emitted before parent'
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-copy-fk-test",
          backupEngine: "auto",
        });

        const backupSql = gunzipSync(await fs.promises.readFile(result.backupFile)).toString("utf8");
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeGreaterThan(-1);
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeLessThan(
          backupSql.indexOf("-- Data for: public.zzz_parent_records"),
        );
        expect(backupSql).not.toContain(" FROM stdin;");

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{ note: string; name: string }[]>(`
          SELECT child."note", parent."name"
          FROM "public"."aaa_child_records" child
          JOIN "public"."zzz_parent_records" parent ON parent."id" = child."parent_id"
        `);
        expect(rows).toEqual([{ note: "child emitted before parent", name: "parent" }]);
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores legacy public-only backups without migration history",
    async () => {
      const restoreConnectionString = await createTempDatabase();
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const backupDir = createTempDir("paperclip-db-restore-manual-");
      const backupFile = path.join(backupDir, "manual.sql");

      try {
        await fs.promises.writeFile(
          backupFile,
          [
            "-- Paperclip database backup",
            "-- Created: 2026-04-06T00:00:00.000Z",
            "",
            "BEGIN;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "CREATE TABLE public.restore_stream_test (id integer primary key, payload text not null);",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "INSERT INTO public.restore_stream_test (id, payload)",
            "VALUES (1, 'hello');",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "COMMIT;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
          ].join("\n"),
          "utf8",
        );

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile,
        });

        const rows = await restoreSql.unsafe<{ payload: string }[]>(`
          SELECT payload
          FROM public.restore_stream_test
        `);
        expect(rows).toEqual([{ payload: "hello" }]);
      } finally {
        await restoreSql.end();
      }
    },
    20_000,
  );

});

describe("runDatabaseBackup (local PostgreSQL)", () => {
  it.skipIf(process.platform === "win32").for([
    { backupEngine: "javascript", native: false },
    { backupEngine: "auto", native: false },
    { backupEngine: "auto", native: true },
    { backupEngine: "pg_dump", native: true },
  ] as const)(
    "backs up and restores over a Unix socket with $backupEngine (native tools: $native)",
    { timeout: 60_000 },
    async ({ backupEngine, native }, context) => {
      const nativeClientMajors: number[] = [];
      if (native) {
        for (const command of [process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump", process.env.PAPERCLIP_PSQL_PATH || "psql"]) {
          const result = spawnSync(command, ["--version"], { timeout: 5_000, encoding: "utf8" });
          if (result.status !== 0) {
            context.skip("Native socket round trip requires both pg_dump and psql");
          }
          const major = result.stdout.match(/\(PostgreSQL\)\s+(\d+)/)?.[1];
          if (!major) context.skip("Cannot determine native PostgreSQL client versions");
          nativeClientMajors.push(Number(major));
        }
      }
      const options = { localOnly: true };
      const support = await getEmbeddedPostgresTestSupport(options);
      if (!support.supported) context.skip(support.reason ?? "Embedded PostgreSQL is not supported");
      const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-socket-", options);
      context.onTestFinished(db.cleanup);
      const tcpUrl = db.connectionString;
      const probe = postgres(tcpUrl, { max: 1 });
      let socketDir: string;
      try {
        const [row] = await probe`SHOW unix_socket_directories`;
        socketDir = row.unix_socket_directories.split(",")[0].trim();
        if (native) {
          const [version] = await probe`SHOW server_version_num`;
          const serverMajor = Math.floor(Number(version.server_version_num) / 10_000);
          const [pgDumpMajor] = nativeClientMajors;
          if (pgDumpMajor < serverMajor) {
            context.skip(`pg_dump ${pgDumpMajor} cannot dump PostgreSQL ${serverMajor}`);
          }
          if (serverMajor < 17 && pgDumpMajor >= 17) {
            context.skip(`PostgreSQL ${serverMajor} cannot restore pg_dump ${pgDumpMajor}'s SET transaction_timeout`);
          }
        }
      } finally {
        await probe.end();
      }
      expect(path.isAbsolute(socketDir)).toBe(true);
      const url = new URL(tcpUrl);
      url.hostname = "127.0.0.2";
      url.searchParams.set("host", socketDir);
      const sourceUrl = url.toString();
      const targetUrl = await createSiblingDatabase(sourceUrl, "socket_restore_target");
      const source = createDb(sourceUrl, { connectTimeoutSeconds: 2 }).$client;
      const target = createDb(targetUrl, { connectTimeoutSeconds: 2 }).$client;
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      try {
        if (!native) {
          const missingTools = createTempDir("paperclip-no-native-tools-");
          process.env.PAPERCLIP_PG_DUMP_PATH = path.join(missingTools, "pg_dump");
          process.env.PAPERCLIP_PSQL_PATH = path.join(missingTools, "psql");
        }
        const [connection] = await source`SELECT inet_server_addr() AS address`;
        expect(connection.address).toBeNull();
        expect(await getPostgresDataDirectory(sourceUrl)).toBe(await getPostgresDataDirectory(tcpUrl));
        await source`CREATE TABLE socket_probe (value text NOT NULL)`;
        await source`INSERT INTO socket_probe VALUES ('socket-backup-fixture')`;
        const backup = await runDatabaseBackup({
          connectionString: sourceUrl,
          backupDir: createTempDir("paperclip-socket-backup-"),
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          backupEngine,
        });
        const dump = gunzipSync(fs.readFileSync(backup.backupFile)).toString("utf8");
        expect(dump).toContain(native ? "-- PostgreSQL database dump" : "-- Paperclip database backup");
        await runDatabaseRestore({ connectionString: targetUrl, backupFile: backup.backupFile });
        const [restored] = await target`SELECT value FROM socket_probe`;
        expect(restored.value).toBe("socket-backup-fixture");
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await closeRegisteredClients(sourceUrl);
      }
    },
  );
});
