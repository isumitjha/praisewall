import { createReadStream, openAsBlob, statSync } from "node:fs";
import { type Api, type CallResult, validate } from "./api.ts";
import { BY_NAME, isChange, type Operation } from "./operations.ts";

/**
 * Whether a path parameter can be one URL segment. A URL resolves "." and ".." away, and a slash,
 * backslash or percent sign could split a segment or decode into one: any of them could send a
 * call to another endpoint than its operation's. Empty values would leave the segment out.
 */
export function safeSegment(value: unknown): boolean {
    const s = String(value ?? "");
    return s !== "" && s !== "." && s !== ".." && !/[/\\%]/.test(s);
}

export type UploadOp = "uploadMedia" | "uploadLogo";

/** The API as the CLI and the MCP server see it: in this process, or on a server. */
export interface Client {
    call(op: string, params: Record<string, unknown>, fromStrings?: boolean): Promise<CallResult>;
    /** Sends a local file as a photo, video or logo. */
    upload(op: UploadOp, params: Record<string, unknown>, file: string): Promise<CallResult>;
}

/** Straight to the database, as the operator: for commands run on the server itself. */
export class LocalClient implements Client {
    private readonly api: Api;

    constructor(api: Api) {
        this.api = api;
    }

    async call(
        op: string,
        params: Record<string, unknown>,
        fromStrings = false,
    ): Promise<CallResult> {
        return this.api.call({ kind: "operator" }, "local", op, params, fromStrings);
    }

    async upload(op: UploadOp, params: Record<string, unknown>, file: string): Promise<CallResult> {
        return this.api.upload(
            { kind: "operator" },
            "local",
            op,
            params,
            createReadStream(file),
            statSync(file).size,
        );
    }
}

type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

const fail = (error: string): CallResult => ({ status: 400, data: { error } });

/** Over HTTP with an API token, acting as the person who owns the token. */
export class HttpClient implements Client {
    private readonly base: string;
    private readonly token: string;
    private readonly fetch: FetchLike;

    constructor(base: string, token: string, fetchFn: FetchLike = fetch) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
        this.fetch = fetchFn;
    }

    /**
     * The operation's URL with its path parameters filled in, or an error. Every path value must
     * be one safe segment, and the URL as it will be sent must still match the operation's path:
     * nothing resolved away, split or decoded into another endpoint.
     */
    private url(op: Operation, params: Record<string, unknown>): URL | string {
        const unsafe = op.params.find((p) => p.in === "path" && !safeSegment(params[p.name]));
        if (unsafe !== undefined) return `${unsafe.name} can't be part of a URL path`;
        const path = op.path.replace(/\{(\w+)\}/g, (_m, key: string) =>
            encodeURIComponent(String(params[key])),
        );
        const url = new URL(this.base + path);
        const prefix = new URL(this.base).pathname.replace(/\/$/, "");
        const pattern = (prefix + op.path)
            .split(/\{\w+\}/)
            .map((part) => part.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
            .join("[^/]+");
        if (!new RegExp(`^${pattern}$`).test(url.pathname))
            return `${op.name} would not reach its own endpoint`;
        return url;
    }

    async call(
        name: string,
        raw: Record<string, unknown>,
        fromStrings = false,
    ): Promise<CallResult> {
        const op = BY_NAME.get(name);
        if (op === undefined)
            return { status: 404, data: { error: `no operation called ${name}` } };
        if (op.upload || op.form) return fail(`${name} sends a file; use upload`);
        let checked: ReturnType<typeof validate>;
        try {
            // Checked and typed here too, so command-line strings travel as proper JSON.
            checked = validate(op, raw, fromStrings);
        } catch (err) {
            return fail((err as Error).message);
        }
        const { params, dryRun } = checked;
        const url = this.url(op, params);
        if (typeof url === "string") return fail(url);
        const body: Record<string, unknown> = {};
        for (const p of op.params) {
            const value = params[p.name];
            if (value === undefined || p.in === "path") continue;
            if (p.in === "query") url.searchParams.set(p.name, String(value));
            else body[p.name] = value;
        }
        if (isChange(op) && dryRun) url.searchParams.set("dryRun", "true");
        const res = await this.fetch(url, {
            method: op.method,
            headers: {
                authorization: `Bearer ${this.token}`,
                "content-type": "application/json",
                accept: "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(60_000),
            ...(isChange(op) ? { body: JSON.stringify(body) } : {}),
        });
        return this.answer(res);
    }

    async upload(name: UploadOp, raw: Record<string, unknown>, file: string): Promise<CallResult> {
        const op = BY_NAME.get(name) as Operation;
        let checked: ReturnType<typeof validate>;
        try {
            checked = validate(op, raw, true);
        } catch (err) {
            return fail((err as Error).message);
        }
        const url = this.url(op, checked.params);
        if (typeof url === "string") return fail(url);
        for (const p of op.params)
            if (p.in === "query" && checked.params[p.name] !== undefined)
                url.searchParams.set(p.name, String(checked.params[p.name]));
        if (checked.dryRun) url.searchParams.set("dryRun", "true");
        const res = await this.fetch(url, {
            method: "POST",
            headers: {
                authorization: `Bearer ${this.token}`,
                "content-type": "application/octet-stream",
                accept: "application/json",
            },
            body: await openAsBlob(file),
            redirect: "error",
            signal: AbortSignal.timeout(3_600_000),
        });
        return this.answer(res);
    }

    private async answer(res: Response): Promise<CallResult> {
        const text = await res.text();
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = { error: text.trim().slice(0, 300) || res.statusText };
        }
        return { status: res.status, data };
    }
}
