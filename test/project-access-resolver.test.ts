import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const databasePath = join(tmpdir(), `bidready-project-resolver-${process.pid}-${Date.now()}.db`);
const uploadDir = join(tmpdir(), `bidready-project-resolver-up-${process.pid}-${Date.now()}`);
let createProject: typeof import("../lib/projects").createProject;
let getProjectByToken: typeof import("../lib/projects").getProjectByToken;
let resolveAccessibleProject: typeof import("../lib/project-access").resolveAccessibleProject;
let getOrCreateAccount: typeof import("../lib/customer-auth").getOrCreateAccount;
let linkProjectToAccount: typeof import("../lib/customer-auth").linkProjectToAccount;
let closeDb: typeof import("../lib/db").closeDb;
let getDb: typeof import("../lib/db").getDb;

before(async () => {
  process.env.DATABASE_PATH = databasePath;
  process.env.UPLOAD_DIR = uploadDir;
  mkdirSync(uploadDir, { recursive: true });
  await import("../scripts/migrate");
  ({ createProject, getProjectByToken } = await import("../lib/projects"));
  ({ resolveAccessibleProject } = await import("../lib/project-access"));
  ({ getOrCreateAccount, linkProjectToAccount } = await import("../lib/customer-auth"));
  ({ closeDb, getDb } = await import("../lib/db"));
});

after(() => {
  closeDb();
  for (const path of [databasePath, `${databasePath}-shm`, `${databasePath}-wal`]) rmSync(path, { force: true });
  rmSync(uploadDir, { recursive: true, force: true });
});

function expireToken(id: string) {
  getDb().prepare(`UPDATE projects SET token_expires_at = datetime('now', '-1 day') WHERE id = ?`).run(id);
}

describe("session/admin project access resolver", () => {
  it("a logged-in owner keeps access after the token expires, and the token is slid forward", () => {
    const project = createProject({ order_type: "preflight", amount_pence: 0 });
    getDb().prepare(`UPDATE projects SET status = 'paid' WHERE id = ?`).run(project.id);
    const account = getOrCreateAccount("owner@test.invalid");
    linkProjectToAccount(project.id, account.id, "test");
    expireToken(project.id);

    // Token is expired: the public token path fails.
    assert.equal(getProjectByToken(project.secure_token), undefined);
    // A stranger (no session) is denied.
    assert.equal(resolveAccessibleProject(project.secure_token, { accountId: null, isAdmin: false }), null);
    // The owner still gets in.
    const asOwner = resolveAccessibleProject(project.secure_token, { accountId: account.id, isAdmin: false });
    assert.ok(asOwner && asOwner.id === project.id);
    // Sliding expiry: the token is live again after owner access.
    assert.ok(getProjectByToken(project.secure_token));
  });

  it("an admin session opens any non-revoked project past expiry", () => {
    const project = createProject({ order_type: "preflight", amount_pence: 0 });
    expireToken(project.id);
    assert.equal(resolveAccessibleProject(project.secure_token, { accountId: null, isAdmin: false }), null);
    const asAdmin = resolveAccessibleProject(project.secure_token, { accountId: null, isAdmin: true });
    assert.ok(asAdmin && asAdmin.id === project.id);
  });

  it("a non-owner logged-in account is still denied", () => {
    const project = createProject({ order_type: "preflight", amount_pence: 0 });
    expireToken(project.id);
    const stranger = getOrCreateAccount("stranger@test.invalid");
    assert.equal(resolveAccessibleProject(project.secure_token, { accountId: stranger.id, isAdmin: false }), null);
  });

  it("a revoked token is denied even for an admin", () => {
    const project = createProject({ order_type: "preflight", amount_pence: 0 });
    getDb().prepare(`UPDATE projects SET token_revoked = 1 WHERE id = ?`).run(project.id);
    assert.equal(resolveAccessibleProject(project.secure_token, { accountId: null, isAdmin: true }), null);
  });
});
