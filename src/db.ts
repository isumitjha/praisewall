import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// node:sqlite is still marked experimental in Node 24 and 26; this module is the only place
// that touches it. Photos and videos live in the files directory; the database holds everything
// else and is the only copy of the signing key.

export const APP_ID = "praisewall";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    admin INTEGER NOT NULL DEFAULT 0,
    -- NULL until the user sets a password and an authenticator; until then they sign in with
    -- one-time links sent by email.
    password_hash TEXT,
    totp_secret TEXT,
    totp_pending TEXT,
    -- The last 30-second step a code was accepted for, so a code works only once.
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS magic_links (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
-- One space per product: its own collection page, inbox, wall and embeds.
CREATE TABLE IF NOT EXISTS spaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    headline TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    thanks TEXT NOT NULL DEFAULT '',
    accent TEXT NOT NULL DEFAULT '#2b5fd9',
    logo_file_id INTEGER REFERENCES files (id) ON DELETE SET NULL,
    collect_photo INTEGER NOT NULL DEFAULT 1,
    collect_video INTEGER NOT NULL DEFAULT 1,
    confirm_email INTEGER NOT NULL DEFAULT 0,
    public_wall INTEGER NOT NULL DEFAULT 1,
    -- JSON array of origins (https://www.example.com) allowed to frame the embeds.
    embed_origins TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
    space_id INTEGER NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
    -- Owners and editors get an email when a testimonial reaches the inbox, unless they turn it off.
    inbox_emails INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (space_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members (user_id);
CREATE TABLE IF NOT EXISTS testimonials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id INTEGER NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
    -- unconfirmed: waiting for the email confirmation link; never shown in the inbox by default.
    status TEXT NOT NULL CHECK (status IN ('unconfirmed', 'pending', 'approved', 'rejected')),
    featured INTEGER NOT NULL DEFAULT 0,
    rating INTEGER CHECK (rating BETWEEN 1 AND 5),
    name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    email TEXT,
    -- What the customer wrote, never changed. Walls show display_text when an editor set one.
    text TEXT NOT NULL DEFAULT '',
    display_text TEXT,
    photo_file_id INTEGER REFERENCES files (id) ON DELETE SET NULL,
    video_file_id INTEGER REFERENCES files (id) ON DELETE SET NULL,
    -- Permission to publish: when, and the exact words agreed to (or how an editor got it).
    consent TEXT NOT NULL DEFAULT 'none' CHECK (consent IN ('none', 'given', 'withdrawn')),
    consent_at INTEGER,
    consent_text TEXT,
    permission_requested_at INTEGER,
    source TEXT NOT NULL DEFAULT 'form',
    source_url TEXT,
    external_id TEXT,
    given_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (status != 'approved' OR consent = 'given')
);
CREATE INDEX IF NOT EXISTS testimonials_space ON testimonials (space_id, status, featured);
CREATE UNIQUE INDEX IF NOT EXISTS testimonials_external ON testimonials (space_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY,
    space_id INTEGER NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    UNIQUE (space_id, name)
);
CREATE TABLE IF NOT EXISTS testimonial_tags (
    testimonial_id INTEGER NOT NULL REFERENCES testimonials (id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
    PRIMARY KEY (testimonial_id, tag_id)
);
CREATE INDEX IF NOT EXISTS testimonial_tags_tag ON testimonial_tags (tag_id);
-- Photos, videos and logos. Stored under generated names; served only by key.
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id INTEGER NOT NULL REFERENCES spaces (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('photo', 'video', 'logo')),
    key TEXT NOT NULL UNIQUE,
    location TEXT NOT NULL,
    -- Worked out from the file's bytes, never from its name or the uploader's claim.
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    created_at INTEGER NOT NULL
);
-- Form tokens already used, until they would have expired anyway: each sends one submission.
CREATE TABLE IF NOT EXISTS used_form_tokens (
    nonce TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
-- One-time links sent to customers: confirm an email address, or give permission again.
CREATE TABLE IF NOT EXISTS customer_links (
    token_hash TEXT PRIMARY KEY,
    testimonial_id INTEGER NOT NULL REFERENCES testimonials (id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('confirm', 'permission')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE INDEX IF NOT EXISTS customer_links_testimonial ON customer_links (testimonial_id);
-- Files of deleted testimonials and spaces still to be removed from disk (retried until done).
CREATE TABLE IF NOT EXISTS file_removals (
    id INTEGER PRIMARY KEY,
    location TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY,
    -- Emails about a testimonial go with it when it is deleted, sent or not.
    testimonial_id INTEGER REFERENCES testimonials (id) ON DELETE CASCADE,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    send_after INTEGER NOT NULL,
    sent_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
);
`;

export type Params = Record<string, SQLInputValue>;

/** A SQLite database with statement caching and nestable transactions. */
export class Db {
    readonly sql: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private depth = 0;

    constructor(path: string) {
        this.sql = new DatabaseSync(path);
        // secure_delete overwrites deleted content instead of leaving it in free pages, so a
        // deleted testimonial can't be read back from the file.
        this.sql.exec(
            "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;",
        );
        if (path !== ":memory:") {
            // It holds customers' names and emails and the signing key: owner only. SQLite
            // gives its WAL and shared-memory files the same permissions.
            chmodSync(path, 0o600);
            this.sql.exec("PRAGMA journal_mode = WAL;");
        }
        this.sql.exec(SCHEMA);
        // Databases made by 0.1.0 (and backups of them) get the columns added since.
        const members = this.all<{ name: string }>("SELECT name FROM pragma_table_info('members')");
        if (!members.some((c) => c.name === "inbox_emails"))
            this.sql.exec("ALTER TABLE members ADD COLUMN inbox_emails INTEGER NOT NULL DEFAULT 1");
        const app = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'app'");
        if (app === undefined) {
            this.run("INSERT INTO meta (key, value) VALUES ('app', $app), ('schema', '1')", {
                app: APP_ID,
            });
        } else if (app.value !== APP_ID) {
            throw new Error(`${path} belongs to another application`);
        }
        if (this.meta("secret") === null) this.setMeta("secret", randomBytes(32).toString("hex"));
    }

    private prepare(sql: string): StatementSync {
        let stmt = this.statements.get(sql);
        if (stmt === undefined) {
            stmt = this.sql.prepare(sql);
            // Queries with optional filters share one parameter object; unused names are fine.
            stmt.setAllowUnknownNamedParameters(true);
            this.statements.set(sql, stmt);
        }
        return stmt;
    }

    get<T>(sql: string, params: Params = {}): T | undefined {
        return this.prepare(sql).get(params) as T | undefined;
    }

    all<T>(sql: string, params: Params = {}): T[] {
        return this.prepare(sql).all(params) as T[];
    }

    run(sql: string, params: Params = {}): { changes: number; id: number } {
        const r = this.prepare(sql).run(params);
        return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
    }

    meta(key: string): string | null {
        return (
            this.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })
                ?.value ?? null
        );
    }

    setMeta(key: string, value: string): void {
        this.run(
            "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            { key, value },
        );
    }

    /** Writes the WAL back into the database file and empties it, so deleted data leaves it too. */
    checkpoint(): void {
        this.sql.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }

    get inTransaction(): boolean {
        return this.depth > 0;
    }

    /** Runs `fn` in a transaction (a savepoint when nested): all of it happens or none of it. */
    tx<T>(fn: () => T): T {
        return this.scoped(fn, false);
    }

    /** Runs `fn` and then undoes every change it made: a dry run with real validation. */
    rollback<T>(fn: () => T): T {
        return this.scoped(fn, true);
    }

    private scoped<T>(fn: () => T, undo: boolean): T {
        const name = `sp${this.depth}`;
        this.sql.exec(this.depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
        this.depth++;
        let result: T;
        try {
            result = fn();
            if (result instanceof Promise) throw new Error("a transaction can't wait for I/O");
        } catch (err) {
            this.depth--;
            this.abort(name);
            throw err;
        }
        this.depth--;
        if (undo) {
            this.abort(name);
            return result;
        }
        try {
            this.sql.exec(this.depth === 0 ? "COMMIT" : `RELEASE ${name}`);
        } catch (err) {
            if (this.sql.isTransaction) this.abort(name);
            throw err;
        }
        return result;
    }

    private abort(name: string): void {
        if (this.depth === 0) this.sql.exec("ROLLBACK");
        else this.sql.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    }

    close(): void {
        this.statements.clear();
        this.sql.close();
    }
}
