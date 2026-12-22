import { describe, expect, it } from "vitest";
import { embedSnippet } from "../src/pages.ts";
import { EMBED_SCRIPT } from "../src/style.ts";
import { jsonLd, scriptJson, staticHtml } from "../src/wall.ts";
import { ANON, type Answer, BASE, browser, jpeg, OPERATOR, webm, world } from "./helpers.ts";

const SITE = "https://www.acme.example";

/** A space with one testimonial in each state: only "Approved" may ever be shown. */
async function mixed() {
    const w = world();
    const team = await w.space("acme", { embedOrigins: SITE });
    const add = async (name: string, extra: Record<string, unknown> = {}) =>
        (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name,
                text: `${name} says this is a fine product.`,
                rating: 4,
                consentNote: "Asked by email",
                ...extra,
            })
        ).testimonial.id as number;
    const approved = await add("Approved");
    await w.call(team.editor, "approveTestimonial", { testimonial: approved });
    await add("Pending");
    const rejected = await add("Rejected");
    await w.call(team.editor, "rejectTestimonial", { testimonial: rejected });
    await add("NoConsent", { consentNote: undefined });
    // Approved, then the customer said no.
    const withdrawn = await add("Withdrawn", { email: "w@example.com" });
    await w.call(team.editor, "approveTestimonial", { testimonial: withdrawn });
    w.app.db.run(
        "UPDATE testimonials SET consent = 'withdrawn', status = 'rejected' WHERE id = $id",
        { id: withdrawn },
    );
    // A submission still waiting for its email confirmation.
    await w.call(OPERATOR, "updateSpace", { space: "acme", confirmEmail: true });
    await w.submit(
        "acme",
        {
            name: "Unconfirmed",
            text: "Unconfirmed says hello there.",
            email: "u@example.com",
            consent: "true",
        },
        {
            photo: { name: "p.jpg", bytes: jpeg() },
        },
    );
    return { w, team, approved };
}

const NAMES = ["Pending", "Rejected", "NoConsent", "Withdrawn", "Unconfirmed"];

describe("walls, embeds and exports", () => {
    it("show only approved testimonials with permission, everywhere", async () => {
        const { w, team } = await mixed();
        const get = (path: string) =>
            w.app.web.handle(new Request(BASE + path), "198.51.100.1").then((r) => r.text());
        const surfaces = {
            wall: await get("/w/acme"),
            embed: await get("/embed/acme?layout=carousel"),
            json: JSON.stringify(
                (await w.app.api.call(ANON, "1.1.1.1", "getWall", { space: "acme" })).data,
            ),
            exportApi: JSON.stringify(await w.call(team.viewer, "exportSpace", { space: "acme" })),
            exportHtml: await browser(w, team.ids.viewer)
                .get("/s/acme/export.html")
                .then((r) => r.text()),
            exportJson: await browser(w, team.ids.viewer)
                .get("/s/acme/export.json")
                .then((r) => r.text()),
        };
        for (const [where, text] of Object.entries(surfaces)) {
            expect(text, where).toContain("Approved says this is a fine product.");
            for (const name of NAMES)
                expect(text, `${where} shows ${name}`).not.toContain(`${name} says`);
            expect(text, where).not.toContain("@example.com");
        }
        const files = w.app.db.all<{ key: string }>("SELECT key FROM files");
        expect(files).toHaveLength(1);
        expect(
            (await w.app.web.handle(new Request(`${BASE}/files/${files[0]?.key}`), "198.51.100.1"))
                .status,
        ).toBe(404);
    });

    it("can be turned off, and filter by tag and featured", async () => {
        const { w, team, approved } = await mixed();
        const second = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "Second",
                text: "Second says it is great.",
                consentNote: "x",
                approve: true,
                tags: "pricing",
            })
        ).testimonial.id;
        await w.call(team.editor, "updateTestimonial", { testimonial: approved, featured: true });
        const wall = async (q: Record<string, unknown>) =>
            (
                (await w.app.api.call(ANON, "1.1.1.1", "getWall", { space: "acme", ...q }))
                    .data as Answer
            ).testimonials.map((t: Answer) => t.id);
        expect(await wall({})).toEqual([approved, second]);
        expect(await wall({ tag: "pricing" })).toEqual([second]);
        expect(await wall({ featured: "true" })).toEqual([approved]);
        await w.call(team.owner, "updateSpace", { space: "acme", publicWall: false });
        expect((await w.app.api.call(ANON, "1.1.1.1", "getWall", { space: "acme" })).status).toBe(
            404,
        );
        expect((await w.app.web.handle(new Request(`${BASE}/w/acme`), "1.1.1.1")).status).toBe(404);
        expect((await w.app.web.handle(new Request(`${BASE}/embed/acme`), "1.1.1.1")).status).toBe(
            404,
        );
        // Exports are for members and still work for a static site.
        expect(
            (await w.call(team.viewer, "exportSpace", { space: "acme" })).testimonials,
        ).toHaveLength(2);
        await w.call(team.outsider, "exportSpace", { space: "acme" }, 404);
    });

    it("render the three layouts and the three themes", async () => {
        const { w } = await mixed();
        for (const layout of ["grid", "carousel", "single"])
            for (const theme of ["auto", "light", "dark"]) {
                const page = await w.app.web
                    .handle(
                        new Request(`${BASE}/w/acme?layout=${layout}&theme=${theme}`),
                        "1.1.1.1",
                    )
                    .then((r) => r.text());
                expect(page).toContain(`class="pw-wall pw-${layout}" data-theme="${theme}"`);
            }
        const odd = await w.app.web
            .handle(new Request(`${BASE}/w/acme?layout=<x>&theme="y`), "1.1.1.1")
            .then((r) => r.text());
        expect(odd).toContain('class="pw-wall pw-grid" data-theme="auto"');
        const css = await w.app.web
            .handle(new Request(`${BASE}/theme/acme.css`), "1.1.1.1")
            .then((r) => r.text());
        expect(css).toBe(":root{--space-accent:#2b5fd9}.pw-wall{--pw-accent:#2b5fd9}\n");
    });
});

describe("embeds", () => {
    it("may be framed only by the space's own sites, with a strict CSP and no X-Frame-Options", async () => {
        const { w } = await mixed();
        const res = await w.app.web.handle(
            new Request(`${BASE}/embed/acme?origin=${encodeURIComponent(SITE)}`),
            "1.1.1.1",
        );
        const csp = res.headers.get("content-security-policy") as string;
        expect(csp).toContain(`frame-ancestors ${SITE} ${BASE}`);
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).toContain("form-action 'none'");
        expect(csp).not.toContain("unsafe-inline");
        expect(res.headers.get("x-frame-options")).toBeNull();
        const page = await res.text();
        expect(page).toContain(`data-parent-origin="${SITE}"`);
        expect(page).toContain('<script src="/static/embed.js" defer></script>');
        expect(page).not.toMatch(/<script>(?!.*ld\+json)/);
        // Every other page refuses to be framed.
        for (const path of ["/w/acme", "/c/acme", "/login"]) {
            const other = await w.app.web.handle(new Request(BASE + path), "1.1.1.1");
            expect(other.headers.get("x-frame-options"), path).toBe("DENY");
            expect(other.headers.get("content-security-policy"), path).toContain(
                "frame-ancestors 'none'",
            );
        }
    });

    it("post their height only to an allowed origin, which the embed code names", async () => {
        const { w } = await mixed();
        for (const origin of ["https://evil.example", "null", "*", `${SITE}.evil.example`]) {
            const page = await w.app.web
                .handle(
                    new Request(`${BASE}/embed/acme?origin=${encodeURIComponent(origin)}`),
                    "1.1.1.1",
                )
                .then((r) => r.text());
            expect(page, origin).not.toContain("data-parent-origin");
        }
        const sent: [unknown, string][] = [];
        const run = (parentOrigin: string | undefined, framed = true) => {
            sent.length = 0;
            const win = {
                parent: {
                    postMessage: (data: unknown, target: string) => sent.push([data, target]),
                },
                addEventListener: () => {},
            };
            if (!framed) win.parent = win as never;
            const doc = {
                body: { dataset: { parentOrigin } },
                documentElement: { scrollHeight: 812.4 },
            };
            new Function("window", "document", "ResizeObserver", EMBED_SCRIPT)(win, doc, undefined);
            return sent;
        };
        expect(run(SITE)).toEqual([[{ type: "praisewall:height", height: 813 }, SITE]]);
        expect(run(undefined)).toEqual([]);
        expect(run(SITE, false)).toEqual([]);
        expect(EMBED_SCRIPT).not.toMatch(/postMessage\([^)]*"\*"/);
    });

    it("come with host code that accepts heights only from this server and from its own iframe", () => {
        const code = embedSnippet(
            BASE,
            "acme",
            `${BASE}/embed/acme?layout=grid&origin=x`,
            'Say "hi" <b>',
        );
        expect(code).toContain(
            'src="https://praise.example.com/embed/acme?layout=grid&amp;origin=x"',
        );
        expect(code).toContain('title="Say &quot;hi&quot; &lt;b>"');
        const script = /<script>([\s\S]*)<\/script>/.exec(code)?.[1] as string;
        let listener: (e: unknown) => void = () => {};
        const frame = { contentWindow: {}, style: { height: "600px" } };
        new Function("addEventListener", "document", script)(
            (_type: string, fn: (e: unknown) => void) => {
                listener = fn;
            },
            { getElementById: (id: string) => (id === "praisewall-acme" ? frame : null) },
        );
        const send = (e: Record<string, unknown>) =>
            listener({ origin: BASE, source: frame.contentWindow, ...e });
        send({ origin: "https://evil.example", data: { type: "praisewall:height", height: 900 } });
        send({ source: {}, data: { type: "praisewall:height", height: 900 } });
        send({ data: { type: "praisewall:height", height: "900px; background:url(x)" } });
        send({ data: { type: "other", height: 900 } });
        expect(frame.style.height).toBe("600px");
        send({ data: { type: "praisewall:height", height: 1234 } });
        expect(frame.style.height).toBe("1234px");
        send({ data: { type: "praisewall:height", height: 1e9 } });
        expect(frame.style.height).toBe("20000px");
    });
});

describe("schema.org", () => {
    it("describes the product with each review and the average rating, as JSON-LD", async () => {
        const { w, team } = await mixed();
        await w.call(team.editor, "createTestimonial", {
            space: "acme",
            name: "Five",
            text: "Five stars from me.",
            rating: 5,
            givenAt: "2026-03-02",
            consentNote: "x",
            approve: true,
        });
        await w.call(team.editor, "createTestimonial", {
            space: "acme",
            name: "Unrated",
            text: "No stars given.",
            consentNote: "x",
            approve: true,
        });
        const d = await w.call(team.viewer, "exportSpace", { space: "acme" });
        expect(d.jsonLd).toMatchObject({
            "@context": "https://schema.org",
            "@type": "Product",
            name: "Product acme",
            aggregateRating: {
                "@type": "AggregateRating",
                ratingValue: 4.5,
                ratingCount: 2,
                bestRating: 5,
                worstRating: 1,
            },
        });
        expect(d.jsonLd.review).toHaveLength(3);
        expect(d.jsonLd.review).toContainEqual({
            "@type": "Review",
            author: { "@type": "Person", name: "Five" },
            reviewBody: "Five stars from me.",
            datePublished: "2026-03-02",
            reviewRating: { "@type": "Rating", ratingValue: 5, bestRating: 5, worstRating: 1 },
        });
        expect(
            d.jsonLd.review.find((r: Answer) => r.author.name === "Unrated").reviewRating,
        ).toBeUndefined();
        const wall = await w.app.web
            .handle(new Request(`${BASE}/w/acme`), "1.1.1.1")
            .then((r) => r.text());
        const ld = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(
            wall,
        )?.[1] as string;
        expect(JSON.parse(ld)).toEqual(d.jsonLd);
        expect(d.html).toContain('<script type="application/ld+json">');
        expect(
            jsonLd({
                space: { slug: "x", name: "X", accent: "#000000", logoUrl: null },
                testimonials: [],
                rating: { average: null, count: 0 },
            }),
        ).not.toHaveProperty("aggregateRating");
    });

    it("rates the product from every published testimonial, whatever the wall lists", async () => {
        const { w, team } = await mixed();
        const add = (name: string, extra: Record<string, unknown>) =>
            w.call(team.editor, "createTestimonial", {
                space: "acme",
                name,
                text: `${name} wrote this.`,
                consentNote: "x",
                ...extra,
            });
        const featured = await add("Featured", { rating: 5, approve: true, tags: "pricing" });
        await w.call(team.editor, "updateTestimonial", {
            testimonial: featured.testimonial.id,
            featured: true,
        });
        await add("Low", { rating: 2, approve: true });
        await add("Unrated", { approve: true });
        await add("Waiting", { rating: 1 });
        // Published with stars: Approved 4, Featured 5, Low 2. (4 + 5 + 2) / 3 = 3.67, so 3.7.
        // The pending, rejected, withdrawn and unconsented ones (4, 4, 4, 4, 1) never count.
        const product = { average: 3.7, count: 3 };
        for (const q of [{}, { featured: "true" }, { tag: "pricing" }, { limit: "1" }]) {
            const wall = (await w.app.api.call(ANON, "1.1.1.1", "getWall", { space: "acme", ...q }))
                .data as Answer;
            expect(wall.rating, JSON.stringify(q)).toEqual(product);
        }
        const d = await w.call(team.viewer, "exportSpace", { space: "acme", featured: "true" });
        expect(d.testimonials.map((t: Answer) => t.name)).toEqual(["Featured"]);
        expect(d.rating).toEqual(product);
        expect(d.jsonLd.aggregateRating).toMatchObject({ ratingValue: 3.7, ratingCount: 3 });
        expect(d.jsonLd.review).toHaveLength(1);
        const page = (path: string) =>
            w.app.web.handle(new Request(BASE + path), "1.1.1.1").then((r) => r.text());
        expect(await page("/w/acme?featured=true&limit=1")).toContain("3.7 from 3 ratings");
        const embed = await page("/embed/acme?tag=pricing&layout=single");
        const ld = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(embed)?.[1];
        expect(JSON.parse(ld as string).aggregateRating).toMatchObject({
            ratingValue: 3.7,
            ratingCount: 3,
        });
    });
});

describe("escaping", () => {
    const EVIL = {
        name: `<script>alert("name")</script>`,
        title: `"><img src=x onerror=alert(1)>`,
        company: `</script><script>alert("co")</script>`,
        text: `Great</p><iframe src="javascript:alert(1)"></iframe> & more\u2028line`,
    };

    it("keeps customer text inert on every page, wall, embed, export, email and in JSON-LD", async () => {
        const w = world();
        const team = await w.space("acme", { embedOrigins: SITE });
        await w.submit(
            "acme",
            { ...EVIL, consent: "true", email: "x@example.com" },
            { video: { name: "<svg onload=alert(1)>.webm", bytes: webm(2000) } },
        );
        const id = w.app.db.get<{ id: number }>("SELECT id FROM testimonials")?.id as number;
        await w.call(team.editor, "recordConsent", {
            testimonial: id,
            note: `<b onmouseover=alert(1)>ok</b>`,
        });
        await w.call(team.editor, "updateTestimonial", {
            testimonial: id,
            tags: `<i>x</i>`,
            sourceUrl: `https://x.example/"><script>alert(1)</script>`,
        });
        await w.call(team.editor, "approveTestimonial", { testimonial: id });
        await w.call(team.editor, "requestPermission", { testimonial: id });
        const editor = browser(w, team.ids.editor);
        const asked = w.outbox().find((m) => m.to === "x@example.com");
        const token = /token=([\w-]+)/.exec(asked?.body ?? "")?.[1];
        const pages = {
            inbox: await editor.get("/s/acme?status=all").then((r) => r.text()),
            detail: await editor.get(`/s/acme/t/${id}`).then((r) => r.text()),
            deletePage: await editor.get(`/s/acme/t/${id}/delete`).then((r) => r.text()),
            wall: await w.app.web
                .handle(new Request(`${BASE}/w/acme`), "1.1.1.1")
                .then((r) => r.text()),
            embed: await w.app.web
                .handle(new Request(`${BASE}/embed/acme`), "1.1.1.1")
                .then((r) => r.text()),
            permission: await w.app.web
                .handle(new Request(`${BASE}/permission?token=${token}`), "1.1.1.1")
                .then((r) => r.text()),
            exportHtml: (await w.call(team.viewer, "exportSpace", { space: "acme" })).html,
        };
        for (const [where, html] of Object.entries(pages)) {
            expect(html, where).not.toMatch(
                /<script>alert|<img src=x|<iframe src|<svg onload|<b onmouseover|<i>x<\/i>/,
            );
            expect(html, where).not.toContain("\u2028");
        }
        expect(pages.wall).toContain("&lt;script&gt;alert(&quot;name&quot;)&lt;/script&gt;");
        expect(pages.detail).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
        // In JSON-LD, nothing can close the script element.
        const ld = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(
            pages.wall,
        )?.[1] as string;
        expect(ld).not.toContain("<");
        expect(JSON.parse(ld).review[0].author.name).toBe(EVIL.name);
        expect(scriptJson({ a: "</script><!--" }).value).toBe(
            '{"a":"\\u003c/script\\u003e\\u003c!--"}',
        );
        // The source link stays one attribute value with its quotes escaped.
        expect(pages.wall).toContain(
            'href="https://x.example/%22%3E%3Cscript%3Ealert(1)%3C/script%3E"',
        );
        // Email subjects can't grow headers from a space name.
        expect(w.outbox()[0]?.subject).not.toMatch(/[\r\n]/);
    });

    it("never turns stored links into script links, whatever is in the database", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "A",
                text: "Fine words.",
                consentNote: "x",
                approve: true,
            })
        ).testimonial.id;
        w.app.db.run("UPDATE testimonials SET source_url = 'javascript:alert(1)' WHERE id = $id", {
            id,
        });
        const d = await w.call(team.viewer, "exportSpace", { space: "acme" });
        expect(d.html).not.toContain("javascript:");
        expect(staticHtml(d, { layout: "grid", theme: "auto" })).not.toContain("javascript:");
        const detail = await browser(w, team.ids.viewer)
            .get(`/s/acme/t/${id}`)
            .then((r) => r.text());
        expect(detail).not.toContain('href="javascript:');
    });
});
