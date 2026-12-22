import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diskPath } from "../src/core/files.ts";
import { Db } from "../src/db.ts";
import { type Answer, BASE, browser, jpeg, OPERATOR, webm, world } from "./helpers.ts";

const GOOD = {
    name: "Ben Okafor",
    title: "CTO",
    company: "Fabrikam",
    rating: "4",
    text: "Setup took ten minutes and support answered within the hour.",
    consent: "true",
};

async function submitted(
    w: ReturnType<typeof world>,
    fields: Record<string, string> = {},
    files = {},
) {
    const res = await w.submit("acme", { ...GOOD, ...fields }, files, {
        ip: `198.51.100.${Math.floor(Math.random() * 250)}`,
    });
    if (res.status !== 303) throw new Error(`submit answered ${res.status}: ${await res.text()}`);
    return w.app.db.get<{ id: number }>("SELECT id FROM testimonials ORDER BY id DESC LIMIT 1")
        ?.id as number;
}

describe("the inbox", () => {
    it("moves a testimonial through approval, and only editors may", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = await submitted(w);
        expect(
            (await w.call(team.viewer, "listTestimonials", { space: "acme" })).testimonials,
        ).toHaveLength(1);
        await w.call(team.viewer, "approveTestimonial", { testimonial: id }, 403);
        await w.call(team.outsider, "approveTestimonial", { testimonial: id }, 404);
        await w.call(team.outsider, "listTestimonials", { space: "acme" }, 404);
        const dry = await w.call(team.editor, "approveTestimonial", {
            testimonial: id,
            dryRun: true,
        });
        expect(dry.result.testimonial.status).toBe("approved");
        expect(
            (await w.call(team.viewer, "getTestimonial", { testimonial: id })).testimonial.status,
        ).toBe("pending");
        const a = await w.call(team.editor, "approveTestimonial", { testimonial: id });
        expect(a.testimonial).toMatchObject({ status: "approved", published: true });
        const r = await w.call(team.editor, "rejectTestimonial", { testimonial: id });
        expect(r.testimonial).toMatchObject({ status: "rejected", published: false });
        expect(
            (await w.call(team.viewer, "listTestimonials", { space: "acme", status: "rejected" }))
                .testimonials,
        ).toHaveLength(1);
        const actions = w.app.db.all<{ action: string; detail: string }>(
            "SELECT action, detail FROM audit WHERE action LIKE 'testimonial.%'",
        );
        expect(actions.map((x) => x.action)).toEqual([
            "testimonial.submit",
            "testimonial.approve",
            "testimonial.reject",
        ]);
        // The audit log never holds what customers wrote or their names.
        expect(JSON.stringify(actions)).not.toContain("Fabrikam");
    });

    it("keeps the customer's original words when an editor changes what walls show", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = await submitted(w);
        const edited = await w.call(team.editor, "updateTestimonial", {
            testimonial: id,
            displayText: "Setup took ten minutes.",
            tags: "Onboarding, support, onboarding",
            featured: true,
        });
        expect(edited.testimonial).toMatchObject({
            text: "Setup took ten minutes.",
            originalText: GOOD.text,
            edited: true,
            featured: true,
            tags: ["onboarding", "support"],
        });
        expect((await w.call(team.viewer, "listTags", { space: "acme" })).tags).toEqual([
            { name: "onboarding", testimonials: 1 },
            { name: "support", testimonials: 1 },
        ]);
        const back = await w.call(team.editor, "updateTestimonial", {
            testimonial: id,
            displayText: "",
            tags: "support",
        });
        expect(back.testimonial).toMatchObject({
            text: GOOD.text,
            edited: false,
            tags: ["support"],
        });
        expect((await w.call(team.viewer, "listTags", { space: "acme" })).tags).toEqual([
            { name: "support", testimonials: 1 },
        ]);
        await w.call(
            team.editor,
            "updateTestimonial",
            { testimonial: id, sourceUrl: "javascript:alert(1)" },
            400,
        );
        await w.call(
            team.editor,
            "updateTestimonial",
            {
                testimonial: id,
                tags: Array(21)
                    .fill("t")
                    .map((t, i) => t + i)
                    .join(","),
            },
            400,
        );
    });

    it("needs permission to publish: recorded by an editor, or asked for by email", async () => {
        const w = world();
        const team = await w.space("acme");
        const manual = await w.call(team.editor, "createTestimonial", {
            space: "acme",
            name: "Chen Wei",
            text: "We replaced three tools with it.",
            email: "chen@example.com",
            sourceUrl: "https://social.example/@chen/123",
        });
        const id = manual.testimonial.id;
        expect(manual.testimonial).toMatchObject({
            status: "pending",
            consent: { state: "none" },
            source: "manual",
        });
        const refused = await w.app.api.call(team.editor, "1.1.1.1", "approveTestimonial", {
            testimonial: id,
        });
        expect(refused).toMatchObject({
            status: 409,
            data: { error: expect.stringMatching(/no permission/) },
        });
        await w.call(
            team.editor,
            "createTestimonial",
            { space: "acme", name: "X", text: "Words here", approve: true },
            400,
        );

        await w.call(team.editor, "requestPermission", { testimonial: id });
        await w.call(team.editor, "requestPermission", { testimonial: id }, 409);
        const [mail] = w.outbox();
        expect(mail).toMatchObject({
            to: "chen@example.com",
            subject: "May Product acme show your testimonial?",
        });
        const token = /token=([\w-]+)/.exec(mail?.body ?? "")?.[1] as string;
        const show = await w.app.web.handle(
            new Request(`${BASE}/permission?token=${token}`),
            "198.51.100.1",
        );
        const page = await show.text();
        expect(page).toContain("We replaced three tools with it.");
        expect(page).toContain("Yes, you may publish it");
        const answer = (yes: string) =>
            w.app.web.handle(
                new Request(`${BASE}/permission`, {
                    method: "POST",
                    body: `token=${token}&answer=${yes}`,
                    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
                }),
                "198.51.100.1",
            );
        expect((await answer("yes")).status).toBe(200);
        expect((await answer("no")).status).toBe(410);
        const given = (await w.call(team.viewer, "getTestimonial", { testimonial: id }))
            .testimonial;
        expect(given.consent.state).toBe("given");
        expect(given.consent.text).toMatch(
            /^I agree that Product acme may publish.*Given by email link/,
        );
        await w.call(team.editor, "approveTestimonial", { testimonial: id });

        // Asking again a day later; this time the customer says no, and it leaves the wall at once.
        w.clock.t += 86_400_001;
        await w.call(team.editor, "requestPermission", { testimonial: id });
        const token2 = /token=([\w-]+)/.exec(w.outbox()[1]?.body ?? "")?.[1] as string;
        await w.app.web.handle(
            new Request(`${BASE}/permission`, {
                method: "POST",
                body: `token=${token2}&answer=no`,
                headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
            }),
            "198.51.100.1",
        );
        const declined = (await w.call(team.viewer, "getTestimonial", { testimonial: id }))
            .testimonial;
        expect(declined).toMatchObject({
            status: "rejected",
            published: false,
            consent: { state: "withdrawn" },
        });
        await w.call(team.editor, "approveTestimonial", { testimonial: id }, 409);
        await w.call(
            team.editor,
            "recordConsent",
            { testimonial: id, note: "they said yes on a call" },
            409,
        );

        const other = await w.call(team.editor, "createTestimonial", {
            space: "acme",
            name: "Dee",
            text: "Very good tool.",
        });
        await w.call(team.editor, "requestPermission", { testimonial: other.testimonial.id }, 409);
        const recorded = await w.call(team.editor, "recordConsent", {
            testimonial: other.testimonial.id,
            note: "Reply by email, 2 March",
        });
        expect(recorded.testimonial.consent.text).toMatch(
            /^Recorded by editor-acme@example.com on 2026-12-0\d: Reply by email, 2 March$/,
        );
        await w.call(team.editor, "approveTestimonial", { testimonial: other.testimonial.id });
    });

    it("works from the inbox pages with forms, CSRF tokens and roles", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = await submitted(w);
        const editor = browser(w, team.ids.editor);
        const inbox = await editor.get("/s/acme");
        const html = await inbox.text();
        expect(html).toContain("Ben Okafor");
        expect(html).toContain("Approve");
        const ok = await editor.post("/do", {
            _op: "approveTestimonial",
            _back: "/s/acme",
            testimonial: String(id),
        });
        expect(ok.status).toBe(303);
        expect(w.app.db.get<Answer>("SELECT status FROM testimonials")?.status).toBe("approved");
        // Without the token, from another site, or with another session's token: refused.
        const forged = await editor.post("/do", {
            _op: "rejectTestimonial",
            _back: "/s/acme",
            testimonial: String(id),
            _csrf: "x",
        });
        expect(forged.status).toBe(403);
        const cross = await editor.post(
            "/do",
            { _op: "rejectTestimonial", _back: "/s/acme", testimonial: String(id) },
            { origin: "https://evil.example" },
        );
        expect(cross.status).toBe(403);
        const viewer = browser(w, team.ids.viewer);
        const stolen = await viewer.post("/do", {
            _op: "rejectTestimonial",
            _back: "/s/acme",
            testimonial: String(id),
            _csrf: editor.csrf,
        });
        expect(stolen.status).toBe(403);
        const denied = await viewer.post("/do", {
            _op: "rejectTestimonial",
            _back: "/s/acme",
            testimonial: String(id),
        });
        expect(denied.status).toBe(403);
        expect(w.app.db.get<Answer>("SELECT status FROM testimonials")?.status).toBe("approved");
        // A session-authenticated API call needs the header token too.
        const api = (headers: Record<string, string>) =>
            editor.send(`/api/testimonials/${id}/reject`, {
                method: "POST",
                headers: { origin: BASE, ...headers },
            });
        expect((await api({})).status).toBe(403);
        expect((await api({ "x-csrf-token": editor.csrf })).status).toBe(200);
        expect((await browser(w, team.ids.outsider).get("/s/acme")).status).toBe(404);
        expect((await browser(w, null).get("/s/acme")).status).toBe(303);
        const back = await editor.post("/do", {
            _op: "approveTestimonial",
            _back: "https://evil.example/x",
            testimonial: String(id),
        });
        expect(back.headers.get("location")).toBe("/");
    });
});

describe("emails to the team", () => {
    const HOUR = 60 * 60_000;
    const told = (w: ReturnType<typeof world>) =>
        w.outbox().filter((m) => m.subject === "New testimonial for Product acme");

    it("tell owners and editors that a testimonial arrived, at most once an hour each", async () => {
        const w = world();
        const team = await w.space("acme");
        const first = await submitted(w);
        expect(told(w).map((m) => m.to)).toEqual([
            "owner-acme@example.com",
            "editor-acme@example.com",
        ]);
        const body = told(w)[0]?.body;
        expect(body).toContain(`${BASE}/s/acme/t/${first}\n`);
        expect(body).toContain("Testimonials waiting in the inbox: 1\n");
        expect(body).toContain(`${BASE}/s/acme/members`);
        for (const words of [GOOD.name, GOOD.company, GOOD.text]) expect(body).not.toContain(words);
        // Within the hour, nothing more; nor for testimonials an editor adds.
        await submitted(w);
        await w.call(team.editor, "createTestimonial", {
            space: "acme",
            name: "By hand",
            text: "Praise from an email.",
        });
        expect(told(w)).toHaveLength(2);
        w.clock.t += HOUR;
        await submitted(w);
        expect(told(w)).toHaveLength(4);
        expect(told(w)[2]?.body).toContain("Testimonials waiting in the inbox: 4\n");

        const set = (who: Answer, on: boolean, status?: number) =>
            w.call(who, "updateMembership", { space: "acme", inboxEmails: on }, status);
        expect((await set(team.editor, false)).space.inboxEmails).toBe(false);
        await set(team.viewer, true, 403);
        await set(team.outsider, true, 404);
        await set(OPERATOR, true, 401);
        const mine = async (who: Answer) =>
            (await w.call(who, "getSpace", { space: "acme" })).space.inboxEmails;
        expect([await mine(team.owner), await mine(team.editor), await mine(team.viewer)]).toEqual([
            true,
            false,
            false,
        ]);
        w.clock.t += HOUR;
        await submitted(w);
        expect(
            told(w)
                .slice(4)
                .map((m) => m.to),
        ).toEqual(["owner-acme@example.com"]);
        await w.call(OPERATOR, "updateUser", { user: team.ids.owner, disabled: true });
        w.clock.t += HOUR;
        await submitted(w);
        expect(told(w)).toHaveLength(5);
        expect(
            w.app.db.get("SELECT 1 FROM audit WHERE action = 'member.inbox_emails'"),
        ).toBeDefined();
    });

    it("wait for the customer's confirmation, and go with the testimonial when it is deleted", async () => {
        const w = world();
        const team = await w.space("acme", { confirmEmail: true });
        const id = await submitted(w, { email: "ben@example.com" });
        expect(told(w)).toEqual([]);
        const token = /token=([\w-]+)/.exec(w.outbox()[0]?.body ?? "")?.[1] as string;
        const confirmed = await w.app.web.handle(
            new Request(`${BASE}/confirm`, {
                method: "POST",
                body: `token=${token}`,
                headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
            }),
            "198.51.100.1",
        );
        expect(confirmed.status).toBe(200);
        expect(told(w).map((m) => m.to)).toEqual([
            "owner-acme@example.com",
            "editor-acme@example.com",
        ]);
        await w.call(team.editor, "deleteTestimonial", { testimonial: id });
        expect(w.outbox()).toEqual([]);
    });

    it("can be turned off on the members page, by owners and editors", async () => {
        const w = world();
        const team = await w.space("acme");
        const editor = browser(w, team.ids.editor);
        const label = /value="true" checked> Email me when a testimonial arrives/;
        expect(await editor.get("/s/acme/members").then((r) => r.text())).toMatch(label);
        const off = await editor.post("/do", {
            _op: "updateMembership",
            _back: "/s/acme/members",
            space: "acme",
            inboxEmails: "false",
        });
        expect(off.headers.get("location")).toBe("/s/acme/members");
        const page = await editor.get("/s/acme/members").then((r) => r.text());
        expect(page).toContain("Email me when a testimonial arrives");
        expect(page).not.toMatch(label);
        expect(
            w.app.db.get("SELECT inbox_emails FROM members WHERE user_id = $u", {
                u: team.ids.editor,
            }),
        ).toEqual({ inbox_emails: 0 });
        const viewer = await browser(w, team.ids.viewer).get("/s/acme/members");
        expect(await viewer.text()).not.toContain("Email me when a testimonial arrives");
    });

    it("are on for the members of a database made before they existed", async () => {
        const w = world();
        await w.space("acme");
        w.app.db.sql.exec("ALTER TABLE members DROP COLUMN inbox_emails");
        w.app.db.close();
        const db = new Db(join(w.dir, "praisewall.db"));
        expect(db.all("SELECT role, inbox_emails FROM members ORDER BY user_id")).toEqual([
            { role: "owner", inbox_emails: 1 },
            { role: "editor", inbox_emails: 1 },
            { role: "viewer", inbox_emails: 1 },
        ]);
        db.close();
    });
});

describe("deleting", () => {
    it("deletes a testimonial completely: row, files on disk, tags, links, unsent emails, and its words from the database file", async () => {
        const w = world();
        const team = await w.space("acme", { confirmEmail: true });
        const secret = "Zanzibar-quokka-7731 is the best analytics tool";
        await w.submit(
            "acme",
            { ...GOOD, text: secret, email: "erin@example.com" },
            {
                photo: { name: "p.jpg", bytes: jpeg() },
                video: { name: "v.webm", bytes: webm(4_000) },
            },
        );
        const id = w.app.db.get<{ id: number }>("SELECT id FROM testimonials")?.id as number;
        await w.call(OPERATOR, "updateTestimonial", { testimonial: id, tags: "launch" });
        const files = w.app.db.all<{ location: string }>("SELECT location FROM files");
        expect(files).toHaveLength(2);
        const paths = files.map((f) => diskPath(join(w.dir, "files"), f.location));
        for (const p of paths) expect(existsSync(p)).toBe(true);
        expect(w.outbox()).toHaveLength(1);

        const plan = await w.call(team.editor, "deleteTestimonial", {
            testimonial: id,
            dryRun: true,
        });
        expect(plan.result.deleted).toEqual({ testimonials: 1, files: 2, unsentEmails: 1 });
        for (const p of paths) expect(existsSync(p)).toBe(true);
        await w.call(team.viewer, "deleteTestimonial", { testimonial: id }, 403);
        await w.call(team.editor, "deleteTestimonial", { testimonial: id });

        for (const p of paths) expect(existsSync(p)).toBe(false);
        for (const table of [
            "testimonials",
            "files",
            "testimonial_tags",
            "tags",
            "customer_links",
            "outbox",
            "file_removals",
        ])
            expect(w.app.db.all(`SELECT * FROM ${table}`), table).toEqual([]);
        w.app.db.checkpoint();
        for (const f of readdirSync(w.dir).filter((f) => f.startsWith("praisewall.db")))
            expect(readFileSync(join(w.dir, f)).includes(Buffer.from("Zanzibar-quokka")), f).toBe(
                false,
            );
        expect(readFileSync(join(w.dir, "erasures.jsonl"), "utf8")).toMatch(
            /"kind":"testimonial","id":1,/,
        );
        expect(readFileSync(join(w.dir, "erasures.jsonl"), "utf8")).not.toContain("Zanzibar");
    });

    it("deletes a photo or video alone, and a whole space with everything in it", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = await submitted(
            w,
            {},
            {
                photo: { name: "p.jpg", bytes: jpeg() },
                video: { name: "v.webm", bytes: webm(3_000) },
            },
        );
        const photo = w.app.db.get<{ location: string }>(
            "SELECT location FROM files WHERE kind = 'photo'",
        )?.location as string;
        const r = await w.call(team.editor, "removeMedia", { testimonial: id, kind: "photo" });
        expect(r.testimonial.photo).toBeNull();
        expect(r.testimonial.video).not.toBeNull();
        expect(existsSync(diskPath(join(w.dir, "files"), photo))).toBe(false);
        await w.call(team.editor, "removeMedia", { testimonial: id, kind: "photo" }, 404);

        await w.call(team.editor, "deleteSpace", { space: "acme" }, 403);
        const plan = await w.call(team.owner, "deleteSpace", { space: "acme", dryRun: true });
        expect(plan.result.deleted).toEqual({ space: "acme", testimonials: 1, files: 1 });
        await w.call(team.owner, "deleteSpace", { space: "acme" });
        expect(
            readdirSync(join(w.dir, "files"), { recursive: true }).filter((f) =>
                String(f).includes("/"),
            ),
        ).toEqual([]);
        for (const table of ["spaces", "testimonials", "files", "members"])
            expect(w.app.db.all(`SELECT * FROM ${table}`), table).toEqual([]);
        const res = await w.app.web.handle(new Request(`${BASE}/c/acme`), "198.51.100.1");
        expect(res.status).toBe(404);
    });
});

describe("spaces", () => {
    it("checks settings: colours, embed origins and slugs", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.call(team.editor, "updateSpace", { space: "acme", name: "X" }, 403);
        await w.call(team.owner, "updateSpace", { space: "acme", accent: "red" }, 400);
        await w.call(team.owner, "updateSpace", { space: "acme", accent: "#FF0000;}body{x" }, 400);
        for (const bad of [
            "example.com",
            "https://a.example/path",
            "https://user:pw@a.example",
            "javascript:alert(1)",
            "*",
            "https://a;b.example",
            'https://a"b.example',
        ])
            await w.call(team.owner, "updateSpace", { space: "acme", embedOrigins: bad }, 400);
        const s = await w.call(team.owner, "updateSpace", {
            space: "acme",
            accent: "#FF6600",
            embedOrigins:
                "https://www.acme.example\nhttp://localhost:3000, https://www.acme.example/",
        });
        expect(s.space).toMatchObject({
            accent: "#ff6600",
            embedOrigins: ["https://www.acme.example", "http://localhost:3000"],
        });
        await w.call(team.owner, "createSpace", { name: "Has Slash", slug: "a/b" }, 400);
        await w.call(team.owner, "createSpace", { name: "Product acme", slug: "acme" }, 409);
        await w.call(team.editor, "createSpace", { name: "Not admin" }, 403);
        expect(
            (await w.call(team.owner, "createSpace", { name: "Café Ünïcode!" })).space.slug,
        ).toBe("cafe-unicode");
        await w.call(team.owner, "removeMember", { space: "acme", user: team.ids.owner }, 409);
        // The forms send empty strings for fields left blank.
        const owner = browser(w, team.ids.owner);
        const made = await owner.post("/do", {
            _op: "createSpace",
            _back: "/",
            name: "Blank Slug",
            slug: "",
        });
        expect(made.headers.get("location")).toBe("/s/blank-slug/settings");
        const added = await owner.post("/do", {
            _op: "createTestimonial",
            _back: "/s/acme",
            space: "acme",
            name: "N",
            text: "Words enough.",
            givenAt: "",
            rating: "",
            email: "",
            sourceUrl: "",
            consentNote: "",
        });
        expect(added.status).toBe(303);
        const invited = await owner.post("/do", {
            _op: "createUser",
            _back: "/admin",
            email: "inv@example.com",
            name: "",
            admin: ["false", "true"],
        });
        expect(invited.status).toBe(303);
        expect(w.outbox().at(-1)).toMatchObject({
            to: "inv@example.com",
            subject: "You're invited to Praise",
        });
        expect(w.outbox().at(-1)?.body).toContain("invited you to Praise.");
    });
});

describe("every page", () => {
    it("renders for owners, and for viewers without the forms they can't use", async () => {
        const w = world();
        const team = await w.space("acme", { embedOrigins: "https://www.acme.example" });
        const id = await submitted(
            w,
            {},
            {
                photo: { name: "p.jpg", bytes: jpeg() },
                video: { name: "v.webm", bytes: webm(2_000) },
            },
        );
        await w.call(team.editor, "approveTestimonial", { testimonial: id });
        const paths = [
            "/",
            "/account",
            "/s/acme",
            "/s/acme?status=all&tag=x&q=Ben",
            `/s/acme/t/${id}`,
            `/s/acme/t/${id}/delete`,
            "/s/acme/new",
            "/s/acme/import",
            "/s/acme/share?layout=carousel&theme=dark&featured=true",
            "/s/acme/settings",
            "/s/acme/members",
            "/s/acme/delete",
            "/s/acme/export.json",
        ];
        const owner = browser(w, team.ids.owner);
        for (const path of [...paths, "/admin", "/admin/audit"]) {
            const res = await owner.get(path);
            expect(res.status, path).toBe(200);
        }
        const share = await owner.get("/s/acme/share").then((r) => r.text());
        expect(share).toContain("&lt;iframe id=&quot;praisewall-acme&quot;");
        expect(share).toContain(
            '<iframe class="preview" src="/embed/acme?layout=grid&amp;theme=auto&amp;origin=https%3A%2F%2Fpraise.example.com"',
        );
        const viewer = browser(w, team.ids.viewer);
        for (const path of paths.filter((p) => !p.includes("delete")))
            expect((await viewer.get(path)).status, path).toBe(200);
        const inbox = await viewer.get("/s/acme?status=all").then((r) => r.text());
        expect(inbox).not.toContain(">Reject</button>");
        expect(inbox).toContain("Ben Okafor");
        expect((await viewer.get("/admin")).status).toBe(403);
        expect((await owner.get("/s/acme/nope")).status).toBe(404);
    });
});
