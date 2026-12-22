// Photos are published, so what a camera or phone wrote into them goes before they are stored:
// location, device, times, thumbnails, comments and editing history. A JPEG keeps only which
// way up it is (EXIF orientation), so portraits still show upright.

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString("latin1");

/** The EXIF orientation (1 to 8) in an APP1 segment's data, or null. */
function orientation(exif: Buffer): number | null {
    if (ascii(exif, 0, 6) !== "Exif\0\0" || exif.length < 14) return null;
    const tiff = exif.subarray(6);
    const le = ascii(tiff, 0, 2) === "II";
    if (!le && ascii(tiff, 0, 2) !== "MM") return null;
    const u16 = (at: number) => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
    const u32 = (at: number) => (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
    const ifd = u32(4);
    if (ifd + 2 > tiff.length) return null;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
        const at = ifd + 2 + i * 12;
        if (at + 12 > tiff.length) return null;
        if (u16(at) === 0x0112) {
            const value = u16(at + 8);
            return value >= 1 && value <= 8 ? value : null;
        }
    }
    return null;
}

/** An APP1 segment holding nothing but the orientation. */
function orientationSegment(value: number): Buffer {
    const b = Buffer.alloc(34);
    b.writeUInt16BE(0xffe1, 0);
    b.writeUInt16BE(32, 2);
    b.write("Exif\0\0MM\0*", 4, "latin1");
    b.writeUInt32BE(8, 14);
    b.writeUInt16BE(1, 18);
    b.writeUInt16BE(0x0112, 20);
    b.writeUInt16BE(3, 22);
    b.writeUInt32BE(1, 24);
    b.writeUInt16BE(value, 28);
    return b;
}

// Kept: JFIF (APP0), colour profiles (APP2) and Adobe's colour transform (APP14).
const KEEP_APP = new Set([0xe0, 0xe2, 0xee]);

const isRestart = (m: number) => m >= 0xd0 && m <= 0xd7;

/** Where the entropy-coded data that starts at `i` ends: the next marker that isn't a restart. */
function scanEnd(b: Buffer, i: number): number {
    for (let at = b.indexOf(0xff, i); at >= 0 && at + 1 < b.length; at = b.indexOf(0xff, at + 1)) {
        const next = b[at + 1] as number;
        if (next !== 0x00 && next !== 0xff && !isRestart(next)) return at;
    }
    return -1;
}

/**
 * Keeps the segments a JPEG needs, drops the metadata ones, and ends the file at its end-of-image
 * marker, so a second image appended after it (and its metadata) goes too. Null if it doesn't
 * parse.
 */
function jpeg(b: Buffer): Buffer | null {
    const out: Buffer[] = [b.subarray(0, 2)];
    let turn: number | null = null;
    let i = 2;
    let scanned = false;
    while (true) {
        if (i + 2 > b.length || b[i] !== 0xff) return null;
        const marker = b[i + 1] as number;
        if (marker === 0xff) {
            i++;
            continue;
        }
        if (marker === 0xd9) {
            if (!scanned) return null;
            out.push(b.subarray(i, i + 2));
            break;
        }
        if (i + 4 > b.length) return null;
        const end = i + 2 + b.readUInt16BE(i + 2);
        if (end > b.length || end < i + 4) return null;
        const isApp = marker >= 0xe0 && marker <= 0xef;
        if (marker === 0xe1 && !scanned) turn ??= orientation(b.subarray(i + 4, end));
        if (marker === 0xda) {
            // Image data follows the scan header, up to the next marker.
            const data = scanEnd(b, end);
            if (data < 0) return null;
            out.push(b.subarray(i, data));
            scanned = true;
            i = data;
            continue;
        }
        if ((!isApp || KEEP_APP.has(marker)) && marker !== 0xfe) out.push(b.subarray(i, end));
        i = end;
    }
    if (turn !== null && turn !== 1) {
        const app0 = (out[1]?.[1] ?? 0) === 0xe0 ? 2 : 1;
        out.splice(app0, 0, orientationSegment(turn));
    }
    return Buffer.concat(out);
}

const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

/** Keeps the chunks a PNG needs, up to and including IEND. Null if it doesn't parse. */
function png(b: Buffer): Buffer | null {
    const out: Buffer[] = [b.subarray(0, 8)];
    for (let i = 8; i + 12 <= b.length; ) {
        const end = i + 12 + b.readUInt32BE(i);
        if (end > b.length) return null;
        const type = ascii(b, i + 4, i + 8);
        if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
        if (type === "IEND") return Buffer.concat(out);
        i = end;
    }
    return null;
}

/** A WebP within its RIFF length, without EXIF and XMP chunks. Null if it doesn't parse. */
function webp(b: Buffer): Buffer | null {
    const length = 8 + b.readUInt32LE(4);
    if (length > b.length || length < 20) return null;
    const riff = b.subarray(0, length);
    if (ascii(riff, 12, 16) !== "VP8X") return Buffer.from(riff);
    const out: Buffer[] = [];
    for (let i = 12; i < riff.length; ) {
        if (i + 8 > riff.length) return null;
        const size = riff.readUInt32LE(i + 4);
        const end = i + 8 + size + (size % 2);
        if (i + 8 + size > riff.length) return null;
        const type = ascii(riff, i, i + 4);
        if (type !== "EXIF" && type !== "XMP ")
            out.push(Buffer.from(riff.subarray(i, Math.min(end, riff.length))));
        i = end;
    }
    const first = out[0] as Buffer;
    // The VP8X flags say whether EXIF (8) and XMP (4) chunks follow.
    first[8] = (first[8] as number) & ~0x0c;
    const body = Buffer.concat(out);
    const head = Buffer.alloc(12);
    head.write("RIFF", 0, "latin1");
    head.writeUInt32LE(body.length + 4, 4);
    head.write("WEBP", 8, "latin1");
    return Buffer.concat([head, body]);
}

/** The photo without its metadata, or null when its structure isn't what it should be. */
export function stripMetadata(bytes: Buffer, mime: string): Buffer | null {
    try {
        if (mime === "image/jpeg") return jpeg(bytes);
        if (mime === "image/png") return png(bytes);
        if (mime === "image/webp") return webp(bytes);
        return null;
    } catch (err) {
        if (err instanceof RangeError) return null;
        throw err;
    }
}
