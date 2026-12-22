import { appendFileSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { base32Decode, hotp, totpStep } from "../src/auth.ts";
import { backup, restore } from "../src/backup.ts";
import { diskPath } from "../src/core/files.ts";
import { reapplyErasures } from "../src/core/testimonials.ts";
import { Db } from "../src/db.ts";
import {
    ANON,
    type Answer,
    BASE,
    browser,
    jpeg,
    multipart,
    PASSWORD,
    type World,
    world,
} from "./helpers.ts";

const GOOD = { name: "Ana", text: "A testimonial of some length.", consent: "true" };

const postForm = (w: World, path: string, body: string, ip = "198.51.100.7") =>
    w.app.web.handle(
        new Request(BASE + path, {
            method: "POST",
            body,
            headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
        }),
        ip,
    );

describe("the public submission API", () => {
    it("refuses posts from other sites, which could make their visitors spam a space", async () => {
        const w = world();
        await w.space("acme");
        const form = (await w.app.api.call(ANON, "1.1.1.1", "getCollectionForm", { space: "acme" }))
            .data as Answer;
        w.clock.t += 5_000;
        const body = multipart({ formToken: form.formToken, ...GOOD, email: "victim@example.com" });
        for (const headers of [
            { origin: "https://evil.example" },
            { "sec-fetch-site": "cross-site" },
        ]) {
            const res = await w.app.web.handle(
                new Request(`${BASE}/api/spaces/acme/submissions`, {
                    method: "POST",
                    body: body.bytes,
                    headers: { "content-type": body.type, ...headers },
                }),
                "198.51.100.1",
            );
            expect(res.status).toBe(403);
        }
        expect(w.app.db.all("SELECT * FROM testimonials")).toEqual([]);
    });

    it("takes one submission per form token, whoever sends it", async () => {
        const w = world();
        await w.space("acme");
        const form = (await w.app.api.call(ANON, "1.1.1.1", "getCollectionForm", { space: "acme" }))
            .data as Answer;
        w.clock.t += 5_000;
        const send = (ip: string) => {
            const body = multipart({ formToken: form.formToken, ...GOOD });
            return w.app.web.handle(
                new Request(`${BASE}/api/spaces/acme/submissions`, {
                    method: "POST",
                    body: body.bytes,
                    headers: { "content-type": body.type, origin: BASE },
                }),
                ip,
            );
        };
        expect((await send("198.51.100.1")).status).toBe(201);
        for (const ip of ["198.51.100.2", "198.51.100.3"]) {
            const again = await send(ip);
            expect(again.status).toBe(400);
            expect(((await again.json()) as Answer).error).toContain("sent already");
        }
        expect(w.app.db.all("SELECT * FROM testimonials")).toHaveLength(1);
    });
});

/** Closes the app, restores `file` over its database, and opens it again as `serve` would. */
async function restored(w: World, file: string) {
    const dbPath = join(w.dir, "praisewall.db");
    w.app.db.close();
    const r = restore(dbPath, file, w.clock.t, (path) => new Db(path));
    const app = openApp({
        dbPath,
        baseUrl: BASE,
        settings: { ...w.app.ctx.settings },
        now: () => w.clock.t,
    });
    return { r, app, again: await reapplyErasures(app.ctx) };
}

describe("restoring an older backup", () => {
    it("keeps a customer's no and removed photos removed", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.submit(
            "acme",
            { ...GOOD, email: "ana@example.com" },
            { photo: { name: "p.jpg", bytes: jpeg() } },
        );
        const withPhoto = w.app.db.get<{ id: number }>("SELECT id FROM testimonials")?.id as number;
        await w.call(team.editor, "approveTestimonial", { testimonial: withPhoto });
        const photo = (await w.call(team.viewer, "getTestimonial", { testimonial: withPhoto }))
            .testimonial.photo;
        const asked = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "Ben",
                text: "Ben's words, published.",
                email: "ben@example.com",
                consentNote: "Said yes on a call",
                approve: true,
            })
        ).testimonial.id;
        const file = join(w.dir, "backup.db");
        backup(w.app.db, file);

        await w.call(team.editor, "requestPermission", { testimonial: asked });
        const token = /token=([\w-]+)/.exec(w.outbox().at(-1)?.body ?? "")?.[1] as string;
        expect((await postForm(w, "/permission", `token=${token}&answer=no`)).status).toBe(200);
        const stored = diskPath(
            join(w.dir, "files"),
            w.app.db.get<{ location: string }>("SELECT location FROM files")?.location as string,
        );
        copyFileSync(stored, `${stored}.kept`);
        await w.call(team.editor, "removeMedia", { testimonial: withPhoto, kind: "photo" });
        expect(existsSync(stored)).toBe(false);
        // The files directory is restored from the same time as the database.
        copyFileSync(`${stored}.kept`, stored);
        const log = readFileSync(join(w.dir, "erasures.jsonl"), "utf8");
        expect(log).toMatch(/"kind":"withdrawal","id":\d+/);
        expect(log).toMatch(/"kind":"file","id":\d+/);

        const { app, again } = await restored(w, file);
        expect(again).toMatchObject({ withdrawals: 1, files: 1, testimonials: 0, spaces: 0 });
        const wall = (await app.api.call(ANON, "1.1.1.1", "getWall", { space: "acme" }))
            .data as Answer;
        expect(wall.testimonials.map((t: Answer) => t.name)).toEqual(["Ana"]);
        expect(wall.testimonials[0].photo).toBeNull();
        const ben = (
            await app.api.call({ kind: "operator" }, "local", "getTestimonial", {
                testimonial: asked,
            })
        ).data as Answer;
        expect(ben.testimonial).toMatchObject({
            status: "rejected",
            consent: { state: "withdrawn" },
        });
        expect((await app.web.handle(new Request(photo.url), "1.1.1.1")).status).toBe(404);
        expect(app.db.all("SELECT * FROM files")).toEqual([]);
        expect(existsSync(stored)).toBe(false);
    });

    it("deletes again only the very rows that were deleted, not later ones with the same ID", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "Kept",
                text: "These words stay.",
            })
        ).testimonial.id;
        const created = w.app.db.get<{ created_at: number }>(
            "SELECT created_at FROM testimonials WHERE id = $id",
            { id },
        )?.created_at as number;
        appendFileSync(
            join(w.dir, "erasures.jsonl"),
            `${JSON.stringify({ at: 1, kind: "testimonial", id, created: created - 1 })}\n`,
        );
        expect(await reapplyErasures(w.app.ctx)).toMatchObject({ testimonials: 0 });
        expect(w.app.db.all("SELECT * FROM testimonials")).toHaveLength(1);
        appendFileSync(
            join(w.dir, "erasures.jsonl"),
            `${JSON.stringify({ at: 2, kind: "testimonial", id, created })}\n`,
        );
        expect(await reapplyErasures(w.app.ctx)).toMatchObject({ testimonials: 1 });
        expect(w.app.db.all("SELECT * FROM testimonials")).toEqual([]);
    });

    it("signs everyone out", async () => {
        const w = world();
        const team = await w.space("acme");
        const token = w.app.ctx.auth.createSession(team.ids.owner);
        const file = join(w.dir, "backup.db");
        backup(w.app.db, file);
        const { app } = await restored(w, file);
        expect(app.db.all("SELECT * FROM sessions")).toEqual([]);
        expect(app.ctx.auth.sessionUser(token)).toBeNull();
    });
});

describe("passwords and codes", () => {
    it("limit current-password guesses when changing it, and sign out every other session", async () => {
        const w = world();
        const me = w.user("me@example.com");
        const session = { kind: "user" as const, userId: me.id, via: "session" as const };
        const { totpSecret } = await w.call(session, "beginTotp");
        const code = () => hotp(base32Decode(totpSecret), totpStep(w.clock.t));
        for (let i = 0; i < 5; i++)
            await w.call(
                session,
                "finishTotp",
                { password: "a brand new password", code: code(), currentPassword: "guess" },
                401,
            );
        await w.call(
            session,
            "finishTotp",
            { password: "a brand new password", code: code(), currentPassword: PASSWORD },
            429,
        );

        const other = w.user("other@example.com");
        const elsewhere = w.app.ctx.auth.createSession(other.id);
        const here = browser(w, other.id);
        await w.call({ kind: "user", userId: other.id, via: "session" }, "beginTotp");
        const pending = w.app.db.get<{ totp_pending: string }>(
            "SELECT totp_pending FROM users WHERE id = $id",
            { id: other.id },
        )?.totp_pending as string;
        const res = await here.post("/do", {
            _op: "finishTotp",
            _back: "/account",
            password: "a brand new password",
            currentPassword: PASSWORD,
            code: hotp(base32Decode(pending), totpStep(w.clock.t)),
        });
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/account");
        expect(w.app.ctx.auth.sessionUser(elsewhere)).toBeNull();
        expect(w.app.ctx.auth.sessionUser(here.session as string)).toBeNull();
        const fresh = res.headers
            .getSetCookie()
            .find((c) => c.startsWith("__Host-pw_session="))
            ?.split(";")[0]
            ?.split("=")[1];
        expect(w.app.ctx.auth.sessionUser(fresh)).toBe(other.id);
    });

    it("pause password sign-in for an account after ten wrong codes with the right password, from any address", async () => {
        const w = world();
        const me = w.user("me@example.com");
        const b = browser(w, null);
        const attempt = (code: string, ip: string) =>
            w.app.web.handle(
                new Request(`${BASE}/login`, {
                    method: "POST",
                    body: new URLSearchParams({
                        _csrf: b.csrf,
                        email: "me@example.com",
                        password: PASSWORD,
                        code,
                    }).toString(),
                    headers: {
                        "content-type": "application/x-www-form-urlencoded",
                        origin: BASE,
                        cookie: "__Host-pw_csrf=csrf-seed-for-tests-0123456789",
                    },
                }),
                ip,
            );
        for (let i = 0; i < 10; i++)
            expect((await attempt("000000", `198.51.100.${i}`)).status).toBe(401);
        const right = await attempt(w.code(me.totp as string), "203.0.113.200");
        expect(right.status).toBe(401);
        expect(w.outbox().map((m) => m.subject)).toEqual([
            "Sign-ins to Praise are paused for your account",
        ]);
        expect(
            w.app.db.get("SELECT 1 FROM audit WHERE action = 'user.signin_paused'"),
        ).toBeDefined();
        w.clock.t += 16 * 60_000;
        expect((await attempt(w.code(me.totp as string), "203.0.113.201")).status).toBe(303);
    });
});
