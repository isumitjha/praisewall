import { describe, expect, it } from "vitest";
import { parseCsv, parseDate, parseRating } from "../src/importer/csv.ts";
import { type Answer, BASE, browser, multipart, world } from "./helpers.ts";

// Built from what each tool's help pages say its export contains, not from a real export.
const SENJA = `id,type,customer_name,customer_email,customer_tagline,customer_company,customer_avatar,rating,text,video_url,date,tags,url
t_01,text,Ana Lima,ana@example.com,Head of Data,Northwind,https://cdn.example/a.png,5,"It cut our reporting from a day to an hour.",,2026-03-02,"onboarding,reporting",https://social.example/ana/1
t_02,video,Ben Okafor,,CTO,Fabrikam,,4.6,"Setup took ten minutes, and ""support"" answered fast.",https://cdn.example/b.mp4,2026-04-10T09:30:00Z,,
t_03,text,,nobody@example.com,,,,,"No name on this one.",,,,
`;

const TESTIMONIAL_TO = `Name,Email,Job Title,Company,Testimonial,Rating,Date,Video URL
Chen Wei,chen@example.com,Founder,Contoso,"We replaced three tools with it.
Two lines, even.",★★★★☆,"March 2, 2026",
Dee Park,not-an-email,,,Solid and simple.,9/10,03/02/2026,https://cdn.example/d.mp4
`;

describe("CSV", () => {
    it("parses quotes, doubled quotes, line breaks in fields and a byte-order mark", () => {
        expect(parseCsv('﻿a,b\r\n"x, ""y""","line\nbreak"\n\n')).toEqual([
            ["a", "b"],
            ['x, "y"', "line\nbreak"],
        ]);
        expect(parseRating("4.6")).toBe(5);
        expect(parseRating("9/10")).toBe(5);
        expect(parseRating("★★★")).toBe(3);
        expect(parseRating("0")).toBeNull();
        expect(parseRating("great")).toBeNull();
        expect(parseDate("2026-03-02")).toBe(Date.UTC(2026, 2, 2));
        expect(parseDate("2026-03-02 10:00")).toBe(Date.UTC(2026, 2, 2, 10));
        expect(parseDate("March 2, 2026")).not.toBeNull();
        // Day-first or month-first? Not guessed.
        expect(parseDate("03/02/2026")).toBeNull();
    });
});

describe("importing", () => {
    it("reads a Senja export as a dry run first, then imports it once", async () => {
        const w = world();
        const team = await w.space("acme");
        const dry = await w.call(team.editor, "importCsv", {
            space: "acme",
            source: "senja",
            csv: SENJA,
            dryRun: true,
        });
        const report = dry.result.import;
        expect(report).toMatchObject({
            source: "senja",
            rows: 3,
            created: 2,
            skipped: 0,
            invalid: [{ row: 4, error: "name is required" }],
            columns: {
                name: "customer_name",
                text: "text",
                title: "customer_tagline",
                company: "customer_company",
                sourceUrl: "url",
                id: "id",
            },
            unmappedColumns: ["type"],
            notImported: { videos: 1, photos: 1 },
        });
        expect(w.app.db.all("SELECT * FROM testimonials")).toEqual([]);

        const done = await w.call(team.editor, "importCsv", {
            space: "acme",
            source: "senja",
            csv: SENJA,
        });
        expect(done.import.created).toBe(2);
        const list = (await w.call(team.viewer, "listTestimonials", { space: "acme" }))
            .testimonials;
        const ana = list.find((t: Answer) => t.name === "Ana Lima");
        expect(ana).toMatchObject({
            status: "pending",
            consent: { state: "none" },
            rating: 5,
            title: "Head of Data",
            company: "Northwind",
            email: "ana@example.com",
            source: "import:senja",
            sourceUrl: "https://social.example/ana/1",
            tags: ["onboarding", "reporting"],
            givenAt: "2026-03-02T00:00:00.000Z",
        });
        expect(list.find((t: Answer) => t.name === "Ben Okafor").text).toBe(
            'Setup took ten minutes, and "support" answered fast.',
        );
        const again = await w.call(team.editor, "importCsv", {
            space: "acme",
            source: "senja",
            csv: SENJA,
        });
        expect(again.import).toMatchObject({ created: 0, skipped: 2 });
        await w.call(team.viewer, "importCsv", { space: "acme", csv: SENJA }, 403);
    });

    it("reads a Testimonial.to export, warns about what it can't understand, and approves with a permission note", async () => {
        const w = world();
        const team = await w.space("acme");
        await w.call(
            team.editor,
            "importCsv",
            { space: "acme", source: "testimonialto", csv: TESTIMONIAL_TO, approve: true },
            400,
        );
        const r = await w.call(team.editor, "importCsv", {
            space: "acme",
            source: "testimonialto",
            csv: TESTIMONIAL_TO,
            approve: true,
            consentNote: "Collected with a publishing consent on Testimonial.to",
        });
        expect(r.import).toMatchObject({
            created: 2,
            columns: { title: "Job Title", video: "Video URL" },
        });
        expect(r.import.warnings).toEqual([
            { row: 3, error: 'date "03/02/2026" not understood; the import date is used' },
            { row: 3, error: "email is not a valid address; left out" },
        ]);
        const wall = await w.app.api.call({ kind: "anonymous" }, "1.1.1.1", "getWall", {
            space: "acme",
        });
        const shown = (wall.data as Answer).testimonials;
        expect(shown.map((t: Answer) => t.name).sort()).toEqual(["Chen Wei", "Dee Park"]);
        expect(shown.find((t: Answer) => t.name === "Chen Wei")).toMatchObject({
            rating: 4,
            text: "We replaced three tools with it.\nTwo lines, even.",
        });
        const t = (await w.call(team.viewer, "listTestimonials", { space: "acme" }))
            .testimonials[0];
        expect(t.consent.text).toBe(
            "Imported from Testimonial.to by editor-acme@example.com: Collected with a publishing consent on Testimonial.to",
        );
    });

    it("lets you name the columns, and explains what it couldn't find", async () => {
        const w = world();
        const team = await w.space("acme");
        const csv = "Who,What they said,Stars\nEve,Brilliant support all round.,5\n";
        const missing = await w.app.api.call(team.editor, "1.1.1.1", "importCsv", {
            space: "acme",
            csv,
        });
        expect(missing.status).toBe(400);
        expect((missing.data as Answer).error).toMatch(
            /couldn't find the name and text columns.*Who, What they said, Stars/,
        );
        await w.call(team.editor, "importCsv", { space: "acme", csv, map: "name=Nobody" }, 400);
        await w.call(team.editor, "importCsv", { space: "acme", csv, map: "colour=Who" }, 400);
        const r = await w.call(team.editor, "importCsv", {
            space: "acme",
            csv,
            map: "name=Who, text=What they said; rating=Stars",
        });
        expect(r.import).toMatchObject({
            created: 1,
            columns: { name: "Who", text: "What they said", rating: "Stars" },
        });
        await w.call(team.editor, "importCsv", { space: "acme", csv: "" }, 400);
    });

    it("works from the import page: a dry run, then the import, without uploading twice", async () => {
        const w = world();
        const team = await w.space("acme");
        const editor = browser(w, team.ids.editor);
        const send = (fields: Record<string, string>, files = {}) => {
            const body = multipart({ _csrf: editor.csrf, ...fields }, files);
            return editor.send("/s/acme/import", {
                method: "POST",
                body: body.bytes,
                headers: { "content-type": body.type, origin: BASE },
            });
        };
        const dry = await send(
            { source: "senja" },
            { file: { name: "senja.csv", bytes: Buffer.from(SENJA) } },
        );
        const page = await dry.text();
        expect(dry.status).toBe(200);
        expect(page).toContain("Dry run: nothing imported yet");
        expect(page).toContain("Import 2 testimonial(s)");
        expect(w.app.db.all("SELECT * FROM testimonials")).toEqual([]);
        const csv = /<textarea name="csv" hidden>([\s\S]*?)<\/textarea>/.exec(page)?.[1] as string;
        const real = await send({
            source: "senja",
            confirm: "1",
            csv: csv
                .replace(/&quot;/g, '"')
                .replace(/&amp;/g, "&")
                .replace(/&#39;/g, "'")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">"),
        });
        expect(await real.text()).toContain("2 imported");
        expect(w.app.db.all("SELECT * FROM testimonials")).toHaveLength(2);
        const body = multipart(
            { source: "senja", _csrf: editor.csrf },
            { file: { name: "x.csv", bytes: Buffer.from(SENJA) } },
        );
        const noToken = await editor.send("/s/acme/import", {
            method: "POST",
            body: body.bytes,
            headers: { "content-type": body.type, origin: BASE },
        });
        expect(noToken.status).toBe(403);
    });
});
