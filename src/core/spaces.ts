import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { SLUG, slugify } from "../text.ts";
import {
    actor,
    audit,
    type Ctx,
    email,
    isAdmin,
    iso,
    line,
    type P,
    type Role,
    requireUser,
    roleIn,
    type SpaceRow,
    space,
    text,
    type Viewer,
} from "./context.ts";
import {
    type Checked,
    dropFiles,
    fileUrl,
    insertFile,
    moveIntoStorage,
    type TempFile,
    unstore,
} from "./files.ts";
import { eraseFiles, eraseTestimonials, logErasure } from "./testimonials.ts";
import { inviteUser } from "./users.ts";

export const ACCENT = /^#[0-9a-f]{6}$/;

export function embedOrigins(s: SpaceRow): string[] {
    try {
        const list = JSON.parse(s.embed_origins) as unknown;
        return Array.isArray(list) ? list.filter((o) => typeof o === "string") : [];
    } catch {
        return [];
    }
}

/** Origins such as https://www.example.com, one per line or comma-separated. */
export function parseOrigins(value: unknown): string[] {
    const out: string[] = [];
    for (const part of String(value ?? "").split(/[\s,]+/)) {
        if (part === "") continue;
        let url: URL;
        try {
            url = new URL(part);
        } catch {
            throw badOrigin(part);
        }
        if (
            (url.protocol !== "https:" && url.protocol !== "http:") ||
            // Hosts may hold characters (";", quotes, commas) that would change a CSP header.
            !/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/.test(url.hostname) ||
            url.username ||
            url.password ||
            url.pathname !== "/" ||
            url.search ||
            url.hash
        )
            throw badOrigin(part);
        if (!out.includes(url.origin)) out.push(url.origin);
    }
    if (out.length > 20) throw badRequest("at most 20 sites may embed a space");
    return out;
}

const badOrigin = (value: string) =>
    badRequest(
        `${value.slice(0, 80)} is not a site address such as https://www.example.com (no path)`,
    );

/** The words a customer agrees to, kept with their testimonial exactly as shown. */
export function consentWording(s: SpaceRow): string {
    const media = [s.collect_photo ? "photo" : "", s.collect_video ? "video" : ""].filter(Boolean);
    const what = ["name", "job title", "company", ...media];
    const list = `${what.slice(0, -1).join(", ")} and ${what.at(-1)}`;
    return `I agree that ${s.name} may publish this testimonial, with my ${list}, on its website and in its marketing. I can ask for it to be removed at any time.`;
}

export function logoUrl(ctx: Ctx, s: SpaceRow): string | null {
    if (s.logo_file_id === null) return null;
    const f = ctx.db.get<{ key: string }>("SELECT key FROM files WHERE id = $id", {
        id: s.logo_file_id,
    });
    return f ? fileUrl(ctx, f.key) : null;
}

export function spaceJson(ctx: Ctx, v: Viewer, s: SpaceRow) {
    const counts = Object.fromEntries(
        ["unconfirmed", "pending", "approved", "rejected"].map((st) => [st, 0]),
    );
    for (const r of ctx.db.all<{ status: string; n: number }>(
        "SELECT status, COUNT(*) AS n FROM testimonials WHERE space_id = $s GROUP BY status",
        { s: s.id },
    ))
        counts[r.status] = r.n;
    return {
        slug: s.slug,
        name: s.name,
        headline: s.headline,
        prompt: s.prompt,
        thanks: s.thanks,
        accent: s.accent,
        logoUrl: logoUrl(ctx, s),
        collectPhoto: s.collect_photo === 1,
        collectVideo: s.collect_video === 1,
        confirmEmail: s.confirm_email === 1,
        publicWall: s.public_wall === 1,
        embedOrigins: embedOrigins(s),
        role: roleIn(ctx, v, s.id),
        inboxEmails:
            ctx.db.get(
                "SELECT 1 FROM members WHERE space_id = $s AND user_id = $u AND role != 'viewer' AND inbox_emails = 1",
                { s: s.id, u: v.user?.id ?? 0 },
            ) !== undefined,
        counts,
        links: {
            collect: `${ctx.baseUrl}/c/${s.slug}`,
            wall: `${ctx.baseUrl}/w/${s.slug}`,
            embed: `${ctx.baseUrl}/embed/${s.slug}`,
            inbox: `${ctx.baseUrl}/s/${s.slug}`,
        },
        createdAt: iso(s.created_at),
    };
}

const bySlug = (ctx: Ctx, slug: string) =>
    ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE slug = $s", { s: slug }) as SpaceRow;

export function listSpaces(ctx: Ctx, v: Viewer, _p: P) {
    const rows =
        v.principal.kind === "operator"
            ? ctx.db.all<SpaceRow>("SELECT * FROM spaces ORDER BY name")
            : ctx.db.all<SpaceRow>(
                  "SELECT s.* FROM spaces s JOIN members m ON m.space_id = s.id WHERE m.user_id = $u ORDER BY s.name",
                  { u: v.user?.id ?? 0 },
              );
    return { spaces: rows.map((s) => spaceJson(ctx, v, s)) };
}

export function getSpace(ctx: Ctx, v: Viewer, p: P) {
    return { space: spaceJson(ctx, v, space(ctx, v, p.space, "viewer")) };
}

export function createSpace(ctx: Ctx, v: Viewer, p: P) {
    if (!isAdmin(v)) throw forbidden("only admins can create spaces");
    const name = line(p.name, "name", 1, 80);
    const slug = p.slug === undefined || p.slug === "" ? slugify(name) : String(p.slug);
    if (!SLUG.test(slug))
        throw badRequest("slug must be lower-case letters, digits and hyphens, at most 40");
    if (ctx.db.get("SELECT 1 FROM spaces WHERE slug = $s", { s: slug }))
        throw conflict(`a space called ${slug} exists already`);
    const { id } = ctx.db.run(
        `INSERT INTO spaces (slug, name, headline, prompt, thanks, created_at)
         VALUES ($slug, $name, $headline, $prompt, $thanks, $now)`,
        {
            slug,
            name,
            headline: `Share your experience with ${name}`,
            prompt: "What problem did it solve for you? What would you tell a friend about it?",
            thanks: "Thank you! We read every testimonial before it appears on our site.",
            now: ctx.now(),
        },
    );
    if (v.user)
        ctx.db.run(
            "INSERT INTO members (space_id, user_id, role, created_at) VALUES ($s, $u, 'owner', $now)",
            { s: id, u: v.user.id, now: ctx.now() },
        );
    audit(ctx, actor(v), "space.create", id);
    return { space: spaceJson(ctx, v, bySlug(ctx, slug)) };
}

export function updateSpace(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "owner");
    const flag = (key: string, current: number) =>
        p[key] === undefined ? current : p[key] === true ? 1 : 0;
    let accent = s.accent;
    if (p.accent !== undefined) {
        accent = String(p.accent).trim().toLowerCase();
        if (!ACCENT.test(accent)) throw badRequest("accent must be a colour such as #2b5fd9");
    }
    ctx.db.run(
        `UPDATE spaces SET name = $name, headline = $headline, prompt = $prompt, thanks = $thanks,
            accent = $accent, collect_photo = $photo, collect_video = $video, confirm_email = $confirm,
            public_wall = $wall, embed_origins = $origins WHERE id = $id`,
        {
            id: s.id,
            name: p.name === undefined ? s.name : line(p.name, "name", 1, 80),
            headline: p.headline === undefined ? s.headline : line(p.headline, "headline", 1, 160),
            prompt: p.prompt === undefined ? s.prompt : text(p.prompt, "prompt", 2000),
            thanks: p.thanks === undefined ? s.thanks : text(p.thanks, "thanks", 1000),
            accent,
            photo: flag("collectPhoto", s.collect_photo),
            video: flag("collectVideo", s.collect_video),
            confirm: flag("confirmEmail", s.confirm_email),
            wall: flag("publicWall", s.public_wall),
            origins:
                p.embedOrigins === undefined
                    ? s.embed_origins
                    : JSON.stringify(parseOrigins(p.embedOrigins)),
        },
    );
    audit(ctx, actor(v), "space.update", s.id);
    return { space: spaceJson(ctx, v, bySlug(ctx, s.slug)) };
}

/** Deletes a space with every testimonial, photo, video and logo in it. */
export function deleteSpace(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "owner");
    const ids = ctx.db
        .all<{ id: number }>("SELECT id FROM testimonials WHERE space_id = $s", { s: s.id })
        .map((r) => r.id);
    const plan = eraseTestimonials(ctx, v, ids, "space.delete", false);
    const files = plan.files + dropFiles(ctx, "space_id = $s", { s: s.id });
    ctx.db.run("DELETE FROM spaces WHERE id = $id", { id: s.id });
    logErasure(ctx, v, [{ kind: "space", id: s.id, created: s.created_at }]);
    audit(ctx, actor(v), "space.delete", s.id, { testimonials: ids.length, files });
    return { deleted: { space: s.slug, testimonials: ids.length, files } };
}

// --- logo ---------------------------------------------------------------------------------------

/** Replaces the space's logo with a checked upload (moved into storage by the caller). */
export async function setLogo(
    ctx: Ctx,
    v: Viewer,
    p: P,
    temp: TempFile,
    checked: Checked,
): Promise<unknown> {
    const s = space(ctx, v, p.space, "owner");
    const location = await moveIntoStorage(ctx, temp, s.id);
    try {
        ctx.db.tx(() => {
            const old = s.logo_file_id;
            const id = insertFile(ctx, s.id, checked, location);
            ctx.db.run("UPDATE spaces SET logo_file_id = $f WHERE id = $id", { f: id, id: s.id });
            if (old !== null) eraseFiles(ctx, v, [old]);
            audit(ctx, actor(v), "space.logo", s.id, { bytes: checked.size });
        });
    } catch (err) {
        await unstore(ctx, location);
        throw err;
    }
    return { space: spaceJson(ctx, v, bySlug(ctx, s.slug)) };
}

export function removeLogo(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "owner");
    if (s.logo_file_id !== null) eraseFiles(ctx, v, [s.logo_file_id]);
    audit(ctx, actor(v), "space.logo_remove", s.id);
    return { space: spaceJson(ctx, v, bySlug(ctx, s.slug)) };
}

// --- members --------------------------------------------------------------------------------------

export function listMembers(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "viewer");
    const rows = ctx.db.all<{
        user_id: number;
        email: string;
        name: string;
        role: Role;
        password_hash: string | null;
        created_at: number;
    }>(
        `SELECT m.user_id, u.email, u.name, m.role, u.password_hash, m.created_at FROM members m
         JOIN users u ON u.id = m.user_id WHERE m.space_id = $s ORDER BY u.email`,
        { s: s.id },
    );
    return {
        members: rows.map((r) => ({
            userId: r.user_id,
            email: r.email,
            name: r.name,
            role: r.role,
            signIn: r.password_hash === null ? "email link" : "password and code",
            since: iso(r.created_at),
        })),
    };
}

/** Adds someone to a space or changes their role; people without an account are invited. */
export function setMember(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "owner");
    const address = email(p.email);
    const role = String(p.role) as Role;
    let user = ctx.db.get<{ id: number }>("SELECT id FROM users WHERE email = $e", {
        e: address,
    });
    const invited = user === undefined;
    if (user === undefined) user = { id: inviteUser(ctx, v, address, "", s.name) };
    const before = ctx.db.get<{ role: Role }>(
        "SELECT role FROM members WHERE space_id = $s AND user_id = $u",
        { s: s.id, u: user.id },
    );
    if (before?.role === "owner" && role !== "owner") lastOwnerCheck(ctx, s.id);
    ctx.db.run(
        `INSERT INTO members (space_id, user_id, role, created_at) VALUES ($s, $u, $r, $now)
         ON CONFLICT (space_id, user_id) DO UPDATE SET role = excluded.role`,
        { s: s.id, u: user.id, r: role, now: ctx.now() },
    );
    audit(ctx, actor(v), "member.set", s.id, { user: user.id, role });
    return { ...listMembers(ctx, v, p), invited };
}

/** The caller's own settings in a space: whether they get an email when a testimonial arrives. */
export function updateMembership(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const s = space(ctx, v, p.space, "editor");
    ctx.db.run("UPDATE members SET inbox_emails = $on WHERE space_id = $s AND user_id = $u", {
        on: p.inboxEmails === true ? 1 : 0,
        s: s.id,
        u: user,
    });
    audit(ctx, actor(v), "member.inbox_emails", s.id, { on: p.inboxEmails === true });
    return { space: spaceJson(ctx, v, s) };
}

function lastOwnerCheck(ctx: Ctx, spaceId: number) {
    const owners = ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM members WHERE space_id = $s AND role = 'owner'",
        { s: spaceId },
    ) as { n: number };
    if (owners.n <= 1) throw conflict("a space needs at least one owner");
}

export function removeMember(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "owner");
    const row = ctx.db.get<{ role: Role }>(
        "SELECT role FROM members WHERE space_id = $s AND user_id = $u",
        { s: s.id, u: Number(p.user) },
    );
    if (row === undefined) throw notFound("no such member");
    if (row.role === "owner") lastOwnerCheck(ctx, s.id);
    ctx.db.run("DELETE FROM members WHERE space_id = $s AND user_id = $u", {
        s: s.id,
        u: Number(p.user),
    });
    audit(ctx, actor(v), "member.remove", s.id, { user: Number(p.user) });
    return { removed: Number(p.user) };
}
