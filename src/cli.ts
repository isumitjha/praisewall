import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type App, openApp } from "./app.ts";
import { newSecret } from "./auth.ts";
import { BackupError, backup, inspect, releaseLease, restore, takeLease } from "./backup.ts";
import { type Client, HttpClient, LocalClient } from "./client.ts";
import { type Config, ConfigError, dbPath, loadConfig } from "./config.ts";
import { removePending } from "./core/files.ts";
import { purgeUnconfirmed, reapplyErasures } from "./core/testimonials.ts";
import { Db } from "./db.ts";
import { deliver, LogMailer, type Mailer, SmtpMailer } from "./mail.ts";
import { McpServer, serveStdio } from "./mcp.ts";
import { listen } from "./node.ts";
import { buildOpenApi } from "./openapi.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

export interface Io {
    env: Record<string, string | undefined>;
    out: (text: string) => void;
    err: (text: string) => void;
    stdin?: Readable;
    stdout?: Writable;
    /** Lets tests replace the network for the HTTP client. */
    fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const COMMANDS = new Map<string, Operation>(
    OPERATIONS.filter((op) => !op.upload && !op.form).map((op) => [kebab(op.name), op]),
);

const HELP = `praisewall ${VERSION}: collect text and video testimonials and show them on your site, from your own server

Server:
  praisewall serve                     run the web server (settings come from the environment)
  praisewall create-user --email you@example.com --admin true --yes
                                       make an account; prints its password and TOTP secret once
  praisewall import FILE --space SLUG [--source senja|testimonialto|csv] [--map "name=Full name"]
                       [--consent-note TEXT --approve true] [--yes]
                                       import testimonials from a CSV export
  praisewall export --space SLUG --out DIR [--layout grid|carousel|single] [--theme auto|light|dark]
                                       write testimonials.json and testimonials.html for a static site
  praisewall upload FILE --testimonial ID --kind photo|video [--yes]
  praisewall upload FILE --space SLUG [--yes]   (the space's logo)
  praisewall backup FILE               copy the database to FILE (safe while the server runs)
  praisewall restore FILE [--yes] [--keep-api-tokens]
                                       replace the database with a backup (server stopped); what
                                       was deleted since is deleted again
  praisewall mcp [--allow-changes]     an MCP server on stdin and stdout, read-only by default
  praisewall openapi                   print the OpenAPI document

API (every operation of the JSON API; run "praisewall ops" for the list):
  praisewall create-space --name "Acme Analytics" --yes
  praisewall list-testimonials --space acme-analytics --status pending
  praisewall approve-testimonial --testimonial 12 --yes

Changes are dry runs unless --yes is given. Commands work on the local database
(PRAISEWALL_DATA_DIR) as the operator, or on a server when PRAISEWALL_URL and PRAISEWALL_TOKEN are set.
`;

/** "--name value", "--name=value" and bare "--flag" (true). Flags are kebab-case; params camelCase. */
function parseArgs(args: string[]): { positional: string[]; flags: Map<string, string> } {
    const positional: string[] = [];
    const flags = new Map<string, string>();
    const camel = (s: string) => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq > 0) flags.set(camel(a.slice(2, eq)), a.slice(eq + 1));
        else if (i + 1 < args.length && !(args[i + 1] as string).startsWith("--"))
            flags.set(camel(a.slice(2)), args[++i] as string);
        else flags.set(camel(a.slice(2)), "true");
    }
    return { positional, flags };
}

function appFor(config: Config, log?: (m: string) => void): App {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    return openApp({
        dbPath: config.dbPath,
        baseUrl: config.baseUrl,
        settings: {
            name: config.name,
            filesDir: config.filesDir,
            tmpDir: join(config.dataDir, "tmp"),
            maxPhotoBytes: config.maxPhotoBytes,
            maxVideoBytes: config.maxVideoBytes,
            maxVideoSeconds: config.maxVideoSeconds,
            maxPendingBytes: config.maxPendingBytes,
            minFreeBytes: config.minFreeBytes,
            erasureLog: join(config.dataDir, "erasures.jsonl"),
        },
        ...(log ? { log } : {}),
    });
}

function client(io: Io): { client: Client; close: () => void } {
    const url = io.env.PRAISEWALL_URL;
    if (url) {
        const file = io.env.PRAISEWALL_TOKEN_FILE;
        const token = (file ? readFileSync(file, "utf8") : (io.env.PRAISEWALL_TOKEN ?? "")).trim();
        if (!token)
            throw new ConfigError(
                "PRAISEWALL_URL is set, so PRAISEWALL_TOKEN (or PRAISEWALL_TOKEN_FILE) is needed too",
            );
        return { client: new HttpClient(url, token, io.fetch ?? fetch), close: () => {} };
    }
    const app = appFor(loadConfig(io.env));
    return { client: new LocalClient(app.api), close: () => app.db.close() };
}

function report(io: Io, status: number, data: unknown): number {
    if (status >= 400) {
        io.err(`error ${status}: ${(data as { error?: string }).error ?? JSON.stringify(data)}\n`);
        return 1;
    }
    io.out(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
}

const DRY = "Dry run: nothing was changed. Rerun with --yes to do it.\n";

async function runOperation(op: Operation, flags: Map<string, string>, io: Io): Promise<number> {
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const params: Record<string, unknown> = Object.fromEntries(flags);
    if (isChange(op)) params.dryRun = yes ? "false" : "true";
    const { client: c, close } = client(io);
    try {
        const r = await c.call(op.name, params, true);
        if (report(io, r.status, r.data) !== 0) return 1;
        if (isChange(op) && !yes) io.err(DRY);
        if (
            (op.name === "createUser" || op.name === "resetUser") &&
            yes &&
            (r.data as { password?: string }).password
        )
            io.err(
                "Save the password and add the TOTP secret (or the otpauth link) to your authenticator app now: they are not shown again.\n",
            );
        return 0;
    } finally {
        close();
    }
}

function readCsv(file: string): string {
    const st = lstatSync(file);
    if (!st.isFile()) throw new ConfigError(`${file} is not a regular file`);
    if (st.size > 5 * 1024 * 1024) throw new ConfigError(`${file} is larger than 5 MB; split it`);
    return readFileSync(file, "utf8");
}

async function importCommand(file: string | undefined, flags: Map<string, string>, io: Io) {
    if (!file || !flags.get("space"))
        throw new ConfigError(
            "usage: praisewall import FILE --space SLUG [--source senja|testimonialto|csv] [--map ...] [--yes]",
        );
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const { client: c, close } = client(io);
    try {
        const r = await c.call(
            "importCsv",
            { ...Object.fromEntries(flags), csv: readCsv(file), dryRun: yes ? "false" : "true" },
            true,
        );
        if (report(io, r.status, r.data) !== 0) return 1;
        io.err(yes ? "Imported.\n" : DRY);
        return 0;
    } finally {
        close();
    }
}

async function exportCommand(flags: Map<string, string>, io: Io) {
    const out = flags.get("out");
    flags.delete("out");
    if (!out || !flags.get("space"))
        throw new ConfigError(
            "usage: praisewall export --space SLUG --out DIR [--layout L] [--theme T]",
        );
    const { client: c, close } = client(io);
    try {
        const r = await c.call("exportSpace", Object.fromEntries(flags), true);
        if (r.status >= 400) return report(io, r.status, r.data);
        const { html, ...data } = r.data as { html: string; testimonials: unknown[] };
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "testimonials.json"), `${JSON.stringify(data, null, 2)}\n`);
        writeFileSync(join(out, "testimonials.html"), html);
        io.out(
            `Wrote ${data.testimonials.length} testimonial(s) to ${join(out, "testimonials.json")} and ${join(out, "testimonials.html")}.\n`,
        );
        return 0;
    } finally {
        close();
    }
}

async function uploadCommand(file: string | undefined, flags: Map<string, string>, io: Io) {
    const logo = flags.has("space");
    if (!file || (!logo && (!flags.get("testimonial") || !flags.get("kind"))))
        throw new ConfigError(
            "usage: praisewall upload FILE --testimonial ID --kind photo|video [--yes], or upload FILE --space SLUG [--yes]",
        );
    if (!lstatSync(file).isFile()) throw new ConfigError(`${file} is not a regular file`);
    const yes = flags.get("yes") === "true";
    flags.delete("yes");
    const { client: c, close } = client(io);
    try {
        const r = await c.upload(
            logo ? "uploadLogo" : "uploadMedia",
            { ...Object.fromEntries(flags), dryRun: yes ? "false" : "true" },
            file,
        );
        if (report(io, r.status, r.data) !== 0) return 1;
        if (!yes) io.err(DRY);
        return 0;
    } finally {
        close();
    }
}

async function serve(io: Io): Promise<number> {
    const cfg = loadConfig(io.env);
    const log = (m: string) => io.err(`${new Date().toISOString()} ${m}\n`);
    const app = appFor(cfg, log);
    mkdirSync(cfg.filesDir, { recursive: true, mode: 0o700 });
    mkdirSync(app.ctx.settings.tmpDir, { recursive: true, mode: 0o700 });
    // Nothing runs yet, so anything here was left by a stop mid-upload.
    for (const name of readdirSync(app.ctx.settings.tmpDir))
        rmSync(join(app.ctx.settings.tmpDir, name), { force: true, recursive: true });
    const owner = `${process.pid}-${newSecret(6)}`;
    if (!takeLease(app.db, owner, Date.now())) {
        io.err("another praisewall server is using this database\n");
        return 1;
    }
    let mailer: Mailer;
    if (cfg.smtpUrl) mailer = new SmtpMailer(cfg.smtpUrl, cfg.mailFrom);
    else {
        log(
            "PRAISEWALL_SMTP_URL is not set: emails (sign-in links, confirmations, permission requests) are written to this log instead of being sent",
        );
        mailer = new LogMailer(log);
    }
    let sending = false;
    const send = () => {
        if (sending || !app.db.get("SELECT 1 FROM outbox WHERE sent_at IS NULL LIMIT 1")) return;
        sending = true;
        deliver(app.db, mailer, Date.now, log)
            .catch((err: unknown) => log(`sending email failed: ${(err as Error).message}`))
            .finally(() => {
                sending = false;
            });
    };
    const housekeeping = () => {
        purgeUnconfirmed(app.ctx)
            .then((n) => n > 0 && log(`deleted ${n} submission(s) never confirmed by email`))
            .then(() => removePending(app.ctx))
            .catch((err: unknown) => log(`housekeeping failed: ${(err as Error).message}`));
    };
    let server: Awaited<ReturnType<typeof listen>>;
    try {
        server = await listen((req, ip) => app.web.handle(req, ip), {
            host: cfg.host,
            port: cfg.port,
            baseUrl: cfg.baseUrl,
            trustProxy: cfg.trustProxy,
            log,
        });
    } catch (err) {
        releaseLease(app.db, owner);
        app.db.close();
        throw err;
    }
    housekeeping();
    const timers = [
        setInterval(send, 3_000),
        setInterval(housekeeping, 10 * 60_000),
        setInterval(() => {
            if (!takeLease(app.db, owner, Date.now()))
                log("lost the database lease to another server");
        }, 30_000),
    ];
    log(`praisewall ${VERSION} listening on ${cfg.host}:${cfg.port}, served as ${cfg.baseUrl}`);
    await new Promise<void>((done) => {
        const stop = () => {
            for (const t of timers) clearInterval(t);
            server.close(() => done());
        };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
    });
    releaseLease(app.db, owner);
    app.db.close();
    log("stopped");
    return 0;
}

async function restoreCommand(file: string | undefined, flags: Map<string, string>, io: Io) {
    if (!file) throw new ConfigError("usage: praisewall restore FILE [--yes] [--keep-api-tokens]");
    io.out(`${file} holds ${JSON.stringify(inspect(file))}\n`);
    if (flags.get("yes") !== "true") {
        io.err("Dry run: nothing was changed. Rerun with --yes to replace the database with it.\n");
        return 0;
    }
    const cfg = loadConfig(io.env);
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    const keep = flags.get("keepApiTokens") === "true";
    const r = restore(dbPath(io.env), file, Date.now(), (path) => new Db(path), {
        keepApiTokens: keep,
    });
    io.out(`Restored.${r.saved ? ` The previous database is saved as ${r.saved}` : ""}\n`);
    io.out("Everyone is signed out: sessions and sign-in links from the backup were removed.\n");
    if (keep)
        io.out(
            `Kept ${r.apiTokens.kept} API token(s) that still worked before the restore; removed ${r.apiTokens.dropped}.\n`,
        );
    else if (r.apiTokens.dropped > 0)
        io.out(
            `Removed ${r.apiTokens.dropped} API token(s). Issue new ones on the Account page or with create-api-token, or restore with --keep-api-tokens.\n`,
        );
    io.out(
        `Kept the current password, authenticator and disabled state of ${r.carried} account(s).\n`,
    );
    io.out(
        `Enabled admins: ${r.admins.length > 0 ? r.admins.join(", ") : "none; create one with create-user --admin true"}\n`,
    );
    for (const line of r.reverted) io.err(`warning: ${line}\n`);
    const app = appFor(cfg);
    try {
        const again = await reapplyErasures(app.ctx);
        if (again.spaces + again.testimonials + again.files > 0)
            io.out(
                `Deleted again, as they were after this backup was made: ${again.spaces} space(s), ${again.testimonials} testimonial(s), ${again.files} photo, video or logo file(s).\n`,
            );
        if (again.withdrawals > 0)
            io.err(
                `warning: ${again.withdrawals} testimonial(s) in the backup had permission to publish that the customer has since refused; they are off every wall again. Check the inbox.\n`,
            );
    } finally {
        app.db.close();
    }
    io.out(
        "Photos and videos are not in the database: restore the files directory from the same time.\n",
    );
    return 0;
}

export async function main(argv: string[], io: Io): Promise<number> {
    const [command, ...rest] = argv;
    const { positional, flags } = parseArgs(rest);
    try {
        switch (command) {
            case undefined:
            case "help":
            case "--help":
            case "-h":
                io.out(HELP);
                return 0;
            case "--version":
            case "version":
                io.out(`${VERSION}\n`);
                return 0;
            case "serve":
                return await serve(io);
            case "openapi":
                io.out(`${JSON.stringify(buildOpenApi(), null, 2)}\n`);
                return 0;
            case "ops":
                for (const [name, op] of COMMANDS)
                    io.out(
                        `${name.padEnd(22)}${op.summary}${isChange(op) ? "" : " (read-only)"}\n`,
                    );
                return 0;
            case "mcp": {
                const { client: c, close } = client(io);
                try {
                    await serveStdio(
                        new McpServer(c, { allowChanges: flags.get("allowChanges") === "true" }),
                        io.stdin ?? process.stdin,
                        io.stdout ?? process.stdout,
                    );
                } finally {
                    close();
                }
                return 0;
            }
            case "backup": {
                const file = positional[0];
                if (!file) throw new ConfigError("usage: praisewall backup FILE");
                const db = new Db(dbPath(io.env));
                try {
                    const r = backup(db, file);
                    io.out(
                        `Backed up to ${r.file} (${r.bytes} bytes). Photos and videos are in the files directory: back it up too.\n`,
                    );
                } finally {
                    db.close();
                }
                return 0;
            }
            case "restore":
                return await restoreCommand(positional[0], flags, io);
            case "import":
                return await importCommand(positional[0], flags, io);
            case "export":
                return await exportCommand(flags, io);
            case "upload":
                return await uploadCommand(positional[0], flags, io);
            default: {
                const op = COMMANDS.get(command);
                if (op === undefined) {
                    io.err(`unknown command ${command}; see praisewall help\n`);
                    return 2;
                }
                return await runOperation(op, flags, io);
            }
        }
    } catch (err) {
        if (err instanceof ConfigError || err instanceof BackupError) {
            io.err(`${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
