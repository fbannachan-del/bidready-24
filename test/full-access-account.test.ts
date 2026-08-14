import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const dbPath = join(tmpdir(), `bidready-full-access-${process.pid}-${Date.now()}.db`);
const uploadDir = join(tmpdir(), `bidready-full-access-up-${process.pid}-${Date.now()}`);
const runner = join(tmpdir(), `bidready-full-access-runner-${process.pid}-${Date.now()}.mjs`);

before(() => {
  mkdirSync(uploadDir, { recursive: true });
  const migrate = spawnSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DATABASE_PATH: dbPath, UPLOAD_DIR: uploadDir },
  });
  assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);
});

after(() => {
  for (const path of [dbPath, `${dbPath}-shm`, `${dbPath}-wal`, runner]) rmSync(path, { force: true });
  rmSync(uploadDir, { recursive: true, force: true });
});

test("full-access accounts create only their own audited zero-value projects", () => {
  const authUrl = pathToFileURL(join(root, "lib/customer-auth.ts")).href;
  const checkoutUrl = pathToFileURL(join(root, "app/api/checkout/route.ts")).href;
  const accountMeUrl = pathToFileURL(join(root, "app/api/account/me/route.ts")).href;
  const projectAlertsUrl = pathToFileURL(join(root, "app/api/alerts/project/[token]/route.ts")).href;
  const adminAccessUrl = pathToFileURL(join(root, "app/admin/accounts/access/route.ts")).href;
  const adminAuthUrl = pathToFileURL(join(root, "lib/admin-auth.ts")).href;
  const projectsUrl = pathToFileURL(join(root, "lib/projects.ts")).href;
  const projectAccessUrl = pathToFileURL(join(root, "lib/project-access.ts")).href;
  const dbUrl = pathToFileURL(join(root, "lib/db.ts")).href;
  const nextServerUrl = pathToFileURL(join(root, "node_modules/next/server.js")).href;
  writeFileSync(runner, `
process.env.DATABASE_PATH = ${JSON.stringify(dbPath)};
process.env.UPLOAD_DIR = ${JSON.stringify(uploadDir)};
process.env.NODE_ENV = "production";
process.env.CUSTOMER_SESSION_SECRET = "full-access-test-secret-with-more-than-32-characters";
process.env.ADMIN_PASSWORD = "full-access-admin-password";
process.env.ADMIN_SESSION_SECRET = "full-access-admin-session-secret";
process.env.APP_URL = "https://www.bidready24.com";
delete process.env.STRIPE_SECRET_KEY;
delete process.env.ALLOW_SIMULATED_CHECKOUT;

const { NextRequest } = await import(${JSON.stringify(nextServerUrl)});
const auth = await import(${JSON.stringify(authUrl)});
const { POST } = await import(${JSON.stringify(checkoutUrl)});
const { GET: getAccount } = await import(${JSON.stringify(accountMeUrl)});
const { GET: getProjectAlerts, PUT: putProjectAlerts } = await import(${JSON.stringify(projectAlertsUrl)});
const { POST: updateCustomerAccess } = await import(${JSON.stringify(adminAccessUrl)});
const adminAuth = await import(${JSON.stringify(adminAuthUrl)});
const projects = await import(${JSON.stringify(projectsUrl)});
const projectAccess = await import(${JSON.stringify(projectAccessUrl)});
const { getDb } = await import(${JSON.stringify(dbUrl)});
const db = getDb();

function must(condition, message) { if (!condition) throw new Error(message); }
function projectCount() { return db.prepare("SELECT COUNT(*) AS count FROM projects").get().count; }
function request(body, cookie, origin = "https://www.bidready24.com") {
  return new NextRequest("https://www.bidready24.com/api/checkout", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      ...(cookie ? { cookie: auth.CUSTOMER_SESSION_COOKIE + "=" + cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}
function adminRequest(accountId, accessTier, cookieName, cookie, origin = "https://www.bidready24.com") {
  return new NextRequest("https://www.bidready24.com/admin/accounts/access", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin,
      ...(cookie ? { cookie: cookieName + "=" + cookie } : {}),
    },
    body: new URLSearchParams({ account_id: accountId, access_tier: accessTier }),
  });
}

const entitled = auth.getOrCreateAccount("demo-owner@example.com");
const ordinary = auth.getOrCreateAccount("ordinary@example.com");
must(entitled.access_tier === "standard", "new accounts default to standard");
const customerSecret = process.env.CUSTOMER_SESSION_SECRET;
delete process.env.CUSTOMER_SESSION_SECRET;
let missingProductionSecretRejected = false;
try { auth.createCustomerSessionToken({ accountId: entitled.id }); } catch { missingProductionSecretRejected = true; }
process.env.CUSTOMER_SESSION_SECRET = customerSecret;
must(missingProductionSecretRejected, "production customer sessions require a dedicated secret");
const entitledSession = auth.createCustomerSessionToken({ accountId: entitled.id });
const ordinarySession = auth.createCustomerSessionToken({ accountId: ordinary.id });
const adminSession = adminAuth.createAdminSessionToken({
  password: process.env.ADMIN_PASSWORD,
  sessionSecret: process.env.ADMIN_SESSION_SECRET,
});

const customerGrantAttempt = await updateCustomerAccess(adminRequest(
  ordinary.id,
  "demo_full",
  auth.CUSTOMER_SESSION_COOKIE,
  ordinarySession,
));
must(customerGrantAttempt.status === 403, "customer session cannot grant access");
must(auth.getAccountById(ordinary.id).access_tier === "standard", "customer attempt did not mutate tier");

const crossOriginGrant = await updateCustomerAccess(adminRequest(
  entitled.id,
  "demo_full",
  adminAuth.ADMIN_SESSION_COOKIE,
  adminSession,
  "https://evil.example",
));
must(crossOriginGrant.status === 403, "cross-origin admin grant denied");
must(auth.getAccountById(entitled.id).access_tier === "standard", "cross-origin attempt did not mutate tier");

for (const accessTier of ["demo_full", "standard", "demo_full"]) {
  const response = await updateCustomerAccess(adminRequest(
    entitled.id,
    accessTier,
    adminAuth.ADMIN_SESSION_COOKIE,
    adminSession,
  ));
  must(response.status === 303, "admin access update redirects after success");
  must(auth.getAccountById(entitled.id).access_tier === accessTier, "admin grant/revoke persisted");
  if (accessTier === "standard") {
    const beforeRevokedAttempt = projectCount();
    const revokedAttempt = await POST(request({ order_type: "preflight", access_mode: "demo_full" }, entitledSession));
    must(revokedAttempt.status === 403, "revocation immediately blocks the already-issued customer session");
    must(projectCount() === beforeRevokedAttempt, "revoked demo request never falls through to paid checkout or creates a shell");
  }
}
must(
  db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE entity_id = ? AND action = 'customer_access_tier_changed'").get(entitled.id).count === 3,
  "each admin grant/revoke is audited",
);
const invalidUpdate = await updateCustomerAccess(adminRequest(
  entitled.id,
  "super_admin",
  adminAuth.ADMIN_SESSION_COOKIE,
  adminSession,
));
must(invalidUpdate.status === 303 && invalidUpdate.headers.get("location").endsWith("access=not_found"), "invalid access tier rejected");
must(auth.getAccountById(entitled.id).access_tier === "demo_full", "invalid update did not mutate tier");
const accountResponse = await getAccount(new NextRequest("https://www.bidready24.com/api/account/me", {
  headers: { cookie: auth.CUSTOMER_SESSION_COOKIE + "=" + entitledSession },
}));
must(accountResponse.status === 200 && (await accountResponse.json()).account.full_access === true, "account API exposes the active demo entitlement");

const beforeSpoofs = projectCount();
for (const [label, req] of [
  ["body-email spoof", request({ order_type: "preflight", account_email: entitled.email })],
  ["other account spoof", request({ order_type: "preflight", account_email: entitled.email }, ordinarySession)],
  ["tampered cookie", request({ order_type: "preflight" }, entitledSession.slice(0, -1) + "x")],
]) {
  const response = await POST(req);
  must(response.status === 503, label + " should remain on the ordinary unavailable-checkout path");
}
must(projectCount() === beforeSpoofs, "spoof attempts created no project shells");
for (const [label, req, expectedStatus] of [
  ["signed-out demo intent", request({ order_type: "preflight", access_mode: "demo_full" }), 401],
  ["ordinary-account demo intent", request({ order_type: "preflight", access_mode: "demo_full" }, ordinarySession), 403],
  ["tampered-session demo intent", request({ order_type: "preflight", access_mode: "demo_full" }, entitledSession.slice(0, -1) + "x"), 401],
]) {
  const response = await POST(req);
  must(response.status === expectedStatus, label + " fails closed before checkout");
}
must(projectCount() === beforeSpoofs, "failed demo intents created no project shells");

const crossOrigin = await POST(request({ order_type: "preflight", access_mode: "demo_full" }, entitledSession, "https://evil.example"));
must(crossOrigin.status === 403, "cross-origin full-access request denied");
must(projectCount() === beforeSpoofs, "cross-origin request created no project");

let demoProjectToken = "";
for (const orderType of ["preflight", "complete"]) {
  const response = await POST(request({ order_type: orderType, access_mode: "demo_full" }, entitledSession));
  must(response.status === 200, orderType + " full-access request succeeded");
  must(response.headers.get("cache-control") === "private, no-store, max-age=0", "response is private and uncached");
  const body = await response.json();
  must(body.ok === true && body.full_access === true, "response identifies full access");
  must(typeof body.url === "string" && body.url.startsWith("/project/"), "response has workspace URL");
  if (!demoProjectToken) demoProjectToken = body.url.split("/").at(-1);

  const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(body.project_id);
  must(row.order_type === orderType, "order type preserved");
  must(row.amount_pence === 0 && row.status === "paid", "workspace is zero-value and unlocked");
  const link = db.prepare("SELECT * FROM project_accounts WHERE project_id = ?").get(body.project_id);
  must(link.account_id === entitled.id && link.link_source === "demo_full", "workspace linked only to entitled account");
  must(db.prepare("SELECT COUNT(*) AS count FROM payments WHERE project_id = ?").get(body.project_id).count === 0, "no fake payment row");
  must(db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE project_id = ? AND action = 'full_access_project_created'").get(body.project_id).count === 1, "distinct audit event recorded");
}

const demoProject = db.prepare("SELECT id FROM projects WHERE secure_token = ?").get(demoProjectToken);
const ownerCookie = auth.CUSTOMER_SESSION_COOKIE + "=" + entitledSession;
db.prepare("UPDATE projects SET token_expires_at = datetime('now', '-1 day') WHERE id = ?").run(demoProject.id);
const alertsRead = await getProjectAlerts(
  new NextRequest("https://www.bidready24.com/api/alerts/project/" + demoProjectToken, { headers: { cookie: ownerCookie } }),
  { params: Promise.resolve({ token: demoProjectToken }) },
);
must(alertsRead.status === 200, "owner can read alert settings after the project token expires");
db.prepare("UPDATE projects SET token_expires_at = datetime('now', '-1 day') WHERE id = ?").run(demoProject.id);
const alertsWrite = await putProjectAlerts(
  new NextRequest("https://www.bidready24.com/api/alerts/project/" + demoProjectToken, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ email: entitled.email, stages: ["ready"], active: true }),
  }),
  { params: Promise.resolve({ token: demoProjectToken }) },
);
must(alertsWrite.status === 200, "owner can update alert settings after the project token expires");

const foreignPaid = projects.createProject({ order_type: "complete", amount_pence: 34900 });
db.prepare("UPDATE projects SET status = 'paid', token_expires_at = datetime('now', '-1 day') WHERE id = ?").run(foreignPaid.id);
must(
  projectAccess.resolveAccessibleProject(foreignPaid.secure_token, { accountId: entitled.id, isAdmin: false }) === null,
  "full access cannot open another owner's expired project",
);

const unpaid = projects.createProject({ order_type: "preflight", amount_pence: 14900 });
must(auth.claimProjectForAccount(auth.getAccountById(entitled.id), unpaid.id).ok === false, "full access cannot claim an arbitrary unpaid project");

db.exec("CREATE TRIGGER fail_demo_link BEFORE INSERT ON project_accounts WHEN NEW.link_source = 'demo_full' BEGIN SELECT RAISE(ABORT, 'forced link failure'); END");
const beforeFailure = projectCount();
let rolledBack = false;
try { auth.createFullAccessProjectForAccount(entitled.id, "preflight"); } catch { rolledBack = true; }
must(rolledBack, "forced link failure surfaced");
must(projectCount() === beforeFailure, "failed creation rolled back its project shell");
db.exec("DROP TRIGGER fail_demo_link");

const existingDemoProjects = db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE actor = ? AND action = 'full_access_project_created'").get(entitled.id).count;
for (let index = existingDemoProjects; index < auth.FULL_ACCESS_PROJECTS_PER_HOUR; index += 1) {
  must(auth.createFullAccessProjectForAccount(entitled.id, "preflight"), "creation below the hourly safety limit succeeds");
}
const beforeRateLimit = projectCount();
const limitedResponse = await POST(request({ order_type: "preflight", access_mode: "demo_full" }, entitledSession));
must(limitedResponse.status === 429 && limitedResponse.headers.get("retry-after") === "3600", "hourly creation limit is enforced");
must(projectCount() === beforeRateLimit, "rate-limited request creates no project shell");

console.log(JSON.stringify({ ok: true }));
`);

  const result = spawnSync(process.execPath, ["--import", "tsx", runner], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DATABASE_PATH: dbPath, UPLOAD_DIR: uploadDir },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.trim().split("\n").findLast((entry) => entry.startsWith("{"));
  assert.equal(JSON.parse(line || "{}").ok, true);
});
