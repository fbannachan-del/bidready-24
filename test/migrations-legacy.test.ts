import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

const databasePath = join(tmpdir(), `bidready-legacy-migration-${process.pid}-${Date.now()}.db`);

before(() => {
  const legacy = new Database(databasePath);
  legacy.exec(`
    CREATE TABLE support_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      name TEXT,
      email TEXT,
      message TEXT NOT NULL,
      status TEXT DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE customer_accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_login_at TEXT
    );
    INSERT INTO customer_accounts (id, email) VALUES ('acct_legacy00000000000000', 'legacy@example.com');
  `);
  legacy.close();
});

after(async () => {
  const { closeDb } = await import("../lib/db");
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${databasePath}${suffix}`, { force: true });
});

test("upgrades the legacy support table before creating new indexes", async () => {
  process.env.DATABASE_PATH = databasePath;
  await import("../scripts/migrate");
  const { getDb } = await import("../lib/db");
  const db = getDb();
  const columns = db.prepare(`PRAGMA table_info(support_requests)`).all() as Array<{ name: string }>;
  assert.ok(columns.some((item) => item.name === "project_ref"));
  assert.ok(columns.some((item) => item.name === "ip_hash"));
  assert.ok(columns.some((item) => item.name === "updated_at"));
  const indexes = db.prepare(`PRAGMA index_list(support_requests)`).all() as Array<{ name: string }>;
  assert.ok(indexes.some((item) => item.name === "idx_support_requests_ip"));
  const accountColumns = db.prepare(`PRAGMA table_info(customer_accounts)`).all() as Array<{ name: string }>;
  assert.ok(accountColumns.some((item) => item.name === "access_tier"));
  assert.equal(
    (db.prepare(`SELECT access_tier FROM customer_accounts WHERE id = 'acct_legacy00000000000000'`).get() as { access_tier: string }).access_tier,
    "standard",
  );
  assert.deepEqual(db.prepare(`PRAGMA foreign_key_check`).all(), []);

  const { inspectSchemaReadiness } = await import("../lib/schema-readiness");
  assert.deepEqual(inspectSchemaReadiness(db), { ready: true, missingTables: [], missingColumns: [] });
  const { listProjectsForAdmin } = await import("../lib/projects");
  const { listSupportRequests } = await import("../lib/support");
  assert.deepEqual(listProjectsForAdmin(), []);
  assert.deepEqual(listSupportRequests(), []);
});
