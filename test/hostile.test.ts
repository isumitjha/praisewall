import { readFileSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalClient } from "../src/client.ts";
import { diskPath, writeTemp } from "../src/core/files.ts";
import { stripMetadata } from "../src/core/photos.ts";
import { sniffVideo } from "../src/core/sniff.ts";
import { McpServer } from "../src/mcp.ts";
import {
    ANON,
    type Answer,
    BASE,
    jpeg,
    mp4,
    multipart,
    png,
    type World,
    webm,
    world,
} from "./helpers.ts";

// Files made to cost time, leak data or slip past the checks.

const GOOD = { name: "Ana", text: "A testimonial of some length.", consent: "true" };

const timed = (path: string, bytes: Buffer) => {
    writeFileSync(path, bytes);
    const start = performance.now();
    const r = sniffVideo(path, bytes.length);
    return { r, ms: performance.now() - start };
};

describe("hostile files", () => {
    it("can't keep the video parser busy: oversized headers and floods of empty elements", () => {
        const w = world();
        const doc = Buffer.from([0x42, 0x82, 0x84, ...Buffer.from("webm")]);
        const ebml = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | doc.length]), doc]);
        const unknown = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        const flood = Buffer.alloc(16 * 1024 * 1024, 0x80);
        const files = {
            header: Buffer.concat([
                Buffer.from([
                    0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
                ]),
                flood,
            ]),
            info: Buffer.concat([
                ebml,
                Buffer.from([0x18, 0x53, 0x80, 0x67]),
                unknown,
                Buffer.from([
                    0x15, 0x49, 0xa9, 0x66, 0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
                ]),
                flood,
            ]),
            cluster: Buffer.concat([
                ebml,
                Buffer.from([0x18, 0x53, 0x80, 0x67]),
                unknown,
                Buffer.from([0x1f, 0x43, 0xb6, 0x75]),
                unknown,
                flood,
            ]),
        };
        for (const [name, bytes] of Object.entries(files)) {
            const { r, ms } = timed(join(w.dir, name), bytes);
            expect(r?.durationMs ?? null, name).toBeNull();
            expect(ms, name).toBeLessThan(1500);
        }
        // A fragment header cut off at the end of the file: refused, not a crash.
        const cut = mp4(0);
        const mvex = Buffer.from([
            0,
            0,
            0,
            20,
            ...Buffer.from("mvex"),
            0,
            0,
            0,
            12,
            ...Buffer.from("mehd"),
            1,
            0,
            0,
            0,
        ]);
        const moov = cut.indexOf("moov") - 4;
        const broken = Buffer.concat([
            cut.subarray(0, moov),
            Buffer.from([0, 0, 0, 0]),
            cut.subarray(moov + 4, moov + 8 + 108),
            mvex,
        ]);
        broken.writeUInt32BE(8 + 108 + mvex.length, moov);
        expect(() => timed(join(w.dir, "mehd"), broken)).not.toThrow();
    });

    it("strips metadata from MP4 and QuickTime videos at every level, keeping the file's layout", async () => {
        const w = world();
        await w.space("acme");
        const box = (type: string, ...body: Buffer[]) => {
            const data = Buffer.concat(body);
            const h = Buffer.alloc(8);
            h.writeUInt32BE(data.length + 8);
            h.write(type, 4, "latin1");
            return Buffer.concat([h, data]);
        };
        const secret = (where: string) => Buffer.from(`LOC:${where}+51.5007-000.1246/`, "latin1");
        const mvhd = Buffer.alloc(100);
        mvhd.writeUInt32BE(1000, 12);
        mvhd.writeUInt32BE(5000, 16);
        const xyz = (where: string) => box("\u00a9xyz", secret(where));
        const file = Buffer.concat([
            box("ftyp", Buffer.from("isom\0\0\0\0isom")),
            box("uuid", secret("top-uuid")),
            box(
                "moov",
                box("mvhd", mvhd),
                box("udta", xyz("moov-udta")),
                box("meta", Buffer.alloc(4), box("ilst", secret("moov-meta"))),
                box("uuid", secret("moov-uuid")),
                box(
                    "trak",
                    box("tkhd", Buffer.alloc(84)),
                    box("udta", xyz("trak-udta")),
                    box(
                        "mdia",
                        box("mdhd", Buffer.alloc(24)),
                        box("udta", xyz("mdia-udta")),
                        box(
                            "minf",
                            box("uuid", secret("minf-uuid")),
                            box("stbl", box("meta", secret("stbl-meta"))),
                        ),
                    ),
                ),
            ),
            box(
                "moof",
                box("mfhd", Buffer.alloc(8)),
                box("uuid", secret("moof-uuid")),
                box("traf", box("tfhd", Buffer.alloc(8)), box("uuid", secret("traf-uuid"))),
            ),
            box("mdat", Buffer.alloc(64)),
            box("meta", Buffer.alloc(4), secret("top-meta")),
        ]);
        expect(
            (await w.submit("acme", GOOD, { video: { name: "v.mov", bytes: file } })).status,
        ).toBe(303);
        const f = w.app.db.get<Answer>("SELECT * FROM files");
        const stored = readFileSync(diskPath(join(w.dir, "files"), f.location));
        for (const where of [
            "top-uuid",
            "moov-udta",
            "moov-meta",
            "moov-uuid",
            "trak-udta",
            "mdia-udta",
            "minf-uuid",
            "stbl-meta",
            "moof-uuid",
            "traf-uuid",
            "top-meta",
        ])
            expect(stored.includes(`LOC:${where}`), where).toBe(false);
        expect(stored.includes("+51.5007")).toBe(false);
        expect(stored.length).toBe(file.length);
        expect(f).toMatchObject({ duration_ms: 5_000, size: file.length });
        // The boxes players need are where they were.
        for (const type of [
            "ftyp",
            "moov",
            "mvhd",
            "trak",
            "tkhd",
            "mdia",
            "mdhd",
            "minf",
            "stbl",
            "moof",
            "traf",
            "mdat",
        ])
            expect(stored.indexOf(type), type).toBe(file.indexOf(type));
    });

    it("refuses MP4s built to keep the server walking boxes, or whose boxes don't fit together", async () => {
        const w = world({ maxVideoBytes: 32 * 1024 * 1024 });
        await w.space("acme");
        const box = (type: string, ...body: Buffer[]) => {
            const data = Buffer.concat(body);
            const h = Buffer.alloc(8);
            h.writeUInt32BE(data.length + 8);
            h.write(type, 4, "latin1");
            return Buffer.concat([h, data]);
        };
        const mvhd = Buffer.alloc(100);
        mvhd.writeUInt32BE(1000, 12);
        mvhd.writeUInt32BE(5000, 16);
        const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isom"));
        const traks = (n: number, inner = 1) =>
            Array.from({ length: n }, () =>
                box("trak", ...Array.from({ length: inner }, () => box("free"))),
            );
        const moov = box("moov", box("mvhd", mvhd), ...traks(2000, 20));
        const cases: Record<string, Buffer> = {
            "many movie boxes": Buffer.concat([ftyp, ...Array.from({ length: 40 }, () => moov)]),
            "too many tracks": Buffer.concat([
                ftyp,
                box("moov", box("mvhd", mvhd), ...traks(65)),
                box("mdat"),
            ]),
            "a flood of boxes": Buffer.concat([
                ftyp,
                box("moov", box("mvhd", mvhd)),
                ...Array.from({ length: 6_000 }, () => box("free")),
                box("mdat"),
            ]),
            "a box that runs past its container": (() => {
                const m = box("moov", box("mvhd", mvhd), box("udta", Buffer.alloc(8)));
                m.writeUInt32BE(m.length - 3, 0);
                return Buffer.concat([ftyp, m, box("mdat")]);
            })(),
            "bytes left over in a container": Buffer.concat([
                ftyp,
                box("moov", box("mvhd", mvhd), Buffer.from([0, 0, 0])),
                box("mdat"),
            ]),
        };
        for (const [i, [name, bytes]] of Object.entries(cases).entries()) {
            const start = performance.now();
            const res = await w.submit(
                "acme",
                GOOD,
                { video: { name: "v.mp4", bytes } },
                { ip: `198.51.100.${i}` },
            );
            expect(res.status, name).toBe(415);
            expect(performance.now() - start, name).toBeLessThan(2_000);
        }
        expect(w.app.db.all("SELECT * FROM files")).toEqual([]);
    });

    it("drops a second image appended to a JPEG, refuses photos that don't parse, and checks for markup after stripping", async () => {
        const w = world();
        await w.space("acme");
        const exif = Buffer.concat([
            Buffer.from([0xff, 0xe1, 0, 26]),
            Buffer.from("Exif\0\0MM\0*GPS51.5007N", "latin1"),
        ]);
        const second = Buffer.concat([Buffer.from([0xff, 0xd8]), exif, jpeg().subarray(2)]);
        const both = Buffer.concat([jpeg(), second]);
        const clean = stripMetadata(both, "image/jpeg") as Buffer;
        expect(clean).toEqual(jpeg());
        expect(clean.includes("GPS51")).toBe(false);
        expect(stripMetadata(jpeg().subarray(0, 30), "image/jpeg")).toBeNull();
        expect(stripMetadata(png().subarray(0, 40), "image/png")).toBeNull();
        const broken = await w.submit("acme", GOOD, {
            photo: { name: "cut.jpg", bytes: jpeg().subarray(0, 30) },
        });
        expect(broken.status).toBe(415);
        // Removing an EXIF chunk would join "x<sv" and "g />" into an SVG tag.
        const chunk = (type: string, data: Buffer) => {
            const h = Buffer.alloc(8);
            h.write(type, 0, "latin1");
            h.writeUInt32LE(data.length, 4);
            return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
        };
        const vp8x = Buffer.alloc(10);
        vp8x[0] = 0x08;
        vp8x.writeUIntLE(79, 4, 3);
        vp8x.writeUIntLE(59, 7, 3);
        const body = Buffer.concat([
            chunk("VP8X", vp8x),
            chunk("ABCD", Buffer.from("x<sv")),
            chunk("EXIF", Buffer.from("ab")),
            Buffer.from("g />"),
            Buffer.from([0, 0, 0, 0]),
        ]);
        const sneaky = Buffer.concat([
            Buffer.from("RIFF"),
            Buffer.alloc(4),
            Buffer.from("WEBP"),
            body,
        ]);
        sneaky.writeUInt32LE(sneaky.length - 8, 4);
        const res = await w.submit(
            "acme",
            GOOD,
            { photo: { name: "x.webp", bytes: sneaky } },
            { ip: "198.51.100.2" },
        );
        expect(res.status).toBe(415);
        expect(w.app.db.all("SELECT * FROM files")).toEqual([]);
    });
});

/** Starts a submission whose video stops arriving halfway, until `finish` is called. */
async function heldUpload(w: World, slug: string, ip: string) {
    const form = (await w.app.api.call(ANON, ip, "getCollectionForm", { space: slug }))
        .data as Answer;
    w.clock.t += 5_000;
    const body = multipart(
        { formToken: form.formToken, ...GOOD },
        { video: { name: "v.webm", bytes: webm(2_000) } },
    );
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const half = body.bytes.length - 100;
    const stream = new ReadableStream<Uint8Array>({
        async start(c) {
            c.enqueue(body.bytes.subarray(0, half));
            await gate;
            c.enqueue(body.bytes.subarray(half));
            c.close();
        },
    });
    const before = w.app.ctx.reserved.total;
    const response = w.app.web.handle(
        new Request(`${BASE}/c/${slug}`, {
            method: "POST",
            body: stream,
            headers: { "content-type": body.type, origin: BASE },
            duplex: "half",
        } as RequestInit),
        ip,
    );
    // Until its room is held: the file has started to arrive.
    for (let i = 0; i < 200 && w.app.ctx.reserved.total === before; i++)
        await new Promise((r) => setTimeout(r, 2));
    if (w.app.ctx.reserved.total === before) {
        const r = await response;
        throw new Error(
            `the held upload answered ${r.status}: ${(await r.text()).match(/class="error"[^>]*>([^<]*)/)?.[1]}`,
        );
    }
    return { response, finish };
}

describe("room for files", () => {
    it("is held while a file arrives, so submissions arriving together can't all pass", async () => {
        const w = world({ maxVideoBytes: 100 * 1024, maxPendingBytes: 150 * 1024 });
        await w.space("acme");
        const a = await heldUpload(w, "acme", "198.51.100.1");
        const b = await w.submit(
            "acme",
            GOOD,
            { video: { name: "v.webm", bytes: webm(2_000) } },
            { ip: "198.51.100.2" },
        );
        expect(b.status).toBe(503);
        a.finish();
        expect((await a.response).status).toBe(303);
        expect(w.app.ctx.reserved.total).toBe(0);
        // Refused files give their room back too.
        const bad = await w.submit(
            "acme",
            GOOD,
            { video: { name: "v.mp4", bytes: jpeg() } },
            { ip: "198.51.100.3" },
        );
        expect(bad.status).toBe(415);
        expect(w.app.ctx.reserved.total).toBe(0);
    });

    it("counts files still arriving in every space against the free disk space", async () => {
        const max = 200 * 1024 * 1024;
        const disk = statfsSync(process.env.TMPDIR ?? "/tmp");
        // Room for one more file as large as allowed, and not two.
        const w = world({
            maxVideoBytes: max,
            maxPendingBytes: 4 * max,
            minFreeBytes: disk.bavail * disk.bsize - 1.5 * max,
        });
        await w.space("one");
        await w.space("two");
        const a = await heldUpload(w, "one", "198.51.100.1");
        const b = await w.submit(
            "two",
            GOOD,
            { video: { name: "v.webm", bytes: webm(2_000) } },
            { ip: "198.51.100.2" },
        );
        expect(b.status).toBe(507);
        a.finish();
        expect((await a.response).status).toBe(303);
        expect(w.app.ctx.reserved.total).toBe(0);
    });

    it("is checked again with the real sizes in the transaction that records the files", async () => {
        const video = webm(2_000);
        const w = world({ maxPendingBytes: Math.floor(video.length * 1.5) });
        await w.space("acme");
        const s = w.app.db.get<Answer>("SELECT * FROM spaces WHERE slug = 'acme'");
        const send = async () => {
            const temp = await writeTemp(
                w.app.ctx,
                (async function* () {
                    yield video;
                })(),
                1024 * 1024,
            );
            return w.app.api.finishSubmission(s, { formToken: "x", ...GOOD }, { video: temp });
        };
        expect((await send()).status).toBe(201);
        const second = await send();
        expect(second.status).toBe(503);
        expect(w.app.db.all("SELECT * FROM files")).toHaveLength(1);
        expect(readdirCount(w)).toBe(1);
    });
});

const readdirCount = (w: World) =>
    w.app.db.all<{ location: string }>("SELECT location FROM files").filter((f) => {
        try {
            readFileSync(diskPath(join(w.dir, "files"), f.location));
            return true;
        } catch {
            return false;
        }
    }).length;

describe("limits", () => {
    it("stop photos and videos when too many wait for review or the disk is nearly full, but still take words", async () => {
        // Room for one more video as large as allowed, and no more.
        const w = world({ maxVideoBytes: 100 * 1024, maxPendingBytes: 100 * 1024 + 1 });
        await w.space("acme");
        const send = (i: number) =>
            w.submit(
                "acme",
                { ...GOOD, text: `Video testimonial ${i}.` },
                { video: { name: "v.webm", bytes: webm(2_000) } },
                { ip: `198.51.100.${i}` },
            );
        expect((await send(1)).status).toBe(303);
        const full = await send(2);
        expect(full.status).toBe(503);
        expect(await full.text()).toContain("waiting for review");
        expect((await w.submit("acme", GOOD, {}, { ip: "198.51.100.4" })).status).toBe(303);
        const disk = world({ minFreeBytes: Number.MAX_SAFE_INTEGER });
        await disk.space("acme");
        const res = await disk.submit("acme", GOOD, { photo: { name: "p.png", bytes: png() } });
        expect(res.status).toBe(507);
    });

    it("refuse CSV files with absurd numbers of columns", async () => {
        const w = world();
        const team = await w.space("acme");
        const csv = `${Array.from({ length: 201 }, (_, i) => `c${i}`).join(",")}\n`;
        await w.call(team.editor, "importCsv", { space: "acme", csv }, 400);
    });
});

describe("agents", () => {
    it("can't change the words a customer is quoted as saying", async () => {
        const w = world();
        const team = await w.space("acme");
        const id = (
            await w.call(team.editor, "createTestimonial", {
                space: "acme",
                name: "A",
                text: "Original words here.",
            })
        ).testimonial.id;
        const server = new McpServer(new LocalClient(w.app.api), { allowChanges: true });
        const r = (await server.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
                name: "update_testimonial",
                arguments: { testimonial: id, displayText: "Best tool ever!", dryRun: false },
            },
        })) as Answer;
        expect(r.error.message).toBe("update_testimonial has no argument displayText");
        const tools = server.tools().find((t) => t.name === "update_testimonial") as Answer;
        expect(Object.keys(tools.inputSchema.properties)).not.toContain("displayText");
    });
});
