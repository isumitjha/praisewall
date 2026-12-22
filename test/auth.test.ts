import { describe, expect, it } from "vitest";
import { type Answer, BASE, browser, jpeg, OPERATOR, PASSWORD, world } from "./helpers.ts";

const form = (
    w: ReturnType<typeof world>,
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
) => {
    const b = browser(w, null);
    return b.post(path, fields, headers);
};

describe("signing in", () => {
    it("needs the password and a fresh TOTP code, each code once", async () => {
        const w = world();
        const me = w.user("me@example.com", { admin: true });
        const code = w.code(me.totp as string);
        const wrong = await form(w, "/login", { email: "me@example.com", password: "nope", code });
        expect(wrong.status).toBe(401);
        expect(await wrong.text()).toContain("wrong email, password or code");
        const ok = await form(w, "/login", { email: "ME@example.com", password: PASSWORD, code });
        expect(ok.status).toBe(303);
        const cookie = ok.headers.getSetCookie().find((c) => c.startsWith("__Host-pw_session="));
        expect(cookie).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/);
        const again = await form(w, "/login", {
            email: "me@example.com",
            password: PASSWORD,
            code,
        });
        expect(again.status).toBe(401);
        const noCsrf = await form(w, "/login", {
            email: "me@example.com",
            password: PASSWORD,
            code,
            _csrf: "forged",
        });
        expect(noCsrf.status).toBe(403);
        w.clock.t += 30_000;
        const session = (
            ok.headers.getSetCookie().find((c) => c.startsWith("__Host-pw_session=")) as string
        ).split(";")[0];
        const home = await w.app.web.handle(
            new Request(`${BASE}/`, { headers: { cookie: session as string } }),
            "1.1.1.1",
        );
        expect(home.status).toBe(200);
        await w.call(me.p, "updateUser", { user: me.id, disabled: true }, 409);
    });

    it("limits guessing per address and per account, and says the same whatever was wrong", async () => {
        const w = world();
        const me = w.user("me@example.com");
        for (let i = 0; i < 5; i++)
            await form(w, "/login", {
                email: "me@example.com",
                password: PASSWORD,
                code: "000000",
            });
        const limited = await form(w, "/login", {
            email: "me@example.com",
            password: PASSWORD,
            code: w.code(me.totp as string),
        });
        expect(limited.status).toBe(429);
        const unknown = await form(
            w,
            "/login",
            { email: "who@example.com", password: "x", code: "123456" },
            {},
        );
        expect(await unknown.text()).toContain("wrong email, password or code");
    });

    it("signs invited people in with one-time links until they set a password", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.call(team.owner, "setMember", {
            space: "acme",
            email: "new@example.com",
            role: "editor",
        });
        const invite = w.outbox().find((m) => m.to === "new@example.com");
        expect(invite?.subject).toBe("You're invited to Product acme");
        const token = /token=([\w-]+)/.exec(invite?.body ?? "")?.[1] as string;
        const b = browser(w, null);
        const show = await b.get(`/login/link?token=${token}`);
        expect(await show.text()).toContain("Continue to Praise");
        const signed = await b.post("/login/link", { token });
        expect(signed.status).toBe(303);
        expect((await b.post("/login/link", { token })).status).toBe(400);
        // Asking for a link never says whether the address has an account.
        const r1 = await form(w, "/login/send", { email: "new@example.com" });
        const r2 = await form(w, "/login/send", { email: "nobody@example.com" });
        expect(r1.headers.get("location")).toBe("/login?sent=1");
        expect(r2.headers.get("location")).toBe("/login?sent=1");
        expect(w.outbox().filter((m) => m.to === "nobody@example.com")).toEqual([]);
        // Once they have a password, links stop working.
        const id = w.app.db.get<{ id: number }>(
            "SELECT id FROM users WHERE email = 'new@example.com'",
        )?.id as number;
        const p = { kind: "user" as const, userId: id, via: "session" as const };
        const { totpSecret } = await w.call(p, "beginTotp");
        const { base32Decode, hotp, totpStep } = await import("../src/auth.ts");
        await w.call(
            p,
            "finishTotp",
            { password: "short", code: hotp(base32Decode(totpSecret), totpStep(w.clock.t)) },
            400,
        );
        await w.call(p, "finishTotp", {
            password: "a long enough password",
            code: hotp(base32Decode(totpSecret), totpStep(w.clock.t)),
        });
        const late = /token=([\w-]+)/.exec(
            w
                .outbox()
                .filter((m) => m.to === "new@example.com")
                .at(-1)?.body ?? "",
        )?.[1] as string;
        expect((await b.post("/login/link", { token: late })).status).toBe(400);
    });

    it("lets scripts use API tokens, and disabling an account ends its sessions and tokens", async () => {
        const w = world();
        const team = await w.space("acme");
        const { token } = await w.call(team.editor, "createApiToken", { label: "laptop" });
        expect(token).toMatch(/^pw_[\w-]{43}$/);
        const api = (path: string, init: RequestInit = {}) =>
            w.app.web.handle(
                new Request(BASE + path, {
                    ...init,
                    headers: {
                        authorization: `Bearer ${token}`,
                        ...(init.headers as Record<string, string>),
                    },
                }),
                "1.1.1.1",
            );
        expect((await api("/api/spaces")).status).toBe(200);
        const created = await api("/api/spaces/acme/testimonials", {
            method: "POST",
            body: JSON.stringify({ name: "Api", text: "Made through the API." }),
            headers: { "content-type": "application/json" },
        });
        expect(created.status).toBe(201);
        const form = await api("/api/spaces/acme/testimonials", {
            method: "POST",
            body: "name=x&text=y",
            headers: { "content-type": "application/x-www-form-urlencoded" },
        });
        expect(form.status).toBe(415);
        expect(
            (
                await api("/api/spaces/acme/testimonials?dryRun=true&extra=1", {
                    method: "POST",
                    body: "{}",
                    headers: { "content-type": "application/json" },
                })
            ).status,
        ).toBe(400);
        // Files of testimonials not yet published: for members, by session or by token.
        await w.submit(
            "acme",
            { name: "Pic", text: "A photo comes with this one.", consent: "true" },
            { photo: { name: "p.jpg", bytes: jpeg() } },
        );
        const key = w.app.db.get<{ key: string }>("SELECT key FROM files")?.key;
        expect((await api(`/files/${key}`)).status).toBe(200);
        expect(
            (await w.app.web.handle(new Request(`${BASE}/files/${key}`), "1.1.1.1")).status,
        ).toBe(404);
        const wrong = await w.app.web.handle(
            new Request(`${BASE}/api/spaces`, { headers: { authorization: "Bearer pw_nope" } }),
            "1.1.1.1",
        );
        expect(wrong.status).toBe(401);
        await w.call(team.owner, "updateUser", { user: team.ids.editor, disabled: true });
        expect((await api("/api/spaces")).status).toBe(401);
        const audit = (await w.call(OPERATOR, "listAudit", { action: "user." })).entries.map(
            (e: Answer) => e.action,
        );
        expect(audit).toContain("user.update");
    });
});

describe("every response", () => {
    it("carries the security headers, and the app has no third-party anything", async () => {
        const w = world();
        await w.space("acme");
        for (const path of [
            "/login",
            "/c/acme",
            "/w/acme",
            "/healthz",
            "/api/health",
            "/static/style.css",
        ]) {
            const res = await w.app.web.handle(new Request(BASE + path), "1.1.1.1");
            expect(res.status, path).toBe(200);
            expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
            expect(res.headers.get("strict-transport-security"), path).toBe("max-age=31536000");
            expect(res.headers.get("referrer-policy"), path).toBe("same-origin");
            expect(res.headers.get("content-security-policy"), path).toMatch(/default-src 'none'/);
        }
        const health: Answer = await (
            await w.app.web.handle(new Request(`${BASE}/api/health`), "1.1.1.1")
        ).json();
        expect(health).toMatchObject({ status: "ok", name: "praisewall" });
        expect(typeof health.version).toBe("string");
        const { STYLE, COLLECT_SCRIPT, EMBED_SCRIPT } = await import("../src/style.ts");
        for (const asset of [STYLE, COLLECT_SCRIPT, EMBED_SCRIPT])
            expect(asset).not.toMatch(/https?:\/\//);
    });

    it("refuses state changes from other sites and treats a forged Host as nothing", async () => {
        const w = world();
        const team = await w.space("acme");
        const b = browser(w, team.ids.owner);
        const cross = await b.send("/api/spaces/acme", {
            method: "PATCH",
            body: JSON.stringify({ name: "Hijacked" }),
            headers: {
                "content-type": "application/json",
                origin: "https://evil.example",
                "x-csrf-token": b.csrf,
            },
        });
        expect(cross.status).toBe(403);
        const site = await b.send("/api/spaces/acme", {
            method: "PATCH",
            body: JSON.stringify({ name: "Hijacked" }),
            headers: {
                "content-type": "application/json",
                "sec-fetch-site": "cross-site",
                "x-csrf-token": b.csrf,
            },
        });
        expect(site.status).toBe(403);
        const logout = await b.post("/logout", { _csrf: "nope" });
        expect(logout.status).toBe(403);
        expect((await w.call(OPERATOR, "getSpace", { space: "acme" })).space.name).toBe(
            "Product acme",
        );
    });

    it("never let an API token create or raise an account, a role or a credential", async () => {
        const w = world();
        const team = await w.space("acme");
        const owner = { kind: "user" as const, userId: team.ids.owner, via: "token" as const };
        const outsider = w.app.db.get<{ id: number }>(
            "SELECT id FROM users WHERE email = 'outsider-acme@example.com'",
        )?.id as number;
        const attempts: [string, Record<string, unknown>][] = [
            ["createUser", { email: "new@example.com", admin: true }],
            ["updateUser", { user: team.ids.viewer, admin: true }],
            ["setMember", { space: "acme", email: "outsider-acme@example.com", role: "owner" }],
            ["removeMember", { space: "acme", user: team.ids.editor }],
            ["createApiToken", { label: "more" }],
            ["beginTotp", {}],
            ["finishTotp", { password: "a long enough password", code: "123456" }],
            ["resetUser", { email: "owner-acme@example.com" }],
        ];
        const { OPERATIONS } = await import("../src/operations.ts");
        expect(attempts.map(([op]) => op).sort()).toEqual(
            OPERATIONS.filter((o) => o.sessionOnly)
                .map((o) => o.name)
                .sort(),
        );
        for (const [op, params] of attempts) {
            const r = await w.app.api.call(owner, "1.1.1.1", op, params);
            expect(r.status, op).toBe(403);
        }
        expect(w.app.db.get("SELECT 1 FROM users WHERE email = 'new@example.com'")).toBeUndefined();
        expect(
            w.app.db.all("SELECT role FROM members WHERE user_id = $u", { u: outsider }),
        ).toEqual([]);
        expect(w.app.db.all("SELECT * FROM api_tokens")).toEqual([]);
        // The same person, signed in to the app, may.
        await w.call(team.owner, "setMember", {
            space: "acme",
            email: "outsider-acme@example.com",
            role: "viewer",
        });
        // Over HTTP with a token, too.
        const token = w.app.ctx.auth.createApiToken(team.ids.owner, "script").token;
        const res = await w.app.web.handle(
            new Request(`${BASE}/api/users`, {
                method: "POST",
                body: JSON.stringify({ email: "x@example.com", admin: true }),
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            }),
            "1.1.1.1",
        );
        expect(res.status).toBe(403);
        const openapi = (await import("../src/openapi.ts")).buildOpenApi() as Answer;
        expect(openapi.paths["/api/users"].post.security).toEqual([{ session: [] }]);
        expect(openapi.paths["/api/spaces"].get.security).toEqual([
            { bearer: [] },
            { session: [] },
        ]);
    });
});
