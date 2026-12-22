import type { Auth } from "../auth.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { ipKey, type Limiter, type LimitName } from "../limits.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";
import type { Reservations } from "./files.ts";

export interface Settings {
    /** Shown on the app's pages and in emails. */
    name: string;
    filesDir: string;
    /** Uploads are written here first; it must be on the same disk as filesDir to move quickly. */
    tmpDir: string;
    maxPhotoBytes: number;
    maxVideoBytes: number;
    maxVideoSeconds: number;
    /** Photos and videos waiting for review in one space, at most; new ones wait until then. */
    maxPendingBytes: number;
    /** Uploads stop while the disk has less free space than this. */
    minFreeBytes: number;
    /**
     * A file outside the database listing deleted testimonials and spaces by ID and creation
     * time (nothing personal), so a restore from an older backup can delete them again.
     */
    erasureLog?: string | null;
}

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links in emails, embeds and exports. */
    baseUrl: string;
    now: () => number;
    settings: Settings;
    /** Room held for public submissions while their files arrive. */
    reserved: Reservations;
    log: (message: string) => void;
}

/** Who is calling. The local CLI is the operator and may do anything. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; via: "session" | "token" };

export interface UserRow {
    id: number;
    email: string;
    name: string;
    admin: number;
    password_hash: string | null;
    totp_secret: string | null;
    totp_pending: string | null;
    totp_last_step: number;
    disabled: number;
    created_at: number;
}

export interface Viewer {
    principal: Principal;
    user: UserRow | null;
    ip: string;
    /** Work to do once the change is committed (removing files, for example). */
    after: (() => Promise<void>)[];
}

export type P = Record<string, unknown>;

export const isOperator = (v: Viewer) => v.principal.kind === "operator";
export const isAdmin = (v: Viewer) => isOperator(v) || v.user?.admin === 1;

/** Who did it, for the audit log. */
export function actor(v: Viewer): string {
    if (v.principal.kind === "operator") return "operator";
    if (v.user) return `user:${v.user.email}`;
    return `ip:${v.ip}`;
}

/**
 * One line in the audit log. Subjects and details hold IDs and counts, never what a customer
 * wrote or their name, so deleting a testimonial leaves nothing personal behind here.
 */
export function audit(
    ctx: Ctx,
    who: string,
    action: string,
    subject: unknown = "",
    detail: unknown = "",
) {
    ctx.db.run(
        "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $actor, $action, $subject, $detail)",
        {
            at: ctx.now(),
            actor: who,
            action,
            subject: String(subject),
            detail: typeof detail === "string" ? detail : JSON.stringify(detail),
        },
    );
}

/** Rate limits apply to everyone except the local CLI. */
export function limit(ctx: Ctx, v: Viewer, name: LimitName, key?: string): void {
    if (isOperator(v)) return;
    ctx.limiter.take(name, key ?? (v.user ? `user:${v.user.id}` : ipKey(v.ip)));
}

export const iso = (ms: number | null | undefined) =>
    ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number): string {
    const s = cleanText(String(value ?? ""));
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

/** A date such as 2026-03-01 (or a full ISO time) as milliseconds. */
export function date(value: unknown, field: string): number {
    const s = String(value ?? "").trim();
    const ms = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(s)
        ? Date.parse(s)
        : Number.NaN;
    if (!Number.isFinite(ms)) throw badRequest(`${field} must be a date such as 2026-03-01`);
    return ms;
}

/** An http or https link with no credentials in it, or null when empty. */
export function webLink(value: unknown, field: string): string | null {
    const s = String(value ?? "").trim();
    if (s === "") return null;
    if (s.length > 2000) throw badRequest(`${field} must be at most 2000 characters`);
    let url: URL;
    try {
        url = new URL(s);
    } catch {
        throw badRequest(`${field} must be a full link starting with https://`);
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
        throw badRequest(`${field} must be an http or https link without a user name`);
    return url.href;
}

/** Tag names from "launch, pricing": trimmed, without repeats, at most 20 of 40 characters. */
export function tagNames(value: unknown): string[] {
    const out: string[] = [];
    for (const part of String(value ?? "").split(",")) {
        const name = cleanLine(part).toLowerCase();
        if (name === "") continue;
        if (name.length > 40) throw badRequest("a tag must be at most 40 characters");
        if (!out.includes(name)) out.push(name);
    }
    if (out.length > 20) throw badRequest("at most 20 tags");
    return out;
}

// --- spaces and roles ----------------------------------------------------------------------

export type Role = "viewer" | "editor" | "owner";
const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export interface SpaceRow {
    id: number;
    slug: string;
    name: string;
    headline: string;
    prompt: string;
    thanks: string;
    accent: string;
    logo_file_id: number | null;
    collect_photo: number;
    collect_video: number;
    confirm_email: number;
    public_wall: number;
    embed_origins: string;
    created_at: number;
}

/** The caller's role in a space: the operator owns everything; non-members have none. */
export function roleIn(ctx: Ctx, v: Viewer, spaceId: number): Role | null {
    if (isOperator(v)) return "owner";
    if (v.user === null) return null;
    return (
        ctx.db.get<{ role: Role }>(
            "SELECT role FROM members WHERE space_id = $s AND user_id = $u",
            {
                s: spaceId,
                u: v.user.id,
            },
        )?.role ?? null
    );
}

/**
 * Checks the caller's role in a space. Non-members get "not found", the same answer as for a
 * space that doesn't exist, so slugs and IDs reveal nothing.
 */
export function need(ctx: Ctx, v: Viewer, spaceId: number, role: Role, what = "not found"): Role {
    const have = roleIn(ctx, v, spaceId);
    if (have === null) throw notFound(what);
    if (RANK[have] < RANK[role]) throw forbidden(`this needs the ${role} role in the space`);
    return have;
}

export function spaceBySlug(ctx: Ctx, slug: unknown): SpaceRow | undefined {
    return ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE slug = $s", { s: String(slug ?? "") });
}

/** A space the caller has at least `role` in. */
export function space(ctx: Ctx, v: Viewer, slug: unknown, role: Role): SpaceRow {
    const row = spaceBySlug(ctx, slug);
    if (row === undefined) throw notFound("no such space");
    need(ctx, v, row.id, role, "no such space");
    return row;
}

/** Loads a row that belongs to a space and checks the caller's role there. */
export function owned<T extends { space_id: number }>(
    ctx: Ctx,
    v: Viewer,
    sql: string,
    id: unknown,
    role: Role,
    what: string,
): T {
    const row = ctx.db.get<T>(sql, { id: Number(id) });
    if (row === undefined) throw notFound(`no such ${what}`);
    need(ctx, v, row.space_id, role, `no such ${what}`);
    return row;
}

export function requireUser(v: Viewer): number {
    if (v.user === null) throw new ApiError(401, "sign in first");
    return v.user.id;
}
