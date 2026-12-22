import { closeSync, openSync, readSync, writeSync } from "node:fs";

// What an uploaded file is, from its bytes. The name and the browser's content type are never
// trusted: they decide nothing about how a file is stored or served. Only JPEG, PNG and WebP
// photos and WebM, MP4 and QuickTime videos are accepted; never SVG, HTML or anything a browser
// could run.

export interface ImageInfo {
    mime: "image/jpeg" | "image/png" | "image/webp";
    width: number;
    height: number;
}

export interface VideoInfo {
    mime: "video/webm" | "video/mp4" | "video/quicktime";
    /** Null when the file doesn't say how long it is. */
    durationMs: number | null;
}

/** The largest photo side and pixel count accepted, so a tiny file can't unpack into gigabytes. */
export const MAX_SIDE = 12_000;
export const MAX_PIXELS = 50_000_000;

const ascii = (b: Uint8Array, from: number, to: number) =>
    String.fromCharCode(...b.subarray(from, Math.min(to, b.length)));

// Markup a browser or an old content sniffer could treat as a page. Photo metadata (EXIF, XMP)
// never contains these.
const MARKUP = /<(?:!doctype|html|head|body|script|iframe|svg|object|embed|meta|link|style)[\s/>]/i;

/** Whether bytes contain HTML or SVG markup: the mark of a polyglot file. */
export function hasMarkup(bytes: Uint8Array): boolean {
    return MARKUP.test(Buffer.from(bytes).toString("latin1"));
}

function jpegSize(b: Buffer): { width: number; height: number } | null {
    let i = 2;
    while (i + 4 <= b.length) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1] as number;
        if (marker === 0xff) {
            i++;
            continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            i += 2;
            continue;
        }
        // Image data starts with SOS: a frame header must have come first.
        if (marker === 0xda || marker === 0xd9) return null;
        const length = b.readUInt16BE(i + 2);
        if (length < 2) return null;
        const sof =
            marker >= 0xc0 &&
            marker <= 0xcf &&
            marker !== 0xc4 &&
            marker !== 0xc8 &&
            marker !== 0xcc;
        if (sof) {
            if (i + 9 > b.length) return null;
            return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
        }
        i += 2 + length;
    }
    return null;
}

function webpSize(b: Buffer): { width: number; height: number } | null {
    const chunk = ascii(b, 12, 16);
    const d = 20;
    if (b.length < d + 10) return null;
    if (chunk === "VP8 ") {
        if (b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) return null;
        return { width: b.readUInt16LE(d + 6) & 0x3fff, height: b.readUInt16LE(d + 8) & 0x3fff };
    }
    if (chunk === "VP8L") {
        if (b[d] !== 0x2f) return null;
        const bits = b.readUInt32LE(d + 1);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
        return { width: b.readUIntLE(d + 4, 3) + 1, height: b.readUIntLE(d + 7, 3) + 1 };
    }
    return null;
}

/** A photo's type and size in pixels from its bytes, or null. */
export function sniffImage(head: Buffer): ImageInfo | null {
    let found: ImageInfo | null = null;
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        const size = jpegSize(head);
        if (size) found = { mime: "image/jpeg", ...size };
    } else if (
        head.length >= 24 &&
        head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
        head.readUInt32BE(8) === 13 &&
        ascii(head, 12, 16) === "IHDR"
    ) {
        found = { mime: "image/png", width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    } else if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") {
        const size = webpSize(head);
        if (size) found = { mime: "image/webp", ...size };
    }
    if (found === null) return null;
    const { width, height } = found;
    if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return null;
    if (width * height > MAX_PIXELS) return null;
    return found;
}

// --- videos ---------------------------------------------------------------------------------------

/** Reads parts of a file on disk, so a video's length can be found without loading it. */
class FileBytes {
    private readonly fd: number;
    readonly size: number;

    constructor(path: string, size: number) {
        this.fd = openSync(path, "r");
        this.size = size;
    }

    read(at: number, length: number): Buffer {
        const n = Math.max(0, Math.min(length, this.size - at));
        const b = Buffer.alloc(n);
        if (n > 0) readSync(this.fd, b, 0, n, at);
        return b;
    }

    close(): void {
        closeSync(this.fd);
    }
}

// Matroska/WebM: elements are an ID and a size, each a variable-length integer.
const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const CLUSTER = 0x1f43b675;
const TOP_LEVEL = new Set([
    0x114d9b74, // SeekHead
    INFO,
    0x1654ae6b, // Tracks
    CLUSTER,
    0x1c53bb6b, // Cues
    0x1941a469, // Attachments
    0x1043a770, // Chapters
    0x1254c367, // Tags
]);

interface Element {
    id: number;
    /** Null when the size is "unknown", as live recorders write it. */
    size: number | null;
    data: number;
}

function element(f: FileBytes, at: number): Element | null {
    const b = f.read(at, 12);
    if (b.length < 2) return null;
    const first = b[0] as number;
    const idLength = Math.clz32(first) - 23;
    if (idLength < 1 || idLength > 4 || b.length < idLength + 1) return null;
    const id = b.readUIntBE(0, idLength);
    const sizeFirst = b[idLength] as number;
    const sizeLength = Math.clz32(sizeFirst) - 23;
    if (sizeLength < 1 || sizeLength > 8 || b.length < idLength + sizeLength) return null;
    let size = sizeFirst & (0xff >> sizeLength);
    let unknown = size === 0xff >> sizeLength;
    for (let i = 1; i < sizeLength; i++) {
        const byte = b[idLength + i] as number;
        size = size * 256 + byte;
        if (byte !== 0xff) unknown = false;
    }
    return { id, size: unknown ? null : size, data: at + idLength + sizeLength };
}

const uint = (b: Buffer) => (b.length === 0 || b.length > 6 ? 0 : b.readUIntBE(0, b.length));

/**
 * How many elements a WebM file may have before its length counts as unknown. A long recording
 * has a few hundred thousand; a hostile file of empty elements would otherwise take seconds.
 */
const MAX_STEPS = 400_000;

function webmInfo(f: FileBytes): VideoInfo | null {
    const header = element(f, 0);
    // A real EBML header is a few dozen bytes, and Info a few hundred.
    if (header === null || header.id !== EBML || header.size === null || header.size > 1024)
        return null;
    let docType = "";
    let steps = 0;
    const unknown = { mime: "video/webm" as const, durationMs: null };
    for (let at = header.data; at < header.data + header.size; ) {
        if (++steps > 64) return null;
        const e = element(f, at);
        if (e === null || e.size === null) return null;
        if (e.id === 0x4282) docType = f.read(e.data, Math.min(e.size, 16)).toString("latin1");
        at = e.data + e.size;
    }
    if (docType.replace(/\0+$/, "") !== "webm") return null;
    const segment = element(f, header.data + header.size);
    if (segment === null || segment.id !== SEGMENT) return null;
    const end = segment.size === null ? f.size : Math.min(f.size, segment.data + segment.size);
    let scale = 1_000_000;
    let declared = 0;
    let latest = 0;
    for (let at = segment.data; at < end; ) {
        if (++steps > MAX_STEPS) return unknown;
        const e = element(f, at);
        if (e === null) break;
        if (e.id === INFO && e.size !== null) {
            if (e.size > 64 * 1024) return unknown;
            for (let i = e.data; i < e.data + e.size; ) {
                if (++steps > MAX_STEPS) return unknown;
                const c = element(f, i);
                if (c === null || c.size === null) break;
                const v = f.read(c.data, Math.min(c.size, 8));
                if (c.id === 0x2ad7b1) scale = uint(v) || scale;
                if (c.id === 0x4489)
                    declared =
                        v.length === 4 ? v.readFloatBE(0) : v.length === 8 ? v.readDoubleBE(0) : 0;
                i = c.data + c.size;
            }
            at = e.data + e.size;
        } else if (e.id === CLUSTER) {
            // Recorders in browsers write clusters of unknown size: read their blocks until the
            // next top-level element, keeping the latest timestamp.
            const stop = e.size === null ? end : e.data + e.size;
            let base = 0;
            let i = e.data;
            while (i < stop) {
                if (++steps > MAX_STEPS) return unknown;
                const c = element(f, i);
                if (c === null || (e.size === null && TOP_LEVEL.has(c.id))) break;
                if (c.size === null) return unknown;
                if (c.id === 0xe7) base = uint(f.read(c.data, Math.min(c.size, 8)));
                if (c.id === 0xa3 || c.id === 0xa0) {
                    // A SimpleBlock, or the Block inside a BlockGroup: track number, then the
                    // time relative to the cluster as a signed 16-bit number.
                    let block = c.data;
                    if (c.id === 0xa0) {
                        const inner = element(f, c.data);
                        block = inner !== null && inner.id === 0xa1 ? inner.data : -1;
                    }
                    if (block >= 0) {
                        const head = f.read(block, 4);
                        const trackLength = Math.clz32((head[0] as number) || 1) - 23;
                        if (trackLength >= 1 && trackLength <= 2 && head.length >= trackLength + 2)
                            latest = Math.max(latest, base + head.readInt16BE(trackLength));
                    }
                }
                i = c.data + c.size;
            }
            at = i;
        } else {
            if (e.size === null) break;
            at = e.data + e.size;
        }
    }
    const ticks = declared > 0 ? declared : latest;
    return {
        mime: "video/webm",
        durationMs: ticks > 0 ? Math.round((ticks * scale) / 1_000_000) : null,
    };
}

interface Box {
    type: string;
    start: number;
    data: number;
    end: number;
}

/** An MP4 whose boxes don't fit together, or that has more of them than any real file. */
class Unparseable extends Error {}

/**
 * How many boxes one MP4 file may have, all levels together: plenty for a long recording in
 * small fragments, too few for a file built to keep the server walking boxes.
 */
const budgetFor = (size: number) => ({ left: 4_000 + Math.floor(size / 2048) });
type Budget = ReturnType<typeof budgetFor>;

/** The boxes from `from` to `to`, which must fill it exactly. */
function boxes(f: FileBytes, from: number, to: number, budget: Budget): Box[] {
    const out: Box[] = [];
    let at = from;
    while (at < to) {
        if (--budget.left < 0 || at + 8 > to) throw new Unparseable();
        const h = f.read(at, 16);
        let size = h.readUInt32BE(0);
        const type = ascii(h, 4, 8);
        let data = at + 8;
        if (size === 1) {
            if (h.length < 16) throw new Unparseable();
            size = Number(h.readBigUInt64BE(8));
            data = at + 16;
        } else if (size === 0) size = to - at;
        if (size < data - at || at + size > to) throw new Unparseable();
        out.push({ type, start: at, data, end: at + size });
        at += size;
    }
    return out;
}

const BRANDS = new Set([
    "isom",
    "iso2",
    "iso4",
    "iso5",
    "iso6",
    "mp41",
    "mp42",
    "avc1",
    "M4V ",
    "M4VH",
    "M4VP",
    "dash",
    "mmp4",
    "MSNV",
    "qt  ",
]);

function mp4Info(f: FileBytes): VideoInfo | null {
    const budget = budgetFor(f.size);
    const top = boxes(f, 0, f.size, budget);
    const ftyp = top[0];
    if (ftyp === undefined || ftyp.type !== "ftyp") return null;
    const brand = ascii(f.read(ftyp.data, 4), 0, 4);
    if (!BRANDS.has(brand)) return null;
    const mime = brand === "qt  " ? "video/quicktime" : "video/mp4";
    const movies = top.filter((b) => b.type === "moov");
    if (movies.length !== 1) return null;
    const moov = movies[0] as Box;
    const inside = boxes(f, moov.data, moov.end, budget);
    if (inside.filter((b) => b.type === "trak").length > 64) return null;
    const header = (box: Box | undefined, short: number, long: number) => {
        if (box === undefined) return null;
        const b = f.read(box.data, 32);
        if (b.length < 4) return null;
        return b[0] === 1
            ? { b, at: long, wide: true }
            : b[0] === 0
              ? { b, at: short, wide: false }
              : null;
    };
    // mvhd: version and flags, two times, then the timescale and the duration.
    const mvhd = header(
        inside.find((b) => b.type === "mvhd"),
        12,
        20,
    );
    if (mvhd === null || mvhd.b.length < mvhd.at + (mvhd.wide ? 12 : 8)) return null;
    const timescale = mvhd.b.readUInt32BE(mvhd.at);
    let duration = mvhd.wide
        ? Number(mvhd.b.readBigUInt64BE(mvhd.at + 4))
        : mvhd.b.readUInt32BE(mvhd.at + 4);
    const unknown = duration === 0 || duration === 0xffffffff;
    if (unknown) {
        // A fragmented file may give its length in mvex/mehd instead.
        const mvex = inside.find((b) => b.type === "mvex");
        const mehd = mvex
            ? header(
                  boxes(f, mvex.data, mvex.end, budget).find((b) => b.type === "mehd"),
                  4,
                  4,
              )
            : null;
        duration =
            mehd === null || mehd.b.length < (mehd.wide ? 12 : 8)
                ? 0
                : mehd.wide
                  ? Number(mehd.b.readBigUInt64BE(4))
                  : mehd.b.readUInt32BE(4);
    }
    if (timescale === 0 || duration === 0) return { mime, durationMs: null };
    return { mime, durationMs: Math.round((duration / timescale) * 1000) };
}

/** A video's type and length, read from the file on disk, or null if it isn't one we accept. */
export function sniffVideo(path: string, size: number): VideoInfo | null {
    const f = new FileBytes(path, size);
    try {
        const head = f.read(0, 12);
        if (head.length >= 4 && head.readUInt32BE(0) === EBML) return webmInfo(f);
        if (ascii(head, 4, 8) === "ftyp") return mp4Info(f);
        return null;
    } catch (err) {
        // A field that runs past the end of a truncated or hostile file.
        if (err instanceof RangeError || err instanceof Unparseable) return null;
        throw err;
    } finally {
        f.close();
    }
}

// Boxes that hold an MP4 or QuickTime file's metadata (location, device, times, tags, XMP):
// blanked wherever they are. Players skip "free" boxes.
const METADATA = new Set(["udta", "meta", "uuid", "XMP_"]);
// Boxes made only of other boxes, where metadata can be nested.
const CONTAINERS = new Set([
    "moov",
    "trak",
    "edts",
    "mdia",
    "minf",
    "dinf",
    "stbl",
    "mvex",
    "moof",
    "traf",
]);

/**
 * Blanks the metadata boxes of an MP4 or QuickTime file in place, at every level: each becomes
 * a "free" box of the same size, filled with zeros, so nothing else in the file moves. Returns
 * how many, or null when the boxes don't fit together (the file is then refused).
 */
export function scrubMp4(path: string, size: number): number | null {
    const f = new FileBytes(path, size);
    const fd = openSync(path, "r+");
    const budget = budgetFor(size);
    let blanked = 0;
    const blank = (b: Box) => {
        writeSync(fd, Buffer.from("free"), 0, 4, b.start + 4);
        for (let at = b.data; at < b.end; at += 65_536) {
            const n = Math.min(65_536, b.end - at);
            writeSync(fd, Buffer.alloc(n), 0, n, at);
        }
        blanked++;
    };
    const walk = (from: number, to: number, depth: number) => {
        if (depth > 8) throw new Unparseable();
        for (const b of boxes(f, from, to, budget)) {
            if (METADATA.has(b.type)) blank(b);
            else if (CONTAINERS.has(b.type)) walk(b.data, b.end, depth + 1);
        }
    };
    try {
        walk(0, size, 0);
        return blanked;
    } catch (err) {
        if (err instanceof RangeError || err instanceof Unparseable) return null;
        throw err;
    } finally {
        closeSync(fd);
        f.close();
    }
}
