import {
    type Ctx,
    owned,
    type P,
    type Principal,
    type SpaceRow,
    space,
    type Viewer,
} from "./core/context.ts";
import {
    checkFile,
    discard,
    type FileKind,
    maxBytes,
    type TempFile,
    writeTemp,
} from "./core/files.ts";
import * as spaces from "./core/spaces.ts";
import * as testimonials from "./core/testimonials.ts";
import * as users from "./core/users.ts";
import { ApiError, badRequest, forbidden, tooLarge } from "./errors.ts";
import { importCsv } from "./importer/csv.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { VERSION } from "./version.ts";
import { exportSpace, getWall } from "./wall.ts";

export type { Principal } from "./core/context.ts";

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;
type Special = "health" | "submitTestimonial" | "uploadLogo" | "uploadMedia";

const HANDLERS: Record<Exclude<OpName, Special>, Handler> = {
    me: users.me,
    getCollectionForm: testimonials.getCollectionForm,
    getWall,
    requestPermissionLinks: testimonials.requestPermissionLinks,
    listSpaces: spaces.listSpaces,
    getSpace: spaces.getSpace,
    createSpace: spaces.createSpace,
    updateSpace: spaces.updateSpace,
    deleteSpace: spaces.deleteSpace,
    removeLogo: spaces.removeLogo,
    listMembers: spaces.listMembers,
    setMember: spaces.setMember,
    removeMember: spaces.removeMember,
    updateMembership: spaces.updateMembership,
    listTestimonials: testimonials.listTestimonials,
    getTestimonial: testimonials.getTestimonial,
    createTestimonial: testimonials.createTestimonial,
    updateTestimonial: testimonials.updateTestimonial,
    approveTestimonial: testimonials.approveTestimonial,
    rejectTestimonial: testimonials.rejectTestimonial,
    recordConsent: testimonials.recordConsent,
    requestPermission: testimonials.requestPermission,
    removeMedia: testimonials.removeMedia,
    deleteTestimonial: testimonials.deleteTestimonial,
    listTags: testimonials.listTags,
    importCsv,
    exportSpace,
    requestSignInLink: users.requestSignInLink,
    beginTotp: users.beginTotp,
    finishTotp: users.finishTotp,
    listApiTokens: users.listApiTokens,
    createApiToken: users.createApiToken,
    revokeApiToken: users.revokeApiToken,
    listUsers: users.listUsers,
    createUser: users.createUser,
    updateUser: users.updateUser,
    resetUser: users.resetUser,
    listAudit: users.listAudit,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/** Checks one value against its declared type. `loose` accepts the strings URLs and forms carry. */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer": {
            const n =
                loose && typeof value === "string" && /^-?\d{1,16}$/.test(value.trim())
                    ? Number(value)
                    : value;
            if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
            if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
            if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
            return n;
        }
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op) && !op.form) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw))
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        // An empty form field means "not given", except a text field in a body, where it clears.
        if (
            value === null ||
            (loose && value === "" && (param.type !== "string" || param.in !== "body"))
        )
            value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

export function asError(err: unknown): CallResult {
    if (err instanceof ApiError)
        return {
            status: err.status,
            data: { error: err.message },
            ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
        };
    if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
    throw err;
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly routes: Route[];

    constructor(ctx: Ctx) {
        this.ctx = ctx;
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path and its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    viewer(principal: Principal, ip: string): Viewer {
        const user = principal.kind === "user" ? users.userById(this.ctx, principal.userId) : null;
        return { principal, user: user?.disabled === 0 ? user : null, ip, after: [] };
    }

    private access(op: Operation, v: Viewer): void {
        const operator = v.principal.kind === "operator";
        if (op.access === "operator" && !operator)
            throw forbidden("only the praisewall CLI on the server can do this");
        if ((op.access === "user" || op.access === "admin") && v.user === null && !operator)
            throw new ApiError(401, "sign in first");
        if (op.access === "admin" && !operator && v.user?.admin !== 1)
            throw forbidden("only admins can do this");
        if (v.user !== null && v.principal.kind === "user" && v.principal.via === "token") {
            // A leaked token must not become an account, a role, a password or another token.
            if (op.sessionOnly)
                throw forbidden(
                    "sign in to the app to change accounts, members, passwords, authenticators or tokens",
                );
            // Scripts with API tokens are limited; the app's own pages make several calls per view.
            this.ctx.limiter.take("apiUser", `user:${v.user.id}`);
        }
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    async call(
        principal: Principal,
        ip: string,
        name: string,
        raw: P,
        fromStrings = false,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            if (op.upload) throw badRequest("uploads send the file as the request body");
            if (op.form) throw badRequest("submissions are sent as a multipart form");
            const { params, dryRun } = validate(op, raw, fromStrings);
            return await this.run(op, this.viewer(principal, ip), params, dryRun);
        } catch (err) {
            return asError(err);
        }
    }

    private async run(op: Operation, v: Viewer, params: P, dryRun: boolean): Promise<CallResult> {
        const ctx = this.ctx;
        this.access(op, v);
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            return { status: 200, data: { status: "ok", name: "praisewall", version: VERSION } };
        }
        const created = isChange(op) && /^create/.test(op.name) ? 201 : 200;
        const handler = HANDLERS[op.name as keyof typeof HANDLERS];
        const work = () => handler(ctx, v, params);
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        const data = ctx.db.tx(work);
        for (const f of v.after) await f();
        return { status: created, data };
    }

    /** A photo, video or logo sent as the request body, streamed to a temp file within its limit. */
    async upload(
        principal: Principal,
        ip: string,
        name: "uploadMedia" | "uploadLogo",
        raw: P,
        body: AsyncIterable<Uint8Array>,
        declared: number | null,
    ): Promise<CallResult> {
        let temp: TempFile | null = null;
        try {
            const op = BY_NAME.get(name) as Operation;
            const { params, dryRun } = validate(op, raw, true);
            const v = this.viewer(principal, ip);
            this.access(op, v);
            const kind: FileKind = name === "uploadLogo" ? "logo" : (params.kind as FileKind);
            const max = maxBytes(this.ctx, kind);
            if (declared !== null && declared > max)
                throw tooLarge(`files may be at most ${Math.floor(max / 1048576)} MB`);
            // Roles are checked before a byte is stored; a dry run stops there.
            const target =
                name === "uploadLogo"
                    ? { space: space(this.ctx, v, params.space, "owner").slug }
                    : {
                          testimonial: owned<{ id: number; space_id: number }>(
                              this.ctx,
                              v,
                              "SELECT id, space_id FROM testimonials WHERE id = $id",
                              params.testimonial,
                              "editor",
                              "testimonial",
                          ).id,
                      };
            if (dryRun) return { status: 200, data: { dryRun: true, result: { ...target, kind } } };
            if (v.principal.kind !== "operator")
                this.ctx.limiter.take("uploadUser", `user:${v.user?.id}`);
            temp = await writeTemp(this.ctx, body, max);
            const data =
                name === "uploadLogo"
                    ? await spaces.setLogo(
                          this.ctx,
                          v,
                          params,
                          temp,
                          await checkFile(this.ctx, temp, "logo"),
                      )
                    : await testimonials.attachMedia(this.ctx, v, params, temp);
            temp = null;
            for (const f of v.after) await f();
            return { status: 200, data };
        } catch (err) {
            return asError(err);
        } finally {
            await discard(temp);
        }
    }

    /**
     * The first half of a public submission: run before any file in it is read, so a request
     * over the limits or with a bad form token is refused before it can fill the disk.
     */
    beginSubmission(ip: string, slug: unknown, fields: P): SpaceRow {
        return testimonials.beginSubmission(this.ctx, ip, slug, fields);
    }

    /** The rest: checks the fields and the files' bytes, stores them, and answers. */
    async finishSubmission(
        s: SpaceRow,
        fields: P,
        files: testimonials.SubmittedFiles,
    ): Promise<CallResult> {
        try {
            const op = BY_NAME.get("submitTestimonial") as Operation;
            const { params } = validate(op, { ...fields, space: s.slug }, true);
            return {
                status: 201,
                data: await testimonials.finishSubmission(this.ctx, s, params, files),
            };
        } catch (err) {
            await discard(files.photo, files.video);
            return asError(err);
        }
    }
}
