import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Config {
    dataDir: string;
    dbPath: string;
    /** Where photos, videos and logos live; every path is generated inside it. */
    filesDir: string;
    baseUrl: string;
    host: string;
    port: number;
    name: string;
    /** smtp:// or smtps:// URL; null logs emails instead of sending them (development). */
    smtpUrl: string | null;
    mailFrom: string;
    trustProxy: boolean;
    maxPhotoBytes: number;
    maxVideoBytes: number;
    maxVideoSeconds: number;
    maxPendingBytes: number;
    minFreeBytes: number;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
export function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

export function dataDir(env: Env): string {
    return resolve(env.PRAISEWALL_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "praisewall.db");
}

const yes = (v: string | undefined) => ["1", "true", "yes"].includes((v ?? "").toLowerCase());

function whole(env: Env, name: string, fallback: number, min: number, max: number): number {
    const n = Number(env[name] || fallback);
    if (!Number.isInteger(n) || n < min || n > max)
        throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
    return n;
}

export function loadConfig(env: Env): Config {
    const raw = (env.PRAISEWALL_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`PRAISEWALL_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash ||
        base.username ||
        base.password
    ) {
        throw new ConfigError(
            "PRAISEWALL_BASE_URL must be an origin such as https://praise.example.com, without a path",
        );
    }
    const smtpUrl = secret(env, "PRAISEWALL_SMTP_URL") ?? null;
    if (smtpUrl !== null && !/^smtps?:\/\//.test(smtpUrl))
        throw new ConfigError("PRAISEWALL_SMTP_URL must start with smtp:// or smtps://");
    const dir = dataDir(env);
    return {
        dataDir: dir,
        dbPath: dbPath(env),
        filesDir: resolve(env.PRAISEWALL_FILES_DIR || join(dir, "files")),
        baseUrl: base.origin,
        host: env.PRAISEWALL_HOST || "127.0.0.1",
        port: whole(env, "PRAISEWALL_PORT", 8080, 1, 65535),
        name: (env.PRAISEWALL_NAME || "praisewall").slice(0, 80),
        smtpUrl,
        mailFrom: env.PRAISEWALL_MAIL_FROM || `praisewall <noreply@${base.hostname}>`,
        trustProxy: yes(env.PRAISEWALL_TRUST_PROXY),
        maxPhotoBytes: whole(env, "PRAISEWALL_MAX_PHOTO_MB", 8, 1, 50) * 1024 * 1024,
        maxVideoBytes: whole(env, "PRAISEWALL_MAX_VIDEO_MB", 100, 1, 2048) * 1024 * 1024,
        maxVideoSeconds: whole(env, "PRAISEWALL_MAX_VIDEO_SECONDS", 120, 5, 1800),
        maxPendingBytes: whole(env, "PRAISEWALL_MAX_PENDING_MB", 2048, 10, 1_048_576) * 1024 * 1024,
        minFreeBytes: whole(env, "PRAISEWALL_MIN_FREE_MB", 1024, 0, 1_048_576) * 1024 * 1024,
    };
}
