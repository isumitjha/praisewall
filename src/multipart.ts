import { ApiError } from "./errors.ts";

// A streaming reader for multipart/form-data. Each part is handed on as it arrives: text fields
// are small and read whole, and files are streams of bytes that the caller writes to disk within
// its own limit, so an upload of any size never sits in memory.

const MAX_PARTS = 40;
const MAX_HEADER_BYTES = 8 * 1024;

export interface Part {
    name: string;
    /** The file's name as the browser sent it, or null for a text field. Never used as a path. */
    filename: string | null;
    /** The part's bytes; must be read (or skipped with `drain`) before asking for the next part. */
    body: AsyncIterable<Uint8Array>;
}

const bad = (why: string) => new ApiError(400, `the form is malformed: ${why}`);

export function boundaryOf(contentType: string | null): string | null {
    const m = /^multipart\/form-data\s*;.*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(
        contentType ?? "",
    );
    return m ? ((m[1] ?? m[2]) as string) : null;
}

function headerValue(headers: string, name: string): string | null {
    const m = new RegExp(`^${name}:\\s*(.*)$`, "im").exec(headers);
    return m ? (m[1] as string).trim() : null;
}

function dispositionParam(disposition: string, key: string): string | null {
    const m = new RegExp(`;\\s*${key}="((?:[^"\\\\]|\\\\.)*)"`, "i").exec(disposition);
    return m ? (m[1] as string).replace(/\\(.)/g, "$1") : null;
}

/** The parts of a multipart body, in order. Throws 400 on anything malformed. */
export async function* multipartParts(
    body: AsyncIterable<Uint8Array>,
    boundary: string,
): AsyncGenerator<Part> {
    const iterator = body[Symbol.asyncIterator]();
    // The body starts with the boundary without the leading line break.
    let buf = Buffer.from("\r\n");
    let done = false;
    const more = async (): Promise<boolean> => {
        if (done) return false;
        const r = await iterator.next();
        if (r.done) {
            done = true;
            return false;
        }
        buf = buf.length === 0 ? Buffer.from(r.value) : Buffer.concat([buf, Buffer.from(r.value)]);
        return true;
    };
    const delimiter = Buffer.from(`\r\n--${boundary}`);
    for (let parts = 0; ; parts++) {
        while (buf.indexOf(delimiter) < 0) {
            if (buf.length > MAX_HEADER_BYTES + delimiter.length) throw bad("expected a boundary");
            if (!(await more())) throw bad("it ended early");
        }
        buf = buf.subarray(buf.indexOf(delimiter) + delimiter.length);
        while (buf.length < 2 && (await more())) {}
        if (buf.subarray(0, 2).toString() === "--") return;
        if (parts >= MAX_PARTS) throw bad("too many parts");
        let end = buf.indexOf("\r\n\r\n");
        while (end < 0) {
            if (buf.length > MAX_HEADER_BYTES) throw bad("a part's headers are too long");
            if (!(await more())) throw bad("it ended early");
            end = buf.indexOf("\r\n\r\n");
        }
        const headers = buf.subarray(2, end).toString("utf8");
        buf = buf.subarray(end + 4);
        const disposition = headerValue(headers, "content-disposition") ?? "";
        const name = dispositionParam(disposition, "name");
        if (name === null) throw bad("a part has no name");
        let finished = false;
        const stream = async function* () {
            while (true) {
                const at = buf.indexOf(delimiter);
                if (at >= 0) {
                    const chunk = buf.subarray(0, at);
                    buf = buf.subarray(at);
                    finished = true;
                    if (chunk.length > 0) yield chunk;
                    return;
                }
                // Keep enough back to find a boundary split across two chunks.
                const safe = buf.length - delimiter.length;
                if (safe > 0) {
                    const chunk = buf.subarray(0, safe);
                    buf = buf.subarray(safe);
                    yield chunk;
                }
                if (!(await more())) throw bad("a part ended without a closing boundary");
            }
        };
        yield { name, filename: dispositionParam(disposition, "filename"), body: stream() };
        if (!finished)
            for await (const _ of stream()) {
                // The caller skipped the rest of this part.
            }
    }
}

/** A text field's value, refused when it is longer than `max` bytes. */
export async function readField(part: Part, max: number): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of part.body) {
        size += c.length;
        if (size > max) throw new ApiError(413, `the field ${part.name} is too long`);
        chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks).toString("utf8");
}
