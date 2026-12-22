import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, openApp } from "../src/app.ts";
import { base32Decode, hashPassword, hotp, newTotpSecret, totpStep } from "../src/auth.ts";
import type { Principal } from "../src/core/context.ts";

export const BASE = "https://praise.example.com";
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };
export const PASSWORD = "correct horse battery staple";
export const IP = "203.0.113.5";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
export type Answer = any;

export interface Team {
    slug: string;
    owner: Principal;
    editor: Principal;
    viewer: Principal;
    outsider: Principal;
    ids: { owner: number; editor: number; viewer: number; outsider: number };
}

export interface World {
    app: App;
    dir: string;
    clock: { t: number };
    call(
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        status?: number,
    ): Promise<Answer>;
    user(
        email: string,
        o?: { admin?: boolean; password?: boolean },
    ): { id: number; p: Principal; totp: string | null };
    code(totp: string): string;
    /** A space with an owner, an editor, a viewer and an outsider. */
    space(slug: string, settings?: Record<string, unknown>): Promise<Team>;
    /** Sends the collection form as a browser would, with a form token shown 5 seconds before. */
    submit(
        slug: string,
        fields: Record<string, string>,
        files?: Record<string, { name: string; bytes: Buffer }>,
        o?: { ip?: string; wait?: number; path?: string },
    ): Promise<Response>;
    /** The emails waiting in the outbox. */
    outbox(): { to: string; subject: string; body: string }[];
}

export function world(
    o: {
        maxPhotoBytes?: number;
        maxVideoBytes?: number;
        maxVideoSeconds?: number;
        maxPendingBytes?: number;
        minFreeBytes?: number;
    } = {},
): World {
    const dir = mkdtempSync(join(tmpdir(), "praisewall-test-"));
    mkdirSync(join(dir, "tmp"));
    const clock = { t: Date.UTC(2026, 11, 1, 12, 0, 0) };
    const app = openApp({
        dbPath: join(dir, "praisewall.db"),
        baseUrl: BASE,
        settings: {
            name: "Praise",
            filesDir: join(dir, "files"),
            tmpDir: join(dir, "tmp"),
            maxPhotoBytes: o.maxPhotoBytes ?? 256 * 1024,
            maxVideoBytes: o.maxVideoBytes ?? 512 * 1024,
            maxVideoSeconds: o.maxVideoSeconds ?? 60,
            maxPendingBytes: o.maxPendingBytes ?? 64 * 1024 * 1024,
            minFreeBytes: o.minFreeBytes ?? 0,
            erasureLog: join(dir, "erasures.jsonl"),
        },
        now: () => clock.t,
    });
    const w: World = {
        app,
        dir,
        clock,
        async call(who, op, params = {}, status) {
            const r = await app.api.call(who, IP, op, params);
            if (status !== undefined ? r.status !== status : r.status >= 400)
                throw new Error(
                    `${op} answered ${r.status} (wanted ${status ?? "success"}): ${JSON.stringify(r.data)}`,
                );
            return r.data;
        },
        user(email, opts = {}) {
            const totp = opts.password === false ? null : newTotpSecret();
            const { id } = app.db.run(
                "INSERT INTO users (email, name, admin, password_hash, totp_secret, created_at) VALUES ($e, $n, $a, $h, $t, $now)",
                {
                    e: email,
                    n: email.split("@")[0] as string,
                    a: opts.admin ? 1 : 0,
                    h: totp ? hashPassword(PASSWORD) : null,
                    t: totp,
                    now: clock.t,
                },
            );
            return { id, p: { kind: "user", userId: id, via: "session" }, totp };
        },
        code(totp) {
            return hotp(base32Decode(totp), totpStep(clock.t));
        },
        async space(slug, settings = {}) {
            const owner = w.user(`owner-${slug}@example.com`, { admin: true });
            const editor = w.user(`editor-${slug}@example.com`);
            const viewer = w.user(`viewer-${slug}@example.com`);
            const outsider = w.user(`outsider-${slug}@example.com`);
            await w.call(owner.p, "createSpace", { name: `Product ${slug}`, slug });
            if (Object.keys(settings).length > 0)
                await w.call(owner.p, "updateSpace", { space: slug, ...settings });
            for (const role of ["editor", "viewer"])
                await w.call(owner.p, "setMember", {
                    space: slug,
                    email: `${role}-${slug}@example.com`,
                    role,
                });
            return {
                slug,
                owner: owner.p,
                editor: editor.p,
                viewer: viewer.p,
                outsider: outsider.p,
                ids: {
                    owner: owner.id,
                    editor: editor.id,
                    viewer: viewer.id,
                    outsider: outsider.id,
                },
            };
        },
        async submit(slug, fields, files = {}, opts = {}) {
            const form = await app.api.call(ANON, opts.ip ?? IP, "getCollectionForm", {
                space: slug,
            });
            const token = (form.data as Answer).formToken ?? "missing";
            clock.t += opts.wait ?? 5_000;
            const body = multipart({ formToken: token, ...fields }, files);
            return app.web.handle(
                new Request(BASE + (opts.path ?? `/c/${slug}`), {
                    method: "POST",
                    body: body.bytes,
                    headers: { "content-type": body.type, origin: BASE },
                }),
                opts.ip ?? IP,
            );
        },
        outbox() {
            return app.db
                .all<{ to_addr: string; subject: string; body: string }>(
                    "SELECT * FROM outbox ORDER BY id",
                )
                .map((m) => ({ to: m.to_addr, subject: m.subject, body: m.body }));
        },
    };
    return w;
}

/** A multipart/form-data body: text fields first, then files, as browsers send them. */
export function multipart(
    fields: Record<string, string>,
    files: Record<string, { name: string; bytes: Buffer }> = {},
    boundary = "----praisewall-test-boundary",
): { bytes: Buffer; type: string } {
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields))
        parts.push(
            Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
            ),
        );
    for (const [k, f] of Object.entries(files))
        parts.push(
            Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
            ),
            f.bytes,
            Buffer.from("\r\n"),
        );
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return { bytes: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/** A signed-in browser: session and CSRF cookies, and the token the pages would carry. */
export function browser(w: World, userId: number | null) {
    const seed = "csrf-seed-for-tests-0123456789";
    const session = userId === null ? null : w.app.ctx.auth.createSession(userId);
    const cookie = `__Host-pw_csrf=${seed}${session ? `; __Host-pw_session=${session}` : ""}`;
    const csrf = w.app.ctx.auth.sign("csrf", `${seed}\u0000${session ?? ""}`);
    const send = (path: string, init: RequestInit = {}) =>
        w.app.web.handle(
            new Request(BASE + path, {
                ...init,
                headers: { cookie, ...(init.headers as Record<string, string>) },
            }),
            "203.0.113.9",
        );
    return {
        csrf,
        session,
        get: (path: string, headers: Record<string, string> = {}) => send(path, { headers }),
        post: (
            path: string,
            form: Record<string, string | string[]>,
            headers: Record<string, string> = {},
        ) => {
            const body = new URLSearchParams();
            for (const [k, v] of Object.entries({ _csrf: csrf, ...form }))
                for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
            return send(path, {
                method: "POST",
                body: body.toString(),
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    origin: BASE,
                    ...headers,
                },
            });
        },
        send,
    };
}

// --- media files, as small as their formats allow -------------------------------------------------

export function png(width = 64, height = 64, extra = Buffer.alloc(0)): Buffer {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "ascii");
    ihdr.writeUInt32BE(width, 8);
    ihdr.writeUInt32BE(height, 12);
    ihdr[16] = 8;
    ihdr[17] = 2;
    const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        ihdr,
        extra,
        iend,
    ]);
}

export function jpeg(width = 64, height = 48, comment = ""): Buffer {
    const app0 = Buffer.from([
        0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    ]);
    const com = comment
        ? Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from(comment)])
        : Buffer.alloc(0);
    if (comment) com.writeUInt16BE(comment.length + 2, 2);
    const sof = Buffer.from([
        0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    ]);
    sof.writeUInt16BE(height, 5);
    sof.writeUInt16BE(width, 7);
    return Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        app0,
        com,
        sof,
        Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9]),
    ]);
}

export function webp(width = 80, height = 60): Buffer {
    const b = Buffer.alloc(30);
    b.write("RIFF", 0, "ascii");
    b.writeUInt32LE(22, 4);
    b.write("WEBPVP8X", 8, "ascii");
    b.writeUInt32LE(10, 16);
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
    return b;
}

const vint = (n: number, length: number) => {
    const b = Buffer.alloc(length);
    b.writeUIntBE(n, 0, length);
    b[0] = (b[0] as number) | (0x80 >> (length - 1));
    return b;
};
const el = (id: number[], data: Buffer) =>
    Buffer.concat([Buffer.from(id), vint(data.length, 4), data]);
const UNKNOWN = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

/**
 * A WebM file as browsers record it: a segment and clusters of unknown size, no duration in its
 * header (unless `declared`), and blocks every 500 ms up to `ms`.
 */
export function webm(ms: number, o: { declared?: number; docType?: string } = {}): Buffer {
    const header = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from(o.docType ?? "webm")));
    const info: Buffer[] = [el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]))];
    if (o.declared !== undefined) {
        const d = Buffer.alloc(8);
        d.writeDoubleBE(o.declared);
        info.push(el([0x44, 0x89], d));
    }
    const clusters: Buffer[] = [];
    for (let start = 0; start <= ms; start += 10_000) {
        const blocks: Buffer[] = [];
        const tc = Buffer.alloc(4);
        tc.writeUInt32BE(start);
        blocks.push(el([0xe7], tc));
        for (let t = start; t <= Math.min(ms, start + 9_999); t += 500) {
            const block = Buffer.alloc(4 + 16);
            block[0] = 0x81;
            block.writeInt16BE(t - start, 1);
            block[3] = 0x80;
            blocks.push(el([0xa3], block));
        }
        if (ms - start < 10_000 && ms % 500 !== 0) {
            const block = Buffer.alloc(4);
            block[0] = 0x81;
            block.writeInt16BE(ms - start, 1);
            blocks.push(el([0xa3], block));
        }
        clusters.push(Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75]), UNKNOWN, ...blocks]));
    }
    const segment = Buffer.concat([
        Buffer.from([0x18, 0x53, 0x80, 0x67]),
        UNKNOWN,
        el([0x15, 0x49, 0xa9, 0x66], Buffer.concat(info)),
        ...clusters,
    ]);
    return Buffer.concat([header, segment]);
}

const box = (type: string, ...data: Buffer[]) => {
    const body = Buffer.concat(data);
    const h = Buffer.alloc(8);
    h.writeUInt32BE(body.length + 8);
    h.write(type, 4, "ascii");
    return Buffer.concat([h, body]);
};

/** An MP4 (or QuickTime, with brand "qt  ") file with its length in the movie header. */
export function mp4(ms: number, brand = "isom", payload = Buffer.alloc(64)): Buffer {
    const mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(ms, 16);
    const ftyp = box("ftyp", Buffer.from(brand), Buffer.alloc(4), Buffer.from(brand));
    return Buffer.concat([ftyp, box("moov", box("mvhd", mvhd)), box("mdat", payload)]);
}
