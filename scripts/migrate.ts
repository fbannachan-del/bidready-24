import { getDb } from "../lib/db";
import { migrateAutonomySchema } from "../lib/autonomy-migrations";
import { assertSchemaReady } from "../lib/schema-readiness";

const db = getDb();

console.log("Running migrations...");

// Core tables for MVP concierge

db.exec(`
  -- Projects / Orders
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    order_type TEXT NOT NULL CHECK (order_type IN ('preflight', 'complete')),
    amount_pence INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'GBP',
    status TEXT NOT NULL DEFAULT 'created' CHECK (status IN (
      'created', 'paid', 'awaiting_intake', 'awaiting_files', 'processing',
      'review_required', 'ready', 'delivered', 'failed', 'refunded', 'deletion_requested'
    )),
    secure_token TEXT NOT NULL UNIQUE,
    token_expires_at TEXT NOT NULL,
    token_revoked INTEGER NOT NULL DEFAULT 0,
    buyer_name TEXT,
    tender_title TEXT,
    deadline TEXT,
    portal TEXT,
    company_name TEXT,
    company_website TEXT,
    companies_house TEXT,
    intake_json TEXT,           -- structured questionnaire answers
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    delivered_at TEXT,
    retention_days INTEGER DEFAULT 30
  );

  CREATE INDEX IF NOT EXISTS idx_projects_token ON projects(secure_token);
  CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);

  -- Payments (Stripe)
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    stripe_payment_intent TEXT,
    stripe_checkout_session TEXT,
    amount_pence INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL,
    raw_event TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_payments_project ON payments(project_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_checkout_session ON payments(stripe_checkout_session) WHERE stripe_checkout_session IS NOT NULL;

  CREATE TABLE IF NOT EXISTS support_requests (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    project_ref TEXT,
    message TEXT NOT NULL,
    ip_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'resolved', 'spam')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Uploaded files (immutable originals)
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    original_name TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    page_count INTEGER,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at TEXT,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id);

  -- Extracted text fragments with provenance (for citations)
  CREATE TABLE IF NOT EXISTS fragments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    page_or_location TEXT,      -- "p.3", "Section 4.2", "Sheet: Pricing!B12"
    section TEXT,
    text TEXT NOT NULL,
    char_start INTEGER,
    char_end INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_fragments_project ON fragments(project_id);

  -- Structured requirements (versioned schema v1)
  CREATE TABLE IF NOT EXISTS requirements (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('mandatory', 'scored', 'attachment', 'instruction', 'deadline')),
    title TEXT NOT NULL,
    verbatim_excerpt TEXT,
    normalized_requirement TEXT NOT NULL,
    document_id TEXT,           -- file id or name
    page_or_location TEXT,
    mandatory INTEGER NOT NULL DEFAULT 1,
    evaluation_weight REAL,
    response_limit TEXT,
    customer_status TEXT NOT NULL DEFAULT 'uncertain' CHECK (customer_status IN ('met', 'not_met', 'uncertain', 'missing')),
    confidence REAL NOT NULL DEFAULT 0.0,
    review_required INTEGER NOT NULL DEFAULT 1,
    matched_evidence_ids TEXT,  -- JSON array
    notes TEXT,                 -- JSON array of notes
    source TEXT,                -- 'extracted' | 'admin' | 'stub'
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_requirements_project ON requirements(project_id);

  -- Questions
  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    identifier TEXT,
    section TEXT,
    question_text TEXT NOT NULL,
    response_type TEXT,
    word_limit INTEGER,
    scoring_weight REAL,
    evaluation_guidance TEXT,
    source_location TEXT,
    review_required INTEGER DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_questions_project ON questions(project_id);

  -- Deadlines
  CREATE TABLE IF NOT EXISTS deadlines (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    label TEXT NOT NULL,
    datetime TEXT NOT NULL,
    description TEXT,
    source_location TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Attachments register
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    required_name TEXT,
    format TEXT,
    signer TEXT,
    owner TEXT,
    status TEXT DEFAULT 'missing',
    source_location TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Evidence (from intake + evidence uploads)
  CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,         -- 'intake' | 'file' | 'admin'
    title TEXT,
    content TEXT,
    source_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Gaps (actionable)
  CREATE TABLE IF NOT EXISTS gaps (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    description TEXT NOT NULL,
    priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    owner TEXT,
    deadline TEXT,
    related_requirement_ids TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Clarification questions (for buyer)
  CREATE TABLE IF NOT EXISTS clarifications (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    question TEXT NOT NULL,
    context TEXT,
    source_location TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Admin reviews / decisions
  CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    actor TEXT NOT NULL,        -- 'admin' or id
    action TEXT NOT NULL,       -- 'edit', 'approve', 'reject', 'mark_uncertain', 'deliver'
    target_type TEXT,
    target_id TEXT,
    before_json TEXT,
    after_json TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Exports / deliveries
  CREATE TABLE IF NOT EXISTS exports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,         -- 'pdf' | 'csv' | 'xlsx' | 'docx' | 'html'
    file_path TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  -- Audit log (who/what changed important things)
  CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT,
    details_json TEXT,
    ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Simple support / contact log (abuse protected)
  CREATE TABLE IF NOT EXISTS support_requests (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    name TEXT,
    email TEXT,
    message TEXT NOT NULL,
    status TEXT DEFAULT 'new',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

function ensureColumn(table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// Upgrade the original concierge support table in place before indexing it.
// Existing installations can have the legacy shape created near the end of
// the core schema block above.
ensureColumn("support_requests", "project_ref", "TEXT");
ensureColumn("support_requests", "ip_hash", "TEXT NOT NULL DEFAULT 'legacy'");
ensureColumn("support_requests", "updated_at", "TEXT");
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_support_requests_created ON support_requests(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_support_requests_ip ON support_requests(ip_hash, created_at);
`);

migrateAutonomySchema(db);

// Self-serve tender watches + project stage alerts
db.exec(`
  CREATE TABLE IF NOT EXISTS tender_watches (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    keyword TEXT NOT NULL DEFAULT 'cleaning',
    region TEXT NOT NULL DEFAULT '',
    sme_only INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    manage_token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_checked_at TEXT,
    last_notified_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tender_watches_active ON tender_watches(active);
  CREATE INDEX IF NOT EXISTS idx_tender_watches_email ON tender_watches(email);

  CREATE TABLE IF NOT EXISTS tender_watch_seen (
    watch_id TEXT NOT NULL,
    tender_fingerprint TEXT NOT NULL,
    title TEXT,
    source_url TEXT,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    notified_at TEXT,
    PRIMARY KEY (watch_id, tender_fingerprint),
    FOREIGN KEY (watch_id) REFERENCES tender_watches(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS project_alert_settings (
    project_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    stages_json TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS alert_deliveries (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    kind TEXT NOT NULL,
    recipient TEXT NOT NULL,
    subject TEXT NOT NULL,
    body_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    meta_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_alert_deliveries_created ON alert_deliveries(created_at DESC);

  -- Customer accounts (passwordless magic-link). Projects still require individual payment.
  CREATE TABLE IF NOT EXISTS customer_accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT,
    access_tier TEXT NOT NULL DEFAULT 'standard' CHECK (access_tier IN ('standard', 'demo_full')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_customer_accounts_email ON customer_accounts(email);

  CREATE TABLE IF NOT EXISTS customer_magic_links (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (account_id) REFERENCES customer_accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_customer_magic_account ON customer_magic_links(account_id);

  CREATE TABLE IF NOT EXISTS project_accounts (
    project_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    linked_at TEXT NOT NULL DEFAULT (datetime('now')),
    link_source TEXT NOT NULL DEFAULT 'claim',
    PRIMARY KEY (project_id, account_id),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (account_id) REFERENCES customer_accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_project_accounts_account ON project_accounts(account_id);
`);

ensureColumn(
  "customer_accounts",
  "access_tier",
  "TEXT NOT NULL DEFAULT 'standard' CHECK (access_tier IN ('standard', 'demo_full'))",
);

// Optional owner pointer on projects (idempotent)
{
  const columns = db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === "owner_account_id")) {
    db.exec(`ALTER TABLE projects ADD COLUMN owner_account_id TEXT`);
  }
}

assertSchemaReady(db);

console.log("Migrations complete.");

// Lightweight migration for future schema versions can be added here as IF NOT EXISTS + ALTERs
