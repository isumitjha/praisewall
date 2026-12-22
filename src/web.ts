import { createReadStream, lstatSync } from "node:fs";
import { Readable } from "node:stream";
import { type Api, asError, type CallResult } from "./api.ts";
import { localPath, newSecret } from "./auth.ts";
import { type P, type Principal, type SpaceRow, spaceBySlug } from "./core/context.ts";
import { discard, diskPath, type FileRow, maxBytes, reserveRoom, writeTemp } from "./core/files.ts";
import { consentWording, embedOrigins, logoUrl } from "./core/spaces.ts";
import {
    answerPermission,
    confirmSubmission,
    PUBLISHED,
    peekCustomerLink,
    publicJson,
    type SubmittedFiles,
} from "./core/testimonials.ts";
import { signIn } from "./core/users.ts";
import { ApiError } from "./errors.ts";
import { ipKey } from "./limits.ts";
import { boundaryOf, multipartParts, type Part, readField } from "./multipart.ts";
import { BodyTooLarge, MAX_BODY_BYTES, readBody } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange, LAYOUT, THEME } from "./operations.ts";
import * as pages from "./pages.ts";
import { COLLECT_SCRIPT, EMBED_SCRIPT, STYLE } from "./style.ts";
import { type Layout, publicWall, type Theme, WALL_CSS } from "./wall.ts";

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://praise.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    setCookies: string[];
    csrfSeed: string;
    /** Headers this response needs instead of the defaults; null leaves a default out. */
    headers: Record<string, string | null>;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const redirect = (to: string, status = 303) =>
    new Response(null, { status, headers: { location: to } });
const notAllowed = (allow: string) =>
    new Response("Method not allowed", { status: 405, headers: { allow } });
const errorOf = (r: CallResult) => (r.data as { error?: string }).error ?? "That didn't work.";
const asset = (body: string, type: string) =>
    new Response(body, {
        headers: {
            "content-type": `${type}; charset=utf-8`,
            "cache-control": "public, max-age=3600",
        },
    });

const BASE_CSP =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; base-uri 'none'";
const APP_CSP = `${BASE_CSP}; frame-src 'self'; form-action 'self'; frame-ancestors 'none'`;
/** The collection page plays back a recording before it is sent, from a blob: URL. */
const COLLECT_CSP = `${BASE_CSP.replace("media-src 'self'", "media-src 'self' blob:")}; form-action 'self'; frame-ancestors 'none'`;
const FILE_CSP = "default-src 'none'; sandbox";
const SERVED_WALL_CSS = `${WALL_CSS}body.embed{margin:0;padding:2px;background:transparent}\n`;

/** Serves a stored file with byte ranges, which video players need to seek. */
function fileResponse(req: Request, path: string, f: FileRow, isPublic: boolean): Response {
    let size: number;
    try {
        const st = lstatSync(path);
        if (!st.isFile()) throw new Error("not a regular file");
        size = st.size;
    } catch {
        return new Response("Not found", {
            status: 404,
            headers: { "content-type": "text/plain" },
        });
    }
    const ext =
        {
            "image/jpeg": "jpg",
            "image/png": "png",
            "image/webp": "webp",
            "video/webm": "webm",
            "video/mp4": "mp4",
            "video/quicktime": "mov",
        }[f.mime] ?? "bin";
    const headers: Record<string, string> = {
        // The type found from the bytes; never text/html or image/svg+xml.
        "content-type": f.mime,
        "accept-ranges": "bytes",
        "content-disposition": `inline; filename="${f.kind}-${f.id}.${ext}"`,
        "cache-control": isPublic ? "public, max-age=300" : "private, no-store",
        "content-security-policy": FILE_CSP,
        // Exported walls on other sites show public photos and videos.
        "cross-origin-resource-policy": isPublic ? "cross-origin" : "same-origin",
    };
    const range = req.headers.get("range");
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range !== null) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (m && (m[1] !== "" || m[2] !== "")) {
            if (m[1] === "") start = Math.max(0, size - Number(m[2]));
            else {
                start = Number(m[1]);
                end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
            }
            if (start > end || start >= size)
                return new Response(null, {
                    status: 416,
                    headers: { "content-range": `bytes */${size}`, ...headers },
                });
            status = 206;
            headers["content-range"] = `bytes ${start}-${end}/${size}`;
        }
    }
    headers["content-length"] = String(size === 0 ? 0 : end - start + 1);
    if (req.method === "HEAD" || size === 0) return new Response(null, { status, headers });
    return new Response(Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream, {
        status,
        headers,
    });
}

const pick = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback;

/**
 * Every route: the JSON API, the public collection pages, walls, embeds and files, sign-in and
 * the app's pages. Pages and forms call the same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;
    private readonly defaults: Record<string, string>;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
        this.defaults = {
            "content-security-policy": APP_CSP,
            "x-content-type-options": "nosniff",
            "referrer-policy": "same-origin",
            "x-frame-options": "DENY",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-resource-policy": "same-origin",
            "permissions-policy": "camera=(), microphone=(), geolocation=()",
        };
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("pw_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
            headers: {},
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            if (err instanceof ApiError || err instanceof BodyTooLarge) {
                const status = err instanceof ApiError ? err.status : 413;
                const message = err instanceof ApiError ? err.message : "That is too large.";
                res = visit.url.pathname.startsWith("/api/")
                    ? json(status, { error: message })
                    : page(
                          status,
                          pages.messagePage(
                              this.chrome(visit),
                              status === 404 ? "Not found" : "That didn't work",
                              message,
                          ),
                      );
                if (err instanceof ApiError && err.retryAfter !== null)
                    res.headers.set("retry-after", String(err.retryAfter));
            } else {
                this.log(
                    `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
                );
                res = new Response("Something went wrong.", {
                    status: 500,
                    headers: { "content-type": "text/plain" },
                });
            }
        }
        await req.body?.cancel().catch(() => {});
        for (const [k, val] of Object.entries(this.defaults))
            if (!res.headers.has(k) && visit.headers[k] !== null) res.headers.set(k, val);
        for (const [k, val] of Object.entries(visit.headers))
            if (val !== null) res.headers.set(k, val);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css") return asset(STYLE, "text/css");
        if (path === "/static/wall.css") return asset(SERVED_WALL_CSS, "text/css");
        if (path === "/static/collect.js") return asset(COLLECT_SCRIPT, "text/javascript");
        if (path === "/static/embed.js") return asset(EMBED_SCRIPT, "text/javascript");
        if (path === "/openapi.json")
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            return page(
                400,
                pages.messagePage(this.chrome(v), "Bad request", "That address is malformed."),
            );
        }
        const [first, second, third, fourth, ...more] = segments;
        // The public side: anyone may open these.
        if (first === "files" && second && third === undefined) {
            if (method !== "GET") return notAllowed("GET");
            return this.file(v, second);
        }
        if (first === "theme" && second?.endsWith(".css") && third === undefined)
            return this.theme(second.slice(0, -4));
        if (
            first === "c" &&
            second &&
            (third === undefined || (third === "thanks" && fourth === undefined))
        )
            return this.collect(v, method, second, third === "thanks");
        if (first === "c" && second && third === "withdraw" && fourth === undefined)
            return this.withdraw(v, method, second);
        if ((first === "confirm" || first === "permission") && second === undefined)
            return this.customerLink(v, method, first);
        if ((first === "w" || first === "embed") && second && third === undefined) {
            if (method !== "GET") return notAllowed("GET");
            return this.wall(v, first === "embed", second);
        }
        if (first === "login") return this.login(v, method, segments.slice(1));
        if (first === "logout" && !second) {
            if (method !== "POST") return notAllowed("POST");
            if ((await this.trustedForm(v)) === null) return this.expired(v, "/");
            this.ctx.auth.endSession(this.sessionToken(v));
            v.setCookies.push(this.cookie("pw_session", "", 0));
            return redirect("/login");
        }
        // Everything else needs a signed-in member.
        const user = this.sessionUser(v);
        if (user === null) return method === "GET" ? redirect("/login") : this.expired(v, "/login");
        if (first === "do" && !second)
            return method === "POST" ? this.doForm(v, user) : notAllowed("POST");
        if (first === "s" && second) return this.space(v, method, user, second, segments.slice(2));
        if (method !== "GET") return notAllowed("GET");
        if (more.length > 0 || fourth !== undefined)
            return page(
                404,
                pages.messagePage(this.chrome(v), "Not found", "There is no such page."),
            );
        const c = this.chrome(v);
        const get = this.getter(v, user);
        if (first === undefined)
            return page(
                200,
                pages.homePage(c, (await get<{ spaces: unknown[] }>("listSpaces")).spaces),
            );
        if (first === "account" && !second) {
            const me = await get("me");
            const tokens = await get<{ tokens: unknown[] }>("listApiTokens");
            return page(200, pages.accountPage(c, me, tokens.tokens));
        }
        if (first === "admin" && !second)
            return page(
                200,
                pages.adminPage(c, (await get<{ users: unknown[] }>("listUsers")).users),
            );
        if (first === "admin" && second === "audit" && !third)
            return page(
                200,
                pages.auditPage(
                    c,
                    (await get<{ entries: unknown[] }>("listAudit", { limit: "200" })).entries,
                ),
            );
        return page(404, pages.messagePage(c, "Not found", "There is no such page."));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sessionToken = (v: Visit) => v.cookies.get(this.cookieName("pw_session"));

    private sessionUser(v: Visit): Principal | null {
        const id = this.ctx.auth.sessionUser(this.sessionToken(v));
        return id === null ? null : { kind: "user", userId: id, via: "session" };
    }

    /** A bearer token, or else the browser session. */
    private principal(v: Visit): Principal {
        const auth = v.req.headers.get("authorization");
        if (auth?.startsWith("Bearer ")) {
            const id = this.ctx.auth.apiTokenUser(auth.slice(7).trim());
            return id === null ? { kind: "anonymous" } : { kind: "user", userId: id, via: "token" };
        }
        return this.sessionUser(v) ?? { kind: "anonymous" };
    }

    private csrfData(v: Visit): string {
        return `${v.csrfSeed}\u0000${this.sessionToken(v) ?? ""}`;
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("pw_csrf", v.csrfSeed, 400 * 86_400));
        }
        return this.ctx.auth.sign("csrf", this.csrfData(v));
    }

    private csrfValid(v: Visit, token: string | null | undefined): boolean {
        return (
            v.csrfSeed !== "" &&
            typeof token === "string" &&
            this.ctx.auth.checkSigned("csrf", this.csrfData(v), token)
        );
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        const site = v.req.headers.get("sec-fetch-site");
        return (
            (origin === null || origin === this.origin) &&
            (site === null || site === "same-origin" || site === "none")
        );
    }

    private chrome(v: Visit, space?: pages.Chrome["space"]): pages.Chrome {
        const user = this.sessionUser(v);
        const row = user?.kind === "user" ? this.api.viewer(user, v.ip).user : null;
        return {
            name: this.ctx.settings.name,
            csrf: this.csrf(v),
            user: row ? { email: row.email, name: row.name, admin: row.admin === 1 } : null,
            path: v.url.pathname + v.url.search,
            space: space ?? null,
        };
    }

    private getter(v: Visit, who: Principal) {
        // biome-ignore lint/suspicious/noExplicitAny: pages read API answers by shape
        return async <T = any>(op: string, params: Record<string, unknown> = {}): Promise<T> => {
            const r = await this.api.call(who, v.ip, op, params, true);
            if (r.status >= 400) throw new ApiError(r.status, errorOf(r), r.retryAfter ?? null);
            return r.data as T;
        };
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams((await readBody(v.req.body, MAX_BODY_BYTES)).toString("utf8"));
    }

    /** A form from one of this site's pages: same origin and a valid CSRF token, or null. */
    private async trustedForm(v: Visit): Promise<URLSearchParams | null> {
        if (!this.sameOrigin(v)) return null;
        const form = await this.form(v);
        if (form === null || !this.csrfValid(v, form.get("_csrf"))) return null;
        return form;
    }

    private expired(v: Visit, back: string): Response {
        return page(
            403,
            pages.messagePage(
                this.chrome(v),
                "Form expired",
                "Reload the page and try again.",
                back,
            ),
        );
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const answer = (r: CallResult) =>
            json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
        if (op.form) {
            // A page on another site could otherwise make its visitors send submissions.
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            return answer(await this.submission(v, params.space as string));
        }
        const raw: Record<string, unknown> = { ...params };
        const auth = v.req.headers.get("authorization");
        let principal: Principal;
        if (auth !== null) {
            principal = this.principal(v);
            if (principal.kind === "anonymous")
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
        } else principal = this.sessionUser(v) ?? { kind: "anonymous" };
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are never sent by browsers.
            if (
                principal.kind === "user" &&
                principal.via === "session" &&
                !this.csrfValid(v, v.req.headers.get("x-csrf-token"))
            )
                return json(403, { error: "missing or wrong x-csrf-token header" });
        }
        if (op.upload) {
            for (const [k, val] of v.url.searchParams) raw[k] = val;
            const length = Number(v.req.headers.get("content-length") ?? Number.NaN);
            return answer(
                await this.api.upload(
                    principal,
                    v.ip,
                    op.name as "uploadMedia" | "uploadLogo",
                    raw,
                    v.req.body ?? (async function* () {})(),
                    Number.isFinite(length) ? length : null,
                ),
            );
        }
        if (isChange(op)) {
            // CSV imports come as JSON too, so the API takes a little more than forms do.
            const body = (await readBody(v.req.body, 6 * MAX_BODY_BYTES)).toString("utf8");
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json"))
                    return json(415, { error: "send JSON with content-type application/json" });
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
                    return json(400, { error: "the body must be a JSON object" });
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        return answer(await this.api.call(principal, v.ip, op.name, raw, !isChange(op)));
    }

    // --- the public side --------------------------------------------------------------------

    /**
     * Reads a submission form part by part. The form token and rate limits are checked before
     * the first file is read; each file is written to disk within its own size limit.
     */
    private async submission(
        v: Visit,
        slug: string,
    ): Promise<CallResult & { fields: Record<string, string>; space?: SpaceRow }> {
        const fields: Record<string, string> = {};
        const files: SubmittedFiles = {};
        let s: SpaceRow | null = null;
        // Room held for each file until the submission is finished, stored or refused.
        const held: (() => void)[] = [];
        try {
            try {
                const boundary = boundaryOf(v.req.headers.get("content-type"));
                if (boundary === null || v.req.body === null)
                    throw new ApiError(415, "send the form as multipart/form-data");
                for await (const part of multipartParts(v.req.body, boundary)) {
                    if (part.filename === null) {
                        if (Object.hasOwn(fields, part.name) || part.name === "__proto__")
                            throw new ApiError(400, `the field ${part.name} was sent twice`);
                        fields[part.name] = await readField(
                            part,
                            part.name === "text" ? 32 * 1024 : 8 * 1024,
                        );
                        continue;
                    }
                    if (part.name !== "photo" && part.name !== "video")
                        throw new ApiError(400, `unknown file field ${part.name}`);
                    if (part.filename === "" || files[part.name]) {
                        await this.skip(part);
                        continue;
                    }
                    s ??= this.api.beginSubmission(v.ip, slug, fields);
                    held.push(reserveRoom(this.ctx, s.id, part.name));
                    files[part.name] = await writeTemp(
                        this.ctx,
                        part.body,
                        maxBytes(this.ctx, part.name),
                    );
                }
                s ??= this.api.beginSubmission(v.ip, slug, fields);
            } catch (err) {
                await discard(files.photo, files.video);
                return { ...asError(err), fields };
            }
            const r = await this.api.finishSubmission(s, fields, files);
            return { ...r, fields, space: s };
        } finally {
            for (const release of held) release();
        }
    }

    private async skip(part: Part): Promise<void> {
        for await (const _ of part.body) {
            // An empty file input, or a second file for the same field: not kept.
        }
    }

    private async collect(
        v: Visit,
        method: string,
        slug: string,
        thanks: boolean,
    ): Promise<Response> {
        const anon: Principal = { kind: "anonymous" };
        v.headers["content-security-policy"] = COLLECT_CSP;
        v.headers["permissions-policy"] = "camera=(self), microphone=(self), geolocation=()";
        const form = async () => {
            const r = await this.api.call(anon, v.ip, "getCollectionForm", { space: slug }, true);
            if (r.status >= 400) throw new ApiError(r.status, errorOf(r), r.retryAfter ?? null);
            // biome-ignore lint/suspicious/noExplicitAny: read by shape
            return r.data as any;
        };
        if (thanks) {
            if (method !== "GET") return notAllowed("GET");
            const f = await form();
            return page(
                200,
                pages.thanksPage(
                    this.ctx.settings.name,
                    f.space,
                    v.url.searchParams.get("confirm") === "1",
                ),
            );
        }
        if (method === "GET")
            return page(200, pages.collectPage(this.ctx.settings.name, await form(), {}, null));
        if (method !== "POST") return notAllowed("GET, POST");
        if (!this.sameOrigin(v))
            return page(
                403,
                pages.messagePage(
                    this.chrome(v),
                    "Form expired",
                    "Send the form from its own page.",
                    `/c/${slug}`,
                ),
            );
        const r = await this.submission(v, slug);
        if (r.status < 400)
            return redirect(
                `/c/${encodeURIComponent(slug)}/thanks${(r.data as { confirmEmail: boolean }).confirmEmail ? "?confirm=1" : ""}`,
            );
        if (r.status === 404) throw new ApiError(404, "no such page");
        const { formToken: _t, website: _w, ...kept } = r.fields;
        return page(
            r.status,
            pages.collectPage(this.ctx.settings.name, await form(), kept, errorOf(r)),
        );
    }

    /** A customer asks for links to the testimonials they sent from an address. */
    private async withdraw(v: Visit, method: string, slug: string): Promise<Response> {
        v.headers["content-security-policy"] =
            `${BASE_CSP}; form-action 'self'; frame-ancestors 'none'`;
        this.ctx.limiter.take("publicIp", ipKey(v.ip));
        const row = spaceBySlug(this.ctx, slug);
        if (row === undefined) throw new ApiError(404, "no such page");
        const s = { slug: row.slug, name: row.name, logoUrl: logoUrl(this.ctx, row) };
        const name = this.ctx.settings.name;
        if (method === "GET") return page(200, pages.withdrawPage(name, s, {}));
        if (method !== "POST") return notAllowed("GET, POST");
        if (!this.sameOrigin(v))
            return page(
                403,
                pages.messagePage(
                    this.chrome(v),
                    "Form expired",
                    "Send the form from its own page.",
                    `/c/${slug}/withdraw`,
                ),
            );
        const address = (await this.form(v))?.get("email") ?? "";
        const r = await this.api.call(
            { kind: "anonymous" },
            v.ip,
            "requestPermissionLinks",
            { space: slug, email: address },
            true,
        );
        if (r.status >= 400)
            return page(
                r.status,
                pages.withdrawPage(name, s, { email: address, error: errorOf(r) }),
            );
        return page(
            200,
            pages.withdrawPage(name, s, { sent: (r.data as { message: string }).message }),
        );
    }

    private async customerLink(
        v: Visit,
        method: string,
        kind: "confirm" | "permission",
    ): Promise<Response> {
        v.headers["content-security-policy"] =
            `${BASE_CSP}; form-action 'self'; frame-ancestors 'none'`;
        const purpose = kind === "confirm" ? "confirm" : "permission";
        const name = this.ctx.settings.name;
        const spaceOf = (id: number) => {
            const s = this.ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE id = $id", {
                id,
            }) as SpaceRow;
            return { slug: s.slug, name: s.name, logoUrl: logoUrl(this.ctx, s), thanks: s.thanks };
        };
        const invalid = () =>
            page(
                410,
                pages.messagePage(
                    this.chrome(v),
                    "Link expired",
                    "This link was used already or has expired. If you still want to answer, ask for a new one.",
                ),
            );
        if (method === "GET") {
            const token = v.url.searchParams.get("token") ?? "";
            const t = peekCustomerLink(this.ctx, v.ip, token, purpose);
            if (t === null) return invalid();
            const s = spaceOf(t.space_id);
            if (kind === "confirm")
                return page(
                    200,
                    pages.customerLinkPage(name, s, {
                        title: "Confirm your testimonial",
                        body: pages.confirmBody(token),
                    }),
                );
            const row = this.ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE id = $id", {
                id: t.space_id,
            }) as SpaceRow;
            const preview = { ...publicJson(this.ctx, t) };
            return page(
                200,
                pages.customerLinkPage(name, s, {
                    title: `May ${s.name} show your testimonial?`,
                    body: pages.permissionBody(token, preview, consentWording(row)),
                }),
            );
        }
        if (method !== "POST") return notAllowed("GET, POST");
        if (!this.sameOrigin(v)) return invalid();
        const form = await this.form(v);
        const token = form?.get("token") ?? "";
        let s: SpaceRow;
        try {
            s =
                kind === "confirm"
                    ? confirmSubmission(this.ctx, v.ip, token)
                    : await answerPermission(this.ctx, v.ip, token, form?.get("answer") === "yes");
        } catch (err) {
            if (err instanceof ApiError && err.status === 410) return invalid();
            throw err;
        }
        const yes = form?.get("answer") === "yes";
        return page(
            200,
            pages.customerLinkPage(name, spaceOf(s.id), {
                title: kind === "confirm" ? "Confirmed" : yes ? "Thank you" : "Understood",
                body: pages.plain(
                    kind === "confirm"
                        ? "Thank you: your testimonial is confirmed and will be read before it appears anywhere."
                        : yes
                          ? `Thank you. ${s.name} may now show your testimonial.`
                          : `${s.name} won't show your testimonial.`,
                ),
            }),
        );
    }

    private file(v: Visit, key: string): Response {
        this.ctx.limiter.take("publicIp", ipKey(v.ip));
        const f = /^[\w-]{10,64}$/.test(key)
            ? this.ctx.db.get<FileRow>("SELECT * FROM files WHERE key = $k", { k: key })
            : undefined;
        if (f === undefined) throw new ApiError(404, "no such file");
        // Logos and the files of published testimonials are public; the rest only for members.
        const isPublic =
            f.kind === "logo" ||
            this.ctx.db.get(
                `SELECT 1 FROM testimonials t WHERE (t.photo_file_id = $f OR t.video_file_id = $f) AND ${PUBLISHED}`,
                { f: f.id },
            ) !== undefined;
        if (!isPublic) {
            const who = this.principal(v);
            const member =
                who?.kind === "user" &&
                this.ctx.db.get("SELECT 1 FROM members WHERE space_id = $s AND user_id = $u", {
                    s: f.space_id,
                    u: who.userId,
                }) !== undefined;
            if (!member) throw new ApiError(404, "no such file");
        }
        return fileResponse(v.req, diskPath(this.ctx.settings.filesDir, f.location), f, isPublic);
    }

    private theme(slug: string): Response {
        const s = this.ctx.db.get<{ accent: string }>("SELECT accent FROM spaces WHERE slug = $s", {
            s: slug,
        });
        const accent = s && /^#[0-9a-f]{6}$/.test(s.accent) ? s.accent : "#2b5fd9";
        return new Response(`:root{--space-accent:${accent}}.pw-wall{--pw-accent:${accent}}\n`, {
            headers: {
                "content-type": "text/css; charset=utf-8",
                "cache-control": "public, max-age=300",
            },
        });
    }

    /** The hosted wall, or the same wall for an iframe on one of the space's allowed sites. */
    private wall(v: Visit, embed: boolean, slug: string): Response {
        const q = v.url.searchParams;
        const featured = q.get("featured") === "true" || q.get("featured") === "1";
        const limit = Number(q.get("limit"));
        const d = publicWall(this.ctx, v.ip, slug, {
            tag: (q.get("tag") ?? "").slice(0, 40),
            featured,
            limit: Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50,
        });
        const o = {
            layout: pick<Layout>(q.get("layout"), LAYOUT, "grid"),
            theme: pick<Theme>(q.get("theme"), THEME, "auto"),
        };
        if (!embed) return page(200, pages.wallPage(this.ctx.settings.name, d, o));
        const s = this.ctx.db.get<SpaceRow>("SELECT * FROM spaces WHERE slug = $s", {
            s: slug,
        }) as SpaceRow;
        // Only the space's own sites (and this server, for the preview) may frame it, and the
        // height is posted only to the one site the embed code names.
        const allowed = [...embedOrigins(s), this.origin];
        const asked = q.get("origin");
        const parent = asked !== null && allowed.includes(asked) ? asked : null;
        v.headers["content-security-policy"] =
            `${BASE_CSP}; form-action 'none'; frame-ancestors ${allowed.join(" ")}`;
        v.headers["x-frame-options"] = null;
        // Sites that isolate themselves (COEP) may still embed it.
        v.headers["cross-origin-resource-policy"] = "cross-origin";
        return page(200, pages.embedPage(d, { ...o, parentOrigin: parent }));
    }

    // --- signing in -------------------------------------------------------------------------

    private async login(v: Visit, method: string, rest: string[]): Promise<Response> {
        const [step, ...more] = rest;
        if (more.length > 0)
            return page(
                404,
                pages.messagePage(this.chrome(v), "Not found", "There is no such page."),
            );
        if (step === undefined) {
            if (method === "GET")
                return this.sessionUser(v)
                    ? redirect("/")
                    : page(
                          200,
                          pages.loginPage(
                              this.chrome(v),
                              null,
                              v.url.searchParams.get("sent") === "1",
                          ),
                      );
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            let userId: number;
            try {
                userId = signIn(
                    this.ctx,
                    v.ip,
                    form.get("email") ?? "",
                    form.get("password") ?? "",
                    form.get("code") ?? "",
                );
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                return page(err.status, pages.loginPage(this.chrome(v), err.message, false));
            }
            return this.startSession(v, userId);
        }
        if (step === "send") {
            if (method !== "POST") return notAllowed("POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            const r = await this.api.call(
                { kind: "anonymous" },
                v.ip,
                "requestSignInLink",
                { email: form.get("email") ?? "" },
                true,
            );
            if (r.status >= 400)
                return page(r.status, pages.loginPage(this.chrome(v), errorOf(r), false));
            return redirect("/login?sent=1");
        }
        if (step === "link") {
            if (method === "GET") {
                const token = v.url.searchParams.get("token") ?? "";
                const valid =
                    token.length > 0 && token.length < 200 && this.ctx.auth.peekSignInLink(token);
                return page(valid ? 200 : 400, pages.linkPage(this.chrome(v), token, valid));
            }
            if (method !== "POST") return notAllowed("GET, POST");
            const form = await this.trustedForm(v);
            if (form === null) return this.expired(v, "/login");
            const token = form.get("token") ?? "";
            const userId =
                token.length > 0 && token.length < 200
                    ? this.ctx.auth.consumeSignInLink(token)
                    : null;
            if (userId === null) return page(400, pages.linkPage(this.chrome(v), "", false));
            this.ctx.db.run(
                "INSERT INTO audit (at, actor, action, subject, detail) VALUES ($at, $a, 'user.signin', '', $d)",
                {
                    at: this.ctx.now(),
                    a: `user:${this.api.viewer({ kind: "user", userId, via: "session" }, v.ip).user?.email ?? userId}`,
                    d: JSON.stringify({ ip: v.ip, via: "email link" }),
                },
            );
            return this.startSession(v, userId);
        }
        return page(404, pages.messagePage(this.chrome(v), "Not found", "There is no such page."));
    }

    private startSession(v: Visit, userId: number, to = "/"): Response {
        // A fresh session for a fresh sign-in, never one chosen beforehand.
        this.ctx.auth.endSession(this.sessionToken(v));
        const token = this.ctx.auth.createSession(userId);
        v.setCookies.push(this.cookie("pw_session", token, 12 * 3600));
        v.cookies.set(this.cookieName("pw_session"), token);
        return redirect(to);
    }

    // --- forms --------------------------------------------------------------------------------

    /** A form post from one of the app's pages: one API operation, with the session and CSRF token. */
    private async doForm(v: Visit, user: Principal): Promise<Response> {
        const form = await this.trustedForm(v);
        if (form === null) return this.expired(v, "/");
        const back = localPath(form.get("_back"), "/");
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        const c = this.chrome(v);
        if (op === undefined || !isChange(op) || op.access === "operator" || op.upload || op.form)
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        const raw: Record<string, unknown> = {};
        for (const param of op.params) {
            const values = form.getAll(param.name);
            // A checkbox follows a hidden "false" of the same name: the last value wins.
            if (values.length > 0) raw[param.name] = values[values.length - 1];
        }
        const r = await this.api.call(user, v.ip, name, raw, true);
        if (r.status >= 400) {
            if (name === "finishTotp")
                return page(
                    r.status,
                    pages.totpPage(
                        c,
                        form.get("_secret") ?? "",
                        form.get("_otpauth") ?? "",
                        errorOf(r),
                        form.has("currentPassword"),
                    ),
                );
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    errorOf(r),
                    back,
                ),
            );
        }
        // biome-ignore lint/suspicious/noExplicitAny: answers read by shape
        const d = r.data as Record<string, any>;
        if (name === "createApiToken") return page(200, pages.tokenPage(c, d.token));
        if (name === "finishTotp" && user.kind === "user")
            return this.startSession(v, user.userId, "/account");
        if (name === "beginTotp") {
            const me = await this.getter(v, user)("me");
            return page(
                200,
                pages.totpPage(c, d.totpSecret, d.otpauth, null, me.user.signIn !== "email link"),
            );
        }
        if (name === "createSpace") return redirect(`/s/${d.space.slug}/settings`);
        if (name === "deleteSpace") return redirect("/");
        if (name === "createTestimonial")
            return redirect(`/s/${d.testimonial.space}/t/${d.testimonial.id}`);
        if (name === "deleteTestimonial") return redirect(back);
        return redirect(back);
    }

    // --- a space's pages ----------------------------------------------------------------------

    private async space(
        v: Visit,
        method: string,
        user: Principal,
        slug: string,
        rest: string[],
    ): Promise<Response> {
        const get = this.getter(v, user);
        const s = (await get("getSpace", { space: slug })).space;
        const c = this.chrome(v, { slug, name: s.name, role: s.role });
        const base = `/s/${slug}`;
        const [first, second, third, ...more] = rest;
        const q = v.url.searchParams;
        if (method === "POST") {
            if (first === "logo" && !second)
                return this.uploadForm(v, user, "uploadLogo", { space: slug }, `${base}/settings`);
            if (first === "t" && second && third === "media" && more.length === 0)
                return this.uploadForm(
                    v,
                    user,
                    "uploadMedia",
                    { testimonial: second },
                    `${base}/t/${second}`,
                );
            if (first === "import" && !second) return this.importForm(v, user, c, s);
            return notAllowed("GET");
        }
        if (method !== "GET") return notAllowed("GET");
        if (more.length > 0)
            return page(404, pages.messagePage(c, "Not found", "There is no such page.", base));
        const testimonial = async (id: string) => {
            const t = (await get("getTestimonial", { testimonial: id })).testimonial;
            if (t.space !== slug) throw new ApiError(404, "no such testimonial");
            return t;
        };
        if (first === undefined) {
            const status = q.get("status") ?? "pending";
            const params: Record<string, unknown> = { space: slug, limit: "200" };
            if (status !== "all") params.status = status;
            for (const k of ["tag", "q"]) if (q.get(k)) params[k] = q.get(k);
            const list = await get("listTestimonials", params);
            const tags = await get("listTags", { space: slug });
            return page(200, pages.inboxPage(c, s, list.testimonials, q, tags.tags));
        }
        if (first === "t" && second && !third)
            return page(200, pages.testimonialPage(c, s, await testimonial(second)));
        if (first === "t" && second && third === "delete") {
            const t = await testimonial(second);
            const plan = (await get("deleteTestimonial", { testimonial: second, dryRun: "true" }))
                .result.deleted;
            return page(
                200,
                pages.deletePreviewPage(
                    c,
                    `Delete the testimonial from ${t.name}`,
                    [
                        "the testimonial, its original words and its consent record",
                        `${plan.files} stored file(s): photo and video`,
                        `${plan.unsentEmails} unsent email(s) about it`,
                    ],
                    "deleteTestimonial",
                    { testimonial: second },
                    `${base}/t/${second}`,
                    base,
                ),
            );
        }
        if (first === "delete" && !second) {
            const plan = (await get("deleteSpace", { space: slug, dryRun: "true" })).result.deleted;
            return page(
                200,
                pages.deletePreviewPage(
                    c,
                    `Delete ${s.name}`,
                    [
                        `${plan.testimonials} testimonial(s)`,
                        `${plan.files} stored file(s): photos, videos and the logo`,
                        "its collection page, wall and embeds",
                    ],
                    "deleteSpace",
                    { space: slug },
                    `${base}/settings`,
                    "/",
                ),
            );
        }
        if (first === "new" && !second) return page(200, pages.newTestimonialPage(c, s));
        if (first === "import" && !second) return page(200, pages.importPage(c, s));
        if (first === "settings" && !second) return page(200, pages.settingsPage(c, s));
        if (first === "members" && !second)
            return page(
                200,
                pages.membersPage(c, s, (await get("listMembers", { space: slug })).members),
            );
        if (first === "share" && !second) {
            const origin = q.get("origin") ?? s.embedOrigins[0] ?? "";
            const o = {
                layout: pick(q.get("layout"), LAYOUT, "grid"),
                theme: pick(q.get("theme"), THEME, "auto"),
                tag: (q.get("tag") ?? "").slice(0, 40),
                featured: q.get("featured") === "true",
                origin: s.embedOrigins.includes(origin) ? origin : (s.embedOrigins[0] ?? ""),
            };
            const query = new URLSearchParams({ layout: o.layout, theme: o.theme });
            if (o.tag) query.set("tag", o.tag);
            if (o.featured) query.set("featured", "true");
            const preview = `/embed/${slug}?${query}&origin=${encodeURIComponent(this.origin)}`;
            if (o.origin) query.set("origin", o.origin);
            const src = `${this.ctx.baseUrl}/embed/${slug}?${query}`;
            return page(
                200,
                pages.sharePage(c, s, {
                    ...o,
                    src: preview,
                    snippet: pages.embedSnippet(
                        this.ctx.baseUrl,
                        slug,
                        src,
                        `What customers say about ${s.name}`,
                    ),
                }),
            );
        }
        if ((first === "export.html" || first === "export.json") && !second) {
            const params: Record<string, unknown> = { space: slug };
            for (const k of ["layout", "theme", "tag", "featured"])
                if (q.get(k)) params[k] = q.get(k);
            const d = await get("exportSpace", params);
            const htmlFile = first === "export.html";
            const { html: fragment, ...data } = d;
            return new Response(htmlFile ? fragment : JSON.stringify(data, null, 2), {
                headers: {
                    "content-type": htmlFile
                        ? "text/html; charset=utf-8"
                        : "application/json; charset=utf-8",
                    "content-disposition": `attachment; filename="${slug}-testimonials.${htmlFile ? "html" : "json"}"`,
                },
            });
        }
        return page(404, pages.messagePage(c, "Not found", "There is no such page.", base));
    }

    /** A file upload form: the CSRF token is checked before the file is read, then it streams. */
    private async uploadForm(
        v: Visit,
        user: Principal,
        op: "uploadLogo" | "uploadMedia",
        target: P,
        back: string,
    ): Promise<Response> {
        const boundary = boundaryOf(v.req.headers.get("content-type"));
        if (!this.sameOrigin(v) || boundary === null || v.req.body === null)
            return this.expired(v, back);
        const fields: Record<string, string> = {};
        for await (const part of multipartParts(v.req.body, boundary)) {
            if (part.filename === null) {
                fields[part.name] = await readField(part, 1024);
                continue;
            }
            if (!this.csrfValid(v, fields._csrf)) return this.expired(v, back);
            const raw: P = { ...target };
            if (op === "uploadMedia") raw.kind = fields.kind ?? "";
            const length = Number(v.req.headers.get("content-length") ?? Number.NaN);
            // The form's own fields take a little room; the file itself is at least this large.
            const declared = Number.isFinite(length) ? Math.max(0, length - 16 * 1024) : null;
            const r = await this.api.upload(user, v.ip, op, raw, part.body, declared);
            if (r.status >= 400)
                return page(
                    r.status,
                    pages.messagePage(this.chrome(v), "Upload failed", errorOf(r), back),
                );
            return redirect(back);
        }
        return this.expired(v, back);
    }

    /** The import form: a CSV file (or the text of one, from the dry run's page), checked first. */
    private async importForm(
        v: Visit,
        user: Principal,
        c: pages.Chrome,
        s: { slug: string },
    ): Promise<Response> {
        const back = `/s/${s.slug}/import`;
        const boundary = boundaryOf(v.req.headers.get("content-type"));
        if (!this.sameOrigin(v) || boundary === null || v.req.body === null)
            return this.expired(v, back);
        const values: Record<string, string> = {};
        const limit = 5 * 1024 * 1024;
        for await (const part of multipartParts(v.req.body, boundary)) {
            if (part.name !== "_csrf" && !this.csrfValid(v, values._csrf))
                return this.expired(v, back);
            const key = part.name === "file" ? "csv" : part.name;
            if (part.filename !== null && part.name !== "file") {
                await this.skip(part);
                continue;
            }
            if (part.name === "csv" && values.csv) {
                await this.skip(part);
                continue;
            }
            values[key] = await readField(
                part,
                part.name === "file" || part.name === "csv" ? limit : 4096,
            );
        }
        if (!this.csrfValid(v, values._csrf)) return this.expired(v, back);
        const params: Record<string, unknown> = {
            space: s.slug,
            csv: values.csv ?? "",
            dryRun: values.confirm !== "1",
        };
        for (const k of ["source", "map", "consentNote", "approve"])
            if (values[k]) params[k] = values[k];
        const r = await this.api.call(user, v.ip, "importCsv", params, true);
        if (r.status >= 400)
            return page(r.status, pages.importPage(c, s, { error: errorOf(r), values }));
        // biome-ignore lint/suspicious/noExplicitAny: read by shape
        const d = r.data as any;
        const dryRun = d.dryRun === true;
        return page(
            200,
            pages.importPage(c, s, { result: dryRun ? d.result.import : d.import, values, dryRun }),
        );
    }
}
