import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, mkdirSync, statfsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { newSecret } from "../auth.ts";
import { ApiError, badRequest, tooLarge } from "../errors.ts";
import type { Ctx } from "./context.ts";
import { stripMetadata } from "./photos.ts";
import { hasMarkup, scrubMp4, sniffImage, sniffVideo } from "./sniff.ts";

// Photos, videos and logos on disk. Stored names are generated (<space>/<random>); the
// uploader's file name is never part of a path. Files are served by an unguessable key, with
// the type worked out here, so an upload can't become a page on this site.

export type FileKind = "photo" | "video" | "logo";

export interface FileRow {
    id: number;
    space_id: number;
    kind: FileKind;
    key: string;
    location: string;
    mime: string;
    size: number;
    sha256: string;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    created_at: number;
}

/** An upload written to the temp directory, not yet checked. */
export interface TempFile {
    path: string;
    size: number;
}

const LOCATION = /^\d{1,15}\/[A-Za-z0-9_-]{20,64}$/;

/** The absolute path of a stored file, refusing anything that would leave the files directory. */
export function diskPath(filesDir: string, location: string): string {
    if (!LOCATION.test(location)) throw new ApiError(500, "stored file has an unexpected location");
    const root = resolve(filesDir);
    const path = resolve(root, location);
    const rel = relative(root, path);
    if (rel.startsWith("..") || rel.startsWith(sep))
        throw new ApiError(500, "stored file is outside the files directory");
    return path;
}

export function maxBytes(ctx: Ctx, kind: FileKind): number {
    return kind === "video" ? ctx.settings.maxVideoBytes : ctx.settings.maxPhotoBytes;
}

const mb = (bytes: number) => `${Math.floor(bytes / 1048576)} MB`;

/** Room held by submissions still being received, per space and in total, until they finish. */
export class Reservations {
    private readonly bySpace = new Map<number, number>();
    total = 0;

    of(spaceId: number): number {
        return this.bySpace.get(spaceId) ?? 0;
    }

    /** Holds `bytes` for a space; the returned function gives them back (once). */
    take(spaceId: number, bytes: number): () => void {
        this.bySpace.set(spaceId, this.of(spaceId) + bytes);
        this.total += bytes;
        let held = true;
        return () => {
            if (!held) return;
            held = false;
            const left = this.of(spaceId) - bytes;
            if (left > 0) this.bySpace.set(spaceId, left);
            else this.bySpace.delete(spaceId);
            this.total -= bytes;
        };
    }
}

/** Bytes of photos and videos in a space that wait for review (or for an email confirmation). */
function waitingBytes(ctx: Ctx, spaceId: number): number {
    return (
        ctx.db.get<{ n: number }>(
            `SELECT COALESCE(SUM(f.size), 0) AS n FROM files f JOIN testimonials t
               ON f.id = t.photo_file_id OR f.id = t.video_file_id
             WHERE t.space_id = $s AND t.status IN ('unconfirmed', 'pending')`,
            { s: spaceId },
        ) as { n: number }
    ).n;
}

function freeBytes(ctx: Ctx): number {
    mkdirSync(ctx.settings.tmpDir, { recursive: true, mode: 0o700 });
    const disk = statfsSync(ctx.settings.tmpDir);
    return disk.bavail * disk.bsize;
}

const tooMuchWaiting = () =>
    new ApiError(
        503,
        "too many photos and videos are waiting for review here; send your words now, or try again later",
    );
const diskFull = () => new ApiError(507, "the server is short of disk space; try again later");

/**
 * Holds room for one more file in a public submission, before a byte of it is written: the
 * space's photos and videos waiting for review stay under a budget and the disk keeps some free
 * space, counting every submission still being received as if its files were as large as
 * allowed. Check and hold happen at once, so submissions arriving together can't all pass.
 * Returns the function that gives the room back.
 */
export function reserveRoom(ctx: Ctx, spaceId: number, kind: FileKind): () => void {
    const bytes = maxBytes(ctx, kind);
    if (
        waitingBytes(ctx, spaceId) + ctx.reserved.of(spaceId) + bytes >
        ctx.settings.maxPendingBytes
    )
        throw tooMuchWaiting();
    if (freeBytes(ctx) - ctx.reserved.total - bytes < ctx.settings.minFreeBytes) throw diskFull();
    return ctx.reserved.take(spaceId, bytes);
}

/** The same limits with the files' real sizes, inside the transaction that records them. */
export function recheckRoom(ctx: Ctx, spaceId: number, bytes: number): void {
    if (bytes === 0) return;
    if (waitingBytes(ctx, spaceId) + bytes > ctx.settings.maxPendingBytes) throw tooMuchWaiting();
    if (freeBytes(ctx) < ctx.settings.minFreeBytes) throw diskFull();
}

/**
 * Streams an upload into a new temp file, refusing it as soon as it passes `max` bytes. The
 * file is never held in memory. Throws 413 (and removes the temp file) when it is too large.
 */
export async function writeTemp(
    ctx: Ctx,
    body: AsyncIterable<Uint8Array>,
    max: number,
): Promise<TempFile> {
    await mkdir(ctx.settings.tmpDir, { recursive: true, mode: 0o700 });
    const path = join(ctx.settings.tmpDir, `upload-${newSecret(18)}`);
    const out = createWriteStream(path, { mode: 0o600, flags: "wx" });
    await once(out, "open");
    let size = 0;
    try {
        for await (const chunk of body) {
            size += chunk.length;
            if (size > max) throw tooLarge(`files may be at most ${mb(max)}`);
            if (!out.write(chunk)) await once(out, "drain");
        }
        out.end();
        await once(out, "close");
    } catch (err) {
        // Writes still queued fail once the stream is destroyed; only its closing matters here.
        out.on("error", () => {});
        const closed = new Promise<void>((done) => out.once("close", () => done()));
        out.destroy();
        await closed;
        await unlink(path).catch(() => {});
        throw err;
    }
    return { path, size };
}

export async function discard(...temps: (TempFile | null | undefined)[]): Promise<void> {
    for (const t of temps) if (t) await unlink(t.path).catch(() => {});
}

async function readHead(path: string, bytes: number): Promise<Buffer> {
    const fh = await open(path, "r");
    try {
        const b = Buffer.alloc(bytes);
        const { bytesRead } = await fh.read(b, 0, bytes, 0);
        return b.subarray(0, bytesRead);
    } finally {
        await fh.close();
    }
}

async function hashFile(path: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
}

export interface Checked {
    kind: FileKind;
    mime: string;
    size: number;
    sha256: string;
    width: number | null;
    height: number | null;
    durationMs: number | null;
}

const markup = () => new ApiError(415, "this file contains web page markup, so it can't be used");

/**
 * Checks a temp file is the kind of file it should be, by its bytes: a JPEG, PNG or WebP photo
 * (or logo) within the pixel limits, or a WebM, MP4 or QuickTime video within the length limit.
 * Photos with HTML or SVG markup anywhere in them, and videos with it near the start, are
 * refused: they are polyglots, made to be read as a page by something. Photos lose their
 * metadata (location, device, times) on the way.
 */
export async function checkFile(ctx: Ctx, temp: TempFile, kind: FileKind): Promise<Checked> {
    if (temp.size === 0) throw badRequest("the file is empty");
    const max = maxBytes(ctx, kind);
    if (temp.size > max) throw tooLarge(`files may be at most ${mb(max)}`);
    if (kind === "video") {
        const video = sniffVideo(temp.path, temp.size);
        if (video === null)
            throw new ApiError(415, "videos must be WebM, MP4 or QuickTime (.webm, .mp4, .mov)");
        if (hasMarkup(await readHead(temp.path, 4096))) throw markup();
        if (video.durationMs === null)
            throw new ApiError(415, "the video doesn't say how long it is; export it again as MP4");
        // A little slack: recorders stop a few frames after the timer.
        if (video.durationMs > ctx.settings.maxVideoSeconds * 1000 + 1500)
            throw new ApiError(
                413,
                `videos may be at most ${ctx.settings.maxVideoSeconds} seconds long`,
            );
        // Location and other metadata go from MP4 and QuickTime files (WebM keeps its tags).
        if (video.mime !== "video/webm" && scrubMp4(temp.path, temp.size) === null)
            throw new ApiError(415, "this video is damaged or unusual; export it again as MP4");
        return {
            kind,
            mime: video.mime,
            size: temp.size,
            sha256: await hashFile(temp.path),
            width: null,
            height: null,
            durationMs: video.durationMs,
        };
    }
    // Photos are small enough to read whole.
    const original = await readFile(temp.path);
    const image = sniffImage(original);
    if (image === null)
        throw new ApiError(
            415,
            "photos must be JPEG, PNG or WebP, at most 12,000 pixels on a side",
        );
    if (hasMarkup(original)) throw markup();
    const stripped = stripMetadata(original, image.mime);
    if (stripped === null)
        throw new ApiError(415, "this photo is damaged or unusual; save it again as JPEG or PNG");
    // Again: removing chunks must not join bytes into markup.
    if (hasMarkup(stripped)) throw markup();
    await writeFile(temp.path, stripped);
    temp.size = stripped.length;
    return {
        kind,
        mime: image.mime,
        size: stripped.length,
        sha256: createHash("sha256").update(stripped).digest("hex"),
        width: image.width,
        height: image.height,
        durationMs: null,
    };
}

/** Moves a checked temp file into storage under a generated name; returns its location. */
export async function moveIntoStorage(ctx: Ctx, temp: TempFile, spaceId: number): Promise<string> {
    const location = `${spaceId}/${newSecret(24)}`;
    const path = diskPath(ctx.settings.filesDir, location);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
        await rename(temp.path, path);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
        await copyFile(temp.path, path);
        await unlink(temp.path).catch(() => {});
    }
    return location;
}

/** Records a stored file; call inside the transaction that links it to something. */
export function insertFile(ctx: Ctx, spaceId: number, c: Checked, location: string): number {
    return ctx.db.run(
        `INSERT INTO files (space_id, kind, key, location, mime, size, sha256, width, height, duration_ms, created_at)
         VALUES ($s, $k, $key, $loc, $mime, $size, $sha, $w, $h, $d, $now)`,
        {
            s: spaceId,
            k: c.kind,
            key: newSecret(18),
            loc: location,
            mime: c.mime,
            size: c.size,
            sha: c.sha256,
            w: c.width,
            h: c.height,
            d: c.durationMs,
            now: ctx.now(),
        },
    ).id;
}

/** Deletes a file that was stored but never recorded (its transaction failed). */
export async function unstore(ctx: Ctx, location: string): Promise<void> {
    await unlink(diskPath(ctx.settings.filesDir, location)).catch((err: Error) =>
        ctx.log(`could not remove an unsaved upload: ${err.message}`),
    );
}

/**
 * Deletes file rows and queues their files for removal, inside the caller's transaction. The
 * files go once the change is committed (removePending), and are retried until they are gone.
 */
export function dropFiles(ctx: Ctx, where: string, params: Record<string, number | string>) {
    const n = ctx.db.run(
        `INSERT INTO file_removals (location, created_at) SELECT location, $now FROM files WHERE ${where}`,
        { ...params, now: ctx.now() },
    ).changes;
    ctx.db.run(`DELETE FROM files WHERE ${where}`, params);
    return n;
}

/** Removes the files of deleted rows from disk; a file that is already gone counts as removed. */
export async function removePending(ctx: Ctx): Promise<{ removed: number; failed: number }> {
    const due = ctx.db.all<{ id: number; location: string; attempts: number }>(
        "SELECT id, location, attempts FROM file_removals ORDER BY id LIMIT 500",
    );
    let removed = 0;
    let failed = 0;
    for (const f of due) {
        try {
            await unlink(diskPath(ctx.settings.filesDir, f.location)).catch(
                (err: NodeJS.ErrnoException) => {
                    if (err.code !== "ENOENT") throw err;
                },
            );
            ctx.db.run("DELETE FROM file_removals WHERE id = $id", { id: f.id });
            removed++;
        } catch (err) {
            ctx.db.run(
                "UPDATE file_removals SET attempts = attempts + 1, last_error = $e WHERE id = $id",
                { id: f.id, e: String((err as Error).message).slice(0, 300) },
            );
            ctx.log(
                `could not remove a deleted file (attempt ${f.attempts + 1}): ${(err as Error).message}`,
            );
            failed++;
        }
    }
    return { removed, failed };
}

/** The public address of a file. The key is random, so addresses can't be guessed or reused. */
export const fileUrl = (ctx: Ctx, key: string) => `${ctx.baseUrl}/files/${key}`;
