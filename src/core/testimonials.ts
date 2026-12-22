import { appendFile, readFile, unlink } from "node:fs/promises";
import { newSecret, sha256 } from "../auth.ts";
import { ApiError, badRequest, conflict, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { enqueue } from "../mail.ts";
import {
    actor,
    audit,
    type Ctx,
    date,
    email,
    iso,
    line,
    owned,
    type P,
    type SpaceRow,
    space,
    spaceBySlug,
    tagNames,
    text,
    type Viewer,
    webLink,
} from "./context.ts";
import {
    type Checked,
    checkFile,
    dropFiles,
    type FileKind,
    type FileRow,
    fileUrl,
    insertFile,
    moveIntoStorage,
    recheckRoom,
    removePending,
    type TempFile,
    unstore,
} from "./files.ts";
import { consentWording, logoUrl } from "./spaces.ts";

export type Status = "unconfirmed" | "pending" | "approved" | "rejected";

export interface TestimonialRow {
    id: number;
    space_id: number;
    status: Status;
    featured: number;
    rating: number | null;
    name: string;
    title: string;
    company: string;
    email: string | null;
    text: string;
    display_text: string | null;
    photo_file_id: number | null;
    video_file_id: number | null;
    consent: "none" | "given" | "withdrawn";
    consent_at: number | null;
    consent_text: string | null;
    permission_requested_at: number | null;
    source: string;
    source_url: string | null;
    external_id: string | null;
    given_at: number;
    created_at: number;
    updated_at: number;
}

const ROW = "SELECT * FROM testimonials WHERE id = $id";
const MAX_TEXT = 5000;
const DAY = 86_400_000;
const CONFIRM_MS = 7 * DAY;
const PERMISSION_MS = 30 * DAY;
/** Form tokens older than this, or used sooner than this after the form was shown, are refused. */
const FORM_MAX_AGE_MS = DAY;
const FORM_MIN_AGE_MS = 3_000;

/** What walls, embeds and exports may show: approved, with permission to publish. */
export const PUBLISHED = "t.status = 'approved' AND t.consent = 'given'";

export const shown = (t: TestimonialRow) => t.display_text ?? t.text;

function fileOf(ctx: Ctx, id: number | null): FileRow | null {
    return id === null
        ? null
        : (ctx.db.get<FileRow>("SELECT * FROM files WHERE id = $id", { id }) ?? null);
}

export function tagsOf(ctx: Ctx, id: number): string[] {
    return ctx.db
        .all<{ name: string }>(
            "SELECT g.name FROM testimonial_tags tt JOIN tags g ON g.id = tt.tag_id WHERE tt.testimonial_id = $id ORDER BY g.name",
            { id },
        )
        .map((r) => r.name);
}

const fileJson = (ctx: Ctx, f: FileRow | null) =>
    f === null
        ? null
        : {
              url: fileUrl(ctx, f.key),
              mime: f.mime,
              size: f.size,
              width: f.width,
              height: f.height,
              durationMs: f.duration_ms,
          };

/** A testimonial as members of its space see it: the original next to what walls show. */
export function testimonialJson(ctx: Ctx, t: TestimonialRow) {
    const s = ctx.db.get<{ slug: string }>("SELECT slug FROM spaces WHERE id = $id", {
        id: t.space_id,
    }) as { slug: string };
    return {
        id: t.id,
        space: s.slug,
        status: t.status,
        published: t.status === "approved" && t.consent === "given",
        featured: t.featured === 1,
        rating: t.rating,
        name: t.name,
        title: t.title,
        company: t.company,
        email: t.email,
        text: shown(t),
        originalText: t.text,
        edited: t.display_text !== null,
        photo: fileJson(ctx, fileOf(ctx, t.photo_file_id)),
        video: fileJson(ctx, fileOf(ctx, t.video_file_id)),
        consent: { state: t.consent, at: iso(t.consent_at), text: t.consent_text },
        permissionRequestedAt: iso(t.permission_requested_at),
        source: t.source,
        sourceUrl: t.source_url,
        tags: tagsOf(ctx, t.id),
        givenAt: iso(t.given_at),
        createdAt: iso(t.created_at),
        updatedAt: iso(t.updated_at),
        link: `${ctx.baseUrl}/s/${s.slug}/t/${t.id}`,
    };
}

/** A published testimonial as anyone may see it: no email, status or consent record. */
export function publicJson(ctx: Ctx, t: TestimonialRow) {
    const photo = fileOf(ctx, t.photo_file_id);
    const video = fileOf(ctx, t.video_file_id);
    return {
        id: t.id,
        rating: t.rating,
        name: t.name,
        title: t.title,
        company: t.company,
        text: shown(t),
        featured: t.featured === 1,
        tags: tagsOf(ctx, t.id),
        photo: photo && {
            url: fileUrl(ctx, photo.key),
            width: photo.width,
            height: photo.height,
        },
        video: video && { url: fileUrl(ctx, video.key), mime: video.mime },
        sourceUrl: t.source_url,
        givenAt: iso(t.given_at),
    };
}

// --- the public collection form --------------------------------------------------------------

/** A token for one showing of a space's form: signed, with the time it was shown. */
export function formToken(ctx: Ctx, spaceId: number): string {
    const data = `${spaceId}.${ctx.now()}.${newSecret(9)}`;
    return `${data}.${ctx.auth.sign("form", data)}`;
}

/** Checks a form token and uses it up: each showing of the form sends one submission. */
function useFormToken(ctx: Ctx, token: unknown, spaceId: number): void {
    const [id, at, nonce, mac] = String(token ?? "").split(".");
    const issued = Number(at);
    const age = ctx.now() - issued;
    if (
        id !== String(spaceId) ||
        !/^\d{1,15}$/.test(at ?? "") ||
        !/^[\w-]{12}$/.test(nonce ?? "") ||
        !ctx.auth.checkSigned("form", `${id}.${at}.${nonce}`, mac) ||
        age > FORM_MAX_AGE_MS
    )
        throw new ApiError(400, "this form has expired; reload the page and send it again");
    if (age < FORM_MIN_AGE_MS)
        throw new ApiError(
            400,
            "that was quicker than a person can type; wait a moment and send it again",
        );
    ctx.db.run("DELETE FROM used_form_tokens WHERE expires_at <= $now", { now: ctx.now() });
    const fresh = ctx.db.run(
        "INSERT OR IGNORE INTO used_form_tokens (nonce, expires_at) VALUES ($n, $exp)",
        { n: nonce as string, exp: issued + FORM_MAX_AGE_MS },
    );
    if (fresh.changes !== 1)
        throw new ApiError(400, "this form was sent already; reload the page to send another");
}

function publicSpace(ctx: Ctx, slug: unknown): SpaceRow {
    const s = spaceBySlug(ctx, slug);
    if (s === undefined) throw notFound("no such space");
    return s;
}

export function getCollectionForm(ctx: Ctx, v: Viewer, p: P) {
    ctx.limiter.take("publicIp", ipKey(v.ip));
    const s = publicSpace(ctx, p.space);
    return {
        space: {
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
        },
        consentText: consentWording(s),
        limits: {
            textCharacters: MAX_TEXT,
            photoBytes: ctx.settings.maxPhotoBytes,
            videoBytes: ctx.settings.maxVideoBytes,
            videoSeconds: ctx.settings.maxVideoSeconds,
        },
        formToken: formToken(ctx, s.id),
    };
}

/**
 * The checks made before any file in a submission is read: the space exists, the sender is
 * within the rate limits, and the form token is genuine, unused, and was not used too quickly.
 */
export function beginSubmission(ctx: Ctx, ip: string, slug: unknown, fields: P): SpaceRow {
    const s = publicSpace(ctx, slug);
    ctx.limiter.take("submitIp", `${s.id}\u0000${ipKey(ip)}`);
    ctx.limiter.take("submitSpace", String(s.id));
    useFormToken(ctx, fields.formToken, s.id);
    return s;
}

export interface SubmittedFiles {
    photo?: TempFile | undefined;
    video?: TempFile | undefined;
}

/**
 * Stores a submission. Temp files are always gone afterwards: moved into storage, or deleted.
 * The answer is the same for a honeypot hit as for a real submission, so bots learn nothing.
 */
export async function finishSubmission(ctx: Ctx, s: SpaceRow, p: P, files: SubmittedFiles) {
    const answer = {
        received: true,
        confirmEmail: s.confirm_email === 1,
        thanks: s.thanks,
    };
    const moved: string[] = [];
    try {
        if (String(p.website ?? "").trim() !== "") {
            audit(ctx, "public", "testimonial.spam", s.id, { reason: "honeypot" });
            return answer;
        }
        const name = line(p.name, "name", 1, 120);
        const address =
            p.email === undefined || String(p.email).trim() === "" ? null : email(p.email);
        if (s.confirm_email === 1 && address === null)
            throw badRequest("email is required: we send a link to confirm it's you");
        const title = line(p.title ?? "", "title", 0, 120);
        const company = line(p.company ?? "", "company", 0, 120);
        const words = text(p.text ?? "", "text", MAX_TEXT);
        if (files.photo && s.collect_photo !== 1)
            throw badRequest("this space doesn't take photos");
        if (files.video && s.collect_video !== 1)
            throw badRequest("this space doesn't take videos");
        if (words.length < 10 && !files.video)
            throw badRequest(
                s.collect_video === 1
                    ? "write a few words (at least 10 characters) or add a video"
                    : "write a few words (at least 10 characters)",
            );
        if (p.consent !== true)
            throw badRequest("tick the box to give permission to publish your testimonial");
        // Each address gets a few confirmation emails a day, so the form can't be used to flood one.
        if (s.confirm_email === 1 && address !== null) ctx.limiter.take("confirmEmail", address);
        const photo = files.photo ? await checkFile(ctx, files.photo, "photo") : null;
        const video = files.video ? await checkFile(ctx, files.video, "video") : null;
        const photoAt = photo && files.photo ? await moveIntoStorage(ctx, files.photo, s.id) : null;
        if (photoAt) moved.push(photoAt);
        const videoAt = video && files.video ? await moveIntoStorage(ctx, files.video, s.id) : null;
        if (videoAt) moved.push(videoAt);
        ctx.db.tx(() => {
            recheckRoom(ctx, s.id, (photo?.size ?? 0) + (video?.size ?? 0));
            const now = ctx.now();
            const id = ctx.db.run(
                `INSERT INTO testimonials (space_id, status, rating, name, title, company, email, text,
                    photo_file_id, video_file_id, consent, consent_at, consent_text, source, given_at, created_at, updated_at)
                 VALUES ($s, $status, $rating, $name, $title, $company, $email, $text, $photo, $video,
                    'given', $now, $consentText, 'form', $now, $now, $now)`,
                {
                    s: s.id,
                    status: s.confirm_email === 1 ? "unconfirmed" : "pending",
                    rating: (p.rating as number | undefined) ?? null,
                    name,
                    title,
                    company,
                    email: address,
                    text: words,
                    photo: photo && photoAt ? insertFile(ctx, s.id, photo, photoAt) : null,
                    video: video && videoAt ? insertFile(ctx, s.id, video, videoAt) : null,
                    now,
                    consentText: consentWording(s),
                },
            ).id;
            if (s.confirm_email === 1 && address !== null) {
                const token = customerLink(ctx, id, "confirm", CONFIRM_MS);
                enqueue(
                    ctx,
                    {
                        to: address,
                        subject: `Confirm your testimonial for ${s.name}`,
                        text: `Thank you for your testimonial for ${s.name}. Please confirm it's from you by opening this link within 7 days:\n\n${ctx.baseUrl}/confirm?token=${token}\n\nIf you didn't write one, ignore this email: it will be deleted.\n`,
                    },
                    id,
                );
            }
            if (s.confirm_email !== 1) tellTeam(ctx, s, id);
            audit(ctx, "public", "testimonial.submit", id, {
                space: s.id,
                photo: photo !== null,
                video: video !== null,
            });
        });
        moved.length = 0;
        return answer;
    } finally {
        for (const location of moved) await unstore(ctx, location);
        for (const t of [files.photo, files.video]) if (t) await unlinkQuietly(t.path);
    }
}

const unlinkQuietly = (path: string) => unlink(path).catch(() => {});

/**
 * Emails the space's owners and editors that a testimonial reached the inbox: at most one an hour
 * each, and not to those who turned these emails off. Nothing a customer wrote goes in it.
 */
function tellTeam(ctx: Ctx, s: SpaceRow, testimonialId: number) {
    const waiting = (
        ctx.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM testimonials WHERE space_id = $s AND status = 'pending'",
            { s: s.id },
        ) as { n: number }
    ).n;
    const team = ctx.db.all<{ id: number; email: string }>(
        `SELECT u.id, u.email FROM members m JOIN users u ON u.id = m.user_id
         WHERE m.space_id = $s AND m.role IN ('owner', 'editor') AND m.inbox_emails = 1 AND u.disabled = 0
         ORDER BY u.id`,
        { s: s.id },
    );
    const inbox = `${ctx.baseUrl}/s/${s.slug}`;
    for (const u of team) {
        const key = `${s.id}\u0000${u.id}`;
        if (ctx.limiter.spent("inboxEmail", key)) continue;
        ctx.limiter.hit("inboxEmail", key);
        enqueue(
            ctx,
            {
                to: u.email,
                subject: `New testimonial for ${s.name}`,
                text: `A new testimonial for ${s.name} is waiting for review:\n${inbox}/t/${testimonialId}\n\nTestimonials waiting in the inbox: ${waiting}\n${inbox}\n\nYou get at most one of these emails an hour for each space. To stop them, untick "Email me when a testimonial arrives" on the space's Members page:\n${inbox}/members\n`,
            },
            testimonialId,
        );
    }
}

// --- links sent to customers ------------------------------------------------------------------

function customerLink(
    ctx: Ctx,
    testimonialId: number,
    purpose: "confirm" | "permission",
    ttl: number,
): string {
    const token = newSecret();
    const now = ctx.now();
    // A new link replaces older ones for the same purpose.
    ctx.db.run("DELETE FROM customer_links WHERE testimonial_id = $t AND purpose = $p", {
        t: testimonialId,
        p: purpose,
    });
    ctx.db.run(
        "INSERT INTO customer_links (token_hash, testimonial_id, purpose, created_at, expires_at) VALUES ($h, $t, $p, $now, $exp)",
        { h: sha256(token), t: testimonialId, p: purpose, now, exp: now + ttl },
    );
    return token;
}

/** The testimonial a live link is for, without using the link. */
export function peekCustomerLink(
    ctx: Ctx,
    ip: string,
    token: string,
    purpose: "confirm" | "permission",
): TestimonialRow | null {
    ctx.limiter.take("linkUseIp", ipKey(ip));
    if (token.length === 0 || token.length > 200) return null;
    return (
        ctx.db.get<TestimonialRow>(
            `SELECT t.* FROM customer_links l JOIN testimonials t ON t.id = l.testimonial_id
             WHERE l.token_hash = $h AND l.purpose = $p AND l.used_at IS NULL AND l.expires_at > $now`,
            { h: sha256(token), p: purpose, now: ctx.now() },
        ) ?? null
    );
}

function useCustomerLink(
    ctx: Ctx,
    ip: string,
    token: string,
    purpose: "confirm" | "permission",
): TestimonialRow {
    const t = peekCustomerLink(ctx, ip, token, purpose);
    const used =
        t === null
            ? 0
            : ctx.db.run(
                  "UPDATE customer_links SET used_at = $now WHERE token_hash = $h AND used_at IS NULL",
                  { h: sha256(token), now: ctx.now() },
              ).changes;
    if (t === null || used !== 1)
        throw new ApiError(410, "this link was used already or has expired");
    return t;
}

/** The customer confirms their email address: the testimonial moves into the inbox. */
export function confirmSubmission(ctx: Ctx, ip: string, token: string) {
    return ctx.db.tx(() => {
        const t = useCustomerLink(ctx, ip, token, "confirm");
        const s = ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE id = $id", {
            id: t.space_id,
        }) as SpaceRow;
        if (t.status === "unconfirmed") {
            ctx.db.run(
                "UPDATE testimonials SET status = 'pending', updated_at = $now WHERE id = $id",
                {
                    id: t.id,
                    now: ctx.now(),
                },
            );
            tellTeam(ctx, s, t.id);
        }
        audit(ctx, "public", "testimonial.confirm", t.id);
        return s;
    });
}

/**
 * A customer asks for a link to each testimonial they sent from an address: the link a permission
 * request sends, where they can say no (or yes). The answer is the same whether there are any.
 */
export function requestPermissionLinks(ctx: Ctx, v: Viewer, p: P) {
    ctx.limiter.take("customerLinksIp", ipKey(v.ip));
    const s = publicSpace(ctx, p.space);
    const address = email(p.email);
    ctx.limiter.take("customerLinksEmail", address);
    const rows = ctx.db.all<{ id: number }>(
        `SELECT id FROM testimonials WHERE space_id = $s AND email = $e
           AND status != 'unconfirmed' AND consent != 'withdrawn' ORDER BY id LIMIT 10`,
        { s: s.id, e: address },
    );
    for (const { id } of rows) {
        const token = customerLink(ctx, id, "permission", PERMISSION_MS);
        enqueue(
            ctx,
            {
                to: address,
                subject: `Your testimonial for ${s.name}`,
                text: `Here is the link you asked for. Open it within 30 days to read your testimonial for ${s.name} as it appears, and say whether ${s.name} may show it:\n\n${ctx.baseUrl}/permission?token=${token}\n\nIf you say no, it comes off ${s.name}'s website at once. If you didn't ask for this link, ignore this email: nothing changes.\n`,
            },
            id,
        );
    }
    if (rows.length > 0)
        audit(ctx, "public", "testimonial.links_requested", rows.map((r) => r.id).join(","));
    return {
        sent: true,
        message: `If that address sent testimonials to ${s.name}, a link to each is on its way.`,
    };
}

/** The customer answers a permission request: yes publishes it with their consent, no hides it. */
export async function answerPermission(ctx: Ctx, ip: string, token: string, yes: boolean) {
    const answered = ctx.db.tx(() => {
        const t = useCustomerLink(ctx, ip, token, "permission");
        const s = ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE id = $id", {
            id: t.space_id,
        }) as SpaceRow;
        const now = ctx.now();
        if (yes)
            ctx.db.run(
                "UPDATE testimonials SET consent = 'given', consent_at = $now, consent_text = $c, updated_at = $now WHERE id = $id",
                {
                    id: t.id,
                    now,
                    c: `${consentWording(s)} (Given by email link, for the text as shown on ${new Date(now).toISOString().slice(0, 10)}.)`,
                },
            );
        else
            ctx.db.run(
                "UPDATE testimonials SET consent = 'withdrawn', consent_at = $now, consent_text = 'Declined by email link', status = 'rejected', featured = 0, updated_at = $now WHERE id = $id",
                { id: t.id, now },
            );
        audit(
            ctx,
            "public",
            yes ? "testimonial.permission_given" : "testimonial.permission_declined",
            t.id,
        );
        return { s, t };
    });
    // A "no" stays a "no" after a restore from a backup made before it.
    if (!yes)
        await appendErasures(ctx, [
            { kind: "withdrawal", id: answered.t.id, created: answered.t.created_at },
        ]);
    return answered.s;
}

// --- the inbox ---------------------------------------------------------------------------------

export const STATUSES = ["unconfirmed", "pending", "approved", "rejected"] as const;

export function listTestimonials(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "viewer");
    const q = typeof p.q === "string" && p.q.trim() !== "" ? p.q.trim() : null;
    const rows = ctx.db.all<TestimonialRow>(
        `SELECT t.* FROM testimonials t WHERE t.space_id = $s
           AND (CASE WHEN $status IS NULL THEN t.status != 'unconfirmed' ELSE t.status = $status END)
           AND ($featured IS NULL OR t.featured = $featured)
           AND ($tag IS NULL OR EXISTS (SELECT 1 FROM testimonial_tags tt JOIN tags g ON g.id = tt.tag_id
                WHERE tt.testimonial_id = t.id AND g.name = $tag))
           AND ($q IS NULL OR t.name LIKE $q ESCAPE '\\' OR t.company LIKE $q ESCAPE '\\'
                OR t.text LIKE $q ESCAPE '\\' OR t.display_text LIKE $q ESCAPE '\\')
         ORDER BY t.featured DESC, t.given_at DESC, t.id DESC LIMIT $limit OFFSET $offset`,
        {
            s: s.id,
            status: (p.status as string | undefined) ?? null,
            featured: p.featured === undefined ? null : p.featured ? 1 : 0,
            tag: typeof p.tag === "string" ? p.tag.toLowerCase() : null,
            q: q === null ? null : `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
            limit: (p.limit as number | undefined) ?? 100,
            offset: (p.offset as number | undefined) ?? 0,
        },
    );
    return { testimonials: rows.map((t) => testimonialJson(ctx, t)) };
}

const load = (ctx: Ctx, v: Viewer, id: unknown, role: "viewer" | "editor") =>
    owned<TestimonialRow>(ctx, v, ROW, id, role, "testimonial");
const reload = (ctx: Ctx, id: number) =>
    testimonialJson(ctx, ctx.db.get<TestimonialRow>(ROW, { id }) as TestimonialRow);

export function getTestimonial(ctx: Ctx, v: Viewer, p: P) {
    return { testimonial: testimonialJson(ctx, load(ctx, v, p.testimonial, "viewer")) };
}

function setTags(ctx: Ctx, spaceId: number, testimonialId: number, names: string[]) {
    ctx.db.run("DELETE FROM testimonial_tags WHERE testimonial_id = $t", { t: testimonialId });
    for (const name of names) {
        ctx.db.run("INSERT OR IGNORE INTO tags (space_id, name) VALUES ($s, $n)", {
            s: spaceId,
            n: name,
        });
        ctx.db.run(
            "INSERT INTO testimonial_tags (testimonial_id, tag_id) SELECT $t, id FROM tags WHERE space_id = $s AND name = $n",
            { t: testimonialId, s: spaceId, n: name },
        );
    }
    pruneTags(ctx);
}

function pruneTags(ctx: Ctx) {
    ctx.db.run(
        "DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM testimonial_tags tt WHERE tt.tag_id = tags.id)",
    );
}

export function listTags(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "viewer");
    return {
        tags: ctx.db.all<{ name: string; testimonials: number }>(
            `SELECT g.name, COUNT(tt.testimonial_id) AS testimonials FROM tags g
             LEFT JOIN testimonial_tags tt ON tt.tag_id = g.id WHERE g.space_id = $s GROUP BY g.id ORDER BY g.name`,
            { s: s.id },
        ),
    };
}

const recorded = (v: Viewer, ctx: Ctx, note: string) =>
    `Recorded by ${actor(v).replace(/^user:/, "")} on ${new Date(ctx.now()).toISOString().slice(0, 10)}: ${note}`;

/** Manual entry, for praise that came by email, in a review or a post: with a link to it. */
export function createTestimonial(ctx: Ctx, v: Viewer, p: P) {
    const s = space(ctx, v, p.space, "editor");
    const note = p.consentNote === undefined ? "" : line(p.consentNote, "consentNote", 0, 500);
    if (p.approve === true && note === "")
        throw badRequest("say how you have permission to publish it (consentNote) to approve it");
    const words = text(p.text, "text", MAX_TEXT);
    if (words.length === 0) throw badRequest("text is required");
    const now = ctx.now();
    const id = ctx.db.run(
        `INSERT INTO testimonials (space_id, status, rating, name, title, company, email, text, consent, consent_at,
            consent_text, source, source_url, given_at, created_at, updated_at)
         VALUES ($s, $status, $rating, $name, $title, $company, $email, $text, $consent, $consentAt, $consentText,
            'manual', $url, $given, $now, $now)`,
        {
            s: s.id,
            status: p.approve === true ? "approved" : "pending",
            rating: (p.rating as number | undefined) ?? null,
            name: line(p.name, "name", 1, 120),
            title: line(p.title ?? "", "title", 0, 120),
            company: line(p.company ?? "", "company", 0, 120),
            email: p.email === undefined || p.email === "" ? null : email(p.email),
            text: words,
            consent: note === "" ? "none" : "given",
            consentAt: note === "" ? null : now,
            consentText: note === "" ? null : recorded(v, ctx, note),
            url: webLink(p.sourceUrl, "sourceUrl"),
            given: p.givenAt === undefined || p.givenAt === "" ? now : date(p.givenAt, "givenAt"),
            now,
        },
    ).id;
    if (p.tags !== undefined) setTags(ctx, s.id, id, tagNames(p.tags));
    audit(ctx, actor(v), "testimonial.create", id, { space: s.id });
    return { testimonial: reload(ctx, id) };
}

/** Edits what walls show. The customer's own words stay as they were, in originalText. */
export function updateTestimonial(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    let display = t.display_text;
    if (p.displayText !== undefined) {
        const edited = text(p.displayText, "displayText", MAX_TEXT);
        display = edited === "" || edited === t.text ? null : edited;
    }
    ctx.db.run(
        "UPDATE testimonials SET display_text = $d, featured = $f, source_url = $u, updated_at = $now WHERE id = $id",
        {
            id: t.id,
            d: display,
            f: p.featured === undefined ? t.featured : p.featured ? 1 : 0,
            u: p.sourceUrl === undefined ? t.source_url : webLink(p.sourceUrl, "sourceUrl"),
            now: ctx.now(),
        },
    );
    if (p.tags !== undefined) setTags(ctx, t.space_id, t.id, tagNames(p.tags));
    audit(ctx, actor(v), "testimonial.update", t.id, {
        edited: p.displayText !== undefined,
        featured: p.featured,
        tags: p.tags !== undefined,
    });
    return { testimonial: reload(ctx, t.id) };
}

export function approveTestimonial(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    if (t.status === "unconfirmed")
        throw conflict("the customer hasn't confirmed their email address yet");
    if (t.consent !== "given")
        throw conflict(
            t.consent === "withdrawn"
                ? "the customer said no to publishing it; ask them again first"
                : "there is no permission to publish it yet: record how you got it, or ask the customer",
        );
    ctx.db.run("UPDATE testimonials SET status = 'approved', updated_at = $now WHERE id = $id", {
        id: t.id,
        now: ctx.now(),
    });
    audit(ctx, actor(v), "testimonial.approve", t.id);
    return { testimonial: reload(ctx, t.id) };
}

export function rejectTestimonial(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    ctx.db.run(
        "UPDATE testimonials SET status = 'rejected', featured = 0, updated_at = $now WHERE id = $id",
        { id: t.id, now: ctx.now() },
    );
    audit(ctx, actor(v), "testimonial.reject", t.id);
    return { testimonial: reload(ctx, t.id) };
}

/** Records permission an editor got some other way: in an email, a message, a contract. */
export function recordConsent(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    if (t.consent === "withdrawn")
        throw conflict("the customer said no to publishing it; only they can change that");
    const note = line(p.note, "note", 1, 500);
    ctx.db.run(
        "UPDATE testimonials SET consent = 'given', consent_at = $now, consent_text = $c, updated_at = $now WHERE id = $id",
        { id: t.id, now: ctx.now(), c: recorded(v, ctx, note) },
    );
    audit(ctx, actor(v), "testimonial.consent_recorded", t.id);
    return { testimonial: reload(ctx, t.id) };
}

/** Emails the customer a link to read the testimonial as it would be shown and say yes or no. */
export function requestPermission(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    if (t.email === null) throw conflict("there is no email address to ask");
    if (t.status === "unconfirmed")
        throw conflict("the customer hasn't confirmed their address yet");
    if (t.permission_requested_at !== null && ctx.now() - t.permission_requested_at < DAY)
        throw conflict("permission was asked for in the last 24 hours; wait before asking again");
    const s = ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE id = $id", {
        id: t.space_id,
    }) as SpaceRow;
    const token = customerLink(ctx, t.id, "permission", PERMISSION_MS);
    ctx.db.run(
        "UPDATE testimonials SET permission_requested_at = $now, updated_at = $now WHERE id = $id",
        { id: t.id, now: ctx.now() },
    );
    enqueue(
        ctx,
        {
            to: t.email,
            subject: `May ${s.name} show your testimonial?`,
            text: `${s.name} would like to show your testimonial on its website and in its marketing. You can read it as it would appear and answer yes or no here (the link works for 30 days):\n\n${ctx.baseUrl}/permission?token=${token}\n\nIf you say no, it won't be shown.\n`,
        },
        t.id,
    );
    audit(ctx, actor(v), "testimonial.permission_requested", t.id);
    return { testimonial: reload(ctx, t.id) };
}

/** Adds or replaces a testimonial's photo or video with a checked upload. */
export async function attachMedia(
    ctx: Ctx,
    v: Viewer,
    p: P,
    temp: TempFile,
): Promise<{ testimonial: unknown }> {
    const t = load(ctx, v, p.testimonial, "editor");
    const kind = String(p.kind) as Extract<FileKind, "photo" | "video">;
    const stored = await (async (): Promise<[Checked, string]> => {
        try {
            const checked = await checkFile(ctx, temp, kind);
            return [checked, await moveIntoStorage(ctx, temp, t.space_id)];
        } finally {
            await unlinkQuietly(temp.path);
        }
    })();
    const [checked, location] = stored;
    try {
        ctx.db.tx(() => {
            const column = kind === "photo" ? "photo_file_id" : "video_file_id";
            const old = (ctx.db.get<TestimonialRow>(ROW, { id: t.id }) as TestimonialRow)[column];
            const id = insertFile(ctx, t.space_id, checked, location);
            ctx.db.run(`UPDATE testimonials SET ${column} = $f, updated_at = $now WHERE id = $id`, {
                f: id,
                id: t.id,
                now: ctx.now(),
            });
            if (old !== null) eraseFiles(ctx, v, [old]);
            audit(ctx, actor(v), `testimonial.${kind}`, t.id, { bytes: checked.size });
        });
    } catch (err) {
        await unstore(ctx, location);
        throw err;
    }
    afterDeleting(ctx, v);
    return { testimonial: reload(ctx, t.id) };
}

export function removeMedia(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    const file = p.kind === "photo" ? t.photo_file_id : t.video_file_id;
    if (file === null) throw notFound(`this testimonial has no ${p.kind}`);
    eraseFiles(ctx, v, [file]);
    ctx.db.run("UPDATE testimonials SET updated_at = $now WHERE id = $id", {
        id: t.id,
        now: ctx.now(),
    });
    afterDeleting(ctx, v);
    audit(ctx, actor(v), `testimonial.${p.kind}_remove`, t.id);
    return { testimonial: reload(ctx, t.id) };
}

// --- deleting -----------------------------------------------------------------------------------

/**
 * A line in the erasure log: a deleted testimonial, space or file, or a customer's "no", which a
 * restore from an older backup must not undo.
 */
interface Erased {
    kind: "testimonial" | "space" | "file" | "withdrawal";
    id: number;
    /** With the ID, tells this row from a later one that reused the ID after a restore. */
    created: number;
}

/** Adds erased rows to the erasure log once the change is committed. */
export function logErasure(ctx: Ctx, v: Viewer, rows: Erased[]): void {
    if (rows.length > 0) v.after.push(() => appendErasures(ctx, rows));
}

async function appendErasures(ctx: Ctx, rows: Erased[]): Promise<void> {
    const log = ctx.settings.erasureLog;
    if (!log) return;
    const at = ctx.now();
    await appendFile(log, rows.map((r) => `${JSON.stringify({ at, ...r })}\n`).join(""), {
        mode: 0o600,
    });
}

/** Deletes photos, videos or logos by ID, logging them so a restore deletes them again. */
export function eraseFiles(ctx: Ctx, v: Viewer, ids: number[]): number {
    const list = JSON.stringify(ids);
    const rows = ctx.db.all<{ id: number; created_at: number }>(
        "SELECT id, created_at FROM files WHERE id IN (SELECT value FROM json_each($ids))",
        { ids: list },
    );
    logErasure(
        ctx,
        v,
        rows.map((r) => ({ kind: "file", id: r.id, created: r.created_at })),
    );
    afterDeleting(ctx, v);
    return dropFiles(ctx, "id IN (SELECT value FROM json_each($ids))", { ids: list });
}

/** Removes deleted files once the change is committed. */
export function afterDeleting(ctx: Ctx, v: Viewer) {
    v.after.push(async () => {
        await removePending(ctx);
        // Moves the deletion out of the write-ahead log into the (securely overwritten) file.
        ctx.db.checkpoint();
    });
}

const IN = "(SELECT value FROM json_each($ids))";

/**
 * Deletes testimonials inside the caller's transaction: their rows, photos, videos, tags,
 * customer links and unsent emails. Their files leave the disk once the change is committed.
 */
export function eraseTestimonials(ctx: Ctx, v: Viewer, ids: number[], why: string, record = true) {
    const list = JSON.stringify(ids);
    const rows = ctx.db.all<{ id: number; created_at: number }>(
        `SELECT id, created_at FROM testimonials WHERE id IN ${IN}`,
        { ids: list },
    );
    const files = dropFiles(
        ctx,
        `id IN (SELECT photo_file_id FROM testimonials WHERE id IN ${IN}) OR id IN (SELECT video_file_id FROM testimonials WHERE id IN ${IN})`,
        { ids: list },
    );
    const emails = (
        ctx.db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM outbox WHERE testimonial_id IN ${IN}`,
            { ids: list },
        ) as { n: number }
    ).n;
    ctx.db.run(`DELETE FROM testimonials WHERE id IN ${IN}`, { ids: list });
    pruneTags(ctx);
    if (record)
        logErasure(
            ctx,
            v,
            rows.map((r) => ({ kind: "testimonial", id: r.id, created: r.created_at })),
        );
    afterDeleting(ctx, v);
    if (ids.length > 0) audit(ctx, actor(v), why, ids.join(","), { files });
    return { testimonials: rows.length, files, unsentEmails: emails };
}

export function deleteTestimonial(ctx: Ctx, v: Viewer, p: P) {
    const t = load(ctx, v, p.testimonial, "editor");
    return { deleted: eraseTestimonials(ctx, v, [t.id], "testimonial.delete") };
}

/** Deletes submissions whose email address was never confirmed, with their files. */
export async function purgeUnconfirmed(ctx: Ctx): Promise<number> {
    const v: Viewer = { principal: { kind: "operator" }, user: null, ip: "local", after: [] };
    const n = ctx.db.tx(() => {
        const ids = ctx.db
            .all<{ id: number }>(
                "SELECT id FROM testimonials WHERE status = 'unconfirmed' AND created_at < $cutoff",
                { cutoff: ctx.now() - CONFIRM_MS },
            )
            .map((r) => r.id);
        if (ids.length > 0) eraseTestimonials(ctx, v, ids, "testimonial.expire", false);
        return ids.length;
    });
    for (const f of v.after) await f();
    return n;
}

/**
 * After a restore: deletes again every testimonial and space the erasure log says was deleted,
 * if the restored database still has it (same ID and creation time).
 */
export async function reapplyErasures(ctx: Ctx): Promise<{
    spaces: number;
    testimonials: number;
    files: number;
    withdrawals: number;
}> {
    const counts = { spaces: 0, testimonials: 0, files: 0, withdrawals: 0 };
    const log = ctx.settings.erasureLog;
    if (!log) return counts;
    let lines: string[];
    try {
        lines = (await readFile(log, "utf8")).split("\n");
    } catch {
        return counts;
    }
    const TABLE = {
        space: "spaces",
        testimonial: "testimonials",
        file: "files",
        withdrawal: "testimonials",
    } as const;
    const v: Viewer = { principal: { kind: "operator" }, user: null, ip: "local", after: [] };
    ctx.db.tx(() => {
        for (const l of lines) {
            let e: Partial<Erased>;
            try {
                e = JSON.parse(l) as Partial<Erased>;
            } catch {
                continue;
            }
            if (e.kind === undefined || !Object.hasOwn(TABLE, e.kind)) continue;
            // The same ID and creation time: the very row, not a later one that reused the ID.
            const row = ctx.db.get<{ id: number }>(
                `SELECT id FROM ${TABLE[e.kind]} WHERE id = $id AND created_at = $c`,
                { id: Number(e.id), c: Number(e.created) },
            );
            if (row === undefined) continue;
            if (e.kind === "testimonial") {
                eraseTestimonials(ctx, v, [row.id], "testimonial.erase_again", false);
                counts.testimonials++;
            } else if (e.kind === "file") {
                dropFiles(ctx, "id = $f", { f: row.id });
                afterDeleting(ctx, v);
                counts.files++;
            } else if (e.kind === "withdrawal") {
                counts.withdrawals += ctx.db.run(
                    `UPDATE testimonials SET consent = 'withdrawn', consent_text = 'Declined by email link',
                        status = 'rejected', featured = 0 WHERE id = $id AND consent != 'withdrawn'`,
                    { id: row.id },
                ).changes;
            } else {
                const ids = ctx.db
                    .all<{ id: number }>("SELECT id FROM testimonials WHERE space_id = $s", {
                        s: row.id,
                    })
                    .map((r) => r.id);
                eraseTestimonials(ctx, v, ids, "space.erase_again", false);
                dropFiles(ctx, "space_id = $s", { s: row.id });
                ctx.db.run("DELETE FROM spaces WHERE id = $id", { id: row.id });
                counts.spaces++;
            }
        }
    });
    for (const f of v.after) await f();
    return counts;
}
