import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diskPath } from "../src/core/files.ts";
import { stripMetadata } from "../src/core/photos.ts";
import { serveRequest } from "../src/node.ts";
import {
    ANON,
    type Answer,
    BASE,
    jpeg,
    mp4,
    multipart,
    png,
    webm,
    webp,
    world,
} from "./helpers.ts";

const GOOD = {
    name: "Ana Lima",
    title: "Head of Data",
    company: "Northwind",
    rating: "5",
    text: "It cut our weekly reporting from a day to an hour.",
    consent: "true",
};

const rows = (w: ReturnType<typeof world>) =>
    w.app.db.all<Answer>("SELECT * FROM testimonials ORDER BY id");
const storedFiles = (w: ReturnType<typeof world>) => {
    try {
        return readdirSync(join(w.dir, "files"), { recursive: true }).filter((f) =>
            String(f).includes("/"),
        );
    } catch {
        return [];
    }
};

describe("the collection page", () => {
    it("shows the space's branding, prompt, consent wording and a form token, and no third-party script", async () => {
        const w = world();
        await w.space("acme", { headline: "Tell us about Acme", prompt: "What changed for you?" });
        const res = await w.app.web.handle(new Request(`${BASE}/c/acme`), "198.51.100.1");
        expect(res.status).toBe(200);
        const page = await res.text();
        expect(page).toContain("Tell us about Acme");
        expect(page).toContain("What changed for you?");
        expect(page).toContain("I agree that Product acme may publish this testimonial");
        expect(page).toMatch(/name="formToken" value="\d+\.\d+\.[\w-]{12}\.[\w-]+"/);
        expect(page).toContain('src="/static/collect.js"');
        expect(page).not.toMatch(/<script[^>]+src="https?:/);
        expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
        expect(res.headers.get("content-security-policy")).toContain("media-src 'self' blob:");
        expect(res.headers.get("permissions-policy")).toContain("camera=(self)");
        expect((await w.app.web.handle(new Request(`${BASE}/c/nope`), "198.51.100.1")).status).toBe(
            404,
        );
    });

    it("stores a valid submission as pending, with the exact consent wording and the time", async () => {
        const w = world();
        await w.space("acme");
        const res = await w.submit("acme", GOOD, { photo: { name: "me.jpg", bytes: jpeg() } });
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/c/acme/thanks");
        const [t] = rows(w);
        expect(t).toMatchObject({
            status: "pending",
            name: "Ana Lima",
            rating: 5,
            consent: "given",
            consent_at: w.clock.t,
            source: "form",
        });
        expect(t.consent_text).toMatch(
            /^I agree that Product acme may publish this testimonial, with my name, job title, company, photo and video/,
        );
        const photo = w.app.db.get<Answer>("SELECT * FROM files WHERE id = $id", {
            id: t.photo_file_id,
        });
        expect(photo).toMatchObject({ kind: "photo", mime: "image/jpeg", width: 64, height: 48 });
        // Stored under a generated name, never the uploader's.
        expect(photo.location).toMatch(/^\d+\/[\w-]{32}$/);
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
        const thanks = await w.app.web.handle(new Request(`${BASE}/c/acme/thanks`), "198.51.100.1");
        expect(await thanks.text()).toContain("We read every testimonial");
    });

    it("refuses submissions without consent, a name or words, and keeps what was typed", async () => {
        const w = world();
        await w.space("acme");
        const cases: [Record<string, string>, RegExp][] = [
            [{ ...GOOD, consent: "" }, /consent is required/],
            [{ ...GOOD, consent: "false" }, /tick the box/],
            [{ ...GOOD, name: "" }, /name is required/],
            [{ ...GOOD, text: "ok" }, /at least 10 characters/],
            [{ ...GOOD, rating: "6" }, /rating must be at most 5/],
            [{ ...GOOD, email: "not-an-address" }, /email is not a valid address/],
            [{ ...GOOD, text: "x".repeat(5001) }, /text must be at most 5000/],
            [{ ...GOOD, colour: "red" }, /unknown parameter colour/],
        ];
        for (const [i, [fields, error]] of cases.entries()) {
            const res = await w.submit("acme", fields, {}, { ip: `198.51.100.${i}` });
            const page = await res.text();
            expect(res.status, JSON.stringify(fields).slice(0, 80)).toBe(400);
            expect(page).toMatch(error);
        }
        const res = await w.submit("acme", { ...GOOD, consent: "" }, {}, { ip: "198.51.100.99" });
        expect(await res.text()).toContain('value="Ana Lima"');
        expect(rows(w)).toEqual([]);
    });

    it("takes a video instead of words, and refuses photos and videos the space doesn't collect", async () => {
        const w = world();
        await w.space("acme");
        expect(
            (
                await w.submit(
                    "acme",
                    { ...GOOD, text: "" },
                    { video: { name: "v.webm", bytes: webm(12_000) } },
                )
            ).status,
        ).toBe(303);
        const video = w.app.db.get<Answer>("SELECT * FROM files WHERE kind = 'video'");
        expect(video).toMatchObject({ mime: "video/webm", duration_ms: 12_000 });
        await w.call({ kind: "operator" }, "updateSpace", {
            space: "acme",
            collectVideo: false,
            collectPhoto: false,
        });
        const r1 = await w.submit("acme", GOOD, { video: { name: "v.webm", bytes: webm(3_000) } });
        expect(r1.status).toBe(400);
        expect(await r1.text()).toContain("take videos");
        const r2 = await w.submit("acme", GOOD, { photo: { name: "p.png", bytes: png() } });
        expect(await r2.text()).toContain("take photos");
        expect(storedFiles(w)).toHaveLength(1);
    });

    it("answers the same to a filled honeypot, but stores nothing", async () => {
        const w = world();
        await w.space("acme");
        const res = await w.submit(
            "acme",
            { ...GOOD, website: "https://spam.example" },
            { photo: { name: "a.png", bytes: png() } },
        );
        expect(res.status).toBe(303);
        expect(rows(w)).toEqual([]);
        expect(storedFiles(w)).toEqual([]);
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
        expect(
            w.app.db.get<Answer>("SELECT action FROM audit WHERE action = 'testimonial.spam'"),
        ).toBeDefined();
    });

    it("refuses forms sent too fast, too late, with a forged token or a token for another space", async () => {
        const w = world();
        await w.space("acme");
        await w.space("other");
        const fast = await w.submit("acme", GOOD, {}, { wait: 1_000 });
        expect(fast.status).toBe(400);
        expect(await fast.text()).toContain("quicker than a person");
        const late = await w.submit("acme", GOOD, {}, { wait: 25 * 3_600_000 });
        expect(await late.text()).toContain("this form has expired");
        const form = (
            await w.app.api.call(ANON, "1.1.1.1", "getCollectionForm", { space: "other" })
        ).data as Answer;
        w.clock.t += 10_000;
        const [id, at, mac] = form.formToken.split(".");
        for (const token of [
            `${id}.${at}.${mac}x`,
            `${Number(id) - 1}.${at}.${mac}`,
            form.formToken,
        ]) {
            const res = await w.submit("acme", { ...GOOD, formToken: token });
            expect(res.status).toBe(400);
        }
        expect(rows(w)).toEqual([]);
    });

    it("limits submissions per address and per space, before reading any file", async () => {
        const w = world();
        await w.space("acme");
        for (let i = 0; i < 5; i++)
            expect(
                (await w.submit("acme", { ...GOOD, text: `Great product, number ${i}` })).status,
            ).toBe(303);
        const res = await w.submit("acme", GOOD, { video: { name: "v.webm", bytes: webm(2_000) } });
        expect(res.status).toBe(429);
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
        // Another address may still send one.
        expect((await w.submit("acme", GOOD, {}, { ip: "198.51.100.77" })).status).toBe(303);
        for (let i = 0; i < 200; i++)
            w.app.ctx.limiter.hit("submitSpace", String(rows(w)[0].space_id));
        expect((await w.submit("acme", GOOD, {}, { ip: "198.51.100.78" })).status).toBe(429);
    });

    it("refuses a cross-site form post", async () => {
        const w = world();
        await w.space("acme");
        const res = await w.app.web.handle(
            new Request(`${BASE}/c/acme`, {
                method: "POST",
                body: "name=x",
                headers: {
                    "content-type": "application/x-www-form-urlencoded",
                    origin: "https://evil.example",
                },
            }),
            "198.51.100.1",
        );
        expect(res.status).toBe(403);
    });

    it("can confirm the email address first; unconfirmed ones are hidden and deleted after a week", async () => {
        const w = world();
        await w.space("acme", { confirmEmail: true });
        const missing = await w.submit("acme", GOOD);
        expect(await missing.text()).toContain("email is required");
        const res = await w.submit("acme", { ...GOOD, email: "Ana@Example.com" });
        expect(res.headers.get("location")).toBe("/c/acme/thanks?confirm=1");
        expect(rows(w)[0]).toMatchObject({ status: "unconfirmed", email: "ana@example.com" });
        const [mail] = w.outbox();
        expect(mail?.to).toBe("ana@example.com");
        const token = /token=([\w-]+)/.exec(mail?.body ?? "")?.[1] as string;
        // Opening the link only shows a button, so mail scanners can't confirm it.
        const show = await w.app.web.handle(
            new Request(`${BASE}/confirm?token=${token}`),
            "198.51.100.1",
        );
        expect(await show.text()).toContain("Confirm it's from me");
        expect(rows(w)[0].status).toBe("unconfirmed");
        const confirm = () =>
            w.app.web.handle(
                new Request(`${BASE}/confirm`, {
                    method: "POST",
                    body: `token=${token}`,
                    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
                }),
                "198.51.100.1",
            );
        expect((await confirm()).status).toBe(200);
        expect(rows(w)[0].status).toBe("pending");
        expect((await confirm()).status).toBe(410);

        await w.submit(
            "acme",
            { ...GOOD, email: "bot@example.com" },
            { photo: { name: "p.png", bytes: png() } },
            { ip: "198.51.100.3" },
        );
        expect(storedFiles(w)).toHaveLength(1);
        w.clock.t += 8 * 86_400_000;
        const { purgeUnconfirmed } = await import("../src/core/testimonials.ts");
        expect(await purgeUnconfirmed(w.app.ctx)).toBe(1);
        expect(rows(w).map((r) => r.status)).toEqual(["pending"]);
        expect(storedFiles(w)).toEqual([]);
        expect(w.outbox().map((m) => m.to)).toEqual([
            "ana@example.com",
            "owner-acme@example.com",
            "editor-acme@example.com",
        ]);
    });

    it("takes the same submission through the JSON API as multipart, and refuses JSON", async () => {
        const w = world();
        await w.space("acme");
        const res = await w.submit("acme", GOOD, {}, { path: "/api/spaces/acme/submissions" });
        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ received: true, confirmEmail: false });
        const json = await w.app.web.handle(
            new Request(`${BASE}/api/spaces/acme/submissions`, {
                method: "POST",
                body: JSON.stringify(GOOD),
                headers: { "content-type": "application/json" },
            }),
            "198.51.100.1",
        );
        expect(json.status).toBe(415);
        expect(
            (await w.app.api.call(ANON, "1.1.1.1", "submitTestimonial", { space: "acme" })).status,
        ).toBe(400);
    });
});

describe("customers taking their permission back", () => {
    const ask = (w: ReturnType<typeof world>, address: string, origin = BASE) =>
        w.app.web.handle(
            new Request(`${BASE}/c/acme/withdraw`, {
                method: "POST",
                body: new URLSearchParams({ email: address }).toString(),
                headers: { "content-type": "application/x-www-form-urlencoded", origin },
            }),
            "198.51.100.1",
        );
    const linksTo = (w: ReturnType<typeof world>, address: string) =>
        w
            .outbox()
            .filter((m) => m.to === address && m.subject === "Your testimonial for Product acme");
    const answer = (w: ReturnType<typeof world>, token: string, yes: boolean) =>
        w.app.web.handle(
            new Request(`${BASE}/permission`, {
                method: "POST",
                body: `token=${token}&answer=${yes ? "yes" : "no"}`,
                headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
            }),
            "198.51.100.1",
        );

    it("emails a link to each testimonial sent from an address, where the customer can say no", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.submit("acme", { ...GOOD, email: "ana@example.com" });
        const published = rows(w)[0].id;
        await w.call(team.editor, "approveTestimonial", { testimonial: published });
        const byHand = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "Ana Lima",
                text: "Said on a call that it saves her a day a week.",
                email: "ana@example.com",
            })
        ).testimonial.id;
        await w.submit("acme", { ...GOOD, email: "bo@example.com" }, {}, { ip: "198.51.100.7" });
        for (const path of ["/c/acme", "/c/acme/thanks"]) {
            const page = await w.app.web.handle(new Request(BASE + path), "198.51.100.1");
            expect(await page.text(), path).toContain('href="/c/acme/withdraw"');
        }
        const form = await w.app.web.handle(new Request(`${BASE}/c/acme/withdraw`), "198.51.100.1");
        expect(await form.text()).toContain('<form method="post" action="/c/acme/withdraw">');

        const known = await ask(w, " Ana@Example.com ");
        const unknown = await ask(w, "nobody@example.com");
        expect([known.status, unknown.status]).toEqual([200, 200]);
        // The same page whether or not the address sent anything.
        const sent = await known.text();
        expect(sent).toContain("If that address sent testimonials to Product acme");
        expect(await unknown.text()).toBe(sent);
        expect(linksTo(w, "nobody@example.com")).toEqual([]);
        expect(linksTo(w, "bo@example.com")).toEqual([]);
        const tokens = linksTo(w, "ana@example.com").map(
            (m) => /permission\?token=([\w-]+)/.exec(m.body)?.[1] as string,
        );
        expect(tokens).toHaveLength(2);
        expect(
            w.app.db.get("SELECT subject FROM audit WHERE action = 'testimonial.links_requested'"),
        ).toEqual({ subject: `${published},${byHand}` });

        // The link shows the testimonial as it appears; only the button press answers.
        const shown = await w.app.web.handle(
            new Request(`${BASE}/permission?token=${tokens[0]}`),
            "198.51.100.1",
        );
        const preview = await shown.text();
        expect(preview).toContain(GOOD.text);
        expect(preview).toContain("No, please don't");
        expect((await answer(w, tokens[0] as string, false)).status).toBe(200);
        expect(rows(w)[0]).toMatchObject({ status: "rejected", consent: "withdrawn" });
        expect((await w.call(ANON, "getWall", { space: "acme" })).testimonials).toEqual([]);
        await w.call(team.editor, "approveTestimonial", { testimonial: published }, 409);
        // The one added by hand had no permission; the customer can give it.
        expect((await answer(w, tokens[1] as string, true)).status).toBe(200);
        expect(rows(w)[1]).toMatchObject({ status: "pending", consent: "given" });
        // A withdrawn testimonial gets no new link.
        await ask(w, "ana@example.com");
        expect(linksTo(w, "ana@example.com")).toHaveLength(3);
        expect(linksTo(w, "ana@example.com")[2]?.body).toContain("permission?token=");
        expect(
            w.app.db.all("SELECT subject FROM audit WHERE action = 'testimonial.links_requested'"),
        ).toEqual([{ subject: `${published},${byHand}` }, { subject: String(byHand) }]);
    });

    it("refuses other sites and bad addresses, skips unconfirmed testimonials, and is rate limited", async () => {
        const w = world();
        await w.space("acme", { confirmEmail: true });
        await w.submit("acme", { ...GOOD, email: "ana@example.com" });
        expect((await ask(w, "ana@example.com", "https://evil.example")).status).toBe(403);
        const bad = await ask(w, "not-an-address");
        expect(bad.status).toBe(400);
        expect(await bad.text()).toContain("email is not a valid address");
        expect((await ask(w, "ana@example.com")).status).toBe(200);
        expect(linksTo(w, "ana@example.com")).toEqual([]);
        expect(
            await w.call(ANON, "requestPermissionLinks", {
                space: "acme",
                email: "ana@example.com",
            }),
        ).toMatchObject({ sent: true });
        await w.call(
            ANON,
            "requestPermissionLinks",
            { space: "nope", email: "a@example.com" },
            404,
        );
        // Three a day for one address, ten an hour from one network address.
        expect((await ask(w, "ana@example.com")).status).toBe(200);
        expect((await ask(w, "ana@example.com")).status).toBe(429);
        const statuses: number[] = [];
        for (let i = 0; i < 8; i++) statuses.push((await ask(w, `p${i}@example.com`)).status);
        expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
    });
});

describe("uploads", () => {
    it("accepts JPEG, PNG and WebP photos and WebM, MP4 and QuickTime videos, by their bytes", async () => {
        const w = world();
        await w.space("acme");
        const cases: [string, Buffer, string][] = [
            ["photo", jpeg(), "image/jpeg"],
            ["photo", png(), "image/png"],
            ["photo", webp(), "image/webp"],
            ["video", webm(5_000), "video/webm"],
            ["video", mp4(7_000), "video/mp4"],
            ["video", mp4(7_000, "qt  "), "video/quicktime"],
        ];
        for (const [i, [field, bytes, mime]] of cases.entries()) {
            const res = await w.submit(
                "acme",
                { ...GOOD, text: `Testimonial number ${i}` },
                { [field]: { name: "x.bin", bytes } },
                { ip: `198.51.100.${i}` },
            );
            expect(res.status, mime).toBe(303);
            expect(
                w.app.db.get<Answer>("SELECT mime FROM files ORDER BY id DESC LIMIT 1")?.mime,
            ).toBe(mime);
        }
        expect(
            w.app.db.get<Answer>("SELECT duration_ms FROM files WHERE mime = 'video/mp4'")
                ?.duration_ms,
        ).toBe(7_000);
    });

    it("refuses files whose name or type claims one thing and whose bytes say another", async () => {
        const w = world();
        await w.space("acme");
        const svg = Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        );
        const html = Buffer.from("<!doctype html><html><script>alert(1)</script></html>");
        const cases: [string, string, Buffer, number][] = [
            ["photo", "me.svg", svg, 415],
            ["photo", "me.jpg", html, 415],
            ["photo", "me.png", mp4(1000), 415],
            ["video", "talk.mp4", jpeg(), 415],
            ["video", "talk.mkv", webm(2_000, { docType: "matroska" }), 415],
            ["video", "talk.mp4", Buffer.from("ftyp but not really"), 415],
            ["photo", "", Buffer.alloc(0), 0],
        ];
        for (const [i, [field, name, bytes, status]] of cases.entries()) {
            const res = await w.submit(
                "acme",
                GOOD,
                { [field]: { name, bytes } },
                { ip: `198.51.100.${i}` },
            );
            // An empty file input is what a browser sends when no file was chosen.
            if (status === 0) expect(res.status, name).toBe(303);
            else expect(res.status, name).toBe(status);
        }
        expect(w.app.db.all("SELECT * FROM files")).toEqual([]);
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
    });

    it("refuses polyglots: real images or videos with web page markup in them", async () => {
        const w = world();
        await w.space("acme");
        const cases: [string, Buffer][] = [
            ["photo", jpeg(64, 48, "<html><script>alert(document.cookie)</script>")],
            ["photo", png(64, 64, Buffer.from("tEXt<svg onload=alert(1)>"))],
            [
                "video",
                mp4(2000, "isom", Buffer.from("<!DOCTYPE html><body><script>alert(1)</script>")),
            ],
        ];
        for (const [i, [field, bytes]] of cases.entries()) {
            const res = await w.submit(
                "acme",
                GOOD,
                { [field]: { name: "x", bytes } },
                { ip: `198.51.100.${i}` },
            );
            expect(res.status).toBe(415);
            expect(await res.text()).toContain("web page markup");
        }
        expect(w.app.db.all("SELECT * FROM files")).toEqual([]);
    });

    it("refuses files over the size limit while they stream, and videos that are too long or say no length", async () => {
        const w = world({ maxPhotoBytes: 1024, maxVideoSeconds: 30 });
        await w.space("acme");
        const big = await w.submit("acme", GOOD, {
            photo: { name: "big.png", bytes: png(64, 64, Buffer.alloc(4096)) },
        });
        expect(big.status).toBe(413);
        const long = await w.submit(
            "acme",
            GOOD,
            { video: { name: "long.webm", bytes: webm(45_000) } },
            { ip: "198.51.100.2" },
        );
        expect(long.status).toBe(413);
        expect(await long.text()).toContain("at most 30 seconds");
        const declared = await w.submit(
            "acme",
            GOOD,
            { video: { name: "d.webm", bytes: webm(2_000, { declared: 90_000 }) } },
            { ip: "198.51.100.3" },
        );
        expect(declared.status).toBe(413);
        const unknown = await w.submit(
            "acme",
            GOOD,
            { video: { name: "u.mp4", bytes: mp4(0) } },
            { ip: "198.51.100.4" },
        );
        expect(unknown.status).toBe(415);
        expect(await unknown.text()).toContain("say how long it is");
        const huge = await w.submit(
            "acme",
            GOOD,
            { photo: { name: "huge.png", bytes: png(20_000, 20_000) } },
            { ip: "198.51.100.5" },
        );
        expect(huge.status).toBe(415);
        expect(w.app.db.all("SELECT * FROM files")).toEqual([]);
        expect(readdirSync(join(w.dir, "tmp"))).toEqual([]);
    });

    it("serves photos and videos with their own type, nosniff and a sandbox, and never inline as a page", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.submit("acme", GOOD, { video: { name: "clip.html", bytes: webm(3_000) } });
        const t = (await w.call(team.editor, "listTestimonials", { space: "acme" }))
            .testimonials[0];
        const url = new URL(t.video.url);
        expect(url.pathname).toMatch(/^\/files\/[\w-]{24}$/);
        // Not published: only members see it.
        expect((await w.app.web.handle(new Request(t.video.url), "198.51.100.1")).status).toBe(404);
        await w.call(team.editor, "approveTestimonial", { testimonial: t.id });
        const res = await w.app.web.handle(
            new Request(t.video.url, { headers: { range: "bytes=0-9" } }),
            "198.51.100.1",
        );
        expect(res.status).toBe(206);
        expect(res.headers.get("content-type")).toBe("video/webm");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
        expect(res.headers.get("content-disposition")).toMatch(
            /^inline; filename="video-\d+\.webm"$/,
        );
        expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
        expect((await res.arrayBuffer()).byteLength).toBe(10);
        for (const path of [
            "/files/..%2Fpraisewall.db",
            "/files/x",
            `/files/${url.pathname.slice(7)}x`,
        ])
            expect(
                (await w.app.web.handle(new Request(BASE + path), "198.51.100.1")).status,
                path,
            ).toBe(404);
    });

    it("removes location and other camera data from photos, keeping which way up they are", async () => {
        const w = world();
        await w.space("acme");
        // EXIF in big-endian order: orientation 6 and a GPS pointer, then XMP and a comment.
        const tiff = Buffer.alloc(8 + 2 + 24 + 4 + 16);
        tiff.write("MM\0*", 0, "latin1");
        tiff.writeUInt32BE(8, 4);
        tiff.writeUInt16BE(2, 8);
        tiff.writeUInt16BE(0x0112, 10);
        tiff.writeUInt16BE(3, 12);
        tiff.writeUInt32BE(1, 14);
        tiff.writeUInt16BE(6, 18);
        tiff.writeUInt16BE(0x8825, 22);
        tiff.writeUInt16BE(4, 24);
        tiff.writeUInt32BE(1, 26);
        tiff.writeUInt32BE(38, 30);
        tiff.write("GPS51.5007N0.1246W", 38, "latin1");
        const segment = (marker: number, data: Buffer) => {
            const h = Buffer.from([0xff, marker, 0, 0]);
            h.writeUInt16BE(data.length + 2, 2);
            return Buffer.concat([h, data]);
        };
        const plain = jpeg(64, 48);
        const photo = Buffer.concat([
            plain.subarray(0, 20),
            segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])),
            segment(
                0xe1,
                Buffer.from(
                    "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>exif:GPSLatitude 51.5</x:xmpmeta>",
                    "latin1",
                ),
            ),
            segment(0xfe, Buffer.from("Shot at 12 High Street", "latin1")),
            plain.subarray(20),
        ]);
        expect(
            (await w.submit("acme", GOOD, { photo: { name: "me.jpg", bytes: photo } })).status,
        ).toBe(303);
        const f = w.app.db.get<Answer>("SELECT * FROM files");
        const stored = readFileSync(diskPath(join(w.dir, "files"), f.location));
        for (const gone of ["GPS51", "GPSLatitude", "High Street", "xmpmeta"])
            expect(stored.includes(gone), gone).toBe(false);
        expect(f).toMatchObject({ mime: "image/jpeg", width: 64, height: 48, size: stored.length });
        // What remains: the JFIF header, then an EXIF segment with only the orientation.
        expect(stored.subarray(20, 54).toString("latin1")).toContain("Exif\0\0MM\0*");
        expect(stored.readUInt16BE(20 + 28)).toBe(6);
        expect(stripMetadata(plain, "image/jpeg")).toEqual(plain);

        const text = Buffer.from([0, 0, 0, 8, ...Buffer.from("tEXtGPS:51.5"), 0, 0, 0, 0]);
        const cleanPng = stripMetadata(png(64, 64, text), "image/png") as Buffer;
        expect(cleanPng.includes("GPS")).toBe(false);
        expect(cleanPng).toEqual(png(64, 64));

        const exifChunk = Buffer.concat([
            Buffer.from("EXIF"),
            Buffer.from([6, 0, 0, 0]),
            Buffer.from("GPS:51"),
        ]);
        const withExif = Buffer.concat([webp(80, 60), exifChunk]);
        withExif.writeUInt32LE(withExif.length - 8, 4);
        withExif[20] = 0x08;
        const cleanWebp = stripMetadata(withExif, "image/webp") as Buffer;
        expect(cleanWebp.includes("GPS")).toBe(false);
        expect(cleanWebp.readUInt32LE(4)).toBe(cleanWebp.length - 8);
        expect(cleanWebp[20]).toBe(0);
    });

    it("streams a submission through the Node server adapter", async () => {
        const w = world();
        await w.space("acme");
        const form = (await w.app.api.call(ANON, "1.1.1.1", "getCollectionForm", { space: "acme" }))
            .data as Answer;
        w.clock.t += 5_000;
        const body = multipart(
            { formToken: form.formToken, ...GOOD },
            { video: { name: "v.webm", bytes: webm(4_000) } },
        );
        const msg = Object.assign(
            (async function* () {
                for (let i = 0; i < body.bytes.length; i += 97)
                    yield body.bytes.subarray(i, i + 97);
            })(),
            {
                method: "POST",
                url: "/c/acme",
                headers: { "content-type": body.type, origin: BASE, host: "evil.example" },
                socket: { remoteAddress: "198.51.100.40" },
            },
        );
        let status = 0;
        let location = "";
        const { PassThrough } = await import("node:stream");
        const out = Object.assign(new PassThrough(), {
            writeHead(code: number, headers: Record<string, string>) {
                status = code;
                location = headers.location ?? "";
            },
        });
        out.resume();
        await serveRequest(msg, out, (req, ip) => w.app.web.handle(req, ip), {
            baseUrl: BASE,
            trustProxy: false,
            log: () => {},
        });
        expect(status).toBe(303);
        expect(location).toBe("/c/acme/thanks");
        expect(w.app.db.get<Answer>("SELECT duration_ms FROM files")?.duration_ms).toBe(4_000);
    });
});
